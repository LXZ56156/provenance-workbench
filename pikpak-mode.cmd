@echo off
setlocal
cd /d "%~dp0"

if defined CLAUDECODE (
    echo Run this launcher from a normal terminal, not inside Claude Code.
    exit /b 1
)

if /i "%~1"=="organize" goto organize
if /i "%~1"=="optimize" goto optimize
if "%~1"=="" goto organize

echo Usage: pikpak-mode [organize^|optimize]
echo   organize  low effort, 1M window (default)
echo   optimize  max effort, 512k window
exit /b 1

:organize
echo PikPak mode: organize (effort low, window 1M)
claude --settings "%~dp0.claude\modes\organize.settings.json"
exit /b %errorlevel%

:optimize
echo PikPak mode: optimize (effort max, window 512k)
claude --settings "%~dp0.claude\modes\optimize.settings.json"
exit /b %errorlevel%
