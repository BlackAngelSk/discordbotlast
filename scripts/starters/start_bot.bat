@echo off
setlocal

REM Works both when this file sits in the repo root and when it is run from
REM scripts\starters\ (npm start needs package.json next to the cwd).
cd /d "%~dp0"
if not exist package.json if exist "%~dp0..\..\package.json" cd /d "%~dp0..\.."

if not exist package.json (
  echo [launcher] package.json not found in %cd%
  exit /b 1
)

echo [launcher] Starting bot...
call npm start

endlocal