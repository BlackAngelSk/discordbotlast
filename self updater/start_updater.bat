@echo off
setlocal enabledelayedexpansion

REM ==============================
REM GitHub Updater launcher (Windows)
REM ==============================

REM This BAT lives in <bot>\self updater\; the bot root is its parent.
set "UPDATER_DIR=%~dp0"
for %%I in ("%UPDATER_DIR%..") do set "BOT_DIR=%%~fI"
cd /d "%BOT_DIR%"

REM Detect the bot launcher in the bot root (never inside self updater\).
set "START_CMD="
if exist "%BOT_DIR%\start_bot.bat" set "START_CMD=start_bot.bat --bg"
if not defined START_CMD if exist "%BOT_DIR%\start.bat" set "START_CMD=start.bat --bg"
if not defined START_CMD if exist "%BOT_DIR%\bot.bat" set "START_CMD=bot.bat --bg"

set "TARGET_DIR=%BOT_DIR%"
if "%TARGET_DIR:~-1%"=="\" set "TARGET_DIR=%TARGET_DIR:~0,-1%"

REM Branch/commit to install from
set "REF=main"

REM Check interval in seconds for nonstop update watch
set "INTERVAL=60"

REM Force one bot instance by restarting every cycle (1=yes, 0=no)
set "RESTART_EACH_CYCLE=0"

REM Stop the bot process: PID from the JSON lock file first, then discover the
REM node.exe running this checkout when the lock is stale or missing.
set "PID_FILE=%TARGET_DIR%\.discord-bot.lock"

echo [launcher] Starting updater...
echo [launcher] Bot folder: %TARGET_DIR%
if defined START_CMD echo [launcher] Restart command: %START_CMD%
if not defined START_CMD echo [launcher] Warning: no start.bat/start_bot.bat/bot.bat in %TARGET_DIR%; auto-start disabled.

REM Python executable (override with the PYTHON_EXE environment variable)
if not defined PYTHON_EXE set "PYTHON_EXE=python"
"%PYTHON_EXE%" --version >nul 2>nul
if errorlevel 1 (
  py --version >nul 2>nul
  if not errorlevel 1 set "PYTHON_EXE=py"
)
"%PYTHON_EXE%" --version >nul 2>nul
if errorlevel 1 (
  echo [launcher] Python 3 not found. Install Python 3 or set PYTHON_EXE.
  pause
  exit /b 1
)

REM TLS options (set one)
REM 1) Recommended: provide a CA bundle path
REM set "CACERT=--cacert C:\path\to\cacert.pem"

REM 2) Temporary fallback for certificate issues
set "TLS_FLAGS=--insecure"

REM Auto-compat: if updater.py does not support --insecure, remove TLS flag
"%PYTHON_EXE%" "%UPDATER_DIR%updater.py" --insecure --help >nul 2>nul
if errorlevel 1 (
  set "TLS_FLAGS="
  echo [launcher] Note: this updater.py does not support --insecure. Continuing without TLS_FLAGS.
)

if "%RESTART_EACH_CYCLE%"=="1" (
  "%PYTHON_EXE%" "%UPDATER_DIR%updater.py" %TLS_FLAGS% --lock-file "%TARGET_DIR%\data\updater.lock" redo-loop --target "%TARGET_DIR%" --ref "%REF%" --interval "%INTERVAL%" --backup --pid-file "%PID_FILE%" --start-cmd "%START_CMD%" --exclude "self updater/start_updater.bat" --start-on-launch --restart-each-cycle
) else (
  "%PYTHON_EXE%" "%UPDATER_DIR%updater.py" %TLS_FLAGS% --lock-file "%TARGET_DIR%\data\updater.lock" redo-loop --target "%TARGET_DIR%" --ref "%REF%" --interval "%INTERVAL%" --backup --pid-file "%PID_FILE%" --start-cmd "%START_CMD%" --exclude "self updater/start_updater.bat" --start-on-launch
)

if errorlevel 1 (
  echo [launcher] Updater failed with exit code !errorlevel!
) else (
  echo [launcher] Updater finished.
)

pause
endlocal
