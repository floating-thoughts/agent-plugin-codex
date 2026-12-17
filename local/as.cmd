@echo off
setlocal DisableDelayedExpansion
rem Search PATH only, without launching a probe or reading the hook's stdin.
for %%N in (node.exe) do set "nodeExe=%%~$PATH:N"
if not defined nodeExe goto fallback
"%nodeExe%" "%~dp0js\node.js" %* 2>nul
if /i "%~1"=="op" exit /b %errorlevel%
if "%errorlevel%"=="0" exit /b 0

:fallback
if not exist "%~dp0as.ps1" goto neutral
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0as.ps1" %* 2>nul
if /i "%~1"=="op" exit /b %errorlevel%
if "%errorlevel%"=="0" exit /b 0

:neutral
if /i "%~1"=="op" (
  echo {"ok":false,"error":"Missing local runtime."}
  exit /b 1
)
echo {}
exit /b 0
