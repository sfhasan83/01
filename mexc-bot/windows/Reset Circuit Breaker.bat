@echo off
cd /d "%~dp0.."
".venv\Scripts\python.exe" -m mexcbot reset-halt --strategy highwin
pause
