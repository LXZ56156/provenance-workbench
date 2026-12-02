@echo off
cd /d "%~dp0"
node scripts\task-monitor-server.mjs --port 8793
pause
