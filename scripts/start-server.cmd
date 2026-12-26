@echo off
rem Starts the Canvoyage server in this window (Windows). Ctrl+C or closing the window stops it cleanly.
rem
rem The bundle canvoyage-server.mjs is looked up next to this file, then in ..\dist\server\ (a source checkout).
rem The data (database, attachments, secrets, backups) lives in the "data" folder next to the bundle unless CT_DATA_DIR is set.
rem The server listens on 127.0.0.1:8787 only; put a tunnel or reverse proxy in front of it to let other people in (docs\SERVER.md).
rem
rem Settings: an optional settings.cmd next to the bundle is run first. Put lines like these into it:
rem     set CT_PUBLIC_URL=https://canvas.example.org
rem     set CT_GITHUB_CLIENT_ID=your-github-oauth-app-client-id
rem     set CT_TRUST_PROXY=1
rem Arguments are passed to the server, e.g.  start-server.cmd restore data\backups\canvoyage-2026-12-22.sqlite
setlocal EnableExtensions
title Canvoyage server

rem Node.js 24 or newer from PATH, otherwise the portable copy on this PC.
set "NODE="
where node >nul 2>nul
if not errorlevel 1 node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)" 2>nul
if not errorlevel 1 set "NODE=node"
if not defined NODE if defined CANVOYAGE_NODE if exist "%CANVOYAGE_NODE%" set "NODE=%CANVOYAGE_NODE%"
if not defined NODE echo Node.js 24 or newer was not found. Install it from https://nodejs.org or put node.exe on PATH. & pause & exit /b 1

set "BUNDLE=%~dp0canvoyage-server.mjs"
if not exist "%BUNDLE%" set "BUNDLE=%~dp0..\dist\server\canvoyage-server.mjs"
if not exist "%BUNDLE%" echo The server bundle was not found next to this file or in ..\dist\server. Build it first with: node scripts\build-server.mjs & pause & exit /b 1
for %%I in ("%BUNDLE%") do set "BUNDLE=%%~fI" & set "BUNDLE_DIR=%%~dpI"

if exist "%BUNDLE_DIR%settings.cmd" call "%BUNDLE_DIR%settings.cmd"
if not defined CT_DATA_DIR set "CT_DATA_DIR=%BUNDLE_DIR%data"
if "%CT_DEV_LOGIN%"=="1" echo WARNING: CT_DEV_LOGIN=1 lets anyone who can reach this server sign in under any name. Use it for local tests only.

echo Canvoyage server
echo   bundle: %BUNDLE%
echo   data:   %CT_DATA_DIR%
echo   Ctrl+C or closing this window stops the server.
echo.
"%NODE%" --disable-warning=ExperimentalWarning "%BUNDLE%" %*
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" echo. & echo The server stopped with an error (exit code %EXIT_CODE%). Read the message above. & pause
exit /b %EXIT_CODE%
