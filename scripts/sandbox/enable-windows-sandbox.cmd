@echo off
rem Turns on Windows Sandbox on this PC (Windows 11 Pro / Enterprise).
rem The administrator prompt appears once. Windows is NOT restarted by this file:
rem restart it yourself when no request is running on this PC.
rem Same as: Start > "Turn Windows features on or off" > check "Windows Sandbox" > OK.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$p = Start-Process -FilePath dism.exe -ArgumentList '/online','/enable-feature','/featurename:Containers-DisposableClientVM','/all','/norestart' -Verb RunAs -Wait -PassThru; Write-Output ('DISM exit code: ' + $p.ExitCode + '  (0 = done, 3010 = done, restart needed)')"
echo.
echo Restart Windows when no request is running. After that, Windows Sandbox can be used.
pause
