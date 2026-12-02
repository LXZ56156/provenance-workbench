@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Mike Catalog Explorer (8791)
node scripts\catalog-explorer-launch.mjs %*
if errorlevel 1 pause
