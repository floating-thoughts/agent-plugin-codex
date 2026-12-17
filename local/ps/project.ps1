# events Operation SessionStart UserPromptSubmit PreCompact SessionEnd Stop SubagentStart SubagentStop

if ($name -eq 'Operation') {
    . "$modulesDir\project_ops.ps1"
    . "$modulesDir\project_git.ps1"
}

function Get-ProjectRoot($cwd) {
    $dir=$cwd
    for ($k=0; $k -lt 9; $k++) {
        if ([IO.File]::Exists("$dir\agent-state.md") -or [IO.Directory]::Exists("$dir\.git") -or [IO.File]::Exists("$dir\.git")) { break }
        $parent=[IO.Directory]::GetParent($dir)
        if (!$parent -or $k -eq 8) { $dir=$cwd; break }
        $dir=$parent.FullName
    }
    if (![IO.Directory]::GetParent($dir) -or $dir -in $HOME,$env:USERPROFILE,$env:TEMP,$env:TMP,$env:TMPDIR) { throw 'root' }
    return $dir
}

function Get-ProjectPath($dir,[string]$name) {
    foreach ($part in $name -split '[/\\]') {
        if (!$part -or $part -match '[:\x00-\x1f]|[. ]$|^\.git$') { throw 'path' }
        $dir=[IO.Path]::Combine($dir,$part)
        $attr=[IO.FileInfo]::new($dir).Attributes
        if ([int]$attr -ne -1 -and ($attr -band [IO.FileAttributes]::ReparsePoint)) { throw 'link' }
    }
    return $dir
}

function Read-ProjectFile($dir,$name,$max=262144) {
    $path=Get-ProjectPath $dir $name
    if (![IO.File]::Exists($path)) { return $null }
    if ([IO.FileInfo]::new($path).Length -gt $max) { throw 'size' }
    $value=$utf8.GetString([IO.File]::ReadAllBytes($path))
    if ($value.Contains([char]0)) { throw 'encoding' }
    return $value
}

function Write-ProjectFile($dir,$name,[string]$body,$old) {
    $path=Get-ProjectPath $dir $name
    $max=if ($name -eq '.agent/jobs.json') { 524288 } else { 262144 }
    if ($utf8.GetByteCount($body) -gt $max -or ![object]::Equals((Read-ProjectFile $dir $name $max),$old)) { throw 'changed' }
    if ($body -ceq $old) { return }
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
    if ($name.StartsWith('.agent/')) {
        $ignore=Get-ProjectPath $dir '.agent/.gitignore'
        if (![IO.File]::Exists($ignore)) {
            $stream=[IO.File]::Open($ignore,'CreateNew','Write','None')
            try {
                $bytes=$utf8.GetBytes("jobs.json`nevidence.json`naudit*.jsonl`ntask-state.json`ntask-state.md`nhandover.md`n*.bad-*`nmemory-facts.json`n")
                $stream.Write($bytes,0,$bytes.Length)
            } finally { $stream.Dispose() }
        }
    }
    $tmp="$path.$([guid]::NewGuid().ToString('N')).tmp"
    try {
        [IO.File]::WriteAllText($tmp,$body,$utf8)
        if ($null -eq $old) { [IO.File]::Move($tmp,$path) }
        else { [IO.File]::Replace($tmp,$path,[Management.Automation.Language.NullString]::Value,$true) }
    } finally { [IO.File]::Delete($tmp) }
}

function Protect-ProjectText([string]$value) {
    $value=$value -replace '-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*','[hidden]'
    return $value -replace '(?:\b(?:password|passwd|token|secret|api[_ -]?key|authorization|bearer)\s*[:= ]\s*|https?://[^/\s]+:)[^\r\n]+|\{\{secret:[^}]*\}\}|(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{8,}|[a-f0-9]{32,}|[A-Za-z0-9+/=_-]{40,}', '[hidden]'
}

function Format-ProjectText([string]$value,$limit=600) {
    $v=Protect-ProjectText (($value -replace '\s+',' ').Trim())
    if ($v.Length -le $limit) { return $v }
    $n=$limit-3
    if ([char]::IsHighSurrogate($v[$n-1])) { $n-- }
    return $v.Substring(0,$n)+'...'
}

