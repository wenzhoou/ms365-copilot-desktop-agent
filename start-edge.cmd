@echo off
rem ASCII only inside this file: cmd.exe parses .cmd with the OEM code page,
rem so any Chinese/Japanese text here breaks parsing on CP932/CP936 systems.
rem All localized messages live in start-edge.ps1 (UTF-8 with BOM).

setlocal
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS%" set "PS=powershell"

"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-edge.ps1"
echo.
pause
