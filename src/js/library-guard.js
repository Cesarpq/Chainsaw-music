// Repairs a saved library before the app uses it. One bad entry (a crash while saving, a
// file edited by hand, a version with another format) used to stop the whole start-up.
// Only what can't be used is dropped or replaced; unknown fields are kept, so a library
// written by a newer version survives. Shared by the page (both platforms), main.js and
// the tests (test/library-guard.test.js).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ChainsawLibraryGuard = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
  const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  const listOf = (v) => (Array.isArray(v) ? v : []);

  function fixSong(s) {
    if (!isObject(s)) return null;
    const song = { ...s };
    for (const key of ['id', 'videoId', 'path', 'filePath']) {
      if (typeof song[key] === 'number') song[key] = String(song[key]);
      else if (song[key] !== undefined && typeof song[key] !== 'string') delete song[key];
    }
    if (!song.id && !song.videoId && !song.path && !song.filePath) return null;
    if (!song.id && song.videoId) song.id = song.videoId;
    if (typeof song.title !== 'string' || !song.title) song.title = song.title ? String(song.title) : 'Canción sin título';
    for (const key of ['artist', 'album', 'thumbnail', 'cover']) {
      if (song[key] !== undefined && song[key] !== null && typeof song[key] !== 'string') song[key] = null;
    }
    if (song.duration !== undefined && !Number.isFinite(song.duration)) song.duration = Number(song.duration) || 0;
    return song;
  }
  const fixSongs = (v) => listOf(v).map(fixSong).filter(Boolean);

  const number = (v, min, max) => {
    const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
    return typeof n === 'number' && Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : undefined;
  };
  const fixGains = (v) => (Array.isArray(v) && v.length === 10 ? v.map(g => number(g, -12, 12) || 0) : null);

  // Only the settings that need a certain type: a wrong one is removed (its default applies)
  function fixSettings(value) {
    const s = isObject(value) ? { ...value } : {};
    const ranges = { volume: [0, 1], crossfadeSeconds: [0, 6], customSpeed: [0.25, 3], reverbWetness: [0, 1] };
    for (const [key, [min, max]] of Object.entries(ranges)) {
      if (s[key] === undefined) continue;
      const n = number(s[key], min, max);
      if (n === undefined) delete s[key]; else s[key] = n;
    }
    if (s.equalizerGains !== undefined) {
      const gains = fixGains(s.equalizerGains);
      if (gains) s.equalizerGains = gains; else delete s.equalizerGains;
    }
    for (const key of ['theme', 'effectPreset', 'repeatMode']) {
      if (s[key] !== undefined && typeof s[key] !== 'string') delete s[key];
    }
    if (s.customEqPresets !== undefined) {
      s.customEqPresets = listOf(s.customEqPresets)
        .filter(p => isObject(p) && typeof p.name === 'string' && p.name && fixGains(p.gains))
        .map(p => ({ ...p, gains: fixGains(p.gains) }));
    }
    return s;
  }

  const entries = (v) => (isObject(v) ? Object.entries(v) : []).filter(([k]) => !UNSAFE_KEYS.has(k));
  const counts = (v) => Object.fromEntries(entries(v).map(([k, n]) => [k, number(n, 0, 1e9)]).filter(([, n]) => n > 0));

  function fixStats(value) {
    const stats = isObject(value) ? { ...value } : {};
    stats.months = Object.fromEntries(entries(stats.months)
      .filter(([k, b]) => /^\d{4}-\d{2}$/.test(k) && isObject(b))
      .map(([k, b]) => [k, { ...b, seconds: number(b.seconds, 0, 1e9) || 0, plays: counts(b.plays), artists: counts(b.artists) }]));
    stats.songs = Object.fromEntries(entries(stats.songs).map(([k, s]) => [k, fixSong(isObject(s) ? { id: k, ...s } : s)]).filter(([, s]) => s));
    stats.artists = Object.fromEntries(entries(stats.artists).filter(([, a]) => isObject(a) && typeof a.name === 'string' && a.name));
    return stats;
  }

  function sanitizeLibrary(value) {
    const data = isObject(value) ? { ...value } : {};
    data.favorites = fixSongs(data.favorites);
    data.downloads = fixSongs(data.downloads);
    data.history = fixSongs(data.history);
    const ids = new Set();
    data.playlists = listOf(data.playlists).filter(isObject).map((p, i) => {
      let id = typeof p.id === 'string' && p.id ? p.id : `pl_rec_${i}`;
      while (ids.has(id)) id += '_2'; // two playlists with one id would open the same one
      ids.add(id);
      return {
        ...p,
        id,
        name: typeof p.name === 'string' && p.name ? p.name : 'Playlist sin nombre',
        cover: typeof p.cover === 'string' ? p.cover : null,
        songs: fixSongs(p.songs)
      };
    });
    data.scannedFolders = listOf(data.scannedFolders).filter(f => typeof f === 'string' && f);
    data.searchHistory = listOf(data.searchHistory).filter(q => typeof q === 'string' && q);
    data.settings = fixSettings(data.settings);
    if (data.stats !== undefined) data.stats = fixStats(data.stats);
    if (data.playback !== undefined && data.playback !== null) {
      const pb = data.playback;
      if (!isObject(pb) || !Array.isArray(pb.queue) || !pb.queue.every(s => fixSong(s))) data.playback = null;
      else data.playback = { ...pb, queue: pb.queue.map(fixSong) };
    }
    return data;
  }

  // Worth keeping a copy of: a library that lost everything must not push out good copies
  const hasContent = (d) => isObject(d) && ['favorites', 'downloads', 'playlists', 'history']
    .some(k => Array.isArray(d[k]) && d[k].length > 0);

  return { sanitizeLibrary, hasContent, isObject };
});
