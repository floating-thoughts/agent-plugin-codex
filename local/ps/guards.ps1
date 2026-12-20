# events UserPromptSubmit PreToolUse PostToolUse SubagentStart SubagentStop SessionEnd Operation

function Read-GuardRules {
    return $json.DeserializeObject([IO.File]::ReadAllText("$modulesDir\..\guards.json", $utf8))
}

function Test-GuardPattern($patterns, $text) {
    foreach ($pattern in $patterns) {
        if ($text -match $pattern) { return $true }
    }
    return $false
}

function Get-GuardProgram([string]$word) {
    return (($word -split '[\\/]')[-1].ToLowerInvariant() -replace '\.(exe|cmd|com|bat)$', '')
}

function Get-GuardNested($prog, $argv) {
    $i = 0
    if ($prog -in 'ssh','wsl') {
        while ($i -lt $argv.Count -and $argv[$i] -match '^-') {
            $flag = $argv[$i++]
            if ($flag -cmatch '^(--|-e|--exec)$') { break }
            if ($prog -eq 'ssh' -and $flag -cmatch '^-[a-zA-Z]*[BbcDEeFIiJLlmOoPpQRSWw]$') { $i++ }
            if ($prog -eq 'wsl' -and $flag -match '^(-d|--distribution|-u|--user|--cd|--shell-type|--distribution-id)$') { $i++ }
        }
        if ($prog -eq 'ssh') { $i++ }
    } elseif ($prog -notin 'iex','invoke-expression') {
        if ($prog -notmatch '^(cmd|bash|sh|zsh|dash|ksh|powershell|pwsh)$') { return }
        for (; $i -lt $argv.Count; $i++) {
            $flag = $argv[$i].ToLowerInvariant()
            if ($prog -eq 'cmd') {
                if ($flag -match '^/[ck]$') { $i++; break }
            } elseif ($prog -in 'pwsh','powershell') {
                if ($flag -match '^-f(?:i.*)?$') { return }
                if ($flag -match '^(-c|/c|-com(?:m(?:a(?:nd?)?)?)?)$') { $i++; break }
                if ($flag -match '^-(e|ec|en|enc)$' -or ($flag.Length -ge 4 -and '-encodedcommand'.StartsWith($flag))) {
                    try { return [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($argv[$i+1])) }
                    catch { return }
                }
                if ($flag -notmatch '^-') { break }
                if ($flag -match '^-(ex|ep|w|o|in|if|ps|v|config|settings|custom)') { $i++ }
            } else {
                if ($flag -match '^-[a-z]*c[a-z]*$') { return $argv[$i+1] }
                if ($flag -notmatch '^-') { return }
            }
        }
    }
    if ($i -lt $argv.Count) { return $argv[$i..($argv.Count-1)] -join ' ' }
}

function Get-GuardGit($argv) {
    $i = 0
    $disabled = $false
    while ($i -lt $argv.Count -and $argv[$i] -match '^-') {
        $flag = $argv[$i++]
        if ($flag -cmatch '^(-C|-c|--git-dir|--work-tree|--namespace)$') {
            if ($flag -ceq '-c' -and $argv[$i] -match '^core\.hooksPath=(?:/dev/null|nul|)$') { $disabled = $true }
            $i++
        }
    }
    $sub = $argv[$i++]
    if (!$sub) { return '' }
    if ($disabled -and $sub -cmatch '^(commit|push|merge|rebase|am)$') { return 'hooks-disabled' }
    $words = [Collections.Generic.List[string]]::new()
    $words.Add($sub)
    for (; $i -lt $argv.Count; $i++) {
        $arg = $argv[$i]
        if ($sub -ceq 'commit' -and $arg -cmatch '^(-[a-zA-Z]*[mFCc]|--message|--file|--author|--date|--trailer)$') {
            $words.Add($arg)
            $i++
            continue
        }
        if ($arg -ceq '--' -and $sub -cnotmatch '^(checkout|restore|add)$') { break }
        if ($arg -match '\s') { $arg = 'Q' }
        $words.Add($arg)
    }
    if ($sub -cin 'push','clean','commit' -and $words -ccontains '--dry-run') { return '' }
    if ($sub -cin 'push','clean' -and ($words -cmatch '^-[a-zA-Z]*n[a-zA-Z]*$')) { return '' }
    if ($sub -ceq 'restore' -and ($words -cmatch '^(-S|--staged)$') -and !($words -cmatch '^(-W|--worktree)$')) { return '' }
    return $words -join ' '
}

