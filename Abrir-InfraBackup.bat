@echo off
title InfraBackup - Panel Local Seguro
cd /d "%~dp0"
start "" http://127.0.0.1:4321
node ui/server.mjs
pause
