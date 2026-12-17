function Format-ProjectPlan($p) {
    if (!$p.steps.Count) { return 'The plan has no step yet.' }
    $done=@($p.steps | Where-Object status -eq done | ForEach-Object { $_.id })
    $rows=@("Plan in agent-state.md ($($done.Count) of $($p.steps.Count) done):")
    foreach ($item in ($p.steps | Select-Object -First 30)) {
        $how=$item.status
        if ($how -eq 'todo') {
            $wait=@($item.deps | Where-Object { $done -cnotcontains $_ })
            $how=if ($wait.Count) { "todo, waits for $($wait -join ', ')" } else { 'todo, ready' }
        }
        $rows+="- $($item.id) [$how]: $(Format-ProjectText $item.text 80)"
    }
    if ($p.steps.Count -gt 30) { $rows+="- ... $($p.steps.Count-30) more" }
    return $rows -join "`n"
}

function Set-ProjectPlan($dir,$i) {
    $old=Read-ProjectFile $dir 'agent-state.md'
    if ($old -match '^\s*phase\s*:' -and $old -notmatch '^\s*phase\s*:\s*(?:running|planning)\s*(?:\r?\n|$)') { return @{ok=$false;error='Not written: unfamiliar plan format.'} }
    if ($old -and $old -notmatch '(?m)^\s*(?:phase:\s*(?:running|planning)\s*$|#{2,3}\s+(?:goals?|plan)\b)') { return @{ok=$false;error='Not written: unfamiliar plan format.'} }
    $src=if ($null -eq $old) { "phase: planning`n`n## Goal`n`n## Open questions`n`n## Plan`n" } else { $old }
    $nl=if ($src -match '\r\n') { "`r`n" } else { "`n" }
    $p=Get-ProjectPlan $src
    $lines=$p.lines
    $step=$goal=$null
    if ($i.op -eq 'plan_run') {
        $missing=@()
        if (!$p.goal) { $missing+='a goal (plan_goal)' }
        if (!$p.steps.Count) { $missing+='a step (plan_add)' }
        if ($missing.Count) { return @{ok=$false;error="Not running yet: agent-state.md needs $($missing -join ' and ') first."} }
        if ($p.running) { return "agent-state.md already says phase: running.`n$(Format-ProjectPlan $p)" }
        if ($lines[$p.first] -match '^\s*\uFEFF?\s*phase\s*:') { $lines[$p.first]=$lines[$p.first] -replace '\s*phase\s*:.*','phase: running' }
        else { $lines.Insert(0,''); $lines.Insert(0,'phase: running') }
        $answer='agent-state.md now says phase: running.'
        $base=$null
        try {
            $repo=Get-SnapshotRepo $dir
            if ($repo) { $base=(Invoke-ProjectGit $repo 'rev-parse --verify HEAD').Trim() }
        } catch {}
        if ($base -cmatch '^(?:[a-f0-9]{40}|[a-f0-9]{64})$') {
            $lines.Insert($p.first+1,"<!-- agent-services diff base: $base -->")
            $answer+=" Diff base $base."
        } else { $answer+=' Git diff base unavailable.' }
    } elseif ($i.op -eq 'plan_goal') {
        $goal=Format-ProjectText $i.text 500
        if (!$goal) { return @{ok=$false;error='plan_goal needs the goal as `text`.'} }
        $at=$p.goalAt+1
        if ($p.goalAt -ge 0) { $lines.RemoveRange($at,$p.end-$at) }
        else {
            $at=if ($p.plan -ge 0) { $p.plan } else { $lines.Count }
            if ($at -gt 0 -and $lines[$at-1]) { $lines.Insert($at,''); $at++ }
            $lines.Insert($at,'## Goal')
            $at++
        }
        $lines.Insert($at,'')
        $lines.Insert($at+1,$goal)
        if ($lines.Count -gt $at+2 -and $lines[$at+2]) { $lines.Insert($at+2,'') }
        $answer='Goal set in agent-state.md.'
    } else {
        $id=([string]$i.id).Trim()
        $step=$p.steps | Where-Object { $_.id -ceq $id } | Select-Object -First 1
        if ($i.op -eq 'plan_set') {
            if ($i.step_status -cnotin 'running','todo','done') { return @{ok=$false;error='plan_set needs step_status todo, running or done.'} }
            if (!$step) { return @{ok=$false;error="No step `"$id`" in the ## Plan of agent-state.md; plan_add adds it."} }
            if ($i.step_status -eq 'running') {
                foreach ($dep in $step.deps) {
                    if (!($p.steps | Where-Object { $_.id -ceq $dep -and $_.status -eq 'done' -and $_.evidence })) {
                        return @{ok=$false;error='Not running: complete dependencies with evidence first.'}
                    }
                }
            }
            $step.box=@{todo=' '; running='~'; done='x'}[$i.step_status]
            $given=Format-ProjectText $i.evidence 300
            if ($given) { $step.evidence=$given.Replace('(','[').Replace(')',']') }
            $answer="Step $id marked $($i.step_status)."
            if (!$step.evidence -and $step.box -eq 'x') { $answer+=' It carries no evidence; give evidence (a command and its result) where the steps table asks for it.' }
        } else {
            if ($id -cnotmatch '^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$') { return @{ok=$false;error='plan_add needs an id of letters, digits, dot, dash or underscore (at most 40), e.g. t1.'} }
            $answer="Step $id updated in agent-state.md."
            if (!$step) {
                $step=@{prefix='- ['; box=' '; suffix='] '; at=-1; deps=@(); owns=@(); evidence=''}
                $answer="Step $id added in agent-state.md."
            }
            if (([string]$i.text -replace '\s+',' ').Trim().Length -gt 400) { return @{ok=$false;error='Not written: a step is at most 400 characters; shorten it or split it into two steps.'} }
            $body=Format-ProjectText $i.text 400
            if ($body) { $step.text=$body }
            if (!$step.text) { return @{ok=$false;error='plan_add needs the step as `text`.'} }
            foreach ($field in 'after','owns') {
                if ($null -eq $i[$field]) { continue }
                if ($i[$field] -isnot [array]) { return @{ok=$false;error="Not written: $field must be a list."} }
                $items=@()
                foreach ($v in $i[$field]) {
                    $x=Format-ProjectText $v 500
                    if ($x -match '[\s,()]') { return @{ok=$false;error="Not written: $field `"$x`" has a space, comma or parenthesis."} }
                    if ($x -and $items -cnotcontains $x -and $items.Count -lt 50) { $items+=$x }
                }
                if ($field -eq 'after') { $step.deps=$items } else { $step.owns=$items }
            }
            $graph=[Collections.Generic.Dictionary[string,object]]::new()
            foreach ($x in $p.steps) { $graph[$x.id]=$x.deps }
            $queue=[Collections.Generic.Queue[string]]::new()
            foreach ($x in $step.deps) {
                if (!$graph.ContainsKey($x) -or $x -ceq $id) { return @{ok=$false;error="Not written: after names $x, which is not another step of the plan; add it first."} }
                $queue.Enqueue($x)
            }
            $seen=[Collections.Generic.HashSet[string]]::new()
            while ($queue.Count) {
                $x=$queue.Dequeue()
                if ($x -ceq $id) { return @{ok=$false;error="Not written: $id would wait for itself through its after list."} }
                if ($seen.Add($x)) { foreach ($dep in $graph[$x]) { $queue.Enqueue($dep) } }
            }
        }
        $line="$($step.prefix)$($step.box)$($step.suffix)$($id): $($step.text)"
        if ($step.deps.Count) { $line+=" (after: $($step.deps -join ', '))" }
        if ($step.owns.Count) { $line+=" (owns: $($step.owns -join ', '))" }
        if ($step.evidence) { $line+=" (evidence: $($step.evidence))" }
        if ($step.at -ge 0) { $lines[$step.at]=$line }
        elseif ($p.last -ge 0) { $lines.Insert($p.last+1,$line) }
        else {
            if ($p.plan -lt 0) { $lines.Add(''); $lines.Add('## Plan'); $p.plan=$lines.Count-1 }
            $at=$p.plan+1
            while ($at -lt $lines.Count -and !$lines[$at]) { $lines.RemoveAt($at) }
            if ($at -lt $lines.Count) { $lines.Insert($at,'') }
            $lines.Insert($at,$line)
            $lines.Insert($at,'')
        }
    }
    $out=($lines -join $nl)+$nl
    $back=Get-ProjectPlan $out
    if ($goal -and $back.goal -cne $goal) { return @{ok=$false;error='Not written: the goal would not read back as given; write it as plain text, not a heading.'} }
    if ($step) {
        $found=$back.steps | Where-Object { $_.id -ceq $id } | Select-Object -First 1
        if (!$found -or $found.text -cne $step.text -or $found.evidence -cne $step.evidence -or ($found.deps -join ' ') -cne ($step.deps -join ' ') -or ($found.owns -join ' ') -cne ($step.owns -join ' ')) { return @{ok=$false;error='Not written: the step line would not read back as given; check its line in agent-state.md.'} }
    }
    Write-ProjectFile $dir 'agent-state.md' $out $old
    return "$answer`n$(Format-ProjectPlan $back)"
}

