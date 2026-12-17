# Chainsaw Music 🎵✨

Una aplicación de escritorio para reproducción de música personal y streaming de alta fidelidad, inspirada en lo mejor de **Apple Music** y **Spotify**, diseñada para ser **ultra rápida**, **sin ningún anuncio publicitario** y con un consumo de recursos mínimo.

---

## 🌟 Características Principales

### 1. 100% Sin Publicidad ni Interrupciones
- Streaming directo de audio con decodificación de alta fidelidad (Opus/M4A).
- Sin banners, sin anuncios de audio intermedios ni pantallas de suscripción.

### 2. Sincronización de Letras Estilo Karaoke (Apple Music)
- Letras sincronizadas milisegundo a milisegundo mediante el protocolo abierto LRCLIB.
- Resaltado dinámico y suave de la línea actual.
- **Interactivo:** Haz clic en cualquier verso para saltar inmediatamente a ese segundo de la canción.

### 3. Fondo Visual Dinámico (Dynamic Ambient Mesh)
- Lienzo acelerado por hardware que extrae la paleta de colores de la portada del álbum actual.
- Genera un fondo reactivo con gradientes fluidos y desenfoque acrílico, similar al efecto de Apple Music en macOS e iOS.
- Visualizador de ondas de espectro integrado.

### 4. Biblioteca de Música Local
- Escaneo recursivo y veloz de cualquier carpeta en tu disco (`.mp3`, `.flac`, `.wav`, `.m4a`, `.ogg`, `.aac`, `.opus`).
- Extracción automática de portadas incrustadas, títulos, artistas, álbumes y metadatos con `music-metadata`.

### 5. Ecualizador Profesional de 10 Bandas (Web Audio API)
- 10 bandas de frecuencia ajustables: 32Hz, 64Hz, 125Hz, 250Hz, 500Hz, 1kHz, 2kHz, 4kHz, 8kHz, 16kHz.
- Presets preconfigurados con un clic: *Plano*, *Bajos Potentes*, *Electrónica*, *Rock*, *Pop*, *Acústico*, *Voces Claras* y *En Vivo*.
- Procesamiento en hilo de audio dedicado sin impacto en la fluidez de la interfaz.

### 6. Controles Multimedia de Windows y Accesos Rápidos
- Compatible con las teclas multimedia físicas del teclado (Play, Pause, Anterior, Siguiente).
- Compatible con el flyout nativo de Windows (MediaSession API).
- **Atajos de teclado:**
  - `Espacio`: Reproducir / Pausar
  - `Ctrl + Flecha Derecha`: Siguiente canción
  - `Ctrl + Flecha Izquierda`: Canción anterior (o reiniciar)
  - `F`: Pantalla completa en "Reproduciendo ahora"
  - `X`: Abrir / Cerrar Efectos de audio
  - `Ctrl + Flecha Arriba / Abajo`: Subir / Bajar volumen
  - `Ctrl + K`: Enfocar barra de búsqueda
  - `L`: Abrir / Cerrar vista de Letras
  - `E`: Abrir / Cerrar Ecualizador
  - `M`: Silenciar / Activar sonido
  - `Esc`: Cerrar modales o vista de letras

### 7. Optimización Extrema
- **Pre-fetch proactivo:** Mientras escuchas una canción, la siguiente en cola se resuelve en segundo plano para transición inmediata (0 segundos de espera).
- **Caché en memoria:** Las resoluciones se guardan en memoria para reproducción instantánea.
- **Persistencia local:** Favoritos, playlists, historial, estadísticas y ajustes se guardan en `%APPDATA%\chainsaw-music\chainsaw_library.json` (con una copia de la versión anterior en `chainsaw_library.json.bak`). Las descargas están en `%APPDATA%\chainsaw-music\downloads`.

### 8. Descubrir y Organizar
- **Inicio dinámico** con recomendaciones de YouTube Music, géneros y estados de ánimo, y lo escuchado recientemente.
- **Páginas de artista**, sugerencias al buscar, radio de una canción y **reproducción automática** al terminar la cola.
- **Cola editable** (quitar y arrastrar), menú de cada canción (clic derecho o "⋯") y "Reproducir a continuación".
- **Playlists** con portada, reordenables, y "Descargar todo".
- **Importar playlists** desde Spotify, Apple Music, Deezer o YouTube Music (por enlace) y desde archivos CSV, M3U, TXT o XML de otras apps.
- **Estadísticas** de escucha (mes, año, siempre), **tema claro u oscuro**, mini reproductor, icono en la bandeja y copia de seguridad de la biblioteca.

