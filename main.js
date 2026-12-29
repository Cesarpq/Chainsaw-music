const { app, BrowserWindow, ipcMain, dialog, protocol, shell, net, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const { pathToFileURL, fileURLToPath } = require('url');
const fs = require('fs');
const { Readable } = require('stream');
const crypto = require('crypto');
const { spawn, execFile, execFileSync } = require('child_process');
const mm = require('music-metadata');
// Pure helpers (parsers, IDs, migrations), tested in test/library-utils.test.js
const {
  normalizePath,
  isInsideFolder,
  isVideoId,
  imageType,
  PLAYLIST_COVER_FILE,
  playlistCoverUrl,
  migratePlaylistCoverUrl,
  rewriteLegacyPaths,
  localSongId,
  legacyLocalSongId,
  migrateLocalSongIds,
  mapLimit,
  decodeText,
  decodeXml,
  splitArtistTitle,
  parseDurationField,
  parseDelimited,
  isOpaqueId
} = require('./lib/library-utils');
const { sanitizeLibrary, hasContent, isObject } = require('./src/js/library-guard');

// The data folder stays %APPDATA%\chainsaw-music in the installed app too: Electron would
// otherwise name it after the installer's product name ("Chainsaw Music").
app.setPath('userData', path.join(app.getPath('appData'), 'chainsaw-music'));

// Python reads the music service script from disk: in the installed app it is unpacked
// next to app.asar (see "asarUnpack" in package.json)
const RESOLVER_SCRIPT = path.join(__dirname, 'stream_resolver.py').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');

// ── IPC security ────────────────────────────────────────────────
// Only the app's own page may call the main process. The window can't navigate away
// (see createWindow), so this is a second line of defence.
const appPageUrl = pathToFileURL(path.join(__dirname, 'src', 'index.html')).href.toLowerCase();

function isTrustedSender(event) {
  const url = (event.senderFrame && event.senderFrame.url) || '';
  return url.split(/[?#]/)[0].toLowerCase() === appPageUrl;
}

function handleIpc(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedSender(event)) throw new Error('Origen no permitido');
    return handler(event, ...args);
  });
}

// ── Device permissions ──────────────────────────────────────────
// The app needs none of the browser permissions (camera, microphone, location,
// notifications, clipboard, MIDI, USB, Bluetooth, serial, HID…). Electron grants
// them by default, so every request and check is denied.
function denyDevicePermissions(ses) {
  ses.setPermissionRequestHandler((webContents, permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.on('select-hid-device', (event, details, callback) => { event.preventDefault(); callback(''); });
  ses.on('select-serial-port', (event, portList, webContents, callback) => { event.preventDefault(); callback(''); });
  ses.on('select-usb-device', (event, details, callback) => { event.preventDefault(); callback(); });
}

// ── Files the page may read ─────────────────────────────────────
// Local audio is served only from places the user chose: the downloads folder, music
// folders picked in the folder dialog, and songs already in the library or imported.
const approvedFolders = new Set();
const approvedFiles = new Set();

function approveFolder(folder) {
  if (typeof folder !== 'string' || !folder) return;
  const key = normalizePath(folder);
  if (approvedFolders.has(key)) return;
  approvedFolders.add(key);
  scheduleApprovalsSave();
}

function approveFile(file) {
  if (typeof file !== 'string' || !file) return;
  const key = normalizePath(file);
  if (approvedFiles.has(key)) return;
  approvedFiles.add(key);
  scheduleApprovalsSave();
}

// The approvals are kept by the main process in their own file. They used to be rebuilt
// from the library, which the page writes: a compromised page could then have listed any
// file as a local song and had it served after a restart.
let approvalsReady = false;   // loaded at startup; changes are saved from then on
let approvalsTrusted = false; // false until the file exists (first start of this version)
let approvalsSaveTimer = null;
const approvalsFile = () => path.join(app.getPath('userData'), 'approved_media.json');

function loadApprovals() {
  try {
    const data = JSON.parse(fs.readFileSync(approvalsFile(), 'utf8'));
    (Array.isArray(data.folders) ? data.folders : []).forEach(f => typeof f === 'string' && f && approvedFolders.add(normalizePath(f)));
    (Array.isArray(data.files) ? data.files : []).forEach(f => typeof f === 'string' && f && approvedFiles.add(normalizePath(f)));
    return true;
  } catch (e) {
    return false;
  }
}

function saveApprovalsNow() {
  clearTimeout(approvalsSaveTimer);
  approvalsSaveTimer = null;
  try {
    const tmp = approvalsFile() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, folders: [...approvedFolders], files: [...approvedFiles] }), 'utf8');
    fs.renameSync(tmp, approvalsFile());
  } catch (err) {
    console.error('Could not save approved media:', err.message);
  }
}

function scheduleApprovalsSave() {
  if (!approvalsReady) return;
  clearTimeout(approvalsSaveTimer);
  approvalsSaveTimer = setTimeout(saveApprovalsNow, 500);
}

function isApprovedMediaPath(file) {
  const resolved = normalizePath(file);
  if (approvedFiles.has(resolved)) return true;
  if (isInsideFolder(resolved, normalizePath(downloadsPath))) return true;
  for (const folder of approvedFolders) {
    if (isInsideFolder(resolved, folder)) return true;
  }
  return false;
}

// ── Unexpected errors ───────────────────────────────────────────
// Written to errors.log in the data folder (it stays on this computer) instead of
// Electron's technical dialog; the app goes on.
let pageCrashes = []; // times of the page's recent crashes
function logProblem(kind, err) {
  const text = `${new Date().toISOString()} [${app.getVersion()}] ${kind}: ${(err && err.stack) || err}\n`;
  console.error(text);
  try {
    const file = path.join(app.getPath('userData'), 'errors.log');
    if (fs.existsSync(file) && fs.statSync(file).size > 512 * 1024) fs.renameSync(file, file + '.old');
    fs.appendFileSync(file, text, 'utf8');
  } catch (e) { /* no disk space or no permission */ }
}
process.on('uncaughtException', (err) => logProblem('uncaughtException', err));
process.on('unhandledRejection', (err) => logProblem('unhandledRejection', err));

// Allow autoplay without requiring user gesture (critical for seamless track transitions)
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// chainsaw-media:// serves audio to the renderer with CORS headers, so Web Audio
// (EQ, visualizer, normalization) works without disabling webSecurity
protocol.registerSchemesAsPrivileged([{
  scheme: 'chainsaw-media',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
}]);

const MEDIA_MIME_TYPES = {
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.opus': 'audio/ogg',
  '.wma': 'audio/x-ms-wma',
  '.webm': 'audio/webm'
};
const REMOTE_MEDIA_HOST = /(^|\.)googlevideo\.com$/i;
const CORS_HEADERS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges' };

async function serveLocalMedia(filePath, request) {
  const mime = MEDIA_MIME_TYPES[path.extname(filePath).toLowerCase()];
  if (!mime || !isApprovedMediaPath(filePath)) return new Response('Forbidden', { status: 403, headers: CORS_HEADERS });

  const stats = await fs.promises.stat(filePath);
  if (!stats.isFile()) return new Response('Not found', { status: 404, headers: CORS_HEADERS });

  const size = stats.size;
  const headers = { ...CORS_HEADERS, 'Content-Type': mime, 'Accept-Ranges': 'bytes' };
  const match = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '');

  if (match && size > 0) {
    let start = match[1] ? parseInt(match[1], 10) : 0;
    let end = match[2] ? Math.min(parseInt(match[2], 10), size - 1) : size - 1;
    if (!match[1] && match[2]) {
      // Suffix range: last N bytes
      start = Math.max(size - parseInt(match[2], 10), 0);
      end = size - 1;
    }
    if (start > end || start >= size) {
      return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } });
    }
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    headers['Content-Length'] = String(end - start + 1);
    return new Response(Readable.toWeb(fs.createReadStream(filePath, { start, end })), { status: 206, headers });
  }

  headers['Content-Length'] = String(size);
  return new Response(Readable.toWeb(fs.createReadStream(filePath)), { status: 200, headers });
}

async function proxyRemoteMedia(target, request) {
  let url;
  try {
    url = new URL(target);
  } catch (e) {
    return new Response('Bad request', { status: 400, headers: CORS_HEADERS });
  }
  if (url.protocol !== 'https:' || !REMOTE_MEDIA_HOST.test(url.hostname)) {
    return new Response('Forbidden', { status: 403, headers: CORS_HEADERS });
  }

  const upstreamHeaders = {};
  const range = request.headers.get('range');
  if (range) upstreamHeaders.Range = range;

  const upstream = await net.fetch(url.href, { headers: upstreamHeaders });
  const headers = { ...CORS_HEADERS };
  for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    const value = upstream.headers.get(name);
    if (value) headers[name] = value;
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}

// ── Cover cache: covers keep showing without internet ───────────
// Cover images from YouTube's image servers are redirected here (see
// routeCoversThroughCache). The first time they are downloaded and saved; after
// that they are served from disk, with or without a connection.
const COVER_HOSTS = /(^|\.)(ytimg\.com|googleusercontent\.com|ggpht\.com)$/i;
const COVER_URL_PATTERNS = ['https://*.ytimg.com/*', 'https://*.googleusercontent.com/*', 'https://*.ggpht.com/*'];
const COVER_CACHE_MAX_BYTES = 300 * 1024 * 1024;
const COVER_MAX_BYTES = 5 * 1024 * 1024;

function coverCacheDir() {
  return path.join(app.getPath('userData'), 'cover-cache');
}

function coverFileFor(url) {
  return path.join(coverCacheDir(), crypto.createHash('sha1').update(url).digest('hex'));
}

// The same picture at any size (=w120, =w544…; hqdefault / mqdefault of one video):
// without internet a cover saved at another size is shown instead of nothing
function coverAliasFor(url) {
  let key = null;
  if (/(^|\.)ytimg\.com$/.test(url.hostname)) {
    const id = url.pathname.split('/')[2];
    if (id) key = `ytimg:${id}`;
  } else {
    key = `guc:${url.pathname.split('=')[0]}`;
  }
  return key ? path.join(coverCacheDir(), crypto.createHash('sha1').update(`base|${key}`).digest('hex')) : null;
}

async function cachedCoverAlias(url) {
  const alias = coverAliasFor(url);
  try {
    const cached = await fs.promises.readFile(alias);
    return new Response(cached, { headers: { ...CORS_HEADERS, 'Content-Type': imageType(cached) || 'image/jpeg' } });
  } catch (e) {
    return new Response('Sin conexión', { status: 504, headers: CORS_HEADERS });
  }
}

const COVER_TIMEOUT_MS = 15000;

