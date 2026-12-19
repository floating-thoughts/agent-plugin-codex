# The hook shell is the host's child. In the policy fallback it passes its own PID.
param([int]$HookShellPid = $PID, [switch]$PowerShellOnly, [switch]$GoalPush)
$ErrorActionPreference = 'Stop'
try {
    # WMI can be unavailable to restricted accounts. Query just the hook shell's parent.
    try {
        $parentId = (Get-CimInstance Win32_Process -Filter "ProcessId=$HookShellPid" -Property ParentProcessId).ParentProcessId
    } catch {
        Add-Type -Name HookParent -Namespace AgentServices -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("ntdll.dll")]
private static extern int NtQueryInformationProcess(IntPtr process, int kind,
    [System.Runtime.InteropServices.Out] IntPtr[] info, int size, out int used);
public static int Parent(IntPtr process) {
    IntPtr[] info = new IntPtr[6];
    int used;
    return NtQueryInformationProcess(process, 0, info, info.Length * IntPtr.Size, out used) == 0
        ? info[5].ToInt32() : 0;
}
'@
        $parentId = [AgentServices.HookParent]::Parent([Diagnostics.Process]::GetProcessById($HookShellPid).Handle)
    }
    if ($parentId -le 1) { throw 'host' }
    $hostProcess = [Diagnostics.Process]::GetProcessById($parentId)
    if ($hostProcess.StartTime -gt [Diagnostics.Process]::GetProcessById($HookShellPid).StartTime) { throw 'host' }
    . "$PSScriptRoot\ps\wake.ps1"
    if (!$PowerShellOnly) {
        $node = Find-WakeExecutable 'node.exe'
        if ($node) {
            try {
                if ($GoalPush) { & $node "$PSScriptRoot\js\wake.js" $parentId goal-push 2>$null }
                else { & $node "$PSScriptRoot\js\wake.js" $parentId 2>$null }
                if (!$LASTEXITCODE) { exit 0 }
            } catch {}
        }
    }
    if ($GoalPush) { throw 'Node unavailable' }
    if ($PSVersionTable.PSEdition -ne 'Desktop') {
        & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PSCommandPath" $HookShellPid -PowerShellOnly
        exit 0
    }
    $utf8 = [Text.UTF8Encoding]::new($false, $true)
    [void][Reflection.Assembly]::Load('System.Web.Extensions, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31BF3856AD364E35')
    $json = [Web.Script.Serialization.JavaScriptSerializer]::new()
    $json.RecursionLimit = 32
    . "$PSScriptRoot\ps\core.ps1"
    $e = Read-Event
    if (Test-Event $e) { Invoke-Wake $e $hostProcess }
} catch {}
[Console]::WriteLine('{}')
exit 0