function Merge-TaskRecord($st,$other) {
    $st.rev=[math]::Max($st.rev,$other.rev)
    foreach ($field in 'tasks','effects','questions','placeholders','silenced') {
        $rows=[Collections.Specialized.OrderedDictionary]::new([StringComparer]::Ordinal)
        foreach ($y in ($st[$field]+$other[$field])) {
            $key=if ($field -eq 'effects') { $y.key } elseif ($field -eq 'silenced') { "$($y.session)`n$($y.subject)" } else { $y.id }
            $x=$rows[$key]
            if (!$x) { $rows[$key]=$y; continue }
            switch ($field) {
                tasks { if ($y.updated -gt $x.updated) { $rows[$key]=$y } }
                effects { if ($x.state -ne 'executed' -and ($y.state -eq 'executed' -or $y.at -gt $x.at)) { $rows[$key]=$y } }
                questions {
                    if ($y.asked_at -gt $x.asked_at) { $rows[$key]=$y }
                    if ($x.answer) { $rows[$key].answer=$x.answer } else { $rows[$key].answer=$y.answer }
                }
                placeholders {
                    if ($x.status -ne $y.status) { if ($y.status -eq 'filled') { $rows[$key]=$y } }
                    else {
                        foreach ($f in $y.files) {
                            if (!($x.files | Where-Object { $_.path -ceq $f.path -and $_.line -eq $f.line })) { $x.files+=@($f) }
                        }
                    }
                }
                silenced { if ($y.at -gt $x.at) { $rows[$key]=$y } }
            }
        }
        $st[$field]=@($rows.Values)
    }
    foreach ($k in 'steps','keep_going') { if ($other[$k].at -gt $st[$k].at) { $st[$k]=$other[$k] } }
    if ($other.untrusted) { $st.untrusted=$true }
    if ($other.equivalents) {
        if (!$st.equivalents) { $st.equivalents=@{} }
        foreach ($k in $other.equivalents.Keys) {
            if ($other.equivalents[$k].at -gt $st.equivalents[$k].at) { $st.equivalents[$k]=$other.equivalents[$k] }
        }
    }
}

