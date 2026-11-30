@echo off
chcp 65001 >nul
cd /d "%~dp0"
title PikPak 全套工作区 (8790 工作台 + 8791 片库检索 + 8792 网盘管家)
echo ====================================================================
echo  一键启动 PikPak 全套三端服务：
echo    - 127.0.0.1:8790  My Twitter 视觉匹配工作台
echo    - 127.0.0.1:8791  Mike 片库检索
echo    - 127.0.0.1:8792  PikPak 网盘管家
echo ====================================================================
node scripts\workspace-launch.mjs %*
if errorlevel 1 pause
