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
  const setPlayer = (open) => {
    body().classList.toggle('m-player-open', open);
    if (!open) setPlayerQueue(false);
  };

  // ── What comes next, inside the full player ─────────────────────
  // "Siguiente · Ver cola" opens the list over the player itself: the song playing now
  // and what follows, in the order it will play. Tapping a song plays it at once.
  function setPlayerQueue(open) {
    body().classList.toggle('m-np-queue-open', open);
    if (open) renderPlayerQueue();
  }

  function renderPlayerQueue() {
    const app = window.app;
    const player = document.querySelector('.player-bar');
    if (!app || !player || typeof app._upcomingIndices !== 'function') return;
    let panel = document.getElementById('mPlayerQueue');
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'mPlayerQueue';
      panel.className = 'm-np-queue';
      panel.addEventListener('click', (e) => {
        e.stopPropagation();
        if (e.target.closest('.m-npq-close')) { setPlayerQueue(false); return; }
        const row = e.target.closest('[data-index]');
        if (row) app._playIndex(Number(row.dataset.index));
      });
      player.appendChild(panel);
    }
    const queue = app.queue || [];
    const current = queue[app.queueIndex];
    const upcoming = app._upcomingIndices(100);
    const row = (idx, extra) => {
      const s = queue[idx];
      if (!s) return '';
      const cover = app._coverOf ? app._coverOf(s) : (s.cover || s.thumbnail || 'assets/default-cover.svg');
      const artist = app.cleanArtistName ? app.cleanArtistName(s.artist, s.title) : (s.artist || '');
      return `<button type="button" class="m-npq-row${extra ? ' ' + extra : ''}" data-index="${idx}">
          <img src="${esc(cover)}" alt="" loading="lazy">
          <span class="m-npq-text"><b>${esc(s.title || 'Canción')}</b><span>${esc(artist)}</span></span>
        </button>`;
    };
    panel.innerHTML = `
      <div class="m-npq-head">
        <button type="button" class="m-icon-btn m-npq-close" aria-label="Volver al reproductor">${svg('down')}</button>
        <h3>Cola de reproducción</h3>
      </div>
      <div class="m-npq-list">
        ${current ? `<div class="m-npq-label">Sonando ahora</div>${row(app.queueIndex, 'current')}` : ''}
        <div class="m-npq-label">${upcoming.length ? `A continuación · ${upcoming.length}${app.isShuffle ? ' (aleatorio)' : ''}` : 'No hay más canciones después de esta'}</div>
        ${upcoming.map((idx) => row(idx)).join('')}
        <p class="m-npq-hint">Toca una canción para escucharla ya; las de en medio se saltan.</p>
      </div>`;
  }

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
        if (info.dataset.swiped === '1') { // a swipe to change the song, not a tap
          e.preventDefault();
          e.stopPropagation();
          return;
        }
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

    // Swipe the song left / right (mini or full player) to go to the next / previous one
    const trackInfo = player?.querySelector('.player-track-info');
    let swipe = null;
    const moving = () => [trackInfo?.querySelector('.player-text'), body().classList.contains('m-player-open') ? trackInfo?.querySelector('.player-cover-wrap') : null].filter(Boolean);
    trackInfo?.addEventListener('touchstart', (e) => {
      swipe = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY, dx: 0, horizontal: null } : null;
    }, { passive: true });
    trackInfo?.addEventListener('touchmove', (e) => {
      if (!swipe) return;
      swipe.dx = e.touches[0].clientX - swipe.x;
      const dy = e.touches[0].clientY - swipe.y;
      if (swipe.horizontal === null && (Math.abs(swipe.dx) > 12 || Math.abs(dy) > 12)) swipe.horizontal = Math.abs(swipe.dx) > Math.abs(dy);
      if (!swipe.horizontal) return;
      trackInfo.classList.add('m-swiping');
      moving().forEach((el) => { el.style.transform = `translateX(${swipe.dx * 0.6}px)`; el.style.opacity = String(Math.max(0.3, 1 - Math.abs(swipe.dx) / 300)); });
    }, { passive: true });
    trackInfo?.addEventListener('touchend', () => {
      if (!swipe) return;
      const { dx, horizontal } = swipe;
      swipe = null;
      trackInfo.classList.remove('m-swiping');
      moving().forEach((el) => { el.style.transform = ''; el.style.opacity = ''; });
      if (horizontal) {
        trackInfo.dataset.swiped = '1';
        setTimeout(() => { delete trackInfo.dataset.swiped; }, 400);
      }
      if (!horizontal || Math.abs(dx) < 70) return;
      if (dx < 0) window.app?.playNext();
      else window.app?.playPrevious();
    }, { passive: true });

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
    let lastTitle = null;
    const update = () => {
      const has = !!(window.app && window.app.audio && window.app.audio.currentTrack);
      body().classList.toggle('m-has-track', has);
      if (!has) setPlayer(false);
      // A new song: its cover and title come in with a short animation
      const title = document.getElementById('playerTrackTitle')?.textContent || '';
      if (lastTitle !== null && title !== lastTitle) {
        const info = document.querySelector('.player-track-info');
        info?.classList.remove('m-track-in');
        void info?.offsetWidth; // restart the animation
        info?.classList.add('m-track-in');
      }
      lastTitle = title;
    };
    const text = document.querySelector('.player-text');
    if (text) new MutationObserver(update).observe(text, { subtree: true, childList: true, characterData: true });
    window.addEventListener('load', update);
    setTimeout(update, 1500);
  }

  // ── Music on the phone, like an MP3 player ──────────────────────
  // Tabs over the local songs: Canciones (the normal list), Artistas, Álbumes and
  // Carpetas. A group opens its songs in the same list, with a way back.
  const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const LOCAL_TABS = [
    { mode: 'songs', label: 'Canciones' },
    { mode: 'artists', label: 'Artistas' },
    { mode: 'albums', label: 'Álbumes' },
    { mode: 'folders', label: 'Carpetas' }
  ];

  function folderOf(song) {
    let p = String(song.path || song.filePath || '');
    if (p.startsWith('content://')) {
      // Picked folders: .../document/primary%3AMusic%2FRock%2Fsong.mp3 → Music/Rock
      p = decodeURIComponent(p.split('/').pop() || '').replace(/^[^:]*:/, '');
    }
    const parts = p.split('/').filter(Boolean);
    parts.pop();
    return parts.length ? parts.slice(-2).join(' / ') : 'Sin carpeta';
  }

  function groupLocal(app, mode) {
    const groups = new Map();
    (app.localLibrary || []).forEach((song) => {
      let name;
      if (mode === 'artists') name = (app.cleanArtistName ? app.cleanArtistName(song.artist, song.title) : song.artist) || 'Artista desconocido';
      else if (mode === 'albums') name = String(song.album || '').trim() || 'Sin álbum';
      else name = folderOf(song);
      if (!groups.has(name)) groups.set(name, { name, songs: [], cover: '' });
      const g = groups.get(name);
      g.songs.push(song);
      if (!g.cover && song.cover) g.cover = song.cover;
    });
    return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
  }

  function buildLocal() {
    const view = document.getElementById('viewLocal');
    const toolbar = view?.querySelector('.list-toolbar[data-list="local"]');
    const app = window.app;
    if (!view || !toolbar || !app || typeof app._renderLocalMusic !== 'function' || view.querySelector('.m-local-tabs')) return;

    const state = { mode: 'songs', group: null };
    const tabs = document.createElement('div');
    tabs.className = 'm-local-tabs';
    tabs.setAttribute('role', 'tablist');
    tabs.innerHTML = LOCAL_TABS.map((t) => `<button type="button" class="m-local-tab" data-mode="${t.mode}">${t.label}</button>`).join('');
    const groupsBox = document.createElement('div');
    groupsBox.className = 'm-local-groups';
    const groupHead = document.createElement('div');
    groupHead.className = 'm-local-grouphead';
    toolbar.before(tabs);
    toolbar.after(groupHead);
    groupHead.after(groupsBox);
    const table = document.getElementById('localSongTable');

    const render = () => {
      tabs.querySelectorAll('.m-local-tab').forEach((b) => b.classList.toggle('active', b.dataset.mode === state.mode));
      const hasSongs = (app.localLibrary || []).length > 0;
      tabs.hidden = !hasSongs;
      const inGroup = state.mode !== 'songs' && state.group;
      toolbar.style.display = hasSongs && state.mode === 'songs' ? '' : 'none';
      groupHead.hidden = !inGroup;
      groupsBox.hidden = !hasSongs || state.mode === 'songs' || !!inGroup;
      if (!hasSongs) return;
      if (state.mode === 'songs') return; // the normal list, drawn by app.js
      if (inGroup) {
        const g = groupLocal(app, state.mode).find((x) => x.name === state.group);
        if (!g) { state.group = null; render(); return; }
        groupHead.innerHTML = `
          <button type="button" class="m-local-back" aria-label="Volver">${svg('down')}</button>
          <div class="m-local-gtitle"><b>${esc(g.name)}</b><span>${g.songs.length} ${g.songs.length === 1 ? 'canción' : 'canciones'}</span></div>
          <button type="button" class="btn-primary m-local-play">Reproducir</button>`;
        groupHead.querySelector('.m-local-back').addEventListener('click', () => { state.group = null; render(); });
        groupHead.querySelector('.m-local-play').addEventListener('click', () => app.playAll ? app.playAll(g.songs) : app.playQueue(g.songs, 0));
        if (table) table.style.display = 'table';
        app._renderSongTable('localSongList', g.songs);
        return;
      }
      if (table) table.style.display = 'none';
      const groups = groupLocal(app, state.mode);
      groupsBox.innerHTML = groups.map((g, i) => `
        <button type="button" class="m-local-group" data-i="${i}">
          <img src="${esc(g.cover || 'assets/default-cover.svg')}" alt="" loading="lazy">
          <span class="m-local-gtext"><b>${esc(g.name)}</b><span>${g.songs.length} ${g.songs.length === 1 ? 'canción' : 'canciones'}</span></span>
        </button>`).join('');
      groupsBox.querySelectorAll('.m-local-group').forEach((el) => {
        el.addEventListener('click', () => { state.group = groups[Number(el.dataset.i)].name; render(); view.scrollIntoView?.({ block: 'start' }); });
      });
    };

    tabs.addEventListener('click', (e) => {
      const tab = e.target.closest('.m-local-tab');
      if (!tab) return;
      state.mode = tab.dataset.mode;
      state.group = null;
      if (state.mode === 'songs') app._renderLocalMusic();
      else render();
    });

    // app.js redraws the list after scans and changes: the chosen tab stays
    const original = app._renderLocalMusic.bind(app);
    app._renderLocalMusic = (...args) => {
      const result = original(...args);
      render();
      return result;
    };
    render();
  }

  // ── Ajustes → Ahorrar datos móviles ─────────────────────────────
  function buildDataSaver() {
    const app = window.app;
    const first = document.querySelector('#viewSettings .settings-group');
    if (!app || !first || document.getElementById('settingsDataSaver')) return;
    const group = document.createElement('div');
    group.className = 'settings-group';
    group.id = 'settingsDataSaver';
    group.innerHTML = `
      <h3 class="settings-title">Ahorrar datos móviles</h3>
      <p class="settings-desc">Con datos móviles las canciones online se escuchan en una calidad algo menor (unos 70 kbps en vez de 160), que gasta menos de la mitad de datos. Con Wi-Fi y en las descargas la calidad no cambia.</p>
      <div class="settings-row">
        <button type="button" class="eq-preset-pill" data-saver="on">Ahorrar datos</button>
        <button type="button" class="eq-preset-pill" data-saver="off">Mejor calidad siempre</button>
      </div>`;
    first.after(group);
    const apply = (on) => {
      group.querySelectorAll('[data-saver]').forEach((b) => b.classList.toggle('active', (b.dataset.saver === 'on') === on));
      window.chainsawAPI?.setDataSaver?.(on);
    };
    group.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-saver]');
      if (!btn) return;
      app.userData.settings = app.userData.settings || {};
      app.userData.settings.dataSaver = btn.dataset.saver === 'on';
      apply(app.userData.settings.dataSaver);
      app._saveUserData?.();
    });
    apply(app.userData.settings?.dataSaver !== false);
  }

  // Called by android-bridge.js on the back button: true when it closed something
  window.chainsawMobileUI = Object.freeze({
    handleBack() {
      if (body().classList.contains('m-np-queue-open')) { setPlayerQueue(false); return true; }
      if (body().classList.contains('m-drawer-open')) { setDrawer(false); return true; }
      if (body().classList.contains('m-player-open')) { setPlayer(false); return true; }
      return false;
    }
  });

  const startLocal = () => {
    if (window.app && window.app.userDataLoaded) { buildLocal(); buildDataSaver(); }
    else setTimeout(startLocal, 300);
  };
  // "Siguiente" opens the queue inside the player; the list follows every change
  function watchPlayerQueue() {
    document.addEventListener('click', (e) => {
      // The queue button of the full player opens it there too (the mini player's
      // queue button keeps opening the queue screen)
      const queueButton = e.target.closest('#btnQueueToggle') && body().classList.contains('m-player-open');
      if (!e.target.closest('#playerUpNext') && !queueButton) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!body().classList.contains('m-player-open')) setPlayer(true);
      setPlayerQueue(true);
    }, true);
    const hook = () => {
      const app = window.app;
      if (!app || typeof app._renderUpNext !== 'function') { setTimeout(hook, 300); return; }
      const original = app._renderUpNext.bind(app);
      app._renderUpNext = (...args) => {
        const result = original(...args);
        if (body().classList.contains('m-np-queue-open')) renderPlayerQueue();
        return result;
      };
    };
    hook();
  }

  const start = () => { build(); watchCovers(); watchTrack(); startLocal(); watchPlayerQueue(); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
