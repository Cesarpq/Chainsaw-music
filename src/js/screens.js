/**
 * Chainsaw Music: screen extras of the redesign (desktop: styles/redesign.css,
 * Android: mobile/web/styles/mobile.css). Ideas taken from the big music apps, built on
 * the page's own data and handlers:
 *  - Home: a large greeting, shortcut chips and a grid of quick-access tiles
 *    (recently played albums and your playlists).
 *  - Search: before searching, colorful category tiles (genres and moods).
 *  - Album, playlist and artist pages: the header takes the color of their cover,
 *    and there is a "Shuffle" button next to "Play".
 *  - Full player: the cover shrinks a little while paused.
 * Runs after app.js has created window.app.
 */
(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const esc = (text) => String(text ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const svg = (path, filled = false) =>
    `<svg viewBox="0 0 24 24" ${filled ? 'fill="currentColor" stroke="none"' : 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"'} aria-hidden="true">${path}</svg>`;
  const ICON = {
    play: '<polygon points="6 4 20 12 6 20 6 4"/>',
    shuffle: '<polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/><line x1="4" y1="4" x2="9" y2="9"/>'
  };

  // ── Home: greeting, chips and quick access ─────────────────────
  function greeting() {
    const h = new Date().getHours();
    return h < 6 ? 'Buenas noches' : h < 12 ? 'Buenos días' : h < 20 ? 'Buenas tardes' : 'Buenas noches';
  }

  function buildHome(app) {
    const home = $('#viewHome');
    const hero = $('#viewHome .hero-banner');
    if (!home || !hero || $('#mHomeTop')) return;

    const top = document.createElement('div');
    top.id = 'mHomeTop';
    top.innerHTML = `
      <h1 class="m-greeting">${esc(greeting())}</h1>
      <div class="m-chips" role="toolbar">
        <button type="button" class="m-chip m-chip-accent" data-act="mix">${svg(ICON.play, true)}<span>Mix del momento</span></button>
        <button type="button" class="m-chip" data-view="favorites">Favoritos</button>
        <button type="button" class="m-chip" data-view="downloads">Descargas</button>
        <button type="button" class="m-chip" data-view="recent">Recientes</button>
        <button type="button" class="m-chip" data-view="local">En el teléfono</button>
      </div>
      <div class="m-quick" id="mQuick"></div>`;
    hero.after(top);

    top.addEventListener('click', (e) => {
      const chip = e.target.closest('.m-chip');
      if (!chip) return;
      if (chip.dataset.act === 'mix') $('#btnHeroPlayTop')?.click();
      else $(`.sidebar .nav-item[data-view="${chip.dataset.view}"]`)?.click();
    });

    // Refresh the tiles whenever the app refreshes its "recently played"
    const original = app._renderHomeRecent.bind(app);
    app._renderHomeRecent = (...args) => {
      const result = original(...args);
      renderQuick(app);
      return result;
    };
    renderQuick(app);

    // The greeting follows the time of day
    setInterval(() => { const g = $('.m-greeting'); if (g) g.textContent = greeting(); }, 60 * 1000);
  }

  function renderQuick(app) {
    const box = $('#mQuick');
    if (!box) return;
    const tiles = [];
    const groups = typeof app._recentAlbums === 'function' ? app._recentAlbums(app.userData.history || []) : [];
    const shownPlaylists = new Set();
    groups.slice(0, 6).forEach((g) => {
      if (g.ctx && g.ctx.kind === 'playlist') shownPlaylists.add(g.ctx.id);
      tiles.push({
        title: g.title,
        cover: g.cover,
        open: () => (typeof app._openRecentGroup === 'function'
          ? app._openRecentGroup(g)
          : g.albumId ? app.openAlbum(g.albumId) : app.playQueue(g.songs, 0))
      });
    });
    (app.userData.playlists || []).forEach((pl) => {
      if (tiles.length >= 8 || shownPlaylists.has(pl.id)) return;
      const first = pl.songs && pl.songs[0];
      tiles.push({
        title: pl.name,
        cover: pl.cover || (first && (first.cover || first.thumbnail)) || '',
        open: () => app.navigateTo('playlist', pl.id)
      });
    });
    box.hidden = tiles.length === 0;
    box.innerHTML = tiles.map((t, i) => `
      <button type="button" class="m-quick-tile" data-i="${i}">
        <img src="${esc(t.cover || 'assets/default-cover.svg')}" alt="" loading="lazy">
        <span>${esc(t.title)}</span>
      </button>`).join('');
    box.querySelectorAll('.m-quick-tile').forEach((el) => {
      el.addEventListener('click', () => tiles[Number(el.dataset.i)].open());
    });
  }

  // ── Search: category tiles before searching ────────────────────
  const TILE_COLORS = ['#e13300', '#1e3264', '#8400e7', '#e8115b', '#148a08', '#bc5900', '#509bf5',
    '#dc148c', '#477d95', '#8c1932', '#27856a', '#ba5d07', '#1e3a8a', '#7358ff', '#b02897', '#0d73ec'];

  function hashColor(text) {
    let h = 0;
    for (const ch of String(text)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return TILE_COLORS[h % TILE_COLORS.length];
  }

  async function buildBrowse(app) {
    const view = $('#viewSearch');
    if (!view || $('#mBrowse')) return;
    const browse = document.createElement('div');
    browse.id = 'mBrowse';
    browse.innerHTML = '<div class="m-browse-loading"><div class="spinner"></div></div>';
    view.querySelector('.section-header')?.after(browse);

    try {
      const res = await app._cachedBrowse('moods', () => window.chainsawAPI.getMoods());
      const categories = (res && res.categories) || [];
      if (!categories.length) throw new Error('Sin categorías');
      browse.innerHTML = categories.map((cat, c) => `
        <h2 class="m-browse-title">${esc(cat.title)}</h2>
        <div class="m-browse-grid">
          ${cat.items.map((m, i) => `
            <button type="button" class="m-browse-tile" data-c="${c}" data-i="${i}" style="--tile:${hashColor(m.title)}">
              <span>${esc(m.title)}</span>
            </button>`).join('')}
        </div>`).join('');
      browse.addEventListener('click', (e) => {
        const tile = e.target.closest('.m-browse-tile');
        if (!tile) return;
        setBrowse(false);
        app.showMoodPlaylists(categories[Number(tile.dataset.c)].items[Number(tile.dataset.i)]);
      });
    } catch (e) {
      browse.innerHTML = '<p class="m-browse-empty">Escribe arriba para buscar canciones, álbumes y artistas.</p>';
    }
  }

  // Browse mode: the search tab with nothing searched yet
  function setBrowse(on) {
    document.body.classList.toggle('m-browse', on);
    if (on) {
      const title = $('#searchResultsTitle');
      if (title) title.textContent = 'Buscar';
    }
  }

  function watchSearch(app) {
    // Opening the search view with an empty search box shows the categories (the
    // phone's "Buscar" tab clicks this same sidebar item)
    document.querySelector('.sidebar .nav-item[data-view="search"]')?.addEventListener('click', () => {
      if (!$('#globalSearchInput')?.value.trim()) setBrowse(true);
    }, true);
    // Any search (typed or a category) leaves browse mode
    const title = $('#searchResultsTitle');
    if (title) {
      new MutationObserver(() => {
        if (title.textContent !== 'Buscar') setBrowse(false);
      }).observe(title, { childList: true, characterData: true, subtree: true });
    }
    $('#globalSearchInput')?.addEventListener('input', (e) => {
      if (!e.target.value.trim() && app.activeView === 'search') setBrowse(true);
    });
  }

  // ── Header color from the cover (album, playlist, artist) ──────
  const colorCache = new Map();

  function coverColor(src) {
    if (!src || src.includes('default-cover')) return Promise.resolve(null);
    if (colorCache.has(src)) return Promise.resolve(colorCache.get(src));
    return new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = 24;
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(img, 0, 0, 24, 24);
          const data = ctx.getImageData(0, 0, 24, 24).data;
          // Average of the colorful, not too dark or light pixels (weighted by saturation)
          let r = 0, g = 0, b = 0, w = 0;
          for (let i = 0; i < data.length; i += 4) {
            const R = data[i], G = data[i + 1], B = data[i + 2];
            const max = Math.max(R, G, B), min = Math.min(R, G, B);
            if (max < 30 || min > 235) continue;
            const weight = 0.15 + (max - min) / 255;
            r += R * weight; g += G * weight; b += B * weight; w += weight;
          }
          const color = w ? [r / w, g / w, b / w].map(Math.round) : null;
          colorCache.set(src, color);
          resolve(color);
        } catch (e) {
          resolve(null);
        }
      };
      img.onerror = () => resolve(null);
      img.src = /^https:/.test(src) && window.chainsawAPI?.mediaUrl ? window.chainsawAPI.mediaUrl('cover', src) : src;
    });
  }

  function tintFrom(view, getSrc) {
    const apply = async () => {
      const src = getSrc();
      const color = await coverColor(src);
      if (getSrc() !== src) return; // the page changed meanwhile
      view.style.setProperty('--m-hero', color ? `rgb(${color.join(',')})` : 'var(--m-c1)');
    };
    new MutationObserver(apply).observe(view, { subtree: true, attributes: true, attributeFilter: ['src'] });
    apply();
  }

  // ── "Shuffle" next to "Play" ───────────────────────────────────
  function addShuffle(playButtonId) {
    const play = document.getElementById(playButtonId);
    if (!play || play.nextElementSibling?.classList.contains('m-shuffle-btn')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-secondary m-shuffle-btn';
    btn.innerHTML = `${svg(ICON.shuffle)}<span>Aleatorio</span>`;
    btn.addEventListener('click', () => {
      const app = window.app;
      const list = playButtonId === 'btnPlayCurrentPlaylist'
        ? app?._applyListView?.('playlist', (app.userData.playlists || []).find(p => p.id === app.selectedPlaylistId)?.songs || [])
        : playButtonId === 'btnPlayFullAlbum' ? app?.currentAlbum?.tracks
          : app?.currentArtist?.songs;
      if (app && typeof app.shuffleList === 'function' && Array.isArray(list)) {
        app.shuffleList(list);
        return;
      }
      const shuffle = document.getElementById('btnShuffle');
      if (shuffle && !shuffle.classList.contains('active')) shuffle.click();
      play.click();
    });
    play.after(btn);
    // Short labels: the two buttons share one row (app.js sets "Reproducir Álbum" each time)
    const label = play.querySelector('span');
    if (label) {
      const shorten = () => { if (label.textContent !== 'Reproducir' && /^Reproducir/.test(label.textContent)) label.textContent = 'Reproducir'; };
      new MutationObserver(shorten).observe(label, { childList: true, characterData: true, subtree: true });
      shorten();
    }
  }

  // ── Full player: smaller cover while paused ────────────────────
  function watchPaused() {
    const iconPause = document.getElementById('iconPause');
    if (!iconPause) return;
    const update = () => document.body.classList.toggle('m-paused', iconPause.style.display === 'none');
    new MutationObserver(update).observe(iconPause, { attributes: true, attributeFilter: ['style'] });
    update();
  }

  // ── Texts written for the desktop ──────────────────────────────
  function fixTexts() {
    if (!document.documentElement.classList.contains('is-android')) return;
    document.querySelectorAll('#viewSettings .settings-desc').forEach((p) => {
      p.textContent = p.textContent.replace('modo claro u oscuro de Windows', 'modo claro u oscuro del teléfono');
    });
    const theme = document.querySelector('#themeOptions [data-theme="system"]');
    if (theme) theme.textContent = theme.textContent.replace('🖥️', '📱');
  }

  function start(app) {
    buildHome(app);
    buildBrowse(app);
    watchSearch(app);
    tintFrom($('#viewAlbumDetail'), () => $('#albumDetailCover')?.getAttribute('src'));
    tintFrom($('#viewPlaylist'), () => $('#playlistCover img')?.getAttribute('src'));
    tintFrom($('#viewArtist'), () => $('#artistImage')?.getAttribute('src'));
    ['btnPlayFullAlbum', 'btnPlayCurrentPlaylist', 'btnPlayArtist'].forEach(addShuffle);
    watchPaused();
    fixTexts();
  }

  // app.js creates window.app on DOMContentLoaded, after this file runs
  const wait = () => {
    if (window.app && window.app.userData) start(window.app);
    else setTimeout(wait, 50);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(wait, 0));
  else wait();
})();
