@echo off
set ELECTRON_RUN_AS_NODE=
cd /d "%~dp0"
if exist "%~dp0node_modules\electron\dist\electron.exe" (
  start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0."
) else (
  start "" /B cmd /c "npm start"
)
