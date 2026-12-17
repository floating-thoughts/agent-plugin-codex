# events SessionStart UserPromptSubmit PreToolUse PostToolUse SubagentStart SubagentStop Interrupt Stop SessionEnd Operation

function Read-Plan($dir) {
    for ($i = 0; $i -lt 9; $i++) {
        $path = [IO.FileInfo]::new("$dir\agent-state.md")
        if ($path.Exists) {
            if (($path.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $path.Length -gt 262144) { break }
            $text = [IO.File]::ReadAllText($path.FullName, $utf8)
            $time = [DateTimeOffset]::new($path.LastWriteTimeUtc).ToUnixTimeMilliseconds()
            return @{stamp=(Get-Digest ($time.ToString() + [char]10 + $text)); text=$text}
        }
        if ([IO.Directory]::Exists("$dir\.git") -or [IO.File]::Exists("$dir\.git")) { break }
        $dir = [IO.Directory]::GetParent($dir).FullName
        if (!$dir) { break }
    }
    return @{stamp=''; text=''}
}

function Get-OpenSteps($text) {
    $active = $false
    $seen = [Collections.Generic.HashSet[string]]::new()
    $waiting = '\b(?:waiting|wait|blocked)[ _-]+(?:(?:for|on)[ _-]+)?(?:the[ _-]+)?user\b'
    foreach ($line in ($text -split '\r?\n')) {
        if ($line.Length -gt 500) { continue }
        if ($line -match '^\s{0,3}(#{1,3})\s+(.*)$') {
            $active = $Matches[1].Length -gt 1 -and $Matches[2].Trim() -match '^plan\b'
        }
        if (!$active) { continue }
        if ($line -cnotmatch '^\s*(?:[-*+]|\d{1,3}[.)]) +\[([ xX~])\] +([A-Za-z0-9][A-Za-z0-9_.-]{0,39}) *: *(.*)$') { continue }
        $id = $Matches[2]
        if (!$seen.Add($id)) { continue }
        if ($Matches[1] -ne 'x' -and $Matches[3] -notmatch $waiting) { $id }
        if ($seen.Count -ge 1000) { break }
    }
}

function Initialize-Monitor($e, $s) {
    if ($null -ne $s.actors) { return }
    $values = @{
        baseline=(Read-Plan $e.cwd).stamp; enabled=$true; paused=$false
        turn=''; total=0; holds=0; actors=@(); children=@(); pending=@()
    }
    foreach ($key in $values.Keys) { $s[$key] = $values[$key] }
}

function Get-Actor($e, $s) {
    Initialize-Monitor $e $s
    $id = [string]$e.agent_id
    foreach ($a in $s.actors) { if ($a.id -ceq $id) { return $a } }
    $a = @{id=$id; shells=@(); progress=0; last=''; post=''}
    $s.actors += $a
    return $a
}

function Invoke-MonitorSessionStart($e, $s) {
    Initialize-Monitor $e $s
    if (!$e.agent_id) { [void]$s.Remove('idleTurn') }
}

function Invoke-MonitorUserPromptSubmit($e, $s) {
    Initialize-Monitor $e $s
    if ($e.agent_id) { return }
    $idle=$s.idleTurn
    [void]$s.Remove('idleTurn')
    $message=$e.prompt.Trim()
    if ($message.StartsWith('Automatic agent-services follow-up ')) {
        $p=$s.wakePending
        $match=$p -and $message.StartsWith("Automatic agent-services follow-up [$($p.id) at $($p.at)]")
        $now=[datetimeoffset]::UtcNow.ToUnixTimeMilliseconds()
        if ($match) { [void]$s.Remove('wakePending') }
        if (!$match -or $p.turn -cne $idle -or $idle -cne $s.turn -or !$s.enabled -or $s.wakeEnabled -eq $false -or $s.paused -or $p.stale -or $now-$p.at -ge 300000) {
            $s.skipWakeTurn=$e.turn_id
            return @{context='Ignore this automatic follow-up. It is stale, already handled or disabled. Do no work and do not resume the plan.'}
        }
        $s.turn=$e.turn_id
        $s.turnAt=$now
        $s.turnCalls=0
        return @{context='Automatic event only. Verify the result. Ignore if handled, interrupted, monitoring is off or the user has written since. No new permission.'}
    }
    if ($s.wakePending) { $s.wakePending.stale=$true }
    if (($null -eq $e.source -or $e.source -cin 'user','composer') -and $e.prompt.Trim() -match '^monitor (on|off)$') {
        $s.enabled=$Matches[1] -eq 'on'
    }
    if ($null -ne $e.source -and $e.source -cnotin 'user','composer') { return }
    if ($message -match '^wake (on|off)$') { $s.wakeEnabled=$Matches[1] -eq 'on' }
    $pause = $e.prompt.Trim() -match '^(?:please\s+)?(?:stop(?:\s+it)?|pause|cancel|that[''\u2019]s\s+enough|hold\s+on|wait|\u505c\u6b62|\u6682\u505c|\u53d6\u6d88|\u505c|\u505c\u4e00\u4e0b|\u5148\u505c|\u522b\u505a\u4e86|\u7b97\u4e86)[.!\u3002\uff01]*$'
    if ($pause) { $s.paused=$true }
    if ($s.turn -ceq $e.turn_id) { return }
    $s.turn = $e.turn_id
    $s.wakes=0
    $s.woken=@()
    [void]$s.Remove('skipWakeTurn')
    $s.userAt=$s.turnAt=[datetimeoffset]::UtcNow.ToUnixTimeMilliseconds()
    $s.turnCalls=0
    $s.holds = 0
    $s.paused=$pause
    $notes=@()
    if ($s.wakeNote) {
        $notes+='Automatic follow-up skipped because no local Codex server answered. Check outstanding results if still relevant.'
        [void]$s.Remove('wakeNote')
    }
    if ($s.enabled -and !$s.paused -and $s.interrupted.Count) {
        $ids=$s.interrupted -join ', '
        $s.interrupted=@()
        $notes+="Children open at interrupt: $ids. Check their status and the handover before any user-requested restart."
    }
    if ($notes.Count) { return @{context=($notes -join [char]10)} }
}

function Invoke-MonitorInterrupt($e, $s) {
    Initialize-Monitor $e $s
    $s.paused = $true
    $s.interrupted=@(foreach ($c in $s.children) { if (!$c.owner) { $c.id } })
    if ($s.interrupted.Count -gt 8) { $s.interrupted=$s.interrupted[0..7] }
    [void]$s.Remove('idleTurn')
}

function Invoke-MonitorSessionEnd($e, $s) {
    if (!$e.agent_id) { [void]$s.Remove('idleTurn') }
}

function Invoke-MonitorPreToolUse($e, $s) {
    $a = Get-Actor $e $s
    if (!$a.id) { [void]$s.Remove('idleTurn') }
    if (!$a.id -and $e.turn_id -ceq $s.turn -and $s.lastCall -cne $e.tool_use_id) {
        $s.turnCalls=[int]$s.turnCalls+1
        $s.lastCall=$e.tool_use_id
    }
    if ($e.tool_name -eq 'Bash' -and $a.shells -cnotcontains $e.tool_use_id) {
        $a.shells += $e.tool_use_id
        if (!$a.times) { $a.times=@() }
        $a.times += @{id=$e.tool_use_id; at=[datetimeoffset]::UtcNow.ToUnixTimeMilliseconds()}
    }
}

function Remove-ExpiredSpawns($s) {
    $cutoff = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - 600000
    $s.pending = @(foreach ($p in $s.pending) { if ($p.at -ge $cutoff) { $p } })
}

function Invoke-MonitorPostToolUse($e, $s) {
    $a = Get-Actor $e $s
    if ($a.post -ceq $e.tool_use_id) { return }
    $spawn = $e.tool_name -like '*spawn_agent'
    if ($spawn -and $a.spawnIds -ccontains $e.tool_use_id) { return }
    $a.post = $e.tool_use_id
    $a.progress++
    if ($e.tool_name -eq 'Bash') {
        if (!$a.id -and $s.idleTurn -and $s.wait.shells -ccontains $e.tool_use_id) {
            $r = $e.tool_response
            $code = $r.exit_code
            if ($null -eq $code) { $code = $r.exitCode }
            $text = ''
            if ($r -is [string]) {
                $text = $r.Trim()
                $rules = $json.DeserializeObject([IO.File]::ReadAllText("$modulesDir\..\guards.json",$utf8))
                if ($text -match $rules.exit) { $code = [int]$Matches[1] }
            }
            if ($r.status -in 'declined','interrupted','cancelled','canceled','rejected','aborted','denied' -or
                $r.interrupted -or $r.declined -or $r.denied -or $r.permissionDecision -eq 'deny' -or
                $text -match '^(?:exec command )?(?:rejected|declined|interrupted|aborted) by (?:the )?user\b') {
                $s.wait.skipped += $e.tool_use_id
            } elseif ($r.status -in 'failed','error' -or ($code -is [int] -and $code -ne 0)) {
                $s.wait.failed += $e.tool_use_id
            }
        }
        $a.times = @(foreach ($t in $a.times) {
            if ($t.id -cne $e.tool_use_id) { $t }
            else { $s.shellMs=[long]$s.shellMs+[math]::Max(0L,[datetimeoffset]::UtcNow.ToUnixTimeMilliseconds()-$t.at) }
        })
        $a.shells = @(foreach ($id in $a.shells) { if ($id -cne $e.tool_use_id) { $id } })
    }
    if ($spawn) {
        $result = $e.tool_response
        if ($result -isnot [Collections.IDictionary] -or $result.error -or $result.is_error -or $result.isError -or
            $result.success -eq $false -or $result.ok -eq $false -or $result.status -in 'error','failed') { return }
        $agent=''
        $task=$result.task_name
        if ($e.tool_name -ceq 'spawn_agent' -and $result.agent_id -is [string] -and $result.agent_id -cmatch '^[A-Za-z0-9_.:-]{1,160}\z') {
            $agent=$task=$result.agent_id
        } elseif ($task -isnot [string] -or $task -cnotmatch '^[a-zA-Z0-9_./-]{1,160}\z') { return }
        if ($null -eq $a.spawnIds) { $a.spawnIds = @() }
        $a.spawnIds += $e.tool_use_id
        $s.dispatches=[int]$s.dispatches+1
        Remove-ExpiredSpawns $s
        $now=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        if ($agent) { foreach ($c in $s.closed) { if ($c.id -ceq $agent) { return } } }
        foreach ($c in $s.children) {
            if (($agent -and $c.id -ceq $agent) -or (!$agent -and $c.id -cne $a.id -and $c.unmatched -and $now-$c.at -lt 10000)) {
                $c.name=$task
                $c.owner=$a.id
                $c.unmatched=$false
                return
            }
        }
        $s.pending += @{owner=$a.id; name=$task; agent=$agent; at=$now}
    }
}

function Invoke-MonitorSubagentStart($e, $s) {
    Initialize-Monitor $e $s
    foreach ($c in $s.children) { if ($c.id -ceq $e.agent_id) { return } }
    Remove-ExpiredSpawns $s
    foreach ($c in $s.closed) { if ($c.id -ceq $e.agent_id -and $c.turn -ceq $e.turn_id) { return } }
    $task=$null
    foreach ($t in $s.pending) {
        if ($t.agent -ceq $e.agent_id) { $task=$t; break }
        if (!$task -and !$t.agent) { $task=$t }
    }
    $s.pending = @(foreach ($t in $s.pending) { if (![object]::ReferenceEquals($t,$task)) { $t } })
    $name = $task.name
    if (!$name) { $name = $e.agent_id }
    $s.children += @{owner=[string]$task.owner; name=$name; id=$e.agent_id; unmatched=(!$task); at=[datetimeoffset]::UtcNow.ToUnixTimeMilliseconds()}
}

function Get-Work($e, $s, $a) {
    $w = @{shells=$a.shells; agents=@(); steps=@(); stamp=''}
    Remove-ExpiredSpawns $s
    foreach ($c in ($s.children + $s.pending)) { if ($c.owner -ceq $a.id) { $w.agents += $c.name } }
    if (!$a.id) {
        $plan = Read-Plan $e.cwd
        $w.stamp = $plan.stamp
        if ($w.stamp -and $w.stamp -ne $s.baseline) { $w.steps = @(Get-OpenSteps $plan.text) }
    }
    return $w
}

function Get-HoldReason($w) {
    $parts = foreach ($key in 'shells','agents','steps') {
        $list = $w[$key]
        if ($list.Count) {
            $sample = $list[0..([Math]::Min(10, $list.Count) - 1)]
            "$($list.Count) $key ($($sample -join ', '))"
        }
    }
    return 'Open work: ' + ($parts -join ', ') + '. Collect results using empty write_stdin or wait_agent ' +
        'with the longest allowed timeout. Avoid short polling. Check the results and continue the next ready step. ' +
        'If a server or watcher runs on purpose or the rest needs the user, say so in the answer and stop.'
}

function Invoke-MonitorStop($e, $s) {
    $a = Get-Actor $e $s
    if (!$a.id) { [void]$s.Remove('idleTurn') }
    if (!$s.enabled -or $s.paused -or $s.skipWakeTurn -ceq $e.turn_id -or $s.holds -ge 5 -or $s.total -ge 20) { return }
    $paragraphs = ([string]$e.last_assistant_message).Trim() -split '\r?\n\s*\r?\n'
    if ($e.permission_mode -eq 'plan' -or $e.plan_mode -or $e.collaboration_mode -eq 'plan') { return }
    if ($paragraphs[-1] -match '[?\uff1f]' -or $e.last_assistant_message -match '<proposed_plan>') { return }
    $w = Get-Work $e $s $a
    $facts = Get-Digest (@($a.progress, $w.stamp, ($w.shells -join ','), ($w.agents -join ',')) -join '|')
    if ((!$w.shells.Count -and !$w.agents.Count -and !$w.steps.Count) -or $facts -eq $a.last -or ($e.stop_hook_active -and !$a.last)) {
        if (!$a.id -and $s.turn -ceq $e.turn_id -and $e.last_assistant_message -and $s.userAt -and $s.wakeEnabled -ne $false -and !$s.wakePending -and $s.wakes -lt 3) {
            $delay=0
            if ($e.last_assistant_message.Trim() -match '(?:^|\n)agent-services check in ([1-9]\d{0,3}) seconds?\.?$' -and [int]$Matches[1] -le 7200) {
                $delay=[int]$Matches[1]
            }
            $shells=@(foreach ($t in $a.times) { if ($t.at -ge $s.userAt -and $s.woken -cnotcontains $t.id) { $t.id } })
            $children=@(foreach ($c in $s.children) { if (!$c.owner -and $c.at -ge $s.userAt) { $c.id } })
            if ($delay -or $shells.Count -or $children.Count) {
                $s.idleTurn=$e.turn_id
                $s.wait=@{at=[datetimeoffset]::UtcNow.ToUnixTimeMilliseconds();active=$e.stop_hook_active;delay=$delay;shells=$shells;children=$children;skipped=@();failed=@()}
            }
        }
        return
    }
    $a.last = $facts
    $s.holds++
    $s.total++
    $reason=Get-HoldReason $w
    $old=@(Get-Overdue $a $s)
    if ($old.Count) { $reason+=" Open for at least 10 minutes: $($old -join ', '). Check status before retrying. Do not kill intentional services." }
    return @{hold=$reason}
}

function Invoke-MonitorSubagentStop($e, $s) {
    $decision = Invoke-MonitorStop $e $s
    if ($decision) { return $decision }
    foreach ($c in $s.children) {
        if ($c.id -ceq $e.agent_id) {
            $owner = Get-Actor @{agent_id=$c.owner} $s
            $owner.progress++
            if ($c.at) { $s.childMs=[long]$s.childMs+[math]::Max(0L,[datetimeoffset]::UtcNow.ToUnixTimeMilliseconds()-$c.at) }
        }
    }
    if (!$s.closed) { $s.closed=@() }
    $s.closed+=@{id=$e.agent_id;turn=$e.turn_id}
    if ($s.closed.Count -gt 32) { $s.closed=$s.closed[-32..-1] }
    $s.pending=@(foreach ($t in $s.pending) { if ($t.agent -cne $e.agent_id) { $t } })
    $s.children = @(foreach ($c in $s.children) { if ($c.id -cne $e.agent_id) { $c } })
    $s.actors = @(foreach ($a in $s.actors) { if ($a.id -cne $e.agent_id) { $a } })
}

function Get-Overdue($a,$s) {
    $cutoff=[datetimeoffset]::UtcNow.ToUnixTimeMilliseconds()-600000
    $count=0
    foreach ($t in (@($a.times)+@(foreach ($c in $s.children) { if ($c.owner -ceq $a.id) { $c } }))) {
        if ($t.at -and $t.at -le $cutoff) { $t.id; $count++ }
        if ($count -ge 10) { break }
    }
}

function Invoke-MonitorOperation($e, $s) {
    if ($e.op -ceq 'wake' -and $e.args.Count -eq 1 -and $e.args[0] -cin 'on','off') {
        if (($s.wakeEnabled -ne $false) -ne ($e.args[0] -ceq 'on')) {
            return @{ok=$false;error="The user must type wake $($e.args[0]) as a separate prompt."}
        }
    }
    elseif ($e.op -ceq 'monitor' -and $e.args.Count -eq 1 -and $e.args[0] -cin 'on','off') {
        if ($s.enabled -ne ($e.args[0] -ceq 'on')) {
            return @{ok=$false;error="The user must type monitor $($e.args[0]) as a separate prompt."}
        }
    }
    elseif ($e.op -cne 'status') { return }
    $w = Get-Work $e $s (Get-Actor $e $s)
    return @{enabled=$s.enabled; wake_enabled=($s.wakeEnabled -ne $false); wakes=[int]$s.wakes; wake_pending=[bool]$s.wakePending
        shells=$w.shells; agents=$w.agents; steps=$w.steps
        overdue=@(Get-Overdue (Get-Actor $e $s) $s); turn_started=$s.turnAt; turn_calls=[int]$s.turnCalls
        dispatches=[int]$s.dispatches; shell_ms=[long]$s.shellMs; child_ms=[long]$s.childMs}
}