function Format-TaskRecord($st) {
    $lines=@('<!-- generated by agent-services from task-state.json; do not edit, every change of the json rewrites it -->','# Task state','',"Updated $($st.updated) (rev $($st.rev)).",'','## Tasks')
    foreach ($t in $st.tasks) {
        $lines+="- [$($t.status)] $($t.id): $($t.title)"
        if ($t.next) { $lines+="  - next: $($t.next)" }
        if ($t.waiting_for) { $lines+="  - waiting for: $($t.waiting_for.kind) $($t.waiting_for.ref) (since $($t.waiting_for.since))" }
        if ($t.result) { $lines+="  - result ($($t.result.at)): $($t.result.summary); files: $($t.result.files -join ', ')" }
        foreach ($a in $t.agents) { $lines+="  - agent $($a.id) ($($a.type), $($a.model)): $($a.status); $($a.description)" }
    }
    if (!$st.tasks.Count) { $lines+='- none' }
    $lines+=@('','## Questions for the user')
    if (!$st.questions.Count) { $lines+='- none' }
    foreach ($q in $st.questions) {
        $line="- $($q.id): $($q.text) (asked $($q.asked_at))"
        if ($q.answer) { $line+="; answer ($($q.answer.via), $($q.answer.at)): $($q.answer.text)" }
        $lines+=$line
    }
    $lines+=@('','## Placeholders')
    if (!$st.placeholders.Count) { $lines+='- none' }
    foreach ($p in $st.placeholders) {
        $locations=@(foreach ($f in $p.files) { "$($f.path):$($f.line)" })
        $lines+="- $($p.id) ($($p.status)) for $($p.question): $($locations -join ', '); fake $($p.fake)"
    }
    $lines+=@('','## Side effects')
    if (!$st.effects.Count) { $lines+='- none' }
    foreach ($eff in $st.effects) {
        $line="- $($eff.key): $($eff.state) $($eff.at) ($($eff.kind), session $($eff.session)): $($eff.request)"
        if ($eff.detail) { $line+="; $($eff.detail)" }
        $lines+=$line
    }
    $kg=$st.keep_going
    $settled=if ($kg.settled) { 'yes' } else { 'no' }
    $lines+=@('','## Keep-going check',"- rounds $($kg.rounds), settled $settled")
    if ($kg.at) { $lines[-1]+=" ($($kg.at))" }
    if ($kg.waiting.Count) { $lines[-1]+="; waiting: $($kg.waiting -join ', ')" }
    if ($kg.next) { $lines[-1]+="; next: $($kg.next)" }
    if ($st.steps) { $lines+=@('','## Steps',"- $($st.steps.done) of $($st.steps.total) done; ready: $($st.steps.ready -join ', ') ($($st.steps.at))") }
    if ($st.silenced.Count) {
        $lines+=@('','## Silenced subjects')
        foreach ($x in $st.silenced) { $lines+="- $($x.subject) (session $($x.session), $($x.at)): $($x.reason)" }
    }
    return ($lines -join "`n")+"`n"
}

function Save-TaskRecord($dir,$st,$raw,$now) {
    $name='.agent/task-state.json'
    for ($attempt=0; $attempt -lt 2; $attempt++) {
        $latest=Read-ProjectFile $dir $name
        if (![object]::Equals($latest,$raw)) {
            if ($null -eq $latest) { throw 'removed' }
            Merge-TaskRecord $st (Read-TaskRecord $latest)
        }
        $st.updated=$now
        $st.rev++
        foreach ($key in 'tasks','questions','effects','placeholders','silenced') {
            $limit=@{tasks=50; questions=100; effects=200; placeholders=100; silenced=100}[$key]
            while ($st[$key].Count -gt $limit) {
                $drop=$st[$key] | Where-Object {
                    ($key -eq 'tasks' -and $_.status -in 'delivered','dropped') -or ($key -eq 'effects' -and $_.state -ne 'executed') -or
                    ($key -eq 'questions' -and $_.answer) -or ($key -eq 'placeholders' -and $_.status -eq 'filled') -or $key -eq 'silenced'
                } | Select-Object -First 1
                if (!$drop) { $drop=$st[$key][0] }
                $st[$key]=@($st[$key] | Where-Object { $_ -ne $drop })
            }
        }
        $raw=$json.Serialize($st)
        Write-ProjectFile $dir $name $raw $latest
        if ((Read-ProjectFile $dir $name) -cne $raw) { continue }
        $md=Read-ProjectFile $dir '.agent/task-state.md'
        if (!$md -or $md.StartsWith('<!-- generated by agent-services from task-state.json')) {
            Write-ProjectFile $dir '.agent/task-state.md' (Format-TaskRecord $st) $md
        }
        return
    }
    throw 'changed'
}

function Get-PendingHash($line) {
    if ($line -notmatch '^\s*[-*]\s+\[ \]\s*(\S.*)$') { return '' }
    $body=($Matches[1] -replace '\s+',' ').Trim()
    [long]$fnv=2166136261
    foreach ($c in $body.Substring(0,[math]::Min($body.Length,500)).ToLowerInvariant().ToCharArray()) {
        $fnv=(($fnv -bxor [int]$c)*16777619) -band 4294967295L
    }
    return $fnv.ToString('x8')
}

function Get-ProjectOption($options,$text) {
    if ($text -match '^\d{1,2}$') {
        if ([int]$text -gt 0 -and [int]$text -le $options.Count) { return $options[([int]$text-1)] }
        return
    }
    foreach ($o in $options) { if ($o -eq $text) { return $o } }
}

