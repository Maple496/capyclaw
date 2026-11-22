@echo off
rem Double-click this after DeepSeek Harness has been quit: patches app.asar
rem and starts the app again.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0apply-after-quit.ps1" -Restart
echo.
pause