function Add-ProjectNote($dir,$name,$body,$paragraph=$false,$head='') {
    $old=Read-ProjectFile $dir $name
    $nl=if ($old -match '\r\n') { "`r`n" } else { "`n" }
    $prefix=[string]$old
    if (!$old -and $head) { $prefix="$head$nl$nl" }
    if ($prefix -and !$prefix.EndsWith("`n")) { $prefix+=$nl }
    if ($paragraph -and $old -and $prefix -notmatch '\n[ \t]*\r?\n$') { $prefix+=$nl }
    Write-ProjectFile $dir $name ($prefix+($body -replace '\r?\n',$nl)+$nl) $old
}

function Get-ProjectPlan($text) {
    $lines=[Collections.Generic.List[string]]::new()
    $lines.AddRange([string[]]([string]$text -split '\r?\n'))
    if ($lines.Count -and !$lines[-1]) { $lines.RemoveAt($lines.Count-1) }
    $p=@{lines=$lines; goal=''; steps=@(); first=-1; plan=-1; goalAt=-1; end=$lines.Count; last=-1; running=$false}
    $seen=[Collections.Generic.HashSet[string]]::new()
    $section=''
    for ($k=0; $k -lt $lines.Count; $k++) {
        $line=$lines[$k]
        if ($line.Length -gt 500) { continue }
        if ($p.first -lt 0 -and $line.Trim()) {
            $p.first=$k
            $p.running=$line -match '^\uFEFF?\s*phase\s*:\s*running\s*$'
        }
        if ($line -match '^\s{0,3}(#{1,6})\s+(.*)$') {
            if ($Matches[1].Length -gt 3) { continue }
            $heading=if ($Matches[1].Length -gt 1) { $Matches[2].Trim() } else { '' }
            if ($section -eq 'goal') { $p.end=$k }
            $section=''
            if ($heading -match '^goals?\b' -and $p.goalAt -lt 0) { $p.goalAt=$k; $section='goal' }
            if ($heading -match '^plan\b') {
                $section='plan'
                if ($p.plan -lt 0) { $p.plan=$k }
            }
            continue
        }
        if ($section -eq 'goal' -and $line.Trim()) { $p.goal=($p.goal+"`n"+$line.Trim()).Trim() }
        if ($section -ne 'plan') { continue }
        if ($line -match '^\s*(?:[-*+]|\d{1,3}[.)]) +\S') { $p.last=$k }
        if ($line -cnotmatch '^(\s*(?:[-*+]|\d{1,3}[.)]) +\[)([ xX~])(\] +)([A-Za-z0-9][A-Za-z0-9_.-]{0,39}) *: *(.*)$') { continue }
        if (!$seen.Add($Matches[4]) -or $seen.Count -gt 1000) { continue }
        $step=@{id=$Matches[4]; text=$Matches[5].Trim(); prefix=$Matches[1]; box=$Matches[2]; suffix=$Matches[3]; at=$k; deps=@(); owns=@(); evidence=''}
        $step.status=@{' '='todo'; '~'='running'; x='done'}[$step.box]
        for ($g=0; $g -lt 6; $g++) {
            if ($step.text -notmatch '^(.*)\(\s*(after|owns|evidence)\s*:\s*([^()]*)\)\s*$') { break }
            $step.text=$Matches[1].Trim()
            $field=$Matches[2]
            $v=$Matches[3].Trim()
            if ($field -eq 'evidence') { $step.evidence=$v }
            else {
                if ($field -eq 'after') { $field='deps' }
                $step[$field]=@($v -split '[,\s]+' | Where-Object { $_ } | Select-Object -First 50)
            }
        }
        $p.steps+=$step
    }
    return $p
}

function Read-TaskRecord($raw) {
    $base=@{v=1; rev=0; updated=''; tasks=@(); effects=@(); questions=@(); placeholders=@(); silenced=@(); steps=$null
        keep_going=@{rounds=0; settled=$false; at=$null; waiting=@(); next=$null}}
    if ($null -eq $raw) { return $base }
    $record=$json.DeserializeObject($raw)
    if ($record.v -isnot [int] -or $record.v -ne 1 -or $record.rev -isnot [int] -or $record.rev -lt 0) { throw 'foreign' }
    foreach ($key in 'tasks','effects','questions','placeholders') {
        if ($record[$key] -isnot [array]) { throw 'foreign' }
    }
    foreach ($key in $record.Keys) {
        if (!$base.ContainsKey($key) -and $key -cnotin 'untrusted','equivalents') { throw 'foreign' }
        $base[$key]=$record[$key]
    }
    foreach ($item in ($base.questions+$base.tasks)) { if ($item.id -isnot [string] -or !$item.id) { throw 'foreign' } }
    foreach ($item in $base.effects) { if ($item.key -isnot [string] -or !$item.key) { throw 'foreign' } }
    foreach ($item in $base.placeholders) {
        if ($item.id -cnotmatch '^[A-Za-z][A-Za-z0-9_]{0,39}-[1-9][0-9]{0,3}$') { throw 'foreign' }
    }
    return $base
}

