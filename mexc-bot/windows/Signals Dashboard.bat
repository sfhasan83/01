@echo off
title MEXC Bot - Signals Dashboard (signals only, no orders)
cd /d "%~dp0.."
if not exist ".venv\Scripts\python.exe" (echo Please run windows\INSTALL.bat first. & pause & exit /b 1)
echo Opening the dashboard in your browser at http://127.0.0.1:8765
echo It refreshes every minute. Keep this window open; close it to stop the dashboard.
".venv\Scripts\python.exe" -m mexcbot dashboard
pause
