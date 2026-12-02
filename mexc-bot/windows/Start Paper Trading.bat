@echo off
title MEXC Bot - Paper Trading (no real orders)
cd /d "%~dp0.."
if not exist ".venv\Scripts\python.exe" (echo Please run windows\INSTALL.bat first. & pause & exit /b 1)
echo Paper trading the 4h high-win-rate strategy. No real orders are sent.
echo The bot checks the market a minute after every hour. Keep this window open; close it to stop.
echo Trades are saved in state\paper_highwin_trades.csv
echo.
".venv\Scripts\python.exe" -m mexcbot paper --strategy highwin
pause
