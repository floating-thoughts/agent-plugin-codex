# Keep scripts ASCII for Windows PowerShell 5.1.
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false, $true)
[Console]::OutputEncoding = $utf8
$opMode = $args[0] -ceq 'op'
try {
    [void][Reflection.Assembly]::Load('System.Web.Extensions, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31BF3856AD364E35')
    $json = [Web.Script.Serialization.JavaScriptSerializer]::new()
    $json.RecursionLimit = 32
    $answer = & "$PSScriptRoot\ps\core.ps1" $args
    if ($opMode -and !$answer.Count) { throw 'operation' }
    # The secret screen (core.ps1) refused this Bash call: the refusal stands whatever the modules answered.
    if ($global:AsSecretDeny -and $answer.hookSpecificOutput.permissionDecision -ne 'deny') {
        $answer = @{hookSpecificOutput=@{hookEventName='PreToolUse'; permissionDecision='deny'; permissionDecisionReason=$global:AsSecretDeny}}
    }
    if ($answer.Count) { [Console]::WriteLine($json.Serialize($answer)) }
    else { [Console]::WriteLine('{}') }
    if ($opMode -and $answer.ok -eq $false) { exit 1 }
} catch {
    if ($opMode) {
        [Console]::WriteLine('{"ok":false,"error":"Cannot read or update the project or session. Check JSON, file permissions and format."}')
        exit 1
    }
    if ($global:AsSecretDeny -is [string] -and $global:AsSecretDeny) {
        $t = $global:AsSecretDeny.Replace('\', '\\').Replace('"', '\"').Replace("`r", '\r').Replace("`n", '\n').Replace("`t", '\t')
        [Console]::WriteLine('{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"' + $t + '"}}')
    } else { [Console]::WriteLine('{}') }
}
exit 0