function Get-GuardStage($words, $r, $others, $depth, $names, $piped) {
    $raw = $words -join ' '
    if ($raw -match $r.member) { return }
    if ($raw -match '^\((.*)\)$') { return Get-GuardReason $Matches[1] $r $others ($depth+1) }
    $i = 0
    while ($i -lt $words.Count) {
        $word = $words[$i]
        $prog = Get-GuardProgram $word
        if ($word -match '^(?:[A-Za-z_]\w*=|\$[\w:]+=)' -or $prog -match '^(time|nohup|command|exec|call|doas|nice)$') { $i++ }
        elseif ($word -match '^\$[\w:]+$' -and $words[$i+1] -eq '=') { $i += 2 }
        elseif ($prog -eq 'sudo') {
            $i++
            while ($i -lt $words.Count -and $words[$i] -match '^-') {
                if ($words[$i] -cmatch '^-[ugpCDhrtU]$') { $i++ }
                $i++
            }
        } elseif ($prog -eq 'env') {
            $clean = $false
            $i++
            while ($i -lt $words.Count -and $words[$i] -match '^(-|[A-Za-z_]\w*=)') {
                $arg = $words[$i++]
                if ($arg -cmatch '^(-|-i|--ignore-environment|--help|--version)$') { $clean = $true }
                if ($arg -cmatch '^(-u|--unset|-C|--chdir)$') { $i++ }
                if ($arg -cmatch '^(-S|--split-string)$' -and $i -lt $words.Count) {
                    return Get-GuardReason ($words[$i..($words.Count-1)] -join ' ') $r $others ($depth+1)
                }
            }
            if ($i -ge $words.Count -and !$clean -and !$names) { return $r.secret }
        } else { break }
    }
    if ($i -ge $words.Count) { return }
    $argv = @()
    if ($i+1 -lt $words.Count) { $argv = $words[($i+1)..($words.Count-1)] }
    $inner = Get-GuardNested $prog $argv
    if ($inner) { return Get-GuardReason $inner $r $others ($depth+1) }
    $values = @(foreach ($arg in $argv) { if ($arg -match '\s') { 'Q' } else { $arg } })
    $line = (@($prog) + $values) -join ' '
    if (!$names) {
        if ($prog -match $r.readers) {
            foreach ($arg in $argv) {
                if ($arg -notmatch '^-' -and $arg.Replace('\','/') -match $r.secretPath) { return $r.secret }
            }
        }
        if ($prog -match '^(reg|get-itemproperty|gp|get-item|gi)$') {
            $start = 0
            $named = $argv -match '^-n(?:a(?:me?)?)?$'
            if ($prog -eq 'reg') {
                $start = 1
                $named = $argv[0] -notmatch '^query$' -or ($argv -match '^[/-]ve?$')
            }
            $key = @(for ($k = $start; $k -lt $argv.Count; $k++) {
                if ($argv[$k] -notmatch '^[/-]') { $argv[$k] }
            }) -join ' '
            if (!$named -and ($key -replace '[\\/]+','/') -match $r.envKey) { return $r.secret }
        }
        $justNames = $prog -match '^(get-childitem|gci|ls|dir)$' -and $argv -contains '-name'
        if (!$justNames -and (Test-GuardPattern $r.dump $line)) { return $r.secret }
    }
    $git = ''
    if ($prog -eq 'git') { $git = Get-GuardGit $argv }
    foreach ($row in $r.commands) {
        if ($row.when -eq 'others_running' -and (!$others -or !$git)) { continue }
        $value = $line
        if ($row.scope -eq 'git') { $value = $git }
        elseif ($row.id -eq 'takes_everything') { $value = "git $git" }
        elseif ($row.id -eq 'cat_without_input' -and $piped) { continue }
        elseif ($row.flags -eq 'i') { $value = $line -replace ' -(filter|include|exclude) \S+', '' }
        if ($row.flags -eq 'i') {
            if ($value -match $row.pattern) { return $row.reason }
        } elseif ($value -cmatch $row.pattern) { return $row.reason }
    }
}

function Get-GuardReason([string]$text, $r, $others, $depth) {
    if (!$text -or $depth -gt 6 -or $text.Length -gt 100000) { return }
    $text = [regex]::Replace($text, $r.hereString, 'Q')
    if ($text.Contains('<<')) {
        $text = [regex]::Replace($text, $r.heredoc, {
            param($m)
            $head = $m.Groups[1].Value
            $tail = $m.Groups[4].Value
            if (($head + $tail) -match '\b(bash|sh|dash|zsh|ksh|powershell|pwsh|ssh|wsl|cmd)\b') { return $m.Value }
            return $head + '<<Q' + $tail
        }, [Text.RegularExpressions.RegexOptions]::Multiline)
    }
    $reason = ''
    $checked = 0
    foreach ($m in [regex]::Matches($text, $r.inner)) {
        $inner = $m.Groups[1].Value + $m.Groups[2].Value + $m.Groups[3].Value
        if ($inner) {
            if (++$checked -gt 50) { break }
            $hit = Get-GuardReason $inner $r $others ($depth+1)
            if ($hit -eq $r.secret) { return $hit }
            if ($hit) { $reason = $hit }
        }
    }
    $tokens = [regex]::Matches(($text + [char]10), $r.token)
    if ($tokens.Count -gt 4097) { return }
    $comment = $false
    $words = [Collections.Generic.List[string]]::new()
    $pipe = [Collections.Generic.List[object]]::new()
    foreach ($token in $tokens) {
        $t = $token.Value
        if ($t -eq [string][char]10) { $comment = $false }
        if ($t.StartsWith('#')) { $comment = $true }
        if ($comment) { continue }
        if ($t -notmatch '^(?:\n|;|&&?|\|\|?)$') {
            if ($t -match '[''"]') {
                $t = [regex]::Replace($t, '''([^'']*)''|"((?:[^"\\]|\\.)*)"', {
                    param($m)
                    if ($m.Groups[1].Success) { return $m.Groups[1].Value }
                    return $m.Groups[2].Value -replace '\\(["\\])', '$1'
                })
            }
            $words.Add($t)
            continue
        }
        if ($words.Count) { $pipe.Add($words.ToArray()); $words.Clear() }
        if ($t -eq '|') { continue }
        $names = $false
        for ($j = $pipe.Count-1; $j -ge 0; $j--) {
            $hit = Get-GuardStage $pipe[$j] $r $others $depth $names ($pipe.Count -gt 1)
            if ($hit -eq $r.secret) { return $hit }
            if (!$reason -and $hit) { $reason = $hit }
            $names = $names -or (Test-GuardPattern $r.names ($pipe[$j] -join ' '))
        }
        $pipe.Clear()
    }
    return $reason
}

function Get-GuardActor($e, $s) {
    $id = [string]$e.agent_id
    if ($null -eq $s.actors) { $s.actors = @() }
    foreach ($a in $s.actors) { if ($a.id -ceq $id) { return $a } }
    $a = @{id=$id; writes=@()}
    $s.actors += $a
    return $a
}

function Invoke-GuardsSubagentStart($e, $s) {
    $null = Get-GuardActor $e $s
}

function Invoke-GuardsSubagentStop($e, $s) {
    $s.actors = @(foreach ($a in $s.actors) { if ($a.id -cne $e.agent_id) { $a } })
}

function Test-GuardBypass($e, $s) {
    return $s.session -eq $true -or ($e.turn_id -and $s.turn -ceq $e.turn_id)
}

function Invoke-GuardsUserPromptSubmit($e, $s) {
    if ($e.agent_id) { return }
    foreach ($a in $s.actors) {
        if (!$a.id -and $a.turn -cne $e.turn_id) { $a.writes = @() }
    }
    $s.turn = ''
    if ($null -ne $e.source -and $e.source -cnotin 'user','composer') { return }
    if ($e.prompt.Trim() -match '^override (on|off)$') {
        $s.session = $Matches[1] -eq 'on'
        if ($s.session) { return @{context='Workflow checks paused for this session. Secret dump checks remain active.'} }
        return @{context='Plugin checks restored.'}
    }
    if ($e.prompt.Trim() -eq 'override plugin') {
        $s.turn = $e.turn_id
        return @{context=(Read-GuardRules).text.override}
    }
}

function Invoke-GuardsSessionEnd($e, $s) {
    $s.session = $false
    $s.turn = ''
    $s.actors = @()
}

function Invoke-GuardsOperation($e, $s) {
    if ($e.op -cne 'override' -or $e.args.Count -ne 1 -or $e.args[0] -cnotin 'on','off','status') { return }
    if ($e.args[0] -cne 'status' -and ([bool]$s.session -ne ($e.args[0] -ceq 'on') -or $s.turn)) {
        return @{ok=$false;error="The user must type override $($e.args[0]) as a separate prompt."}
    }
    $scope = $null
    if ($s.session) { $scope = 'session' }
    elseif ($s.turn) { $scope = 'turn' }
    return @{active=($null -ne $scope); scope=$scope}
}

# A Bash call goes through the rules below and the secret screen ($global:AsSecretDeny, set by core.ps1 from
# envguard.cjs under node): a rule refusal keeps its own reason, otherwise the screen's refusal applies. The rules fail
# closed for Bash: an error while checking is a refusal. The audit row keeps the screen's reason without the command.
function Invoke-GuardsPreToolUse($e, $s) {
    if ($e.tool_name -cne 'Bash') { return Invoke-GuardsPreToolUseRules $e $s }
    $failed = 'agent-services note: the safety check could not process this command, so it was not run. Split it ' +
        'into shorter, simpler commands and run them one at a time; write long file contents with the file writing tool ' +
        'instead of a large heredoc. If the machine was busy, running the same command again may pass.'
    $result = $null
    if ($null -ne $e.tool_input.command -and $e.tool_input.command -isnot [string]) { $result = @{deny=$failed} }
    else { try { $result = Invoke-GuardsPreToolUseRules $e $s } catch { $result = @{deny=$failed} } }
    if ($result.deny) { return $result }
    $secret = $global:AsSecretDeny
    if ($secret -is [string] -and $secret) {
        $cut = $secret.IndexOf(' It matched:')
        $audit = $secret
        if ($cut -ge 0) { $audit = $secret.Substring(0, $cut) }
        return @{deny=$secret; audit=$audit}
    }
    return $result
}

function Invoke-GuardsPreToolUseRules($e, $s) {
    $data = $e.tool_input
    $r = Read-GuardRules
    $skip = Test-GuardBypass $e $s
    if ($e.tool_name -eq 'Bash' -and $data.command -is [string]) {
        $others = $false
        foreach ($other in $s.actors) {
            if ($other.id -and $other.id -cne $e.agent_id) { $others = $true }
        }
        $hit = Get-GuardReason $data.command $r $others 0
        if ($hit -and (!$skip -or $hit -eq $r.secret)) { return @{deny=$hit} }
        if ($skip) { return }
        $a = Get-GuardActor $e $s
        if ($a.pre -ceq $e.tool_use_id) { return }
        $a.pre = $e.tool_use_id
        $cmd = $data.command.Trim()
        $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $key = ''
        if ($cmd -match $r.poll) { $key = Get-Digest $cmd }
        if ($key -and $key -eq $a.poll -and $a.turn -ceq $e.turn_id -and $now - $a.at -lt 30000) {
            $a.polls++
        } else { $a.polls = 1 }
        $a.poll = $key
        $wait = $cmd -match '^(?:sleep|start-sleep|wait|wait-process|wait-job)\b'
        if ($a.turn -cne $e.turn_id -or $now-$a.at -ge 120000 -or $wait) {
            $a.sequence=@()
            $a.warned=$false
        }
        if (!$wait) {
            if (!$a.sequence) { $a.sequence=@() }
            $a.sequence+=@(Get-Digest $cmd)
            if ($a.sequence.Count -gt 12) { $a.sequence=$a.sequence[-12..-1] }
        }
        $a.turn = $e.turn_id
        $a.at = $now
        for ($n=2; !$a.warned -and $n -le 4 -and $a.sequence.Count -ge 3*$n; $n++) {
            $offset=$a.sequence.Count-3*$n
            $same=$true
            $varied=$false
            for ($j=0; $j -lt 3*$n; $j++) {
                if ($a.sequence[$offset+$j] -ne $a.sequence[$offset]) { $varied=$true }
                if ($a.sequence[$offset+$j] -ne $a.sequence[$offset+($j%$n)]) { $same=$false; break }
            }
            if ($varied -and $same) {
                $a.warned=$true
                return @{context=$r.text.sequence}
            }
        }
        if ($a.polls -eq $r.repeat) { return @{context=$r.text.poll} }
    } elseif (!$skip -and $e.tool_name -eq 'apply_patch') {
        return Get-GuardPatch $e $s $r
    } elseif (!$skip -and $e.tool_name -like '*spawn_agent' -and $data -is [Collections.IDictionary]) {
        $notes = @()
        if ($data.task_name -isnot [string] -or $r.taskWords -cnotcontains $data.task_name.Split('_')[0]) { $notes += $r.text.task }
        if ($data.fork_turns -cne 'none') { $notes += $r.text.fork }
        if ($notes.Count) { return @{context=($notes -join ' ')} }
    }
}

function Test-GuardFailure($e, $r) {
    $result = $e.tool_response
    if (!$result) { return $false }
    if ($result -is [string]) { $msg = $result }
    else {
        $msg = (@(foreach ($field in $result.error,$result.stderr,$result.output,$result.message) {
            if ($field -is [string]) { $field }
        }) -join [char]10).Trim()
    }
    if ($null -ne $result.deny -or $result.denied -eq $true -or $result.decision -eq 'deny' -or
        $result.permission.decision -eq 'deny' -or $result.permission.behavior -eq 'deny' -or
        $result.permissionDecision -eq 'deny' -or
        (Test-GuardPattern $r.denied $msg.Substring(0,[Math]::Min(4096,$msg.Length)))) { return $false }
    $code = $result.exit_code
    if ($null -eq $code) { $code = $result.exitCode }
    $rest = $msg.Trim()
    if ($rest -match $r.exit) {
        if ($null -eq $code) { $code = [int]$Matches[1] }
        $rest = $rest.Substring($Matches[0].Length)
    }
    if ($code -eq 0 -or $result.success -eq $true -or $result.ok -eq $true) { return $false }
    if ($code -eq 1 -and $e.tool_name -eq 'Bash' -and $e.tool_input.command -is [string]) {
        $cmd = $e.tool_input.command.Trim()
        if ($cmd -match '^(diff|cmp|fc|git diff)( |$)') { return $false }
        if ($cmd -match $r.emptySearch -and !($rest -replace '^Output:\s*','')) { return $false }
    }
    return (($code -is [int] -or $code -is [long]) -and $code -ne 0) -or
        ($result.success -is [bool] -and !$result.success) -or
        ($result.ok -is [bool] -and !$result.ok) -or $result.status -ceq 'failed' -or
        ($result.isError -is [bool] -and $result.isError) -or
        ($result.is_error -is [bool] -and $result.is_error) -or
        [bool]$result.error -or $msg.Trim() -match '^(error|failed|failure|refused)[.!]?$'
}

function Invoke-GuardsPostToolUse($e, $s) {
    if (Test-GuardBypass $e $s) { return }
    $a = Get-GuardActor $e $s
    if ($a.post -ceq $e.tool_use_id) { return }
    $a.post = $e.tool_use_id
    $r = Read-GuardRules
    if (!(Test-GuardFailure $e $r)) {
        $a.failures = 0
        return
    }
    if ($e.tool_name -eq 'Bash' -and $e.tool_input.command -is [string]) {
        $key = Get-Digest $e.tool_input.command.Trim()
        if ($key -eq $a.last -and $a.failedTurn -ceq $e.turn_id) { $a.failures++ }
        else { $a.failures = 1 }
        $a.failedTurn = $e.turn_id
        $a.last = $key
        if ($a.failures -eq $r.repeat) { return @{context=$r.text.repeat} }
    }
    if ($null -eq $s.hints) { $s.hints = @() }
    if ($s.hints -cnotcontains $e.tool_name) {
        $s.hints += $e.tool_name
        return @{context=$r.text.failure}
    }
}

function Get-GuardRelative($file, $cwd) {
    $root = $cwd.Replace('\','/').TrimEnd('/') + '/'
    $path = $file.Replace('\','/')
    if ($root -match '^[a-z]:/') {
        $root = $root.ToLowerInvariant()
        $path = $path.ToLowerInvariant() -replace '^/(?:mnt/)?([a-z])/', '$1:/'
    }
    if ($path.StartsWith($root, [StringComparison]::Ordinal)) { $path = $path.Substring($root.Length) }
    if ($path -match '^(/|[a-z]:)|[\x00-\x1f]') { return '' }
    $parts = [Collections.Generic.List[string]]::new()
    foreach ($segment in $path.Split('/')) {
        if ($segment -eq '..') {
            if (!$parts.Count) { return '' }
            $parts.RemoveAt($parts.Count-1)
        } elseif ($segment -and $segment -ne '.') { $parts.Add($segment) }
    }
    return $parts -join '/'
}

function Read-GuardFile($cwd, $rel) {
    if ($cwd -match '^[\\/]{2}') { return '' }
    $path = $cwd
    foreach ($part in $rel.Split('/')) {
        if ($part -match '[:*?]|[ .]$') { return '' }
        $path = [IO.Path]::Combine($path, $part)
        try {
            if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) { return '' }
        } catch { return '' }
    }
    $file = [IO.FileInfo]::new($path)
    if (!$file.Exists -or $file.Length -gt 262144) { return '' }
    return [IO.File]::ReadAllText($file.FullName, $utf8)
}

# Match project globs as reachable path offsets without executing project-supplied regexes.
function Test-GuardGlob($pattern, $path) {
    $g = $pattern.Trim().Replace('\','/').ToLowerInvariant() -replace '^\./',''
    $path = $path.ToLowerInvariant()
    if (!$g -or $g.Length -gt 300 -or $path.Length -gt 1024) { return $false }
    $reachable = [bool[]]::new($path.Length+1)
    $reachable[0] = $true
    for ($i = 0; $i -lt $g.Length; $i++) {
        $c = $g[$i]
        if ($c -ne '*') {
            for ($j = $path.Length; $j -gt 0; $j--) {
                $reachable[$j] = $reachable[$j-1] -and ($c -eq $path[$j-1] -or ($c -eq '?' -and $path[$j-1] -ne '/'))
            }
            $reachable[0] = $false
        } else {
            $deep = $g[$i+1] -eq '*'
            if ($deep) { $i++ }
            $dirs = $deep -and $g[$i+1] -eq '/'
            if ($dirs) { $i++ }
            $open = $false
            for ($j = 1; $j -le $path.Length; $j++) {
                $open = ($open -or $reachable[$j-1]) -and ($deep -or $path[$j-1] -ne '/')
                if ($open -and (!$dirs -or $path[$j-1] -eq '/')) { $reachable[$j] = $true }
            }
        }
    }
    return $reachable[$path.Length]
}

function Get-GuardLocks($cwd) {
    try {
        $text = Read-GuardFile $cwd '.agent/test-lock.json'
        if (!$text) { return }
        $items = $json.DeserializeObject($text)
        if ($items -isnot [array]) { $items = $items.locked }
        if ($items -isnot [array]) { return }
        $count = 0
        foreach ($g in $items) {
            if ($g -is [string] -and $g.Trim()) {
                $g
                if (++$count -ge 200) { return }
            }
        }
    } catch {}
}

function Get-GuardPatch($e, $s, $r) {
    $data = $e.tool_input
    $body = $data
    if ($body -isnot [string]) {
        $body = $data.command
        if (!$body) { $body = $data.patch }
        if (!$body) { $body = $data.input }
    }
    if ($body -isnot [string] -or $body -cnotmatch '^\s*\*\*\* Begin Patch\r?\n' -or
        $body -cnotmatch '\n\*\*\* End Patch\s*$') { return }
    $headers = '(?m)^\*\*\* (?:(?:Add|Update|Delete) File|Move to): ([^\r\n]+)\r?$'
    $files = [Collections.Generic.List[string]]::new()
    foreach ($m in [regex]::Matches($body, $headers)) {
        $rel = Get-GuardRelative $m.Groups[1].Value.Trim() $e.cwd
        if ($rel) { $files.Add($rel) }
        if ($files.Count -gt 200) { return }
    }
    if (!$files.Count) { return }
    $a = Get-GuardActor $e $s
    $locks = @()
    if ($a.id) { $locks = @(Get-GuardLocks $e.cwd) }
    if ($null -eq $s.authors) { $s.authors = @{} }
    $pending = @()
    $overlap = $false
    foreach ($file in $files) {
        if ($file -match $r.demand.file) {
            $lines = (Read-GuardFile $e.cwd $file) -split '\r?\n',($r.demand.head_lines+1)
            $head = $lines[0..([Math]::Min($lines.Count,$r.demand.head_lines)-1)] -join [char]10
            if ($head -match $r.demand.locked -and $head -notmatch $r.demand.draft) { return @{deny=$r.text.demand} }
        }
        $id = Get-Digest ([IO.Path]::Combine($e.cwd,$file).Replace('\','/'))
        $author = $s.authors[$id]
        if ($a.id) {
            if ($null -ne $author -and $author -cne $a.id) { return @{deny=$r.text.test} }
            foreach ($g in $locks) {
                if (Test-GuardGlob $g $file) { return @{deny=$r.text.test} }
            }
        }
        foreach ($other in $s.actors) {
            if ($other.id -cne $a.id -and $other.writes -contains $id) { $overlap = $true }
        }
        $pending += @{id=$id; test=(Test-GuardPattern $r.testPaths "/$file")}
    }
    foreach ($item in $pending) {
        if ($item.test -and (!$a.id -or $null -eq $s.authors[$item.id])) { $s.authors[$item.id] = $a.id }
        if ($a.writes -notcontains $item.id) { $a.writes += $item.id }
    }
    if ($a.writes.Count -gt 200) { $a.writes = $a.writes[-200..-1] }
    if ($overlap) { return @{context=$r.text.overlap} }
}
