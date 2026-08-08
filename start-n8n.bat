@echo off
REM Start n8n with STREAMCLIP_DIR/STREAMCLIP_PYTHON set automatically, so the
REM committed workflow JSON (which references {{$env.STREAMCLIP_DIR}} etc.)
REM works unchanged on any machine -- no path editing needed after `git pull`.

set "STREAMCLIP_DIR=%~dp0"
if "%STREAMCLIP_DIR:~-1%"=="\" set "STREAMCLIP_DIR=%STREAMCLIP_DIR:~0,-1%"
set "STREAMCLIP_PYTHON=%STREAMCLIP_DIR%\.venv\Scripts\python.exe"

if not exist "%STREAMCLIP_PYTHON%" (
  echo error: %STREAMCLIP_PYTHON% not found -- run: python -m venv .venv ^&^& .venv\Scripts\pip install -r requirements.txt
  exit /b 1
)

n8n start
