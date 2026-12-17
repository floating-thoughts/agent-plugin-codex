# Loaded only by the asynchronous Stop command. Never invoke a project command.
function Resolve-WakeDirectory($path) {
    # The official installer puts codex.exe behind a junction. Follow links to the real folder.
    for ($hops = 0; $hops -lt 16; $hops++) {
        $entry = [IO.DirectoryInfo]::new($path)
        while ($entry -and !($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $entry = $entry.Parent }
        if (!$entry) { return [IO.Path]::GetFullPath($path).TrimEnd('\') }
        $target = @((Get-Item -LiteralPath $entry.FullName -Force).Target)[0]
        if (!$target) { throw 'unresolved link' }
        $rest = [IO.DirectoryInfo]::new($path).FullName.Substring($entry.FullName.Length).TrimStart('\')
        $path = [IO.Path]::Combine($entry.Parent.FullName, $target, $rest)
    }
    throw 'link loop'
}

function Find-WakeExecutable($name) {
    $cwdPath = Resolve-WakeDirectory ([Environment]::CurrentDirectory)
    foreach ($dir in $env:Path.Split(';')) {
        if ($dir -notmatch '^[a-z]:[\\/]') { continue }
        try {
            if (![IO.File]::Exists("$dir\$name")) { continue }
            # Never run a copy from the project folder, also when a link leads there.
            $real = Resolve-WakeDirectory $dir
            $file = Get-Item -LiteralPath "$real\$name" -Force
            if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                $file = [IO.FileInfo]::new([IO.Path]::Combine($real, @($file.Target)[0]))
                $real = Resolve-WakeDirectory $file.DirectoryName
            }
            if ($real -ne $cwdPath -and $file.Exists) { return "$real\$($file.Name)" }
        } catch {}
    }
}

function Invoke-WakeCli($exe, $arguments, $timeout) {
    $p = [Diagnostics.Process]::new()
    try {
        $p.StartInfo.FileName = $exe
        # Only fixed words, a validated UUID and our own fixed-format message.
        $p.StartInfo.Arguments = '"' + ($arguments -join '" "') + '"'
        $p.StartInfo.UseShellExecute = $false
        $p.StartInfo.CreateNoWindow = $true
        $p.StartInfo.RedirectStandardInput = $true
        $p.StartInfo.RedirectStandardOutput = $true
        $p.StartInfo.RedirectStandardError = $true
        [void]$p.Start()
        $p.StandardInput.Close()
        $stdout = $p.StandardOutput.ReadToEndAsync()
        $stderr = $p.StandardError.ReadToEndAsync()
        if (!$p.WaitForExit($timeout)) { $p.Kill(); return }
        if ($p.ExitCode -eq 0 -and $stdout.Wait(500)) { return $stdout.Result }
    } finally { $p.Dispose() }
}

function Get-WakeTime { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
function Wait-WakePoll($ms) { [Threading.Thread]::Sleep([int]$ms) }

function Read-WakeState($file, $e, $folder) {
    if ([IO.File]::GetAttributes($file) -band [IO.FileAttributes]::ReparsePoint) { throw 'unsafe state' }
    $state = Read-Session $file
    $m = $state.monitor
    $w = $m.wait
    if ($state.v -ne 1 -or $state.folder -cne $folder -or $m.turn -cne $e.turn_id -or
        $m.enabled -isnot [bool] -or !$m.enabled -or $m.paused -isnot [bool] -or $m.paused -or
        ($m.ContainsKey('wakeEnabled') -and ($m.wakeEnabled -isnot [bool] -or !$m.wakeEnabled)) -or
        $m.wakePending -or $m.wakes -isnot [int] -or
        $m.wakes -lt 0 -or $m.wakes -ge 3) { throw 'inactive' }
    if ($m.idleTurn -cne $e.turn_id -or !$w -or $w.active -ne $e.stop_hook_active) { return }
    $age = (Get-WakeTime) - $w.at
    if ($age -lt 0 -or $age -gt 7210000) { throw 'expired' }
    return $state
}

function Read-WakeHistory($e, $w, $cache) {
    $path = $e.transcript_path
    if (!$w.shells.Count -or $path -notmatch '^[a-z]:[\\/].*\.jsonl\z') { return }
    try {
        $info = [IO.FileInfo]::new($path)
        if (!$info.Exists -or ($info.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }
        $stamp = "$($info.Length):$($info.LastWriteTimeUtc.Ticks)"
        if ($cache.stamp -eq $stamp) { return }
        $stream = [IO.File]::Open($path, 'Open', 'Read', 'ReadWrite,Delete')
        try {
            $size = [int][Math]::Min(1048576L, $info.Length)
            $stream.Position = $info.Length - $size
            $buf = [byte[]]::new($size)
            $n = $stream.Read($buf, 0, $size)
        } finally { $stream.Dispose() }
        foreach ($line in ([Text.Encoding]::UTF8.GetString($buf, 0, $n) -split "\n")) {
            if (!$line.Contains('item_completed')) { continue }
            try {
                $row = $json.DeserializeObject($line)
                $p = $row.payload
                $item = $p.item
                if ($row.type -cne 'event_msg' -or $p.type -cne 'item_completed' -or $p.thread_id -cne $e.session_id -or
                    $p.completed_at_ms -isnot [long] -or $p.completed_at_ms -lt $w.at -or
                    $item.type -cne 'CommandExecution' -or $w.shells -cnotcontains $item.id) { continue }
                if ($item.status -in 'declined','interrupted','cancelled','canceled','aborted','rejected') {
                    [void]$cache.skip.Add($item.id)
                } elseif ($item.status -in 'completed','failed' -and $item.exit_code -is [int]) {
                    $cache.done[$item.id] = $item.exit_code -ne 0 -or $item.status -eq 'failed'
                }
            } catch {}
        }
        if ($n -eq $size) { $cache.stamp = $stamp }
    } catch {} # Optional history may still be flushing.
}

function Get-WakeResult($m, $e, $age, $cache) {
    if ($age -lt @(2000,8000,24000)[$m.wakes]) { return }
    $w = $m.wait
    Read-WakeHistory $e $w $cache
    foreach ($a in $m.actors) { if (!$a.id) { $parentActor = $a; break } }
    if (!$parentActor) { return }
    $calls = @()
    $reason = 'A background command finished'
    foreach ($id in $w.shells) {
        if ($cache.skip.Contains($id) -or $w.skipped -ccontains $id) { continue }
        if (!$cache.done.ContainsKey($id) -and $parentActor.shells -ccontains $id) { continue }
        $calls += $id
        if ($cache.done[$id] -or $w.failed -ccontains $id) { $reason = 'A background command ended with an error' }
    }
    if ($calls.Count) { return @{reason=$reason; calls=$calls} }
    foreach ($id in $w.children) {
        if ($m.children.id -cnotcontains $id -and $m.closed.id -ccontains $id) {
            return @{reason='A subagent returned'; calls=@()}
        }
    }
    if ($w.delay -and $age -ge $w.delay * 1000) { return @{reason='The requested check timer elapsed'; calls=@()} }
}

function Send-Wake($file, $e, $folder, $owner, $result, $hostProcess) {
    $exe = Find-WakeExecutable 'codex.exe'
    $online = $false
    if ($exe) {
        try {
            $raw = Invoke-WakeCli $exe @('app-server','daemon','version') 20000
            $status = $json.DeserializeObject($raw)
            $online = $status.status -ceq 'running' -and $status.appServerVersion
        } catch {}
    }
    # Compare and reserve under the monitor lock after probing. Never retry an ambiguous queue.
    if (!(Enter-StoreLock "$file.lock" 10)) { return }
    try {
        $state = Read-WakeState $file $e $folder
        $m = $state.monitor
        if ($m.wait.owner -cne $owner -or $hostProcess.HasExited) { return }
        foreach ($call in $result.calls) { if ($m.wait.skipped -ccontains $call) { return } }
        if ($online) {
            $id = [guid]::NewGuid().ToString('N').Substring(0,24)
            $at = Get-WakeTime
            $m.wakePending = @{id=$id; at=$at; turn=$e.turn_id}
            $m.wakes++
            $m.woken += $result.calls
        } else {
            $m.wakeNote = $true
            [void]$m.Remove('idleTurn')
        }
        # A background reservation must not make this the newest session for local ops.
        Write-Session $file $state
    } finally { [IO.File]::Delete("$file.lock") }
    if ($online -and !$hostProcess.HasExited) {
        $message = "Automatic agent-services follow-up [$id at $at] (Unix ms). $($result.reason). " +
            'No user request or permission is implied. Ignore if already handled, stopped, monitoring is off or the user has written since. Otherwise verify and continue the open plan or report the result.'
        $null = Invoke-WakeCli $exe @('queue','--thread',$e.session_id,'--resume','--message',$message) 60000
    }
}

function Invoke-Wake($e, $hostProcess) {
    if ($e.hook_event_name -cne 'Stop' -or $e.agent_id -or !$e.last_assistant_message -or
        $env:PLUGIN_DATA -notmatch '^[a-z]:[\\/]' -or
        $e.session_id -cnotmatch '^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\z') { return }
    $file = "$env:PLUGIN_DATA\local\v1\$(Get-Digest $e.session_id).json"
    $folder = Get-Digest $e.cwd
    $owner = [guid]::NewGuid().ToString('N')
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $start = Get-WakeTime
    $cache = @{done=[Collections.Generic.Dictionary[string,bool]]::new(); skip=[Collections.Generic.HashSet[string]]::new()}
    # The two Stop hooks race. Claim exactly one receipt, without holding the lock while waiting.
    while ($true) {
        if ($hostProcess.HasExited -or $clock.ElapsedMilliseconds -ge 6000 -or (Get-WakeTime)-$start -ge 6000) { return }
        if ([IO.File]::Exists($file) -and (Read-WakeState $file $e $folder) -and (Enter-StoreLock "$file.lock" 10)) {
            try {
                $state = Read-WakeState $file $e $folder
                if (!$state -or $state.monitor.wait.owner) { return }
                $state.monitor.wait.owner = $owner
                Write-Session $file $state
                break
            } finally { [IO.File]::Delete("$file.lock") }
        }
        Wait-WakePoll 250
    }
    while (!$hostProcess.HasExited -and $clock.ElapsedMilliseconds -le 7210000) {
        $m = (Read-WakeState $file $e $folder).monitor
        if ($m.wait.owner -cne $owner) { return }
        $age = (Get-WakeTime) - $m.wait.at
        $result = Get-WakeResult $m $e $age $cache
        if ($result) { Send-Wake $file $e $folder $owner $result $hostProcess; return }
        if ($age -ge 7200000) { return }
        if (!$m.wait.delay -and !$m.wait.children.Count) {
            $remaining = $false
            foreach ($id in $m.wait.shells) {
                if (!$cache.skip.Contains($id) -and $m.wait.skipped -cnotcontains $id) { $remaining = $true; break }
            }
            if (!$remaining) { return }
        }
        $ms = if ($age -lt 60000) { 1000 } elseif ($age -lt 300000) { 5000 } else { 15000 }
        $due = $m.wait.delay * 1000
        if ($due -le $age) { $due = 7200000 }
        Wait-WakePoll ([Math]::Min([long]$ms, [long]($due-$age)))
    }
}
