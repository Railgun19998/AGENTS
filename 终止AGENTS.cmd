@echo off
setlocal
set "PATH=%~dp0runtime;%PATH%"
title AGENTS - Stop 4178
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0superagent\scripts\stop-local.ps1" %*
if errorlevel 1 (
  pause
  exit /b 1
)
exit /b 0
