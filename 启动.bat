@echo off
rem Launcher for the portable GPU stem separator.
rem The exe prints its own banner and opens the browser automatically.
cd /d "%~dp0"
if not exist "stems-web.exe" (
  echo [ERROR] stems-web.exe not found. Keep the whole folder together.
  pause
  exit /b 1
)
stems-web.exe