// Reads a response body, giving up (null) as soon as it passes maxBytes
async function readLimited(res, maxBytes) {
  const declared = Number(res.headers.get('content-length'));
  if (declared > maxBytes) {
    res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

async function serveCover(target) {
  let url;
  try {
    url = new URL(target);
  } catch (e) {
    return new Response('Bad request', { status: 400, headers: CORS_HEADERS });
  }
  if (url.protocol !== 'https:' || !COVER_HOSTS.test(url.hostname)) {
    return new Response('Forbidden', { status: 403, headers: CORS_HEADERS });
  }

  const file = coverFileFor(url.href);
  try {
    const cached = await fs.promises.readFile(file);
    const now = new Date();
    fs.promises.utimes(file, now, now).catch(() => {}); // recently used: kept when the cache is trimmed
    // Covers saved before the size-free copies existed get theirs now
    const alias = coverAliasFor(url);
    if (alias) fs.promises.access(alias).catch(() => fs.promises.writeFile(alias, cached)).catch(() => {});
    return new Response(cached, { headers: { ...CORS_HEADERS, 'Content-Type': imageType(cached) || 'image/jpeg' } });
  } catch (e) {
    // Not cached yet
  }

  if (!net.isOnline()) return cachedCoverAlias(url);
  try {
    const res = await net.fetch(url.href, { signal: AbortSignal.timeout(COVER_TIMEOUT_MS) });
    if (!res.ok) return cachedCoverAlias(url);
    const buf = await readLimited(res, COVER_MAX_BYTES);
    if (!buf) return new Response('Imagen demasiado grande', { status: 502, headers: CORS_HEADERS });
    if (imageType(buf)) {
      await fs.promises.mkdir(coverCacheDir(), { recursive: true });
      await fs.promises.writeFile(file, buf).catch(() => {});
      const alias = coverAliasFor(url);
      if (alias) await fs.promises.writeFile(alias, buf).catch(() => {});
    }
    return new Response(buf, { headers: { ...CORS_HEADERS, 'Content-Type': res.headers.get('content-type') || 'image/jpeg' } });
  } catch (e) {
    return cachedCoverAlias(url);
  }
}

// Images the page loads from those hosts go through the cache. Requests made by
// the main process itself (serveCover's own download) are not redirected.
function routeCoversThroughCache(ses) {
  ses.webRequest.onBeforeRequest({ urls: COVER_URL_PATTERNS }, (details, callback) => {
    if (details.resourceType === 'image' && details.webContentsId) {
      callback({ redirectURL: `chainsaw-media://cover/?u=${encodeURIComponent(details.url)}` });
      return;
    }
    callback({});
  });
}

// Keeps the cache under its size limit, removing the covers unused for longest
async function trimCoverCache() {
  try {
    const dir = coverCacheDir();
    const files = await Promise.all((await fs.promises.readdir(dir)).map(async (name) => {
      const stats = await fs.promises.stat(path.join(dir, name));
      return { name, size: stats.size, used: stats.mtimeMs };
    }));
    let total = files.reduce((sum, f) => sum + f.size, 0);
    if (total <= COVER_CACHE_MAX_BYTES) return;
    files.sort((a, b) => a.used - b.used);
    for (const f of files) {
      if (total <= COVER_CACHE_MAX_BYTES * 0.8) break;
      await fs.promises.unlink(path.join(dir, f.name)).catch(() => {});
      total -= f.size;
    }
  } catch (e) {
    // No cache yet
  }
}

const IMAGE_MIME_TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' };

async function servePlaylistCover(name) {
  if (!PLAYLIST_COVER_FILE.test(name)) return new Response('Forbidden', { status: 403, headers: CORS_HEADERS });
  try {
    const data = await fs.promises.readFile(path.join(coversPath, name));
    const type = IMAGE_MIME_TYPES[path.extname(name).toLowerCase()];
    return new Response(data, { headers: { ...CORS_HEADERS, 'Content-Type': type, 'Cache-Control': 'no-cache' } });
  } catch (e) {
    return new Response('Not found', { status: 404, headers: CORS_HEADERS });
  }
}

function registerMediaProtocol() {
  protocol.handle('chainsaw-media', async (request) => {
    try {
      const url = new URL(request.url);
      if (url.hostname === 'local') {
        return await serveLocalMedia(url.searchParams.get('p') || '', request);
      }
      if (url.hostname === 'remote') {
        return await proxyRemoteMedia(url.searchParams.get('u') || '', request);
      }
      if (url.hostname === 'local-cover') {
        return await serveLocalCover(url.searchParams.get('p') || '');
      }
      if (url.hostname === 'playlist-cover') {
        return await servePlaylistCover(url.searchParams.get('f') || '');
      }
      if (url.hostname === 'cover') {
        return await serveCover(url.searchParams.get('u') || '');
      }
      return new Response('Not found', { status: 404, headers: CORS_HEADERS });
    } catch (err) {
      console.error('chainsaw-media error:', err.message);
      return new Response('Error', { status: 500, headers: CORS_HEADERS });
    }
  });
}

let mainWindow = null;
let streamResolverProcess = null;
let resolverError = null; // last startup problem, for the renderer to show
const streamCache = new Map(); // videoId -> { url, expiresAt }
const STREAM_CACHE_TTL_MS = 45 * 60 * 1000;
const inFlightResolves = new Map(); // videoId -> Promise of the resolution already running
let requestId = 0;

// Stores a resolved stream and drops entries that have expired, so the cache doesn't
// grow for the whole session
function cacheStream(videoId, data) {
  const now = Date.now();
  for (const [id, entry] of streamCache) {
    if (entry.expiresAt <= now) streamCache.delete(id);
  }
  streamCache.set(videoId, { ...data, expiresAt: now + STREAM_CACHE_TTL_MS });
}

function getCachedStream(videoId) {
  const cached = streamCache.get(videoId);
  if (!cached) return null;
  if (cached.expiresAt > Date.now()) return cached;
  streamCache.delete(videoId);
  return null;
}

// A prefetch and a play request for the same song share one extraction instead of
// running yt-dlp twice
function resolveStream(videoId) {
  const running = inFlightResolves.get(videoId);
  if (running) return running;
  const promise = resolveWithDaemon(videoId).finally(() => inFlightResolves.delete(videoId));
  inFlightResolves.set(videoId, promise);
  return promise;
}
const pendingRequests = new Map();

// Path for persistent user data & offline downloads
const userDataPath = app.getPath('userData');
const libraryDataFile = path.join(userDataPath, 'chainsaw_library.json');
const libraryBackupFile = libraryDataFile + '.bak';
const downloadsPath = path.join(userDataPath, 'downloads');

// ── Migration from the app's former name (Aura Music) ───────────
// The data folder follows package.json's name, so it moved from %APPDATA%\aura-music
// to %APPDATA%\chainsaw-music. On the first start the library, downloads and covers
// are moved over and every path stored in the library is rewritten. The old folder
// keeps only Chromium's caches and the old library renamed to .migrated.
const LEGACY_USER_DATA = path.join(app.getPath('appData'), 'aura-music');
const LEGACY_LIBRARY = path.join(LEGACY_USER_DATA, 'aura_library.json');

function moveLegacyItem(from, to) {
  if (!fs.existsSync(from)) return;
  if (fs.existsSync(to)) {
    // Only an empty placeholder may be replaced; real data in the new place wins
    if (!fs.statSync(to).isDirectory() || fs.readdirSync(to).length > 0) return;
    fs.rmdirSync(to);
  }
  try {
    fs.renameSync(from, to);
  } catch (err) {
    // Renaming fails if something holds a file open: copy instead and keep the original
    fs.cpSync(from, to, { recursive: true, errorOnExist: false });
  }
}

function migrateLegacyUserData() {
  try {
    if (normalizePath(LEGACY_USER_DATA) === normalizePath(userDataPath)) return;
    if (fs.existsSync(libraryDataFile) || !fs.existsSync(LEGACY_LIBRARY)) return;
    fs.mkdirSync(userDataPath, { recursive: true });

    for (const dir of ['downloads', 'covers', 'cover-cache']) {
      moveLegacyItem(path.join(LEGACY_USER_DATA, dir), path.join(userDataPath, dir));
    }

    const pairs = [
      [LEGACY_USER_DATA, userDataPath],
      [pathToFileURL(LEGACY_USER_DATA).href, pathToFileURL(userDataPath).href]
    ];
    const migrateLibrary = (from, to) => {
      if (!fs.existsSync(from)) return false;
      try {
        const data = JSON.parse(fs.readFileSync(from, 'utf8').replace(/^﻿/, ''));
        fs.writeFileSync(to, JSON.stringify(rewriteLegacyPaths(data, pairs), null, 2), 'utf8');
        return true;
      } catch (err) {
        console.error('Could not migrate library file:', from, err.message);
        return false;
      }
    };
    migrateLibrary(`${LEGACY_LIBRARY}.bak`, libraryBackupFile);
    if (migrateLibrary(LEGACY_LIBRARY, libraryDataFile)) {
      fs.renameSync(LEGACY_LIBRARY, `${LEGACY_LIBRARY}.migrated`);
    } else if (fs.existsSync(libraryBackupFile)) {
      // The current library was unreadable: its backup becomes the library
      fs.copyFileSync(libraryBackupFile, libraryDataFile);
    }
    console.log('Library migrated from', LEGACY_USER_DATA);
  } catch (err) {
    console.error('Library migration failed:', err);
  }
}

// Only one instance: a second launch focuses the existing window instead of
// starting another resolver and writing the same library file
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

// Ensure data and download directories exist
function ensureStorage() {
  if (!fs.existsSync(userDataPath)) {
    fs.mkdirSync(userDataPath, { recursive: true });
  }
  if (!fs.existsSync(downloadsPath)) {
    fs.mkdirSync(downloadsPath, { recursive: true });
  }
}

// Leftovers of interrupted yt-dlp downloads. Runs at startup, while this is the
// only instance and no download can be in progress.
async function cleanPartialDownloads() {
  try {
    for (const file of await fs.promises.readdir(downloadsPath)) {
      if (/\.(part|ytdl)$|\.part-Frag\d+/i.test(file)) {
        await fs.promises.unlink(path.join(downloadsPath, file)).catch(() => {});
      }
    }
  } catch (err) {
    console.warn('Could not clean partial downloads:', err.message);
  }
}

// ── Which Python to run ─────────────────────────────────────────
// "python" on the PATH is usually right, but on Windows it can be the Microsoft Store
// placeholder (it only prints how to install Python). The py launcher is tried next.
const PYTHON_CANDIDATES = [
  { cmd: 'python', args: [] },
  { cmd: 'py', args: ['-3'] },
  { cmd: 'python3', args: [] }
];
let pythonCommand = null;

function python() {
  if (pythonCommand) return pythonCommand;
  for (const candidate of PYTHON_CANDIDATES) {
    try {
      const out = execFileSync(candidate.cmd, [...candidate.args, '-c', 'import sys; print(sys.version_info[0])'],
        { windowsHide: true, timeout: 10000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      if (out.trim() === '3') {
        pythonCommand = candidate;
        return pythonCommand;
      }
    } catch (e) {
      // Not installed, or the Store placeholder: try the next one
    }
  }
  pythonCommand = PYTHON_CANDIDATES[0]; // none answered: the error shows when it is used
  return pythonCommand;
}

const pythonArgs = (args) => [...python().args, ...args];

function execPython(args, options, callback) {
  return execFile(python().cmd, pythonArgs(args), options, callback);
}

// Start persistent Python stream resolver daemon
function startResolverDaemon() {
  const scriptPath = RESOLVER_SCRIPT;
  try {
    streamResolverProcess = spawn(python().cmd, pythonArgs([scriptPath, '--daemon']), {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    const proc = streamResolverProcess;
    let buffer = '';
    let isReady = false;
    let stderrTail = '';

    // Without this listener a missing Python would be an uncaught exception
    proc.on('error', (err) => {
      console.error('Stream resolver daemon error:', err.message);
      if (streamResolverProcess === proc) streamResolverProcess = null;
      failPendingRequests('El servicio de música no está disponible');
      if (err.code === 'ENOENT') {
        notifyResolverError('No se encontró Python: la música online no funcionará hasta instalarlo', 'no-python');
      }
    });
    proc.stdin?.on('error', (err) => {
      console.error('Stream resolver stdin error:', err.message);
    });

    proc.stdout.on('data', (data) => {
      buffer += data.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop(); // keep remainder

      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed === 'READY') {
          isReady = true;
          resolverError = null;
          continue;
        }
        if (!trimmed || trimmed === 'PONG') continue;
        if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue;
        try {
          const parsed = JSON.parse(trimmed);
          const req = pendingRequests.get(parsed.id);
          if (req) {
            pendingRequests.delete(parsed.id);
            if (parsed.result && !parsed.result.error) {
              if (parsed.result.path && !parsed.result.filePath) parsed.result.filePath = parsed.result.path;
              if (parsed.result.filePath && !parsed.result.path) parsed.result.path = parsed.result.filePath;
              if (parsed.result.url && req.videoId) cacheStream(req.videoId, parsed.result);
              req.resolve(parsed.result);
            } else {
              req.reject(new Error(parsed.result?.error || 'Operación fallida'));
            }
          }
        } catch (err) {
          console.error('Error parsing resolver response:', err, trimmed);
        }
      }
    });

    proc.stderr.on('data', (data) => {
      stderrTail = (stderrTail + data.toString()).slice(-500);
    });

    proc.on('exit', (code, signal) => {
      console.log('Stream resolver daemon exited with code:', code);
      // An old process ending after its replacement started (yt-dlp update) must not
      // cancel what the new one is doing
      if (streamResolverProcess && streamResolverProcess !== proc) return;
      streamResolverProcess = null;
      failPendingRequests('El servicio de música se detuvo');
      if (!isReady && signal === null) {
        if (stderrTail.includes('ModuleNotFoundError')) {
          notifyResolverError('Faltan yt-dlp o ytmusicapi en Python: la música online no funcionará', 'missing-modules');
        } else if (code === 9009 || /Microsoft Store|was not found/i.test(stderrTail)) {
          // Windows' "python" placeholder that only points to the Microsoft Store
          notifyResolverError('No se encontró Python: la música online no funcionará hasta instalarlo', 'no-python');
        } else {
          notifyResolverError('No se pudo iniciar Python: la música online no funcionará');
        }
      }
    });
  } catch (err) {
    console.error('Failed to spawn stream resolver daemon:', err);
  }
}

function notifyResolverError(message, code = null) {
  resolverError = message;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('resolver-error', message);
  }
  if (code) offerPythonHelp(code);
}

// ── Guided fix when Python or its libraries are missing ─────────
// Shown once per run: the installed app does not include Python.
const PYTHON_PACKAGES = ['yt-dlp', 'ytmusicapi', 'mutagen'];
let pythonHelpShown = false;

async function offerPythonHelp(code) {
  if (pythonHelpShown) return;
  pythonHelpShown = true;
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  if (code === 'no-python') {
    const { response } = await dialog.showMessageBox(parent, {
      type: 'warning',
      title: 'Falta Python',
      message: 'Chainsaw Music necesita Python 3 para la música online',
      detail: 'Instala Python desde python.org (marca "Add python.exe to PATH" durante la instalación) y vuelve a abrir la app. '
        + 'La música local y las descargas funcionan sin Python.',
      buttons: ['Abrir python.org', 'Ahora no'],
      defaultId: 0,
      cancelId: 1
    });
    if (response === 0) shell.openExternal('https://www.python.org/downloads/windows/');
    return;
  }
  if (code === 'missing-modules') {
    const { response } = await dialog.showMessageBox(parent, {
      type: 'question',
      title: 'Faltan componentes de Python',
      message: 'Faltan los componentes de música online',
      detail: `Se instalarán con pip: ${PYTHON_PACKAGES.join(', ')}. Necesita internet y tarda un minuto.`,
      buttons: ['Instalar ahora', 'Ahora no'],
      defaultId: 0,
      cancelId: 1
    });
    if (response !== 0) return;
    const r = await runPython(['-m', 'pip', 'install', '--user', '--upgrade', '--disable-pip-version-check', ...PYTHON_PACKAGES], 600000);
    if (r.err) {
      const detail = r.stderr.trim().split(/\r?\n/).filter(Boolean).pop() || r.err.message;
      dialog.showMessageBox(parent, { type: 'error', title: 'No se pudo instalar', message: 'pip no pudo instalar los componentes', detail });
      return;
    }
    resolverError = null;
    pythonHelpShown = false;
    if (!streamResolverProcess) startResolverDaemon();
    dialog.showMessageBox(parent, { type: 'info', title: 'Listo', message: 'Componentes instalados: la música online ya funciona' });
  }
}

// Requests waiting on a daemon that is gone would otherwise sit until their timeout
function failPendingRequests(message) {
  const requests = [...pendingRequests.values()];
  pendingRequests.clear();
  requests.forEach(req => req.reject(new Error(message)));
}

function resolveWithDaemon(videoId) {
  return new Promise((resolve, reject) => {
    if (!streamResolverProcess) {
      startResolverDaemon();
    }
    const currentId = ++requestId;
    const timeout = setTimeout(() => {
      if (pendingRequests.has(currentId)) {
        pendingRequests.delete(currentId);
        resolveWithOneShot(videoId).then(resolve).catch(reject);
      }
    }, 9000);

    // A daemon reply with an error is final (retrying one-shot would repeat the same
    // failing work); the one-shot fallback is only for a timeout or a dead daemon
    pendingRequests.set(currentId, {
      videoId,
      resolve: (data) => {
        clearTimeout(timeout);
        resolve(data);
      },
      reject: (err) => {
        clearTimeout(timeout);
        reject(err);
      }
    });

    try {
      streamResolverProcess.stdin.write(JSON.stringify({ id: currentId, action: 'resolve', videoId }) + '\n');
    } catch (e) {
      clearTimeout(timeout);
      pendingRequests.delete(currentId);
      resolveWithOneShot(videoId).then(resolve).catch(reject);
    }
  });
}

// One-shot runs start a whole Python process: a hung yt-dlp is killed after this long
const ONE_SHOT_TIMEOUT_MS = 90 * 1000;

function resolveWithOneShot(videoId) {
  return new Promise((resolve, reject) => {
    const scriptPath = RESOLVER_SCRIPT;
    execPython([scriptPath, videoId], { windowsHide: true, timeout: ONE_SHOT_TIMEOUT_MS }, (err, stdout) => {
      if (err) return reject(err);
      try {
        const jsonLines = stdout.split('\n').map(l => l.trim()).filter(l => l.startsWith('{') && l.endsWith('}'));
        if (jsonLines.length === 0) {
          return reject(new Error('No se recibió respuesta válida del extractor'));
        }
        const data = JSON.parse(jsonLines[jsonLines.length - 1]);
        if (data && data.url) {
          cacheStream(videoId, data);
          resolve(data);
        } else {
          reject(new Error(data?.error || 'Failed to extract stream'));
        }
      } catch (parseErr) {
        reject(parseErr);
      }
    });
  });
}

// Offline Track Downloader. A song already being downloaded shares that download, so
// two runs never write the same file.
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;
const inFlightDownloads = new Map(); // videoId -> Promise of the download already running

function downloadTrack(song) {
  const videoId = song.videoId || song.id;
  const running = inFlightDownloads.get(videoId);
  if (running) return running;
  const promise = startDownload(videoId).finally(() => inFlightDownloads.delete(videoId));
  inFlightDownloads.set(videoId, promise);
  return promise;
}

function startDownload(videoId) {
  return new Promise((resolve, reject) => {
    if (!videoId) return reject(new Error('ID de video inválido'));

    ensureStorage();

    if (!streamResolverProcess) {
      startResolverDaemon();
    }

    const currentId = ++requestId;
    // A slow download is not retried with a one-shot run: both would write the same
    // file. The daemon keeps working; only a download that never ends is given up on.
    const timeout = setTimeout(() => {
      if (pendingRequests.has(currentId)) {
        pendingRequests.delete(currentId);
        reject(new Error('La descarga tardó demasiado'));
      }
    }, DOWNLOAD_TIMEOUT_MS);

    pendingRequests.set(currentId, {
      videoId,
      resolve: (data) => {
        clearTimeout(timeout);
        resolve(data);
      },
      reject: (err) => {
        clearTimeout(timeout);
        reject(err);
      }
    });

    try {
      streamResolverProcess.stdin.write(JSON.stringify({
        id: currentId,
        action: 'download',
        videoId: videoId,
        outputDir: downloadsPath
      }) + '\n');
    } catch (e) {
      clearTimeout(timeout);
      pendingRequests.delete(currentId);
      downloadWithOneShot(videoId).then(resolve).catch(reject);
    }
  });
}

function downloadWithOneShot(videoId) {
  return new Promise((resolve, reject) => {
    const scriptPath = RESOLVER_SCRIPT;
    execPython([scriptPath, '--download', videoId, downloadsPath], { windowsHide: true, timeout: DOWNLOAD_TIMEOUT_MS }, (err, stdout) => {
      if (err) return reject(err);
      try {
        const jsonLines = stdout.split('\n').map(l => l.trim()).filter(l => l.startsWith('{') && l.endsWith('}'));
        if (jsonLines.length === 0) {
          return reject(new Error('No se recibió respuesta válida del descargador'));
        }
        const data = JSON.parse(jsonLines[jsonLines.length - 1]);
        const finalPath = data ? (data.path || data.filePath) : null;
        if (data && finalPath) {
          data.path = finalPath;
          data.filePath = finalPath;
          resolve(data);
        } else {
          reject(new Error(data?.error || 'Error al descargar archivo'));
        }
      } catch (parseErr) {
        reject(parseErr);
      }
    });
  });
}

// Recursive audio scanner for local directories
const AUDIO_EXTENSIONS = new Set(['.mp3', '.flac', '.wav', '.m4a', '.ogg', '.aac', '.opus', '.wma']);

async function scanDirectory(dirPath, fileList = []) {
  try {
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && !entry.name.startsWith('$') && entry.name !== 'node_modules') {
          await scanDirectory(fullPath, fileList);
        }
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (AUDIO_EXTENSIONS.has(ext)) {
          fileList.push(fullPath);
        }
      }
    }
  } catch (err) {
    console.warn('Could not read directory:', dirPath, err.message);
  }
  return fileList;
}

