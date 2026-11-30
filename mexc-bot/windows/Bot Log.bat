@echo off
cd /d "%~dp0.."
if exist "state\bot.log" (start "" notepad "state\bot.log") else (echo No log yet. Start paper trading first. & pause)
