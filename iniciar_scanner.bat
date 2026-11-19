@echo off
rem Inicia o NDT Microwave Scanner e abre o navegador em http://localhost:8000
cd /d "%~dp0app"
python server.py
pause