// The cover inside a local file is not sent with the song (a big library would mean
// hundreds of MB through IPC and in memory): the song gets this link instead, served by
// serveLocalCover. The modification time makes a changed file show its new cover.
const localCoverUrl = (filePath, mtimeMs) =>
  `chainsaw-media://local-cover/?p=${encodeURIComponent(filePath)}&m=${Math.round(mtimeMs)}`;

async function extractAudioMetadata(filePath, knownStats = null) {
  const stats = knownStats || await fs.promises.stat(filePath);
  const baseName = path.basename(filePath, path.extname(filePath));
  let meta = {
    id: localSongId(filePath),
    isLocal: true,
    path: filePath,
    title: baseName,
    artist: 'Artista Desconocido',
    album: 'Álbum Desconocido',
    duration: 0,
    year: '',
    format: path.extname(filePath).toUpperCase().replace('.', ''),
    fileSize: stats.size,
    cover: null
  };

  try {
    const data = await mm.parseFile(filePath, { skipCovers: false, duration: true });
    if (data.common.title) meta.title = data.common.title;
    if (data.common.artist) meta.artist = data.common.artist;
    if (data.common.album) meta.album = data.common.album;
    if (data.common.year) meta.year = String(data.common.year);
    if (data.format.duration) meta.duration = Math.round(data.format.duration);

    const pic = data.common.picture && data.common.picture[0];
    // The MIME type comes from the file's tags: only accept a plain image type
    if (pic && /^image\/[a-z0-9.+-]+$/i.test(pic.format || '')) {
      meta.cover = localCoverUrl(filePath, stats.mtimeMs);
    }
  } catch (err) {
    // Keep fallback
  }

  return meta;
}

