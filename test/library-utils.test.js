'use strict';
// Tests of the desktop main process helpers. Run with: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { pathToFileURL } = require('url');
const u = require('../lib/library-utils');

test('isVideoId accepts only 11-character YouTube IDs', () => {
  assert.equal(u.isVideoId('dQw4w9WgXcQ'), true);
  assert.equal(u.isVideoId('dQw4w9WgXc'), false);
  assert.equal(u.isVideoId('https://x.y/'), false);
  assert.equal(u.isVideoId(null), false);
});

test('isOpaqueId refuses what cannot be an ID', () => {
  assert.equal(u.isOpaqueId('MPREb_abc123'), true);
  assert.equal(u.isOpaqueId(''), false);
  assert.equal(u.isOpaqueId('-flag'), false);
  assert.equal(u.isOpaqueId('two words'), false);
  assert.equal(u.isOpaqueId('x'.repeat(513)), false);
});

test('isInsideFolder', () => {
  const root = path.resolve('/music/rock');
  assert.equal(u.isInsideFolder(path.join(root, 'a.mp3'), root), true);
  assert.equal(u.isInsideFolder(path.resolve('/music/rocky/a.mp3'), root), false);
  assert.equal(u.isInsideFolder(root, root), false);
});

test('local song IDs no longer collide for same-named files', () => {
  const a = path.resolve('/Music/Album A/01 - Intro.mp3');
  const b = path.resolve('/Music/Album B/01 - Intro.mp3');
  assert.equal(u.legacyLocalSongId(a), u.legacyLocalSongId(b)); // the old bug
  assert.notEqual(u.localSongId(a), u.localSongId(b));
  assert.equal(u.localSongId(a), u.localSongId(a.toUpperCase())); // Windows paths ignore case
});

test('migrateLocalSongIds moves lists and stats to the new IDs', () => {
  const a = path.resolve('/Music/Album A/01 - Intro.mp3');
  const b = path.resolve('/Music/Album B/01 - Intro.mp3');
  const old = u.legacyLocalSongId(a);
  const lib = {
    favorites: [{ id: old, isLocal: true, path: a }],
    history: [{ id: old, isLocal: true, path: b }, { id: 'dQw4w9WgXcQ', videoId: 'dQw4w9WgXcQ' }],
    playlists: [{ songs: [{ id: old, isLocal: true, path: b }] }],
    stats: { songs: { [old]: { id: old, isLocal: true, path: a } }, months: { '2026-12': { plays: { [old]: 3 } } } }
  };
  u.migrateLocalSongIds(lib);
  assert.equal(lib.favorites[0].id, u.localSongId(a));
  assert.equal(lib.history[0].id, u.localSongId(b));
  assert.equal(lib.history[1].id, 'dQw4w9WgXcQ');
  assert.equal(lib.playlists[0].songs[0].id, u.localSongId(b));
  assert.deepEqual(Object.keys(lib.stats.songs), [u.localSongId(a)]);
  assert.deepEqual(lib.stats.months['2026-12'].plays, { [u.localSongId(a)]: 3 });
});

test('migratePlaylistCoverUrl', () => {
  const covers = path.resolve('/data/covers');
  const inside = pathToFileURL(path.join(covers, 'pl_123.png')).href + '?v=1';
  assert.match(u.migratePlaylistCoverUrl(inside, covers), /^chainsaw-media:\/\/playlist-cover\/\?f=pl_123\.png&v=\d+$/);
  assert.equal(u.migratePlaylistCoverUrl(pathToFileURL(path.resolve('/etc/pl_1.png')).href, covers), null);
  assert.equal(u.migratePlaylistCoverUrl('https://x/y.png', covers), 'https://x/y.png');
});

test('rewriteLegacyPaths replaces only whole leading folders', () => {
  const pairs = [['C:\\Users\\X\\AppData\\Roaming\\aura-music', 'C:\\Users\\X\\AppData\\Roaming\\chainsaw-music']];
  const data = { a: 'C:\\Users\\X\\AppData\\Roaming\\aura-music\\downloads\\s.m4a', b: 'C:\\Users\\X\\AppData\\Roaming\\aura-music-old\\x', c: [1, 'z'] };
  u.rewriteLegacyPaths(data, pairs);
  assert.equal(data.a, 'C:\\Users\\X\\AppData\\Roaming\\chainsaw-music\\downloads\\s.m4a');
  assert.equal(data.b, 'C:\\Users\\X\\AppData\\Roaming\\aura-music-old\\x');
});

test('imageType', () => {
  assert.equal(u.imageType(Buffer.from([0xFF, 0xD8, 0xFF])), 'image/jpeg');
  assert.equal(u.imageType(Buffer.from([0x89, 0x50, 0x4E, 0x47])), 'image/png');
  assert.equal(u.imageType(Buffer.from('RIFF0000WEBP')), 'image/webp');
  assert.equal(u.imageType(Buffer.from('hello')), null);
});

test('decodeText handles UTF-16 and BOMs', () => {
  assert.equal(u.decodeText(Buffer.from([0xFF, 0xFE, 0x41, 0x00, 0xF1, 0x00])), 'Añ');
  assert.equal(u.decodeText(Buffer.from([0xFE, 0xFF, 0x00, 0x41])), 'A');
  assert.equal(u.decodeText(Buffer.from('\ufeffhola', 'utf8')), 'hola');
});

test('decodeXml', () => {
  assert.equal(u.decodeXml('Rock &amp; Roll &#241; &#xF1; &lt;3'), 'Rock & Roll ñ ñ <3');
});

test('splitArtistTitle and parseDurationField', () => {
  assert.deepEqual(u.splitArtistTitle('Queen - Bohemian Rhapsody'), { artist: 'Queen', title: 'Bohemian Rhapsody' });
  assert.deepEqual(u.splitArtistTitle('Solo título'), { artist: '', title: 'Solo título' });
  assert.equal(u.parseDurationField('4:05'), 245);
  assert.equal(u.parseDurationField('245000'), 245);
  assert.equal(u.parseDurationField('245'), 245);
  assert.equal(u.parseDurationField('1:02:03'), 3723);
  assert.equal(u.parseDurationField('x'), 0);
});

test('parseDelimited reads Exportify CSV with quotes', () => {
  const csv = 'Track Name,Artist Name(s),Album Name,Duration (ms)\n"Hello, World",Artist A;Artist B,Album,200000\nSecond,B,,1000';
  const { tracks } = u.parseDelimited(csv);
  assert.equal(tracks.length, 2);
  assert.deepEqual(tracks[0], { title: 'Hello, World', artist: 'Artist A, Artist B', album: 'Album', duration: 200 });
});

test('parseDelimited without header: one "Artist - Title" per line', () => {
  const { tracks } = u.parseDelimited('1. Queen - Bohemian Rhapsody\nABBA - Waterloo');
  assert.deepEqual(tracks.map(t => t.title), ['Bohemian Rhapsody', 'Waterloo']);
});

test('mapLimit keeps order and limits concurrency', async () => {
  let running = 0;
  let peak = 0;
  const out = await u.mapLimit([5, 1, 3, 2, 4], 2, async (n) => {
    running++;
    peak = Math.max(peak, running);
    await new Promise(r => setTimeout(r, n * 3));
    running--;
    return n * 10;
  });
  assert.deepEqual(out, [50, 10, 30, 20, 40]);
  assert.equal(peak, 2);
});
