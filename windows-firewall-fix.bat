@echo off
rem Run this only if phones on the same Wi-Fi cannot open the buzzer page.
rem It allows incoming connections to the buzzer (TCP ports 3000-3010) on every network type,
rem and removes any "block" rule Windows created for Node.js if someone clicked Cancel on the
rem firewall prompt. Windows will ask for administrator permission.

net session >nul 2>&1
if errorlevel 1 goto elevate

powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-NetFirewallRule -DisplayName 'Node.js*' -ErrorAction SilentlyContinue | Where-Object { $_.Action -eq 'Block' -and $_.Direction -eq 'Inbound' } | Remove-NetFirewallRule"
netsh advfirewall firewall delete rule name="Quiz Buzzer" >nul 2>&1
netsh advfirewall firewall add rule name="Quiz Buzzer" dir=in action=allow protocol=TCP localport=3000-3010 profile=any
echo.
echo Done. Phones on your network can now reach the buzzer. You can close this window.
pause
exit /b

:elevate
powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