// Serves the cover inside an approved local file, from the disk cache when possible
async function serveLocalCover(filePath) {
  if (!filePath || !MEDIA_MIME_TYPES[path.extname(filePath).toLowerCase()] || !isApprovedMediaPath(filePath)) {
    return new Response('Forbidden', { status: 403, headers: CORS_HEADERS });
  }
  const stats = await fs.promises.stat(filePath).catch(() => null);
  if (!stats || !stats.isFile()) return new Response('Not found', { status: 404, headers: CORS_HEADERS });

  const cacheFile = path.join(coverCacheDir(), crypto.createHash('sha1')
    .update(`local:${normalizePath(filePath)}:${stats.mtimeMs}:${stats.size}`).digest('hex'));
  try {
    const cached = await fs.promises.readFile(cacheFile);
    return new Response(cached, { headers: { ...CORS_HEADERS, 'Content-Type': imageType(cached) || 'image/jpeg' } });
  } catch (e) {
    // Not cached yet
  }
  try {
    const data = await mm.parseFile(filePath, { skipCovers: false, duration: false, skipPostHeaders: true });
    const pic = data.common.picture && data.common.picture[0];
    const buf = pic && Buffer.from(pic.data);
    const type = buf && imageType(buf);
    if (!type || buf.length > COVER_MAX_BYTES) return new Response('Not found', { status: 404, headers: CORS_HEADERS });
    await fs.promises.mkdir(coverCacheDir(), { recursive: true });
    await fs.promises.writeFile(cacheFile, buf).catch(() => {});
    return new Response(buf, { headers: { ...CORS_HEADERS, 'Content-Type': type } });
  } catch (e) {
    return new Response('Not found', { status: 404, headers: CORS_HEADERS });
  }
}

// ── Local scan cache ────────────────────────────────────────────
// Tags of every scanned file, with its size and modification time. A rescan (every
// start) only reads the files that are new or changed since.
const SCAN_CACHE_VERSION = 1;
let scanCache = null;
let scanCacheSaveTimer = null;
const scanCacheFile = () => path.join(app.getPath('userData'), 'local_scan_cache.json');

function loadScanCache() {
  if (scanCache) return scanCache;
  try {
    const data = JSON.parse(fs.readFileSync(scanCacheFile(), 'utf8'));
    if (data && data.version === SCAN_CACHE_VERSION && data.files && typeof data.files === 'object') {
      scanCache = data;
      return scanCache;
    }
  } catch (e) {
    // None yet, or unreadable: start over
  }
  scanCache = { version: SCAN_CACHE_VERSION, files: {} };
  return scanCache;
}

function saveScanCacheSoon() {
  clearTimeout(scanCacheSaveTimer);
  scanCacheSaveTimer = setTimeout(() => {
    scanCacheSaveTimer = null;
    const tmp = scanCacheFile() + '.tmp';
    fs.promises.writeFile(tmp, JSON.stringify(scanCache), 'utf8')
      .then(() => fs.promises.rename(tmp, scanCacheFile()))
      .catch(err => console.warn('Could not save the scan cache:', err.message));
  }, 2000);
}

async function scanFolderSongs(folderPath) {
  const cache = loadScanCache();
  const filePaths = await scanDirectory(folderPath);
  const seen = new Set();
  let changed = false;

  const songs = await mapLimit(filePaths, 4, async (f) => {
    try {
      const stats = await fs.promises.stat(f);
      const key = normalizePath(f);
      seen.add(key);
      const hit = cache.files[key];
      if (hit && hit.mtimeMs === stats.mtimeMs && hit.size === stats.size && hit.meta) {
        return { ...hit.meta, path: f };
      }
      const meta = await extractAudioMetadata(f, stats);
      cache.files[key] = { mtimeMs: stats.mtimeMs, size: stats.size, meta };
      changed = true;
      return meta;
    } catch (err) {
      console.warn('Failed parsing file:', f, err.message);
      return null;
    }
  });

  // Forget files of this folder that are gone
  const root = normalizePath(folderPath);
  for (const key of Object.keys(cache.files)) {
    if (!seen.has(key) && isInsideFolder(key, root)) {
      delete cache.files[key];
      changed = true;
    }
  }
  if (changed) saveScanCacheSoon();
  return songs.filter(Boolean);
}

const CLOSE_FLUSH_TIMEOUT_MS = 1500;
let closeToTray = false;   // Ajustes → Al cerrar la ventana
let isQuitting = false;    // "Salir" (tray) or app.quit(): the window really closes
let trayHintShown = false;
let closeFlushDone = null; // set while the window waits for the page's last save

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1240,
    height: 820,
    minWidth: 980,
    minHeight: 650,
    frame: false,
    backgroundColor: '#0a0a0d',
    titleBarStyle: 'hidden',
    icon: path.join(__dirname, 'src', 'assets', 'icon.png'),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  // The window only ever shows the app: no navigation (e.g. a file or link dropped
  // onto it, which would keep the app API) and no new windows
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.webContents.on('will-redirect', (event) => event.preventDefault());
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());

  denyDevicePermissions(mainWindow.webContents.session);
  routeCoversThroughCache(mainWindow.webContents.session);
  // Without this handler Electron would pick the first Bluetooth device found
  mainWindow.webContents.on('select-bluetooth-device', (event, devices, callback) => {
    event.preventDefault();
    callback('');
  });

  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));

  // The page's process ended (out of memory, a graphics driver failure…): the window would
  // stay blank. It is loaded again, unless it keeps failing.
  mainWindow.webContents.on('render-process-gone', (event, details) => {
    logProblem('render-process-gone', new Error(`${details.reason} (${details.exitCode})`));
    if (isQuitting || details.reason === 'clean-exit') return;
    const now = Date.now();
    pageCrashes = pageCrashes.filter(t => now - t < 60000);
    pageCrashes.push(now);
    if (pageCrashes.length > 3) return;
    setTimeout(() => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reload(); }, 300);
  });

  // Before closing, the page saves the changes it has not written yet (it groups them
  // for a second, see _saveUserData in app.js). Waits at most CLOSE_FLUSH_TIMEOUT_MS.
  let flushedBeforeClose = false;
  mainWindow.on('close', (event) => {
    // "Seguir en la bandeja": the window hides and the music goes on
    if (closeToTray && !isQuitting && tray) {
      event.preventDefault();
      mainWindow.hide();
      sendPlayerCommand('flush');
      if (!trayHintShown && process.platform === 'win32') {
        trayHintShown = true;
        tray.displayBalloon({
          title: 'Chainsaw Music sigue sonando',
          content: 'La app está en la bandeja. Para salir, usa "Salir" en su icono.',
          iconType: 'info'
        });
      }
      return;
    }
    if (flushedBeforeClose || mainWindow.webContents.isDestroyed() || mainWindow.webContents.isCrashed()) return;
    event.preventDefault();
    flushedBeforeClose = true;
    const win = mainWindow;
    const timer = setTimeout(() => closeFlushDone && closeFlushDone(), CLOSE_FLUSH_TIMEOUT_MS);
    closeFlushDone = () => {
      closeFlushDone = null;
      clearTimeout(timer);
      if (!win.isDestroyed()) win.close();
    };
    sendPlayerCommand('flush');
  });

  mainWindow.on('show', () => updateThumbar()); // the buttons need a visible window

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.on('maximize', () => {
    mainWindow.webContents.send('window-state-changed', true);
  });

  mainWindow.on('unmaximize', () => {
    mainWindow.webContents.send('window-state-changed', false);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    if (streamResolverProcess) {
      try {
        streamResolverProcess.kill();
      } catch (e) {}
    }
  });
}

