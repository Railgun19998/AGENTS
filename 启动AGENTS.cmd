@echo off
setlocal
title AGENTS - 4178
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0superagent\scripts\start-local.ps1" %*
if errorlevel 1 (
  pause
  exit /b 1
)
exit /b 0
