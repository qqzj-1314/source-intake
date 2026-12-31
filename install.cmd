@echo off
setlocal
chcp 65001 >nul
where node.exe >nul 2>&1
if errorlevel 1 (
  echo Please install Node.js 22.19 or later and Python 3.10 or later with Tk.
  pause
  exit /b 1
)
echo 1. WorkBuddy
echo 2. Qoder
echo 3. WorkBuddy + Qoder
echo 4. Export MCP JSON only
choice /c 1234 /n /m "Select [1-4]: "
set "pick=%errorlevel%"
if "%pick%"=="1" node.exe "%~dp0install.mjs" --client workbuddy
if "%pick%"=="2" node.exe "%~dp0install.mjs" --client qoder
if "%pick%"=="3" node.exe "%~dp0install.mjs" --client all
if "%pick%"=="4" node.exe "%~dp0install.mjs" --export-only
pause