// App lifecycle
app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;
  // The window is frameless and has its own controls; without the default menu the
  // DevTools and reload shortcuts are gone too
  Menu.setApplicationMenu(null);
  migrateLegacyUserData();
  ensureStorage();
  approvalsTrusted = loadApprovals();
  approvalsReady = true;
  cleanPartialDownloads();
  trimCoverCache();
  registerMediaProtocol();
  createWindow();
  createTray();
  startAppUpdates();
  // After the window: finding Python can take a moment the first time
  if (!streamResolverProcess) startResolverDaemon();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  isQuitting = true;
  if (approvalsSaveTimer) saveApprovalsNow();
  // Otherwise Windows may keep showing the tray icon until the mouse passes over it
  if (tray) tray.destroy();
  tray = null;
});

app.on('window-all-closed', () => {
  if (streamResolverProcess) {
    try {
      streamResolverProcess.kill();
    } catch (e) {}
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

handleIpc('get-resolver-error', () => resolverError);

// ── System tray and mini player ─────────────────────────────────
let tray = null;
let trayState = { title: '', artist: '', isPlaying: false };
let miniMode = false;
let normalBounds = null;
let wasMaximized = false;

// ── App updates (GitHub Releases) ───────────────────────────────
// The installed app looks for a newer version in the repository's releases (see
// "publish" in package.json), downloads it in the background and installs it when the
// app closes, or right away with "Reiniciar y actualizar". electron-updater checks
// the download against the release's latest.yml (SHA-512). Not in development.
const UPDATE_CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
let updater = null;
let updateState = { status: app.isPackaged ? 'idle' : 'dev', current: app.getVersion() };

function setUpdateState(change) {
  updateState = { ...updateState, ...change, current: app.getVersion() };
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app-notice', updateState);
}

function startAppUpdates() {
  if (!app.isPackaged || updater) return;
  try {
    ({ autoUpdater: updater } = require('electron-updater'));
  } catch (e) {
    setUpdateState({ status: 'error', error: 'El actualizador no está disponible' });
    return;
  }
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  updater.allowPrerelease = false;
  updater.logger = null;
  updater.on('checking-for-update', () => setUpdateState({ status: 'checking', error: null }));
  updater.on('update-available', (info) => setUpdateState({ status: 'downloading', version: info.version, percent: 0 }));
  updater.on('update-not-available', () => setUpdateState({ status: 'none', version: null }));
  updater.on('download-progress', (p) => setUpdateState({ status: 'downloading', percent: Math.round(p.percent || 0) }));
  updater.on('update-downloaded', (info) => setUpdateState({ status: 'ready', version: info.version }));
  updater.on('error', (err) => setUpdateState({ status: 'error', error: friendlyUpdateError(err) }));
  const check = () => updater.checkForUpdates().catch(() => {}); // reported through 'error'
  setTimeout(check, 15000); // after the start, which has more important work
  setInterval(check, UPDATE_CHECK_EVERY_MS).unref?.();
}

function friendlyUpdateError(err) {
  const text = String((err && err.message) || err || '');
  if (/ENOTFOUND|ENETUNREACH|ECONNREFUSED|ETIMEDOUT|net::ERR_/i.test(text)) return 'Sin conexión';
  if (/404|latest\.yml/i.test(text)) return 'Todavía no hay versiones publicadas';
  return 'No se pudo comprobar';
}

handleIpc('get-app-update', async (event, check) => {
  if (check === true && updater && !['checking', 'downloading', 'ready'].includes(updateState.status)) {
    setUpdateState({ status: 'checking', error: null });
    updater.checkForUpdates().catch(() => {});
  }
  return updateState;
});

// "Reiniciar y actualizar": the page saves what it has not written yet, then the app
// closes, the installer runs silently and the new version opens
handleIpc('install-app-update', async () => {
  if (!updater || updateState.status !== 'ready') return false;
  isQuitting = true;
  sendPlayerCommand('flush');
  setTimeout(() => updater.quitAndInstall(true, true), CLOSE_FLUSH_TIMEOUT_MS);
  return true;
});

function sendPlayerCommand(command) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('player-command', command);
}

function showMainWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// "&" marks a keyboard shortcut in Windows menus; double it to show it literally
const menuText = (text) => String(text || '').replace(/&/g, '&&');

// Previous / play-pause / next on the window's taskbar thumbnail (Windows)
const thumbIcon = (name) => nativeImage.createFromPath(path.join(__dirname, 'src', 'assets', `thumb-${name}.png`));
function updateThumbar() {
  if (process.platform !== 'win32' || !mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return;
  const { isPlaying } = trayState;
  mainWindow.setThumbarButtons([
    { tooltip: 'Anterior', icon: thumbIcon('prev'), click: () => sendPlayerCommand('prev') },
    { tooltip: isPlaying ? 'Pausar' : 'Reproducir', icon: thumbIcon(isPlaying ? 'pause' : 'play'), click: () => sendPlayerCommand('toggle') },
    { tooltip: 'Siguiente', icon: thumbIcon('next'), click: () => sendPlayerCommand('next') }
  ]);
}

handleIpc('set-close-to-tray', (event, enabled) => {
  closeToTray = !!enabled;
  return closeToTray;
});

function updateTray() {
  updateThumbar();
  if (!tray) return;
  const { title, artist, isPlaying } = trayState;
  const nowPlaying = title ? `${title}${artist ? ' — ' + artist : ''}` : 'Chainsaw Music';
  tray.setToolTip(nowPlaying.slice(0, 120)); // Windows limits tooltips to 127 characters
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: menuText(nowPlaying.slice(0, 60)), enabled: false },
    { type: 'separator' },
    { label: isPlaying ? 'Pausar' : 'Reproducir', click: () => sendPlayerCommand('toggle') },
    { label: 'Siguiente', click: () => sendPlayerCommand('next') },
    { label: 'Anterior', click: () => sendPlayerCommand('prev') },
    { type: 'separator' },
    { label: 'Mostrar Chainsaw Music', click: showMainWindow },
    { label: 'Mini reproductor', type: 'checkbox', checked: miniMode, click: () => sendPlayerCommand('mini') },
    { type: 'separator' },
    { label: 'Salir', click: () => app.quit() }
  ]));
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'src', 'assets', 'tray.png')).resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.on('click', showMainWindow);
  updateTray();
}

ipcMain.on('player-state', (event, state) => {
  if (!isTrustedSender(event)) return;
  trayState = {
    title: String(state?.title || '').slice(0, 200),
    artist: String(state?.artist || '').slice(0, 200),
    isPlaying: !!state?.isPlaying
  };
  updateTray();
});

// Mini player: a small always-on-top window showing only the player bar
handleIpc('set-mini-mode', (event, enabled) => {
  if (!mainWindow) return false;
  if (enabled && !miniMode) {
    wasMaximized = mainWindow.isMaximized();
    if (wasMaximized) mainWindow.unmaximize();
    normalBounds = mainWindow.getBounds();
    mainWindow.setMinimumSize(380, 120);
    mainWindow.setSize(480, 128);
    mainWindow.setAlwaysOnTop(true, 'floating');
    mainWindow.setResizable(false);
  } else if (!enabled && miniMode) {
    mainWindow.setResizable(true);
    mainWindow.setAlwaysOnTop(false);
    mainWindow.setMinimumSize(980, 650);
    if (normalBounds) mainWindow.setBounds(normalBounds);
    if (wasMaximized) mainWindow.maximize();
  }
  miniMode = !!enabled;
  updateTray();
  return miniMode;
});

handleIpc('toggle-fullscreen', (event, enabled) => {
  if (!mainWindow) return false;
  mainWindow.setFullScreen(typeof enabled === 'boolean' ? enabled : !mainWindow.isFullScreen());
  return mainWindow.isFullScreen();
});

// ── yt-dlp updates ──────────────────────────────────────────────
// YouTube changes often and old yt-dlp versions stop finding the audio, so the
// app can update it with pip (into the same place it is installed).
function runPython(args, timeoutMs) {
  return new Promise((resolve) => {
    execPython(args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

async function ytDlpVersion() {
  const r = await runPython(['-c', 'import yt_dlp; print(yt_dlp.version.__version__)'], 30000);
  return r.err ? null : r.stdout.trim();
}

handleIpc('get-ytdlp-version', () => ytDlpVersion());

handleIpc('update-ytdlp', async () => {
  const before = await ytDlpVersion();
  const where = await runPython(['-c', 'import os, site, yt_dlp; print(os.path.dirname(yt_dlp.__file__).lower().startswith(site.getusersitepackages().lower()))'], 30000);
  const userSite = where.err || where.stdout.trim() === 'True';
  const r = await runPython(['-m', 'pip', 'install', '--upgrade', '--disable-pip-version-check', ...(userSite ? ['--user'] : []), 'yt-dlp'], 180000);
  if (r.err) {
    const detail = r.stderr.trim().split(/\r?\n/).filter(Boolean).pop() || r.err.message;
    throw new Error(`pip no pudo actualizar yt-dlp: ${detail}`);
  }
  // The resolver keeps the old version loaded: restart it (it starts again on the next request)
  if (streamResolverProcess) {
    try { streamResolverProcess.kill(); } catch (e) {}
  }
  streamCache.clear();
  const after = await ytDlpVersion();
  return { before, after, updated: !!after && before !== after };
});

// ── Library export / import ─────────────────────────────────────
handleIpc('export-library', async (event, library) => {
  const date = new Date().toISOString().slice(0, 10);
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Exportar biblioteca',
    defaultPath: path.join(app.getPath('documents'), `chainsaw-music-biblioteca-${date}.json`),
    filters: [{ name: 'Biblioteca de Chainsaw Music', extensions: ['json'] }]
  });
  if (result.canceled || !result.filePath) return null;
  const file = { app: 'chainsaw-music', version: 1, exportedAt: new Date().toISOString(), library };
  await fs.promises.writeFile(result.filePath, JSON.stringify(file, null, 2), 'utf8');
  return result.filePath;
});

// Reads a library file; the renderer validates and merges its contents
handleIpc('import-library', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Importar biblioteca',
    properties: ['openFile'],
    filters: [{ name: 'Biblioteca de Chainsaw Music', extensions: ['json'] }]
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const stats = await fs.promises.stat(result.filePaths[0]);
  if (stats.size > 50 * 1024 * 1024) throw new Error('El archivo es demasiado grande');
  let parsed;
  try {
    parsed = JSON.parse((await fs.promises.readFile(result.filePaths[0], 'utf8')).replace(/^﻿/, ''));
  } catch (e) {
    throw new Error('El archivo está dañado o no es una biblioteca de Chainsaw Music');
  }
  const library = parsed && typeof parsed === 'object' && parsed.library ? parsed.library : parsed;
  if (!library || typeof library !== 'object' || Array.isArray(library)) throw new Error('No es una biblioteca de Chainsaw Music');
  return migrateLocalSongIds(library);
});

// ── Import playlists from other services and from files ─────────
// Public pages and APIs that need no account. Only these hosts are fetched, so a
// pasted link can't make the app request arbitrary (e.g. local network) addresses.
const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
  'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8'
};
const IMPORT_HOSTS = /^(open\.spotify\.com|music\.apple\.com|(www\.)?deezer\.com)$/i;
const MAX_IMPORT_TRACKS = 2000;

