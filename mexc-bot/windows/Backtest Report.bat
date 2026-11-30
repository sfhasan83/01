@echo off
title MEXC Bot - Backtest Report
cd /d "%~dp0.."
if not exist ".venv\Scripts\python.exe" (echo Please run windows\INSTALL.bat first. & pause & exit /b 1)
".venv\Scripts\python.exe" -m mexcbot download
echo Building the report (about 5 minutes)...
".venv\Scripts\python.exe" -m mexcbot report >nul
start "" "reports\backtest_report.md"
start "" "reports\equity_curve.png"
pause
