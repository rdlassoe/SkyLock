@echo off
REM ==========================================================================
REM  SkyLock - arranque completo del proyecto
REM    start.bat          levanta todo (Docker, dependencias, stack, seed, panel)
REM    start.bat stop     detiene el stack (docker compose down)
REM    start.bat demo     levanta todo y ejecuta la demo narrada (pausa 8 s)
REM ==========================================================================
setlocal EnableExtensions
title SkyLock
cd /d "%~dp0"

REM ---- 1. Node.js -----------------------------------------------------------
where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] No se encontro Node.js. Instala Node 22 LTS: https://nodejs.org
  goto :fail
)

REM ---- 2. pnpm (directo o via corepack) -------------------------------------
set "PNPM=pnpm"
where pnpm >nul 2>&1
if errorlevel 1 set "PNPM=corepack pnpm"

if /i "%~1"=="stop" (
  echo Deteniendo SkyLock...
  docker compose down
  goto :end
)

REM ---- 3. Docker Desktop ----------------------------------------------------
docker info >nul 2>&1
if not errorlevel 1 goto :docker_ok
echo Docker no esta corriendo. Iniciando Docker Desktop...
if exist "%ProgramFiles%\Docker\Docker\Docker Desktop.exe" (
  start "" "%ProgramFiles%\Docker\Docker\Docker Desktop.exe"
) else (
  echo [ERROR] No se encontro Docker Desktop. Inicialo manualmente y vuelve a ejecutar.
  goto :fail
)
set /a TRIES=0
:wait_docker
set /a TRIES+=1
if %TRIES% gtr 60 (
  echo [ERROR] Docker no respondio en 3 minutos.
  goto :fail
)
timeout /t 3 /nobreak >nul
docker info >nul 2>&1
if errorlevel 1 goto :wait_docker
:docker_ok
echo [OK] Docker listo.

REM ---- 4. Archivo .env -------------------------------------------------------
if not exist ".env" (
  copy /y ".env.example" ".env" >nul
  echo [OK] .env creado a partir de .env.example
)

REM ---- 5. Dependencias -------------------------------------------------------
if not exist "node_modules" (
  echo Instalando dependencias...
  call %PNPM% install --frozen-lockfile
  if errorlevel 1 goto :fail
)
echo [OK] Dependencias listas.

REM ---- 6. Stack (build + espera a healthchecks) ------------------------------
echo Construyendo y levantando los contenedores (la primera vez tarda varios minutos)...
call %PNPM% run up
if errorlevel 1 (
  echo [ERROR] El stack no quedo sano. Revisa: docker compose ps  /  docker compose logs
  goto :fail
)
echo [OK] Stack levantado.

REM ---- 7. Datos de demostracion (idempotente) -------------------------------
call %PNPM% run seed
if errorlevel 1 goto :fail

REM ---- 8. Panel --------------------------------------------------------------
start "" "http://localhost:3000"

echo.
echo ==========================================================
echo  SkyLock en marcha
echo    Panel:        http://localhost:3000
echo    API (edge):   http://localhost:8080
echo    Chaos:        http://localhost:7500
echo    Detener:      start.bat stop
echo ==========================================================

if /i "%~1"=="demo" (
  set "DEMO_PAUSE_MS=8000"
  call %PNPM% run demo
)
goto :end

:fail
echo.
echo Arranque abortado.
pause
exit /b 1

:end
pause
exit /b 0