const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
const IMPORT_TIMEOUT_MS = 30000;
const DEEZER_API_HOST = /^api\.deezer\.com$/i;

// Downloads one page of a music service. Each redirect is checked before it is
// followed, so a link can never make the app request another host (e.g. one on the
// local network): net.fetch would follow it first and only then show where it went.
function fetchImportText(url, allowedHosts = IMPORT_HOSTS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try { request.abort(); } catch (e) {}
        reject(err);
      } else {
        resolve(value);
      }
    };
    const allowed = (target) => {
      try {
        const u = new URL(target);
        return u.protocol === 'https:' && allowedHosts.test(u.hostname);
      } catch (e) {
        return false;
      }
    };
    if (!allowed(url)) return reject(new Error('El enlace llevó a otra página'));

    const request = net.request({ url, redirect: 'manual' });
    Object.entries(BROWSER_HEADERS).forEach(([name, value]) => request.setHeader(name, value));
    const timer = setTimeout(() => finish(new Error('El servicio tardó demasiado en responder')), IMPORT_TIMEOUT_MS);
    let redirects = 0;

    request.on('redirect', (statusCode, method, redirectUrl) => {
      // Services redirect between their own pages (e.g. Apple Music adds the country)
      if (!allowed(redirectUrl) || ++redirects > 5) return finish(new Error('El enlace llevó a otra página'));
      request.followRedirect();
    });
    request.on('response', (response) => {
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_IMPORT_BYTES) return finish(new Error('La página es demasiado grande'));
        chunks.push(chunk);
      });
      response.on('end', () => {
        if (response.statusCode >= 400) return finish(new Error(`El servicio respondió con el código ${response.statusCode}`));
        finish(null, Buffer.concat(chunks).toString('utf8'));
      });
      response.on('error', (err) => finish(err));
    });
    request.on('error', (err) => finish(err));
    request.end();
  });
}

const fetchImportPage = (url) => fetchImportText(url);

async function fetchDeezerJson(url) {
  return JSON.parse(await fetchImportText(url, DEEZER_API_HOST));
}

// Spotify: the embed page carries the track list (up to 100 songs)
async function readSpotify(url) {
  const m = url.pathname.match(/\/(playlist|album)\/([A-Za-z0-9]{22})/);
  if (!m) throw new Error('El enlace de Spotify debe ser de una playlist o un álbum');
  const html = await fetchImportPage(`https://open.spotify.com/embed/${m[1]}/${m[2]}`);
  const json = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  const entity = json && JSON.parse(json[1])?.props?.pageProps?.state?.data?.entity;
  if (!entity || !Array.isArray(entity.trackList)) throw new Error('Spotify no devolvió la lista (¿es privada?)');
  return {
    service: 'Spotify',
    title: entity.name || entity.title || 'Playlist de Spotify',
    tracks: entity.trackList.map(t => ({ title: t.title, artist: t.subtitle, duration: Math.round((t.duration || 0) / 1000) }))
  };
}

// Apple Music: the public page embeds its data as JSON
async function readAppleMusic(url) {
  if (!/\/(playlist|album)\//.test(url.pathname)) throw new Error('El enlace de Apple Music debe ser de una playlist o un álbum');
  const html = await fetchImportPage(url.href);
  const data = html.match(/<script[^>]*id="serialized-server-data"[^>]*>([\s\S]*?)<\/script>/);
  if (!data) throw new Error('Apple Music no devolvió la lista');
  const tracks = [];
  const seen = new Set();
  (function walk(node, depth) {
    if (!node || typeof node !== 'object' || depth > 14 || tracks.length >= MAX_IMPORT_TRACKS) return;
    if (typeof node.title === 'string' && typeof node.artistName === 'string' && node.duration) {
      const key = node.id || `${node.title}|${node.artistName}`;
      if (!seen.has(key)) {
        seen.add(key);
        tracks.push({ title: node.title, artist: node.artistName, duration: Math.round(Number(node.duration) / 1000) || 0 });
      }
      return;
    }
    for (const value of Object.values(node)) walk(value, depth + 1);
  })(JSON.parse(data[1]), 0);
  const ld = html.match(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/);
  let title = 'Playlist de Apple Music';
  try { title = JSON.parse(ld[1]).name || title; } catch (e) {}
  return { service: 'Apple Music', title, tracks };
}

// Deezer: public API, paged
async function readDeezer(url) {
  const m = url.pathname.match(/\/(playlist|album)\/(\d+)/);
  if (!m) throw new Error('El enlace de Deezer debe ser de una playlist o un álbum');
  const info = await fetchDeezerJson(`https://api.deezer.com/${m[1]}/${m[2]}`);
  if (info.error) throw new Error('Deezer no encontró esa lista (¿es privada?)');
  const tracks = [];
  let page = info.tracks;
  for (let i = 0; page && i < 10 && tracks.length < MAX_IMPORT_TRACKS; i++) {
    (page.data || []).forEach(t => tracks.push({ title: t.title, artist: t.artist?.name || '', album: t.album?.title || '', duration: t.duration || 0 }));
    const next = page.next && new URL(page.next);
    if (!next || next.hostname !== 'api.deezer.com') break;
    page = await fetchDeezerJson(next.href);
  }
  return { service: 'Deezer', title: info.title || 'Playlist de Deezer', tracks };
}

handleIpc('read-external-playlist', async (event, link) => {
  let url;
  try {
    url = new URL(String(link || '').trim());
  } catch (e) {
    throw new Error('Ese enlace no es válido');
  }
  if (url.protocol !== 'https:' || !IMPORT_HOSTS.test(url.hostname)) {
    throw new Error('Solo se aceptan enlaces de Spotify, Apple Music, Deezer o YouTube Music');
  }
  const host = url.hostname.toLowerCase();
  const result = host === 'open.spotify.com' ? await readSpotify(url)
    : host === 'music.apple.com' ? await readAppleMusic(url)
    : await readDeezer(url);
  result.tracks = result.tracks.filter(t => t.title).slice(0, MAX_IMPORT_TRACKS);
  if (result.tracks.length === 0) throw new Error('La lista está vacía o es privada');
  return result;
});

// Local audio files referenced by M3U/XML playlists are added directly (no search)
async function localTrackFor(filePath) {
  try {
    if (!MEDIA_MIME_TYPES[path.extname(filePath).toLowerCase()]) return null;
    const stats = await fs.promises.stat(filePath);
    if (!stats.isFile()) return null;
    approveFile(filePath); // the user imported a playlist that lists this file
    return await extractAudioMetadata(filePath);
  } catch (e) {
    return null;
  }
}

async function parseM3U(text, baseDir) {
  const tracks = [];
  let info = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const comma = line.indexOf(',');
      info = { duration: parseDurationField(line.slice(8, comma > 0 ? comma : undefined)), ...splitArtistTitle(comma > 0 ? line.slice(comma + 1) : '') };
      continue;
    }
    if (line.startsWith('#')) continue;
    let local = null;
    if (!/^[a-z]+:\/\//i.test(line) || line.startsWith('file:')) {
      const filePath = line.startsWith('file:') ? decodeURIComponent(new URL(line).pathname).replace(/^\/([A-Za-z]:)/, '$1') : path.resolve(baseDir, line);
      local = await localTrackFor(filePath);
    }
    const fromName = splitArtistTitle(path.basename(line).replace(/\.[^.]+$/, ''));
    // Files without tags: the playlist's own "Artist - Title" is better than the file name
    if (local && info) {
      if (local.artist === 'Artista Desconocido' && info.artist) local.artist = info.artist;
      if (local.title === path.basename(line).replace(/\.[^.]+$/, '') && info.title) local.title = info.title;
    }
    tracks.push({
      title: info?.title || fromName.title,
      artist: info?.artist || fromName.artist,
      duration: info?.duration || 0,
      local
    });
    info = null;
    if (tracks.length >= MAX_IMPORT_TRACKS) break;
  }
  return { tracks };
}

// iTunes / Apple Music library or playlist export (.xml property list)
async function parseItunesXml(text) {
  const tracksSection = text.match(/<key>Tracks<\/key>\s*<dict>([\s\S]*?)(?:<key>Playlists<\/key>|$)/);
  const byId = {};
  const field = (dict, name) => {
    const m = dict.match(new RegExp(`<key>${name}</key>\\s*<(?:string|integer)>([\\s\\S]*?)</(?:string|integer)>`));
    return m ? decodeXml(m[1]) : '';
  };
  for (const m of (tracksSection ? tracksSection[1] : '').matchAll(/<key>(\d+)<\/key>\s*<dict>([\s\S]*?)<\/dict>/g)) {
    byId[m[1]] = m[2];
  }
  // The exported playlist is the last one with items (a full library export lists several)
  const playlists = [...text.matchAll(/<dict>\s*((?:(?!<dict>)[\s\S])*?)<key>Playlist Items<\/key>\s*<array>([\s\S]*?)<\/array>/g)];
  const chosen = playlists[playlists.length - 1];
  const ids = chosen ? [...chosen[2].matchAll(/<key>Track ID<\/key>\s*<integer>(\d+)<\/integer>/g)].map(m => m[1]) : Object.keys(byId);
  const tracks = [];
  for (const id of ids.slice(0, MAX_IMPORT_TRACKS)) {
    const dict = byId[id];
    if (!dict) continue;
    const location = field(dict, 'Location');
    let local = null;
    if (location.startsWith('file:')) {
      try { local = await localTrackFor(decodeURIComponent(new URL(location).pathname).replace(/^\/([A-Za-z]:)/, '$1')); } catch (e) {}
    }
    tracks.push({ title: field(dict, 'Name'), artist: field(dict, 'Artist'), album: field(dict, 'Album'), duration: parseDurationField(field(dict, 'Total Time')), local });
  }
  return { title: chosen ? field(chosen[1], 'Name') : '', tracks: tracks.filter(t => t.title) };
}

handleIpc('read-playlist-file', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Importar playlist desde un archivo',
    properties: ['openFile'],
    filters: [{ name: 'Playlists (CSV, M3U, TXT, XML)', extensions: ['csv', 'm3u', 'm3u8', 'txt', 'xml'] }]
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const file = result.filePaths[0];
  const stats = await fs.promises.stat(file);
  if (stats.size > 20 * 1024 * 1024) throw new Error('El archivo es demasiado grande (máximo 20 MB)');
  const text = decodeText(await fs.promises.readFile(file));
  const ext = path.extname(file).toLowerCase();
  const parsed = ext === '.m3u' || ext === '.m3u8' ? await parseM3U(text, path.dirname(file))
    : ext === '.xml' ? await parseItunesXml(text)
    : parseDelimited(text);
  const tracks = parsed.tracks.slice(0, MAX_IMPORT_TRACKS);
  if (tracks.length === 0) throw new Error('No se encontraron canciones en el archivo');
  return { service: 'archivo', title: parsed.title || path.basename(file, ext), tracks };
});

