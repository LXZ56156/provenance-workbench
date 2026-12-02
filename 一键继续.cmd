@echo off
chcp 65001 >nul
cd /d "%~dp0"
title My Twitter Pipeline Runner
node scripts\twitter-workbench-run.mjs --stages frames,match,image_search,leads,segments --concurrency 2 %*
if errorlevel 1 pause
