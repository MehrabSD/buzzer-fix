@echo off
rem Quiz Buzzer with an internet link: phones can join over mobile data or any Wi-Fi.
rem Uses Cloudflare's free quick tunnel (no account needed). The laptop needs internet.
title Quiz Buzzer (internet link)
cd /d "%~dp0"

where node >nul 2>nul || goto nonode
if not exist "node_modules\ws\package.json" goto install

:tunnel
set "CF="
where cloudflared >nul 2>nul && set "CF=1"
if exist "cloudflared.exe" set "CF=1"
if exist "%ProgramFiles%\cloudflared\cloudflared.exe" set "CF=1"
if exist "%ProgramFiles(x86)%\cloudflared\cloudflared.exe" set "CF=1"
if exist "%LOCALAPPDATA%\Microsoft\WinGet\Links\cloudflared.exe" set "CF=1"
if not defined CF goto nocf

:run
node server.js --open --tunnel %*
echo.
echo The buzzer has stopped. Close this window, or press a key to close it.
pause >nul
exit /b

:nocf
echo The internet link needs Cloudflare's free "cloudflared" tool, which is not installed.
echo.
choice /c YN /m "Install cloudflared now"
if errorlevel 2 goto run
winget install -e --id Cloudflare.cloudflared --accept-source-agreements --accept-package-agreements
goto run

:install
echo Installing the two small packages the buzzer needs. This happens only once...
call npm install --omit=dev --no-audit --no-fund || goto npmfail
goto tunnel

:nonode
echo Node.js is not installed on this laptop. The buzzer needs it to run.
echo Run start-windows.bat first: it offers to install Node.js.
goto end

:npmfail
echo.
echo The packages could not be installed. Check the internet connection, then try again.

:end
pause
