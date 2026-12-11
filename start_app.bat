@echo off
cd /d "%~dp0"
echo Starting QuakeGuard Pro Desktop App...
start "" python server.py
timeout /t 2 /nobreak >nul
where msedge >nul 2>&1
if %errorlevel%==0 (
  start "" msedge --app=http://localhost:5055
) else (
  start "" http://localhost:5055
)
