@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Provenance Workbench (8790)
node scripts\twitter-match-launch.mjs %*
if errorlevel 1 pause