function Read-ProjectTail($e) {
    try {
        $path=$e.transcript_path
        if (!$path -or $path -notmatch '\.jsonl$' -or ![IO.Path]::IsPathRooted($path) -or $path -match '^[\\/]{2}') { return }
        if ([IO.FileInfo]::new($path).Attributes -band [IO.FileAttributes]::ReparsePoint) { return }
        $stream=[IO.File]::Open($path,'Open','Read','ReadWrite')
        try {
            $size=[int][math]::Min(1048576L,$stream.Length)
            $stream.Position=$stream.Length-$size
            $buf=[byte[]]::new($size)
            $count=$stream.Read($buf,0,$size)
        } finally { $stream.Dispose() }
        foreach ($line in ([Text.Encoding]::UTF8.GetString($buf,0,$count) -split "`n")) {
            if ($line -notmatch 'user_message|token_count|"compacted"|context_compacted') { continue }
            try {
                $row=$json.DeserializeObject($line)
                if ($row.type -eq 'compacted') { @{type='context_compacted'} }
                elseif ($row.type -eq 'event_msg' -and $row.payload) { $row.payload }
            } catch {}
        }
    } catch {}
}

function Get-ProjectTranscript($e,$s,$compact) {
    if ($e.agent_id) { return }
    $rows=@(Read-ProjectTail $e)
    $notes=@()
    $now=[datetimeoffset]::UtcNow.ToUnixTimeSeconds()
    if ($e.transcript_path) {
        $data=$null
        foreach ($row in $rows) { if ($row.type -eq 'token_count' -and $row.rate_limits) { $data=$row.rate_limits } }
        $s.limits=@{}
        if ($data -and (!$data.limit_id -or $data.limit_id -ceq 'codex')) {
            foreach ($key in 'primary','secondary') {
                $w=$data.$key
                $n=$w.used_percent
                $at=$w.resets_at
                if (($n -is [int] -or $n -is [decimal] -or $n -is [double] -or $n -is [long]) -and
                    $n -ge 0 -and $n -le 100 -and ($at -is [int] -or $at -is [long]) -and
                    $at -gt $now -and $at -le $now+32*86400) {
                    $s.limits[$key]=@{used_percent=$n; resets_at=$at}
                }
            }
        }
    }
    if ($e.hook_event_name -eq 'UserPromptSubmit' -and ($null -eq $e.source -or $e.source -cin 'user','composer')) {
        foreach ($key in 'primary','secondary') {
            $w=$s.limits.$key
            if (!$w -or $w.used_percent -lt 80 -or $w.resets_at -le $now) { continue }
            $band=if ($w.used_percent -ge 95) { 95 } else { 80 }
            $id="$($w.resets_at)/$band"
            if ($s[$key+'Alert'] -eq $id) { continue }
            $s[$key+'Alert']=$id
            $stamp=[datetimeoffset]::FromUnixTimeSeconds($w.resets_at).UtcDateTime.ToString('yyyy-MM-ddTHH:mm:ssZ')
            $notes+="Observed $key usage $($w.used_percent)%, reset $stamp. Verify in /status."
        }
    }
    $info=$null
    foreach ($row in $rows) { if ($row.type -eq 'token_count' -and $row.info) { $info=$row.info } }
    if ($info) {
        $usage=@{}
        $fields=@{context_tokens=$info.last_token_usage.total_tokens; window=$info.model_context_window}
        foreach ($key in 'total_tokens','input_tokens','cached_input_tokens','output_tokens','reasoning_output_tokens') {
            if ($info.total_token_usage) { $fields[$key]=$info.total_token_usage[$key] }
        }
        foreach ($key in $fields.Keys) {
            $n=$fields[$key]
            if (($n -is [int] -or $n -is [long]) -and $n -ge 0 -and $n -le 9007199254740991) { $usage[$key]=$n }
        }
        if ($usage.window -and $null -ne $usage.context_tokens) {
            $usage.context_pct=[math]::Floor(100.0*$usage.context_tokens/$usage.window+0.5)
        }
        if ($usage.Count) { $s.usage=$usage }
        $tokens=$info.last_token_usage.input_tokens
        $cached=$info.last_token_usage.cached_input_tokens
        if (($tokens -is [int] -or $tokens -is [long]) -and $tokens -ge 1024 -and $tokens -le 9007199254740991 -and
            ($cached -is [int] -or $cached -is [long]) -and $cached -ge 0 -and $cached -le $tokens) {
            $pct=[math]::Floor(100.0*$cached/$tokens+0.5)
            if ($s.cachePct -ge ($pct+50) -and !$s.cacheWarned) {
                $s.cacheWarned=$true
                $notes+="Cached input fell from $($s.cachePct)% to $pct%. Check for compaction or changed context. The cause is unconfirmed."
            }
            $s.cachePct=$pct
        }
    }
    if (!$compact) { return ($notes -join [char]10) }
    $rules=$last=@()
    foreach ($row in $rows) {
        if ($row.type -eq 'context_compacted') {
            if ($rules.Count) { $last=$rules }
            $rules=@()
        }
        if ($row.type -ne 'user_message' -or $row.message -isnot [string]) { continue }
        $origin=if ($row.origin -is [string]) { $row.origin } else { $row.origin.kind }
        if ($row.isMeta -or $row.isCompactSummary -or ($row.origin -and $origin -notin 'user','composer','human') -or
            $row.message -match '<(system-reminder|task-notification|user-prompt-submit-hook|cross-session-message|local-command-stdout|local-command-stderr|command-message)\b') { continue }
        $fence=$false
        foreach ($line in ($row.message -split '\r?\n')) {
            if ($line -match '^\s*\x60\x60\x60') { $fence=!$fence }
            if (!$fence -and $line.Length -le 300 -and $line.Trim() -match '^(?:always|never|please|do not|don''t|must|only|avoid|use|reply|respond|for this (?:thread|session)|in this (?:thread|session)|rules?)\b|^(?:\u8bf7|\u8acb|\u59cb\u7ec8|\u4e0d\u8981|\u7981\u6b62|\u52a1\u5fc5|\u5fc5\u987b|\u53ea\u7528|\u6c38\u8fdc|\u8bb0\u4f4f|\u89c4\u5219|\u672c\u6b21|\u8fd9\u4e2a\u4f1a\u8bdd|\u7528\u4e2d\u6587)' -and $line -ceq (Protect-ProjectText $line)) { $rules+=$line.Trim() }
        }
    }
    if ($last.Count) { $rules=$last }
    if ($rules.Count) {
        $text=($rules | Select-Object -Last 6) -join "`n"
        $notes+="Possible user rules from this thread before compaction:`n"+$text.Substring(0,[math]::Min(1000,$text.Length))
    }
    return ($notes -join [char]10)
}