// ── Playlist covers ─────────────────────────────────────────────
const coversPath = path.join(userDataPath, 'covers');
const isPlaylistId = (id) => /^pl_[\w-]{1,60}$/.test(String(id));

async function removePlaylistCoverFiles(playlistId) {
  if (!fs.existsSync(coversPath)) return;
  for (const file of await fs.promises.readdir(coversPath)) {
    if (file.startsWith(`${playlistId}.`)) await fs.promises.unlink(path.join(coversPath, file)).catch(() => {});
  }
}

// Copies the chosen image into the app's data folder and returns a URL for it
handleIpc('pick-playlist-cover', async (event, playlistId) => {
  if (!isPlaylistId(playlistId)) throw new Error('Playlist no válida');
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Elige una portada para la playlist',
    properties: ['openFile'],
    filters: [{ name: 'Imágenes', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif'] }]
  });
  if (result.canceled || !result.filePaths[0]) return null;

  const source = result.filePaths[0];
  const stats = await fs.promises.stat(source);
  if (stats.size > 10 * 1024 * 1024) throw new Error('La imagen es demasiado grande (máximo 10 MB)');

  await fs.promises.mkdir(coversPath, { recursive: true });
  await removePlaylistCoverFiles(playlistId);
  const dest = path.join(coversPath, `${playlistId}${path.extname(source).toLowerCase()}`);
  await fs.promises.copyFile(source, dest);
  return playlistCoverUrl(path.basename(dest));
});

handleIpc('remove-playlist-cover', async (event, playlistId) => {
  if (!isPlaylistId(playlistId)) return false;
  await removePlaylistCoverFiles(playlistId);
  return true;
});

// IPC Window Controls
handleIpc('window-minimize', () => {
  if (mainWindow) mainWindow.minimize();
});

handleIpc('window-maximize', () => {
  if (mainWindow) {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
    return mainWindow.isMaximized();
  }
  return false;
});

handleIpc('window-close', () => {
  if (mainWindow) mainWindow.close();
});

handleIpc('window-is-maximized', () => {
  return mainWindow ? mainWindow.isMaximized() : false;
});

function searchMusicWithDaemon(query, filter = 'songs') {
  return new Promise((resolve, reject) => {
    if (!streamResolverProcess) startResolverDaemon();
    const currentId = ++requestId;
    const timeout = setTimeout(() => {
      if (pendingRequests.has(currentId)) {
        pendingRequests.delete(currentId);
        searchMusicWithOneShot(query, filter).then(resolve).catch(reject);
      }
    }, 12000);

    pendingRequests.set(currentId, {
      resolve: (data) => {
        clearTimeout(timeout);
        resolve(data);
      },
      reject: (err) => {
        clearTimeout(timeout);
        reject(err);
      }
    });

    try {
      streamResolverProcess.stdin.write(JSON.stringify({
        id: currentId,
        action: 'search_music',
        query,
        filter
      }) + '\n');
    } catch (e) {
      clearTimeout(timeout);
      pendingRequests.delete(currentId);
      searchMusicWithOneShot(query, filter).then(resolve).catch(reject);
    }
  });
}

function searchMusicWithOneShot(query, filter = 'songs') {
  return new Promise((resolve, reject) => {
    const scriptPath = RESOLVER_SCRIPT;
    execPython([scriptPath, '--search', query, filter], { windowsHide: true, timeout: ONE_SHOT_TIMEOUT_MS }, (err, stdout) => {
      if (err) return reject(err);
      try {
        const jsonLines = stdout.split('\n').map(l => l.trim()).filter(l => l.startsWith('{') && l.endsWith('}'));
        if (jsonLines.length === 0) return reject(new Error('No response from search'));
        const data = JSON.parse(jsonLines[jsonLines.length - 1]);
        resolve(data);
      } catch (e) {
        reject(e);
      }
    });
  });
}

function getAlbumWithDaemon(browseId) {
  return new Promise((resolve, reject) => {
    if (!streamResolverProcess) startResolverDaemon();
    const currentId = ++requestId;
    const timeout = setTimeout(() => {
      if (pendingRequests.has(currentId)) {
        pendingRequests.delete(currentId);
        getAlbumWithOneShot(browseId).then(resolve).catch(reject);
      }
    }, 12000);

    pendingRequests.set(currentId, {
      resolve: (data) => {
        clearTimeout(timeout);
        resolve(data);
      },
      reject: (err) => {
        clearTimeout(timeout);
        reject(err);
      }
    });

    try {
      streamResolverProcess.stdin.write(JSON.stringify({
        id: currentId,
        action: 'get_album',
        browseId
      }) + '\n');
    } catch (e) {
      clearTimeout(timeout);
      pendingRequests.delete(currentId);
      getAlbumWithOneShot(browseId).then(resolve).catch(reject);
    }
  });
}

function getAlbumWithOneShot(browseId) {
  return new Promise((resolve, reject) => {
    const scriptPath = RESOLVER_SCRIPT;
    execPython([scriptPath, '--album', browseId], { windowsHide: true, timeout: ONE_SHOT_TIMEOUT_MS }, (err, stdout) => {
      if (err) return reject(err);
      try {
        const jsonLines = stdout.split('\n').map(l => l.trim()).filter(l => l.startsWith('{') && l.endsWith('}'));
        if (jsonLines.length === 0) return reject(new Error('No response from album'));
        const data = JSON.parse(jsonLines[jsonLines.length - 1]);
        resolve(data);
      } catch (e) {
        reject(e);
      }
    });
  });
}

// Any browsing action of the daemon (artist pages, radio, home, moods, playlists).
// Falls back to a one-shot run only when the daemon does not answer in time.
function daemonCall(action, params = {}, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    if (!streamResolverProcess) startResolverDaemon();
    const currentId = ++requestId;
    const payload = { ...params, id: currentId, action };
    const fallback = () => oneShotCall(payload).then(resolve, reject);
    const timeout = setTimeout(() => {
      if (pendingRequests.has(currentId)) {
        pendingRequests.delete(currentId);
        fallback();
      }
    }, timeoutMs);

    pendingRequests.set(currentId, {
      resolve: (data) => {
        clearTimeout(timeout);
        resolve(data);
      },
      reject: (err) => {
        clearTimeout(timeout);
        reject(err);
      }
    });

    try {
      streamResolverProcess.stdin.write(JSON.stringify(payload) + '\n');
    } catch (e) {
      clearTimeout(timeout);
      pendingRequests.delete(currentId);
      fallback();
    }
  });
}

function oneShotCall(payload) {
  return new Promise((resolve, reject) => {
    const scriptPath = RESOLVER_SCRIPT;
    execPython([scriptPath, '--request', JSON.stringify(payload)], { windowsHide: true, timeout: ONE_SHOT_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err);
      try {
        const jsonLines = stdout.split('\n').map(l => l.trim()).filter(l => l.startsWith('{') && l.endsWith('}'));
        if (jsonLines.length === 0) return reject(new Error('No se recibió respuesta del servicio de música'));
        const data = JSON.parse(jsonLines[jsonLines.length - 1]);
        if (!data || data.error) return reject(new Error(data?.error || 'Operación fallida'));
        resolve(data);
      } catch (e) {
        reject(e);
      }
    });
  });
}

const BROWSE_ACTIONS = new Set(['artist', 'radio', 'home', 'moods', 'mood_playlists', 'playlist', 'suggestions']);
const SEARCH_FILTERS = new Set(['songs', 'albums', 'artists', 'playlists']);
const MAX_QUERY_LENGTH = 300;

const isBrowseId = isOpaqueId;
const isOpaqueParam = isOpaqueId;

function cleanQuery(query) {
  return typeof query === 'string' ? query.trim().slice(0, MAX_QUERY_LENGTH) : '';
}

// Only the fields each action uses reach Python, and each is checked
function browseParams(action, params) {
  const p = params && typeof params === 'object' ? params : {};
  switch (action) {
    case 'radio':
      if (!isVideoId(p.videoId)) throw new Error('Identificador de canción no válido');
      return { videoId: p.videoId };
    case 'artist':
      if (!isBrowseId(p.browseId)) throw new Error('Identificador de artista no válido');
      return { browseId: p.browseId };
    case 'playlist':
      if (!isBrowseId(p.playlistId)) throw new Error('Identificador de playlist no válido');
      return { playlistId: p.playlistId };
    case 'mood_playlists':
      if (!isOpaqueParam(p.params)) throw new Error('Categoría no válida');
      return { params: p.params };
    case 'suggestions':
      return { query: cleanQuery(p.query) };
    default: // home, moods
      return {};
  }
}

handleIpc('music-api', async (event, action, params) => {
  if (!BROWSE_ACTIONS.has(action)) throw new Error(`Acción no permitida: ${action}`);
  return daemonCall(action, browseParams(action, params));
});

// IPC Search Official Music, Albums & Artists
handleIpc('search-music', async (event, request) => {
  const filter = SEARCH_FILTERS.has(request && request.filter) ? request.filter : 'songs';
  const query = cleanQuery(request && request.query);
  if (!query) return { [filter]: [] };
  try {
    return await searchMusicWithDaemon(query, filter);
  } catch (e) {
    return { [filter]: [], error: e.message };
  }
});

handleIpc('get-album', async (event, browseId) => {
  if (!isBrowseId(browseId)) throw new Error('Identificador de álbum no válido');
  return await getAlbumWithDaemon(browseId);
});

// IPC Online Search fallback
handleIpc('search-online', async (event, query) => {
  const clean = cleanQuery(query);
  if (!clean) return { songs: [] };
  return await searchMusicWithDaemon(clean, 'songs');
});

// IPC Stream URL Resolution
handleIpc('resolve-stream', async (event, videoId) => {
  if (!isVideoId(videoId)) throw new Error('Identificador de canción no válido');
  return getCachedStream(videoId) || await resolveStream(videoId);
});

// IPC Pre-cache upcoming song in queue
// A link that failed, or every link (null) after changing networks: YouTube's links only
// work on the connection they were asked from
handleIpc('forget-stream', (event, videoId) => {
  if (videoId === null) streamCache.clear();
  else streamCache.delete(videoId);
  return true;
});

handleIpc('prefetch-stream', async (event, videoId) => {
  if (!isVideoId(videoId) || getCachedStream(videoId)) return;
  resolveStream(videoId).catch(() => {});
});

