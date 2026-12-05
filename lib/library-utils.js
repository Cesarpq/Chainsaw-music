'use strict';
// Pure helpers of the desktop main process: no Electron, so they can be tested with
// `npm test` (node --test). main.js imports them.
const path = require('path');
const crypto = require('crypto');
const { fileURLToPath } = require('url');

const normalizePath = (p) => path.resolve(String(p)).toLowerCase();

function isInsideFolder(file, folder) {
  const rel = path.relative(folder, file);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// YouTube video IDs: anything else must never reach yt-dlp, which would treat it as a URL
const isVideoId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id);

function imageType(buf) {
  if (buf[0] === 0xFF && buf[1] === 0xD8) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'image/webp';
  if (buf.slice(0, 3).toString() === 'GIF') return 'image/gif';
  return null;
}

// Images chosen as playlist covers, copied into the app's covers folder. Served here so
// the page needs no file: access (see the Content-Security-Policy in index.html).
const PLAYLIST_COVER_FILE = /^pl_[\w-]{1,60}\.(jpg|jpeg|png|webp|gif)$/i;

const playlistCoverUrl = (fileName) =>
  `chainsaw-media://playlist-cover/?f=${encodeURIComponent(fileName)}&v=${Date.now()}`;

// Covers saved by earlier versions as file:// links to the covers folder
function migratePlaylistCoverUrl(value, coversDir) {
  if (typeof value !== 'string' || !value.startsWith('file:')) return value;
  try {
    const file = fileURLToPath(value.split(/[?#]/)[0]);
    if (normalizePath(path.dirname(file)) !== normalizePath(coversDir)) return null;
    const name = path.basename(file);
    return PLAYLIST_COVER_FILE.test(name) ? playlistCoverUrl(name) : null;
  } catch (e) {
    return null;
  }
}

// Replaces the old data folder at the start of any stored path or file:// URL
function rewriteLegacyPaths(value, pairs) {
  if (typeof value === 'string') {
    for (const [from, to] of pairs) {
      const next = value.charAt(from.length);
      if (value.toLowerCase().startsWith(from.toLowerCase()) && (next === '' || /[\\/?#]/.test(next))) {
        return to + value.slice(from.length);
      }
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(v => rewriteLegacyPaths(v, pairs));
  if (value && typeof value === 'object') {
    // In place: JSON.parse makes '__proto__' an own property, which plain assignment keeps
    for (const key of Object.keys(value)) value[key] = rewriteLegacyPaths(value[key], pairs);
  }
  return value;
}

// IDs of local songs: a hash of the whole path. The former IDs kept only the end of
// the path, so songs with the same file name in different folders could share one.
const localSongId = (filePath) => 'local_' + crypto.createHash('sha1').update(normalizePath(filePath)).digest('hex').slice(0, 16);

const legacyLocalSongId = (filePath) => 'local_' + Buffer.from(filePath).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(-16);

// Gives local songs saved with a former ID their new one, in every list and in the
// listening stats. Done in place; returns the library.
function migrateLocalSongIds(library) {
  if (!library || typeof library !== 'object') return library;
  const isLegacy = (s) => s && typeof s === 'object' && s.isLocal && typeof s.path === 'string' && s.path &&
    typeof s.id === 'string' && s.id === legacyLocalSongId(s.path);
  const fix = (s) => {
    if (isLegacy(s)) s.id = localSongId(s.path);
  };
  const lists = [library.favorites, library.history, library.downloads,
    ...(Array.isArray(library.playlists) ? library.playlists.map(p => p && p.songs) : [])];
  lists.forEach(list => (Array.isArray(list) ? list : []).forEach(fix));

  const stats = library.stats;
  if (stats && typeof stats === 'object' && stats.songs && typeof stats.songs === 'object') {
    const renamed = new Map();
    for (const [oldId, song] of Object.entries(stats.songs)) {
      if (!isLegacy(song) || song.id !== oldId) continue;
      const newId = localSongId(song.path);
      song.id = newId;
      if (!stats.songs[newId]) stats.songs[newId] = song;
      delete stats.songs[oldId];
      renamed.set(oldId, newId);
    }
    if (renamed.size && stats.months && typeof stats.months === 'object') {
      for (const bucket of Object.values(stats.months)) {
        const plays = bucket && bucket.plays;
        if (!plays || typeof plays !== 'object') continue;
        for (const [oldId, newId] of renamed) {
          if (!Object.prototype.hasOwnProperty.call(plays, oldId)) continue;
          plays[newId] = (Number(plays[newId]) || 0) + (Number(plays[oldId]) || 0);
          delete plays[oldId];
        }
      }
    }
  }
  return library;
}

// Runs fn over items with at most `limit` running at once, keeping the order
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Text exported by other apps: UTF-16 (Apple Music .txt) or UTF-8, with or without BOM
function decodeText(buf) {
  if (buf[0] === 0xFF && buf[1] === 0xFE) return buf.slice(2).toString('utf16le');
  if (buf[0] === 0xFE && buf[1] === 0xFF) return Buffer.from(buf.slice(2)).swap16().toString('utf16le');
  return buf.toString('utf8').replace(/^﻿/, '');
}

const decodeXml = (s) => String(s || '')
  .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

// "Artist - Title" (the usual way file names and M3U titles are written)
function splitArtistTitle(text) {
  const clean = String(text || '').trim();
  const i = clean.indexOf(' - ');
  return i > 0 ? { artist: clean.slice(0, i).trim(), title: clean.slice(i + 3).trim() } : { artist: '', title: clean };
}

// Duration as seconds from "245", "245000" (ms) or "4:05"
function parseDurationField(value) {
  const v = String(value || '').trim();
  if (/^\d+(:\d{1,2}){1,2}$/.test(v)) return v.split(':').reduce((acc, p) => acc * 60 + Number(p), 0);
  const n = Number(v);
  if (!isFinite(n) || n <= 0) return 0;
  return n > 10000 ? Math.round(n / 1000) : Math.round(n);
}

// CSV (Exportify, TuneMyMusic, Soundiiz…), tab-separated TXT (Apple Music / iTunes) or
// plain "Artist - Title" lines
function parseDelimited(text) {
  const lines = text.split(/\r?\n/).filter(l => l.trim());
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

  const header = rows[0].map(h => h.trim().toLowerCase());
  const col = (re) => header.findIndex(h => re.test(h));
  const titleCol = col(/^(track name|track|title|name|song|song name|nombre|canci[oó]n|t[ií]tulo)$/);
  const artistCol = col(/^(artist name\(s\)|artist name|artist|artists|artista|artistas|int[eé]rprete)$/);
  const albumCol = col(/^(album name|album|[aá]lbum)$/);
  const durationCol = col(/^(duration \(ms\)|duration|time|duraci[oó]n|length|tiempo)$/);

  if (titleCol < 0) {
    // No recognizable header: one song per line
    return { tracks: lines.map(l => splitArtistTitle(l.replace(/^\d+[.)]\s*/, ''))).filter(t => t.title) };
  }
  return {
    tracks: rows.slice(1).map(r => ({
      title: (r[titleCol] || '').trim(),
      artist: artistCol >= 0 ? (r[artistCol] || '').split(/;\s*/).join(', ').trim() : '',
      album: albumCol >= 0 ? (r[albumCol] || '').trim() : '',
      duration: durationCol >= 0 ? parseDurationField(r[durationCol]) : 0
    })).filter(t => t.title)
  };
}

// YouTube Music browse/playlist IDs and mood tokens are opaque and their format may
// change, so no character list is enforced: they travel as JSON values to ytmusicapi
// (never to a shell or to yt-dlp). Only what can't be an ID is refused: non-strings,
// empty or very long values, whitespace/control characters, and a leading '-' (the
// one-shot fallback passes the ID as a command-line argument).
const isOpaqueId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 512 &&
  !/[\s\u0000-\u001f\u007f]/.test(id) && !id.startsWith('-');

module.exports = {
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
};
