@echo off
chcp 65001 >nul
title KataGo Web Board
cd /d "%~dp0web"
python server.py
if errorlevel 1 pause
