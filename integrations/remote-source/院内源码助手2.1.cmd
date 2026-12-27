@echo off
chcp 65001 >nul
where pythonw.exe >nul 2>nul
if %errorlevel%==0 (
    start "" pythonw.exe "%~dp0hospital_v2.py" %*
) else (
    python.exe -X utf8 "%~dp0hospital_v2.py" %*
)
