@echo off
title Chainsaw Music
cd /d "%~dp0"

rem Electron (npm). Installed on the first run.
if not exist "node_modules\.bin\electron.cmd" (
  where npm >nul 2>nul
  if errorlevel 1 (
    echo No se encontro Node.js. Instalalo desde https://nodejs.org y vuelve a abrir Chainsaw Music.
    pause
    exit /b 1
  )
  echo Instalando Chainsaw Music por primera vez, espera un momento...
  call npm install
  if errorlevel 1 (
    echo No se pudo instalar Electron.
    pause
    exit /b 1
  )
)

rem Python libraries for online music. Without them only local music works.
python -c "import yt_dlp, ytmusicapi, mutagen" >nul 2>nul
if errorlevel 1 (
  where python >nul 2>nul
  if errorlevel 1 (
    echo Aviso: no se encontro Python. La musica local funcionara, pero no la musica online.
    echo Instala Python desde https://www.python.org/downloads/ marcando "Add python.exe to PATH".
    pause
  ) else (
    echo Instalando las librerias de Python necesarias...
    python -m pip install --user --disable-pip-version-check -r requirements.txt
    if errorlevel 1 (
      echo Aviso: no se pudieron instalar. La musica online no funcionara.
      pause
    )
  )
)

start "" "%~dp0node_modules\.bin\electron.cmd" .
exit
