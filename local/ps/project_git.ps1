# Only fixed arguments and validated Git object IDs enter this command line.
# File names travel as NUL-delimited UTF-8 on stdin.
function Invoke-ProjectGit($repo,$command,$index=$false,[string]$stdin='') {
    $start=[Diagnostics.ProcessStartInfo]::new()
    $start.FileName=$repo.exe
    $start.WorkingDirectory=$repo.dir
    $start.Arguments="--no-optional-locks -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.untrackedCache=false -c submodule.recurse=false -c commit.gpgSign=false $command"
    $start.UseShellExecute=$false
    $start.CreateNoWindow=$true
    $start.RedirectStandardInput=$true
    $start.RedirectStandardOutput=$true
    $start.RedirectStandardError=$true
    $start.StandardOutputEncoding=$utf8
    $envs=$start.EnvironmentVariables
    foreach ($k in @($envs.Keys)) { if ($k -match '^GIT_') { $envs.Remove($k) } }
    $envs['GIT_TERMINAL_PROMPT']='0'
    $envs['GIT_LITERAL_PATHSPECS']='1'
    $envs['GIT_NO_LAZY_FETCH']='1'
    $envs['GIT_ALLOW_PROTOCOL']=''
    $envs['GIT_AUTHOR_NAME']=$envs['GIT_COMMITTER_NAME']='agent-services'
    $envs['GIT_AUTHOR_EMAIL']=$envs['GIT_COMMITTER_EMAIL']='snapshot@agent-services.invalid'
    if ($index) { $envs['GIT_INDEX_FILE']=$repo.index }
    $proc=[Diagnostics.Process]::Start($start)
    try {
        $out=$proc.StandardOutput.ReadToEndAsync()
        $err=$proc.StandardError.ReadToEndAsync()
        $stream=$proc.StandardInput.BaseStream
        if ($stdin) {
            $bytes=$utf8.GetBytes($stdin)
            $stream.Write($bytes,0,$bytes.Length)
        }
        $stream.Close()
        if (!$proc.WaitForExit(3000)) { $proc.Kill(); throw 'timeout' }
        if ($proc.ExitCode -ne 0 -or $out.Result.Length -gt 2097152) { throw 'git' }
        return $out.Result
    } finally { $proc.Dispose() }
}

