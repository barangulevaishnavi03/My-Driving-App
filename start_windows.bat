@echo off
cd /d "%~dp0"
where py >nul 2>nul
if %errorlevel%==0 (
  start "My Driving App server" cmd /k py -3 server.py
) else (
  where python >nul 2>nul
  if errorlevel 1 (
    echo Python 3 is required. Install Python and try again.
    pause
    exit /b 1
  )
  start "My Driving App server" cmd /k python server.py
)
timeout /t 2 /nobreak >nul
start "" http://127.0.0.1:8000
