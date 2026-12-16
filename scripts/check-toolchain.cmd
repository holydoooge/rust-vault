@echo off
setlocal enabledelayedexpansion

set "REPO_ROOT=%~dp0.."
for %%I in ("%REPO_ROOT%") do set "REPO_ROOT=%%~fI"
set "ISSUES=0"
set "WARNINGS=0"
set "HEADLESS=0"
if /I "%~1"=="--headless" set "HEADLESS=1"

echo RustVault Toolchain Preflight Check
echo Workspace: %REPO_ROOT%

where cargo >nul 2>nul
if errorlevel 1 (
    echo   [MISS] cargo / rustc not found in PATH. Install Rust via https://rustup.rs
    set /a ISSUES+=1
) else (
    for /f "delims=" %%V in ('cargo --version') do set "CARGO_VER=%%V"
    for /f "delims=" %%V in ('rustc --version') do set "RUSTC_VER=%%V"
    echo   [OK]   !CARGO_VER! ^| !RUSTC_VER!
)

if "%HEADLESS%"=="1" (
    echo.
    if "!ISSUES!"=="0" (
        echo Headless core build ready! Run:
        echo   cargo test -p vault-core --no-default-features
        exit /b 0
    ) else (
        echo Missing required headless prerequisites ^(!ISSUES!^).
        exit /b 1
    )
)

where node >nul 2>nul
if errorlevel 1 (
    echo   [MISS] Node.js not found. Required to build ui\dist for embedded WebUI.
    set /a ISSUES+=1
) else (
    for /f "delims=" %%V in ('node --version') do set "NODE_VER=%%V"
    echo   [OK]   Node !NODE_VER! available
)

if exist "%REPO_ROOT%\ui\dist\index.html" (
    echo   [OK]   ui\dist\index.html present ^(ready for default embedded-ui feature^)
) else (
    echo   [WARN] ui\dist\index.html not found. Build frontend before full Rust build:
    echo          cd ui ^&^& npm.cmd ci ^&^& npm.cmd run build
    echo          ^(Or build HTTP API without UI: cargo check -p vault-core --no-default-features --features http-server^)
    set /a WARNINGS+=1
)

set "EFF_VCPKG=%VCPKG_ROOT%"
set "VCPKG_SRC=env"
if "%EFF_VCPKG%"=="" (
    if exist "%REPO_ROOT%\.cargo\config.toml" (
        for /f "tokens=2 delims==" %%A in ('findstr /R /C:"VCPKG_ROOT *= *" "%REPO_ROOT%\.cargo\config.toml"') do (
            set "RAW=%%~A"
            set "RAW=!RAW: =!"
            set "RAW=!RAW:"=!"
            set "EFF_VCPKG=!RAW:\\=\!"
            set "VCPKG_SRC=.cargo\config.toml"
        )
    )
)

set "EFF_CLANG=%LIBCLANG_PATH%"
set "CLANG_SRC=env"
if "%EFF_CLANG%"=="" (
    if exist "%REPO_ROOT%\.cargo\config.toml" (
        for /f "tokens=2 delims==" %%A in ('findstr /R /C:"LIBCLANG_PATH *= *" "%REPO_ROOT%\.cargo\config.toml"') do (
            set "RAW=%%A"
            for /f "tokens=* delims= " %%B in ("!RAW!") do set "RAW=%%B"
            set "RAW=!RAW:"=!"
            set "EFF_CLANG=!RAW:\\=\!"
            set "CLANG_SRC=.cargo\config.toml"
        )
    )
)

if exist "%EFF_VCPKG%\installed\x64-windows-static-md\include\libavcodec\avcodec.h" (
    echo   [OK]   VCPKG_ROOT=%EFF_VCPKG% ^(!VCPKG_SRC!^) with FFmpeg static-md headers
) else if exist "%EFF_VCPKG%\installed\x64-windows\include\libavcodec\avcodec.h" (
    echo   [OK]   VCPKG_ROOT=%EFF_VCPKG% ^(!VCPKG_SRC!^) with FFmpeg headers
) else (
    echo   [MISS] FFmpeg headers not found under VCPKG_ROOT="%EFF_VCPKG%"
    echo          Install via: vcpkg install ffmpeg[avcodec,avformat,swresample,swscale,x264]:x64-windows-static-md
    echo          ^(Or run headless core tests without FFmpeg: cargo test -p vault-core --no-default-features^)
    set /a ISSUES+=1
)

if exist "%EFF_CLANG%\libclang.dll" (
    echo   [OK]   LIBCLANG_PATH=%EFF_CLANG% ^(!CLANG_SRC!^) with libclang.dll
) else (
    echo   [MISS] libclang.dll not found under LIBCLANG_PATH="%EFF_CLANG%"
    echo          Install LLVM and set LIBCLANG_PATH or update .cargo\config.toml
    set /a ISSUES+=1
)

echo.
if "!ISSUES!"=="0" (
    echo All full-build prerequisites satisfied ^(warnings: !WARNINGS!^).
    exit /b 0
) else (
    echo Missing !ISSUES! full-build prerequisite^(s^).
    echo Tip: Pure core vault tests still run without FFmpeg or UI via:
    echo   cargo test -p vault-core --no-default-features
    exit /b 1
)