function Get-SnapshotRepo($dir) {
    if (![IO.Directory]::Exists("$dir\.git") -and ![IO.File]::Exists("$dir\.git")) { return }
    $repo=@{dir=$dir; exe=(Get-Command git.exe -CommandType Application | Select-Object -First 1).Source
        scope=(Get-Digest $dir).Substring(0,16); prefix='refs/agent-services/snap/codex/'; list=@()}
    $repo.meta=(Invoke-ProjectGit $repo 'rev-parse --absolute-git-dir').Trim()
    $repo.index=[IO.Path]::Combine($repo.meta,"agent-services-snap-$([guid]::NewGuid().ToString('N')).index")
    $refs=Invoke-ProjectGit $repo "for-each-ref `"--format=%(refname) %(objectname) %(tree) %(subject)`" $($repo.prefix)"
    foreach ($line in ($refs -split '\r?\n')) {
        if ($line -cnotmatch '^refs/agent-services/snap/codex/(\d{8}T\d{9}Z-[0-9a-f]{4}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) codex-([0-9a-f]{16}) ') { continue }
        if ($Matches[4] -ceq $repo.scope) { $repo.list+=@{id=$Matches[1]; oid=$Matches[2]; tree=$Matches[3]} }
    }
    return $repo
}

function Test-SnapshotExcluded($path) {
    return $path -match '(?:^|/)rollout-[^/]*\.jsonl$|(?:^|/)\.agent/(?:codex-project\.lock|codex-preview-[a-f0-9]{64}\.json|jobs\.json|evidence\.json|audit[^/]*\.jsonl|task-state\.(?:json|md)|handover\.md|[^/]*\.bad-[^/]*|memory-facts\.json)$'
}

function Get-SnapshotTree($repo) {
    $paths=[Collections.Generic.HashSet[string]]::new()
    $n=$total=0
    $files=Invoke-ProjectGit $repo 'ls-files -z --cached --others --exclude-standard --stage'
    foreach ($row in $files.Split([char]0)) {
        if (!$row) { continue }
        $tracked=$row -cmatch '^(\d+) [a-f0-9]+ (\d)\t(.*)$'
        if ($tracked -and (!$Matches[1].StartsWith('100') -or $Matches[2] -ne '0')) { throw 'unsupported' }
        $name=if ($tracked) { $Matches[3] } else { $row }
        if (Test-SnapshotExcluded $name) { continue }
        $path=Get-ProjectPath $repo.dir $name
        if ([IO.Directory]::Exists($path)) { throw 'directory' }
        if (![IO.File]::Exists($path)) { continue }
        if (!$tracked) {
            if (++$n -gt 5000) { throw 'files' }
            $size=[IO.FileInfo]::new($path).Length
            if ($size -gt 8388608) { continue }
            $total+=$size
            if ($total -gt 67108864) { throw 'size' }
        }
        [void]$paths.Add($name)
    }
    $null=Invoke-ProjectGit $repo 'read-tree --empty' $true
    if ($paths.Count) {
        $data=($paths -join [char]0)+[char]0
        $attrs=(Invoke-ProjectGit $repo 'check-attr -z --stdin filter' $true $data).Split([char]0)
        for ($k=2; $k -lt $attrs.Length; $k+=3) {
            if ($attrs[$k] -notin 'unspecified','unset') { throw 'filter' }
        }
        $null=Invoke-ProjectGit $repo 'add -f --pathspec-from-file=- --pathspec-file-nul' $true $data
    }
    $tree=(Invoke-ProjectGit $repo 'write-tree' $true).Trim()
    if ($tree -cnotmatch '^[0-9a-f]{40,64}$') { throw 'tree' }
    return $tree
}

function New-SnapshotRef($repo,$tree,$reason) {
    if ($reason -eq 'turn-end' -and $repo.list.Count -and $repo.list[-1].tree -eq $tree) { return }
    $id=[datetime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ')+'-'+[guid]::NewGuid().ToString('N').Substring(0,4)
    $oid=(Invoke-ProjectGit $repo "commit-tree $tree -m `"codex-$($repo.scope) $reason $id`"").Trim()
    if ($oid -cnotmatch '^[0-9a-f]{40,64}$') { throw 'commit' }
    $ops="create $($repo.prefix)$id $oid`n"
    for ($k=0; $k -lt $repo.list.Count-49; $k++) {
        $ops+="delete $($repo.prefix)$($repo.list[$k].id) $($repo.list[$k].oid)`n"
    }
    $null=Invoke-ProjectGit $repo 'update-ref --stdin' $false $ops
    return $id
}

function Save-ProjectSnapshot($dir,$s) {
    $repo=Get-SnapshotRepo $dir
    if (!$repo) { return }
    try { $null=New-SnapshotRef $repo (Get-SnapshotTree $repo) 'turn-end' }
    finally { [IO.File]::Delete($repo.index) }
}

function Get-SnapshotChanges($repo,$a,$b) {
    $rows=(Invoke-ProjectGit $repo "diff-tree -r --no-renames --name-status -z $a $b").Split([char]0)
    for ($k=0; $k+1 -lt $rows.Count; $k+=2) {
        $path=$rows[$k+1]
        if (Test-SnapshotExcluded $path) { continue }
        $action=@{A='delete'; M='restore'; D='re-create'}[$rows[$k]]
        if (!$action) { throw 'change' }
        @{path=$path; action=$action}
    }
}

