@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul 2>nul

REM ============================================================
REM  start.bat - start / stop the Discord bot (Windows)
REM
REM    start.bat            foreground - Ctrl-C stops the bot
REM    start.bat --bg       background - bot.log, bot.err.log, bot.pid
REM    start.bat --stop     stop the bot started with --bg (or any)
REM    start.bat --restart  stop, then start in the background
REM    start.bat --logs     follow the background log
REM    start.bat --status   is the background bot running?
REM    start.bat --pm2      start under pm2 (app name: discord-bot)
REM    start.bat --help     show this help
REM
REM  Linux/macOS equivalent: ./start.sh
REM ============================================================

set "BOT_DIR=%~dp0"
if "%BOT_DIR:~-1%"=="\" set "BOT_DIR=%BOT_DIR:~0,-1%"
cd /d "%BOT_DIR%"
REM Window title: bot name plus a build stamp. The GitHub Actions artifact
REM ships build-info.txt; a source ZIP or git checkout gets a fallback here.
set "BUILD_ID="
if exist "build-info.txt" set /p BUILD_ID=<build-info.txt
if not defined BUILD_ID if exist ".git" (
  for /f "delims=" %%H in ('git rev-parse --short HEAD 2^>nul') do set "BUILD_ID=%%H"
)
if not defined BUILD_ID if exist "package.json" (
  for /f "tokens=2 delims=:" %%V in ('findstr /R /C:"\"version\"" "package.json" 2^>nul') do set "BUILD_ID=%%V"
  if defined BUILD_ID (
    set "BUILD_ID=!BUILD_ID: =!"
    set "BUILD_ID=!BUILD_ID:"=!"
    set "BUILD_ID=!BUILD_ID:,=!"
    set "BUILD_ID=v!BUILD_ID!"
  )
)
if not defined BUILD_ID set "BUILD_ID=dev"
set "BOT_TITLE=discordbotforlat !BUILD_ID!"
title !BOT_TITLE!

set "ACTION="
if "%~1"=="" set "ACTION=foreground"
if /i "%~1"=="--fg" set "ACTION=foreground"
if /i "%~1"=="--bg" set "ACTION=bg"
if /i "%~1"=="--stop" set "ACTION=stop"
if /i "%~1"=="--restart" set "ACTION=restart"
if /i "%~1"=="--logs" set "ACTION=logs"
if /i "%~1"=="--status" set "ACTION=status"
if /i "%~1"=="--version" set "ACTION=version"
if /i "%~1"=="--pm2" set "ACTION=pm2"
if /i "%~1"=="--help" goto :usage
if /i "%~1"=="-h" goto :usage
if /i "%~1"=="/?" goto :usage
if not defined ACTION (
  echo [start] Unknown option: %~1
  goto :usage_error
)

if "%ACTION%"=="version" goto :do_version
if "%ACTION%"=="logs" goto :do_logs
if "%ACTION%"=="status" goto :do_status
if "%ACTION%"=="stop" goto :do_stop
if "%ACTION%"=="restart" goto :do_restart

call :resolve_node
if errorlevel 1 goto :no_node

if not exist "index.js" (
  echo [start] index.js is missing - this folder is not a complete bot checkout.
  echo [start] Re-download the latest ZIP from GitHub or run "self updater\start_updater.bat".
  goto :fail
)

REM .env: created from .env.example when missing, and DISCORD_TOKEN is validated
REM (a copied example passes a plain existence check but fails at login).
if not exist ".env" (
  if exist ".env.example" (
    copy /y ".env.example" ".env" >nul 2>nul
    echo [start] Created .env from .env.example - add DISCORD_TOKEN before starting.
  )
)
if not exist "scripts\check-env.js" (
  echo [start] scripts\check-env.js is missing - restoring it from GitHub...
  if not exist "scripts\" mkdir "scripts" >nul 2>nul
  powershell -NoProfile -ExecutionPolicy Bypass -Command "try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 15 -Uri 'https://raw.githubusercontent.com/BlackAngelSk/discordbotlast/main/scripts/check-env.js' -OutFile 'scripts\check-env.js' } catch { exit 1 }" >nul 2>nul
)
if not exist "scripts\check-env.js" (
  echo [start] Warning: scripts\check-env.js is missing; skipping environment validation.
) else (
  "%NODE_BIN%" "scripts\check-env.js" --env-only
  if errorlevel 1 goto :fail
)

if not exist "node_modules\" (
  echo [start] Installing npm dependencies...
  call npm install
  if errorlevel 1 (
    echo [start] npm install failed - fix the errors above and run start.bat again.
    goto :fail
  )
)

