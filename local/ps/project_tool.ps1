# events PostToolUse
function Invoke-ProjectPostToolUse($e,$s) {
    $s.session=$e.session_id
    $s.calls=[int]$s.calls+1
    $result=$e.tool_response
    if ($e.tool_name -eq 'Bash' -and $e.tool_input.command -is [string]) {
        $command=$e.tool_input.command.Trim()
        if ($command -notmatch '[;&|\r\n]' -and $command -match '^(?:python(?:3)?\s+-m\s+)?(pytest|unittest|ruff|eslint|mypy|tsc|cargo test|go test|npm test|npm run (?:test|lint|build|typecheck)|cargo build|dotnet test|dotnet build)(?:\s|$)') {
            $key=$Matches[1].ToLowerInvariant()
            $code=$result.exit_code
            if ($null -eq $code) { $code=$result.exitCode }
            if ($result -is [string] -and $result -match '^(?:Chunk ID: [\w.-]+\r?\n)?(?:Wall time: [\d.]+ seconds?\r?\n)?(?:exit code:?|process exited with code)\s*(-?\d+)\s*(?:\r?\n|$)') { $code=[int]$Matches[1] }
            if ($code -is [int]) {
                $kind=if ($key -match 'build') { 'build' } elseif ($key -match 'lint|ruff') { 'lint' } elseif ($key -match 'typecheck|mypy|tsc') { 'typecheck' } else { 'test' }
                if (!$s.runs) { $s.runs=@() }
                $s.runs+=@{program=$key.Split(' ')[0]; kind=$kind; ok=($code -eq 0); agent=[string]$e.agent_id; end=[datetimeoffset]::UtcNow.ToUnixTimeMilliseconds()}
                if ($s.runs.Count -gt 20) { $s.runs=$s.runs[-20..-1] }
            }
        }
    }
    if ($e.tool_response.isError -or $e.tool_response.is_error) { return }
    if ($e.tool_name -eq 'apply_patch') {
        $s.dirty=$true
        $s.edit=[datetimeoffset]::UtcNow.ToUnixTimeMilliseconds()
        $s.edits=[int]$s.edits+1
    }
    if ($e.tool_name -ne 'Bash' -or $e.tool_input.command -isnot [string]) { return }
    $readOnly='^(?:basename|cat|cd|cmp|date|diff|dir|dirname|du|df|echo|false|file|find|findstr|format-list|format-table|get-childitem|get-content|get-date|get-filehash|get-item|get-location|get-process|grep|head|hostname|jq|less|ls|md5sum|measure-object|more|out-string|printenv|pwd|readlink|realpath|resolve-path|rg|select-object|select-string|sha256sum|sleep|sort|sort-object|stat|tail|test|test-path|tree|true|type|uniq|wc|where|where-object|which|whoami|write-host|write-output|git\s+(?:blame|cat-file|check-attr|check-ignore|count-objects|describe|diff|for-each-ref|grep|help|log|ls-files|ls-tree|merge-base|name-rev|rev-list|rev-parse|shortlog|show|show-ref|status|var|version))(?:\s|$)'
    foreach ($x in (($e.tool_input.command -replace '"[^"]*"|''[^'']*''','Q') -split '[;&|\n]')) {
        if ($x.Trim() -and ($x.Trim() -notmatch $readOnly -or $x -match '>|^\s*find\s.*-(?:delete|exec|ok|fprint)')) { $s.dirty=$true; $s.edits=[int]$s.edits+1; break }
    }
}
