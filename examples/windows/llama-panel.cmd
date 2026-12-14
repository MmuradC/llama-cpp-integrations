@echo off
rem Run the integrations panel backend on Windows.
rem
rem   1. python install.py C:\src\llama.cpp --setup-backend
rem   2. edit TREE below if it is not C:\src\llama.cpp
rem   3. double-click this file, or run it from a terminal.
rem
rem To start it at login, point Task Scheduler at this file (At log on,
rem Run only when user is logged on) and enable "Restart on failure".

setlocal
set "TREE=C:\src\llama.cpp"

set "PANEL_PORT=9010"
set "LLAMA_SERVER_URL=http://127.0.0.1:8080"
set "PYTHON=%TREE%\panel\backend\.venv\Scripts\python.exe"

if not exist "%PYTHON%" (
  echo Python venv not found at "%PYTHON%".
  echo Run: python install.py "%TREE%" --setup-backend
  exit /b 1
)

cd /d "%TREE%\panel\backend"
"%PYTHON%" server.py
