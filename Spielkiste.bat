@echo off
setlocal
cd /d "%~dp0"

echo Spielkiste - local video sound workbench
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 22+ is required.
  echo Please install Node.js LTS, then run Spielkiste.bat again.
  pause
  exit /b 1
)

where npm >nul 2>nul
if errorlevel 1 (
  echo npm was not found. Please reinstall Node.js LTS with npm enabled.
  pause
  exit /b 1
)

if not exist "node_modules\typescript\bin\tsc" (
  echo First run: installing dependencies...
  call npm install
  if errorlevel 1 (
    echo npm install failed.
    pause
    exit /b 1
  )
)

echo Building the local workspace...
node node_modules\typescript\bin\tsc -p tsconfig.json
if errorlevel 1 (
  echo Build failed. Please check the output above.
  pause
  exit /b 1
)

echo Starting or reusing the background service...
node scripts\launch-sfx.mjs
if errorlevel 1 pause

endlocal
