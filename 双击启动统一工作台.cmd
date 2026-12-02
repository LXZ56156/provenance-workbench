@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Provenance Studio 统一保活工作台 (8789)
node apps\studio-shell\server.mjs --open
if errorlevel 1 pause
