param([string[]]$argv)

$modulesDir = $PSScriptRoot
$events = 'SessionStart','UserPromptSubmit','PreToolUse','PostToolUse','SubagentStart','SubagentStop','Interrupt','PreCompact','PostCompact','Stop','SessionEnd'
$tools = 'Bash','spawn_agent','collaborationspawn_agent','apply_patch'
$fields = 'session_id','turn_id','hook_event_name','cwd','transcript_path','model',
    'permission_mode','agent_id','agent_type','agent_transcript_path','stop_hook_active',
    'last_assistant_message','tool_name','tool_input','tool_use_id','tool_response',
    'prompt','trigger','source','reason','collaboration_mode','plan_mode'

function Get-Digest([string]$value) {
    $hash = [Security.Cryptography.SHA256]::Create()
    try {
        $bytes = $hash.ComputeHash($utf8.GetBytes($value))
        return [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
    } finally { $hash.Dispose() }
}

function Test-Id($value) {
    return $value -is [string] -and $value -cmatch '^[A-Za-z0-9_.:-]{1,200}\z'
}

function Test-Event($e) {
    $name = $e.hook_event_name
    foreach ($key in $e.Keys) { if ($fields -cnotcontains $key) { return $false } }
    if ($name -isnot [string] -or $events -cnotcontains $name -or !(Test-Id $e.session_id)) { return $false }
    if ($e.cwd -isnot [string] -or ![IO.Path]::IsPathRooted($e.cwd)) { return $false }
    if ($null -ne $e.agent_id -and !(Test-Id $e.agent_id)) { return $false }
    if ($name -in 'SessionStart','SessionEnd') { return $true }
    if (!(Test-Id $e.turn_id) -or ($name -like 'Subagent*' -and !$e.agent_id)) { return $false }
    if ($name -like '*Stop') {
        return $e.stop_hook_active -is [bool] -and $e.permission_mode -cin 'plan','default','acceptEdits','dontAsk','bypassPermissions' -and
            $e.ContainsKey('last_assistant_message') -and
            ($null -eq $e.last_assistant_message -or $e.last_assistant_message -is [string])
    }
    if ($name -like '*ToolUse') {
        return $tools -ccontains $e.tool_name -and (Test-Id $e.tool_use_id) -and $null -ne $e.tool_input
    }
    return $name -ne 'UserPromptSubmit' -or $e.prompt -is [string]
}

function Read-Event {
    $stream = [Console]::OpenStandardInput()
    $buf = [byte[]]::new(1048577)
    $size = 0
    while ($size -lt $buf.Length) {
        $n = $stream.Read($buf, $size, $buf.Length - $size)
        if (!$n) { break }
        $size += $n
    }
    if ($size -eq $buf.Length) { throw 'size' }
    $raw = $utf8.GetString($buf, 0, $size)
    if ($raw -notmatch '^\s*\{') { throw 'object' }
    return $json.DeserializeObject($raw)
}

# The secret screen for a Bash PreToolUse: envguard.cjs (generated from the Claude Code plugin's screen) under node
# when node.exe is on PATH, else only the rules in guards.ps1. It fails closed: node failing, timing out or printing
# anything but {"deny": text or null} is a refusal with this note.
$SecretFailed = 'agent-services note: the safety check could not process this command, so it was not run. Split it ' +
    'into shorter, simpler commands and run them one at a time; write long file contents with the file writing tool ' +
    'instead of a large heredoc. If the machine was busy, running the same command again may pass.'

function Find-NodeExe {
    foreach ($d in $env:Path.Split(';')) {
        if ($d -match '^[A-Za-z]:[\\/]' -and [IO.File]::Exists("$d\node.exe")) { return "$d\node.exe" }
    }
    return $null
}

function Get-SecretScreen($e) {
    if ($e -isnot [Collections.IDictionary] -or $e.hook_event_name -cne 'PreToolUse' -or $e.tool_name -cne 'Bash') { return $null }
    try {
        $command = $null
        if ($e.tool_input -is [Collections.IDictionary]) { $command = $e.tool_input.command }
        if ($command -is [array]) { $command = $command -join ' ' }
        if ($null -ne $command -and $command -isnot [string]) { return $SecretFailed }
        $node = Find-NodeExe
        if (!$node) { return $null }
        $info = [Diagnostics.ProcessStartInfo]::new($node)
        $info.Arguments = '"' + [IO.Path]::GetFullPath("$modulesDir\..\js\envguard.cjs") + '"'
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.RedirectStandardInput = $true
        $info.RedirectStandardOutput = $true
        $info.RedirectStandardError = $true
        $info.StandardOutputEncoding = $utf8
        $p = [Diagnostics.Process]::Start($info)
        try {
            $out = $p.StandardOutput.ReadToEndAsync()
            $null = $p.StandardError.ReadToEndAsync()
            $bytes = $utf8.GetBytes($json.Serialize(@{tool='PowerShell'; command=[string]$command}))
            $p.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
            $p.StandardInput.Close()
            if (!$p.WaitForExit(3000)) { try { $p.Kill() } catch {}; return $SecretFailed }
            $p.WaitForExit()
            if ($p.ExitCode -ne 0) { return $SecretFailed }
            $answer = $json.DeserializeObject($out.Result)
            if ($answer -isnot [Collections.IDictionary] -or !$answer.ContainsKey('deny')) { return $SecretFailed }
            if ($null -eq $answer.deny) { return $null }
            if ($answer.deny -is [string] -and $answer.deny) { return $answer.deny }
            return $SecretFailed
        } finally { $p.Dispose() }
    } catch { return $SecretFailed }
}

function Merge-Decisions($name, $decisions) {
    $contexts = @()
    foreach ($d in $decisions) {
        if ($name -eq 'PreToolUse' -and $d.deny -is [string] -and $d.deny) {
            return @{hookSpecificOutput=@{hookEventName=$name; permissionDecision='deny'; permissionDecisionReason=$d.deny}}
        }
        if ($name -like '*Stop' -and $d.hold -is [string] -and $d.hold) {
            return @{decision='block'; reason=$d.hold}
        }
        if ($d.context -is [string] -and $d.context) { $contexts += $d.context }
        if (!$notice -and $d.notice -is [string]) { $notice = $d.notice }
    }
    if ($contexts.Count -and $name -in 'SessionStart','UserPromptSubmit','SubagentStart','PreToolUse','PostToolUse') {
        $text = $contexts -join "`n"
        $text = $text.Substring(0, [Math]::Min(4096, $text.Length))
        return @{hookSpecificOutput=@{hookEventName=$name; additionalContext=$text}}
    }
    if ($notice) { return @{systemMessage=$notice} }
    return @{}
}

function Invoke-Modules($e, $state) {
    $name = $e.hook_event_name
    $decisions = @()
    if ($name -eq 'Operation' -and $e.op -ceq 'log') {
        $day=if ($e.args.Count) { $e.args[0] } else { [datetime]::UtcNow.ToString('yyyy-MM-dd') }
        $parsed=[datetime]::MinValue
        if ($e.args.Count -gt 1 -or ![datetime]::TryParseExact($day,'yyyy-MM-dd',[cultureinfo]::InvariantCulture,'None',[ref]$parsed)) {
            return @{ok=$false;error='Expected a UTC day YYYY-MM-DD.'}
        }
        $eventsForDay=@(foreach ($r in $state.events) {
            if ([datetimeoffset]::FromUnixTimeMilliseconds($r.at).UtcDateTime.ToString('yyyy-MM-dd') -ceq $day) { $r }
        })
        return @{day=$day; events=$eventsForDay}
    }
    if ($name -eq 'Operation' -and $e.op -ceq 'check' -and !$e.args.Count) {
        $rules=$json.DeserializeObject([IO.File]::ReadAllText("$modulesDir\..\guards.json",$utf8))
        $valid=$rules.commands -is [array] -and $rules.commands.Count -gt 0
        foreach ($m in 'monitor','guards','project','project_tool') {
            if (![IO.File]::ReadAllText("$modulesDir\$m.ps1",$utf8).StartsWith('# events ')) { $valid=$false }
        }
        foreach ($m in 'project_git','project_ops') {
            if (![IO.File]::Exists("$modulesDir\$m.ps1")) { $valid=$false }
        }
        if (!$valid) { return @{ok=$false;error='Missing local rules or modules.'} }
        return @{ok=$true;observed_at=$state.updated;runtime='PowerShell'}
    }
    if ($name -eq 'Operation' -and $e.op -ceq 'audit') {
        $rows=@()
        if ($state.audit) { $rows=$state.audit }
        $verified=$true
        $prior=$null
        foreach ($r in $rows) {
            $hash=Get-Digest (@($r.prev,$r.at,$r.tool,$r.reason) -join [char]10)
            if ($hash -cne $r.hash -or ($null -ne $prior -and $prior -cne $r.prev)) { $verified=$false }
            $prior=$r.hash
        }
        return @{refusals=$rows;verified=$verified}
    }
    if ($name -eq 'PostCompact' -and !$e.agent_id) {
        $state.recall=$true
        $state.project.compactions=[int]$state.project.compactions+1
    }
    if ($name -eq 'PostCompact') { return @{} }
    $recall = !$e.agent_id -and (($name -eq 'SessionStart' -and $e.source -eq 'compact') -or
        ($state.recall -and $name -in 'SessionStart','UserPromptSubmit','PreToolUse'))
    if ($recall -or (!$e.agent_id -and $name -eq 'SessionStart' -and $e.source -eq 'clear')) {
        $state.project.spanStart=[datetimeoffset]::UtcNow.ToUnixTimeMilliseconds()
        $state.project.reminder=$false
        $state.recall=$false
        $state.hint=$false
        $state.project.large=$false
        $state.project.prompts=$state.project.edits=0
        foreach ($phase in 'implement','test','review','deliver') { [void]$state.project.Remove($phase) }
    }
    $usage = $name -eq 'PreToolUse' -and $e.tool_input.command -match '\bop status\b'
    $status=@{}
    if ($e.op -ceq 'status') {
        $status=@{compactions=[int]$state.project.compactions;override=($state.guards.session -or $state.guards.turn);refusals=[int]$state.audit.Count}
    }
    # A held child retains its ownership and running job.
    $order=if ($name -eq 'SubagentStop') { 'monitor','guards','project' } else { 'guards','monitor','project' }
    foreach ($module in $order) {
        $path = "$modulesDir\$module.ps1"
        if ($module -eq 'project') {
            if ($name -eq 'PostToolUse') { $path="$modulesDir\project_tool.ps1" }
            if ($name -eq 'PreToolUse' -and !$recall -and !$usage) { continue }
        }
        if (![IO.File]::Exists($path)) { continue }
        $reader = [IO.File]::OpenText($path)
        try { $header = $reader.ReadLine() } finally { $reader.Dispose() }
        $registered=($header -split '\s+') -ccontains $name
        if (!$registered -and !($module -eq 'project' -and ($recall -or $usage))) { continue }
        . $path
        if ($module -eq 'project' -and ($recall -or $usage -or $name -in 'SessionStart','UserPromptSubmit')) {
            $info=Get-ProjectTranscript $e $state.project $recall
            if ($info) { $decisions+=@{context=$info} }
        }
        if (!$registered) { continue }
        $decision = & "Invoke-$module$name" $e $state.$module
        if (!$decision) { continue }
        if ($name -eq 'Operation') {
            if ($e.op -cne 'status') { return $decision }
            $status+=$decision
            continue
        }
        $decisions += $decision
        if ($name -eq 'SubagentStop' -and $decision.hold) { break }
        if ($name -eq 'PreToolUse' -and $decision.deny) {
            $rows=@()
            if ($state.audit) { $rows=$state.audit }
            $reason=$decision.deny
            if ($decision.audit) { $reason=$decision.audit }
            $r=@{at=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds();tool=$e.tool_name;reason=$reason;prev=[string]$rows[-1].hash}
            $r.hash=Get-Digest (@($r.prev,$r.at,$r.tool,$r.reason) -join [char]10)
            $rows+=$r
            if ($rows.Count -gt 50) { $rows=$rows[-50..-1] }
            $state.audit=$rows
            if ($recall) { $state.recall=$true }
            break
        }
    }
    if ($name -eq 'Operation') { return $status }
    if (!$e.agent_id -and !$state.hint -and [IO.File]::Exists("$modulesDir\project.ps1") -and ($recall -or
        ($name -eq 'UserPromptSubmit' -and $e.prompt -match '\b(agent-services|inbox|task state|monitor|override|audit|jobs|checkpoint|plan|deliver)\b') -or
        ($name -eq 'SessionStart' -and ($decisions.Count -or [IO.Directory]::Exists("$($e.cwd)\.agent") -or
        [IO.Directory]::Exists("$($e.cwd)\.git") -or [IO.File]::Exists("$($e.cwd)\agent-state.md"))))) {
        $entry=[IO.Path]::GetFullPath("$modulesDir\..\as.ps1").Replace("'","''")
        $line="agent-services local: powershell -NoProfile -ExecutionPolicy Bypass -File '$entry' op status"
        if ($line.Length -le 300 -and $line -notmatch '[\r\n]') {
            $decisions=@(@{context=$line})+$decisions
            $state.hint=$true
        }
    }
    if ($decisions.Count) { return Merge-Decisions $name $decisions }
    return @{}
}

function Enter-StoreLock($path, $tries) {
    for ($i = 0; $i -lt $tries; $i++) {
        try {
            [IO.File]::Open($path, 'CreateNew', 'Write', 'None').Dispose()
            return $true
        } catch [IO.IOException] {
            if ([IO.File]::Exists($path) -and [IO.File]::GetLastWriteTimeUtc($path) -lt [DateTime]::UtcNow.AddSeconds(-10)) {
                [IO.File]::Delete($path)
            }
            [Threading.Thread]::Sleep(15)
        }
    }
    return $false
}

function Read-Session($file) {
    if ([IO.FileInfo]::new($file).Length -gt 1048576) { throw 'size' }
    return $json.DeserializeObject([IO.File]::ReadAllText($file, $utf8))
}

function Find-Session($dir, $folder) {
    $time = 0
    $newest = $null
    foreach ($file in [IO.Directory]::EnumerateFiles($dir, '*.json')) {
        if ([IO.Path]::GetFileName($file) -cnotmatch '^[a-f0-9]{64}\.json$') { continue }
        try {
            if ([IO.File]::GetLastWriteTimeUtc($file) -lt $cutoff) {
                if ($folder) { continue }
                if (!(Enter-StoreLock "$file.lock" 1)) { continue }
                try {
                    if ([IO.File]::GetLastWriteTimeUtc($file) -lt $cutoff) { [IO.File]::Delete($file) }
                } finally { [IO.File]::Delete("$file.lock") }
            } elseif ($folder) {
                $item = Read-Session $file
                if ($item.folder -eq $folder -and $item.updated -ge $time) {
                    $time = $item.updated
                    $newest = $file
                }
            }
        } catch {}
    }
    return $newest
}

function Write-Session($file, $state) {
    $text = $json.Serialize($state)
    if ($utf8.GetByteCount($text) -gt 1048576) { throw 'size' }
    $tmp = "$file.$PID.tmp"
    try {
        [IO.File]::WriteAllText($tmp, $text, $utf8)
        if ([IO.File]::Exists($file)) {
            [IO.File]::Replace($tmp, $file, [Management.Automation.Language.NullString]::Value, $true)
        } else { [IO.File]::Move($tmp, $file) }
    } finally { [IO.File]::Delete($tmp) }
}

if (!$argv) { return }
$cutoff = [DateTime]::UtcNow.AddDays(-7)
if ($argv[0] -ceq 'op') {
    $data=$env:PLUGIN_DATA
    if (!$data -and $modulesDir -match '^(.*\\plugins)\\cache\\([^\\]+)\\([^\\]+)\\[^\\]+\\local\\ps$') {
        $data="$($Matches[1])\data\$($Matches[3])-$($Matches[2])"
    }
    if (!$data -or ![IO.Path]::IsPathRooted($data)) { return @{ok=$false;error='Run the installed plugin entry from the project.'} }
    $dir="$data\local\v1"
    $folder=Get-Digest $PWD.Path
    $file=$null
    if ([IO.Directory]::Exists($dir)) { $file=Find-Session $dir $folder }
    if (!$file) { return @{ok=$false;error='No recent session here. Check hook trust and the working folder.'} }
    $state=Read-Session $file
    if ($state.v -ne 1 -or $state.folder -ne $folder) { return @{ok=$false;error='Invalid local session.'} }
    $params = @(for ($i = 2; $i -lt $argv.Count; $i++) { $argv[$i] })
    $e = @{hook_event_name='Operation'; cwd=$PWD.Path; op=$argv[1]; args=$params}
    $result=Invoke-Modules $e $state
    if (!$result.Count) { return @{ok=$false;error='Unknown operation or invalid arguments.'} }
    return $result
}
if ($argv[0] -ceq 'hook') {
    $e=Read-Event
    $global:AsSecretDeny = Get-SecretScreen $e
}
if ($argv[0] -ceq 'hook' -and $env:PLUGIN_DATA -and [IO.Path]::IsPathRooted($env:PLUGIN_DATA)) {
    if (!(Test-Event $e)) { return @{} }
    $dir = [IO.Directory]::CreateDirectory("$env:PLUGIN_DATA\local\v1").FullName
    $folder = Get-Digest $e.cwd
    if ($e.hook_event_name -eq 'SessionStart') { $null = Find-Session $dir $null }
    $file = "$dir\$(Get-Digest $e.session_id).json"
    if (!(Enter-StoreLock "$file.lock" 10)) { return @{} }
    try {
        if ([IO.File]::GetLastWriteTimeUtc($file) -lt $cutoff) {
            $state = @{v=1; folder=$folder; updated=0; guards=@{}; monitor=@{}; project=@{}}
        } else {
            $state = Read-Session $file
            if ($state.v -ne 1) { return @{} }
        }
        $offline=$state.monitor.wakeNote
        $result = Invoke-Modules $e $state
        if ($offline -and !$state.monitor.wakeNote -and $e.hook_event_name -eq 'UserPromptSubmit') {
            $result.systemMessage='Automatic follow-up skipped because no local Codex server answered.'
        }
        $action=if ($result.decision -eq 'block') { 'hold' }
            elseif ($result.hookSpecificOutput.permissionDecision -eq 'deny') { 'deny' }
            elseif ($result.Count) { 'note' } else { 'none' }
        if (!$state.events) { $state.events=@() }
        # Only a host event changes which session local operations select.
        $state.updated = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $state.events+=@{at=$state.updated; event=$e.hook_event_name; action=$action}
        if ($state.events.Count -gt 100) { $state.events=$state.events[-100..-1] }
        Write-Session $file $state
        return $result
    } finally { [IO.File]::Delete("$file.lock") }
}