REM Native/binary dependencies: warns when npm skipped their install scripts.
if exist "scripts\check-env.js" "%NODE_BIN%" "scripts\check-env.js"

if "%ACTION%"=="pm2" goto :do_pm2
if "%ACTION%"=="bg" goto :do_bg

:do_foreground
echo [start] Starting bot in the foreground ^(Ctrl-C to stop^)...
"%NODE_BIN%" --no-deprecation index.js
set "EXIT_CODE=!errorlevel!"
if exist ".self-restart" (
  del /q ".self-restart" >nul 2>nul
  echo [start] Update installed - waiting for the bot to restart...
  set "RESTARTED="
  set "NEW_PID="
  for /l %%I in (1,1,30) do (
    if not defined RESTARTED (
      if exist "bot.pid" (
        set /p NEW_PID=<bot.pid
        if defined NEW_PID (
          tasklist /FI "PID eq !NEW_PID!" /NH 2>nul | find "!NEW_PID!" >nul
          if not errorlevel 1 (
            timeout /t 4 /nobreak >nul 2>nul
            tasklist /FI "PID eq !NEW_PID!" /NH 2>nul | find "!NEW_PID!" >nul
            if not errorlevel 1 (
              echo [start] Bot restarted ^(PID !NEW_PID!^).
              set "RESTARTED=1"
            )
          )
        )
      )
      if not defined RESTARTED timeout /t 1 /nobreak >nul 2>nul
    )
  )
  if defined RESTARTED (
    echo [start] Bot is running in the background - this window can be closed.
    echo [start] Logs: start.bat --logs   Status: start.bat --status   Stop: start.bat --stop
    timeout /t 10 /nobreak >nul 2>nul
    exit /b 0
  )
  echo [start] The bot did not come back after the update. Last lines of bot.err.log:
  powershell -NoProfile -Command "Get-Content -Path 'bot.err.log' -Tail 15" 2>nul
  echo [start] Trying a background start...
  set "BOT_FORCE_RESTART=1"
  set "BOT_NO_PAUSE=1"
  call :do_bg
  if errorlevel 1 goto :fail
  echo [start] Bot started in the background after the update.
  timeout /t 10 /nobreak >nul 2>nul
  exit /b 0
)
if not "!EXIT_CODE!"=="0" echo [start] Bot exited with code !EXIT_CODE!.
call :maybe_pause
exit /b !EXIT_CODE!

REM ------------------------------------------------------------
REM  --bg: detached start, pid -> bot.pid
REM ------------------------------------------------------------
:do_bg
if not defined BG_RETRY set "BG_RETRY=0"
set "BOT_PID="
if exist "bot.pid" set /p BOT_PID=<bot.pid
if defined BOT_PID (
  tasklist /FI "PID eq !BOT_PID!" /NH 2>nul | find "!BOT_PID!" >nul
  if not errorlevel 1 (
    if defined BOT_FORCE_RESTART (
      echo [start] Stopping running bot ^(PID !BOT_PID!^) for an unattended restart...
      taskkill /PID !BOT_PID! /T /F >nul 2>nul
      timeout /t 1 /nobreak >nul 2>nul
    ) else (
      echo [start] Bot already running ^(PID !BOT_PID!^).
      exit /b 0
    )
  )
  del /q "bot.pid" >nul 2>nul
)
if defined BOT_FORCE_RESTART (
  call :discover_stop
  if defined STOPPED_PIDS echo [start] Stopped discovered bot PID!STOPPED_PIDS! for an unattended restart.
  if defined DISCOVERED_PIDS if not "!STOPPED_PIDS!"=="!DISCOVERED_PIDS!" (
    echo [start] Could not stop the running bot - try running this file as administrator.
    goto :fail
  )
) else (
  call :discover_pids
  if defined DISCOVERED_PIDS (
    echo [start] Found a running bot without a valid bot.pid - stopping it and starting a fresh instance...
    call :discover_stop
    if not "!STOPPED_PIDS!"=="!DISCOVERED_PIDS!" (
      echo [start] Could not stop the running bot - try running this file as administrator.
      goto :fail
    )
  )
)

