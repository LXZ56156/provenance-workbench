@echo off
chcp 65001 >nul
cd /d "%~dp0"
title PikPak 网盘管家
node scripts\drive-manager-launch.mjs
if errorlevel 1 pause
