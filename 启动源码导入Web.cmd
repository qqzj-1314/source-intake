@echo off
setlocal
cd /d "%~dp0"
node ".\plugin\web-server.mjs" --open
if errorlevel 1 pause
endlocal
