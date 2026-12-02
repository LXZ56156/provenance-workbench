@echo off
chcp 65001 >nul
cd /d "%~dp0"
title PikPak Drive Manager (8792)
node scripts\drive-manager-launch.mjs %*
if errorlevel 1 pause
