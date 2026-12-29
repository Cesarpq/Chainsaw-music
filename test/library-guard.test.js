const test = require('node:test');
const assert = require('node:assert');
const { sanitizeLibrary, hasContent } = require('../src/js/library-guard');

test('a healthy library is not changed', () => {
  const song = { id: 'a', videoId: 'a', title: 'T', artist: 'A', duration: 3, extra: 1 };
  const lib = {
    favorites: [song], downloads: [{ ...song, path: 'x' }], history: [song],
    playlists: [{ id: 'pl_1', name: 'P', cover: null, songs: [song], sourceId: 's' }],
    scannedFolders: ['C:/m'], searchHistory: ['q'],
    settings: { volume: 0.5, equalizerGains: Array(10).fill(1), customEqPresets: [{ name: 'x', gains: Array(10).fill(0) }], other: 1 },
    stats: { months: { '2026-01': { seconds: 1, plays: { a: 1 }, artists: { x: 1 } } }, songs: { a: song }, artists: { x: { name: 'X' } } },
    playback: { queue: [song], index: 0 }, future: { keep: true }
  };
  assert.deepStrictEqual(sanitizeLibrary(JSON.parse(JSON.stringify(lib))), lib);
});

test('anything can come in and the result is always usable', () => {
  for (const bad of [null, undefined, 5, 'x', [], {}, { favorites: { a: 1 }, playlists: 'x', settings: [], stats: 3, playback: [] }]) {
    const d = sanitizeLibrary(bad);
    for (const k of ['favorites', 'downloads', 'history', 'playlists', 'scannedFolders', 'searchHistory']) assert.ok(Array.isArray(d[k]), k);
    assert.ok(d.settings && !Array.isArray(d.settings));
  }
});

test('bad entries are dropped and good ones stay', () => {
  const good = { id: 'a', title: 'T' };
  const d = sanitizeLibrary({
    favorites: [null, 5, {}, good, { id: null, title: null }, { videoId: 'v', title: 7 }],
    playlists: [null, { id: 'p', songs: null }, { id: 'p', name: 'B', songs: [good, null] }],
    stats: { months: { '2026-01': null, '2026-02': { plays: { a: 'x', b: 2 } }, zz: {} }, songs: { a: null }, artists: { x: {} } },
    settings: { volume: 'alto', customSpeed: '1.2', equalizerGains: ['a', 99, 1, 1, 1, 1, 1, 1, 1, 1], customEqPresets: 'no' }
  });
  assert.deepStrictEqual(d.favorites.map(s => s.id), ['a', 'v']);
  assert.strictEqual(new Set(d.playlists.map(p => p.id)).size, 2);
  assert.strictEqual(d.playlists[1].songs.length, 1);
  assert.deepStrictEqual(d.stats.months['2026-02'], { plays: { b: 2 }, seconds: 0, artists: {} });
  assert.strictEqual(d.settings.volume, undefined);
  assert.strictEqual(d.settings.customSpeed, 1.2);
  assert.deepStrictEqual(d.settings.equalizerGains.slice(0, 2), [0, 12]);
  assert.deepStrictEqual(d.settings.customEqPresets, []);
});

test('hasContent', () => {
  assert.strictEqual(hasContent({ favorites: [], playlists: [] }), false);
  assert.strictEqual(hasContent({ favorites: [1] }), true);
  assert.strictEqual(hasContent(null), false);
});