function Get-ProjectOverview($dir) {
    $p=Get-ProjectPlan (Read-ProjectFile $dir 'agent-state.md')
    if (!$p.steps.Count) {
        $legacy=Read-ProjectFile $dir '.agent/steps.json'
        if ($legacy) { $p.steps=@($json.DeserializeObject($legacy).steps | Where-Object { $_.id -is [string] }) }
    }
    $p.done=@($p.steps | Where-Object { $_.status -eq 'done' }).Count
    $p.st=Read-TaskRecord (Read-ProjectFile $dir '.agent/task-state.json')
    return $p
}

function Save-ProjectHandover($e) {
    if ($e.agent_id) { return }
    try {
        $dir=Get-ProjectRoot $e.cwd
        $p=Get-ProjectOverview $dir
        $raw=Read-ProjectFile $dir '.agent/jobs.json' 524288
        $jobs=@()
        if ($raw) { $jobs=$json.DeserializeObject($raw).jobs }
        $groups=[ordered]@{
            Steps=@($p.steps | Where-Object { $_.status -ne 'done' })
            Questions=@($p.st.questions | Where-Object { !$_.answer })
            Jobs=@($jobs | Where-Object { $_.session -ceq $e.session_id -and $_.status -eq 'running' })
        }
        $lines=@()
        foreach ($key in $groups.Keys) {
            $ids=@(foreach ($x in $groups[$key]) { if ($x.id -cmatch '^[A-Za-z0-9_.:-]{1,80}$') { $x.id } })
            if ($ids.Count) { $lines+="$($key): $(($ids | Select-Object -First 20) -join ', ')" }
        }
        $name='.agent/handover.md'
        $old=Read-ProjectFile $dir $name
        $header="<!-- agent-services Codex $(Get-Digest $e.session_id) -->`n"
        if (($null -ne $old -and !$old.StartsWith($header)) -or (!$lines.Count -and !$old)) { return }
        Write-ProjectFile $dir $name ($header+$e.hook_event_name+"`n"+($lines -join "`n")+"`n") $old
    } catch {}
}

