@echo off
chcp 65001 >nul
cd /d "%~dp0"
title My Twitter 视觉匹配与合集全流程自动化
echo ========================================================
echo  启动 My Twitter 全流程流水线：
echo  抽帧 -^> 视觉比对 -^> 搜图 -^> 外部线索 -^> 合集切分
echo ========================================================
node scripts\twitter-workbench-run.mjs --stages frames,match,image_search,leads,segments --concurrency 2 %*
if errorlevel 1 pause
