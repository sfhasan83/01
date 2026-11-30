@echo off
title MEXC Bot - Signals Report
cd /d "%~dp0.."
if not exist ".venv\Scripts\python.exe" (echo Please run windows\INSTALL.bat first. & pause & exit /b 1)
echo Testing the dashboard signals on recent 5m, 15m and 1h data (a few minutes)...
".venv\Scripts\python.exe" -m mexcbot signals-report >nul
start "" "reports\signals_report.md"
pause