function Invoke-ProjectPreCompact($e,$s) { Save-ProjectHandover $e }
function Invoke-ProjectSessionEnd($e,$s) { Save-ProjectHandover $e }

function Invoke-ProjectSessionStart($e,$s) {
    if ($e.agent_id) { return }
    if (!$s.spanStart) { $s.spanStart=[datetimeoffset]::UtcNow.ToUnixTimeMilliseconds() }
    $s.session=$e.session_id
    $lines=@()
    try {
        $dir=Get-ProjectRoot $e.cwd
        $p=Get-ProjectOverview $dir
        $st=$p.st
        if ([IO.File]::Exists("$dir\.agent\handover.md")) { $lines+='Check .agent/handover.md against current project state.' }
        $s.done=$p.done
        $jobs=@()
        $raw=Read-ProjectFile $dir '.agent/jobs.json' 524288
        if ($raw) {
            $ledger=$json.DeserializeObject($raw)
            if ($ledger.v -eq 1) { $jobs=$ledger.jobs }
        }
        $groups=[ordered]@{}
        if ($p.goal) { $groups.Goal=@($p.goal) }
        $groups['Open steps']=@(foreach ($x in $p.steps) { if ($x.status -ne 'done') { "$($x.id): $($x.text)" } })
        $groups['Running jobs']=@(foreach ($x in $jobs) { if ($x.status -eq 'running') { "$($x.id): $($x.title)" } })
        $qs=@(foreach ($q in $st.questions) { if (!$q.answer) { "$($q.id): $($q.text)" } })
        foreach ($line in ((Read-ProjectFile $dir '.agent/pending.md') -split '\r?\n')) {
            if ($line -match '^\s*[-*]\s+\[ \]\s*(\S.*)$') {
                $body=$Matches[1]
                if (!($st.questions | Where-Object { $body.Contains("$($_.id):") })) { $qs+=$body }
            }
        }
        $groups['Open questions']=$qs
        $groups.Next=@(foreach ($t in $st.tasks) { if ($t.status -notin 'delivered','dropped') { if ($t.next) { $t.next } else { $t.title } } })
        $groups['Open placeholders']=@(foreach ($x in $st.placeholders) { if ($x.status -eq 'open') { $x.id } })
        $cutoff=[datetimeoffset]::UtcNow.AddDays(-1)
        $delivery=@($st.tasks | Where-Object {
            try { $_.status -eq 'delivered' -and $_.result -and [datetimeoffset]::Parse($_.result.at) -ge $cutoff } catch { $false }
        } | Select-Object -Last 1 | ForEach-Object { if ($_.title) { $_.title } else { $_.id } })
        $delivery+=@(foreach ($x in $jobs) {
            $when=if ($x.ended_at) { $x.ended_at } elseif ($x.updated_at) { $x.updated_at } else { $x.last_activity_at }
            if ($x.status -eq 'done_unverified' -and $when -ge $cutoff.ToUnixTimeMilliseconds()) { $x.title }
        })
        $groups['Delivery waiting']=$delivery
        foreach ($key in $groups.Keys) {
            if ($groups[$key].Count) {
                $items=@($groups[$key] | Select-Object -First 4 | ForEach-Object { Format-ProjectText $_ 100 })
                $lines+="$($key): $($items -join '; ')"
            }
        }
    } catch {}
    if ($lines.Count) { return @{context="Local project notes (unverified):`n"+($lines -join "`n")} }
}