// IPC Offline Downloads
handleIpc('download-song', async (event, song) => {
  if (!isVideoId(song && (song.videoId || song.id))) throw new Error('Identificador de canción no válido');
  return await downloadTrack(song);
});

handleIpc('open-downloads-folder', async () => {
  ensureStorage();
  await shell.openPath(downloadsPath);
  return downloadsPath;
});

handleIpc('delete-downloaded-song', async (event, filePath) => {
  try {
    // Only allow deleting files inside the downloads folder
    if (typeof filePath !== 'string' || !filePath) return false;
    const resolved = path.resolve(filePath);
    const rel = path.relative(downloadsPath, resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      console.warn('Refused to delete file outside downloads folder:', resolved);
      return false;
    }
    if (!fs.existsSync(resolved)) return true; // Already gone
    if (fs.statSync(resolved).isFile()) {
      await fs.promises.unlink(resolved);
      return true;
    }
  } catch (err) {
    console.error('Error deleting downloaded file:', err);
  }
  return false;
});

// IPC Local Folder Dialog
handleIpc('select-folder-dialog', async () => {
  if (!mainWindow) return null;
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
    title: 'Selecciona una carpeta con música'
  });
  if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
    return null;
  }
  approveFolder(result.filePaths[0]);
  return result.filePaths[0];
});

// IPC Scan Local Folder: only folders the user picked (now or in an earlier session)
// Files and folders dropped on the window. Audio files are approved and returned as
// songs; a folder is only added after the user confirms it in a dialog of this process
// (the page alone can't widen what may be read).
handleIpc('add-dropped-paths', async (event, paths) => {
  const result = { songs: [], folders: [] };
  if (!Array.isArray(paths)) return result;
  for (const p of paths.slice(0, 500)) {
    if (typeof p !== 'string' || !p || !path.isAbsolute(p)) continue;
    const stats = await fs.promises.stat(p).catch(() => null);
    if (!stats) continue;
    if (stats.isDirectory()) {
      const answer = await dialog.showMessageBox(mainWindow, {
        type: 'question',
        buttons: ['Añadir carpeta', 'Cancelar'],
        defaultId: 0,
        cancelId: 1,
        title: 'Añadir carpeta de música',
        message: `¿Añadir la carpeta "${path.basename(p) || p}" a tu música local?`,
        detail: p
      });
      if (answer.response === 0) {
        approveFolder(p);
        result.folders.push(p);
      }
    } else if (stats.isFile() && MEDIA_MIME_TYPES[path.extname(p).toLowerCase()]) {
      approveFile(p);
      result.songs.push(await extractAudioMetadata(p, stats));
    }
  }
  return result;
});

// A folder the user removed from the local library: its files may no longer be served
handleIpc('forget-folder', async (event, folderPath) => {
  if (typeof folderPath !== 'string' || !folderPath) return false;
  const root = normalizePath(folderPath);
  if (!approvedFolders.delete(root)) return false;
  scheduleApprovalsSave();
  const cache = loadScanCache();
  let changed = false;
  for (const key of Object.keys(cache.files)) {
    if (isInsideFolder(key, root)) {
      delete cache.files[key];
      changed = true;
    }
  }
  if (changed) saveScanCacheSoon();
  return true;
});

handleIpc('scan-folder', async (event, folderPath) => {
  if (typeof folderPath !== 'string' || !approvedFolders.has(normalizePath(folderPath))) return [];
  return scanFolderSongs(folderPath);
});

// IPC Persistent Storage (Playlists, Favorites, Downloads, History, Settings)
handleIpc('load-user-data', async () => {
  let result = {
    favorites: [],
    downloads: [],
    playlists: [],
    history: [],
    scannedFolders: [],
    settings: {
      volume: 0.85,
      equalizerPreset: 'Plano',
      equalizerGains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      theme: 'dark'
    }
  };

  try {
    const saved = await readLibraryFile();
    if (saved) {
      result = { ...result, ...migrateLocalSongIds(sanitizeLibrary(saved)) };
      result.playlists.forEach(p => { if (p.cover) p.cover = migratePlaylistCoverUrl(p.cover, coversPath); });
      // Forget downloads whose file was removed outside the app
      result.downloads = result.downloads.filter(d => !d.path || fs.existsSync(d.path));
    }

    // First start with the approvals file: the folders and local songs already in the
    // library were added by the user in earlier versions, so they are approved once.
    // From then on only the folder dialog and imported playlists approve files.
    if (!approvalsTrusted && saved) {
      (Array.isArray(result.scannedFolders) ? result.scannedFolders : []).forEach(approveFolder);
      const songLists = [result.favorites, result.history, result.downloads,
        ...(Array.isArray(result.playlists) ? result.playlists.map(p => p && p.songs) : []),
        result.stats && result.stats.songs ? Object.values(result.stats.songs) : []];
      songLists.forEach(list => (Array.isArray(list) ? list : []).forEach(s => s && s.isLocal && approveFile(s.path)));
    }
    if (!approvalsTrusted) {
      approvalsTrusted = true;
      saveApprovalsNow();
    }

    // Auto-detect any downloaded audio files on disk (skips .part and other non-audio files)
    if (fs.existsSync(downloadsPath)) {
      const dlFiles = await fs.promises.readdir(downloadsPath);
      for (const file of dlFiles) {
        if (!MEDIA_MIME_TYPES[path.extname(file).toLowerCase()]) continue;
        const fullPath = path.join(downloadsPath, file);
        const alreadyTracked = result.downloads.some(d => d.path === fullPath || d.filePath === fullPath);
        if (!alreadyTracked && fs.statSync(fullPath).isFile()) {
          try {
            const meta = await extractAudioMetadata(fullPath);
            result.downloads.push({
              ...meta,
              isDownloaded: true,
              path: fullPath,
              filePath: fullPath
            });
          } catch (e) {}
        }
      }
    }

    libraryUnread = false;
    return result;
  } catch (err) {
    // Not "no library yet": there is one that could not be read. An empty one must never
    // be saved over it, so nothing is written until a later start reads it.
    console.error('Error loading library data:', err);
    libraryUnread = true;
    return { ...result, loadError: 'No se pudo leer tu biblioteca. No se ha borrado nada: cierra la app y vuelve a abrirla. Lo que cambies ahora no se guardará.' };
  }
});

// True when there is a library that could not be read: nothing is saved over it
let libraryUnread = false;

// On Windows an antivirus, a sync client or a backup can hold a file for a moment
async function retryBusy(action) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await action();
    } catch (err) {
      if (attempt >= 10 || !['EBUSY', 'EPERM', 'EACCES', 'EMFILE'].includes(err.code)) throw err;
      await new Promise(r => setTimeout(r, 50 * attempt));
    }
  }
}

// Reads the library, falling back to the previous version and then to the dated copies.
// A damaged library is kept aside so the next save does not silently replace it. Throws
// when a file exists but can't be read: that is not the same as a damaged one.
async function readLibraryFile() {
  const copies = await libraryCopies();
  for (const file of [libraryDataFile, libraryBackupFile, ...copies]) {
    let text;
    try {
      text = await retryBusy(() => fs.promises.readFile(file, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    try {
      // Tolerate a UTF-8 byte order mark (added by some editors)
      const data = JSON.parse(text.replace(/^\uFEFF/, ''));
      if (!isObject(data)) throw new Error('not a library');
      await keepLibraryCopy(data, text, copies);
      return data;
    } catch (err) {
      console.error('Unreadable library file:', file, err.message);
      if (file === libraryDataFile) {
        // Moved aside: the next save would otherwise copy it over the good backup
        await fs.promises.rename(libraryDataFile, `${libraryDataFile}.corrupt-${Date.now()}`).catch(() => {});
      }
    }
  }
  return null;
}

// ── Dated copies of the library ─────────────────────────────────
// One per day and per app version, made at startup before anything is saved, so an update
// or a mistake can always be undone. The last LIBRARY_COPIES are kept.
const libraryCopiesPath = path.join(userDataPath, 'library-copies');
const LIBRARY_COPIES = 10;

async function libraryCopies() {
  const names = await fs.promises.readdir(libraryCopiesPath).catch(() => []);
  return names.filter(n => /^\d{4}-\d{2}-\d{2}-v[\w.-]+\.json$/.test(n))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true })).map(n => path.join(libraryCopiesPath, n));
}

async function keepLibraryCopy(data, text, existing) {
  if (!hasContent(data)) return;
  const file = path.join(libraryCopiesPath, `${new Date().toISOString().slice(0, 10)}-v${app.getVersion()}.json`);
  if (existing.includes(file)) return;
  try {
    await fs.promises.mkdir(libraryCopiesPath, { recursive: true });
    await fs.promises.writeFile(file + '.tmp', text, 'utf8');
    await fs.promises.rename(file + '.tmp', file);
    for (const old of [file, ...existing].slice(LIBRARY_COPIES)) await fs.promises.unlink(old).catch(() => {});
  } catch (err) {
    console.warn('Could not keep a library copy:', err.message);
  }
}

// Write to a temp file and rename over the library, keeping the previous version as .bak.
// The data is flushed to disk before the rename, so a power cut can't leave an empty file.
async function writeLibraryFile(json) {
  const tmpFile = libraryDataFile + '.tmp';
  const handle = await fs.promises.open(tmpFile, 'w');
  try {
    await handle.writeFile(json, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (fs.existsSync(libraryDataFile)) {
    // The copy is a second safety net: failing to make it must not lose the new data
    await retryBusy(() => fs.promises.copyFile(libraryDataFile, libraryBackupFile))
      .catch(err => console.warn('Could not update the library backup:', err.message));
  }
  await retryBusy(() => fs.promises.rename(tmpFile, libraryDataFile));
}

// Saves are coalesced: at most one write runs at a time and only the latest data is written
let pendingLibraryJson = null;
let libraryWriteInFlight = null;

handleIpc('save-user-data', async (event, data) => {
  const closeFlush = closeFlushDone; // a save requested after the window began closing
  if (libraryUnread) {
    if (closeFlush) closeFlush();
    return false;
  }
  pendingLibraryJson = JSON.stringify(data); // compact: written often
  if (!libraryWriteInFlight) {
    libraryWriteInFlight = (async () => {
      while (pendingLibraryJson !== null) {
        const json = pendingLibraryJson;
        pendingLibraryJson = null;
        await writeLibraryFile(json);
      }
    })().finally(() => {
      libraryWriteInFlight = null;
    });
  }
  try {
    await libraryWriteInFlight;
    return true;
  } catch (err) {
    console.error('Error saving library data:', err);
    return false;
  } finally {
    if (closeFlush && closeFlush === closeFlushDone) closeFlushDone();
  }
});