function Update-ProjectQuestion($dir,$i,$st,$ctx) {
    $id=[string]$i.id
    $q=$st.questions | Where-Object { $_.id -ceq $id } | Select-Object -First 1
    if ($q.answer) { return @{ok=$false;error="Question $id was already answered ($($q.answer.at))."} }
    $pending=Read-ProjectFile $dir '.agent/pending.md'
    if ($i.op -eq 'answer') {
        if (!$q) { return @{ok=$false;error="No question `"$id`" is recorded; op read lists the open ones."} }
        $text=Format-ProjectText $i.answer 500
        if (!$text) { $text=Format-ProjectText $i.text 500 }
        if (!$text) { return @{ok=$false;error='answer needs the user''s answer as `answer`.'} }
        $option=Get-ProjectOption $q.options $text
        if ($option) { $text=$option }
        $q.answer=@{text=$text; via='chat'; at=$ctx.now}
        $ctx.changed=$true
        $result="Recorded the answer to $($id): $text"
        if ($pending -and $q.line_hash) {
            $parts=[regex]::Split($pending,'(\r?\n)')
            for ($k=0; $k -lt $parts.Length; $k+=2) {
                if ((Get-PendingHash $parts[$k]) -cne $q.line_hash) { continue }
                $parts[$k]=($parts[$k].TrimEnd() -replace '\[ \]','[x]')+"; answered: $($text.Substring(0,[math]::Min(300,$text.Length)))"
                $ctx.tick=$parts -join ''
                $ctx.old=$pending
                return "$result Its line in .agent/pending.md was ticked."
            }
        }
        return $result
    }
    if (!$id) {
        $top=0
        foreach ($item in ($st.questions+$st.placeholders)) {
            foreach ($v in $item.id,$item.question) { if ($v -cmatch '^q(\d{1,6})$') { $top=[math]::Max($top,[int]$Matches[1]) } }
        }
        $id="q$($top+1)"
    }
    if ($id -notmatch '^[a-z0-9][a-z0-9_.-]{0,39}$') { return @{ok=$false;error='Not recorded: invalid question id.'} }
    $text=Format-ProjectText $i.text 1000
    if ($i.text -isnot [string] -or !$text) { return @{ok=$false;error='Not recorded: ask needs the question as `text` (one line).'} }
    if ($text.Length -gt 500) { return @{ok=$false;error='Not recorded: the question is longer than 500 characters; shorten it.'} }
    if ($null -ne $i.options -and $i.options -isnot [array]) { return @{ok=$false;error='Not recorded: options must be a list of short texts.'} }
    if ($i.options.Count -eq 1 -or $i.options.Count -gt 6) { return @{ok=$false;error='Not recorded: give 2 to 6 options, or none.'} }
    $options=@()
    foreach ($v in $i.options) {
        $o=Format-ProjectText $v
        if ($v -isnot [string] -or !$o -or $o.Length -gt 80) { return @{ok=$false;error='Not recorded: every option must be a non-empty text of at most 80 characters.'} }
        if ($options -contains $o) { return @{ok=$false;error='Not recorded: the options must differ from each other.'} }
        $options+=$o
    }
    $prefer=Format-ProjectText $i.prefer
    if ($prefer -and $options.Count) {
        $prefer=Get-ProjectOption $options $prefer
        if (!$prefer) { return @{ok=$false;error='Not recorded: prefer must name one of the options (its text or its number).'} }
    }
    $why=Format-ProjectText $i.why
    if ($why.Length -gt 200 -or $prefer.Length -gt 80) { return @{ok=$false;error='Not recorded: shorten why or prefer.'} }
    if (!$why) { $why=$null }
    if (!$prefer) { $prefer=$null }
    if ($i.ContainsKey('needs_user') -and $i.needs_user -isnot [bool]) { return @{ok=$false;error='Not recorded: needs_user must be true or false.'} }
    $needs=$i.needs_user -ne $false
    if (!$needs -and !$prefer) { return @{ok=$false;error='Not recorded: a question that does not need the user needs `prefer`: what you go ahead with.'} }
    if (!$q) {
        if (@($st.questions | Where-Object { !$_.answer }).Count -ge 100) { return @{ok=$false;error='Not recorded: 100 questions are open already; answer or drop some first.'} }
        $q=@{id=$id; session=$ctx.session; asked_at=$ctx.now; answer=$null; line_hash=''}
        $st.questions+=@($q)
    }
    $q.text=$text
    $q.why=$why
    $q.prefer=$prefer
    $q.needs_user=$needs
    if ($options.Count) { $q.options=$options } else { [void]$q.Remove('options') }
    $ctx.changed=$true
    $chosen=if (!$needs) { $prefer } elseif ($prefer) { "waiting (recommended: $prefer)" } else { 'waiting' }
    $others=($options | Where-Object { $_ -ne $prefer }) -join ' / '
    if (!$others) { $others='none listed' }
    $undo=Format-ProjectText $i.undo 200
    if (!$undo) { $undo='not given' }
    $result=if ($needs) { "Question $id recorded. It waits for the user: ask them in your reply too, then record their answer with op answer." } else { "Question $id recorded. It does not need the user: go ahead with `"$prefer`"; the inbox shows it so they can object." }
    if ($pending -cnotmatch "(?m)^\s*[-*]\s+\[ \].*\s$([regex]::Escape($id)):") {
        $ctx.pendingLine=Format-ProjectText "- [ ] $($ctx.date) $($id): $text; chosen for now: $chosen; alternatives: $others; undo: $undo" 1000
        $q.line_hash=Get-PendingHash $ctx.pendingLine
        $result+=' Its line was added to .agent/pending.md.'
    }
    return $result
}

function Invoke-ProjectTask($dir,$i,$session,$observed) {
    $now=[datetime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    $date=$now.Substring(0,10)
    $local=[datetime]::Now
    $day=$local.ToString('yyyy-MM-dd')
    $op=$i.op
    if ($op -cmatch '^plan_(goal|run|set|add)$') { return Set-ProjectPlan $dir $i }
    if ($op -ceq 'decide') {
        $cells=@{}
        $missing=@()
        foreach ($k in 'decision','reason','undo','alternatives') {
            $limit=if ($k -in 'decision','reason') { 300 } else { 200 }
            $cells[$k]=(Format-ProjectText $i[$k] $limit).Replace('|','/')
            if (!$cells[$k] -and $k -ne 'alternatives') { $missing+=$k }
        }
        if ($missing.Count) { return @{ok=$false;error="decide needs $($missing -join ', ')."} }
        if (!$cells.alternatives) { $cells.alternatives='none' }
        $line="- $date | $($cells.decision) | $($cells.reason) | alt: $($cells.alternatives) | undo: $($cells.undo)"
        $name=if (![IO.File]::Exists("$dir\decisions.md") -and [IO.File]::Exists("$dir\notes.md")) { 'notes.md' } else { 'decisions.md' }
        Add-ProjectNote $dir $name $line $false '# Decisions'
        return "Appended to $($name): $line"
    }
    if ($op -ceq 'lesson') {
        $grade=([string]$i.grade).Trim('[]'.ToCharArray()).ToUpperInvariant()
        $missing=@()
        if ($grade -notmatch '^E[0-3]$') { $missing+='grade (E0-E3)' }
        $line="[$grade] $date"
        foreach ($k in 'context','symptom','cause','next') {
            $limit=if ($k -eq 'context') { 120 } else { 400 }
            $v=Format-ProjectText $i[$k] $limit
            if (!$v) { if ($k -ne 'context') { $missing+=$k }; continue }
            $line+=@{context=' '; symptom=' Symptom: '; cause=' Root cause: '; next=' Next time: '}[$k]+$v
            if ($v -notmatch '[.!?]$') { $line+='.' }
        }
        if ($missing.Count) { return @{ok=$false;error="lesson needs $($missing -join ', ')."} }
        Add-ProjectNote $dir '.agent/lessons.md' $line $true
        return "Appended to .agent/lessons.md: $line"
    }
    if ($op -ceq 'report') {
        $body=Protect-ProjectText ([string]$i.report).Trim()
        $body=$body.Substring(0,[math]::Min(6000,$body.Length))
        if ($body -notmatch '(?m)^\s*(?:Report|Expected failure):[ \t]*\S') { return @{ok=$false;error='Nothing was recorded: use "Report:" or "Expected failure: <reason>".'} }
        $name=".agent/reports/$day.md"
        $head="## $($local.ToString('HH:mm')) $($session.Substring(0,[math]::Min(8,$session.Length)))"
        Add-ProjectNote $dir $name "$head`n`n$body" $true
        return "The report is saved in $name (agent-services), out of the chat."
    }
    $raw=Read-ProjectFile $dir '.agent/task-state.json'
    $st=Read-TaskRecord $raw
    $id=Format-ProjectText $i.id 40
    $ctx=@{now=$now; session=$session; date=$date}
    if ($op -ceq 'read') {
        if (!$raw) { return 'No task state is recorded for this project yet.' }
        return Get-TaskResumeNote $st
    } elseif ($op -cin 'ask','answer') {
        $result=Update-ProjectQuestion $dir $i $st $ctx
        if (!$ctx.changed) { return $result }
    } elseif ($op -ceq 'keep_going') {
        $settled=$i.all_remaining_wait_for_user -is [bool] -and $i.all_remaining_wait_for_user
        $waiting=@()
        foreach ($item in $i.waiting) {
            $value=Format-ProjectText $item 80
            if ($value) { $waiting+=[string]$value }
            if ($waiting.Count -ge 20) { break }
        }
        $next=Format-ProjectText $i.next 300
        if (!$next) { $next=$null }
        $st.keep_going=@{rounds=([int]$st.keep_going.rounds+1); settled=$settled; at=$now; waiting=$waiting; next=$next}
        if ($settled) {
            foreach ($t in $st.tasks) {
                if ($t.status -in 'delivered','dropped','waiting_user') { continue }
                $t.status='waiting_user'
                $t.waiting_for=@{kind='user';ref=(Format-ProjectText ($waiting -join ', ') 300);since=$now}
                $t.updated=$now
            }
        }
        $result=if ($settled) { 'Recorded waiting for the user.' } else { 'Recorded remaining work.' }
    } elseif ($op -ceq 'user_equivalent') {
        if ($i.feature -cnotin 'plan','open_questions','lessons','checkpoint','review','requirements','routing' -or $i.where -isnot [string]) {
            return @{ok=$false;error='Supply a known feature and where.'}
        }
        $where=Format-ProjectText $i.where 300
        if (!$st.equivalents) { $st.equivalents=@{} }
        if ($where) {
            $st.equivalents[$i.feature]=@{where=$where;at=$now}
            $result='Recorded project procedure.'
        } else {
            [void]$st.equivalents.Remove($i.feature)
            $result='Forgot project procedure.'
        }
    } elseif ($op -ceq 'silence') {
        $subject=Format-ProjectText $i.subject 200
        if (!$subject) { return @{ok=$false;error='Supply a subject.'} }
        $st.silenced=@($st.silenced | Where-Object { $_.subject -cne $subject -or $_.session -cne $session })
        $st.silenced+=@{subject=$subject;reason=(Format-ProjectText $i.reason 200);session=$session;at=$now}
        $result='Recorded subject for this session. Open work still counts.'
    } elseif ($op -cin 'effect_begin','effect_done') {
        $key=Format-ProjectText $i.key 120
        $old=$st.effects | Where-Object { $_.key -ceq $key } | Select-Object -First 1
        if ($op -eq 'effect_begin') {
            if (!$key) { return @{ok=$false;error='effect_begin needs a key.'} }
            if ($old.state -eq 'executed') { return @{ok=$false;error="Not run again: `"$key`" was already executed at $($old.at) (session $($old.session)). Tell the user it is done; repeat it only if they confirm."} }
            if ($old.state -eq 'started') { return @{ok=$false;error="`"$key`" was already started at $($old.at) (session $($old.session)). Check whether it ran; if it did not, record effect_done with state failed, then begin again."} }
            $kind=Format-ProjectText $i.kind 40
            if (!$kind) { $kind='other' }
            $st.effects=@($st.effects | Where-Object { $_.key -cne $key })+@(@{key=$key; request=(Format-ProjectText $i.request 300); kind=$kind; state='started'; at=$now; session=$session; detail=$null})
            $result="Recorded `"$key`" as started; record effect_done when it has run."
        } else {
            if (!$old) { return @{ok=$false;error="No effect `"$key`" was begun; call effect_begin first."} }
            if ($old.state -ne 'started') { return @{ok=$false;error="`"$key`" is already recorded as $($old.state) at $($old.at); effect_done records only an effect that was begun and not yet finished."} }
            $old.state=if ($i.state -ceq 'failed') { 'failed' } else { 'executed' }
            $old.at=$now
            $old.session=$session
            [void]$old.Remove('untrusted')
            if ($i.detail) { $old.detail=Format-ProjectText $i.detail 300 }
            $result="Recorded `"$key`" as $($old.state)."
        }
    } elseif ($op -ceq 'placeholder_add') {
        if ($i.id -cnotmatch '^([A-Za-z][A-Za-z0-9_]{0,39})-([1-9][0-9]{0,3})$') { return @{ok=$false;error='Not recorded: The placeholder id must look like <question>-<n>, for example q3-1 (n from 1 to 9999).'} }
        $qid=$Matches[1]
        if ($i.question -and $i.question -cne $qid) { return @{ok=$false;error="Not recorded: The placeholder id $id belongs to question $qid, not to the question given."} }
        $q=$st.questions | Where-Object { $_.id -ceq $qid } | Select-Object -First 1
        if (!$q) { return @{ok=$false;error="Not recorded: No recorded question $($qid): record the question first, then its placeholders."} }
        if ($q.answer) { return @{ok=$false;error="Not recorded: Question $qid is already answered: use the real value instead of a placeholder."} }
        if ($q.text -match '\b(?:passwords?|passwd|passphrases?|api[-_ ]?keys?|secrets?|(?:secret|private|ssh)[-_ ]?keys?|(?:access|auth|api|bearer|bot|refresh|session|secret)[-_ ]?tokens?|credentials?|(?:credit|debit)[-_ ]?cards?|(?:card|account|routing)[-_ ]?numbers?|iban|swift|cvv|cvc|ssn|social security|(?:bank|payment)[-_ ]?details)\b') { return @{ok=$false;error="Not recorded: Question $qid asks for a password, key, token, account or payment detail: never a placeholder; that stays a step only the user can do."} }
        if ($st.placeholders | Where-Object { $_.id -ceq $id }) { return @{ok=$false;error="Not recorded: Placeholder $id is already recorded."} }
        if (@($st.placeholders | Where-Object { $_.status -eq 'open' }).Count -ge 100) { return @{ok=$false;error='Not recorded: the task state has no room for this placeholder.'} }
        if ($i.files -isnot [array] -or !$i.files.Count -or $i.files.Count -gt 50) { return @{ok=$false;error='Not recorded: A placeholder needs 1 to 50 file locations ({path, line}).'} }
        $files=@()
        foreach ($loc in $i.files) {
            if (!$loc.path -or $loc.path.Length -gt 300 -or $loc.line -isnot [int] -or $loc.line -lt 1 -or $loc.line -gt 10000000) { return @{ok=$false;error='Not recorded: Each file location needs a path and a line number of 1 or more.'} }
            if ($loc.path -cne (Protect-ProjectText $loc.path)) { return @{ok=$false;error='Not recorded: use short relative paths.'} }
            $null=Get-ProjectPath $dir $loc.path
            $files+=@{path=(Format-ProjectText $loc.path 300); line=$loc.line}
        }
        if ($i.fake -isnot [string] -or !$i.fake.Trim() -or $i.fake.Length -gt 200) { return @{ok=$false;error='Not recorded: A placeholder needs a visibly fake value of 1 to 200 characters (for example a .test host).'} }
        if ($i.fake -cne (Protect-ProjectText $i.fake) -or $i.fake -match '(?:^|[^a-z])(?:passwords?|passwd|passphrase|secrets?|tokens?|apikey|api[-_ ]?key|private[-_ ]?key|credentials?|cvv|ssn|iban)(?:[^a-z]|$)') { return @{ok=$false;error='Not recorded: The fake value looks like a secret (a password, key or token): never use a placeholder for one; use a plainly fake value, or leave that step to the user.'} }
        $st.placeholders+=@{id=$id; question=$qid; files=$files; fake=$i.fake; status='open'; filled_at=$null}
        $result="Placeholder $id recorded as open; mark it in code as AGENT_PLACEHOLDER($id)."
    } elseif ($op -cin 'deliver','placeholder_filled') {
        $seen=[Collections.Generic.HashSet[string]]::new()
        foreach ($p in $st.placeholders) {
            foreach ($loc in $p.files) {
                if (!$seen.Add($loc.path) -or $seen.Count -gt 50) { continue }
                $body=Read-ProjectFile $dir $loc.path 1048576
                if ($op -eq 'deliver' -and $body -cmatch 'AGENT_PLACEHOLDER\([^()\r\n]{0,64}\)') { return @{ok=$false;error="Not delivered: placeholder markers are still in the code: $($loc.path)."} }
                if ($op -eq 'placeholder_filled' -and $body -and $body.Contains("AGENT_PLACEHOLDER($id)")) { return @{ok=$false;error="Not marked filled: AGENT_PLACEHOLDER($id) is still in $($loc.path)."} }
            }
        }
        if ($op -eq 'placeholder_filled') {
            $p=$st.placeholders | Where-Object { $_.id -ceq $id } | Select-Object -First 1
            if (!$p) { return @{ok=$false;error="No placeholder `"$id`" is recorded."} }
            $p.status='filled'
            $p.filled_at=$now
            $result="Placeholder $id recorded as filled."
        } else {
            $open=@(foreach ($p in $st.placeholders) {
                if ($p.status -ne 'filled') { "$($p.id) ($(@(foreach ($f in $p.files) { "$($f.path):$($f.line)" }) -join ', '))" }
            })
            if ($open.Count) { return @{ok=$false;error="Not delivered: placeholders still open: $($open -join '; '). Fill them, run the tests, call placeholder_filled, then deliver."} }
            $id=Format-ProjectText $i.task 40
            $active=@($st.tasks | Where-Object { $_.status -notin 'delivered','dropped' })
            if (!$id -and $active.Count -eq 1) { $id=$active[0].id }
            if (!$id) {
                $top=0
                foreach ($t in $st.tasks) { if ($t.id -cmatch '^t(\d{1,9})$') { $top=[math]::Max($top,[int]$Matches[1]) } }
                $id="t$($top+1)"
            }
            $task=$st.tasks | Where-Object { $_.id -ceq $id } | Select-Object -First 1
            if (!$task) { $task=@{id=$id; agents=@()}; $st.tasks+=@($task) }
            $summary=Format-ProjectText $i.summary
            if ($i.title) { $task.title=Format-ProjectText $i.title 200 }
            elseif (!$task.title) { $task.title=Format-ProjectText $summary 80 }
            $files=@(foreach ($f in ($i.files | Select-Object -First 50)) {
                $path=if ($f -is [string]) { $f } else { $f.path }
                $null=Get-ProjectPath $dir $path
                Format-ProjectText $path 300
            })
            $task.updated=$now
            $task.session=$session
            $task.next=$task.waiting_for=$null
            $task.result=@{at=$now; summary=$summary; files=$files}
            $task.status='delivered'
            $result="Task $id recorded as delivered."
        }
    } else { return @{ok=$false;error='Unknown op; use one of: user_equivalent, keep_going, silence, deliver, effect_begin, effect_done, placeholder_add, placeholder_filled, ask, answer, read, plan_goal, plan_add, plan_set, plan_run, decide, lesson, report.'} }
    if ($op -notin 'user_equivalent','keep_going','silence') { $st.keep_going.settled=$false }
    Save-TaskRecord $dir $st $raw $now
    try {
        if ($ctx.pendingLine) { Add-ProjectNote $dir '.agent/pending.md' $ctx.pendingLine }
        if ($ctx.tick) { Write-ProjectFile $dir '.agent/pending.md' $ctx.tick $ctx.old }
        if ($op -eq 'deliver') {
            $slug=($id -creplace '[^A-Za-z0-9_-]+','_').Trim('_')
            if (!$slug) { $slug='task' }
            $decisions=Read-ProjectFile $dir 'decisions.md'
            if (!$decisions) { $decisions=Read-ProjectFile $dir 'notes.md' }
            $since=$date
            $prior=$st.tasks | Where-Object { $_.id -cne $id -and $_.status -eq 'delivered' -and $_.result } | ForEach-Object { $_.result.at } | Sort-Object | Select-Object -Last 1
            if ($prior -match '^\d{4}-\d\d-\d\d') { $since=$prior.Substring(0,10) }
            $scope=($files | Select-Object -First 10) -join ', '
            if (!$scope) { $scope='<write: the files changed>' }
            $draft=@('Draft delivery report (agent-services)',"Result: $summary","Files: $scope",'Regression check (runs this session saw):')
            $runs=@()
            try {
                $data=$json.DeserializeObject((Read-ProjectFile $dir '.agent/evidence.json' 524288))
                if ($data.v -eq 1) {
                    $runs=@($data.receipts | Where-Object {
                        $_.session -ceq $session -and $_.kind -cin 'test','lint','typecheck','build','check' -and $_.program -match '^[a-z0-9_.-]{1,40}$'
                    })
                }
            } catch {}
            if ($observed) { $runs+=$observed }
            if (!$runs.Count) { $draft+='- no test, lint, typecheck or build run seen' }
            foreach ($run in ($runs | Select-Object -Last 8)) {
                $outcome=if ($run.ok -isnot [bool]) { 'outcome unknown' } elseif ($run.ok) { 'passed' } else { 'failed' }
                $actor=if ($run.agent) { ' (subagent)' } else { '' }
                $draft+="- $($run.kind) $($run.program)$($actor): $outcome"
            }
            $kinds=@(foreach ($run in $runs) { $run.kind })
            $unrun=@('test','lint','typecheck','build' | Where-Object { $kinds -notcontains $_ })
            if ($unrun.Count) { $draft+="- not checked: no $($unrun -join ', ') run seen" }
            $draft+="Key decisions (decisions file, dated $since or later):"
            $recent=@($decisions -split '\r?\n' | Where-Object { $_ -match '^- \d{4}-\d\d-\d\d' -and $_.Substring(2,10) -ge $since } | Select-Object -Last 8)
            if (!$recent.Count) { $draft+='- none recorded' }
            foreach ($line in $recent) { $draft+=Format-ProjectText $line 200 }
            $review='no review subagent seen'
            try {
                $ledger=$json.DeserializeObject((Read-ProjectFile $dir '.agent/jobs.json' 524288))
                $cutoff=[datetimeoffset]::Parse($since+'T00:00:00Z').ToUnixTimeMilliseconds()
                if ($ledger.v -eq 1) {
                    foreach ($job in $ledger.jobs) {
                        if ($job.kind -eq 'subagent' -and $job.started_at -ge $cutoff -and $job.title -match '^(?:final-review|deep-review|code-review|review)\b') {
                            $review="$(Format-ProjectText $job.title 80) $(Format-ProjectText $job.status 40)"
                        }
                    }
                }
            } catch {}
            $draft+="Code review: $review <write: findings and how they were handled>"
            $pendingCount=@((Read-ProjectFile $dir '.agent/pending.md') -split '\r?\n' | Where-Object { $_ -match '^\s*[-*]\s+\[ \]\s*\S' }).Count
            if ($pendingCount) { $draft+="Open decisions in .agent/pending.md: $pendingCount" }
            $draft+=''
            for ($n=1; $n -le 99; $n++) {
                $suffix=if ($n -gt 1) { "-$n" } else { '' }
                $name=".agent/deliveries/$day-$slug$suffix.md"
                if ($null -ne (Read-ProjectFile $dir $name)) { continue }
                Write-ProjectFile $dir $name (Protect-ProjectText ($draft -join "`n")) $null
                return "$result The draft delivery report is saved in $name. Complete its <write: ...> parts in that file."
            }
            return @{ok=$false;error="$result The draft delivery report could not be saved."}
        }
    } catch { return @{ok=$false;error="$result The accompanying project note could not be saved."} }
    return $result
}

function Invoke-ProjectOperation($e,$s) {
    if ($e.op -cnotin 'task','undo','jobs','status') { return }
    $dir=Get-ProjectRoot $e.cwd
    if ($e.op -in 'jobs','status') {
        $raw=Read-ProjectFile $dir '.agent/jobs.json' 524288
        $jobs=@()
        if ($null -ne $raw) {
            $ledger=$json.DeserializeObject($raw)
            if ($ledger.v -ne 1 -or $ledger.jobs -isnot [array]) { throw 'jobs' }
            $jobs=$ledger.jobs
        }
        $active=@($jobs | Where-Object { $_.status -in 'running','waiting','stalled' })
        if ($e.op -eq 'jobs') {
            if ($e.args.Count -and ($e.args.Count -ne 1 -or $e.args[0] -cne 'all')) { return }
            if (!$e.args.Count) { $jobs=$active }
            $rows=@(foreach ($j in ($jobs | Select-Object -Last 200)) {
                @{id=(Format-ProjectText $j.id 80);title=(Format-ProjectText $j.title 100)
                    kind=(Format-ProjectText $j.kind 30);status=(Format-ProjectText $j.status 30)}
            })
            return @{jobs=$rows}
        }
        $st=Read-TaskRecord (Read-ProjectFile $dir '.agent/task-state.json')
        $runs=@()
        if ($s.runs) { $runs=$s.runs }
        return @{local_hooks='observed'; calls=[int]$s.calls; last_edit=$s.edit; checks=$runs; active_jobs=$active.Count; checkpoint_judge=[bool]$s.judge; usage=$s.usage; limits=$(if ($s.limits) { $s.limits } else { @{} }); cache_pct=$s.cachePct
            open_decisions=@($st.questions | Where-Object { !$_.answer }).Count}
    }
    $session=if ($s.session) { $s.session } else { 'codex' }
    if ($e.op -eq 'task') {
        $i=Read-Event
        if ($i.op -isnot [string]) { return @{ok=$false;error='Expected a task JSON object with op.'} }
        if ($i.op -ceq 'read') { return @{result=(Invoke-ProjectTask $dir $i $session)} }
    } elseif ($e.args[0] -ceq 'list') { return Invoke-ProjectUndo $dir $e.args $s }
    [void][IO.Directory]::CreateDirectory((Get-ProjectPath $dir '.agent'))
    $lock=Get-ProjectPath $dir '.agent/codex-project.lock'
    if (!(Enter-StoreLock $lock 10)) { return @{ok=$false;error='Project busy. Retry after the other operation finishes.'} }
    try {
        if ($e.op -eq 'undo') {
            $name=".agent/codex-preview-$(Get-Digest $session).json"
            $old=Read-ProjectFile $dir $name 1024
            $s.preview=if ($old) { $json.DeserializeObject($old) } else { $null }
            $answer=Invoke-ProjectUndo $dir $e.args $s
            $file=Get-ProjectPath $dir $name
            if ($answer.preview_id) {
                $tmp="$file.$([guid]::NewGuid().ToString('N')).tmp"
                try {
                    [IO.File]::WriteAllText($tmp,$json.Serialize($s.preview),$utf8)
                    if ($null -eq $old) { [IO.File]::Move($tmp,$file) }
                    else { [IO.File]::Replace($tmp,$file,[Management.Automation.Language.NullString]::Value,$true) }
                } finally { [IO.File]::Delete($tmp) }
            } elseif (!$s.preview -and $old) { [IO.File]::Delete($file) }
            if ($answer.result) { return @{ok=$false;error=$answer.result} }
            return $answer
        }
        $result=Invoke-ProjectTask $dir $i $session $s.runs
        if ($result -is [hashtable]) { return $result }
        return @{result=$result}
    } finally { [IO.File]::Delete($lock) }
}

function Get-TaskResumeNote($st) {
    $groups=[ordered]@{}
    $waiting=@(foreach ($t in $st.tasks) {
        if ($t.status -ne 'waiting_user') { continue }
        $line="$($t.id): $($t.title)"
        if ($t.waiting_for.ref) { $line+=" (waiting for $($t.waiting_for.ref))" }
        $line
    })
    $waiting+=@(foreach ($q in $st.questions) { if (!$q.answer) { "$($q.id): $($q.text)" } })
    $groups['Waiting for the user:']=$waiting
    $groups['Answers that arrived:']=@($st.questions | Where-Object { $_.answer } | Sort-Object { $_.answer.at } -Descending | Select-Object -First 5 | ForEach-Object {
        "$($_.id): $($_.answer.text) ($($_.answer.via), $($_.answer.at))"
    })
    $groups['Next steps:']=@(foreach ($t in $st.tasks) {
        if ($t.next -and $t.status -notin 'waiting_user','delivered','dropped') { "$($t.id): $($t.next)" }
    })
    $groups['Open placeholders:']=@(foreach ($p in $st.placeholders) {
        if ($p.status -ne 'open') { continue }
        $paths=@(foreach ($f in $p.files) { "$($f.path):$($f.line)" })
        "$($p.id) for $($p.question): $($paths -join ', ') (fake $($p.fake))"
    })
    $groups['Live agents:']=@(foreach ($t in $st.tasks) {
        foreach ($a in $t.agents) { if ($a.status -eq 'running') { "$($a.id) ($($a.type), $($a.description)) for $($t.id)" } }
    })
    $groups['Last side effects executed:']=@($st.effects | Where-Object { $_.state -eq 'executed' } | Sort-Object { $_.at } -Descending | Select-Object -First 5 | ForEach-Object {
        "$($_.key): $($_.request) ($($_.at))"
    })
    $out="agent-services task state (a plugin note from this project's .agent/task-state.json, not the user's words):"
    $foot='Full state: .agent/task-state.md'
    $limit=1500-$foot.Length-1-"`n- and 9999 more".Length
    $any=$false
    foreach ($title in $groups.Keys) {
        if (!$groups[$title].Count) { continue }
        if ($out.Length+$title.Length+1 -gt $limit) { break }
        $out+="`n$title"
        $any=$true
        $shown=0
        foreach ($item in $groups[$title]) {
            $line=Format-ProjectText $item 200
            if ($out.Length+$line.Length+3 -gt $limit) { break }
            $out+="`n- $line"
            $shown++
        }
        if ($shown -lt $groups[$title].Count) { $out+="`n- and $($groups[$title].Count-$shown) more"; break }
    }
    if (!$any) { return 'No open items in the task state.' }
    return "$out`n$foot"
}