function Get-ProjectPhase($text) {
    if ($text -match '\b(?:test(?:s|ing)?|pytest|verify|regression)\b') { return 'test' }
    if ($text -match '\b(?:review|audit)\b') { return 'review' }
    if ($text -match '\b(?:deliver(?:y)?|ship|release|publish)\b') { return 'deliver' }
    if ($text -match '\b(?:implement|mockup|refactor|add a module)\b') { return 'implement' }
}

function Invoke-ProjectUserPromptSubmit($e,$s) {
    if ($e.agent_id) { return }
    $s.session=$e.session_id
    $prompt=$e.prompt.Trim()
    if ($null -ne $e.source -and $e.source -notin 'user','composer') { return }
    if ($prompt -match '^checkpoint judge (on|off)$') {
        $s.judge=$Matches[1] -eq 'on'
        if ($s.judge) { return @{context='Checkpoint review enabled for this thread.'} }
        return @{context='Counters only for this thread.'}
    }
    $now=[datetimeoffset]::UtcNow.ToUnixTimeMilliseconds()
    if (!$s.spanStart) { $s.spanStart=$now }
    $backAfterGap=$false
    if ($s.promptTurn -cne $e.turn_id) {
        $backAfterGap=$s.userAt -and $now-$s.userAt -ge 1200000
        $s.userAt=$now
        $s.prompts=[int]$s.prompts+1
        $s.promptTurn=$e.turn_id
    }
    if (!$prompt -or $prompt -match '[?\uFF1F]$|^(?:what|why|how|where|who|when|is|are|does|can you explain|hello|hi|thanks?|thank you|stop|cancel|pause)\b') { return }
    try { $p=Get-ProjectOverview (Get-ProjectRoot $e.cwd) } catch { return }
    $lines=@()
    if ($s.returns.Count) {
        $note=if ($s.returns.Count -gt 1) { 'Run combined checks before accepting the work.' } else { 'Check the result before accepting the work.' }
        $lines+="Unverified child returns: $($s.returns -join ', '). $note"
        $s.returns=@()
    }
    if ($backAfterGap) {
        $pending=@(foreach ($q in $p.st.questions) { if (!$q.answer -and $q.id -cmatch '^[a-zA-Z0-9_.-]{1,40}$') { $q.id } })
        if ($pending.Count) { $lines+="Inbox after 20+ minutes away. Open questions: $(($pending | Select-Object -First 8) -join ', '). Read op task before acting." }
    }
    $phase=Get-ProjectPhase $prompt
    if (!$phase) {
        $ready=$p.steps | Where-Object { $_.status -eq 'running' } | Select-Object -First 1
        if (!$ready) {
            $done=@(foreach ($x in $p.steps) { if ($x.status -eq 'done') { $x.id } })
            foreach ($x in $p.steps) {
                if ($x.status -ne 'done' -and !($x.deps | Where-Object { $_ -and $done -cnotcontains $_ })) { $ready=$x; break }
            }
        }
        if ($ready) { $phase=Get-ProjectPhase $ready.text }
        elseif ($p.done -and $p.done -eq $p.steps.Count) { $phase='deliver' }
    }
    if ($phase -and !$s[$phase]) {
        $lines+="Fetch the $phase methods with lesson_lookup (phase: $phase)."
        $s[$phase]=$true
    }
    if (!$s.shown) { $s.shown=@() }
    foreach ($q in $p.st.questions) {
        if ($q.id -cnotmatch '^[A-Za-z0-9_.-]{1,40}$' -or $q.answer -or $q.needs_user -eq $false -or $s.shown -ccontains $q.id) { continue }
        try { $age=([datetimeoffset]::UtcNow-[datetimeoffset]::Parse($q.asked_at)).TotalMinutes } catch { continue }
        if ($age -lt 20 -or $age -gt 10080) { continue }
        $lines+="Open question $($q.id): $(Format-ProjectText $q.text 150)"
        $s.shown+=@([string]$q.id)
        if ($s.shown.Count -gt 100) { $s.shown=$s.shown[-100..-1] }
        if ($lines.Count -ge 4) { break }
    }
    $info=$s.usage
    $high=$info -and $info.context_pct -ge 80
    if (!$p.st.equivalents.checkpoint -and ($p.done -gt [int]$s.done -or ($high -and !$s.large) -or $s.prompts -ge 40 -or
        $s.edits -ge 40 -or ($now-$s.spanStart) -ge 43200000)) {
        $s.spanStart=$now
        $s.reminder=$true
        $s.prompts=$s.edits=0
        $lines+='Consider a checkpoint. Record the milestone, checks and next step before /compact.'
        if ($s.judge) { $lines+='Review whether compaction would help now. Consider remaining work and unsaved context. Explain the recommendation briefly.' }
    } elseif (!$p.st.equivalents.checkpoint -and $s.reminder -and $s.prompts -ge 3) {
        $s.reminder=$false
        $lines+='Checkpoint reminder. Save the next step before /compact if still useful.'
    }
    $s.done=$p.done
    if ($info) { $s.large=$high }
    if ($lines.Count) { return @{context=($lines -join "`n")} }
}