echo [start] Starting bot in the background...
set "BOT_PID="
for /f "usebackq delims=" %%P in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "$p = Start-Process -FilePath '%NODE_BIN%' -ArgumentList '--no-deprecation','index.js' -WorkingDirectory '%BOT_DIR%' -RedirectStandardOutput '%BOT_DIR%\bot.log' -RedirectStandardError '%BOT_DIR%\bot.err.log' -WindowStyle Hidden -PassThru; $p.Id" 2^>nul`) do set "BOT_PID=%%P"
if not defined BOT_PID (
  echo [start] Could not start the bot in the background.
  echo [start] Run "start.bat" in a window instead, or check that PowerShell works here.
  goto :fail
)
>bot.pid echo !BOT_PID!
timeout /t 2 /nobreak >nul 2>nul
tasklist /FI "PID eq !BOT_PID!" /NH 2>nul | find "!BOT_PID!" >nul
if errorlevel 1 (
  echo [start] The bot exited right after starting. Last lines of bot.err.log:
  powershell -NoProfile -Command "Get-Content -Path 'bot.err.log' -Tail 15" 2>nul
  del /q "bot.pid" >nul 2>nul
  findstr /i /c:"Another bot instance is already running" "bot.err.log" >nul 2>nul
  if not errorlevel 1 (
    if "!BG_RETRY!"=="0" (
      echo [start] Another instance is still running - stopping it and retrying once...
      set "BG_RETRY=1"
      call :discover_stop
      del /q "bot.pid" >nul 2>nul
      del /q ".discord-bot.lock" >nul 2>nul
      goto :do_bg
    )
  )
  goto :fail
)
echo [start] Bot started in the background - PID !BOT_PID!
echo [start] Logs: bot.log / bot.err.log   Follow: start.bat --logs   Stop: start.bat --stop
exit /b 0

REM ------------------------------------------------------------
REM  --stop
REM ------------------------------------------------------------
:do_stop
set "BOT_PID="
if exist "bot.pid" set /p BOT_PID=<bot.pid
if not defined BOT_PID if exist ".discord-bot.lock" (
  for /f "delims=" %%P in ('powershell -NoProfile -Command "(Get-Content -Raw '.discord-bot.lock' ^| ConvertFrom-Json).pid" 2^>nul') do set "BOT_PID=%%P"
)
if defined BOT_PID (
  tasklist /FI "PID eq !BOT_PID!" /NH 2>nul | find "!BOT_PID!" >nul
  if not errorlevel 1 (
    taskkill /PID !BOT_PID! /T /F >nul 2>nul
    if errorlevel 1 (
      echo [start] Could not stop PID !BOT_PID! - try running this file as administrator.
      goto :fail
    )
    del /q "bot.pid" >nul 2>nul
    echo [start] Bot stopped ^(PID !BOT_PID!^).
    exit /b 0
  )
  del /q "bot.pid" >nul 2>nul
)
call :discover_stop
if defined STOPPED_PIDS (
  echo [start] Bot stopped ^(discovered PID!STOPPED_PIDS!^).
  exit /b 0
)
if defined DISCOVERED_PIDS (
  echo [start] Found bot PID!DISCOVERED_PIDS! but could not stop it - try running this file as administrator.
  goto :fail
)
goto :stop_none

:discover_stop
call :discover_pids
set "STOPPED_PIDS="
if not defined DISCOVERED_PIDS exit /b 0
for %%P in (!DISCOVERED_PIDS!) do (
  taskkill /PID %%P /T /F >nul 2>nul
  if not errorlevel 1 set "STOPPED_PIDS=!STOPPED_PIDS! %%P"
)
if "!STOPPED_PIDS!"=="!DISCOVERED_PIDS!" (
  del /q "bot.pid" >nul 2>nul
  del /q ".discord-bot.lock" >nul 2>nul
)
exit /b 0

:discover_pids
set "DISCOVERED_PIDS="
if exist "scripts\find-bot-pids.ps1" (
  for /f "usebackq delims=" %%P in (`powershell -NoProfile -ExecutionPolicy Bypass -File "scripts\find-bot-pids.ps1" -BotDir "%BOT_DIR%" 2^>nul`) do set "DISCOVERED_PIDS=!DISCOVERED_PIDS! %%P"
)
exit /b 0

:stop_none
del /q "bot.pid" >nul 2>nul
echo [start] No running bot found ^(bot.pid missing or process already gone^).
exit /b 0

REM ------------------------------------------------------------
REM  --restart
REM ------------------------------------------------------------
:do_restart
call :do_stop
if errorlevel 1 exit /b 1
call :resolve_node
if errorlevel 1 goto :no_node
goto :do_bg

REM ------------------------------------------------------------
REM  --version
REM ------------------------------------------------------------
:do_version
echo !BOT_TITLE!
exit /b 0

REM ------------------------------------------------------------
REM  --logs
REM ------------------------------------------------------------
:do_logs
if not exist "bot.log" if not exist "bot.err.log" (
  echo [start] No log files yet - start the bot with: start.bat --bg
  goto :fail
)
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-Content -Path 'bot*.log' -Tail 40 -Wait"
exit /b 0

REM ------------------------------------------------------------
REM  --status
REM ------------------------------------------------------------
:do_status
set "BOT_PID="
if exist "bot.pid" set /p BOT_PID=<bot.pid
if not defined BOT_PID if exist ".discord-bot.lock" (
  for /f "delims=" %%P in ('powershell -NoProfile -Command "(Get-Content -Raw '.discord-bot.lock' ^| ConvertFrom-Json).pid" 2^>nul') do set "BOT_PID=%%P"
)
if not defined BOT_PID (
  call :discover_pids
  if defined DISCOVERED_PIDS (
    echo [start] Bot is running ^(discovered PID!DISCOVERED_PIDS!^).
    echo [start] Logs: start.bat --logs   Stop: start.bat --stop
    exit /b 0
  )
  echo [start] No bot.pid, .discord-bot.lock or node process found - the bot is not running.
  goto :status_logs
)
tasklist /FI "PID eq !BOT_PID!" /NH 2>nul | find "!BOT_PID!" >nul
if errorlevel 1 (
  call :discover_pids
  if defined DISCOVERED_PIDS (
    echo [start] Bot is running ^(discovered PID!DISCOVERED_PIDS!^).
    echo [start] Logs: start.bat --logs   Stop: start.bat --stop
    exit /b 0
  )
  echo [start] Bot is NOT running ^(PID !BOT_PID! is gone^).
  goto :status_logs
)
echo [start] Bot is running ^(PID !BOT_PID!^).
echo [start] Logs: start.bat --logs   Stop: start.bat --stop
exit /b 0

:status_logs
if exist "bot.err.log" (
  echo [start] Last lines of bot.err.log:
  powershell -NoProfile -Command "Get-Content -Path 'bot.err.log' -Tail 15" 2>nul
)
exit /b 1

REM ------------------------------------------------------------
REM  --pm2
REM ------------------------------------------------------------
:do_pm2
where pm2 >nul 2>nul
if errorlevel 1 (
  echo [start] pm2 not found. Install it and reopen this window:
  echo         npm install -g pm2
  goto :fail
)
call pm2 start ecosystem.config.js
if errorlevel 1 goto :fail
echo [start] Bot started via pm2 - "pm2 logs discord-bot" to follow, "pm2 stop discord-bot" to stop.
exit /b 0

REM ------------------------------------------------------------
REM  helpers
REM ------------------------------------------------------------
:resolve_node
set "NODE_BIN="
for /f "delims=" %%N in ('where node 2^>nul') do if not defined NODE_BIN set "NODE_BIN=%%N"
if not defined NODE_BIN if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_BIN=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_BIN if exist "%LocalAppData%\Programs\nodejs\node.exe" set "NODE_BIN=%LocalAppData%\Programs\nodejs\node.exe"
if not defined NODE_BIN exit /b 1
"%NODE_BIN%" -v >nul 2>nul
if errorlevel 1 exit /b 1
exit /b 0

:no_node
echo [start] node not found. Install the Node.js LTS from https://nodejs.org and reopen this window.
goto :fail

:maybe_pause
if defined BOT_NO_PAUSE exit /b 0
set "CMDLINE=%cmdcmdline%"
if not defined CMDLINE exit /b 0
echo !CMDLINE! | find /i "%~nx0" >nul
if errorlevel 1 exit /b 0
pause
exit /b 0

:fail
call :maybe_pause
exit /b 1

:usage_error
call :usage
exit /b 1

:usage
echo.
echo  start.bat - Discord bot launcher ^(Windows^)
echo.
echo    start.bat            Start in the foreground ^(Ctrl-C to stop^)
echo    start.bat --bg       Start in the background ^(bot.log, bot.pid^)
echo    start.bat --stop     Stop the bot
echo    start.bat --restart  Restart in the background
echo    start.bat --logs     Follow the background log
echo    start.bat --status   Check whether the background bot is running
echo    start.bat --version  Show the build stamp used in the window title
echo    start.bat --pm2      Start under pm2 ^(name: discord-bot^)
echo    start.bat --help     Show this help
echo.
echo  Linux/macOS: ./start.sh
echo.
exit /b 0
