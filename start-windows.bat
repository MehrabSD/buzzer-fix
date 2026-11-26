@echo off
rem Quiz Buzzer: double-click to start. Phones on the same Wi-Fi join with the QR code.
title Quiz Buzzer
cd /d "%~dp0"

where node >nul 2>nul || goto nonode
if not exist "node_modules\ws\package.json" goto install

:run
node server.js --open %*
echo.
echo The buzzer has stopped. Close this window, or press a key to close it.
pause >nul
exit /b

:install
echo Installing the two small packages the buzzer needs. This happens only once...
call npm install --omit=dev --no-audit --no-fund || goto npmfail
goto run

:nonode
echo Node.js is not installed on this laptop. The buzzer needs it to run.
echo You can also get it from https://nodejs.org - choose the LTS version.
echo.
choice /c YN /m "Install Node.js now"
if errorlevel 2 goto end
winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
echo.
echo Node.js is installed. Close this window and double-click start-windows.bat again.
goto end

:npmfail
echo.
echo The packages could not be installed. Check the internet connection, then try again.

:end
pause