function Invoke-ProjectStop($e,$s) {
    if (!$s.dirty -or $e.agent_id) { return }
    $s.dirty=$false
    try {
        $dir=Get-ProjectRoot $e.cwd
        foreach ($path in $e.transcript_path,$env:PLUGIN_DATA) {
            if ($path -and [IO.Path]::GetFullPath($path).StartsWith("$dir\",[StringComparison]::OrdinalIgnoreCase)) { return }
        }
        . "$modulesDir\project_git.ps1"
        Save-ProjectSnapshot $dir $s
    } catch {}
}

function Update-ProjectJob($e,$end) {
    if ($e.agent_id -cnotmatch '^[A-Za-z0-9_.:-]{1,80}$') { return }
    $dir=Get-ProjectRoot $e.cwd
    $lock="$env:PLUGIN_DATA\local\v1\$(Get-Digest $dir).project.lock"
    if (!(Enter-StoreLock $lock 10)) { return }
    try {
        $name='.agent/jobs.json'
        $now=[datetimeoffset]::UtcNow.ToUnixTimeMilliseconds()
        for ($attempt=0; $attempt -lt 2; $attempt++) {
            $raw=Read-ProjectFile $dir $name 524288
            $ledger=if ($null -eq $raw) { @{v=1; rev=0; jobs=@()} } else { $json.DeserializeObject($raw) }
            if ($ledger.v -isnot [int] -or $ledger.v -ne 1 -or $ledger.rev -isnot [int] -or $ledger.rev -lt 0 -or $ledger.jobs -isnot [array]) { return }
            foreach ($k in $ledger.Keys) { if ($k -cnotin 'v','rev','jobs') { return } }
            $row=$null
            foreach ($x in $ledger.jobs) { if ($x.id -ceq $e.agent_id) { $row=$x; break } }
            if ($row -and ($row.session -cne $e.session_id -or $row.kind -ne 'subagent' -or $row.status -notin 'running','waiting','stalled')) { return }
            if (!$row) {
                if ($end) { return }
                $row=@{id=$e.agent_id; kind='subagent'; title=$e.agent_id; started_at=$now; session=$e.session_id}
                $ledger.jobs+=@($row)
            }
            $row.last_activity_at=[math]::Max([long]$row.last_activity_at,$now)
            $row.updated_at=$now
            $row.status=if ($end) { 'done_unverified' } else { 'running' }
            if ($end) { $row.ended_at=$now; $row.unread=$true }
            if ($ledger.jobs.Count -gt 200) {
                $drop=$ledger.jobs | Where-Object { $_.status -notin 'running','waiting','stalled' } | Select-Object -First 1
                if (!$drop) { return }
                $ledger.jobs=@($ledger.jobs | Where-Object { $_ -ne $drop })
            }
            $ledger.rev++
            $body=$json.Serialize($ledger)
            if (![object]::Equals((Read-ProjectFile $dir $name 524288),$raw)) { continue }
            Write-ProjectFile $dir $name $body $raw
            if ((Read-ProjectFile $dir $name 524288) -ceq $body) { return }
        }
    } finally { [IO.File]::Delete($lock) }
}

function Invoke-ProjectSubagentStart($e,$s) {
    try { Update-ProjectJob $e $false } catch {}
}

function Invoke-ProjectSubagentStop($e,$s) {
    try { Update-ProjectJob $e $true } catch {}
    if (!$s.returns) { $s.returns=@() }
    if ($s.returns -cnotcontains $e.agent_id) { $s.returns+=@($e.agent_id) }
    if ($s.returns.Count -gt 8) { $s.returns=$s.returns[-8..-1] }
}