function Invoke-ProjectUndo($dir,$words,$s) {
    $repo=Get-SnapshotRepo $dir
    if (!$repo) { return @{ok=$false;error='Undo needs a Git repository in the project.'} }
    $action,$id,$token,$skip=$words
    $ids=@(foreach ($x in $repo.list) { $x.id })
    if ($action -eq 'list') {
        [array]::Reverse($ids)
        if ($ids.Count -gt 20) { $ids=$ids[0..19] }
        return @{snapshots=$ids}
    }
    $at=[array]::IndexOf($ids,$id)
    if ($at -lt 0 -or $action -cnotin 'preview','restore') { return @{result='Undo: choose a snapshot from the list.'} }
    $snap=$repo.list[$at]
    $next=$repo.list[$at+1]
    try {
        $tree=Get-SnapshotTree $repo
        $rows=@(Get-SnapshotChanges $repo $snap.tree $tree)
        $later=if ($next) { Get-SnapshotChanges $repo $next.tree $tree } else { $rows }
        $conflicts=@(foreach ($item in $later) { $item.path })
        $tracked=(Invoke-ProjectGit $repo 'ls-files -z').Split([char]0)
        $digestText="$dir`n$($s.session)`n$($snap.oid)`n$tree`n$($next.oid)"
        foreach ($row in $rows) {
            $path=Get-ProjectPath $dir $row.path
            if (($row.action -eq 'delete' -and $tracked -contains $row.path) -or ($row.action -eq 're-create' -and ([IO.File]::Exists($path) -or [IO.Directory]::Exists($path)))) { $row.skip=$true }
            if ($conflicts -contains $row.path) { $row.conflict=$true }
            $digestText+="`n$($row.path) $($row.skip) $($row.conflict)"
        }
        $digest=Get-Digest $digestText
        $now=[datetimeoffset]::UtcNow.ToUnixTimeMilliseconds()
        if ($action -eq 'preview') {
            $s.preview=@{id=[guid]::NewGuid().ToString('N'); digest=$digest; at=$now}
            $total=$rows.Count
            if ($total -gt 100) { $rows=$rows[0..99] }
            return @{preview_id=$s.preview.id; changes=$rows; total=$total}
        }
        $preview=$s.preview
        [void]$s.Remove('preview')
        if (!$preview -or $token -cne $preview.id -or $digest -cne $preview.digest -or $now-$preview.at -gt 300000) { return @{result='Not restored: preview missing or stale.'} }
        if ($rows.Count -gt 100 -or ($skip -cne '--skip-changed' -and ($rows | Where-Object { $_.conflict }))) { return @{result='Not restored: files changed later or preview incomplete.'} }
        foreach ($marker in 'MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-merge','rebase-apply','index.lock') {
            $path=[IO.Path]::Combine($repo.meta,$marker)
            if ([IO.File]::Exists($path) -or [IO.Directory]::Exists($path)) { return @{result='Not restored: git operation in progress.'} }
        }
        $selected=@($rows | Where-Object { !$_.conflict -and !$_.skip })
        if (!$selected.Count) { return @{result='Nothing to restore.'} }
        $write=@(foreach ($row in $selected) { if ($row.action -ne 'delete') { $row.path } })
        $saved=New-SnapshotRef $repo $tree 'before-undo'
        if ($write.Count) {
            $null=Invoke-ProjectGit $repo "read-tree $($snap.tree)" $true
            $null=Invoke-ProjectGit $repo 'checkout-index -f -z --stdin' $true (($write -join [char]0)+[char]0)
        }
        foreach ($row in $selected) {
            if ($row.action -eq 'delete') { [IO.File]::Delete((Get-ProjectPath $dir $row.path)) }
        }
        $left=@(Get-SnapshotChanges $repo $snap.tree (Get-SnapshotTree $repo) | ForEach-Object { $_.path })
        return @{restored=@(foreach ($item in $selected) { if ($left -notcontains $item.path) { $item.path } }); backup=$saved}
    } finally { [IO.File]::Delete($repo.index) }
}
