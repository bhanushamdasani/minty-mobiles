@echo off
title Minty Mobiles - Setup on New Laptop
cd /d "%~dp0"
echo ======================================================
echo   MINTY MOBILES: NEW LAPTOP INITIALIZATION
echo ======================================================
echo.

:: 1. Verify Node.js is installed
where node >nul 2>nul
if %errorlevel% neq 0 (
    echo [X] Node.js is not found on this laptop.
    echo [*] Opening official Node.js download page...
    echo [*] Please install Node.js (LTS version) and then run this file again.
    start https://nodejs.org
    pause
    exit /b
)

echo [1/3] Node.js is installed.
echo.

:: 2. Ensure dependencies are installed
if not exist "node_modules" (
    echo [2/3] Installing application dependencies...
    call npm install
) else (
    echo [2/3] Dependencies already present.
)
echo.

:: 3. Create desktop shortcut with logo icon
echo [3/3] Creating desktop shortcut with Minty Mobiles logo...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ws = New-Object -ComObject WScript.Shell; $d = [System.Environment]::GetFolderPath('Desktop'); $s = $ws.CreateShortcut(\"$d\Minty Mobiles.lnk\"); $s.TargetPath = \"\Minty_Mobiles.vbs\"; $s.WorkingDirectory = \"\"; $s.IconLocation = \"\logo.ico,0\"; $s.Save()"

echo.
echo ======================================================
echo   [SUCCESS] Minty Mobiles is configured on this laptop!
echo   Double-click the 'Minty Mobiles' icon on your desktop anytime.
echo ======================================================
echo.
echo Launching Minty Mobiles now...
cscript //nologo "Minty_Mobiles.vbs"
