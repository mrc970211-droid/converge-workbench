@echo off
setlocal
cd /d "%~dp0" || exit /b 1
set "CONVERGE_NODE=node.exe"
if exist "%~dp0runtime\node.exe" set "CONVERGE_NODE=%~dp0runtime\node.exe"
"%CONVERGE_NODE%" "%~dp0launcher.mjs" %*
if not errorlevel 1 exit /b 0
echo Converge could not start. Ensure Node.js 24 is installed and available on PATH.
pause
exit /b 1
