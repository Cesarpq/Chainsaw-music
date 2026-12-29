/**
 * Chainsaw Music for Android: window.chainsawAPI on top of the native ChainsawPlugin.
 * It replaces the desktop app's preload.js + main.js, with the same functions and
 * answers, so app.js, audio.js and the rest of the page run unchanged.
 * Loaded before audio.js (see mobile/scripts/build-web.js).
 */
(() => {
  'use strict';

  const cap = window.Capacitor;
  if (!cap || typeof cap.nativePromise !== 'function') {
    console.error('Chainsaw Music: Capacitor no está disponible');
    return;
  }

  const native = (method, options) => cap.nativePromise('Chainsaw', method, options || {});
  const listen = (event, callback) => {
    if (typeof callback !== 'function') return () => {};
    const handle = cap.addListener('Chainsaw', event, (data) => callback(data || {}));
    return () => handle.remove();
  };
  const music = (request) => native('music', { request });

  // ── Input checks (same rules as main.js) ─────────────────────────
  const isVideoId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id);
  const isOpaqueId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 512 &&
    !/[\s\u0000-\u001f\u007f]/.test(id) && !id.startsWith('-');
  const SEARCH_FILTERS = new Set(['songs', 'albums', 'artists', 'playlists']);
  const cleanQuery = (q) => (typeof q === 'string' ? q.trim().slice(0, 300) : '');

  // ── Media URLs (the desktop chainsaw-media:// protocol) ──────────
  // Served by ChainsawWebViewClient under the page's own origin. There is no 'remote'
  // route: on Android the music plays natively (native-audio.js), not in the page.
  const MEDIA_ROUTES = { local: ['local', 'p'], cover: ['cover', 'u'], 'local-cover': ['local-cover', 'p'] };
  function mediaUrl(kind, value) {
    const route = MEDIA_ROUTES[kind];
    if (!route) return null;
    return `${location.origin}/_chainsaw/${route[0]}?${route[1]}=${encodeURIComponent(value)}`;
  }

  // ── Stream resolution: 45-minute cache, one extraction per song ──
  const STREAM_TTL = 45 * 60 * 1000;
  const streamCache = new Map();
  const inFlight = new Map();

  function cachedStream(videoId) {
    const hit = streamCache.get(videoId);
    if (!hit) return null;
    if (hit.expiresAt > Date.now()) return hit;
    streamCache.delete(videoId);
    return null;
  }

  // YouTube's links only work on the connection they were asked from: going from Wi-Fi to
  // mobile data (or back) makes every saved link useless
  function forgetStream(videoId) {
    if (videoId) streamCache.delete(videoId);
    else streamCache.clear();
  }
  let networkType = navigator.connection && navigator.connection.type;
  navigator.connection?.addEventListener?.('change', () => {
    const type = navigator.connection.type;
    if (type !== networkType) forgetStream();
    networkType = type;
  });

  function resolveStream(videoId) {
    const hit = cachedStream(videoId);
    if (hit) return Promise.resolve(hit);
    if (inFlight.has(videoId)) return inFlight.get(videoId);
    const promise = music({ action: 'resolve', videoId })
      .then((data) => {
        if (!data || !data.url) throw new Error('No se pudo obtener el audio');
        const now = Date.now();
        for (const [id, entry] of streamCache) if (entry.expiresAt <= now) streamCache.delete(id);
        const entry = { ...data, expiresAt: now + STREAM_TTL };
        streamCache.set(videoId, entry);
        return entry;
      })
      .finally(() => inFlight.delete(videoId));
    inFlight.set(videoId, promise);
    return promise;
  }

  // ── Browse actions ───────────────────────────────────────────────
  function browse(action, params) {
    const p = params && typeof params === 'object' ? params : {};
    switch (action) {
      case 'radio':
        if (!isVideoId(p.videoId)) return Promise.reject(new Error('Identificador de canción no válido'));
        return music({ action, videoId: p.videoId });
      case 'artist':
        if (!isOpaqueId(p.browseId)) return Promise.reject(new Error('Identificador de artista no válido'));
        return music({ action, browseId: p.browseId });
      case 'playlist':
        if (!isOpaqueId(p.playlistId)) return Promise.reject(new Error('Identificador de playlist no válido'));
        return music({ action, playlistId: p.playlistId });
      case 'mood_playlists':
        if (!isOpaqueId(p.params)) return Promise.reject(new Error('Categoría no válida'));
        return music({ action, params: p.params });
      case 'suggestions':
        return music({ action, query: cleanQuery(p.query) });
      default:
        return music({ action });
    }
  }

  async function searchMusic(query, filter) {
    const f = SEARCH_FILTERS.has(filter) ? filter : 'songs';
    const q = cleanQuery(query);
    if (!q) return { [f]: [] };
    try {
      return await music({ action: 'search_music', query: q, filter: f });
    } catch (e) {
      return { [f]: [], error: e.message };
    }
  }

  // ── Library ──────────────────────────────────────────────────────
  const AUDIO_EXT = /\.(mp3|flac|wav|m4a|mp4|ogg|aac|opus|webm)$/i;

  function defaultLibrary() {
    return {
      favorites: [],
      downloads: [],
      playlists: [],
      history: [],
      scannedFolders: [],
      settings: { volume: 0.85, equalizerPreset: 'Plano', equalizerGains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], theme: 'dark' }
    };
  }

  async function describeAudio(paths) {
    const songs = [];
    for (let i = 0; i < paths.length; i += 40) {
      const res = await native('describeAudio', { paths: paths.slice(i, i + 40) });
      songs.push(...((res && res.songs) || []));
    }
    return songs;
  }

  async function loadUserData() {
    let result = defaultLibrary();
    try {
      const res = await native('loadLibrary');
      if (res && res.text) {
        const saved = JSON.parse(res.text);
        if (saved && typeof saved === 'object' && !Array.isArray(saved)) result = { ...result, ...window.ChainsawLibraryGuard.sanitizeLibrary(saved) };
      }
      if (!Array.isArray(result.downloads)) result.downloads = [];

      // Forget downloads whose file is gone; add files that are in the folder but not listed
      const dir = (res && res.downloadsDir) || '';
      const onDisk = new Set((res && res.downloads) || []);
      result.downloads = result.downloads.filter((d) => {
        const p = d && (d.path || d.filePath);
        return !p || !dir || !p.startsWith(dir) || onDisk.has(p);
      });
      const tracked = new Set(result.downloads.map((d) => d.path || d.filePath));
      const untracked = [...onDisk].filter((p) => !tracked.has(p));
      if (untracked.length) {
        (await describeAudio(untracked)).forEach((meta) => {
          result.downloads.push({ ...meta, isDownloaded: true, path: meta.path, filePath: meta.path });
        });
      }
      return result;
    } catch (err) {
      // There is a library that could not be read: nothing is saved over it
      console.error('Error loading library data:', err);
      return { ...result, loadError: 'No se pudo leer tu biblioteca. No se ha borrado nada: cierra la app y vuelve a abrirla. Lo que cambies ahora no se guardará.' };
    }
  }

  // ── App updates ──────────────────────────────────────────────────
  // Looked for once when the app starts (at most every 12 hours) and when asked
  const UPDATE_CHECK_KEY = 'chainsaw.appUpdateCheckedAt';
  const updateListeners = new Set();
  let updateState = { status: 'idle' };
  let updateCheck = null;

  function setUpdateState(state) {
    updateState = state;
    updateListeners.forEach((cb) => { try { cb(state); } catch (e) { /* the page's problem */ } });
  }

  function appUpdate(check) {
    if (!check) return Promise.resolve(updateState);
    if (updateCheck) return updateCheck;
    setUpdateState({ ...updateState, status: 'checking' });
    updateCheck = native('checkAppUpdate')
      .then((r) => {
        try { localStorage.setItem(UPDATE_CHECK_KEY, String(Date.now())); } catch (e) { /* private mode */ }
        if (r && r.error) return { status: 'error', error: r.error, current: r.current };
        if (r && r.none) return { status: 'none', current: r.current };
        return { status: r && r.newer ? 'available' : 'none', version: r && r.version, current: r && r.current };
      })
      .catch(() => ({ status: 'error', error: 'No se pudo comprobar' }))
      .then((state) => { setUpdateState(state); return state; })
      .finally(() => { updateCheck = null; });
    return updateCheck;
  }

  setTimeout(() => {
    let last = 0;
    try { last = Number(localStorage.getItem(UPDATE_CHECK_KEY)) || 0; } catch (e) { /* private mode */ }
    if (Date.now() - last > 12 * 60 * 60 * 1000) appUpdate(true);
  }, 20000);
  // The installed version shows at once, without asking GitHub
  native('appVersion').then((r) => {
    if (r && r.version && updateState.status === 'idle') setUpdateState({ status: 'idle', current: r.version });
  }).catch(() => {});

  // Saves are coalesced: one write at a time, only the latest data
  let pendingLibrary = null;
  let libraryWrite = null;
  async function saveUserData(data) {
    pendingLibrary = JSON.stringify(data); // compact: written often
    if (!libraryWrite) {
      libraryWrite = (async () => {
        while (pendingLibrary !== null) {
          const text = pendingLibrary;
          pendingLibrary = null;
          await native('saveLibrary', { text });
        }
      })().finally(() => { libraryWrite = null; });
    }
    try {
      await libraryWrite;
      return true;
    } catch (err) {
      console.error('Error saving library data:', err);
      return false;
    }
  }

  async function exportLibrary(library) {
    const date = new Date().toISOString().slice(0, 10);
    const file = { app: 'chainsaw-music', version: 1, exportedAt: new Date().toISOString(), library };
    const res = await native('saveTextFile', { fileName: `chainsaw-music-biblioteca-${date}.json`, text: JSON.stringify(file, null, 2) });
    return (res && res.name) || null;
  }

  async function importLibrary() {
    const res = await native('pickTextFile', { maxBytes: 50 * 1024 * 1024 });
    if (!res || typeof res.text !== 'string') return null;
    let parsed;
    try {
      parsed = JSON.parse(res.text);
    } catch (e) {
      throw new Error('El archivo está dañado o no es una biblioteca de Chainsaw Music');
    }
    const library = parsed && typeof parsed === 'object' && parsed.library ? parsed.library : parsed;
    if (!library || typeof library !== 'object' || Array.isArray(library)) throw new Error('No es una biblioteca de Chainsaw Music');
    return library;
  }

  // ── Local music folders ──────────────────────────────────────────
  async function scanFolder(folder) {
    if (typeof folder !== 'string' || !folder.startsWith('content://')) return [];
    const res = await native('listFolderAudio', { uri: folder });
    return describeAudio((res && res.files) || []);
  }

  // ── Playlist import (ported from main.js) ────────────────────────
  const MAX_IMPORT_TRACKS = 2000;
  const IMPORT_HOSTS = /^(open\.spotify\.com|music\.apple\.com|(www\.)?deezer\.com)$/i;

  async function fetchImport(url) {
    const res = await native('fetchImport', { url });
    if (res.status < 200 || res.status >= 300) throw new Error(`El servicio respondió con el código ${res.status}`);
    return res.text || '';
  }

  async function readSpotify(url) {
    const m = url.pathname.match(/\/(playlist|album)\/([A-Za-z0-9]{22})/);
    if (!m) throw new Error('El enlace de Spotify debe ser de una playlist o un álbum');
    const html = await fetchImport(`https://open.spotify.com/embed/${m[1]}/${m[2]}`);
    const json = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
    const entity = json && JSON.parse(json[1])?.props?.pageProps?.state?.data?.entity;
    if (!entity || !Array.isArray(entity.trackList)) throw new Error('Spotify no devolvió la lista (¿es privada?)');
    return {
      service: 'Spotify',
      title: entity.name || entity.title || 'Playlist de Spotify',
      tracks: entity.trackList.map((t) => ({ title: t.title, artist: t.subtitle, duration: Math.round((t.duration || 0) / 1000) }))
    };
  }

  async function readAppleMusic(url) {
    if (!/\/(playlist|album)\//.test(url.pathname)) throw new Error('El enlace de Apple Music debe ser de una playlist o un álbum');
    const html = await fetchImport(url.href);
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

  async function readDeezer(url) {
    const m = url.pathname.match(/\/(playlist|album)\/(\d+)/);
    if (!m) throw new Error('El enlace de Deezer debe ser de una playlist o un álbum');
    const info = JSON.parse(await fetchImport(`https://api.deezer.com/${m[1]}/${m[2]}`));
    if (info.error) throw new Error('Deezer no encontró esa lista (¿es privada?)');
    const tracks = [];
    let page = info.tracks;
    for (let i = 0; page && i < 10 && tracks.length < MAX_IMPORT_TRACKS; i++) {
      (page.data || []).forEach((t) => tracks.push({ title: t.title, artist: t.artist?.name || '', album: t.album?.title || '', duration: t.duration || 0 }));
      const next = page.next && new URL(page.next);
      if (!next || next.hostname !== 'api.deezer.com') break;
      page = JSON.parse(await fetchImport(next.href));
    }
    return { service: 'Deezer', title: info.title || 'Playlist de Deezer', tracks };
  }

  async function readExternalPlaylist(link) {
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
    result.tracks = result.tracks.filter((t) => t.title).slice(0, MAX_IMPORT_TRACKS);
    if (result.tracks.length === 0) throw new Error('La lista está vacía o es privada');
    return result;
  }

  const decodeXml = (s) => String(s || '')
    .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

  function splitArtistTitle(text) {
    const clean = String(text || '').trim();
    const i = clean.indexOf(' - ');
    return i > 0 ? { artist: clean.slice(0, i).trim(), title: clean.slice(i + 3).trim() } : { artist: '', title: clean };
  }

  function parseDurationField(value) {
    const v = String(value || '').trim();
    if (/^\d+(:\d{1,2}){1,2}$/.test(v)) return v.split(':').reduce((acc, p) => acc * 60 + Number(p), 0);
    const n = Number(v);
    if (!isFinite(n) || n <= 0) return 0;
    return n > 10000 ? Math.round(n / 1000) : Math.round(n);
  }

  function parseDelimited(text) {
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    if (lines.length === 0) return { tracks: [] };
    const first = lines[0];
    const delimiter = first.includes('\t') ? '\t' : (first.split(';').length > first.split(',').length ? ';' : ',');
    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;
    const body = lines.join('\n');
    for (let i = 0; i < body.length; i++) {
      const c = body[i];
      if (quoted) {
        if (c === '"' && body[i + 1] === '"') { field += '"'; i++; }
        else if (c === '"') quoted = false;
        else field += c;
      } else if (c === '"' && field === '') {
        quoted = true;
      } else if (c === delimiter) {
        row.push(field); field = '';
      } else if (c === '\n') {
        row.push(field); rows.push(row); row = []; field = '';
      } else {
        field += c;
      }
    }
    row.push(field);
    rows.push(row);

    const header = rows[0].map((h) => h.trim().toLowerCase());
    const col = (re) => header.findIndex((h) => re.test(h));
    const titleCol = col(/^(track name|track|title|name|song|song name|nombre|canci[oó]n|t[ií]tulo)$/);
    const artistCol = col(/^(artist name\(s\)|artist name|artist|artists|artista|artistas|int[eé]rprete)$/);
    const albumCol = col(/^(album name|album|[aá]lbum)$/);
    const durationCol = col(/^(duration \(ms\)|duration|time|duraci[oó]n|length|tiempo)$/);
    if (titleCol < 0) {
      return { tracks: lines.map((l) => splitArtistTitle(l.replace(/^\d+[.)]\s*/, ''))).filter((t) => t.title) };
    }
    return {
      tracks: rows.slice(1).map((r) => ({
        title: (r[titleCol] || '').trim(),
        artist: artistCol >= 0 ? (r[artistCol] || '').split(/;\s*/).join(', ').trim() : '',
        album: albumCol >= 0 ? (r[albumCol] || '').trim() : '',
        duration: durationCol >= 0 ? parseDurationField(r[durationCol]) : 0
      })).filter((t) => t.title)
    };
  }

  // On Android the files an M3U/XML points to are on another device or out of reach:
  // their songs are searched online like any other entry
  const baseName = (p) => String(p).split(/[\\/]/).pop();

  function parseM3U(text) {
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
      let name = line;
      try { if (line.startsWith('file:')) name = decodeURIComponent(new URL(line).pathname); } catch (e) {}
      const fromName = splitArtistTitle(baseName(name).replace(/\.[^.]+$/, ''));
      tracks.push({ title: info?.title || fromName.title, artist: info?.artist || fromName.artist, duration: info?.duration || 0, local: null });
      info = null;
      if (tracks.length >= MAX_IMPORT_TRACKS) break;
    }
    return { tracks };
  }

  function parseItunesXml(text) {
    const tracksSection = text.match(/<key>Tracks<\/key>\s*<dict>([\s\S]*?)(?:<key>Playlists<\/key>|$)/);
    const byId = {};
    const field = (dict, name) => {
      const m = dict.match(new RegExp(`<key>${name}</key>\\s*<(?:string|integer)>([\\s\\S]*?)</(?:string|integer)>`));
      return m ? decodeXml(m[1]) : '';
    };
    for (const m of (tracksSection ? tracksSection[1] : '').matchAll(/<key>(\d+)<\/key>\s*<dict>([\s\S]*?)<\/dict>/g)) {
      byId[m[1]] = m[2];
    }
    const playlists = [...text.matchAll(/<dict>\s*((?:(?!<dict>)[\s\S])*?)<key>Playlist Items<\/key>\s*<array>([\s\S]*?)<\/array>/g)];
    const chosen = playlists[playlists.length - 1];
    const ids = chosen ? [...chosen[2].matchAll(/<key>Track ID<\/key>\s*<integer>(\d+)<\/integer>/g)].map((m) => m[1]) : Object.keys(byId);
    const tracks = [];
    for (const id of ids.slice(0, MAX_IMPORT_TRACKS)) {
      const dict = byId[id];
      if (!dict) continue;
      tracks.push({ title: field(dict, 'Name'), artist: field(dict, 'Artist'), album: field(dict, 'Album'), duration: parseDurationField(field(dict, 'Total Time')), local: null });
    }
    return { title: chosen ? field(chosen[1], 'Name') : '', tracks: tracks.filter((t) => t.title) };
  }

  async function readPlaylistFile() {
    const res = await native('pickTextFile', { maxBytes: 20 * 1024 * 1024 });
    if (!res || typeof res.text !== 'string') return null;
    const name = res.name || 'playlist';
    const ext = (name.match(/\.[^.]+$/) || [''])[0].toLowerCase();
    if (!['.csv', '.m3u', '.m3u8', '.txt', '.xml'].includes(ext)) throw new Error('Elige un archivo CSV, M3U, TXT o XML');
    const parsed = ext === '.m3u' || ext === '.m3u8' ? parseM3U(res.text)
      : ext === '.xml' ? parseItunesXml(res.text)
      : parseDelimited(res.text);
    const tracks = parsed.tracks.slice(0, MAX_IMPORT_TRACKS);
    if (tracks.length === 0) throw new Error('No se encontraron canciones en el archivo');
    return { service: 'archivo', title: parsed.title || name.slice(0, name.length - ext.length), tracks };
  }

  // ── Back button: close what is open, then go back, then leave ────
  function handleBack() {
    const app = window.app;
    if (!app) return native('moveToBack');
    const lyrics = document.getElementById('lyricsOverlay');
    const openModal = document.querySelector('.modal-overlay.active');
    const queue = document.getElementById('queueDrawer');
    const input = document.activeElement;
    if (document.getElementById('songMenu')) {
      app._closeSongMenu();
    } else if (openModal) {
      openModal.classList.remove('active');
      if (openModal.id === 'effectsModal') document.getElementById('btnEffectsToggle')?.classList.remove('active');
    } else if (window.chainsawMobileUI?.handleBack()) {
      // closed the menu drawer or the full player sheet
    } else if (queue && queue.classList.contains('open')) {
      queue.classList.remove('open');
    } else if (lyrics && lyrics.classList.contains('active')) {
      app.toggleLyrics(false);
    } else if (input && ['INPUT', 'TEXTAREA'].includes(input.tagName)) {
      input.blur();
    } else if (Array.isArray(app._detailStack) && app._detailStack.length > 0) {
      app.goBack();
    } else if (app.activeView && app.activeView !== 'home') {
      app.navigateTo('home');
    } else {
      native('moveToBack');
    }
  }
  listen('backButton', handleBack);

  // ── The API (same names as preload.js) ───────────────────────────
  window.chainsawAPI = Object.freeze({
    // Window controls: the system handles the window on Android
    minimize: () => native('moveToBack'),
    maximize: async () => false,
    close: () => native('moveToBack'),
    isMaximized: async () => false,
    onWindowStateChange: () => () => {},

    getResolverError: () => native('getResolverError').then((r) => (r && r.message) || null).catch(() => null),
    onResolverError: (callback) => listen('resolverError', (d) => callback(d.message)),

    searchOnline: (query) => searchMusic(query, 'songs'),
    searchMusic: (query, filter = 'songs') => searchMusic(query, filter),
    getAlbum: (browseId) => (isOpaqueId(browseId)
      ? music({ action: 'get_album', browseId })
      : Promise.reject(new Error('Identificador de álbum no válido'))),
    getArtist: (browseId) => browse('artist', { browseId }),
    getRadio: (videoId) => browse('radio', { videoId }),
    getHome: () => browse('home'),
    getMoods: () => browse('moods'),
    getMoodPlaylists: (params) => browse('mood_playlists', { params }),
    getPlaylist: (playlistId) => browse('playlist', { playlistId }),
    getSuggestions: (query) => browse('suggestions', { query }),

    readExternalPlaylist,
    readPlaylistFile,

    getYtDlpVersion: () => native('ytdlpVersion').then((r) => (r && r.version) || null),
    updateYtDlp: async () => {
      const res = await native('updateYtdlp');
      streamCache.clear();
      return res;
    },

    exportLibrary,
    importLibrary,

    pickPlaylistCover: async (playlistId) => {
      const res = await native('pickPlaylistCover', { playlistId });
      return res && res.path ? `${mediaUrl('local', res.path)}&v=${Date.now()}` : null;
    },
    removePlaylistCover: (playlistId) => native('removePlaylistCover', { playlistId }).then(() => true),

    // Media notification controls come with the playback service
    updatePlayerState: () => {},
    // The service learns that the page got it; otherwise it moves on by itself
    onPlayerCommand: (callback) => listen('playerCommand', (d) => {
      // "Next" or "previous" of a song the player already left (the page was frozen and
      // hears it late) is dropped: the player went on by itself
      const skip = (d.command === 'next' || d.command === 'prev') && Number.isInteger(d.loadId);
      native('playerCommandAck', skip ? { loadId: d.loadId } : {})
        .catch(() => null)
        .then((r) => { if (!(skip && r && r.stale)) callback(d.command); });
    }),
    setMiniMode: async () => false,
    toggleFullscreen: (enabled) => native('setFullscreen', { enabled: !!enabled }).then((r) => !!(r && r.enabled)),

    resolveStream: (videoId) => (isVideoId(videoId)
      ? resolveStream(videoId)
      : Promise.reject(new Error('Identificador de canción no válido'))),
    forgetStream: async (videoId) => { forgetStream(videoId); return true; },
    prefetchStream: async (videoId) => {
      if (isVideoId(videoId)) resolveStream(videoId).catch(() => {});
    },

    downloadSong: (song) => {
      const videoId = song && (song.videoId || song.id);
      if (!isVideoId(videoId)) return Promise.reject(new Error('Identificador de canción no válido'));
      return music({ action: 'download', videoId });
    },
    // The downloads are in the app's private storage: there is no folder to open
    openDownloadsFolder: async () => null,
    deleteDownloadedSong: (filePath) => native('deleteDownload', { path: String(filePath || '') }).then((r) => !!(r && r.deleted)),

    selectFolderDialog: () => native('pickFolder').then((r) => (r && r.uri) || null),
    scanFolder,
    // Text shared with the app from another one ("Compartir"), now or before it started
    onSharedText: (callback) => {
      const stop = listen('sharedText', (d) => d.text && callback(d.text));
      native('takeSharedText').then((r) => { if (r && r.text) callback(r.text); }).catch(() => {});
      return stop;
    },
    forgetFolder: (folder) => (typeof folder === 'string' && folder.startsWith('content://')
      ? native('forgetFolder', { uri: folder }).then(() => true, () => false)
      : Promise.resolve(false)),

    loadUserData,
    saveUserData,

    // Ajustes → Versión de la app: the latest release on GitHub (see AppUpdates.java).
    // { status: 'none' | 'available' | 'checking' | 'error', version, current }
    getAppUpdate: (check) => appUpdate(check === true),
    onAppNotice: (callback) => {
      if (typeof callback !== 'function') return () => {};
      updateListeners.add(callback);
      return () => updateListeners.delete(callback);
    },
    openAppUpdate: () => native('openAppUpdate').catch(() => {}),

    // Android only: lighter streams on mobile data ("Ahorrar datos móviles")
    setDataSaver: (enabled) => native('setDataSaver', { enabled: enabled !== false }).catch(() => {}),

    // Android only: a notification that keeps the app working in the background while
    // downloads or an import run (null ends it)
    setBackgroundTask: (text) => native('backgroundTask', { text: text ? String(text).slice(0, 120) : '' }).catch(() => {}),

    // Android only: where the page loads media from (used by audio.js and visualizer.js)
    mediaUrl
  });
})();
