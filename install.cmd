@echo off
where node.exe >nul 2>nul
if errorlevel 1 (
  echo Building Mica requires Node.js 26.12 or later.
  exit /b 1
)
node.exe "%~dp0scripts\install-windows.js" %*
exit /b %errorlevel%
