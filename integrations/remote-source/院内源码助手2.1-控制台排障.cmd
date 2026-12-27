@echo off
chcp 65001 >nul
python.exe -X utf8 "%~dp0hospital_v2.py" %*
