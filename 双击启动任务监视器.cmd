@echo off
chcp 65001 >nul
cd /d "%~dp0"
title PikPak Task Monitor (8793)
node scripts\task-monitor-server.mjs --port 8793 %*
if errorlevel 1 pause
