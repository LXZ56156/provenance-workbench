@echo off
chcp 65001 >nul
cd /d "%~dp0"
title My Twitter 视觉匹配工作台
node scripts\twitter-match-launch.mjs %*
if errorlevel 1 pause
