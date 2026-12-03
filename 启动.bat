@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
set PYTHONUTF8=1
set PYTHONIOENCODING=utf-8
set "URL=http://127.0.0.1:8777"
title Stock Radar

echo.
echo   ======================================================
echo     Stock Radar  -  main fund / institution / hot money
echo     Dashboard :  %URL%
echo   ------------------------------------------------------
echo     Browser should open automatically.
echo     If it does not, open the URL above manually.
echo     Close this window to stop the program.
echo   ======================================================
echo.

where python >nul 2>nul
if errorlevel 1 goto NOPY

python app.py
if errorlevel 1 goto DIED
goto END

:NOPY
echo   [ERROR] python not found.
echo   Install Python 3.9+ and tick "Add python.exe to PATH".
echo.
goto END

:DIED
echo.
echo   [ERROR] program exited. See the message above.
echo.

:END
echo Press any key to close this window . . .
pause >nul
