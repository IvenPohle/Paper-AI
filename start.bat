@echo off
chcp 65001 >nul
title PaperAI

echo Starting PaperAI...
echo.

:: Check Node.js
where node >nul 2>&1
if %errorlevel% neq 0 (
    echo ERROR: Node.js not found.
    echo Please install Node.js from https://nodejs.org
    pause
    exit /b 1
)

:: Check the local model (llama.cpp, located in the project)
if not exist "%~dp0llm\bin\llama-server.exe" (
    echo WARNING: llm\bin\llama-server.exe is missing - AI features are disabled. See README, "Set up the AI".
)
dir /b "%~dp0llm\models\*.gguf" >nul 2>&1
if %errorlevel% neq 0 (
    echo WARNING: No model in llm\models - AI features are disabled. See README, "Set up the AI".
)

:: Tailscale (optional, for access from the phone while away): start it if installed and not running
if exist "%ProgramFiles%\Tailscale\tailscale-ipn.exe" (
    tasklist /FI "IMAGENAME eq tailscale-ipn.exe" 2>nul | find /I "tailscale-ipn.exe" >nul
    if errorlevel 1 start "" "%ProgramFiles%\Tailscale\tailscale-ipn.exe"
)

:: Change to the app directory
cd /d "%~dp0"

:: Check node_modules and install if needed
if not exist "node_modules" (
    echo Installing dependencies, please wait...
    call npm install
    if %errorlevel% neq 0 (
        echo ERROR: npm install failed.
        pause
        exit /b 1
    )
    if exist ".rebuild_done" del ".rebuild_done"
    echo.
)

:: Check for new packages since the last build (pdfjs-dist, @napi-rs/canvas)
if not exist "node_modules\pdfjs-dist" (
    echo New dependencies found, installing...
    call npm install
    if exist ".rebuild_done" del ".rebuild_done"
)

:: Rebuild native modules against Electron (only once after installation)
:: Required step for better-sqlite3 and @napi-rs/canvas
if not exist ".rebuild_done" (
    echo Building native modules for Electron...
    echo This is only needed on the first start.
    echo.
    call npx electron-rebuild -f -w better-sqlite3,@napi-rs/canvas
    if %errorlevel% neq 0 (
        echo.
        echo ERROR: electron-rebuild failed.
        echo Make sure the Visual C++ Build Tools are installed.
        echo Download: https://visualstudio.microsoft.com/visual-cpp-build-tools/
        echo.
        echo Run start.bat again after the installation.
        pause
        exit /b 1
    )
    echo done > ".rebuild_done"
    echo.
)

:: Start the app
echo Starting the app...
call npm start
