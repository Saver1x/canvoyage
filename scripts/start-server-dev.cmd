@echo off
rem Local TEST server for trying Canvoyage on this PC: dev sign-in (no GitHub) is enabled, listens on 127.0.0.1 only.
rem Never use this for friends: anyone who reaches the port could sign in under any name.
setlocal
set "ROOT=%~dp0.."
set "NODE="
rem Own settings (not in git): scripts\dev-settings.cmd may set NODE to the full path of node.exe (used when node is not on PATH).
if exist "%~dp0dev-settings.cmd" call "%~dp0dev-settings.cmd"
if not defined NODE if defined CANVOYAGE_NODE set "NODE=%CANVOYAGE_NODE%"
if not defined NODE set "NODE=node"
set "BUNDLE=%ROOT%\dist\server\canvoyage-server.mjs"
if not exist "%BUNDLE%" (
  echo The server bundle is missing: %BUNDLE%
  echo Build it first:  node scripts\build-server.mjs
  pause
  exit /b 1
)
set CT_DEV_LOGIN=1
set CT_HOST=127.0.0.1
set CT_PORT=8787
set "CT_PUBLIC_URL=http://127.0.0.1:8787"
set "CT_DATA_DIR=%ROOT%\data-dev"
rem Optional own settings (not in git): copy dev-settings.example.cmd to dev-settings.cmd and fill it in, e.g. the GitHub Client ID.
if exist "%~dp0dev-settings.cmd" call "%~dp0dev-settings.cmd"
echo Canvoyage test server: http://127.0.0.1:8787   (data: %CT_DATA_DIR%)
echo Close this window to stop the server.
"%NODE%" "%BUNDLE%"
echo.
echo The server stopped.
pause
