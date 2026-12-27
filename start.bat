@echo off
title Twiggy Genie - Rupali Singh
cd /d "%~dp0"
echo Starting Twiggy Genie on http://127.0.0.1:8000 ...
start "" http://127.0.0.1:8000
".venv\Scripts\python.exe" -m uvicorn app.main:app --host 127.0.0.1 --port 8000
pause
