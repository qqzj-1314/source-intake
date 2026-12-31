@echo off
setlocal
where node.exe >nul 2>&1
if errorlevel 1 (
  echo Please install Node.js 22.19 or later.
  pause
  exit /b 1
)
node.exe "%~dp0web.mjs"
if errorlevel 1 pause
