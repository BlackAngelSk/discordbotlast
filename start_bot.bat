@echo off
REM start_bot.bat - kept as the conventional entry point some tools look for
REM (self updater\start_updater.bat probes start_bot.bat before start.bat).
REM All real logic lives in start.bat.
call "%~dp0start.bat" %*
exit /b %errorlevel%