---

## 📦 Requisitos

- **Node.js** (para Electron): https://nodejs.org
- **Python 3** con las librerías de `requirements.txt` (para la música online). Sin ellas, solo funciona la música local.

`iniciar-chainsaw-music.bat` instala lo que falte la primera vez. Para hacerlo a mano:

```powershell
npm install
python -m pip install --user -r requirements.txt
```

Si las canciones online dejan de sonar, normalmente es porque YouTube cambió algo: actualiza yt-dlp en **Ajustes → Motor de YouTube → Buscar actualización**.

---

## 🚀 Cómo Iniciar la Aplicación

Puedes iniciarla de dos formas:

1. **Doble clic:** Ejecuta el archivo `iniciar-chainsaw-music.bat`.
2. **Desde la terminal:**
   ```powershell
   cd "C:\Users\Cesar\.gemini\antigravity\scratch\chainsaw-music"
   npm.cmd start
   ```

### Instalador para Windows

```powershell
npm.cmd run dist
```

Crea `dist\Chainsaw-Music-Setup-<versión>.exe` (NSIS) y `dist\latest.yml`. El instalador no incluye Python:
el equipo necesita Python 3 con `pip install -r requirements.txt`. La app instalada usa la
misma carpeta de datos (`%APPDATA%\chainsaw-music`) y tiene los fuses de Electron
endurecidos (sin `ELECTRON_RUN_AS_NODE`, sin `--inspect`, integridad del asar).
`npm.cmd run pack` genera solo la carpeta `dist\win-unpacked` para probar sin instalar.

### Publicar una versión (actualizaciones automáticas)

La app instalada en Windows busca versiones nuevas en las *Releases* de este repositorio,
las descarga sola y las instala al cerrarse (o con **Ajustes → Reiniciar y actualizar**).
La de Android avisa y abre la descarga del APK. Para publicar una versión:

1. Sube la versión en `package.json` (`version`) y en `mobile/android/app/build.gradle`
   (`versionCode` +1 y `versionName`), y haz commit.
2. Genera el instalador (`npm.cmd run dist`) y el APK (`npm.cmd run apk` en `mobile/`).
3. Crea la release con la etiqueta `v<versión>` y sube **los tres archivos** de `dist\`
   (`Chainsaw-Music-Setup-<versión>.exe`, `.exe.blockmap` y `latest.yml`) más el APK:

   ```powershell
   gh release create v1.0.2 dist\Chainsaw-Music-Setup-1.0.2.exe dist\Chainsaw-Music-Setup-1.0.2.exe.blockmap dist\latest.yml Chainsaw-Music-1.0.2.apk --title "Chainsaw Music 1.0.2" --notes "…"
   ```

Sin `latest.yml` la app de Windows no ve la versión. El repositorio tiene que ser público
para que la app pueda leer las releases sin iniciar sesión.

### APK de Android firmado (release)

1. Crea tu clave una sola vez (elige tú las contraseñas y guárdalas: sin ellas no podrás
   publicar actualizaciones de la app):
   ```powershell
   keytool -genkeypair -v -keystore mobile\android\chainsaw-release.jks -alias chainsaw -keyalg RSA -keysize 4096 -validity 10000
   ```
2. Crea `mobile\android\keystore.properties` (no se sube a git):
   ```
   storeFile=chainsaw-release.jks
   storePassword=TU_CONTRASEÑA
   keyAlias=chainsaw
   keyPassword=TU_CONTRASEÑA
   ```
3. Compila desde `mobile\`:
   ```powershell
   npm.cmd run apk:release
   ```
   El APK queda en `mobile\android\app\build\outputs\apk\release\`. Sin el paso 2 se genera
   `app-release-unsigned.apk`, que Android no deja instalar.

Haz una copia de seguridad del `.jks` fuera del equipo: si se pierde, las nuevas versiones no
podrán instalarse encima de la anterior.

### Tests

```powershell
npm.cmd test
```

Prueban las funciones puras del proceso principal (`lib/library-utils.js`).

---

## 🛠️ Tecnologías Utilizadas

- **Shell:** Electron 45 (Aceleración por GPU, Ventana Frameless personalizada)
- **Audio Engine:** HTML5 Audio + Web Audio API DSP (10-Band BiquadFilter, AnalyserNode)
- **Streaming & Metadata:** Python yt-dlp + ytmusicapi daemon + music-metadata
- **Letras:** API LRCLIB (LRC Parser con interpolación temporal)
