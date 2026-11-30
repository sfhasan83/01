@echo off
setlocal EnableDelayedExpansion
title MEXC Bot - Installer
cd /d "%~dp0.."
echo ============================================================
echo   MEXC Futures Bot - Windows installer
echo   Installs into: %CD%
echo ============================================================
echo.

rem ---- 1. Find Python 3.10+ (or install it with winget) ----
set "PY="
where py >nul 2>nul && (py -3 -c "import sys; sys.exit(0 if sys.version_info>=(3,10) else 1)" >nul 2>nul && set "PY=py -3")
if not defined PY (
  where python >nul 2>nul && (python -c "import sys; sys.exit(0 if sys.version_info>=(3,10) else 1)" >nul 2>nul && set "PY=python")
)
if not defined PY (
  echo Python 3.10 or newer was not found. Installing Python 3.12 with winget...
  winget install -e --id Python.Python.3.12 --scope user --accept-package-agreements --accept-source-agreements
  if errorlevel 1 (
    echo.
    echo Could not install Python automatically.
    echo Please install it from https://www.python.org/downloads/ ^(tick "Add python.exe to PATH"^),
    echo then run INSTALL.bat again.
    pause
    exit /b 1
  )
  set PY="%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
  if not exist !PY! set "PY=py -3"
)
echo Using Python: %PY%
%PY% --version

rem ---- 2. Virtual environment + packages ----
if not exist ".venv\Scripts\python.exe" (
  echo Creating virtual environment...
  %PY% -m venv .venv || (echo Failed to create virtual environment & pause & exit /b 1)
)
echo Installing packages (this can take a few minutes)...
".venv\Scripts\python.exe" -m pip install --upgrade pip >nul
".venv\Scripts\python.exe" -m pip install -r requirements.txt || (echo Package install failed & pause & exit /b 1)

rem ---- 3. Settings file (API keys stay empty; live trading stays OFF) ----
if not exist ".env" (
  copy /y ".env.example" ".env" >nul
  echo Created .env ^(live trading OFF, no API keys needed for paper trading^).
) else (
  echo Keeping your existing .env
)

rem ---- 4. Self-test and market data ----
echo Running self-tests...
".venv\Scripts\python.exe" -m pytest -q tests || echo WARNING: some tests failed, please report this.
echo Downloading MEXC price history (a few minutes the first time)...
".venv\Scripts\python.exe" -m mexcbot download

rem ---- 5. Desktop shortcuts ----
echo Creating desktop shortcuts...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0make_shortcuts.ps1"

echo.
echo ============================================================
echo   Done. On your desktop you now have:
echo     MEXC Bot - Signals Dashboard     (live signals in your browser)
echo     MEXC Bot - Start Paper Trading   (simulated trades, no money)
echo     MEXC Bot - Backtest Report       (rebuild the results report)
echo     MEXC Bot - Bot Log               (see what the bot is doing)
echo   Live trading is OFF. See README.md before ever enabling it.
echo ============================================================
pause
