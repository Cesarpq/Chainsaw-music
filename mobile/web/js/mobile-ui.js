/**
 * Chainsaw Music for Android: phone navigation on top of the desktop page.
 *  - The sidebar becomes a drawer opened from the menu button (or the "Más" tab).
 *  - A bottom tab bar gives one-tap access to the main views.
 *  - The player bar is a mini player; tapping it opens the full player sheet.
 * Layout lives in styles/mobile.css; this file only adds elements and toggles classes
 * on <body>. The desktop views and their handlers are reused unchanged.
 */
(() => {
  'use strict';

  const ICONS = {
    menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
    home: '<path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/>',
    search: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
    heart: '<path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
    library: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
    down: '<polyline points="6 9 12 15 18 9"/>'
  };
  const svg = (name) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;

  const TABS = [
    { view: 'home', label: 'Inicio', icon: 'home' },
    { view: 'search', label: 'Buscar', icon: 'search' },
    { view: 'favorites', label: 'Favoritos', icon: 'heart' },
    { view: 'downloads', label: 'Descargas', icon: 'download' },
    { view: null, label: 'Más', icon: 'library' }
  ];

  const body = () => document.body;
  const setDrawer = (open) => {
    if (open) refreshDrawer();
    body().classList.toggle('m-drawer-open', open);
  };

  // The drawer shows the song playing now and each playlist's cover
  function refreshDrawer() {
    const now = document.querySelector('.m-drawer-now');
    const track = window.app?.audio?.currentTrack;
    if (now) {
      now.hidden = !track;
      if (track) {
        now.querySelector('.m-drawer-now-cover').src = document.getElementById('playerCoverImg')?.src || '';
        now.querySelector('.m-drawer-now-title').textContent =
          `${track.title || ''}${track.artist ? ' · ' + track.artist : ''}`;
      }
    }
    const playlists = window.app?.userData?.playlists || [];
    document.querySelectorAll('#sidebarPlaylistsList .nav-item[data-plid]').forEach((item) => {
      const pl = playlists.find((p) => p.id === item.getAttribute('data-plid'));
      const first = pl && pl.songs && pl.songs[0];
      const cover = (pl && pl.cover) || (first && (first.cover || first.thumbnail)) || '';
      let tile = item.querySelector('.m-pl-cover');
      if (!tile) {
        tile = document.createElement('span');
        tile.className = 'm-pl-cover';
        item.prepend(tile);
      }
      tile.style.backgroundImage = /^(https:|data:image\/|\/|https?:\/\/localhost)/.test(cover) ? `url(${JSON.stringify(cover)})` : '';
      tile.classList.toggle('has-cover', !!tile.style.backgroundImage);
    });
  }
  const setPlayer = (open) => body().classList.toggle('m-player-open', open);

  function build() {
    // Menu button in the top bar
    const titlebar = document.querySelector('.titlebar');
    if (titlebar) {
      const menuBtn = document.createElement('button');
      menuBtn.className = 'm-icon-btn m-menu-btn';
      menuBtn.type = 'button';
      menuBtn.setAttribute('aria-label', 'Menú');
      menuBtn.innerHTML = svg('menu');
      menuBtn.addEventListener('click', () => setDrawer(true));
      titlebar.prepend(menuBtn);
    }

    // Dimmed backdrop behind the drawer
    const backdrop = document.createElement('div');
    backdrop.className = 'm-backdrop';
    backdrop.addEventListener('click', () => setDrawer(false));
    body().appendChild(backdrop);

    // Drawer header (app name) and the song playing now
    const sidebar = document.querySelector('.sidebar');
    if (sidebar) {
      const head = document.createElement('div');
      head.className = 'm-drawer-head';
      head.innerHTML = `
        <div class="m-drawer-logo">${document.querySelector('.brand-icon')?.outerHTML || ''}</div>
        <div class="m-drawer-brand">
          <div class="m-drawer-name">Chainsaw Music</div>
          <div class="m-drawer-sub">Tu música, sin anuncios</div>
        </div>`;
      const now = document.createElement('button');
      now.type = 'button';
      now.className = 'm-drawer-now';
      now.innerHTML = `
        <img class="m-drawer-now-cover" alt="">
        <span class="m-drawer-now-text">
          <span class="m-drawer-now-label">Sonando ahora</span>
          <span class="m-drawer-now-title"></span>
        </span>`;
      now.addEventListener('click', () => { setDrawer(false); setPlayer(true); });
      sidebar.prepend(head, now);
    }

    // Choosing anything in the drawer closes it
    document.querySelector('.sidebar')?.addEventListener('click', (e) => {
      if (e.target.closest('.nav-item, .sidebar-playlists-list > *')) setDrawer(false);
    });

    // Bottom tab bar: each tab clicks the matching sidebar item, so the app's own
    // navigation runs (badges, history, rendering)
    const tabbar = document.createElement('nav');
    tabbar.className = 'm-tabbar';
    tabbar.innerHTML = TABS.map((t) => `
      <button type="button" class="m-tab" ${t.view ? `data-view="${t.view}"` : 'data-menu="1"'}>
        ${svg(t.icon)}<span>${t.label}</span>
      </button>`).join('');
    tabbar.addEventListener('click', (e) => {
      const tab = e.target.closest('.m-tab');
      if (!tab) return;
      setPlayer(false);
      if (tab.dataset.menu) return setDrawer(true);
      setDrawer(false);
      document.querySelector(`.sidebar .nav-item[data-view="${tab.dataset.view}"]`)?.click();
      document.querySelector('.main-content')?.scrollTo({ top: 0 });
    });
    body().appendChild(tabbar);

    // Keep the active tab in step with the active view
    const syncTabs = () => {
      const active = document.querySelector('.view-section.active');
      const view = active ? active.id.replace(/^view/, '').toLowerCase() : '';
      const known = TABS.some((t) => t.view === view);
      // Album and artist pages keep the tab they were opened from
      if (!known && (view === 'albumdetail' || view === 'artist')) return;
      tabbar.querySelectorAll('.m-tab').forEach((tab) => {
        tab.classList.toggle('active', known ? tab.dataset.view === view : !!tab.dataset.menu);
      });
    };
    const main = document.querySelector('.main-content');
    if (main) new MutationObserver(syncTabs).observe(main, { subtree: true, attributes: true, attributeFilter: ['class'] });
    syncTabs();

    // Player: the bar is a mini player; tapping its song opens the full sheet
    const player = document.querySelector('.player-bar');
    if (player) {
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'm-icon-btn m-player-close';
      closeBtn.setAttribute('aria-label', 'Cerrar reproductor');
      closeBtn.innerHTML = svg('down');
      closeBtn.addEventListener('click', (e) => { e.stopPropagation(); setPlayer(false); });
      player.prepend(closeBtn);

      // In the mini player, tapping the song (cover, title or artist) opens the full
      // player. The desktop handlers (artist page, lyrics) only run in the full player.
      const info = player.querySelector('.player-track-info');
      info?.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        if (body().classList.contains('m-player-open')) {
          // The artist opens over the app: the sheet steps aside
          if (e.target.closest('#playerTrackArtist')) setTimeout(() => setPlayer(false), 0);
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        setPlayer(true);
      }, true);
      // Queue and lyrics open full screen: the sheet steps aside for them
      ['btnQueueToggle', 'btnLyricsToggle'].forEach((id) => {
        document.getElementById(id)?.addEventListener('click', () => setPlayer(false));
      });
    }

    // Swipe the sheet down to close it
    let startY = null;
    player?.addEventListener('touchstart', (e) => {
      startY = body().classList.contains('m-player-open') && e.touches.length === 1 ? e.touches[0].clientY : null;
    }, { passive: true });
    player?.addEventListener('touchend', (e) => {
      if (startY !== null && e.changedTouches[0].clientY - startY > 90 && !e.target.closest('.player-progress-row')) setPlayer(false);
      startY = null;
    }, { passive: true });
  }

  // ── Sharper covers ──────────────────────────────────────────────
  // YouTube Music lists songs with 120×120 covers, which look blurry on a phone's
  // screen (and very blurry in the full player). Its image servers return any size
  // asked for in the URL, so each cover is requested at the size it is shown at.
  const BIG_COVERS = new Set(['playerCoverImg', 'lyricsHeroCover', 'albumDetailCover', 'artistImage']);
  const SIZED_URL = /^(https:\/\/[^/]*(?:googleusercontent\.com|ggpht\.com)\/[^=]+)=(?:w\d+-h\d+|s\d+)(.*)$/;

  function coverSize(img) {
    if (BIG_COVERS.has(img.id)) return 1080;
    if (img.closest('.music-card, .shelf-card, .card-cover-wrapper, .playlist-cover')) return 544;
    return 226;
  }

  function sharpen(img) {
    const src = img.getAttribute('src') || '';
    const m = SIZED_URL.exec(src);
    if (!m) return;
    const size = coverSize(img);
    const current = /=w(\d+)|=s(\d+)/.exec(src);
    const shown = current ? Number(current[1] || current[2]) : 0;
    if (shown >= size) return;
    // Keep the server's options after the size (e.g. -l90-rj, -p-l90-rj)
    img.setAttribute('src', `${m[1]}=w${size}-h${size}${m[2] || ''}`);
  }

  function watchCovers() {
    document.querySelectorAll('img').forEach(sharpen);
    new MutationObserver((mutations) => {
      for (const mut of mutations) {
        if (mut.type === 'attributes') {
          if (mut.target.tagName === 'IMG') sharpen(mut.target);
          continue;
        }
        mut.addedNodes.forEach((node) => {
          if (node.nodeType !== 1) return;
          if (node.tagName === 'IMG') sharpen(node);
          else node.querySelectorAll?.('img').forEach(sharpen);
        });
      }
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['src'] });
  }

  // ── Mini player only once a song is chosen ──────────────────────
  function watchTrack() {
    const update = () => {
      const has = !!(window.app && window.app.audio && window.app.audio.currentTrack);
      body().classList.toggle('m-has-track', has);
      if (!has) setPlayer(false);
    };
    const text = document.querySelector('.player-text');
    if (text) new MutationObserver(update).observe(text, { subtree: true, childList: true, characterData: true });
    window.addEventListener('load', update);
    setTimeout(update, 1500);
  }

  // Called by android-bridge.js on the back button: true when it closed something
  window.chainsawMobileUI = Object.freeze({
    handleBack() {
      if (body().classList.contains('m-drawer-open')) { setDrawer(false); return true; }
      if (body().classList.contains('m-player-open')) { setPlayer(false); return true; }
      return false;
    }
  });

  const start = () => { build(); watchCovers(); watchTrack(); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
