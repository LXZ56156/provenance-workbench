@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Provenance Studio (8789 Unified Workbench)
node scripts\workspace-launch.mjs %*
if errorlevel 1 pause
