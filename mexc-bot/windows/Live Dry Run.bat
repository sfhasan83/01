@echo off
title MEXC Bot - Live DRY RUN (orders are only logged)
cd /d "%~dp0.."
if not exist ".venv\Scripts\python.exe" (echo Please run windows\INSTALL.bat first. & pause & exit /b 1)
echo DRY RUN: the bot connects with your API keys from .env and logs the orders it WOULD send.
echo Nothing is sent to MEXC. Real trading needs MEXC_LIVE_TRADING=true in .env AND the
echo --i-understand-the-risks flag on the command line, see README.md.
echo.
".venv\Scripts\python.exe" -m mexcbot live --strategy highwin
pause
