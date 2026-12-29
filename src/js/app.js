/**
 * Chainsaw Music - Main Application Controller
 * High-performance orchestrator for streaming, offline downloads, local library, playlists, and UI.
 */

// Library changes made within this time are saved together
const SAVE_DELAY_MS = 1000;

// A song paused for longer than this gets a fresh stream link when it resumes
const STALE_STREAM_PAUSE_MS = 60 * 60 * 1000;

// Broken images fall back to the default cover. One listener for the whole page,
// instead of inline onerror="" attributes, which the Content-Security-Policy blocks.
document.addEventListener('error', (e) => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement) || img.src.endsWith('assets/default-cover.svg')) return;
  if (img.src.includes('maxresdefault')) {
    img.src = img.src.replace(/maxresdefault\.(webp|jpg)/, 'hqdefault.jpg');
  } else {
    img.src = 'assets/default-cover.svg';
  }
}, true);

class ChainsawApp {
  constructor() {
    this.audio = new AudioEngine();
    this.lyrics = null;
    this.visualizer = null;

    // Application State
    this.userData = {
      favorites: [],
      downloads: [],
      playlists: [],
      history: [],
      scannedFolders: [],
      settings: {
        volume: 0.85,
        equalizerPreset: 'Plano',
        equalizerGains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        crossfadeSeconds: 0,
        normalizationEnabled: false,
        effectPreset: 'normal',
        customSpeed: 1.0,
        reverbEnabled: false,
        reverbWetness: 0.35,
        sleepTimerMinutes: 0,
        autoplay: true
      }
    };

    this.localLibrary = [];
    this.searchResults = [];
    this.queue = [];
    this.queueIndex = -1;
    // Where each queued song was started from (a playlist, an album…), by song id: the
    // history keeps it so "recently played" shows that list instead of every song's album
    this._queueContext = new Map();
    this.isShuffle = false;
    this.repeatMode = 'none'; // 'none' | 'all' | 'one' (off by default; the user's choice is saved in settings)
    this.activeView = 'home';
    this.selectedPlaylistId = null;
    this.searchDebounceTimer = null;
    this.trackToAdd = null;
    this.downloadingIds = new Set();
    this.searchFilter = 'songs'; // 'songs' | 'albums'
    this.currentSearchQuery = '';
    this.currentAlbum = null;
    this._shufflePlayed = new Set(); // ids played since the queue / shuffle started
    this._searchReq = 0;             // latest search; older responses are ignored
    this._albumReq = 0;              // latest album or playlist opened
    this._artistReq = 0;             // latest artist opened
    this._detailStack = [];          // pages to return to with "Volver"
    this._detailCurrent = null;      // how to reopen the detail page on screen
    this._browseCache = new Map();   // artist/album/playlist/mood results
    this.currentArtist = null;
    this.homeShelves = null;
    this._radioItems = new WeakSet(); // queue entries added by autoplay
    this._radioSeedId = null;        // song the last autoplay batch was based on
    this._radioRequest = null;
    this._listViews = {};            // search/sort state of each list toolbar
    this._listViewPlaylistId = null;
    this._editingPlaylistId = null;
    this._bulkDownload = null;       // running "Descargar todo"
    this._importJob = null;          // running playlist import ({ cancelled })
    this._coverQueue = new Set();    // cover URLs waiting to be saved for offline use
    this._coverLoads = 0;
    this._importResultPlaylistId = null;
    this._suggestReq = 0;
    this._suggestTimer = null;
    this._miniMode = false;
    this._npFullscreen = false;
    this._listenSession = null;      // song being listened to, for the statistics
    this._listenPending = 0;         // seconds not yet added to the statistics
    this._statsPeriod = 'month';
    this._statsTopSongs = [];
    this._theme = 'dark';
    this._nextPlan = null;           // { idx, id } of the song chosen to play next
    this._backStack = [];            // ids of the songs heard, for "previous" in shuffle
    this._skipTimer = null;          // pending skip after a song failed
    this._consecutiveFailures = 0;
    this._libraryRead = false;       // nothing is saved until the saved library was read
    this._savingBlocked = false;     // it could not be read: this session writes nothing
    this._streamRetryId = null;      // song already reloaded after its link failed
    this._playSongReq = 0;           // latest playSong request; older ones are ignored
    this._isLoadingTrack = false;
    this._pendingSeekRatio = null;   // seek requested while the track was still loading

    // Curated Home Content
    this.curatedCollections = [
      {
        id: 'c1',
        title: 'Top Hits Globales',
        subtitle: 'Lo más escuchado del momento',
        query: 'Top Hits Global 2026',
        cover: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?w=500&q=80'
      },
      {
        id: 'c2',
        title: 'Lo-Fi Chill & Focus',
        subtitle: 'Concentración y estudio relajado',
        query: 'Lofi hip hop beats to study relax to',
        cover: 'https://images.unsplash.com/photo-1518609878373-06d740f60d8b?w=500&q=80'
      },
      {
        id: 'c3',
        title: 'Rock Legends',
        subtitle: 'Himnos clásicos de todos los tiempos',
        query: 'Best Rock Classics playlist',
        cover: 'https://images.unsplash.com/photo-1498038432885-c6f3f1b912ee?w=500&q=80'
      },
      {
        id: 'c4',
        title: 'Éxitos Urbanos',
        subtitle: 'Reggaetón, Trap y Ritmos Latinos',
        query: 'Exitos Urbanos Latino reggaeton',
        cover: 'https://images.unsplash.com/photo-1508700115892-45ecd05ae2ad?w=500&q=80'
      },
      {
        id: 'c5',
        title: 'Synthwave & Retrowave',
        subtitle: 'Viaje retrofuturista de sintetizadores',
        query: 'Synthwave Chillwave retro music',
        cover: 'https://images.unsplash.com/photo-1509198397868-475647b2a1e5?w=500&q=80'
      },
      {
        id: 'c6',
        title: 'Pop Anthems',
        subtitle: 'Grandes canciones pop que nunca fallan',
        query: 'Greatest pop songs anthems',
        cover: 'https://images.unsplash.com/photo-1470225620780-dba8ba36b745?w=500&q=80'
      }
    ];

    // Default Popular Trending Tracks (instant 1-click play)
    this.trendingTracks = [
      { id: '34Na4j8AVgA', videoId: '34Na4j8AVgA', title: 'Starboy', artist: 'The Weeknd ft. Daft Punk', duration: 273, durationStr: '4:33', thumbnail: 'https://i.ytimg.com/vi/34Na4j8AVgA/hqdefault.jpg', isOnline: true },
      { id: 'fJ9rUzIMcZQ', videoId: 'fJ9rUzIMcZQ', title: 'Bohemian Rhapsody', artist: 'Queen', duration: 359, durationStr: '5:59', thumbnail: 'https://i.ytimg.com/vi/fJ9rUzIMcZQ/hqdefault.jpg', isOnline: true },
      { id: 'hT_nvWreIhg', videoId: 'hT_nvWreIhg', title: 'Counting Stars', artist: 'OneRepublic', duration: 283, durationStr: '4:43', thumbnail: 'https://i.ytimg.com/vi/hT_nvWreIhg/hqdefault.jpg', isOnline: true },
      { id: '4NRXx6U8ABQ', videoId: '4NRXx6U8ABQ', title: 'Blinding Lights', artist: 'The Weeknd', duration: 200, durationStr: '3:20', thumbnail: 'https://i.ytimg.com/vi/4NRXx6U8ABQ/hqdefault.jpg', isOnline: true },
      { id: 'kJQP7kiw5Fk', videoId: 'kJQP7kiw5Fk', title: 'Despacito', artist: 'Luis Fonsi ft. Daddy Yankee', duration: 282, durationStr: '4:42', thumbnail: 'https://i.ytimg.com/vi/kJQP7kiw5Fk/hqdefault.jpg', isOnline: true },
      { id: 'YQHsXMglC9A', videoId: 'YQHsXMglC9A', title: 'Hello', artist: 'Adele', duration: 295, durationStr: '4:55', thumbnail: 'https://i.ytimg.com/vi/YQHsXMglC9A/hqdefault.jpg', isOnline: true },
      { id: 'nfWlot6h_JM', videoId: 'nfWlot6h_JM', title: 'Shake It Off', artist: 'Taylor Swift', duration: 241, durationStr: '4:01', thumbnail: 'https://i.ytimg.com/vi/nfWlot6h_JM/hqdefault.jpg', isOnline: true },
      { id: '09R8_2nJtjg', videoId: '09R8_2nJtjg', title: 'Sugar', artist: 'Maroon 5', duration: 300, durationStr: '5:00', thumbnail: 'https://i.ytimg.com/vi/09R8_2nJtjg/hqdefault.jpg', isOnline: true }
    ];
  }

  // One part of the start-up failing must not leave the rest of the app without buttons
  _startSteps(names) {
    names.forEach((name) => {
      try {
        this[name]();
      } catch (e) {
        console.error(`Start-up step ${name} failed:`, e);
      }
    });
  }

  async init() {
    this._startSteps(['_initVisualizer', '_initLyrics', '_setupWindowControls', '_setupSaveFlush',
      '_setupCoverFallback', '_setupNavigation', '_setupSearch', '_setupPlayerUI', '_setupAudioListeners',
      '_setupEqualizer', '_setupAudioEffectsUI', '_setupModals', '_setupShortcuts', '_setupLocalScanning']);

    try {
      await this._loadUserData();
    } catch (e) {
      console.error('Start-up step _loadUserData failed:', e);
    }
    this.userDataLoaded = true; // read by the Android screens (mobile-ui.js)
    // The covers of downloaded songs are saved (again) while there is internet, so they
    // show when listening offline
    if (!this._isOffline()) {
      setTimeout(() => {
        // The downloads' covers, and the covers the lists show for those same songs
        const downloaded = new Set((this.userData.downloads || []).map(d => d.id || d.videoId));
        const listed = [...(this.userData.favorites || []), ...(this.userData.playlists || []).flatMap(p => p.songs || [])]
          .filter(s => s && downloaded.has(s.id || s.videoId));
        this._cacheCovers([...(this.userData.downloads || []), ...listed]);
      }, 8000);
    }
    this._startSteps(['_renderHome', '_updateGreeting', '_setupSongMenu', '_setupListToolbars', '_setupNowPlaying',
      '_setupTrayAndMini', '_setupSettings', '_setupShortcutsHelp', '_setupCloseBehavior', '_setupFileDrop']);
    // Android: a YouTube link shared from another app
    window.chainsawAPI?.onSharedText?.((text) => {
      const url = (String(text).match(/https?:\/\/\S+/) || [])[0];
      const link = url && this._parseYouTubeLink(url);
      if (link) this._openYouTubeLink(link);
      else this._showToast('Solo se pueden abrir enlaces de YouTube o YouTube Music');
    });
    window.addEventListener('beforeunload', () => this._flushListening());
    this._loadHome(); // not awaited: the recommendations arrive while the app is usable

    // A startup problem may have happened before this page was listening
    window.chainsawAPI?.onResolverError((message) => this._showToast(message));
    const resolverError = await window.chainsawAPI?.getResolverError();
    if (resolverError) this._showToast(resolverError);
  }

  _initVisualizer() {
    const canvas = document.getElementById('ambientCanvas');
    if (canvas) {
      this.visualizer = new AudioVisualizer(canvas, this.audio);
      this.visualizer.start();
    }
  }

  _initLyrics() {
    const scrollContainer = document.getElementById('lyricsScrollContainer');
    this.lyrics = new LyricsEngine(scrollContainer, (seekTime) => {
      this.audio.seek(seekTime);
    });
  }

  _setupWindowControls() {
    document.getElementById('btnWinMinimize')?.addEventListener('click', () => {
      window.chainsawAPI?.minimize();
    });
    document.getElementById('btnWinMaximize')?.addEventListener('click', () => {
      window.chainsawAPI?.maximize();
    });
    document.getElementById('btnWinClose')?.addEventListener('click', () => {
      window.chainsawAPI?.close();
    });
  }

  _setupNavigation() {
    const navItems = document.querySelectorAll('.nav-item[data-view]');
    navItems.forEach(item => {
      item.addEventListener('click', () => {
        const view = item.getAttribute('data-view');
        this._detailStack = []; // the sidebar starts a fresh "back" history
        this.navigateTo(view);
      });
    });

    document.getElementById('btnHeroPlayTop')?.addEventListener('click', () => {
      // The first song shelf of YouTube Music's home, or the built-in list when offline
      const shelf = (this.homeShelves || []).find(sh => sh.items.some(i => i.kind === 'song'));
      const songs = shelf ? shelf.items.filter(i => i.kind === 'song') : this.trendingTracks;
      this.playQueue(songs, 0);
    });

    document.getElementById('btnHeroAddLocal')?.addEventListener('click', () => {
      this.handleSelectFolder();
    });

    // "Reproducir Todo" plays the list as shown (with its search and sort applied)
    document.getElementById('btnPlayAllFavs')?.addEventListener('click', () => {
      this.playAll(this._applyListView('favorites', this.userData.favorites));
    });

    document.getElementById('btnPlayAllRecent')?.addEventListener('click', () => {
      this.playAll(this._applyListView('recent', this.userData.history || []));
    });

    document.querySelectorAll('#recentModeBar [data-mode]').forEach(btn => {
      btn.addEventListener('click', () => {
        this.userData.settings = this.userData.settings || {};
        this.userData.settings.recentView = btn.getAttribute('data-mode');
        this._saveUserData();
        this._renderRecent();
      });
    });

    document.getElementById('btnPlayAllDownloads')?.addEventListener('click', () => {
      this.playAll(this._applyListView('downloads', this.userData.downloads || []));
    });

    document.getElementById('btnDeleteDownloads')?.addEventListener('click', (e) => {
      const r = e.currentTarget.getBoundingClientRect();
      this._openDeleteDownloadsMenu(r.left, r.bottom + 4);
    });
    document.getElementById('btnOpenDownloadsFolder')?.addEventListener('click', () => {
      window.chainsawAPI?.openDownloadsFolder();
    });

    document.getElementById('btnPlayCurrentPlaylist')?.addEventListener('click', () => {
      const pl = this.userData.playlists.find(p => p.id === this.selectedPlaylistId);
      if (pl) this.playAll(this._applyListView('playlist', pl.songs));
    });

    document.getElementById('btnDeletePlaylist')?.addEventListener('click', () => {
      this.deleteCurrentPlaylist();
    });
  }

  navigateTo(viewName, playlistId = null) {
    if (viewName !== 'albumDetail' && viewName !== 'artist') this._detailCurrent = null;
    this.activeView = viewName;
    this.selectedPlaylistId = playlistId;
    this._refreshBulkButtons();

    document.querySelectorAll('.nav-item').forEach(item => {
      if (item.getAttribute('data-view') === viewName) {
        item.classList.add('active');
      } else {
        item.classList.remove('active');
      }
    });

    document.querySelectorAll('.view-section').forEach(sec => sec.classList.remove('active'));
    const target = document.getElementById(`view${viewName.charAt(0).toUpperCase() + viewName.slice(1)}`);
    if (target) {
      target.classList.add('active');
    }

    if (viewName === 'home') {
      this._renderHomeRecent();
    } else if (viewName === 'stats') {
      this._renderStats();
    } else if (viewName === 'settings') {
      this._renderSettings();
    } else if (viewName === 'local') {
      this._renderLocalMusic();
    } else if (viewName === 'recent') {
      this._renderRecent();
    } else if (viewName === 'favorites') {
      this._renderFavorites();
    } else if (viewName === 'downloads') {
      this._renderDownloads();
    } else if (viewName === 'playlist' && playlistId) {
      this._renderPlaylistView(playlistId);
    }
  }

  _updateGreeting() {
    const hour = new Date().getHours();
    let greeting = 'Buenas noches';
    if (hour >= 6 && hour < 12) greeting = 'Buenos días';
    else if (hour >= 12 && hour < 20) greeting = 'Buenas tardes';
    const el = document.getElementById('greetingText');
    if (el) el.textContent = `${greeting}, disfruta de tu música`;
  }

  _renderHome() {
    const grid = document.getElementById('curatedCardsGrid');
    if (grid) {
      grid.innerHTML = this.curatedCollections.map(col => `
        <div class="music-card" data-query="${col.query}">
          <div class="card-cover-wrapper">
            <img class="card-cover" src="${col.cover}" alt="${col.title}" loading="lazy">
            <button class="card-play-btn" title="Reproducir colección">
              <svg viewBox="0 0 24 24"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
            </button>
          </div>
          <div class="card-title">${col.title}</div>
          <div class="card-artist">${col.subtitle}</div>
        </div>
      `).join('');

      grid.querySelectorAll('.music-card').forEach(card => {
        card.addEventListener('click', async () => {
          const query = card.getAttribute('data-query');
          this.executeSearch(query);
        });
      });
    }

    this._renderSongTable('trendingSongList', this.trendingTracks);
  }

  _setupSearch() {
    const searchInput = document.getElementById('globalSearchInput');
    const filterButtons = document.querySelectorAll('#viewSearch [data-filter]');
    filterButtons.forEach(btn => {
      btn.addEventListener('click', () => {
        this.searchFilter = btn.getAttribute('data-filter');
        filterButtons.forEach(b => b.classList.toggle('active', b === btn));
        if (this.currentSearchQuery) this.executeSearch(this.currentSearchQuery);
      });
    });

    document.getElementById('btnBackToSearch')?.addEventListener('click', () => this.goBack());
    document.getElementById('btnBackFromArtist')?.addEventListener('click', () => this.goBack());
    document.getElementById('btnPlayArtist')?.addEventListener('click', () => {
      if (this.currentArtist && this.currentArtist.songs.length > 0) this.playAll(this.currentArtist.songs);
    });
    document.getElementById('btnArtistAllSongs')?.addEventListener('click', () => {
      if (this.currentArtist && this.currentArtist.songsPlaylistId) this.openRemotePlaylist(this.currentArtist.songsPlaylistId);
    });

    document.getElementById('btnPlayFullAlbum')?.addEventListener('click', () => {
      if (this.currentAlbum && this.currentAlbum.tracks && this.currentAlbum.tracks.length > 0) {
        this.playAll(this.currentAlbum.tracks);
      }
    });

    if (!searchInput) return;

    searchInput.addEventListener('input', (e) => {
      const q = e.target.value.trim();
      clearTimeout(this.searchDebounceTimer);
      this._updateSuggestions(q);
      if (!q) return;

      this.searchDebounceTimer = setTimeout(() => {
        this.executeSearch(q);
      }, 450);
    });

    searchInput.addEventListener('focus', () => this._updateSuggestions(searchInput.value.trim()));
    // Delayed so a click on a suggestion lands before the list disappears
    searchInput.addEventListener('blur', () => setTimeout(() => this._hideSuggestions(), 150));

    searchInput.addEventListener('keydown', (e) => {
      const items = [...document.querySelectorAll('#searchSuggest .suggest-item')];
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (items.length === 0) return;
        e.preventDefault();
        const current = items.findIndex(i => i.classList.contains('active'));
        const next = e.key === 'ArrowDown'
          ? (current + 1) % items.length
          : (current - 1 + items.length) % items.length;
        items.forEach((item, i) => item.classList.toggle('active', i === next));
      } else if (e.key === 'Enter') {
        const active = items.find(i => i.classList.contains('active'));
        this._submitSearch(active ? active.dataset.value : searchInput.value.trim());
      } else if (e.key === 'Escape') {
        this._hideSuggestions();
      }
    });
  }

  // ════════════════════════════════════════════════════════════════
  //  Search suggestions and recent searches
  // ════════════════════════════════════════════════════════════════
  _submitSearch(query) {
    if (!query) return;
    const input = document.getElementById('globalSearchInput');
    clearTimeout(this.searchDebounceTimer);
    input.value = query;
    this._hideSuggestions();
    input.blur();
    this._rememberSearch(query);
    // Typing already searched (after a short pause): pressing Enter for the same text
    // only closes the keyboard instead of loading the same results again
    const shown = this.activeView === 'search' && this.currentSearchQuery === query
      && document.getElementById('searchResultsTitle')?.textContent === `Resultados para "${query}"`;
    if (!shown) this.executeSearch(query);
  }

  _rememberSearch(query) {
    const history = this.userData.searchHistory || [];
    this.userData.searchHistory = [query, ...history.filter(h => h.toLowerCase() !== query.toLowerCase())].slice(0, 10);
    this._saveUserData();
  }

  // Empty box: recent searches. While typing: matching recent searches, then YouTube Music suggestions
  _updateSuggestions(query) {
    const reqId = ++this._suggestReq;
    clearTimeout(this._suggestTimer);
    const history = this.userData.searchHistory || [];
    if (!query) {
      this._showSuggestions(history.map(value => ({ value, kind: 'history' })), true);
      return;
    }

    const lower = query.toLowerCase();
    const fromHistory = history
      .filter(h => h.toLowerCase().startsWith(lower) && h.toLowerCase() !== lower)
      .slice(0, 3)
      .map(value => ({ value, kind: 'history' }));
    this._showSuggestions(fromHistory);

    this._suggestTimer = setTimeout(async () => {
      try {
        const res = await window.chainsawAPI.getSuggestions(query);
        if (reqId !== this._suggestReq) return;
        const seen = new Set(fromHistory.map(i => i.value.toLowerCase()));
        const online = (res?.suggestions || [])
          .filter(s => typeof s === 'string' && !seen.has(s.toLowerCase()))
          .slice(0, 7)
          .map(value => ({ value, kind: 'suggestion' }));
        this._showSuggestions([...fromHistory, ...online]);
      } catch (e) {}
    }, 200);
  }

  _showSuggestions(items, showClear = false) {
    const box = document.getElementById('searchSuggest');
    const input = document.getElementById('globalSearchInput');
    if (!box || document.activeElement !== input || items.length === 0) {
      this._hideSuggestions();
      return;
    }
    const icon = (kind) => kind === 'history'
      ? '<svg viewBox="0 0 24 24" fill="none" stroke-width="2"><circle cx="12" cy="12" r="9"></circle><polyline points="12 7 12 12 15 14"></polyline></svg>'
      : '<svg viewBox="0 0 24 24" fill="none" stroke-width="2"><circle cx="11" cy="11" r="7"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>';
    box.innerHTML = `
      ${showClear ? '<div class="suggest-heading">Búsquedas recientes</div>' : ''}
      ${items.map(item => `
        <div class="suggest-item" role="option" data-value="${this.escapeHTML(item.value)}">${icon(item.kind)}<span>${this.escapeHTML(item.value)}</span></div>
      `).join('')}
      ${showClear ? '<div class="suggest-clear" data-clear>Borrar historial de búsqueda</div>' : ''}
    `;
    box.classList.add('open');
    // mousedown (not click) so the input doesn't lose focus first
    box.querySelectorAll('.suggest-item').forEach(el => {
      el.addEventListener('mousedown', (e) => {
        e.preventDefault();
        this._submitSearch(el.dataset.value);
      });
    });
    box.querySelector('[data-clear]')?.addEventListener('mousedown', (e) => {
      e.preventDefault();
      this.userData.searchHistory = [];
      this._saveUserData();
      this._hideSuggestions();
    });
  }

  _hideSuggestions() {
    const box = document.getElementById('searchSuggest');
    if (box) {
      box.classList.remove('open');
      box.innerHTML = '';
    }
  }

  async executeSearch(query) {
    if (!query) return;
    // A pasted YouTube / YouTube Music link opens the song or playlist directly
    const link = this._parseYouTubeLink(query);
    if (link) {
      this._openYouTubeLink(link);
      return;
    }
    this.currentSearchQuery = query;
    // Only the latest search may draw results; the filter can change while one is running
    const searchId = ++this._searchReq;
    const filter = this.searchFilter;
    this.navigateTo('search');

    const titleEl = document.getElementById('searchResultsTitle');
    const subEl = document.getElementById('searchResultsSubtitle');
    const tableEl = document.getElementById('searchSongTable');
    const tableBody = document.getElementById('searchSongList');
    const albumsGrid = document.getElementById('searchAlbumsGrid');

    if (titleEl) titleEl.textContent = `Resultados para "${query}"`;

    const showsGrid = filter === 'albums' || filter === 'artists' || filter === 'playlists';
    if (showsGrid) {
      if (subEl) subEl.textContent = { albums: 'Buscando álbumes oficiales...', artists: 'Buscando artistas...', playlists: 'Buscando playlists...' }[filter];
      if (tableEl) tableEl.style.display = 'none';
      if (albumsGrid) {
        albumsGrid.style.display = 'grid';
        albumsGrid.innerHTML = `<div style="grid-column: 1 / -1; text-align: center; padding: 40px;"><div class="spinner" style="margin: 0 auto 10px;"></div>Buscando...</div>`;
      }
    }

    // Downloaded songs that match are shown first, without waiting for the network
    const localMatches = showsGrid ? [] : this._searchDownloads(query);

    if (!showsGrid) {
      if (subEl) subEl.textContent = 'Buscando canciones oficiales de estudio (sin versiones de video)...';
      if (albumsGrid) albumsGrid.style.display = 'none';
      if (tableEl) tableEl.style.display = 'table';
      if (localMatches.length > 0) {
        this.searchResults = localMatches;
        this._renderSongTable('searchSongList', localMatches);
      } else if (tableBody) {
        tableBody.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 40px;"><div class="spinner" style="margin: 0 auto 10px;"></div>Buscando canciones de estudio...</td></tr>`;
      }
    }

    try {
      const res = await window.chainsawAPI?.searchMusic(query, filter);
      if (searchId !== this._searchReq) return;
      if (filter === 'albums') {
        const albums = res?.albums || [];
        if (subEl) subEl.textContent = `${albums.length} álbumes oficiales encontrados`;
        this._renderAlbumsGrid(albums);
      } else if (filter === 'playlists') {
        const playlists = (res?.playlists || []).map(p => ({ ...p, kind: 'playlist', subtitle: p.author || 'Playlist' }));
        if (subEl) subEl.textContent = `${playlists.length} playlists encontradas`;
        if (playlists.length === 0) {
          albumsGrid.innerHTML = `<div style="grid-column: 1 / -1; text-align: center; padding: 30px; color: var(--text-dim);">No se encontraron playlists para esta búsqueda.</div>`;
        } else {
          this._renderCards(albumsGrid, playlists);
        }
      } else if (filter === 'artists') {
        const artists = (res?.artists || []).map(a => ({ ...a, kind: 'artist', title: a.name, subtitle: 'Artista' }));
        if (subEl) subEl.textContent = `${artists.length} artistas encontrados`;
        if (artists.length === 0) {
          albumsGrid.innerHTML = `<div style="grid-column: 1 / -1; text-align: center; padding: 30px; color: var(--text-dim);">No se encontraron artistas para esta búsqueda.</div>`;
        } else {
          this._renderCards(albumsGrid, artists);
        }
      } else {
        const localIds = new Set(localMatches.map(s => s.id || s.videoId));
        const online = (res?.songs || []).filter(s => !localIds.has(s.id || s.videoId));
        const songs = [...localMatches, ...online];
        if (subEl) {
          subEl.textContent = localMatches.length > 0
            ? `${localMatches.length} descargadas • ${online.length} pistas oficiales de estudio`
            : `${online.length} pistas oficiales de estudio`;
        }
        this.searchResults = songs;
        this._renderSongTable('searchSongList', songs);
      }
    } catch (err) {
      if (searchId !== this._searchReq) return;
      if (subEl) {
        subEl.textContent = localMatches.length > 0
          ? `${localMatches.length} descargadas • Error en la búsqueda online`
          : 'Error en la búsqueda';
      }
    }
  }

  // { videoId } or { playlistId } from a YouTube / YouTube Music link, or null
  _parseYouTubeLink(text) {
    let url;
    try {
      url = new URL(String(text).trim());
    } catch (e) {
      return null;
    }
    if (!/^https?:$/.test(url.protocol)) return null;
    const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
    const isVideoId = (id) => /^[A-Za-z0-9_-]{11}$/.test(id || '');
    let videoId = null;
    if (host === 'youtu.be') {
      videoId = url.pathname.slice(1).split('/')[0];
    } else if (host === 'youtube.com') {
      videoId = url.searchParams.get('v') || (url.pathname.match(/^\/(shorts|embed|live)\/([^/]+)/) || [])[2];
    } else {
      return null;
    }
    if (isVideoId(videoId)) return { videoId };
    const list = url.searchParams.get('list');
    if (list && /^[A-Za-z0-9_-]{2,64}$/.test(list)) return { playlistId: list };
    return null;
  }

  async _openYouTubeLink(link) {
    this._hideSuggestions();
    if (link.playlistId) {
      this.openRemotePlaylist(link.playlistId);
      return;
    }
    this._showToast('Abriendo la canción del enlace…');
    try {
      const info = await window.chainsawAPI.resolveStream(link.videoId);
      const song = {
        id: link.videoId,
        videoId: link.videoId,
        title: info?.title || 'Canción de YouTube',
        artist: info?.artist || '',
        album: info?.album || '',
        duration: Number(info?.duration) || 0,
        thumbnail: info?.thumbnail || `https://i.ytimg.com/vi/${link.videoId}/hqdefault.jpg`,
        isOnline: true
      };
      this.playFromList([song], 0);
    } catch (e) {
      this._showToast('No se pudo abrir ese enlace de YouTube');
    }
  }

  _searchDownloads(query) {
    const normalize = (str) => String(str || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
    const wordsOf = (str) => normalize(str).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const terms = wordsOf(query);
    if (terms.length === 0) return [];
    const wanted = terms.join(' ');
    // Whole words, or the start of a word from 4 letters on: "ado" is the singer, not the
    // middle of "Morado". Japanese or Chinese text has no spaces: anywhere counts there.
    const matches = (words, term) => words.some(w => w === term
      || (term.length >= 4 && w.startsWith(term))
      || (/[^\u0000-\u024f]/.test(term) && w.includes(term)));
    const rank = (song) => {
      if (wordsOf(song.title).join(' ') === wanted) return 0;
      const artists = this._recordingArtists(song.artist).map(a => wordsOf(a).join(' '));
      if (artists[0] === wanted) return 1;
      if (artists.includes(wanted)) return 2;
      return 3;
    };
    return (this.userData.downloads || [])
      .filter((song) => {
        const words = wordsOf(`${song.title || ''} ${song.artist || ''} ${song.album || ''}`);
        return terms.every(t => matches(words, t));
      })
      .map((song, i) => ({ song, i, r: rank(song) }))
      .sort((a, b) => a.r - b.r || a.i - b.i)
      .map(x => x.song);
  }

  _renderAlbumsGrid(albums) {
    const grid = document.getElementById('searchAlbumsGrid');
    if (!grid) return;

    if (!albums || albums.length === 0) {
      grid.innerHTML = `<div style="grid-column: 1 / -1; text-align: center; padding: 30px; color: var(--text-dim);">No se encontraron álbumes oficiales para esta búsqueda.</div>`;
      return;
    }

    grid.innerHTML = albums.map(a => `
      <div class="music-card" data-browseid="${this.escapeHTML(a.browseId)}">
        <div class="card-cover-wrapper">
          <img class="card-cover" src="${this.escapeHTML(a.thumbnail || 'assets/default-cover.svg')}" alt="${this.escapeHTML(a.title)}" loading="lazy">
          <button class="card-play-btn" title="Ver álbum">
            <svg viewBox="0 0 24 24"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
          </button>
        </div>
        <div class="card-title">${this.escapeHTML(a.title)}</div>
        <div class="card-artist">${this.escapeHTML(a.artist)}${a.year ? ` • ${this.escapeHTML(a.year)}` : ''}</div>
      </div>
    `).join('');

    grid.querySelectorAll('.music-card').forEach(card => {
      card.addEventListener('click', () => {
        const bid = card.getAttribute('data-browseid');
        this.openAlbum(bid);
      });
    });
  }

  // Albums and YouTube Music playlists share the detail view
  _showCollectionLoading(badge, loadingText) {
    const listEl = document.getElementById('albumTracksList');
    document.getElementById('albumDetailBadge').textContent = badge;
    document.getElementById('albumDetailTitle').textContent = loadingText;
    const artistEl = document.getElementById('albumDetailArtist');
    artistEl.textContent = 'Obteniendo pistas...';
    artistEl.classList.remove('artist-link');
    artistEl.onclick = null;
    if (listEl) {
      listEl.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 40px;"><div class="spinner" style="margin: 0 auto 10px;"></div>Cargando lista de pistas...</td></tr>`;
    }
  }

  _showCollection({ title, subtitle, thumbnail, tracks, playLabel, artistId, sourceId, description, kind }) {
    this.currentAlbum = { title, tracks, thumbnail, sourceId, description, kind };
    this._refreshBulkButtons();
    const coverEl = document.getElementById('albumDetailCover');
    coverEl.onerror = () => { coverEl.src = 'assets/default-cover.svg'; };
    coverEl.src = thumbnail || 'assets/default-cover.svg';
    document.getElementById('albumDetailTitle').textContent = title;
    const artistEl = document.getElementById('albumDetailArtist');
    artistEl.textContent = subtitle;
    artistEl.classList.toggle('artist-link', !!artistId);
    artistEl.onclick = artistId ? () => this.openArtist(artistId) : null;
    const playBtnLabel = document.querySelector('#btnPlayFullAlbum span');
    if (playBtnLabel) playBtnLabel.textContent = playLabel;
    this._renderSongTable('albumTracksList', tracks);
  }

  async openAlbum(browseId, fromBack = false) {
    if (!browseId) return;
    const albumId = ++this._albumReq;
    this._enterDetail('albumDetail', (fb) => this.openAlbum(browseId, fb), fromBack);
    this._showCollectionLoading('Álbum Oficial de Estudio', 'Cargando álbum...');

    try {
      const albumData = await this._cachedBrowse(`album:${browseId}`, () => window.chainsawAPI?.getAlbum(browseId));
      if (albumId !== this._albumReq) return;
      if (albumData && albumData.tracks) {
        this._showCollection({
          title: albumData.title,
          subtitle: `${albumData.artist} • ${albumData.year || ''} • ${albumData.tracks.length} canciones`,
          thumbnail: albumData.thumbnail,
          tracks: albumData.tracks,
          playLabel: 'Reproducir Álbum',
          artistId: albumData.artistId,
          sourceId: browseId,
          kind: 'album',
          description: `Álbum de ${albumData.artist}${albumData.year ? ' · ' + albumData.year : ''}`
        });
      } else {
        document.getElementById('albumDetailTitle').textContent = 'Error al cargar el álbum';
      }
    } catch (e) {
      if (albumId !== this._albumReq) return;
      document.getElementById('albumDetailTitle').textContent = 'Error de conexión';
    }
  }

  async openRemotePlaylist(playlistId, fromBack = false) {
    if (!playlistId) return;
    const albumId = ++this._albumReq;
    this._enterDetail('albumDetail', (fb) => this.openRemotePlaylist(playlistId, fb), fromBack);
    this._showCollectionLoading('Playlist de YouTube Music', 'Cargando playlist...');

    try {
      const res = await this._cachedBrowse(`playlist:${playlistId}`, () => window.chainsawAPI.getPlaylist(playlistId));
      if (albumId !== this._albumReq) return;
      const pl = res.playlist;
      this._showCollection({
        title: pl.title,
        subtitle: `${pl.author ? pl.author + ' • ' : ''}${pl.tracks.length} canciones`,
        thumbnail: pl.thumbnail,
        tracks: pl.tracks,
        playLabel: 'Reproducir',
        sourceId: playlistId,
        kind: 'remote',
        description: pl.author ? `Guardada de YouTube Music · ${pl.author}` : 'Guardada de YouTube Music'
      });
    } catch (e) {
      if (albumId !== this._albumReq) return;
      document.getElementById('albumDetailTitle').textContent = 'No se pudo cargar la playlist';
      document.getElementById('albumDetailArtist').textContent = '';
    }
  }

  // ════════════════════════════════════════════════════════════════
  //  Detail pages (album, playlist, artist) and "back"
  // ════════════════════════════════════════════════════════════════
  // Each detail page remembers how to reopen the page it was opened from, so "Volver"
  // works through album → artist → album chains even though they share views.
  _enterDetail(viewName, reopen, fromBack) {
    if (!fromBack) {
      this._detailStack.push(this._detailCurrent
        ? { reopen: this._detailCurrent }
        : { view: this.activeView, playlistId: this.selectedPlaylistId });
      if (this._detailStack.length > 30) this._detailStack.shift();
    }
    this.navigateTo(viewName);
    this._detailCurrent = reopen;
  }

  goBack() {
    const entry = this._detailStack.pop();
    if (!entry) {
      this.navigateTo('home');
    } else if (entry.reopen) {
      entry.reopen(true);
    } else {
      this.navigateTo(entry.view, entry.playlistId);
    }
  }

  // Browse results (artist, album, playlist, mood) are kept for 30 minutes
  async _cachedBrowse(key, load) {
    const hit = this._browseCache.get(key);
    if (hit && hit.expiresAt > Date.now()) return hit.data;
    const data = await load();
    if (data && !data.error) this._browseCache.set(key, { data, expiresAt: Date.now() + 30 * 60 * 1000 });
    return data;
  }

  // ════════════════════════════════════════════════════════════════
  //  Artist page
  // ════════════════════════════════════════════════════════════════
  _canOpenArtist(song) {
    if (!song) return false;
    if (song.artistId) return true;
    const name = this.cleanArtistName(song.artist, song.title);
    return !!song.videoId && !/^Artista( Desconocido)?$/i.test(name);
  }

  // Songs saved before artist links existed only have a name: look it up
  async openArtistFor(song) {
    if (!this._canOpenArtist(song)) return;
    if (song.artistId) {
      this.openArtist(song.artistId);
      return;
    }
    const name = this.cleanArtistName(song.artist, song.title).split(',')[0].trim();
    try {
      const res = await window.chainsawAPI?.searchMusic(name, 'artists');
      const first = res?.artists?.[0];
      if (first) {
        this.openArtist(first.browseId);
        return;
      }
    } catch (e) {}
    this._showToast(`No se encontró la página de "${name}"`);
  }

  async openArtist(browseId, fromBack = false) {
    if (!browseId) return;
    const reqId = ++this._artistReq;
    this._enterDetail('artist', (fb) => this.openArtist(browseId, fb), fromBack);

    const nameEl = document.getElementById('artistName');
    const imgEl = document.getElementById('artistImage');
    nameEl.textContent = 'Cargando artista...';
    document.getElementById('artistListeners').textContent = '';
    document.getElementById('artistDescription').textContent = '';
    imgEl.src = 'assets/default-cover.svg';
    document.getElementById('artistSongList').innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 40px;"><div class="spinner" style="margin: 0 auto 10px;"></div>Cargando canciones...</td></tr>`;
    document.getElementById('artistAlbumsRow').innerHTML = '';
    document.getElementById('artistSinglesRow').innerHTML = '';

    try {
      const res = await this._cachedBrowse(`artist:${browseId}`, () => window.chainsawAPI.getArtist(browseId));
      if (reqId !== this._artistReq) return;
      const artist = res.artist;
      this.currentArtist = artist;
      nameEl.textContent = artist.name;
      imgEl.src = artist.thumbnail || 'assets/default-cover.svg';
      document.getElementById('artistListeners').textContent = artist.listeners;
      document.getElementById('artistDescription').textContent = artist.description;
      document.getElementById('btnArtistAllSongs').style.display = artist.songsPlaylistId ? '' : 'none';
      this._renderSongTable('artistSongList', artist.songs);

      const release = (r) => ({ ...r, kind: 'album', subtitle: [r.year, r.type].filter(Boolean).join(' • ') });
      document.getElementById('artistAlbumsSection').style.display = artist.albums.length ? '' : 'none';
      document.getElementById('artistSinglesSection').style.display = artist.singles.length ? '' : 'none';
      this._renderCards(document.getElementById('artistAlbumsRow'), artist.albums.map(release));
      this._renderCards(document.getElementById('artistSinglesRow'), artist.singles.map(release));
    } catch (e) {
      if (reqId !== this._artistReq) return;
      nameEl.textContent = 'No se pudo cargar el artista';
      document.getElementById('artistSongList').innerHTML = '';
    }
  }

  // ════════════════════════════════════════════════════════════════
  //  Cards (home shelves, artist releases, search, moods)
  // ════════════════════════════════════════════════════════════════
  // Card kinds: song (plays, continuing with the songs of the row), album,
  // playlist (YouTube Music), artist, mood (category of playlists)
  _cardKind(item) {
    if (item.kind) return item.kind;
    if (item.isAlbum && item.browseId) return 'album';
    if (item.playlistId) return 'playlist';
    return 'song';
  }

  _renderCards(container, items) {
    if (!container) return;
    container.innerHTML = items.map((item, i) => {
      const kind = this._cardKind(item);
      const subtitle = item.subtitle ?? (kind === 'song' ? this.cleanArtistName(item.artist, item.title) : '');
      return `
        <div class="music-card shelf-card${kind === 'artist' ? ' artist-card' : ''}" data-i="${i}">
          <div class="card-cover-wrapper">
            <img class="card-cover" src="${this.escapeHTML(item.cover || item.thumbnail || 'assets/default-cover.svg')}" alt="" loading="lazy">
            ${kind === 'artist' ? '' : `
            <button class="card-play-btn" title="${kind === 'song' ? 'Reproducir' : 'Abrir'}">
              <svg viewBox="0 0 24 24"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
            </button>`}
          </div>
          <div class="card-title">${this.escapeHTML(item.title || item.name)}</div>
          <div class="card-artist">${this.escapeHTML(subtitle)}</div>
        </div>
      `;
    }).join('');

    container.querySelectorAll('.shelf-card').forEach(card => {
      const item = items[Number(card.dataset.i)];
      card.addEventListener('click', () => this._openCard(items, item));
      if (this._cardKind(item) === 'song') {
        card.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          this.openSongMenu(item, e.clientX, e.clientY);
        });
      }
    });
  }

  _openCard(items, item) {
    switch (this._cardKind(item)) {
      case 'song': {
        const songs = items.filter(x => this._cardKind(x) === 'song');
        if (!this._isPlayable(item)) {
          this._showToast(`"${item.title || 'Esta canción'}" no está disponible para reproducir`);
          return;
        }
        this.playFromList(songs, songs.indexOf(item));
        break;
      }
      case 'album': this.openAlbum(item.browseId); break;
      case 'playlist': this.openRemotePlaylist(item.playlistId); break;
      case 'artist': this.openArtist(item.browseId); break;
      // Artists known only by name (from statistics): looked up by name
      case 'artistName': this.openArtistFor({ artist: item.title, title: '', videoId: 'by-name' }); break;
      case 'mood': this.showMoodPlaylists(item); break;
      case 'smart': this.openSmartPlaylist(item.smartId); break;
    }
  }

  // ════════════════════════════════════════════════════════════════
  //  Automatic playlists from the listening statistics ("Hechas para ti")
  // ════════════════════════════════════════════════════════════════
  // ════════════════════════════════════════════════════════════════
  //  Library clean-up on start
  // ════════════════════════════════════════════════════════════════
  // - "Mis Favoritas", the playlist older versions created by themselves, is the same
  //   idea as Favoritos (the heart): its songs move there and the playlist goes away.
  // - The same song twice in one list (favorites, a playlist, downloads) stays once.
  // - Downloaded files found in the folder without a record (the app was closed or
  //   frozen while it downloaded) get their YouTube id back from the file name
  //   ("Title-<id>.m4a"), so they are not downloaded again.
  // Returns true when something changed.
  _tidyLibrary() {
    const data = this.userData;
    let changed = false;
    const keyOf = s => s && (s.id || s.videoId);
    const unique = (list, extraKey) => {
      if (!Array.isArray(list)) return [];
      const seen = new Set();
      const out = list.filter((s) => {
        const keys = [keyOf(s), extraKey && extraKey(s)].filter(Boolean);
        if (!s || keys.length === 0) return !!s;
        if (keys.some(k => seen.has(k))) return false;
        keys.forEach(k => seen.add(k));
        return true;
      });
      if (out.length !== list.length) changed = true;
      return out;
    };

    if (!Array.isArray(data.favorites)) data.favorites = [];
    if (!Array.isArray(data.playlists)) data.playlists = [];
    const isOldFavorites = p => p && (p.id === 'pl_default_1' || String(p.name || '').trim().toLowerCase() === 'mis favoritas');
    data.playlists.filter(isOldFavorites).forEach((pl) => {
      data.favorites.push(...(Array.isArray(pl.songs) ? pl.songs : []).map(s => ({ ...s })));
      window.chainsawAPI?.removePlaylistCover?.(pl.id)?.catch?.(() => {});
      changed = true;
    });
    data.playlists = data.playlists.filter(p => !isOldFavorites(p));

    // Downloads first: their ids are fixed before the lists are compared
    const VIDEO_ID_IN_NAME = /-([A-Za-z0-9_-]{11})\.[A-Za-z0-9]+$/;
    (data.downloads || []).forEach((d) => {
      if (!d || d.videoId) return;
      const m = String(d.path || d.filePath || '').match(VIDEO_ID_IN_NAME);
      if (!m) return;
      d.videoId = m[1];
      d.id = m[1];
      changed = true;
    });
    data.downloads = unique(data.downloads, d => d.path || d.filePath);
    data.favorites = unique(data.favorites);
    data.playlists.forEach((pl) => { pl.songs = unique(pl.songs); });
    return changed;
  }

  // Plays, first and last listen of every song counted in the statistics. Songs counted
  // before the dates were recorded get them from their monthly buckets.
  _songListenHistory() {
    const stats = this._stats();
    const info = {};
    Object.entries(stats.months).forEach(([key, bucket]) => {
      const [y, m] = key.split('-').map(Number);
      const start = new Date(y, m - 1, 1).getTime();
      const end = new Date(y, m, 0, 23, 59).getTime();
      Object.entries(bucket.plays || {}).forEach(([id, n]) => {
        const e = info[id] || (info[id] = { plays: 0, first: Infinity, last: 0 });
        e.plays += n;
        e.first = Math.min(e.first, start);
        e.last = Math.max(e.last, end);
      });
    });
    Object.entries(info).forEach(([id, e]) => {
      const song = stats.songs[id];
      if (!song) { delete info[id]; return; }
      if (song.firstPlayed) e.first = song.firstPlayed;
      if (song.lastPlayed) e.last = Math.min(song.lastPlayed, Date.now());
      e.song = song;
    });
    return Object.values(info);
  }

  _smartPlaylists() {
    const DAY = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const all = this._songListenHistory();
    const byPlays = (a, b) => b.plays - a.plays;
    const lists = [
      {
        smartId: 'top',
        title: 'Tus más escuchadas',
        description: 'Las canciones que más has escuchado',
        songs: all.filter(e => e.plays >= 2).sort(byPlays)
      },
      {
        smartId: 'new',
        title: 'Descubrimientos recientes',
        description: 'Lo que empezaste a escuchar en los últimos 30 días',
        songs: all.filter(e => now - e.first <= 30 * DAY).sort(byPlays)
      },
      {
        smartId: 'forgotten',
        title: 'Para recordar',
        description: 'Te gustaban, pero llevas más de 45 días sin oírlas',
        songs: all.filter(e => e.plays >= 3 && now - e.last > 45 * DAY).sort(byPlays)
      }
    ];
    return lists
      .map(l => ({ ...l, songs: l.songs.slice(0, 50).map(e => e.song) }))
      .filter(l => l.songs.length >= 5);
  }

  _renderHomeSmart() {
    const section = document.getElementById('homeSmartSection');
    if (!section) return;
    const lists = this._smartPlaylists();
    section.style.display = lists.length ? '' : 'none';
    this._renderCards(document.getElementById('homeSmartRow'), lists.map(l => ({
      kind: 'smart',
      smartId: l.smartId,
      title: l.title,
      subtitle: `${l.songs.length} canciones`,
      thumbnail: l.songs.find(s => s.thumbnail || s.cover)?.thumbnail || l.songs.find(s => s.cover)?.cover || ''
    })));
  }

  openSmartPlaylist(smartId, fromBack = false) {
    const list = this._smartPlaylists().find(l => l.smartId === smartId);
    if (!list) {
      this._showToast('Esa lista todavía no tiene canciones');
      return;
    }
    ++this._albumReq;
    this._enterDetail('albumDetail', (fb) => this.openSmartPlaylist(smartId, fb), fromBack);
    this._showCollection({
      title: list.title,
      subtitle: `Hecha para ti • ${list.songs.length} canciones`,
      thumbnail: list.songs.find(s => s.thumbnail)?.thumbnail || '',
      tracks: list.songs,
      playLabel: 'Reproducir',
      sourceId: `smart:${smartId}`,
      kind: 'smart',
      description: list.description
    });
  }

  // ════════════════════════════════════════════════════════════════
  //  Dynamic home: recently played, YouTube Music shelves, moods & genres
  // ════════════════════════════════════════════════════════════════
  _renderHomeRecent() {
    const history = (this.userData.history || []).slice(0, 12);
    document.getElementById('homeRecentSection').style.display = history.length ? '' : 'none';
    this._renderCards(document.getElementById('homeRecentRow'), history);
    this._renderHomeSmart();
  }

  async _loadHome() {
    this._renderHomeRecent();
    const shelvesEl = document.getElementById('homeShelves');
    try {
      const res = await window.chainsawAPI.getHome();
      // Albums are left out of the recommendations: YouTube Music's playlists (and mixes)
      // change over time, an album is always the same
      const shelves = (res?.shelves || [])
        .map(sh => ({ ...sh, items: (sh.items || []).filter(item => this._cardKind(item) !== 'album') }))
        .filter(sh => sh.items.length > 0);
      if (shelves.length === 0) throw new Error('Sin recomendaciones');
      this.homeShelves = shelves;
      shelvesEl.innerHTML = shelves.map((sh, i) => `
        <div class="section-header"><div><h2 class="section-title">${this.escapeHTML(sh.title)}</h2></div></div>
        <div class="shelf-row" data-shelf="${i}"></div>
      `).join('');
      shelvesEl.querySelectorAll('.shelf-row').forEach(row => {
        this._renderCards(row, shelves[Number(row.dataset.shelf)].items);
      });
      document.getElementById('homeFallback').style.display = 'none';
    } catch (e) {
      // Offline or YouTube Music unavailable: the built-in collections and trending list
      console.warn('Home recommendations unavailable:', e);
      shelvesEl.innerHTML = '';
      document.getElementById('homeFallback').style.display = '';
    }
    this._loadMoods();
  }

  async _loadMoods() {
    const section = document.getElementById('homeMoodsSection');
    try {
      const res = await this._cachedBrowse('moods', () => window.chainsawAPI.getMoods());
      const categories = res?.categories || [];
      if (categories.length === 0) throw new Error('Sin categorías');
      const container = document.getElementById('homeMoods');
      container.innerHTML = categories.map((cat, c) => `
        <div class="mood-group-title">${this.escapeHTML(cat.title)}</div>
        <div class="mood-chips">
          ${cat.items.map((m, i) => `<button class="mood-chip" data-c="${c}" data-i="${i}">${this.escapeHTML(m.title)}</button>`).join('')}
        </div>
      `).join('');
      container.querySelectorAll('.mood-chip').forEach(chip => {
        chip.addEventListener('click', () => {
          this.showMoodPlaylists(categories[Number(chip.dataset.c)].items[Number(chip.dataset.i)]);
        });
      });
      section.style.display = '';
    } catch (e) {
      section.style.display = 'none';
    }
  }

  // Playlists of a mood or genre, shown in the search view like a result
  async showMoodPlaylists(mood) {
    const searchId = ++this._searchReq;
    this.currentSearchQuery = '';
    this.navigateTo('search');
    const subEl = document.getElementById('searchResultsSubtitle');
    const grid = document.getElementById('searchAlbumsGrid');
    document.getElementById('searchResultsTitle').textContent = mood.title;
    subEl.textContent = 'Cargando playlists...';
    document.getElementById('searchSongTable').style.display = 'none';
    grid.style.display = 'grid';
    grid.innerHTML = `<div style="grid-column: 1 / -1; text-align: center; padding: 40px;"><div class="spinner" style="margin: 0 auto 10px;"></div>Cargando...</div>`;

    try {
      const res = await this._cachedBrowse(`mood:${mood.params}`, () => window.chainsawAPI.getMoodPlaylists(mood.params));
      if (searchId !== this._searchReq) return;
      const playlists = (res?.playlists || []).map(p => ({ ...p, kind: 'playlist' }));
      subEl.textContent = `${playlists.length} playlists`;
      this._renderCards(grid, playlists);
    } catch (e) {
      if (searchId !== this._searchReq) return;
      subEl.textContent = 'No se pudieron cargar las playlists';
      grid.innerHTML = '';
    }
  }

  // mode: null | 'downloads' (delete-file button) | 'playlist' (remove-from-playlist button)
  // Song tables can hold thousands of rows (a big local library): the first rows are
  // drawn at once and the rest in batches on the next frames, and the table has one set
  // of listeners instead of two per row.
  _renderSongTable(tbodyId, songList, mode = null) {
    const isDownloadsView = mode === 'downloads';
    const tbody = document.getElementById(tbodyId);
    if (!tbody) return;
    tbody._renderToken = (tbody._renderToken || 0) + 1;
    tbody._onRowMove = null; // drag and drop is enabled again by _enableRowReorder when allowed

    if (!songList || songList.length === 0) {
      tbody._songTable = null;
      tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 30px; color: var(--text-dim);">No hay canciones disponibles</td></tr>`;
      return;
    }

    const keyOf = (s) => s && (s.id || s.videoId);
    const favIds = new Set((this.userData.favorites || []).map(keyOf));
    const current = this.audio.currentTrack;
    const playingId = current ? (current.id || current.videoId) : null;

    const rowHtml = (song, index) => {
      const id = song.id || song.videoId;
      const isFav = favIds.has(id);
      const isDownloaded = !!this._downloadFor(song);
      const isDownloading = this.downloadingIds.has(id);
      const isPlaying = playingId !== null && playingId === id;
      const coverUrl = this._coverOf(song);
      const cleanArtist = this.cleanArtistName(song.artist, song.title);
      const durationStr = song.durationStr || (song.duration ? this.formatSeconds(song.duration) : '');
      const isUnavailable = !this._isPlayable(song);
      const hasArtistLink = this._canOpenArtist(song);

      let downloadBtnHtml = '';
      if (isDownloadsView) {
        downloadBtnHtml = `
          <button class="btn-icon-cell" data-action="delete-dl" title="Eliminar archivo descargado" style="color: #f43f5e;">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
          </button>
        `;
      } else if (isDownloaded || song.videoId) {
        downloadBtnHtml = `
          <button class="btn-icon-cell ${isDownloaded ? 'downloaded' : ''}" data-action="download" title="${isDownloaded ? 'Descargada (Offline)' : 'Descargar para escuchar sin internet'}">
            ${isDownloading ? 
              `<div class="spinner" style="width: 14px; height: 14px; border-width: 2px;"></div>` : 
              (isDownloaded ? 
                `<svg viewBox="0 0 24 24" fill="none" stroke="#34d399" stroke-width="2.5"><polyline points="20 6 9 17 4 12"></polyline></svg>` : 
                `<svg viewBox="0 0 24 24" fill="none" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`
              )
            }
          </button>
        `;
      }

      return `
        <tr class="song-row ${isPlaying ? 'playing' : ''} ${isUnavailable ? 'unavailable' : ''}" data-index="${index}" data-id="${this.escapeHTML(id)}"${isUnavailable ? ' title="No disponible para reproducir"' : ''}>
          <td class="song-cell-index">
            <span class="song-num">${index + 1}</span>
            <svg class="song-row-play-icon" viewBox="0 0 24 24"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
          </td>
          <td>
            <div class="song-cell-info">
              <img class="song-table-cover" src="${this.escapeHTML(coverUrl)}" alt="Cover" loading="lazy">
              <div class="song-title-group">
                <span class="song-cell-title"><span class="song-dl-badge" title="Descargada: suena sin internet"${isDownloaded ? '' : ' hidden'}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M12 4v11"></path><polyline points="7 11 12 16 17 11"></polyline><line x1="6" y1="20" x2="18" y2="20"></line></svg></span>${this.escapeHTML(song.title)}</span>
                ${song.album && song.album !== song.title ? `<span class="song-cell-artist" style="font-size: 11px; color: var(--text-muted);">${this.escapeHTML(song.album)}</span>` : ''}
              </div>
            </div>
          </td>
          <td class="song-cell-album" title="${this.escapeHTML(cleanArtist)}" style="color: var(--text-main); font-weight: 500;">
            ${hasArtistLink
              ? `<span class="artist-link" data-action="artist">${this.escapeHTML(cleanArtist)}</span>`
              : this.escapeHTML(cleanArtist)}
          </td>
          <td class="song-cell-duration">${this.escapeHTML(durationStr)}</td>
          <td class="song-cell-actions">
            ${downloadBtnHtml}
            <button class="btn-icon-cell ${isFav ? 'liked' : ''}" data-action="fav" title="Favorito">
              <svg viewBox="0 0 24 24" fill="none" stroke-width="2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path></svg>
            </button>
            <button class="btn-icon-cell" data-action="more" title="Más opciones (o clic derecho)">
              <svg viewBox="0 0 24 24" fill="currentColor" stroke="none"><circle cx="5" cy="12" r="1.8"></circle><circle cx="12" cy="12" r="1.8"></circle><circle cx="19" cy="12" r="1.8"></circle></svg>
            </button>
          </td>
        </tr>
      `;
    };

    tbody._songTable = { songList, mode, menuContext: { list: songList, mode, playlistId: this.selectedPlaylistId } };
    this._bindSongTable(tbody);

    const FIRST_ROWS = 150;
    const BATCH_ROWS = 300;
    tbody.innerHTML = songList.slice(0, FIRST_ROWS).map((song, i) => rowHtml(song, i)).join('');
    const token = tbody._renderToken;
    const appendFrom = (start) => {
      if (start >= songList.length || tbody._renderToken !== token) return;
      const end = Math.min(start + BATCH_ROWS, songList.length);
      tbody.insertAdjacentHTML('beforeend', songList.slice(start, end).map((song, i) => rowHtml(song, start + i)).join(''));
      requestAnimationFrame(() => appendFrom(end));
    };
    if (songList.length > FIRST_ROWS) requestAnimationFrame(() => appendFrom(FIRST_ROWS));
  }

  // One click and one context-menu listener per table, for every row it will ever show
  _bindSongTable(tbody) {
    if (tbody._songTableBound) return;
    tbody._songTableBound = true;

    tbody.addEventListener('contextmenu', (e) => {
      const row = e.target.closest('.song-row');
      const table = tbody._songTable;
      if (!row || !table) return;
      e.preventDefault();
      const idx = parseInt(row.getAttribute('data-index'), 10);
      this.openSongMenu(table.songList[idx], e.clientX, e.clientY, { ...table.menuContext, index: idx });
    });

    tbody.addEventListener('click', async (e) => {
      const row = e.target.closest('.song-row');
      const table = tbody._songTable;
      if (!row || !table) return;
      const btnAction = e.target.closest('[data-action]');
      const idx = parseInt(row.getAttribute('data-index'), 10);
      const songList = table.songList;
      const song = songList[idx];
      if (!song) return;

      if (btnAction) {
        const action = btnAction.getAttribute('data-action');
        if (action === 'fav') {
          this.toggleFavorite(song, btnAction);
        } else if (action === 'download') {
          await this.handleDownload(song, btnAction);
        } else if (action === 'delete-dl') {
          await this.handleDeleteDownload(song);
        } else if (action === 'artist') {
          this.openArtistFor(song);
        } else if (action === 'more') {
          const r = btnAction.getBoundingClientRect();
          this.openSongMenu(song, r.left, r.bottom + 4, { ...table.menuContext, index: idx });
        }
        return;
      }

      if (!this._isPlayable(song)) {
        this._showToast(`"${song.title || 'Esta canción'}" no está disponible para reproducir`);
        return;
      }
      this.playFromList(songList, idx);
    });
  }

  // Clicking a song plays it and continues with the rest of that list, placed right
  // after the current song; the existing queue is kept around that block, without
  // duplicates. "Reproducir Todo" still replaces the whole queue.
  playFromList(list, index) {
    const song = list[index];
    if (!song) return;
    if (this.queue.length === 0 || this.queueIndex < 0) {
      this.playQueue(list, index);
      return;
    }

    // Going back to (or ahead to) a song of the list that is already playing: jump to it
    // and keep the queue as it is (songs added with "play next" stay where they were)
    const ctx = this._listContext();
    const songKey = song.id || song.videoId;
    const queued = this.queue.findIndex(s => (s.id || s.videoId) === songKey);
    const queuedCtx = this._queueContext.get(songKey);
    if (queued >= 0 && ctx && queuedCtx && queuedCtx.kind === ctx.kind && queuedCtx.id === ctx.id) {
      if (queued !== this.queueIndex) this._playIndex(queued);
      else this.playSong(this.queue[queued]);
      return;
    }

    this._rememberCurrent();
    // Search results are not a list to listen through: the chosen song plays and then the
    // queue goes on as it was (a playlist keeps playing instead of the other results)
    const block = this.activeView === 'search' ? [song] : list.slice(index);
    this._tagContext(block, ctx);
    const songId = s => s.id || s.videoId;
    const blockIds = new Set(block.map(songId));
    const head = this.queue.slice(0, this.queueIndex + 1).filter(s => !blockIds.has(songId(s)));
    const tail = this.queue.slice(this.queueIndex + 1).filter(s => !blockIds.has(songId(s)));
    this.queue = [...head, ...block, ...tail];
    this.queueIndex = head.length;
    this.playSong(this.queue[this.queueIndex]);
    this._renderQueueList();
  }

  // Returns true when the song ends up downloaded. With quiet, failures are only
  // counted by the caller (used by "Descargar todo").
  async handleDownload(song, btnEl, { quiet = false } = {}) {
    const id = song.id || song.videoId;
    if (this.downloadingIds.has(id)) return false;

    // Check if already downloaded
    const already = this._downloadFor(song);
    if (already) {
      if (!quiet) this._showToast(`"${song.title}" ya está descargada`);
      return true;
    }

    // Only YouTube tracks can be downloaded
    if (!song.videoId) {
      if (!quiet) this._showToast(`"${song.title || 'Esta canción'}" no está disponible para descargar`);
      return false;
    }

    this.downloadingIds.add(id);
    this._refreshDownloadButtons(id);

    let ok = false;
    const taskKey = `dl:${id}`;
    if (!quiet) this._setBackgroundTask(taskKey, `Descargando "${song.title || 'canción'}"`);
    try {
      const res = await window.chainsawAPI?.downloadSong(song);
      const dlPath = res ? (res.path || res.filePath) : null;
      if (res && dlPath) {
        const downloadedRecord = {
          ...song,
          ...res,
          id: id,
          videoId: id,
          isDownloaded: true,
          isLocal: true,
          path: dlPath,
          filePath: dlPath
        };

        if (!this.userData.downloads) this.userData.downloads = [];
        this.userData.downloads.push(downloadedRecord);
        this._cacheCovers([downloadedRecord, song]);
        this.lyrics?.prefetch(song); // so the lyrics also show without internet
        this._saveUserData();
        ok = true;
        // Every screen shows it as downloaded at once (Descargas lists it right away)
        this._songStatesChanged();
      } else if (!quiet) {
        this._showToast(`No se pudo descargar "${song.title}": ${res?.error || 'error desconocido'}`);
      }
    } catch (err) {
      if (!quiet) this._showToast(`No se pudo descargar "${song.title}": ${err.message}`);
    } finally {
      this._setBackgroundTask(taskKey, null);
      this.downloadingIds.delete(id);
      this._refreshDownloadButtons(id);
    }
    return ok;
  }

  // Download icon of every visible row for this song: spinner, check or arrow
  _refreshDownloadButtons(id) {
    const isDownloaded = this.userData.downloads?.some(d => (d.id || d.videoId) === id);
    const isDownloading = this.downloadingIds.has(id);
    document.querySelectorAll(`.song-row[data-id="${CSS.escape(String(id))}"] .song-dl-badge`).forEach((badge) => {
      badge.hidden = !isDownloaded;
    });
    document.querySelectorAll(`.song-row[data-id="${CSS.escape(String(id))}"] [data-action="download"]`).forEach(btn => {
      btn.classList.toggle('downloaded', !!isDownloaded);
      btn.title = isDownloaded ? 'Descargada (Offline)' : 'Descargar para escuchar sin internet';
      btn.innerHTML = isDownloading
        ? `<div class="spinner" style="width: 14px; height: 14px; border-width: 2px;"></div>`
        : isDownloaded
          ? `<svg viewBox="0 0 24 24" fill="none" stroke="#34d399" stroke-width="2.5"><polyline points="20 6 9 17 4 12"></polyline></svg>`
          : `<svg viewBox="0 0 24 24" fill="none" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`;
    });
  }

  // "Descargar todo": one song at a time; clicking again cancels after the current one
  // "Descargar todo" of a playlist or album. One list downloads at a time: pressing it
  // on another list queues that one, pressing it again on a running or queued list
  // cancels it. `key` names the list ('pl:<id>' or 'col:<id>').
  async downloadAll(songs, button, key) {
    const running = this._bulkDownload;
    if (running && running.key === key) {
      running.cancelled = true;
      return;
    }
    this._bulkQueue = this._bulkQueue || [];
    const queuedAt = this._bulkQueue.findIndex(j => j.key === key);
    if (queuedAt >= 0) {
      this._bulkQueue.splice(queuedAt, 1);
      this._refreshBulkButtons();
      this._showToast('Descarga quitada de la cola');
      return;
    }
    if (running) {
      this._bulkQueue.push({ songs: [...songs], key });
      this._refreshBulkButtons();
      this._showToast('En cola: se descargará cuando termine la descarga en curso');
      return;
    }

    await this._runBulkDownload(songs, key);
    while (this._bulkQueue.length > 0) {
      const next = this._bulkQueue.shift();
      await this._runBulkDownload(next.songs, next.key);
    }
    this._refreshBulkButtons();
  }

  // ════════════════════════════════════════════════════════════════
  //  App updates (Ajustes → Versión de la app)
  // ════════════════════════════════════════════════════════════════
  // Windows downloads a new version by itself and installs it on closing (or now, with
  // "Reiniciar y actualizar"); Android says a new version is out and opens its download.
  _setupAppUpdates() {
    const group = document.getElementById('settingsUpdateGroup');
    const status = document.getElementById('appUpdateStatus');
    const button = document.getElementById('btnCheckAppUpdate');
    const api = window.chainsawAPI;
    if (!group || !status || !button) return;
    if (!api?.getAppUpdate) {
      group.style.display = 'none';
      return;
    }
    const label = button.querySelector('span') || button;
    let state = null;
    let toldReady = null;
    const render = (s) => {
      state = s || {};
      const current = state.current ? `Versión ${state.current}` : 'Versión instalada';
      let text = current;
      let action = 'Buscar actualizaciones';
      switch (state.status) {
        case 'dev': text = `${current} (en desarrollo: las actualizaciones solo funcionan en la app instalada)`; break;
        case 'checking': text = `${current} · buscando una versión nueva…`; break;
        case 'none': text = `${current} · es la más reciente`; break;
        case 'downloading': text = `${current} · descargando la ${state.version || 'nueva'}${state.percent ? ` (${state.percent} %)` : '…'}`; break;
        case 'ready':
          text = `${current} · la ${state.version} está lista: se instalará al cerrar la app`;
          action = 'Reiniciar y actualizar';
          break;
        case 'available':
          text = `${current} · hay una versión nueva: ${state.version}`;
          action = 'Descargar la nueva versión';
          break;
        case 'error': text = `${current} · ${state.error || 'no se pudo comprobar'}`; break;
        default: break;
      }
      status.textContent = text;
      label.textContent = action;
      button.disabled = state.status === 'checking' || state.status === 'downloading' || state.status === 'dev';
      if ((state.status === 'ready' || state.status === 'available') && toldReady !== state.version) {
        toldReady = state.version;
        this._showToast(state.status === 'ready'
          ? `Chainsaw Music ${state.version} está lista: se instalará al cerrar la app (o en Ajustes → Reiniciar y actualizar)`
          : `Hay una versión nueva de Chainsaw Music (${state.version}): descárgala en Ajustes`);
      }
    };
    button.addEventListener('click', async () => {
      if (state?.status === 'ready' && api.installAppUpdate) {
        label.textContent = 'Instalando…';
        button.disabled = true;
        await this._flushSave(true);
        api.installAppUpdate();
        return;
      }
      if (state?.status === 'available' && api.openAppUpdate) {
        api.openAppUpdate();
        return;
      }
      render(await api.getAppUpdate(true).catch(() => ({ ...state, status: 'error' })));
    });
    api.onAppNotice?.(render);
    api.getAppUpdate(false).then(render).catch(() => render({ status: 'error' }));
  }

  // Android: while something long runs (downloads, importing a playlist) a notification
  // keeps the app working with the screen off or another app open. One text per task.
  _setBackgroundTask(key, text) {
    if (!window.chainsawAPI?.setBackgroundTask) return;
    this._tasks = this._tasks || new Map();
    if (text) this._tasks.set(key, text);
    else this._tasks.delete(key);
    const texts = [...this._tasks.values()];
    window.chainsawAPI.setBackgroundTask(texts.length ? texts[texts.length - 1] : null);
  }

  async _runBulkDownload(songs, key) {
    const isDone = (s) => !!this._downloadFor(s);
    const pending = songs.filter(s => s.videoId && !isDone(s) && !this.downloadingIds.has(s.id || s.videoId));
    if (pending.length === 0) {
      this._showToast('Ya está todo descargado');
      return;
    }

    const job = this._bulkDownload = { cancelled: false, key, done: 0, total: pending.length };
    let ok = 0;
    let failed = 0;
    let failedInARow = 0;
    for (let i = 0; i < pending.length && !job.cancelled; i++) {
      job.done = i;
      this._refreshBulkButtons();
      this._setBackgroundTask('bulk', `Descargando ${i + 1} de ${pending.length}: ${pending[i].title || ''}`);
      if (await this.handleDownload(pending[i], null, { quiet: true })) {
        ok++;
        failedInARow = 0;
      } else {
        failed++;
        failedInARow++;
      }
      // No internet, a full disk or an outdated yt-dlp: the rest would fail as well
      if (failedInARow >= 5) break;
    }
    this._setBackgroundTask('bulk', null);
    this._bulkDownload = null;
    this._refreshBulkButtons();
    if (this.activeView === 'downloads') this._renderDownloads();
    this._showToast(`${job.cancelled ? 'Descarga cancelada: ' : ''}${ok} de ${pending.length} canciones descargadas${failedInARow >= 5 ? '. Se paró porque fallaron 5 seguidas: revisa la conexión y el espacio libre' : failed ? ` (${failed} fallaron)` : ''}`);
  }

  // The list the playlist / album screen is showing now, as a downloadAll key
  _shownListKey(buttonId) {
    if (buttonId === 'btnDownloadPlaylist') return this.selectedPlaylistId ? `pl:${this.selectedPlaylistId}` : null;
    const album = this.currentAlbum;
    return album ? `col:${album.sourceId || album.title}` : null;
  }

  // The two "Descargar todo" buttons are shared by every playlist and album: each shows
  // the state of the list on screen (downloading, queued or idle)
  _refreshBulkButtons() {
    ['btnDownloadPlaylist', 'btnDownloadCollection'].forEach((id) => {
      const label = document.getElementById(id)?.querySelector('span');
      if (!label) return;
      if (label.dataset.idleText === undefined) label.dataset.idleText = label.textContent;
      const key = this._shownListKey(id);
      const job = this._bulkDownload;
      if (job && job.key === key) {
        label.textContent = `Descargando ${job.done + 1}/${job.total} · Cancelar`;
      } else if ((this._bulkQueue || []).some(j => j.key === key)) {
        label.textContent = 'En cola · Quitar';
      } else {
        label.textContent = label.dataset.idleText;
      }
    });
  }

  async handleDeleteDownload(song) {
    const id = song.id || song.videoId;
    if (!confirm(`¿Deseas eliminar la descarga offline de "${song.title}"?`)) return;

    // Keep the entry if the file stays on disk: it would come back on the next start
    if (song.path) {
      const deleted = await window.chainsawAPI?.deleteDownloadedSong(song.path);
      if (!deleted) {
        this._showToast(`No se pudo borrar "${song.title}": el archivo puede estar en uso`);
        return;
      }
    }

    this.userData.downloads = this.userData.downloads.filter(d => (d.id || d.videoId) !== id);
    this._saveUserData();
    this._songStatesChanged();
  }

  _formatBytes(bytes) {
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
    if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }

  // Removes several downloads at once: the ones the list shows (after a search) or all
  _openDeleteDownloadsMenu(x, y) {
    const all = this.userData.downloads || [];
    if (all.length === 0) return;
    const shown = this._shownDownloads || all;
    const entries = [];
    if (shown.length < all.length) {
      entries.push({ label: `Eliminar las ${shown.length} que se muestran`, danger: true, run: () => this._deleteDownloads(shown) });
    }
    entries.push({ label: `Eliminar todas (${all.length})`, danger: true, run: () => this._deleteDownloads(all) });
    this._showMenu('Eliminar descargas', 'Los archivos se borran de este equipo', entries, x, y);
  }

  async _deleteDownloads(songs) {
    const list = [...songs];
    if (!list.length || !confirm(`¿Eliminar ${list.length} ${list.length === 1 ? 'descarga' : 'descargas'}? Los archivos se borrarán del disco.`)) return;
    const removed = new Set();
    let inUse = 0;
    for (const song of list) {
      const ok = !song.path || await window.chainsawAPI?.deleteDownloadedSong(song.path);
      if (ok) removed.add(song);
      else inUse++;
    }
    this.userData.downloads = (this.userData.downloads || []).filter(d => !removed.has(d));
    this._saveUserData();
    this._songStatesChanged();
    this._showToast(`${removed.size} ${removed.size === 1 ? 'descarga eliminada' : 'descargas eliminadas'}${inUse ? ` (${inUse} en uso, no se borraron)` : ''}`);
  }

  _renderDownloads() {
    const summary = document.getElementById('downloadsSummaryText');
    const emptyState = document.getElementById('downloadsEmptyState');
    const table = document.getElementById('downloadsSongTable');

    const downloads = this.userData.downloads || [];

    if (downloads.length === 0) {
      if (summary) summary.textContent = '0 canciones descargadas para escuchar sin internet';
      if (emptyState) emptyState.style.display = 'block';
      if (table) table.style.display = 'none';
    } else {
      const shown = this._applyListView('downloads', downloads);
      this._shownDownloads = shown;
      const bytes = downloads.reduce((sum, d) => sum + (Number(d.fileSize) || 0), 0);
      const size = bytes > 0 ? ` · ${this._formatBytes(bytes)}` : '';
      if (summary) summary.textContent = this._listSummary(`${downloads.length} canciones disponibles sin conexión${size}`, downloads, shown);
      if (emptyState) emptyState.style.display = 'none';
      if (table) table.style.display = 'table';
      this._renderSongTable('downloadsSongList', shown, 'downloads');
    }
  }

  // ════════════════════════════════════════════════════════════════
  //  Search and sort inside lists (favorites, downloads, local, recent, playlist)
  // ════════════════════════════════════════════════════════════════
  _setupListToolbars() {
    document.querySelectorAll('.list-toolbar').forEach(bar => {
      const key = bar.dataset.list;
      this._listViews[key] = { q: '', sort: 'custom' };
      bar.querySelector('.list-filter').addEventListener('input', (e) => {
        this._listViews[key].q = e.target.value.trim();
        this._rerenderList(key);
      });
      bar.querySelector('.list-sort').addEventListener('change', (e) => {
        this._listViews[key].sort = e.target.value;
        this._rerenderList(key);
      });
    });
  }

  _rerenderList(key) {
    if (key === 'favorites') this._renderFavorites();
    else if (key === 'downloads') this._renderDownloads();
    else if (key === 'local') this._renderLocalMusic();
    else if (key === 'recent') this._renderRecent();
    else if (key === 'playlist' && this.selectedPlaylistId) this._renderPlaylistView(this.selectedPlaylistId);
  }

  _resetListView(key) {
    this._listViews[key] = { q: '', sort: 'custom' };
    const bar = document.querySelector(`.list-toolbar[data-list="${key}"]`);
    if (bar) {
      bar.querySelector('.list-filter').value = '';
      bar.querySelector('.list-sort').value = 'custom';
    }
  }

  // The songs of a list as shown: filtered by the search box and sorted. "custom" keeps
  // the stored order; "recent" reverses it, since songs are appended as they are added.
  _applyListView(key, songs) {
    const state = this._listViews[key];
    if (!state) return songs;
    const normalize = (str) => String(str || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
    let shown = songs;
    if (state.q) {
      const terms = normalize(state.q).split(/\s+/).filter(Boolean);
      shown = shown.filter(s => {
        const haystack = normalize(`${s.title} ${s.artist} ${s.album}`);
        return terms.every(t => haystack.includes(t));
      });
    }
    const collator = new Intl.Collator('es', { sensitivity: 'base', numeric: true });
    const artistOf = (s) => this.cleanArtistName(s.artist, s.title);
    const comparators = {
      title: (a, b) => collator.compare(a.title || '', b.title || ''),
      artist: (a, b) => collator.compare(artistOf(a), artistOf(b)) || collator.compare(a.title || '', b.title || ''),
      duration: (a, b) => (a.duration || 0) - (b.duration || 0)
    };
    if (state.sort === 'recent') shown = [...shown].reverse();
    else if (comparators[state.sort]) shown = [...shown].sort(comparators[state.sort]);
    return shown;
  }

  _listSummary(base, all, shown) {
    return shown.length === all.length ? base : `${base} · ${shown.length} coinciden`;
  }

  _isListInStoredOrder(key) {
    const state = this._listViews[key];
    return !state || (state.sort === 'custom' && !state.q);
  }

  // Drag and drop on song rows; data-index refers to the list as rendered. Listeners are
  // on the table, so rows drawn in later batches can be dragged too.
  _enableRowReorder(tbodyId, onMove) {
    const tbody = document.getElementById(tbodyId);
    if (!tbody) return;
    tbody._onRowMove = onMove;
    tbody.classList.add('rows-draggable');
    tbody.querySelectorAll('.song-row').forEach(row => { row.draggable = true; });
    if (tbody._reorderBound) return;
    tbody._reorderBound = true;

    const rowOf = (e) => e.target.closest && e.target.closest('.song-row');
    // Rows appended later become draggable as soon as the pointer reaches them
    tbody.addEventListener('pointerover', (e) => {
      const row = rowOf(e);
      if (row && tbody._onRowMove && !row.draggable) row.draggable = true;
    });
    tbody.addEventListener('dragstart', (e) => {
      const row = rowOf(e);
      if (!row || !tbody._onRowMove) return;
      e.dataTransfer.setData('text/plain', row.getAttribute('data-index'));
      e.dataTransfer.effectAllowed = 'move';
      row.classList.add('dragging');
    });
    tbody.addEventListener('dragend', (e) => rowOf(e)?.classList.remove('dragging'));
    tbody.addEventListener('dragover', (e) => {
      const row = rowOf(e);
      if (!row || !tbody._onRowMove) return;
      e.preventDefault();
      row.classList.add('drag-over');
    });
    tbody.addEventListener('dragleave', (e) => rowOf(e)?.classList.remove('drag-over'));
    tbody.addEventListener('drop', (e) => {
      const row = rowOf(e);
      if (!row || !tbody._onRowMove) return;
      e.preventDefault();
      row.classList.remove('drag-over');
      const from = parseInt(e.dataTransfer.getData('text/plain'), 10);
      const to = parseInt(row.getAttribute('data-index'), 10);
      if (!isNaN(from) && !isNaN(to) && from !== to) tbody._onRowMove(from, to);
    });
  }

  // "Reproducir" of a list: from the first song, or from a random one in shuffle (so
  // shuffle doesn't always begin with the same song)
  playAll(list) {
    if (!list || list.length === 0) return;
    let start = 0;
    if (this.isShuffle) {
      const playable = list.map((s, i) => (this._isPlayable(s) ? i : -1)).filter(i => i >= 0);
      if (playable.length) start = playable[Math.floor(Math.random() * playable.length)];
    }
    this.playQueue(list, start);
  }

  // The shuffle button of a list screen. When that list is already playing, shuffle is
  // only turned on: the song keeps playing and the list doesn't start over.
  shuffleList(list) {
    if (!list || list.length === 0) return;
    const current = this.audio.currentTrack;
    const currentId = current && (current.id || current.videoId);
    const playingFromIt = currentId && this.audio.isPlaying && list.some(s => (s.id || s.videoId) === currentId)
      && this.queue.some(s => (s.id || s.videoId) === currentId);
    if (!this.isShuffle) this._setShuffle(true, { quiet: true });
    if (!playingFromIt) this.playAll(list);
  }

  // ctx: where the list comes from (see _listContext); by default, the screen on view
  playQueue(list, startIndex = 0, ctx) {
    if (!list || list.length === 0) return;
    this.queue = [...list];
    this._shuffleOrder = [];
    this._queueContext.clear();
    this._tagContext(list, ctx === undefined ? this._listContext() : ctx);
    this._shufflePlayed.clear();
    this._backStack = [];
    // Start at the first playable track from startIndex (album tracks can be unavailable)
    const offset = this.queue.slice(startIndex).findIndex(s => this._isPlayable(s));
    this.queueIndex = offset >= 0 ? startIndex + offset : startIndex;
    this.playSong(this.queue[this.queueIndex]);
    this._renderQueueList();
  }

  // The list the screen on view stands for, when a song is played from it: the history
  // groups songs by it. Search results, artist pages and the home screen have none.
  _listContext() {
    if (this.activeView === 'playlist' && this.selectedPlaylistId) {
      const pl = (this.userData.playlists || []).find(p => p.id === this.selectedPlaylistId);
      return pl ? { kind: 'playlist', id: pl.id, title: pl.name } : null;
    }
    if (this.activeView === 'albumDetail' && this.currentAlbum?.sourceId && this.currentAlbum.kind) {
      const { kind, sourceId, title, thumbnail } = this.currentAlbum;
      const cover = typeof thumbnail === 'string' && !thumbnail.startsWith('data:') ? thumbnail : '';
      return { kind, id: sourceId, title: title || '', cover };
    }
    if (this.activeView === 'favorites') return { kind: 'view', id: 'favorites', title: 'Favoritos' };
    if (this.activeView === 'downloads') return { kind: 'view', id: 'downloads', title: 'Descargas' };
    if (this.activeView === 'local') return { kind: 'view', id: 'local', title: 'Música local' };
    return null;
  }

  _tagContext(songs, ctx) {
    (songs || []).forEach((s) => {
      const id = s && (s.id || s.videoId);
      if (!id) return;
      // Songs replayed from the history keep the list they first came from
      const c = ctx || (s.ctx && typeof s.ctx === 'object' ? s.ctx : null);
      if (c) this._queueContext.set(id, c);
      else this._queueContext.delete(id);
    });
  }

  // The last playback errors, kept on this device to find out later why a song failed
  // (localStorage "chainsaw.playbackErrors"; nothing is sent anywhere)
  _notePlaybackError(track, code, reason) {
    try {
      const KEY = 'chainsaw.playbackErrors';
      const list = JSON.parse(localStorage.getItem(KEY) || '[]');
      list.push({
        at: new Date().toISOString(),
        song: track ? `${track.title} (${track.id || track.videoId})` : '',
        local: !!(track && track.isLocal),
        code,
        reason: reason.slice(0, 160),
        onLine: navigator.onLine,
        hidden: document.hidden,
        position: Math.round(Number(this.audio.audio.currentTime) || 0)
      });
      localStorage.setItem(KEY, JSON.stringify(list.slice(-60)));
    } catch (e) { /* storage full or not available */ }
  }

  // The download of a song: the same id or, failing that, the same recording under another
  // id. YouTube Music has several ids for one song (the single, each album it is on), and an
  // album's ids can change from one day to the next: same title, an artist in common and
  // the same length (3 s apart at most). Live, acoustic or remix versions keep that in
  // their title or differ in length, so they are not taken for the original.
  _downloadFor(song) {
    const downloads = this.userData.downloads || [];
    if (!song || downloads.length === 0) return null;
    let index = this._downloadIndex;
    if (!index || index.list !== downloads || index.size !== downloads.length) {
      index = { list: downloads, size: downloads.length, byId: new Map(), byTitle: new Map() };
      downloads.forEach((d) => {
        if (!d) return;
        index.byId.set(d.id || d.videoId, d);
        const title = this._recordingTitle(d.title);
        if (!title) return;
        if (!index.byTitle.has(title)) index.byTitle.set(title, []);
        index.byTitle.get(title).push(d);
      });
      this._downloadIndex = index;
    }
    const exact = index.byId.get(song.id || song.videoId);
    if (exact) return exact;
    const same = index.byTitle.get(this._recordingTitle(song.title));
    if (!same || !(song.duration > 0)) return null;
    // "Levitating" and "Levitating (feat. DaBaby)" are different: the guests named in one
    // title must appear in the other song too (in its title or among its artists)
    const people = (x) => {
      const guests = (/[([]\s*(?:feat|ft|with|con)\b\.?\s*([^)\]]*)[)\]]/i.exec(x.title || '') || [])[1];
      const invited = this._recordingArtists(guests);
      return { artists: this._recordingArtists(x.artist), invited, all: new Set([...this._recordingArtists(x.artist), ...invited]) };
    };
    const mine = people(song);
    return same.find((d) => {
      if (!(d.duration > 0) || Math.abs(d.duration - song.duration) > 3) return false;
      const other = people(d);
      return other.artists.some(a => mine.artists.includes(a))
        && mine.invited.every(a => other.all.has(a)) && other.invited.every(a => mine.all.has(a));
    }) || null;
  }

  _recordingTitle(title) {
    return String(title || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .replace(/[([]\s*(feat|ft|with|con)\b[^)\]]*[)\]]/g, ' ')
      .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  }

  _recordingArtists(artist) {
    return String(artist || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
      .split(/\s*(?:,|&|\bfeat\b\.?|\bft\b\.?)\s*/).map(a => a.trim()).filter(Boolean);
  }

  // Downloaded songs always play from the local file (unless that file failed to play
  // this session: then the song streams, see onError)
  _withDownload(song) {
    const id = song.id || song.videoId;
    // Without internet the file is still the best chance
    if (this._brokenDownloads?.get(id) > Date.now() && song.videoId && !this._isOffline()) {
      const { isLocal, isDownloaded, path, filePath, ...online } = song;
      return { ...online, isOnline: true };
    }
    const downloaded = this._downloadFor(song);
    if (downloaded && downloaded.path && (downloaded.id || downloaded.videoId) !== id) {
      // Another id of the same recording: the song stays itself (queue, history, lists)
      // and only its sound comes from that file
      return { ...song, isLocal: true, isDownloaded: true, path: downloaded.path, filePath: downloaded.path };
    }
    if (downloaded && downloaded.path) {
      return { ...song, ...downloaded, isLocal: true, path: downloaded.path };
    }
    // Saved copies in history, favorites and playlists can outlive a deleted download:
    // those songs go back to streaming
    if (song.isDownloaded && song.videoId) {
      const { isLocal, isDownloaded, path, filePath, ...online } = song;
      return { ...online, isOnline: true };
    }
    return song;
  }

  // Album tracks without a videoId (region-locked or removed) cannot be streamed
  _isPlayable(song) {
    if (!song) return false;
    const resolved = this._withDownload(song);
    return !!((resolved.isLocal && resolved.path) || resolved.videoId);
  }

  // Without internet only downloaded and local songs can play: the queue moves on
  // through those instead of trying online songs that would fail one by one
  _isOffline() {
    return (typeof navigator !== 'undefined' && navigator.onLine === false) || Date.now() < (this._offlineUntil || 0);
  }

  _canPlayNow(song) {
    if (!this._isPlayable(song)) return false;
    if (!this._isOffline()) return true;
    const resolved = this._withDownload(song);
    return !!(resolved.isLocal && resolved.path);
  }

  async playSong(song) {
    if (!song) return;
    // A new song: what was planned after the old one no longer applies (the queue and
    // "Siguiente" show what follows this one until _planNext runs)
    this._nextPlan = null;

    clearTimeout(this._skipTimer);
    this._skipTimer = null;

    song = this._withDownload(song);
    if (!this._isPlayable(song)) {
      this._showToast(`"${song.title || 'Esta canción'}" no está disponible para reproducir`);
      return;
    }

    this._updatePlayerMetadata(song);
    this._resetProgressUI(song.duration);

    const btnPlayPause = document.getElementById('btnPlayPause');
    const iconPlay = document.getElementById('iconPlay');
    const iconPause = document.getElementById('iconPause');
    if (btnPlayPause && iconPlay && iconPause) {
      btnPlayPause.classList.add('is-playing');
      iconPlay.style.display = 'none';
      iconPause.style.display = 'block';
    }

    const playReq = ++this._playSongReq;
    this._isLoadingTrack = true;
    this._pendingSeekRatio = null;

    try {
      await this.audio.playTrack(song);
      // Another song was requested while this one loaded: leave everything to that one
      if (playReq !== this._playSongReq) return;
      this._isLoadingTrack = false;
      this._consecutiveFailures = 0;
      this._startListenSession(song);
      if (this._streamRetryId !== (song.id || song.videoId)) this._streamRetryId = null;
      if (this._localRetryId !== (song.id || song.videoId)) this._localRetryId = null;

      if (this._pendingSeekRatio !== null) {
        const dur = this.audio.audio.duration;
        if (isFinite(dur) && dur > 0) this.audio.seek(this._pendingSeekRatio * dur);
        this._pendingSeekRatio = null;
      }

      const img = document.getElementById('playerCoverImg');
      if (img && this.visualizer) {
        if (img.complete) {
          this.visualizer.setPaletteFromImage(img);
        } else {
          img.onload = () => this.visualizer.setPaletteFromImage(img);
        }
      }

      this.lyrics?.fetchLyrics(song);
      this._shufflePlayed.add(song.id || song.videoId);
      this._recordHistory(song);
      this._highlightCurrentPlayingRows();
      this._planNext();
    } catch (err) {
      if (playReq !== this._playSongReq) return;
      this._isLoadingTrack = false;
      this._pendingSeekRatio = null;
      // The error toast comes from audio.onError; make sure the button shows "play"
      console.error('Play track failed:', err);
      if (this.audio.onPlayStateChange) this.audio.onPlayStateChange(this.audio.isPlaying);
    }
  }

  // While the next song loads, show it at 0:00 instead of the previous song's position
  _resetProgressUI(duration) {
    const set = (id, prop, value) => { const el = document.getElementById(id); if (el) el.style[prop] = value; };
    set('progressFill', 'width', '0%');
    set('progressThumb', 'left', '0%');
    set('progressBuffered', 'width', '0%');
    const timeCurrent = document.getElementById('timeCurrent');
    const timeTotal = document.getElementById('timeTotal');
    if (timeCurrent) timeCurrent.textContent = '0:00';
    if (timeTotal) timeTotal.textContent = this.formatSeconds(duration || 0);
  }

  // A cover that does not load (no signal, a cover never saved at that address): for a
  // downloaded song, the cover saved with the download, then the one inside the file.
  _setupCoverFallback() {
    document.addEventListener('error', (e) => {
      const img = e.target;
      if (!(img instanceof HTMLImageElement) || img.dataset.coverFallback === 'done') return;
      const song = this._songForImage(img);
      const id = song && (song.id || song.videoId);
      const record = id && (this.userData.downloads || []).find(d => (d.id || d.videoId) === id);
      const candidates = [];
      if (record) {
        candidates.push(record.cover, record.thumbnail);
        const file = record.path || record.filePath;
        if (file) {
          candidates.push(window.chainsawAPI?.mediaUrl
            ? window.chainsawAPI.mediaUrl('local-cover', file)
            : `chainsaw-media://local-cover/?p=${encodeURIComponent(file)}`);
        }
      }
      candidates.push('assets/default-cover.svg');
      const tried = new Set((img.dataset.coverTried || '').split('\n').filter(Boolean));
      tried.add(img.getAttribute('src') || '');
      const next = candidates.find(u => typeof u === 'string' && u && !tried.has(u));
      if (!next) {
        img.dataset.coverFallback = 'done';
        return;
      }
      tried.add(next);
      img.dataset.coverTried = [...tried].join('\n');
      if (next === 'assets/default-cover.svg') img.dataset.coverFallback = 'done';
      // Handled here: the image's own onerror (which shows the default cover) waits
      if (next !== 'assets/default-cover.svg' && record) e.stopPropagation();
      img.setAttribute('src', next);
    }, true);
  }

  // The cover to show for a song. A downloaded or local file without a web cover (found
  // in the downloads folder with no record) shows the picture inside the file.
  _coverOf(song) {
    if (!song) return 'assets/default-cover.svg';
    const url = song.cover || song.thumbnail;
    if (url) return url;
    const id = song.id || song.videoId;
    const record = (this.userData.downloads || []).find(d => (d.id || d.videoId) === id);
    const file = (record && (record.path || record.filePath)) || (song.isLocal && (song.path || song.filePath));
    if (file && !String(file).startsWith('content://')) {
      if (record && (record.cover || record.thumbnail)) return record.cover || record.thumbnail;
      return window.chainsawAPI?.mediaUrl
        ? window.chainsawAPI.mediaUrl('local-cover', file)
        : `chainsaw-media://local-cover/?p=${encodeURIComponent(file)}`;
    }
    return 'assets/default-cover.svg';
  }

  // The song an image on screen shows: a list row, a queue entry or the player
  _songForImage(img) {
    const row = img.closest('.song-row[data-id]');
    if (row) {
      const id = row.getAttribute('data-id');
      return { id };
    }
    const queued = img.closest('[data-index]');
    if (queued && (queued.closest('#queueList') || queued.closest('#mPlayerQueue'))) {
      return this.queue[Number(queued.getAttribute('data-index'))] || null;
    }
    if (img.id === 'playerCoverImg' || img.id === 'lyricsHeroCover' || img.id === 'npUpNextCover') {
      return this.audio?.currentTrack || null;
    }
    return null;
  }

  // Saves the covers of songs kept in the library (downloads, favorites, playlists)
  // so they also show without internet. Loading the image is enough: the main
  // process stores it on the way. Four at a time, so a big import doesn't flood.
  _cacheCovers(songs) {
    for (const song of songs || []) {
      const url = song && (song.cover || song.thumbnail);
      if (typeof url === 'string' && url.startsWith('https://')) this._coverQueue.add(url);
    }
    const next = () => {
      if (this._coverLoads >= 4 || this._coverQueue.size === 0) return;
      const url = this._coverQueue.values().next().value;
      this._coverQueue.delete(url);
      this._coverLoads++;
      const img = new Image();
      img.onload = img.onerror = () => {
        this._coverLoads--;
        next();
      };
      img.src = url;
      next();
    };
    next();
  }

  _showToast(message) {
    let toast = document.getElementById('appToast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'appToast';
      toast.className = 'app-toast';
      toast.setAttribute('role', 'status');
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.add('show');
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => toast.classList.remove('show'), 4500);
  }

  cleanArtistName(artist, title = '') {
    if (!artist) return 'Artista';
    let clean = String(artist);

    // Remove corrupted replacement characters or strange encoding artifacts
    clean = clean.replace(/[\ufffd\uFFFD\u0000-\u001f]/g, '');
    clean = clean.replace(/3'Z,,/g, '');
    clean = clean.replace(/\?o\s*Wish\s*\?\?/gi, 'Wish');
    clean = clean.replace(/\?o.*?\?\?/g, '');
    clean = clean.replace(/a\?Z|a\?\?|\^TV[a-z0-9,<-]+/gi, '');

    // YouTube channel suffixes
    clean = clean.replace(/\s*-\s*Topic$/i, '');
    clean = clean.replace(/\s*Official\s*(YouTube\s*)?Channel$/i, '');
    clean = clean.replace(/\s*Official\s*Channel$/i, '');
    clean = clean.replace(/\s*Official$/i, '');
    clean = clean.replace(/VEVO$/i, '');
    clean = clean.replace(/\s*Records$/i, '');
    clean = clean.replace(/\s*Topic$/i, '');

    // If channel is an AMV or reuploader and title has "Artist - Song"
    if (title && title.includes(' - ')) {
      const parts = title.split(' - ');
      let potential = parts[0].replace(/^\[.*?\]\s*/, '').trim();
      const lower = clean.toLowerCase();
      const noise = ['channel', 'amv', 'topic', 'tutorials', 'jamong', 'matawamata', 'goodlight', 'vevo'];
      if (noise.some(w => lower.includes(w))) {
        if (potential.length > 1 && potential.length < 45) {
          clean = potential;
        }
      }
    }

    clean = clean.replace(/\s+/g, ' ').trim();
    return clean || 'Artista';
  }

  _updatePlayerMetadata(song) {
    if (!song) return;
    const titleEl = document.getElementById('playerTrackTitle');
    const artistEl = document.getElementById('playerTrackArtist');
    const coverImg = document.getElementById('playerCoverImg');
    const lyricsHeroCover = document.getElementById('lyricsHeroCover');
    const lyricsHeroTitle = document.getElementById('lyricsHeroTitle');
    const lyricsHeroArtist = document.getElementById('lyricsHeroArtist');
    const btnLike = document.getElementById('btnPlayerLike');
    const btnDownload = document.getElementById('btnPlayerDownload');

    const cleanArtist = this.cleanArtistName(song.artist, song.title);
    const coverUrl = this._coverOf(song);
    const id = song.id || song.videoId;

    if (titleEl) titleEl.textContent = song.title || 'Chainsaw Music';
    if (artistEl) {
      artistEl.textContent = cleanArtist;
      artistEl.classList.toggle('artist-link', this._canOpenArtist(song));
    }
    if (coverImg) {
      coverImg.onerror = () => {
        if (coverUrl.includes('maxresdefault')) {
          coverImg.src = coverUrl.replace(/maxresdefault\.(webp|jpg)/, 'hqdefault.jpg');
          coverImg.onerror = () => { coverImg.src = 'assets/default-cover.svg'; };
        } else {
          coverImg.src = 'assets/default-cover.svg';
        }
      };
      delete coverImg.dataset.coverTried; // a new song: its own cover fallbacks
      delete coverImg.dataset.coverFallback;
      coverImg.src = coverUrl;
    }
    if (lyricsHeroCover) {
      lyricsHeroCover.onerror = () => {
        if (coverUrl.includes('maxresdefault')) {
          lyricsHeroCover.src = coverUrl.replace(/maxresdefault\.(webp|jpg)/, 'hqdefault.jpg');
          lyricsHeroCover.onerror = () => { lyricsHeroCover.src = 'assets/default-cover.svg'; };
        } else {
          lyricsHeroCover.src = 'assets/default-cover.svg';
        }
      };
      delete lyricsHeroCover.dataset.coverTried;
      delete lyricsHeroCover.dataset.coverFallback;
      lyricsHeroCover.src = coverUrl;
    }
    if (lyricsHeroTitle) lyricsHeroTitle.textContent = song.title || 'Canción';
    if (lyricsHeroArtist) {
      lyricsHeroArtist.textContent = cleanArtist;
      lyricsHeroArtist.classList.toggle('artist-link', this._canOpenArtist(song));
    }
    this._syncTray();
    this._refreshPlayerButtons(song);
  }

  // The player bar's heart and download button for the song shown in it
  _refreshPlayerButtons(song) {
    if (!song) return;
    const id = song.id || song.videoId;
    const btnLike = document.getElementById('btnPlayerLike');
    const btnDownload = document.getElementById('btnPlayerDownload');
    const isFav = this.userData.favorites.some(f => (f.id || f.videoId) === id);
    if (btnLike) {
      if (isFav) btnLike.classList.add('liked');
      else btnLike.classList.remove('liked');
    }

    const isDownloaded = !!this._downloadFor(song);
    if (btnDownload) {
      btnDownload.style.display = isDownloaded || song.videoId ? '' : 'none';
      if (isDownloaded) {
        btnDownload.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="#34d399" stroke-width="2.5"><polyline points="20 6 9 17 4 12"></polyline></svg>`;
        btnDownload.title = 'Descargada en tu PC (Offline)';
      } else {
        btnDownload.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`;
        btnDownload.title = 'Descargar para escuchar sin internet';
      }
    }
  }

  _recordHistory(song) {
    // A copy: queue entries (like autoplay suggestions) must not be shared with the history
    const entry = { ...song };
    delete entry.ctx;
    const ctx = this._queueContext.get(song.id || song.videoId);
    if (ctx) entry.ctx = ctx;
    this.userData.history = [entry, ...this.userData.history.filter(s => (s.id || s.videoId) !== (song.id || song.videoId))].slice(0, 50);
    this._saveUserData();
    this._updateBadges();
    if (this.activeView === 'recent') this._renderRecent();
  }

  _setupPlayerUI() {
    const btnPlayPause = document.getElementById('btnPlayPause');
    const iconPlay = document.getElementById('iconPlay');
    const iconPause = document.getElementById('iconPause');
    const btnNext = document.getElementById('btnNext');
    const btnPrev = document.getElementById('btnPrev');
    const btnShuffle = document.getElementById('btnShuffle');
    const btnRepeat = document.getElementById('btnRepeat');
    const btnPlayerLike = document.getElementById('btnPlayerLike');
    const btnPlayerDownload = document.getElementById('btnPlayerDownload');

    btnPlayPause?.addEventListener('click', () => {
      this.togglePlayback();
    });

    btnNext?.addEventListener('click', () => {
      this.playNext();
    });

    btnPrev?.addEventListener('click', () => {
      this.playPrevious();
    });

    btnShuffle?.addEventListener('click', () => this._setShuffle(!this.isShuffle));

    this._applyRepeatUI();

    btnRepeat?.addEventListener('click', () => {
      const order = ['all', 'one', 'none'];
      this._setRepeat(order[(order.indexOf(this.repeatMode) + 1) % order.length]);
    });

    btnPlayerLike?.addEventListener('click', () => {
      const track = this.audio.currentTrack || this.currentTrack;
      if (track) {
        this.toggleFavorite(track, btnPlayerLike);
      }
    });

    btnPlayerDownload?.addEventListener('click', () => {
      if (this.audio.currentTrack) {
        this.handleDownload(this.audio.currentTrack, btnPlayerDownload);
      }
    });

    // Progress bar scrubber
    const progressTrackWrap = document.getElementById('progressTrackWrap');
    const progressFill = document.getElementById('progressFill');
    const progressThumb = document.getElementById('progressThumb');
    let isScrubbing = false;

    const updateSeekFromEvent = (e) => {
      const rect = progressTrackWrap.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      progressFill.style.width = `${ratio * 100}%`;
      progressThumb.style.left = `${ratio * 100}%`;
      return ratio;
    };

    progressTrackWrap?.addEventListener('mousedown', (e) => {
      isScrubbing = true;
      this.seekToRatio(updateSeekFromEvent(e));
    });

    window.addEventListener('mousemove', (e) => {
      if (isScrubbing) {
        updateSeekFromEvent(e);
      }
    });

    window.addEventListener('mouseup', (e) => {
      if (isScrubbing) {
        isScrubbing = false;
        this.seekToRatio(updateSeekFromEvent(e));
      }
    });

    // Volume Slider
    const volumeSliderWrap = document.getElementById('volumeSliderWrap');
    const btnVolumeMute = document.getElementById('btnVolumeMute');
    let isChangingVolume = false;

    const setVolFromEvent = (e) => {
      const rect = volumeSliderWrap.getBoundingClientRect();
      this.setVolume((e.clientX - rect.left) / rect.width);
    };

    volumeSliderWrap?.addEventListener('mousedown', (e) => {
      isChangingVolume = true;
      setVolFromEvent(e);
    });

    window.addEventListener('mousemove', (e) => {
      if (isChangingVolume) setVolFromEvent(e);
    });

    window.addEventListener('mouseup', () => {
      isChangingVolume = false;
    });

    btnVolumeMute?.addEventListener('click', () => {
      this.toggleMute();
    });

    // Queue Drawer Toggle
    const btnQueueToggle = document.getElementById('btnQueueToggle');
    const queueDrawer = document.getElementById('queueDrawer');
    const btnCloseQueue = document.getElementById('btnCloseQueue');
    const btnClearQueue = document.getElementById('btnClearQueue');

    btnQueueToggle?.addEventListener('click', () => {
      queueDrawer.classList.toggle('open');
      const open = queueDrawer.classList.contains('open');
      btnQueueToggle.classList.toggle('active', open);
      if (open) {
        // Opens on the song playing now, with what comes next right below it
        this._renderQueueList();
        queueDrawer.querySelector('.queue-item.current')?.scrollIntoView({ block: 'start' });
      }
    });

    btnCloseQueue?.addEventListener('click', () => {
      queueDrawer.classList.remove('open');
      btnQueueToggle?.classList.remove('active');
    });

    btnClearQueue?.addEventListener('click', () => {
      if (this.audio.currentTrack) {
        this.queue = [this.audio.currentTrack];
        this.queueIndex = 0;
      } else {
        this.queue = [];
        this.queueIndex = -1;
      }
      this._renderQueueList();
      this._planNext();
    });

    document.getElementById('autoplayToggle')?.addEventListener('change', (e) => {
      this.userData.settings.autoplay = e.target.checked;
      this._saveUserData();
      this._planNext();
    });

    document.getElementById('playerTrackArtist')?.addEventListener('click', () => {
      const track = this.audio.currentTrack;
      if (track && this._canOpenArtist(track)) this.openArtistFor(track);
    });

    // Lyrics Overlay Toggle
    const btnLyricsToggle = document.getElementById('btnLyricsToggle');
    const lyricsOverlay = document.getElementById('lyricsOverlay');
    const btnCloseLyrics = document.getElementById('btnCloseLyrics');

    btnLyricsToggle?.addEventListener('click', () => {
      this.toggleLyrics();
    });

    btnCloseLyrics?.addEventListener('click', () => {
      this.toggleLyrics(false);
    });
  }

  // While a track is still loading its duration is unknown (or belongs to the previous
  // song), so the seek is remembered and applied as soon as the new track starts
  seekToRatio(ratio) {
    const dur = this.audio.audio.duration;
    if (this._isLoadingTrack || !isFinite(dur) || dur <= 0) {
      this._pendingSeekRatio = ratio;
      return;
    }
    this.audio.seek(ratio * dur);
  }

  // Volume changes from the slider, the mute button and the keyboard all go through here
  setVolume(vol) {
    const clamped = this.audio.setVolume(vol);
    this.userData.settings.volume = clamped;
    this._saveUserData();
    this._syncVolumeUI();
  }

  toggleMute() {
    this.audio.toggleMute();
    this._syncVolumeUI();
  }

  _syncVolumeUI() {
    const vol = this.audio.isMuted ? 0 : this.audio.audio.volume;
    const volumeFill = document.getElementById('volumeFill');
    const iconVolHigh = document.getElementById('iconVolHigh');
    const iconVolMuted = document.getElementById('iconVolMuted');
    if (volumeFill) volumeFill.style.width = `${vol * 100}%`;
    if (iconVolHigh) iconVolHigh.style.display = vol === 0 ? 'none' : 'block';
    if (iconVolMuted) iconVolMuted.style.display = vol === 0 ? 'block' : 'none';
  }

  toggleLyrics(forceState = null) {
    const overlay = document.getElementById('lyricsOverlay');
    const btn = document.getElementById('btnLyricsToggle');
    if (!overlay) return;

    const isActive = forceState !== null ? forceState : !overlay.classList.contains('active');
    if (isActive) {
      overlay.classList.add('active');
      btn?.classList.add('active');
      this._renderUpNext();
    } else {
      overlay.classList.remove('active');
      btn?.classList.remove('active');
      if (this._npFullscreen) this.toggleNowPlayingFullscreen(false);
    }
  }

  // ════════════════════════════════════════════════════════════════
  //  "Reproduciendo ahora" (the lyrics screen): cover, up next, full screen
  // ════════════════════════════════════════════════════════════════
  _setupNowPlaying() {
    document.getElementById('playerCoverImg')?.addEventListener('click', () => this.toggleLyrics(true));
    document.getElementById('lyricsHeroArtist')?.addEventListener('click', () => {
      const track = this.audio.currentTrack;
      if (track && this._canOpenArtist(track)) {
        this.toggleLyrics(false);
        this.openArtistFor(track);
      }
    });
    document.getElementById('npUpNext')?.addEventListener('click', () => this.playNext());
    document.getElementById('btnNowPlayingFullscreen')?.addEventListener('click', () => this.toggleNowPlayingFullscreen());
  }

  // The "Siguiente" line, made once under the title and artist of the player
  _upNextLine() {
    let line = document.getElementById('playerUpNext');
    if (line) return line;
    const text = document.querySelector('.player-bar .player-text');
    if (!text) return null;
    line = document.createElement('button');
    line.type = 'button';
    line.id = 'playerUpNext';
    line.className = 'player-upnext';
    line.hidden = true;
    line.innerHTML = '<em>Siguiente:</em> <b></b> <span></span>';
    line.addEventListener('click', (e) => {
      e.stopPropagation();
      const drawer = document.getElementById('queueDrawer');
      if (drawer && !drawer.classList.contains('open')) document.getElementById('btnQueueToggle')?.click();
    });
    // On the phone it is a card of its own under the song (a whole row of the full player)
    const host = document.documentElement.classList.contains('is-android')
      ? text.closest('.player-track-info') || text
      : text;
    host.appendChild(line);
    return line;
  }

  async toggleNowPlayingFullscreen(enabled = !this._npFullscreen) {
    if (enabled) this.toggleLyrics(true);
    this._npFullscreen = await window.chainsawAPI.toggleFullscreen(enabled);
    document.body.classList.toggle('np-fullscreen', this._npFullscreen);
  }

  _renderUpNext() {
    const idx = this._plannedIndex();
    const next = idx !== undefined && idx !== null ? this.queue[idx] : null;
    // "Siguiente: …" under the song in the player bar and the phone's full player
    const line = this._upNextLine();
    if (line) {
      line.hidden = !next;
      if (next) {
        line.querySelector('b').textContent = next.title || 'Canción';
        line.querySelector('span').textContent = this.cleanArtistName(next.artist, next.title);
        line.title = `Siguiente: ${next.title || ''} · toca para ver lo que viene`;
      }
    }
    // The open queue follows the new plan (e.g. after shuffle or a song added)
    if (document.getElementById('queueDrawer')?.classList.contains('open')) this._renderQueueList();
    const box = document.getElementById('npUpNext');
    if (!box) return;
    box.style.display = next ? '' : 'none';
    if (!next) return;
    document.getElementById('npUpNextCover').src = this._coverOf(next);
    document.getElementById('npUpNextTitle').textContent = next.title || '';
    document.getElementById('npUpNextArtist').textContent = this.cleanArtistName(next.artist, next.title);
  }

  // ════════════════════════════════════════════════════════════════
  //  System tray and mini player
  // ════════════════════════════════════════════════════════════════
  _setupTrayAndMini() {
    window.chainsawAPI?.onPlayerCommand((command) => {
      if (command === 'toggle') this.togglePlayback();
      else if (command === 'next') this.playNext();
      else if (command === 'prev') this.playPrevious();
      else if (command === 'mini') this.toggleMiniPlayer();
      else if (command === 'flush') this._flushSave(true); // the window is closing
      // Shuffle / repeat buttons of the Android notification
      else if (command === 'shuffle:on' || command === 'shuffle:off') this._setShuffle(command === 'shuffle:on');
      else if (typeof command === 'string' && command.startsWith('repeat:')) this._setRepeat(command.slice(7));
    });
    document.getElementById('btnMiniPlayer')?.addEventListener('click', () => this.toggleMiniPlayer());
    this._syncTray();
  }

  async toggleMiniPlayer() {
    const enable = !this._miniMode;
    if (enable) {
      // Panels don't fit in the mini window
      this.toggleLyrics(false);
      document.getElementById('queueDrawer')?.classList.remove('open');
      document.querySelectorAll('.modal-overlay').forEach(m => m.classList.remove('active'));
      this._closeSongMenu();
    }
    this._miniMode = await window.chainsawAPI.setMiniMode(enable);
    document.body.classList.toggle('mini-mode', this._miniMode);
    const btn = document.getElementById('btnMiniPlayer');
    if (btn) btn.title = this._miniMode ? 'Volver a la ventana completa' : 'Mini reproductor';
  }

  _syncTray() {
    const track = this.audio.currentTrack;
    window.chainsawAPI?.updatePlayerState({
      title: track?.title || '',
      artist: track ? this.cleanArtistName(track.artist, track.title) : '',
      isPlaying: this.audio.isPlaying
    });
  }

  // ════════════════════════════════════════════════════════════════
  //  Listening statistics
  // ════════════════════════════════════════════════════════════════
  // userData.stats = { months: { 'YYYY-MM': { seconds, plays: { songId: n }, artists: { key: n } } },
  //                    songs: { songId: song }, artists: { key: { name, id, thumbnail } } }
  // A play counts once the song has been listened to for 30 s (or half of a short song).
  _stats() {
    if (!this.userData.stats || typeof this.userData.stats !== 'object') this.userData.stats = {};
    const stats = this.userData.stats;
    stats.months = stats.months || {};
    stats.songs = stats.songs || {};
    stats.artists = stats.artists || {};
    return stats;
  }

  _statsBucket(date = new Date()) {
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
    const months = this._stats().months;
    if (!months[key]) months[key] = { seconds: 0, plays: {}, artists: {} };
    return months[key];
  }

  _startListenSession(track) {
    this._flushListening();
    this._listenSession = track ? { id: track.id || track.videoId, track, seconds: 0, lastTime: null, counted: false } : null;
  }

  // Called on every timeupdate: adds the real listening time (seeks are ignored)
  _trackListening(current, duration) {
    const session = this._listenSession;
    const track = this.audio.currentTrack;
    if (!session || !track || (track.id || track.videoId) !== session.id) return;
    if (!this.audio.isPlaying || session.lastTime === null) {
      session.lastTime = current;
      return;
    }
    const delta = current - session.lastTime;
    session.lastTime = current;
    if (delta <= 0 || delta > 2) return;

    session.seconds += delta;
    this._listenPending += delta;
    const needed = duration > 0 ? Math.min(30, duration / 2) : 30;
    if (!session.counted && session.seconds >= needed) {
      session.counted = true;
      this._countPlay(session.track);
    } else if (this._listenPending >= 60) {
      this._flushListening();
      this._saveUserData();
    }
  }

  _flushListening() {
    if (this._listenPending > 0) {
      this._statsBucket().seconds += this._listenPending;
      this._listenPending = 0;
    }
  }

  _artistStatsKey(track) {
    return track.artistId || this.cleanArtistName(track.artist, track.title).toLowerCase();
  }

  _countPlay(track) {
    const stats = this._stats();
    const bucket = this._statsBucket();
    const id = track.id || track.videoId;
    const artistName = this.cleanArtistName(track.artist, track.title);
    const artistKey = this._artistStatsKey(track);

    bucket.plays[id] = (bucket.plays[id] || 0) + 1;
    bucket.artists[artistKey] = (bucket.artists[artistKey] || 0) + 1;
    // Embedded covers of local files are large: keep only image links
    const { cover, ...song } = track;
    const now = Date.now();
    stats.songs[id] = {
      ...song,
      cover: cover && !String(cover).startsWith('data:') ? cover : undefined,
      firstPlayed: stats.songs[id]?.firstPlayed || now, // for the automatic playlists
      lastPlayed: now
    };
    stats.artists[artistKey] = {
      name: artistName,
      id: track.artistId || stats.artists[artistKey]?.id || null,
      thumbnail: stats.artists[artistKey]?.thumbnail || track.thumbnail || null
    };
    this._flushListening();
    this._saveUserData();
  }

  // Totals for 'month' (this month), 'year' (this year) or 'all'
  _statsForPeriod(period) {
    const now = new Date();
    const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const stats = this._stats();
    const totals = { seconds: 0, plays: {}, artists: {} };
    Object.entries(stats.months).forEach(([key, bucket]) => {
      if (period === 'month' && key !== monthKey) return;
      if (period === 'year' && !key.startsWith(`${now.getFullYear()}-`)) return;
      totals.seconds += bucket.seconds || 0;
      Object.entries(bucket.plays || {}).forEach(([k, n]) => { totals.plays[k] = (totals.plays[k] || 0) + n; });
      Object.entries(bucket.artists || {}).forEach(([k, n]) => { totals.artists[k] = (totals.artists[k] || 0) + n; });
    });
    const sortDesc = (obj) => Object.entries(obj).sort((a, b) => b[1] - a[1]);
    return {
      seconds: totals.seconds,
      totalPlays: Object.values(totals.plays).reduce((a, b) => a + b, 0),
      songs: sortDesc(totals.plays).filter(([k]) => stats.songs[k]).map(([k, n]) => ({ song: stats.songs[k], plays: n })),
      artists: sortDesc(totals.artists).filter(([k]) => stats.artists[k]).map(([k, n]) => ({ artist: stats.artists[k], plays: n }))
    };
  }

  _renderStats() {
    this._flushListening();
    const period = this._statsPeriod || 'month';
    document.querySelectorAll('#statsPeriods [data-period]').forEach(b => b.classList.toggle('active', b.dataset.period === period));
    const data = this._statsForPeriod(period);
    const periodName = { month: 'este mes', year: `en ${new Date().getFullYear()}`, all: 'desde siempre' }[period];
    const empty = data.totalPlays === 0;
    document.getElementById('statsEmpty').style.display = empty ? '' : 'none';
    document.getElementById('statsContent').style.display = empty ? 'none' : '';
    document.getElementById('statsSubtitle').textContent = `Lo que más escuchas ${periodName}`;
    if (empty) return;

    const minutes = Math.round(data.seconds / 60);
    // Counted songs whose details are missing leave the lists shorter, or empty
    const topSong = data.songs[0] || { song: { title: '—', artist: '' }, plays: 0 };
    const topArtist = data.artists[0] || { artist: { name: '—' }, plays: 0 };
    document.getElementById('statsWrapped').innerHTML = `
      <div class="stats-wrapped-item">
        <span class="stats-wrapped-label">Tu canción ${this.escapeHTML(periodName)}</span>
        <span class="stats-wrapped-value">${this.escapeHTML(topSong.song.title)}</span>
        <span class="stats-wrapped-sub">${this.escapeHTML(this.cleanArtistName(topSong.song.artist, topSong.song.title))} · ${topSong.plays} ${topSong.plays === 1 ? 'vez' : 'veces'}</span>
      </div>
      <div class="stats-wrapped-item">
        <span class="stats-wrapped-label">Tu artista ${this.escapeHTML(periodName)}</span>
        <span class="stats-wrapped-value">${this.escapeHTML(topArtist.artist.name)}</span>
        <span class="stats-wrapped-sub">${topArtist.plays} ${topArtist.plays === 1 ? 'reproducción' : 'reproducciones'}</span>
      </div>
    `;
    const card = (value, label) => `<div class="stats-card"><span class="stats-card-value">${value}</span><span class="stats-card-label">${label}</span></div>`;
    document.getElementById('statsCards').innerHTML = [
      card(minutes.toLocaleString('es'), 'minutos escuchados'),
      card(data.totalPlays.toLocaleString('es'), 'reproducciones'),
      card(data.songs.length.toLocaleString('es'), 'canciones distintas'),
      card(data.artists.length.toLocaleString('es'), 'artistas')
    ].join('');

    this._renderCards(document.getElementById('statsArtistsRow'), data.artists.slice(0, 12).map(({ artist, plays }) => ({
      kind: artist.id ? 'artist' : 'artistName',
      browseId: artist.id,
      title: artist.name,
      subtitle: `${plays} ${plays === 1 ? 'reproducción' : 'reproducciones'}`,
      thumbnail: artist.thumbnail
    })));

    // The album line of each row shows the play count
    this._statsTopSongs = data.songs.slice(0, 25).map(({ song, plays }) => ({ ...song, album: `${plays} ${plays === 1 ? 'reproducción' : 'reproducciones'}` }));
    this._renderSongTable('statsSongList', this._statsTopSongs);
  }

  resetStats() {
    if (!confirm('¿Borrar todas tus estadísticas de escucha? No se puede deshacer.')) return;
    this.userData.stats = {};
    this._listenPending = 0;
    this._saveUserData();
    this._renderStats();
  }

  // ════════════════════════════════════════════════════════════════
  //  Settings: theme and library backup
  // ════════════════════════════════════════════════════════════════
  _setupSettings() {
    this._setupAppUpdates();
    document.querySelectorAll('#statsPeriods [data-period]').forEach(btn => {
      btn.addEventListener('click', () => {
        this._statsPeriod = btn.dataset.period;
        this._renderStats();
      });
    });
    document.getElementById('btnPlayTopSongs')?.addEventListener('click', () => {
      if (this._statsTopSongs?.length) this.playQueue(this._statsTopSongs, 0);
    });
    document.querySelectorAll('#themeOptions [data-theme]').forEach(btn => {
      btn.addEventListener('click', () => {
        this.userData.settings.theme = btn.dataset.theme;
        this._saveUserData();
        this.applyTheme(btn.dataset.theme);
      });
    });
    // "Como el sistema" follows Windows while the app is open
    window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
      if (this._theme === 'system') this.applyTheme('system');
    });
    document.getElementById('btnExportLibrary')?.addEventListener('click', () => this.exportLibrary());
    document.getElementById('btnImportLibrary')?.addEventListener('click', () => this.importLibrary());
    document.getElementById('btnResetStats')?.addEventListener('click', () => this.resetStats());
    document.getElementById('btnUpdateYtDlp')?.addEventListener('click', () => this.updateYtDlp());
  }

  async _renderSettings() {
    const el = document.getElementById('ytdlpVersion');
    if (!el || this._updatingYtDlp) return;
    const version = await window.chainsawAPI.getYtDlpVersion().catch(() => null);
    el.textContent = version ? `Versión instalada: ${version}` : 'No se encontró yt-dlp: la música online no funcionará hasta instalarlo';
  }

  async updateYtDlp() {
    const btn = document.getElementById('btnUpdateYtDlp');
    const label = btn.querySelector('span');
    const el = document.getElementById('ytdlpVersion');
    this._updatingYtDlp = true;
    btn.disabled = true;
    label.textContent = 'Actualizando... (puede tardar un minuto)';
    try {
      const res = await window.chainsawAPI.updateYtDlp();
      el.textContent = `Versión instalada: ${res.after || 'desconocida'}`;
      this._showToast(res.updated
        ? `yt-dlp actualizado de ${res.before} a ${res.after}`
        : `Ya tienes la versión más reciente de yt-dlp (${res.after})`);
      this._consecutiveFailures = 0;
    } catch (e) {
      this._showToast(this._ipcErrorText(e));
    } finally {
      this._updatingYtDlp = false;
      btn.disabled = false;
      label.textContent = 'Buscar actualización';
    }
  }

  applyTheme(theme) {
    this._theme = ['dark', 'light', 'system'].includes(theme) ? theme : 'dark';
    const light = this._theme === 'light'
      || (this._theme === 'system' && window.matchMedia('(prefers-color-scheme: light)').matches);
    document.body.classList.toggle('theme-light', light);
    document.querySelectorAll('#themeOptions [data-theme]').forEach(b => b.classList.toggle('active', b.dataset.theme === this._theme));
  }

  async exportLibrary() {
    this._flushListening();
    const { favorites, playlists, history, searchHistory, stats, settings } = this.userData;
    try {
      const file = await window.chainsawAPI.exportLibrary({ favorites, playlists, history, searchHistory, stats, settings });
      if (file) this._showToast(`Biblioteca exportada a ${file}`);
    } catch (e) {
      this._showToast(`No se pudo exportar: ${e.message}`);
    }
  }

  async importLibrary() {
    let incoming;
    try {
      incoming = await window.chainsawAPI.importLibrary();
    } catch (e) {
      this._showToast(`No se pudo importar: ${e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`);
      return;
    }
    if (!incoming) return;
    const summary = this._mergeLibrary(incoming);
    this._cacheCovers([...this.userData.favorites, ...this.userData.playlists.flatMap(p => p.songs)]);
    this._saveUserData();
    this._renderPlaylistsSidebar();
    this._rerenderList(this.activeView);
    this._songStatesChanged({ rerender: false });
    const added = summary.favorites + summary.playlists + summary.playlistSongs;
    this._showToast(added === 0
      ? 'Ya tenías todo lo de ese archivo: no se añadió nada'
      : `Importado: ${summary.favorites} favoritos, ${summary.playlists} playlists nuevas y ${summary.playlistSongs} canciones en playlists existentes`);
  }

  // Adds what the imported library has and this one doesn't; nothing is removed.
  // Statistics keep the larger count per month, so importing your own backup again
  // does not double them.
  _mergeLibrary(incoming) {
    const keyOf = (s) => s && (s.id || s.videoId);
    // Paths to files on another computer mean nothing here (and must not become files
    // this app may read): imported songs keep only what is needed to stream them
    const songsOf = (arr) => Array.isArray(arr)
      ? arr
        .filter(s => s && typeof s === 'object' && typeof s.title === 'string' && /^[A-Za-z0-9_-]{11}$/.test(s.videoId || ''))
        .map(({ path, filePath, isLocal, isDownloaded, cover, ...song }) => ({
          ...song,
          ...(typeof cover === 'string' && /^https:/.test(cover) ? { cover } : {})
        }))
      : [];
    const summary = { favorites: 0, playlists: 0, playlistSongs: 0 };

    const favIds = new Set(this.userData.favorites.map(keyOf));
    songsOf(incoming.favorites).forEach(s => {
      if (favIds.has(keyOf(s))) return;
      favIds.add(keyOf(s));
      this.userData.favorites.push({ ...s });
      summary.favorites++;
    });

    (Array.isArray(incoming.playlists) ? incoming.playlists : []).forEach(pl => {
      if (!pl || typeof pl.name !== 'string') return;
      const songs = songsOf(pl.songs);
      const target = this.userData.playlists.find(p => (pl.sourceId && p.sourceId === pl.sourceId) || p.name === pl.name);
      if (target) {
        const ids = new Set(target.songs.map(keyOf));
        songs.forEach(s => {
          if (ids.has(keyOf(s))) return;
          ids.add(keyOf(s));
          target.songs.push({ ...s });
          summary.playlistSongs++;
        });
        return;
      }
      this.userData.playlists.push({
        id: `pl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        name: pl.name,
        description: typeof pl.description === 'string' ? pl.description : 'Mi lista de reproducción',
        songs: songs.map(s => ({ ...s })),
        // Custom cover files belong to the other computer; image links still work
        cover: typeof pl.cover === 'string' && /^https?:/.test(pl.cover) ? pl.cover : null,
        sourceId: typeof pl.sourceId === 'string' ? pl.sourceId : null
      });
      summary.playlists++;
    });

    const historyIds = new Set((this.userData.history || []).map(keyOf));
    this.userData.history = [
      ...(this.userData.history || []),
      ...songsOf(incoming.history).filter(s => !historyIds.has(keyOf(s)))
    ].slice(0, 50);

    const searches = (Array.isArray(incoming.searchHistory) ? incoming.searchHistory : []).filter(q => typeof q === 'string');
    const current = this.userData.searchHistory || [];
    this.userData.searchHistory = [...current, ...searches.filter(q => !current.some(c => c.toLowerCase() === q.toLowerCase()))].slice(0, 10);

    if (incoming.stats && typeof incoming.stats === 'object') {
      const stats = this._stats();
      // Keys come from the file: '__proto__' and similar must not replace an object's
      // prototype, and only own properties count as "already present"
      const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
      const entriesOf = (obj) => (obj && typeof obj === 'object' && !Array.isArray(obj) ? Object.entries(obj) : [])
        .filter(([k]) => !UNSAFE_KEYS.has(k));
      const has = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

      entriesOf(incoming.stats.months).forEach(([month, bucket]) => {
        if (!/^\d{4}-\d{2}$/.test(month) || !bucket || typeof bucket !== 'object') return;
        const target = has(stats.months, month) ? stats.months[month] : (stats.months[month] = { seconds: 0, plays: {}, artists: {} });
        target.seconds = Math.max(target.seconds || 0, Number(bucket.seconds) || 0);
        ['plays', 'artists'].forEach(field => {
          if (!target[field] || typeof target[field] !== 'object') target[field] = {};
          entriesOf(bucket[field]).forEach(([k, n]) => {
            target[field][k] = Math.max((has(target[field], k) && Number(target[field][k])) || 0, Number(n) || 0);
          });
        });
      });
      entriesOf(incoming.stats.songs).forEach(([k, s]) => {
        const [clean] = songsOf([s]);
        if (!has(stats.songs, k) && clean) stats.songs[k] = clean;
      });
      entriesOf(incoming.stats.artists).forEach(([k, a]) => {
        if (!has(stats.artists, k) && a && typeof a === 'object' && typeof a.name === 'string') {
          stats.artists[k] = { ...a };
        }
      });
    }
    return summary;
  }

  _setupAudioListeners() {
    const btnPlayPause = document.getElementById('btnPlayPause');
    const iconPlay = document.getElementById('iconPlay');
    const iconPause = document.getElementById('iconPause');
    const timeCurrent = document.getElementById('timeCurrent');
    const timeTotal = document.getElementById('timeTotal');
    const progressFill = document.getElementById('progressFill');
    const progressThumb = document.getElementById('progressThumb');
    const progressBuffered = document.getElementById('progressBuffered');

    this.audio.onPlayStateChange = (isPlaying) => {
      // When playback stopped, to reload old stream links on resume (see togglePlayback)
      this._pausedAt = isPlaying ? 0 : (this._pausedAt || Date.now());
      if (!isPlaying && this.audio.currentTrack) this._saveUserData(); // remembers the position
      this._syncTray();
      if (isPlaying) {
        btnPlayPause.classList.add('is-playing');
        iconPlay.style.display = 'none';
        iconPause.style.display = 'block';
      } else {
        btnPlayPause.classList.remove('is-playing');
        iconPlay.style.display = 'block';
        iconPause.style.display = 'none';
        if (!this._isLoadingTrack) btnPlayPause.classList.remove('is-loading');
      }
    };

    this.audio.onLoadingChange = (isLoading) => {
      btnPlayPause.classList.toggle('is-loading', isLoading);
    };

    this.audio.onTimeUpdate = (current, duration) => {
      this._trackListening(current, duration);
      timeCurrent.textContent = this.formatSeconds(current);
      timeTotal.textContent = this.formatSeconds(duration);

      if (duration > 0) {
        const percent = (current / duration) * 100;
        progressFill.style.width = `${percent}%`;
        progressThumb.style.left = `${percent}%`;
      }

      this.lyrics?.updateTime(current);
    };

    this.audio.onProgress = (bufferedEnd, duration) => {
      if (duration > 0 && progressBuffered) {
        const percent = (bufferedEnd / duration) * 100;
        progressBuffered.style.width = `${percent}%`;
      }
    };

    this.audio.onEnded = async () => {
      if (this._sleepAtTrackEnd) {
        this._sleepAtTrackEnd = false;
        document.querySelectorAll('.sleep-pill').forEach(p => p.classList.remove('active'));
        document.getElementById('sleepOff')?.classList.add('active');
        if (this.audio.onPlayStateChange) this.audio.onPlayStateChange(false);
        this._showToast('Temporizador: la música se detuvo al terminar la canción');
        this._planNext();
        return;
      }
      if (this.repeatMode === 'one') {
        this._startListenSession(this.audio.currentTrack); // each repeat is a new play
        this.audio.seek(0);
        this.audio.play();
      } else {
        const planned = this._plannedIndex();
        let next = planned !== undefined ? planned : this._autoNextIndex();
        if (next === null && this._autoplayEnabled()) {
          // Usually the suggestions arrived while the song played; otherwise wait for them
          await this._extendWithRadio();
          next = this._autoNextIndex();
        }
        if (next === null) {
          // Repeat off and the queue is finished: stop here
          if (this.audio.onPlayStateChange) this.audio.onPlayStateChange(false);
        } else {
          this._playIndex(next);
        }
      }
    };

    this.audio.onError = (message) => {
      const track = this.audio.currentTrack;
      const trackId = track && (track.id || track.videoId);
      const code = Number(this.audio.audio.error && this.audio.audio.error.code) || 0;
      const reason = String(message || '');
      this._notePlaybackError(track, code, reason);
      const wasPlaying = this.audio.isPlaying;
      const position = this.audio.audio.currentTime;
      const duration = this.audio.audio.duration;
      this.audio.isPlaying = false;
      if (this.audio.onPlayStateChange) this.audio.onPlayStateChange(false);

      if (this._skipTimer) return; // The same failure is reported more than once

      // An online song that fails usually has a dead link: it expired, or the network changed
      // (YouTube's links only work on the connection they were asked from). The saved link is
      // thrown away and the song gets a new one, once, going on from the same second.
      if (track && !track.isLocal && track.videoId) {
        window.chainsawAPI?.forgetStream?.(track.videoId);
      }
      // Paused: nothing to fix now, and nothing must start by itself. Play loads the song
      // again from there (togglePlayback). While paused Android can take the decoder away for
      // another app (a video, a game), which is reported as an error of the song.
      if (track && !wasPlaying && !this._isLoadingTrack) return;
      if (track && !track.isLocal && track.videoId) {
        if (this._streamRetryId !== trackId && !this._isOffline()) {
          this._streamRetryId = trackId;
          if (position > 1 && isFinite(duration) && duration > 0) this._restartCurrentAt(position / duration);
          else this.playSong(track);
          return;
        }
        this._streamRetryId = null; // choosing it again tries again
      }

      // A downloaded song that fails: one error does not mean a bad file (the player can fail
      // for a moment), so the file gets a second try. If it fails again the song streams, for
      // ten minutes and only while there is internet: offline the file is always used.
      if (track && track.isLocal && track.videoId) {
        if (this._localRetryId !== trackId) {
          this._localRetryId = trackId;
          console.warn('Downloaded file failed, trying it again:', track.path);
          this.playSong(track);
          return;
        }
        this._localRetryId = null;
        if (!this._isOffline()) {
          this._brokenDownloads = this._brokenDownloads || new Map();
          this._brokenDownloads.set(trackId, Date.now() + 10 * 60 * 1000);
          this._showToast(`El archivo descargado de "${track.title || 'esta canción'}" falló: suena online`);
          this.playSong(track);
          return;
        }
      }

      // An online song failing without a connection: for a minute only downloaded songs
      // are chosen, and the next one starts at once
      // The phone can say it is online with a connection that reaches nothing (a Wi-Fi without
      // internet, no coverage): two network errors in a row on one song count as offline
      const noNetwork = [2001, 2002].includes(code)
        || /resolve|network|HTTPSConnection|getaddrinfo|timed out|ENOTFOUND|EAI_AGAIN/i.test(reason);
      if (track && !track.isLocal && (navigator.onLine === false || noNetwork)) this._offlineUntil = Date.now() + 60000;
      const offlineFailure = !!track && !track.isLocal && this._isOffline();
      this._showToast(offlineFailure
        ? `Sin conexión: "${track.title || 'esta canción'}" no está descargada`
        : track?.title ? `No se pudo reproducir "${track.title}"` : 'No se pudo reproducir la canción');
      if (trackId) this._shufflePlayed.add(trackId);

      if (!offlineFailure) this._consecutiveFailures++;
      if (this._consecutiveFailures >= 3) {
        // Several online songs failing in a row usually means yt-dlp is out of date
        this._showToast('Reproducción detenida: fallaron varias canciones seguidas. Si se repite, actualiza yt-dlp en Ajustes');
        return;
      }

      // Move on after a moment, so the message can be read. The next song is chosen then:
      // the queue may change meanwhile (a song added to a playlist, another one chosen)
      if (this._autoNextIndex() === null) return;
      this._skipTimer = setTimeout(() => {
        this._skipTimer = null;
        const next = this._autoNextIndex();
        if (next !== null && next !== this.queueIndex) this._playIndex(next, false);
      }, offlineFailure ? 300 : 1800);
    };

    // When dual-deck crossfade transitions to the next track
    // Android: a song of a queue chosen in Android Auto. The page shows it and counts it
    // (history, statistics); the service keeps choosing what follows.
    this.audio.onExternalTrack = (track) => {
      this._rememberCurrent();
      this.queue = [track];
      this.queueIndex = 0;
      this._nextPlan = null;
      this._startListenSession(track);
      this._updatePlayerMetadata(track);
      this._renderQueueList();
      this._highlightCurrentPlayingRows();
      this._renderUpNext?.();
      this.lyrics?.fetchLyrics(track);
      this._recordHistory(track);
    };

    // Android: the player service went on alone with the queue's next songs while the page
    // was frozen; the page finds the song in its queue and carries on from there
    this.audio.canAdopt = (track) => {
      const id = track && (track.id || track.videoId);
      return !!id && this.queue.some(s => (s.id || s.videoId) === id);
    };
    // The queue's song with that id, ready to play (its downloaded file if there is one)
    this.audio.findQueued = (id) => {
      const song = this.queue.find(s => (s.id || s.videoId) === id);
      return song ? this._withDownload(song) : null;
    };
    this.audio.onAdoptedTrack = (track) => {
      const id = track.id || track.videoId;
      const idx = this.queue.findIndex(s => (s.id || s.videoId) === id);
      if (idx < 0) return;
      this._rememberCurrent();
      this.queueIndex = idx;
      this.currentTrack = track;
      this._startListenSession(track);
      this._shufflePlayed.add(id);
      this._updatePlayerMetadata(track);
      this._renderQueueList();
      this._highlightCurrentPlayingRows();
      this.lyrics?.fetchLyrics(track);
      this._recordHistory(this.queue[idx]);
      this._planNext();
    };

    this.audio.onCrossfadeTransition = (nextTrack) => {
      this._rememberCurrent();
      this._startListenSession(nextTrack);
      const planned = this._plannedIndex();
      const nextId = nextTrack && (nextTrack.id || nextTrack.videoId);
      const current = this.queue[this.queueIndex];
      if (current && nextId && (current.id || current.videoId) === nextId) {
        // The page already moved to this song (it was asked for it a moment before)
      } else if (planned !== undefined && planned !== null) {
        this.queueIndex = planned;
      } else if (this.queue.length > 0) {
        // No plan (a new song was being loaded): the queue position of the song that began
        const len = this.queue.length;
        let found = -1;
        for (let step = 1; step <= len && found < 0; step++) {
          const i = (this.queueIndex + step) % len;
          if ((this.queue[i].id || this.queue[i].videoId) === nextId) found = i;
        }
        this.queueIndex = found >= 0 ? found : (this.queueIndex + 1) % len;
      }
      this._shufflePlayed.add(nextTrack.id || nextTrack.videoId);
      this._updatePlayerMetadata(nextTrack);
      this._renderQueueList();
      this._highlightCurrentPlayingRows();
      this.lyrics?.fetchLyrics(nextTrack);
      this._recordHistory(nextTrack);
      this._planNext();
    };
  }

  // Decide once which song plays next (a random pick in shuffle mode) and get it
  // ready: its stream is resolved ahead of time and, with crossfade, pre-loaded.
  // The song end, the crossfade and "next" all use this same plan.
  _planNext() {
    this._nextPlan = null;
    if (!this.audio.activeDeck.audio.getAttribute('src')) {
      this._renderUpNext();
      return;
    }
    if (this._sleepAtTrackEnd) {
      // Sleep timer "al terminar la canción": nothing follows this song
      this._nextPlan = { idx: null, id: null };
      this.audio.setUpcoming?.([]);
      this._renderUpNext();
      this.audio.prepareCrossfadeNext(null).catch(() => {});
      return;
    }

    const idx = this._autoNextIndex();
    const song = idx === null ? null : this.queue[idx];
    this._nextPlan = { idx, id: song ? (song.id || song.videoId) : null };
    this._renderUpNext();
    this.audio.setUpcoming?.(this._upcomingSongs(idx));

    // End of the queue with autoplay on: fetch similar songs, then plan again
    if (idx === null && this._autoplayEnabled() && !this._isOffline()) {
      this._extendWithRadio().then(added => { if (added) this._planNext(); });
    }

    if (!song || idx === this.queueIndex) {
      this.audio.prepareCrossfadeNext(null).catch(() => {}); // clears any prepared track
      return;
    }
    const playable = this._withDownload(song);
    // The Android engine always pre-loads the next song (preloadsNext): its native player
    // then starts it by itself, with no gap, even while the app is in the background
    if (this.audio.crossfadeSeconds > 0 || this.audio.preloadsNext) {
      this.audio.prepareCrossfadeNext(playable).catch(() => {}); // also resolves the stream
    } else {
      this.audio.prepareCrossfadeNext(null).catch(() => {});
      if (!playable.isLocal && playable.videoId) window.chainsawAPI?.prefetchStream(playable.videoId);
    }
  }

  // The songs that would play after the current one, starting with the planned next one,
  // in the order the app would choose them (Android plays them if the page is frozen)
  _upcomingSongs(firstIdx) {
    if (firstIdx === null || firstIdx === undefined) {
      const current = this.queue[this.queueIndex];
      // Repeat one with nothing else planned: the same song again
      return this.repeatMode === 'one' && current ? Array(10).fill(this._withDownload(current)) : [];
    }
    const order = this._upcomingIndices(30);
    if (order[0] !== firstIdx) order.unshift(firstIdx);
    return order.slice(0, 30).map(i => this.queue[i]).filter(s => s && this._canPlayNow(s)).map(s => this._withDownload(s));
  }

  // Current queue position of the planned next song: null means "stop here",
  // undefined means there is no valid plan (the queue changed under it)
  _plannedIndex() {
    const plan = this._nextPlan;
    if (!plan) return undefined;
    if (plan.idx === null) return null;
    const atIdx = this.queue[plan.idx];
    if (atIdx && (atIdx.id || atIdx.videoId) === plan.id) return plan.idx;
    const found = this.queue.findIndex(s => (s.id || s.videoId) === plan.id);
    return found >= 0 ? found : undefined;
  }

  _playIndex(idx, remember = true) {
    if (remember) this._rememberCurrent();
    this.queueIndex = idx;
    this.playSong(this.queue[idx]);
    this._renderQueueList();
  }

  _rememberCurrent() {
    const current = this.queue[this.queueIndex];
    if (!current) return;
    this._backStack.push(current.id || current.videoId);
    if (this._backStack.length > 200) this._backStack.shift();
  }

  // Load the current song again, resuming from the given fraction of its length
  _restartCurrentAt(ratio) {
    this.playSong(this.audio.currentTrack);
    this._pendingSeekRatio = ratio; // playSong clears it synchronously, before its first await
  }

  _setShuffle(on, { quiet = false } = {}) {
    this.isShuffle = !!on;
    this._shuffleOrder = [];
    const btn = document.getElementById('btnShuffle');
    if (btn) {
      btn.classList.toggle('active', this.isShuffle);
      btn.title = this.isShuffle ? 'Aleatorio: activado' : 'Aleatorio: desactivado';
    }
    if (!quiet) this._showToast(this.isShuffle ? 'Aleatorio activado' : 'Aleatorio desactivado');
    this._shufflePlayed.clear();
    const currentId = this.audio.currentTrack && (this.audio.currentTrack.id || this.audio.currentTrack.videoId);
    if (currentId) this._shufflePlayed.add(currentId);
    this._syncPlayModes();
    this._planNext();
  }

  _setRepeat(mode) {
    this.repeatMode = ['all', 'one', 'none'].includes(mode) ? mode : 'none';
    this._applyRepeatUI();
    this._showToast({ all: 'Repetir: toda la lista', one: 'Repetir: esta canción', none: 'Repetir desactivado' }[this.repeatMode]);
    this.userData.settings.repeatMode = this.repeatMode;
    this._saveUserData();
    this._planNext();
  }

  // Android shows shuffle and repeat in the media notification
  _syncPlayModes() {
    this.audio?.setPlayModes?.(this.isShuffle, this.repeatMode);
  }

  _applyRepeatUI() {
    this._syncPlayModes();
    const btnRepeat = document.getElementById('btnRepeat');
    if (!btnRepeat) return;
    const titles = { all: 'Repetir: toda la lista', one: 'Repetir: esta canción', none: 'Repetir: desactivado' };
    btnRepeat.classList.toggle('active', this.repeatMode !== 'none');
    btnRepeat.classList.toggle('repeat-one', this.repeatMode === 'one');
    btnRepeat.title = titles[this.repeatMode] || titles.none;
  }

  // Index the queue should advance to automatically, or null when playback should stop
  _autoNextIndex() {
    if (this.repeatMode === 'one') return null;
    return this._nextIndex(this._wrapsAtEnd());
  }

  // The queue was started from a list (a playlist, an album, Favoritos, Descargas,
  // the phone's music…), not from a single song (search, home, a link)
  _queueFromList() {
    const current = this.queue[this.queueIndex];
    const id = current && (current.id || current.videoId);
    return !!(id && this._queueContext.get(id));
  }

  // At the end of the queue: start it over (repeat all, or a list with autoplay on: the
  // list plays again instead of unrelated suggestions), or stop / add suggestions
  _wrapsAtEnd() {
    if (this.repeatMode === 'all') return true;
    return this.repeatMode === 'none' && this.userData.settings?.autoplay !== false && this._queueFromList();
  }

  // Next playable index. `wrap` allows starting over once the end (or every
  // shuffled song) is reached; unplayable tracks are skipped.
  _nextIndex(wrap) {
    const len = this.queue.length;
    if (len === 0) return null;

    if (this.isShuffle) {
      const pick = this._randomUnplayedIndex();
      if (pick !== null || !wrap) return pick;
      this._shufflePlayed.clear();
      this._shuffleOrder = []; // every song played: a new order for the next round
      return this._randomUnplayedIndex() ?? (this._canPlayNow(this.queue[this.queueIndex]) ? this.queueIndex : null);
    }

    for (let step = 1; step <= len; step++) {
      const i = this.queueIndex + step;
      if (i >= len && !wrap) return null;
      const idx = i % len;
      if (this._canPlayNow(this.queue[idx])) return idx;
    }
    return null;
  }

  // In shuffle the order is decided ahead (song ids in _shuffleOrder) instead of song by
  // song, so the queue can show exactly which songs come next. Songs added later go in
  // at random places after the ones already announced ("play next" goes first).
  _shuffleSequence() {
    const indexOf = new Map();
    this.queue.forEach((s, i) => {
      const id = s && (s.id || s.videoId);
      if (id && !indexOf.has(id)) indexOf.set(id, i);
    });
    const current = this.queue[this.queueIndex];
    const currentId = current && (current.id || current.videoId);
    const waiting = (id) => indexOf.has(id) && id !== currentId && !this._shufflePlayed.has(id);
    const order = (this._shuffleOrder || []).filter(waiting);
    const known = new Set(order);
    const added = [...indexOf.keys()].filter(id => waiting(id) && !known.has(id));
    for (let i = added.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [added[i], added[j]] = [added[j], added[i]];
    }
    added.forEach((id) => {
      // After the first few announced songs, so what the queue shows stays true
      const from = Math.min(order.length, 5);
      order.splice(from + Math.floor(Math.random() * (order.length - from + 1)), 0, id);
    });
    this._shuffleOrder = order;
    return order.map(id => indexOf.get(id));
  }

  _randomUnplayedIndex() {
    return this._shuffleSequence().find(i => this._canPlayNow(this.queue[i])) ?? null;
  }

  // Queue positions in the order they will play after the current song, starting with
  // the planned next one (shuffle and repeat included)
  _upcomingIndices(limit = 500) {
    const planned = this._plannedIndex();
    const first = planned !== undefined ? planned : this._autoNextIndex();
    if (first === null || first === undefined) return [];
    const order = [first];
    if (this.isShuffle) {
      this._shuffleSequence().forEach((i) => { if (i !== first) order.push(i); });
    } else {
      const len = this.queue.length;
      for (let step = 1; step < len && order.length < limit; step++) {
        const i = first + step;
        if (i >= len && !this._wrapsAtEnd()) break;
        if (i % len === this.queueIndex) break;
        order.push(i % len);
      }
    }
    return order.filter(i => this._canPlayNow(this.queue[i])).slice(0, limit);
  }

  togglePlayback() {
    if (!this.audio.currentTrack) return; // nothing chosen yet
    // At startup the last track is only displayed, not loaded: load it on first play
    const loaded = this.audio.activeDeck.audio.getAttribute('src');
    if (!this.audio.isPlaying && !loaded && this.audio.currentTrack) {
      // Keep a position picked on the progress bar before pressing play
      this._restartCurrentAt(this._pendingSeekRatio);
      return;
    }
    // A failed or expired stream cannot resume: load it again from the same position.
    // After a long pause an online song's link has likely expired too (YouTube's last a
    // few hours): it is renewed before resuming, instead of failing and skipping the song.
    const deckAudio = this.audio.audio;
    const track = this.audio.currentTrack;
    const longPaused = this._pausedAt > 0 && Date.now() - this._pausedAt > STALE_STREAM_PAUSE_MS;
    if (!this.audio.isPlaying && track && (deckAudio.error || (longPaused && !track.isLocal))) {
      const dur = deckAudio.duration;
      this._pausedAt = 0;
      this._restartCurrentAt(isFinite(dur) && dur > 0 ? deckAudio.currentTime / dur : null);
      return;
    }
    this.audio.togglePlay();
  }

  // Manual "next" always wraps around, even with repeat off
  playNext() {
    if (this.audio.isExternal?.()) { // the car's queue: the service picks the next song
      this.audio.externalSkip('next');
      return;
    }
    const planned = this._plannedIndex();
    const idx = planned !== undefined && planned !== null ? planned : this._nextIndex(true);
    if (idx !== null) this._playIndex(idx);
  }

  playPrevious() {
    if (this.audio.isExternal?.()) {
      this.audio.externalSkip('prev');
      return;
    }
    const len = this.queue.length;
    if (len === 0) return;
    if (this.audio.audio.currentTime > 3) {
      this.audio.seek(0);
      return;
    }
    // In shuffle, "previous" means the song heard before this one
    if (this.isShuffle) {
      while (this._backStack.length > 0) {
        const id = this._backStack.pop();
        const idx = this.queue.findIndex(s => (s.id || s.videoId) === id);
        if (idx >= 0 && idx !== this.queueIndex && this._isPlayable(this.queue[idx])) {
          this._playIndex(idx, false);
          return;
        }
      }
      this.audio.seek(0);
      return;
    }
    for (let step = 1; step <= len; step++) {
      const idx = (this.queueIndex - step + len) % len;
      if (this._canPlayNow(this.queue[idx])) {
        this._playIndex(idx);
        return;
      }
    }
  }

  _renderQueueList() {
    const list = document.getElementById('queueList');
    if (!list) return;

    if (this.queue.length === 0) {
      list.innerHTML = `<div style="text-align: center; color: var(--text-muted); padding: 30px 10px; font-size: 13px;">No hay canciones en cola</div>`;
      return;
    }

    // The order they will really play in: the song playing now, what comes next (in
    // shuffle, the order decided ahead) and the rest. Tapping a song plays it at once,
    // skipping the ones before it. Dragging reorders (not in shuffle, where the list is
    // not the queue's order).
    const upcoming = this._upcomingIndices();
    const shown = new Set([this.queueIndex, ...upcoming]);
    const rest = this.queue.map((s, i) => i).filter(i => !shown.has(i));
    const draggable = !this.isShuffle;
    const item = (idx, { isCurrent = false, isNext = false, dim = false } = {}) => {
      const song = this.queue[idx];
      if (!song) return '';
      const coverUrl = this._coverOf(song);
      const cleanArtist = this.cleanArtistName(song.artist, song.title);
      const radio = this._radioItems.has(song);
      return `
        <div class="queue-item ${isCurrent ? 'current' : ''}${isNext ? ' next' : ''}${dim ? ' dim' : ''}" data-index="${idx}" draggable="${draggable}" title="${isCurrent ? 'Sonando ahora' : 'Tocar para escucharla ya'}${draggable ? ' · arrastra para reordenar' : ''}" style="${isCurrent ? 'border-left: 3px solid var(--accent); background: rgba(99, 102, 241, 0.15);' : ''}">
          <img class="queue-item-thumb" src="${this.escapeHTML(coverUrl)}" alt="Thumb">
          <div class="queue-item-info">
            <div class="queue-item-title">${isNext ? '<span class="queue-next-badge">Siguiente</span>' : ''}${this.escapeHTML(song.title)}</div>
            <div class="queue-item-artist">${this.escapeHTML(cleanArtist)}${radio ? ' · parecida' : ''}</div>
          </div>
          ${isCurrent ? '' : '<button class="queue-item-remove" data-remove title="Quitar de la cola">✕</button>'}
        </div>`;
    };
    const heading = (text) => `<div class="queue-separator">${text}</div>`;
    list.innerHTML = [
      this.queueIndex >= 0 && this.queue[this.queueIndex] ? heading('Sonando ahora') + item(this.queueIndex, { isCurrent: true }) : '',
      upcoming.length
        ? heading(`A continuación · ${upcoming.length} ${upcoming.length === 1 ? 'canción' : 'canciones'}${this.isShuffle ? ' (aleatorio)' : ''}`)
          + upcoming.map((idx, n) => item(idx, { isNext: n === 0 })).join('')
        : heading(this._autoplayEnabled() && !this._isOffline() ? 'A continuación · canciones parecidas al terminar' : 'No hay más canciones después de esta'),
      rest.length ? heading(this.isShuffle ? 'Ya sonaron' : 'Anteriores') + rest.map(idx => item(idx, { dim: true })).join('') : ''
    ].join('');

    list.querySelectorAll('.queue-item').forEach(item => {
      const idx = parseInt(item.getAttribute('data-index'), 10);
      item.addEventListener('click', (e) => {
        if (e.target.closest('[data-remove]')) {
          this.removeFromQueue(idx);
          return;
        }
        this._playIndex(idx);
      });
      item.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        this.openSongMenu(this.queue[idx], e.clientX, e.clientY, { mode: 'queue', index: idx });
      });

      // Drag and drop to reorder
      item.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('text/plain', String(idx));
        e.dataTransfer.effectAllowed = 'move';
        item.classList.add('dragging');
      });
      item.addEventListener('dragend', () => item.classList.remove('dragging'));
      item.addEventListener('dragover', (e) => {
        e.preventDefault();
        item.classList.add('drag-over');
      });
      item.addEventListener('dragleave', () => item.classList.remove('drag-over'));
      item.addEventListener('drop', (e) => {
        e.preventDefault();
        item.classList.remove('drag-over');
        const from = parseInt(e.dataTransfer.getData('text/plain'), 10);
        if (!isNaN(from)) this.moveInQueue(from, idx);
      });
    });
  }

  removeFromQueue(idx) {
    if (idx === this.queueIndex || idx < 0 || idx >= this.queue.length) return;
    this.queue.splice(idx, 1);
    if (idx < this.queueIndex) this.queueIndex--;
    this._renderQueueList();
    this._planNext();
  }

  // The moved song takes the position of the one it was dropped on
  moveInQueue(from, to) {
    if (from === to || from < 0 || to < 0 || from >= this.queue.length || to >= this.queue.length) return;
    const current = this.queue[this.queueIndex];
    const [moved] = this.queue.splice(from, 1);
    this._radioItems.delete(moved); // placed by hand: no longer an autoplay suggestion
    this.queue.splice(to, 0, moved);
    this.queueIndex = this.queue.indexOf(current);
    this._renderQueueList();
    this._planNext();
  }

  playNextSong(song) {
    if (this.queue.length === 0 || this.queueIndex < 0) {
      this.playQueue([song], 0);
      return;
    }
    if (this._placeInQueue(song, this.queueIndex + 1)) {
      const id = song.id || song.videoId;
      this._shuffleOrder = [id, ...(this._shuffleOrder || []).filter(x => x !== id)];
      this._planNext();
      this._showToast(`"${song.title}" sonará a continuación`);
    }
  }

  // Like Spotify, songs added by hand go before the autoplay suggestions
  addToQueue(song) {
    if (this.queue.length === 0 || this.queueIndex < 0) {
      this.playQueue([song], 0);
      return;
    }
    let position = this.queue.findIndex((s, i) => i > this.queueIndex && this._radioItems.has(s));
    if (position < 0) position = this.queue.length;
    if (this._placeInQueue(song, position)) {
      this._showToast(`"${song.title}" añadida a la cola`);
    }
  }

  // Inserts a copy of the song at `position`, dropping its other copies in the queue
  _placeInQueue(song, position) {
    const id = song.id || song.videoId;
    const current = this.queue[this.queueIndex];
    if (current && (current.id || current.videoId) === id) {
      this._showToast(`"${song.title}" ya está sonando`);
      return false;
    }
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if ((this.queue[i].id || this.queue[i].videoId) === id) {
        this.queue.splice(i, 1);
        if (i < this.queueIndex) this.queueIndex--;
        if (i < position) position--;
      }
    }
    this.queue.splice(position, 0, { ...song });
    this._renderQueueList();
    this._planNext();
    return true;
  }

  // ════════════════════════════════════════════════════════════════
  //  Autoplay and song radio
  // ════════════════════════════════════════════════════════════════
  // Similar songs at the end of the queue: only after a single song (a search result,
  // a song on the home screen). A list starts over instead (see _wrapsAtEnd).
  _autoplayEnabled() {
    return this.userData.settings.autoplay !== false && this.repeatMode !== 'one' && !this._queueFromList();
  }

  // Appends songs similar to the seed (by default the current song, or the last
  // online one) to the queue. Each seed is used once, so a failure doesn't loop.
  _extendWithRadio(seedSong = null, { force = false } = {}) {
    const seed = seedSong || [this.queue[this.queueIndex], ...[...this.queue].reverse(), ...(this.userData.history || [])]
      .find(s => s && s.videoId);
    if (!seed) return Promise.resolve(false);
    if (!force && this._radioSeedId === seed.videoId) return this._radioRequest || Promise.resolve(false);

    this._radioSeedId = seed.videoId;
    this._radioRequest = (async () => {
      try {
        const res = await window.chainsawAPI.getRadio(seed.videoId);
        const known = new Set([...this.queue, ...(this.userData.history || []).slice(0, 25)].map(s => s.id || s.videoId));
        const fresh = (res?.songs || []).filter(s => !known.has(s.id)).slice(0, 20);
        fresh.forEach(s => this._radioItems.add(s));
        this.queue.push(...fresh);
        this._renderQueueList();
        return fresh.length > 0;
      } catch (e) {
        console.warn('Autoplay suggestions failed:', e);
        return false;
      } finally {
        this._radioRequest = null;
      }
    })();
    return this._radioRequest;
  }

  // Plays the song and continues with similar ones
  startRadio(song) {
    this.playQueue([song], 0);
    this._showToast(`Radio de "${song.title}"`);
    this._extendWithRadio(song, { force: true }).then(added => {
      if (added) this._planNext();
      else this._showToast('No se encontraron canciones parecidas');
    });
  }

  // ════════════════════════════════════════════════════════════════
  //  Song context menu (right click or "⋯")
  // ════════════════════════════════════════════════════════════════
  _setupSongMenu() {
    const close = () => this._closeSongMenu();
    document.addEventListener('mousedown', (e) => {
      if (!e.target.closest('#songMenu')) close();
    });
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    document.addEventListener('scroll', close, true);
  }

  _closeSongMenu() {
    document.getElementById('songMenu')?.remove();
  }

  // ctx: { mode: 'playlist' | 'queue' | 'downloads' | null, playlistId, index }
  openSongMenu(song, x, y, ctx = {}) {
    if (!song) return;
    this._closeSongMenu();
    const id = song.id || song.videoId;
    const isFav = this.userData.favorites.some(f => (f.id || f.videoId) === id);
    const downloaded = this._downloadFor(song);
    const playable = this._isPlayable(song);

    const entries = [];
    if (playable) {
      entries.push({ label: 'Reproducir a continuación', run: () => this.playNextSong(song) });
      entries.push({ label: 'Añadir a la cola', run: () => this.addToQueue(song) });
    }
    if (song.videoId) entries.push({ label: 'Iniciar radio de la canción', run: () => this.startRadio(song) });
    entries.push(null);
    if (this._canOpenArtist(song)) entries.push({ label: 'Ir al artista', run: () => this.openArtistFor(song) });
    if (song.albumId) entries.push({ label: 'Ir al álbum', run: () => this.openAlbum(song.albumId) });
    entries.push(null);
    entries.push({ label: isFav ? 'Quitar de Favoritos' : 'Añadir a Favoritos', run: () => this.toggleFavorite(song) });
    entries.push({ label: 'Añadir a playlist…', run: () => this.openAddToPlaylistModal(song) });
    if (ctx.mode === 'playlist' && ctx.playlistId) {
      entries.push({ label: 'Quitar de esta playlist', danger: true, run: () => this.removeFromPlaylist(ctx.playlistId, song) });
    }
    if (ctx.mode === 'queue' && ctx.index !== this.queueIndex) {
      entries.push({ label: 'Quitar de la cola', danger: true, run: () => this.removeFromQueue(ctx.index) });
    }
    if (downloaded) {
      entries.push({ label: 'Eliminar descarga', danger: true, run: () => this.handleDeleteDownload(downloaded) });
    } else if (song.videoId) {
      entries.push({ label: 'Descargar', run: () => this.handleDownload(song) });
    }

    this._showMenu(song.title, this.cleanArtistName(song.artist, song.title), entries, x, y);
  }

  // Generic popup menu: entries are { label, run, danger } or null for a separator
  _showMenu(title, subtitle, entries, x, y) {
    this._closeSongMenu();
    // Drop leading, trailing and repeated separators
    const items = entries.filter((e, i, all) => e !== null || (i > 0 && i < all.length - 1 && all[i - 1] !== null));
    while (items.length && items[items.length - 1] === null) items.pop();

    const menu = document.createElement('div');
    menu.id = 'songMenu';
    menu.className = 'context-menu';
    menu.setAttribute('role', 'menu');
    menu.innerHTML = `
      <div class="context-menu-header">
        <div class="context-menu-title">${this.escapeHTML(title)}</div>
        <div class="context-menu-sub">${this.escapeHTML(subtitle)}</div>
      </div>
      ${items.map((item, i) => item === null
        ? '<div class="context-menu-sep"></div>'
        : `<button class="context-menu-item${item.danger ? ' danger' : ''}" role="menuitem" data-i="${i}">${this.escapeHTML(item.label)}</button>`
      ).join('')}
    `;
    document.body.appendChild(menu);

    // Keep it inside the window
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;

    menu.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-i]');
      if (!btn) return;
      this._closeSongMenu();
      items[Number(btn.dataset.i)].run();
    });
  }

  toggleFavorite(song) {
    const id = song.id || song.videoId;
    const existingIndex = this.userData.favorites.findIndex(f => (f.id || f.videoId) === id);

    if (existingIndex >= 0) {
      this.userData.favorites.splice(existingIndex, 1);
    } else {
      this.userData.favorites.push({ ...song });
      this._cacheCovers([song]);
    }

    this._saveUserData();
    // The heart in every list and in the player; Favoritos redraws if it is on screen
    this._songStatesChanged({ rerender: this.activeView === 'favorites' });
  }

  _renderRecent() {
    const history = this.userData.history || [];
    const mode = this.userData.settings?.recentView === 'songs' ? 'songs' : 'albums';
    document.querySelectorAll('#recentModeBar [data-mode]').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-mode') === mode);
    });
    const grid = document.getElementById('recentAlbumsGrid');
    const table = document.getElementById('recentSongTable');
    const toolbar = document.querySelector('.list-toolbar[data-list="recent"]');
    if (grid) grid.style.display = mode === 'albums' ? '' : 'none';
    if (table) table.style.display = mode === 'songs' ? '' : 'none';
    if (toolbar) toolbar.style.display = mode === 'songs' ? '' : 'none';

    const summary = document.getElementById('recentSummaryText');
    if (mode === 'albums') {
      const groups = this._recentAlbums(history);
      if (summary) summary.textContent = `${groups.length} ${groups.length === 1 ? 'álbum' : 'álbumes'} · ${history.length} canciones en tu historial`;
      this._renderRecentAlbums(groups);
      return;
    }
    const shown = this._applyListView('recent', history);
    if (summary) summary.textContent = this._listSummary(`${history.length} canciones en tu historial`, history, shown);
    this._renderSongTable('recentSongList', shown);
  }

  // History grouped by where it was played from (a playlist, an album, Favoritos…) or,
  // without that, by album; most recent first. Songs without either stay on their own.
  _recentAlbums(history) {
    const groups = [];
    const byKey = new Map();
    const playlists = new Map((this.userData.playlists || []).map(p => [p.id, p]));
    const LABEL = { playlist: 'Playlist', remote: 'Playlist', smart: 'Hecha para ti', view: '' };
    for (const song of history) {
      if (!song) continue;
      const songCover = song.cover || song.thumbnail || '';
      let ctx = song.ctx && typeof song.ctx === 'object' && song.ctx.kind && song.ctx.id ? song.ctx : null;
      if (ctx && ctx.kind === 'playlist' && !playlists.has(ctx.id)) ctx = null; // deleted since
      let key;
      let make;
      if (ctx && ctx.kind !== 'album') {
        key = `ctx:${ctx.kind}:${ctx.id}`;
        make = () => {
          const pl = ctx.kind === 'playlist' ? playlists.get(ctx.id) : null;
          const first = pl && pl.songs && pl.songs[0];
          return {
            ctx,
            albumId: null,
            title: (pl ? pl.name : ctx.title) || 'Lista',
            artist: LABEL[ctx.kind] || '',
            cover: (pl ? pl.cover || (first && (first.cover || first.thumbnail)) : ctx.cover) || songCover,
            isAlbum: true
          };
        };
      } else {
        const albumId = (ctx && ctx.id) || song.albumId || null;
        const album = String(song.album || (ctx && ctx.title) || '').trim();
        const artist = this.cleanArtistName(song.artist, song.title) || '';
        key = albumId ? `id:${albumId}`
          : album ? `name:${album.toLowerCase()}|${artist.toLowerCase()}`
          : `song:${song.id || song.videoId || song.path}`;
        make = () => ({
          ctx: null,
          albumId,
          title: album || song.title || 'Canción',
          artist,
          cover: (ctx && ctx.cover) || songCover,
          isAlbum: !!(album || albumId)
        });
      }
      let group = byKey.get(key);
      if (!group) {
        group = { ...make(), songs: [] };
        byKey.set(key, group);
        groups.push(group);
      }
      group.songs.push(song);
    }
    return groups;
  }

  // Opens what a "recently played" group stands for: its playlist, album or list
  _openRecentGroup(group) {
    const ctx = group.ctx;
    if (ctx && ctx.kind === 'playlist') this.navigateTo('playlist', ctx.id);
    else if (ctx && ctx.kind === 'remote') this.openRemotePlaylist(ctx.id);
    else if (ctx && ctx.kind === 'smart') this.openSmartPlaylist(String(ctx.id).replace(/^smart:/, ''));
    else if (ctx && ctx.kind === 'view') this.navigateTo(ctx.id);
    else if (group.albumId) this.openAlbum(group.albumId); // the whole album
    else this.playQueue(group.songs, 0, null);
  }

  _renderRecentAlbums(groups) {
    const grid = document.getElementById('recentAlbumsGrid');
    if (!grid) return;
    if (groups.length === 0) {
      grid.innerHTML = `<div style="grid-column: 1 / -1; text-align: center; padding: 30px; color: var(--text-dim);">Todavía no has escuchado nada.</div>`;
      return;
    }
    grid.innerHTML = groups.map((g, i) => {
      const count = g.songs.length;
      const detail = g.isAlbum ? `${count} ${count === 1 ? 'canción escuchada' : 'canciones escuchadas'}` : 'Canción';
      return `
        <div class="music-card" data-index="${i}">
          <div class="card-cover-wrapper">
            <img class="card-cover" src="${this.escapeHTML(g.cover || 'assets/default-cover.svg')}" alt="" loading="lazy">
            <button class="card-play-btn" title="Reproducir">
              <svg viewBox="0 0 24 24"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
            </button>
          </div>
          <div class="card-title">${this.escapeHTML(g.title)}</div>
          <div class="card-artist">${this.escapeHTML(g.artist ? `${g.artist} • ${detail}` : detail)}</div>
        </div>`;
    }).join('');

    grid.querySelectorAll('.music-card').forEach(card => {
      const group = groups[parseInt(card.getAttribute('data-index'), 10)];
      card.querySelector('.card-play-btn')?.addEventListener('click', (e) => {
        e.stopPropagation();
        this.playQueue(group.songs, 0, null); // the songs you heard from it (each keeps its list)
      });
      card.addEventListener('click', () => this._openRecentGroup(group));
    });
  }

  _renderFavorites() {
    const favorites = this.userData.favorites;
    const shown = this._applyListView('favorites', favorites);
    const favSummaryText = document.getElementById('favSummaryText');
    if (favSummaryText) {
      favSummaryText.textContent = this._listSummary(`${favorites.length} canciones guardadas`, favorites, shown);
    }
    this._renderSongTable('favSongList', shown);
  }

  _setupLocalScanning() {
    document.getElementById('btnScanFolder')?.addEventListener('click', () => {
      this.handleSelectFolder();
    });
    document.getElementById('btnEmptyScan')?.addEventListener('click', () => {
      this.handleSelectFolder();
    });
    document.getElementById('btnLocalFolders')?.addEventListener('click', (e) => {
      const r = e.currentTarget.getBoundingClientRect();
      this._openLocalFoldersMenu(r.left, r.bottom + 4);
    });
  }

  // Readable name of a music folder: the last part of a path, or of an Android
  // folder link (content://…/tree/primary%3AMusic → Music)
  _folderLabel(folder) {
    let name = String(folder || '');
    if (name.startsWith('content://')) {
      const tree = name.split('/tree/')[1] || name;
      name = decodeURIComponent(tree.split('/')[0]);
      name = name.slice(name.lastIndexOf(':') + 1) || name;
    }
    return name.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || name;
  }

  _isInFolder(filePath, folder) {
    if (!filePath || !folder) return false;
    if (folder.startsWith('content://')) return String(filePath).startsWith(folder);
    const norm = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    return norm(filePath).startsWith(`${norm(folder)}/`);
  }

  _openLocalFoldersMenu(x, y) {
    const folders = this.userData.scannedFolders || [];
    const entries = folders.length
      ? folders.map(folder => ({ label: `Quitar «${this._folderLabel(folder)}»`, danger: true, run: () => this.removeLocalFolder(folder) }))
      : [{ label: 'Añadir una carpeta…', run: () => this.handleSelectFolder() }];
    const sub = folders.length === 1 ? '1 carpeta' : `${folders.length} carpetas`;
    this._showMenu('Carpetas de música', folders.length ? sub : 'Ninguna todavía', entries, x, y);
  }

  // Stops scanning a folder: its songs leave the local library (favorites and playlists
  // keep them, but they can't play until the folder is added again)
  async removeLocalFolder(folder) {
    const label = this._folderLabel(folder);
    if (!confirm(`¿Quitar la carpeta "${label}" de tu biblioteca local?\n\nLos archivos no se borran del disco.`)) return;
    this.userData.scannedFolders = (this.userData.scannedFolders || []).filter(f => f !== folder);
    const before = this.localLibrary.length;
    this.localLibrary = this.localLibrary.filter(s => !this._isInFolder(s.path, folder));
    this._saveUserData();
    try {
      await window.chainsawAPI?.forgetFolder?.(folder);
    } catch (e) {
      console.warn('Could not forget folder:', e);
    }
    this._updateBadges();
    this._renderLocalMusic();
    const removed = before - this.localLibrary.length;
    this._showToast(`Carpeta "${label}" quitada (${removed} ${removed === 1 ? 'canción' : 'canciones'})`);
  }

  async handleSelectFolder() {
    try {
      const folderPath = await window.chainsawAPI?.selectFolderDialog();
      if (!folderPath) return;

      this.navigateTo('local');
      const summaryText = document.getElementById('localSummaryText');
      if (summaryText) summaryText.textContent = `Escaneando carpeta: ${folderPath}...`;

      const songs = await window.chainsawAPI?.scanFolder(folderPath);
      if (songs && songs.length > 0) {
        const existingPaths = new Set(this.localLibrary.map(s => s.path));
        const newSongs = songs.filter(s => !existingPaths.has(s.path));
        this.localLibrary.push(...newSongs);
        this._restoreLocalCovers(songs);

        if (!this.userData.scannedFolders.includes(folderPath)) {
          this.userData.scannedFolders.push(folderPath);
        }

        this._saveUserData();
        this._updateBadges();
      }

      this._renderLocalMusic();
    } catch (err) {
      console.error('Error scanning folder:', err);
    }
  }

  _renderLocalMusic() {
    const emptyState = document.getElementById('localEmptyState');
    const table = document.getElementById('localSongTable');
    const summary = document.getElementById('localSummaryText');

    if (this.localLibrary.length === 0) {
      if (emptyState) emptyState.style.display = 'block';
      if (table) table.style.display = 'none';
      if (summary) summary.textContent = '0 archivos escaneados';
    } else {
      if (emptyState) emptyState.style.display = 'none';
      if (table) table.style.display = 'table';
      const shown = this._applyListView('local', this.localLibrary);
      if (summary) summary.textContent = this._listSummary(`${this.localLibrary.length} canciones locales escaneadas`, this.localLibrary, shown);
      this._renderSongTable('localSongList', shown);
    }
  }

  _setupEqualizer() {
    const btnToggle = document.getElementById('btnEqualizerToggle');
    const modal = document.getElementById('equalizerModal');
    const btnClose = document.getElementById('btnCloseEqModal');
    const container = document.getElementById('eqBandsContainer');
    const presetsBar = document.getElementById('eqPresetsBar');
    const btnReset = document.getElementById('btnResetEq');

    btnToggle?.addEventListener('click', () => {
      modal.classList.add('active');
    });

    btnClose?.addEventListener('click', () => {
      modal.classList.remove('active');
    });

    if (container) {
      const bands = [
        { freq: '32Hz', label: '32' },
        { freq: '64Hz', label: '64' },
        { freq: '125Hz', label: '125' },
        { freq: '250Hz', label: '250' },
        { freq: '500Hz', label: '500' },
        { freq: '1kHz', label: '1k' },
        { freq: '2kHz', label: '2k' },
        { freq: '4kHz', label: '4k' },
        { freq: '8kHz', label: '8k' },
        { freq: '16kHz', label: '16k' }
      ];

      container.innerHTML = `
        <div class="eq-grid-line plus12"></div>
        <div class="eq-grid-line zero"></div>
        <div class="eq-grid-line minus12"></div>
        ${bands.map((b, i) => `
          <div class="eq-band-col">
            <span class="eq-gain-val" id="eqGainVal_${i}">0dB</span>
            <input type="range" class="eq-slider-vertical" id="eqSlider_${i}" min="-12" max="12" step="1" value="0" data-band="${i}" aria-label="Banda de ${b.freq}">
            <span class="eq-freq-label">${b.label}</span>
          </div>
        `).join('')}
      `;

      bands.forEach((_, i) => {
        const slider = document.getElementById(`eqSlider_${i}`);
        slider?.addEventListener('input', (e) => {
          const val = parseFloat(e.target.value);
          const valLabel = document.getElementById(`eqGainVal_${i}`);
          if (valLabel) valLabel.textContent = `${val > 0 ? '+' : ''}${val}dB`;
          this.audio.setBandGain(i, val);
          this.userData.settings.equalizerGains[i] = val;
          this.userData.settings.equalizerPreset = null; // hand-tuned
          this._markEqPreset(null);
          this._saveUserData();
        });
      });
    }

    // Built-in presets, the user's own presets (right click deletes one) and "Guardar"
    presetsBar?.addEventListener('click', (e) => {
      const pill = e.target.closest('.eq-preset-pill');
      if (!pill || pill.tagName !== 'BUTTON') return;
      if (pill.id === 'btnSaveEqPreset') {
        this._askEqPresetName(pill);
      } else if (pill.dataset.custom !== undefined) {
        const preset = this._customEqPresets()[Number(pill.dataset.custom)];
        if (preset) this._applyEqGains(preset.gains, preset.name);
      } else if (pill.dataset.preset) {
        this.applyPresetUI(pill.dataset.preset);
      }
    });
    presetsBar?.addEventListener('contextmenu', (e) => {
      const pill = e.target.closest('.eq-preset-pill[data-custom]');
      if (!pill) return;
      e.preventDefault();
      const presets = this._customEqPresets();
      const preset = presets[Number(pill.dataset.custom)];
      if (!preset || !confirm(`¿Borrar el ajuste "${preset.name}"?`)) return;
      presets.splice(Number(pill.dataset.custom), 1);
      this._saveUserData();
      this._renderCustomEqPresets();
    });
    this._renderCustomEqPresets();

    btnReset?.addEventListener('click', () => this.applyPresetUI('Plano'));
  }

  _customEqPresets() {
    const settings = this.userData.settings;
    if (!Array.isArray(settings.customEqPresets)) settings.customEqPresets = [];
    return settings.customEqPresets;
  }

  // The user's presets go after the built-in ones, followed by the "Guardar" pill
  _renderCustomEqPresets() {
    const bar = document.getElementById('eqPresetsBar');
    if (!bar) return;
    bar.querySelectorAll('.eq-custom').forEach(el => el.remove());
    this._customEqPresets().forEach((preset, i) => {
      const pill = document.createElement('button');
      pill.className = 'eq-preset-pill eq-custom';
      pill.dataset.custom = String(i);
      pill.title = 'Tu ajuste (clic derecho para borrarlo)';
      pill.textContent = `★ ${preset.name}`;
      bar.appendChild(pill);
    });
    const save = document.createElement('button');
    save.className = 'eq-preset-pill eq-custom';
    save.id = 'btnSaveEqPreset';
    save.title = 'Guardar el ajuste actual con un nombre';
    save.textContent = '+ Guardar';
    bar.appendChild(save);
    this._markEqPreset(this.userData.settings.equalizerPreset);
  }

  // A small name field in place of the "Guardar" pill (Electron has no prompt())
  _askEqPresetName(pill) {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'eq-preset-pill eq-custom eq-preset-input';
    input.placeholder = 'Nombre del ajuste';
    input.maxLength = 30;
    input.setAttribute('aria-label', 'Nombre del ajuste del ecualizador');
    pill.replaceWith(input);
    input.focus();
    let done = false;
    const finish = (save) => {
      if (done) return;
      done = true;
      const name = input.value.trim();
      if (save && name) {
        const presets = this._customEqPresets();
        const gains = this.audio.currentGains.slice(0, 10).map(g => Number(g) || 0);
        const existing = presets.findIndex(p => p.name === name);
        if (existing >= 0) presets[existing].gains = gains;
        else presets.push({ name, gains });
        this.userData.settings.equalizerPreset = name;
        this._saveUserData();
        this._showToast(`Ajuste "${name}" guardado`);
      }
      this._renderCustomEqPresets();
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation(); // typing must not trigger the player shortcuts
      if (e.key === 'Enter') finish(true);
      else if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
  }

  _markEqPreset(name) {
    document.querySelectorAll('#eqPresetsBar .eq-preset-pill').forEach(p => {
      const label = p.dataset.custom !== undefined ? this._customEqPresets()[Number(p.dataset.custom)]?.name : p.dataset.preset;
      p.classList.toggle('active', !!name && label === name);
    });
  }

  applyPresetUI(presetName) {
    const gains = this.audio.presets && this.audio.presets[presetName];
    if (gains) this._applyEqGains(gains, presetName);
  }

  // Sets the 10 bands (engine, sliders, saved settings) and marks the preset
  _applyEqGains(gains, presetName, { save = true } = {}) {
    if (!Array.isArray(gains)) return;
    gains.slice(0, 10).forEach((value, i) => {
      const g = Math.max(-12, Math.min(12, Number(value) || 0));
      this.audio.setBandGain(i, g);
      const slider = document.getElementById(`eqSlider_${i}`);
      const valLabel = document.getElementById(`eqGainVal_${i}`);
      if (slider) slider.value = g;
      if (valLabel) valLabel.textContent = `${g > 0 ? '+' : ''}${g}dB`;
      this.userData.settings.equalizerGains[i] = g;
    });
    this.userData.settings.equalizerPreset = presetName || null;
    this._markEqPreset(presetName);
    if (save) this._saveUserData();
  }

  // ════════════════════════════════════════════════════════════════
  //  Audio Effects UI (Crossfade · Normalization · Effects · Sleep)
  // ════════════════════════════════════════════════════════════════
  _setupAudioEffectsUI() {
    const btnEffectsToggle = document.getElementById('btnEffectsToggle');
    const effectsModal     = document.getElementById('effectsModal');
    const btnCloseEffects  = document.getElementById('btnCloseEffectsModal');

    btnEffectsToggle?.addEventListener('click', () => {
      effectsModal.classList.toggle('active');
      btnEffectsToggle.classList.toggle('active', effectsModal.classList.contains('active'));
    });

    btnCloseEffects?.addEventListener('click', () => {
      effectsModal.classList.remove('active');
      btnEffectsToggle?.classList.remove('active');
    });

    // ── Crossfade ──────────────────────────────────────────────────
    const cfSlider = document.getElementById('crossfadeSlider');
    const cfValue  = document.getElementById('crossfadeValue');

    cfSlider?.addEventListener('input', () => {
      const val = parseInt(cfSlider.value, 10);
      cfValue.textContent = val === 0 ? 'OFF' : `${val}s`;
      this.audio.setCrossfade(val);
      this.userData.settings.crossfadeSeconds = val;
      this._saveUserData();
      this._planNext();
    });

    // ── Volume Normalization ───────────────────────────────────────
    const normToggle = document.getElementById('normalizationToggle');

    normToggle?.addEventListener('change', () => {
      this.audio.setNormalization(normToggle.checked);
      this.userData.settings.normalizationEnabled = normToggle.checked;
      this._saveUserData();
    });

    // ── Effect Preset Pills (Slowed / Normal / Sped Up) ────────────
    document.querySelectorAll('.effect-pill[data-effect]').forEach(pill => {
      pill.addEventListener('click', () => {
        document.querySelectorAll('.effect-pill[data-effect]').forEach(p => p.classList.remove('active'));
        pill.classList.add('active');
        const effect = pill.getAttribute('data-effect');
        this.audio.setEffectPreset(effect);

        // Sync speed slider + reverb toggle to reflect preset
        const speedSlider  = document.getElementById('speedSlider');
        const speedValue   = document.getElementById('speedValue');
        const reverbToggle = document.getElementById('reverbToggle');
        if (speedSlider) { speedSlider.value = this.audio.customSpeed; }
        if (speedValue)  { speedValue.textContent = `${this.audio.customSpeed.toFixed(2)}×`; }
        if (reverbToggle){ reverbToggle.checked = this.audio.reverbEnabled; }

        this.userData.settings.effectPreset   = effect;
        this.userData.settings.customSpeed    = this.audio.customSpeed;
        this.userData.settings.reverbEnabled  = this.audio.reverbEnabled;
        this._saveUserData();
      });
    });

    // ── Custom Speed Slider ────────────────────────────────────────
    const speedSlider = document.getElementById('speedSlider');
    const speedValue  = document.getElementById('speedValue');

    speedSlider?.addEventListener('input', () => {
      const val = parseFloat(speedSlider.value);
      speedValue.textContent = `${val.toFixed(2)}×`;
      this.audio.setCustomSpeed(val);

      // Deactivate preset pills when manually adjusting
      document.querySelectorAll('.effect-pill[data-effect]').forEach(p => p.classList.remove('active'));
      document.getElementById('effectNormal')?.classList.toggle('active', val === 1.0);

      this.userData.settings.effectPreset = 'custom';
      this.userData.settings.customSpeed  = val;
      this._saveUserData();
    });

    // ── Reverb Toggle ──────────────────────────────────────────────
    const reverbToggle    = document.getElementById('reverbToggle');
    const reverbWetSlider = document.getElementById('reverbWetSlider');
    const reverbWetValue  = document.getElementById('reverbWetValue');

    reverbToggle?.addEventListener('change', () => {
      this.audio.setReverb(reverbToggle.checked, this.audio.reverbWetness);
      this.userData.settings.reverbEnabled = reverbToggle.checked;
      this._saveUserData();
    });

    reverbWetSlider?.addEventListener('input', () => {
      const val = parseFloat(reverbWetSlider.value);
      reverbWetValue.textContent = `${Math.round(val * 100)}%`;
      this.audio.reverbWetness = val;
      if (this.audio.reverbEnabled) {
        this.audio.setReverb(true, val);
      }
      this.userData.settings.reverbWetness = val;
      this._saveUserData();
    });

    // ── Sleep Timer Pills ──────────────────────────────────────────
    document.querySelectorAll('.sleep-pill').forEach(pill => {
      pill.addEventListener('click', () => {
        document.querySelectorAll('.sleep-pill').forEach(p => p.classList.remove('active'));
        pill.classList.add('active');
        const minutes = parseInt(pill.getAttribute('data-minutes'), 10) || 0;
        const atTrackEnd = minutes < 0;
        if (atTrackEnd !== this._sleepAtTrackEnd) {
          this._sleepAtTrackEnd = atTrackEnd;
          this._planNext(); // no next song is prepared while it is on
        }
        if (atTrackEnd) {
          this.audio.cancelSleepTimer();
          this._hideSleepCountdown();
          this._showToast('La música se detendrá al terminar esta canción');
        } else if (minutes === 0) {
          this.audio.cancelSleepTimer();
          this._hideSleepCountdown();
        } else {
          this.audio.setSleepTimer(minutes);
          this._showSleepCountdown();
        }
      });
    });

    // ── Sleep Timer Callbacks ──────────────────────────────────────
    this.audio.onSleepTimerTick = (remainingSeconds) => {
      this._showSleepCountdown(remainingSeconds);
    };

    this.audio.onSleepTimerEnd = () => {
      this._hideSleepCountdown();
      document.querySelectorAll('.sleep-pill').forEach(p => p.classList.remove('active'));
      document.getElementById('sleepOff')?.classList.add('active');
    };
  }

  _showSleepCountdown(remainingSeconds) {
    const el   = document.getElementById('sleepCountdown');
    const text = document.getElementById('sleepCountdownText');
    if (!el || !text) return;
    if (remainingSeconds !== undefined) {
      const m = Math.floor(remainingSeconds / 60);
      const s = remainingSeconds % 60;
      text.textContent = `${m}:${s < 10 ? '0' : ''}${s}`;
    }
    el.style.display = 'flex';
  }

  _hideSleepCountdown() {
    const el = document.getElementById('sleepCountdown');
    if (el) el.style.display = 'none';
  }

  _setupModals() {
    const btnCreatePl = document.getElementById('btnCreatePlaylist');
    const modalCreatePl = document.getElementById('createPlaylistModal');
    const btnCloseCreatePl = document.getElementById('btnCloseCreatePlModal');
    const btnCancelCreatePl = document.getElementById('btnCancelCreatePl');
    const btnConfirmCreatePl = document.getElementById('btnConfirmCreatePl');
    const inputPlName = document.getElementById('inputPlaylistName');
    const inputPlDesc = document.getElementById('inputPlaylistDesc');

    btnCreatePl?.addEventListener('click', () => this.openPlaylistEditor());

    const closeCreateModal = () => modalCreatePl.classList.remove('active');
    btnCloseCreatePl?.addEventListener('click', closeCreateModal);
    btnCancelCreatePl?.addEventListener('click', closeCreateModal);

    // The same modal creates a playlist or edits the one being viewed
    btnConfirmCreatePl?.addEventListener('click', () => {
      const name = inputPlName.value.trim();
      if (!name) return;
      const description = inputPlDesc.value.trim() || 'Mi lista de reproducción';
      const editing = this.userData.playlists.find(p => p.id === this._editingPlaylistId);
      if (editing) {
        editing.name = name;
        editing.description = description;
        this._saveUserData();
        this._renderPlaylistsSidebar();
        closeCreateModal();
        this._renderPlaylistView(editing.id);
        return;
      }
      const newPl = this._createPlaylist({ name, description });
      closeCreateModal();
      this.navigateTo('playlist', newPl.id);
    });
    inputPlName?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') btnConfirmCreatePl.click();
    });

    // Import from a YouTube Music link
    const inputImport = document.getElementById('inputImportUrl');
    document.getElementById('btnImportPlaylist')?.addEventListener('click', () => this.openImportModal());
    document.getElementById('btnCloseImportModal')?.addEventListener('click', () => this._closeImportModal());
    document.getElementById('btnCancelImport')?.addEventListener('click', () => this._closeImportModal());
    document.getElementById('btnConfirmImport')?.addEventListener('click', () => this.onImportConfirm());
    document.getElementById('btnImportFile')?.addEventListener('click', () => this.importPlaylistFromFile());
    inputImport?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this.onImportConfirm();
    });

    // Playlist page actions
    document.getElementById('btnEditPlaylist')?.addEventListener('click', () => {
      this.openPlaylistEditor(this.userData.playlists.find(p => p.id === this.selectedPlaylistId));
    });
    const coverMenu = (e) => {
      const r = e.currentTarget.getBoundingClientRect();
      this._openPlaylistCoverMenu(r.left, r.bottom + 4);
    };
    document.getElementById('btnPlaylistCover')?.addEventListener('click', coverMenu);
    document.getElementById('playlistCover')?.addEventListener('click', coverMenu);
    document.getElementById('btnDownloadPlaylist')?.addEventListener('click', (e) => {
      const pl = this.userData.playlists.find(p => p.id === this.selectedPlaylistId);
      if (pl) this.downloadAll(pl.songs, e.currentTarget, `pl:${pl.id}`);
    });
    document.getElementById('btnSaveCollection')?.addEventListener('click', () => this.saveCurrentCollection());
    document.getElementById('btnDownloadCollection')?.addEventListener('click', (e) => {
      const album = this.currentAlbum;
      if (album) this.downloadAll(album.tracks, e.currentTarget, `col:${album.sourceId || album.title}`);
    });

    const modalAddToPl = document.getElementById('addToPlaylistModal');
    const btnCloseAddToPl = document.getElementById('btnCloseAddToPlModal');
    const btnCancelAddToPl = document.getElementById('btnCancelAddToPl');

    const closeAddToModal = () => {
      modalAddToPl.classList.remove('active');
      this.trackToAdd = null;
    };
    btnCloseAddToPl?.addEventListener('click', closeAddToModal);
    btnCancelAddToPl?.addEventListener('click', closeAddToModal);
  }

  openAddToPlaylistModal(song) {
    this.trackToAdd = song;
    const modal = document.getElementById('addToPlaylistModal');
    const list = document.getElementById('modalPlaylistsList');
    if (!modal || !list) return;

    if (this.userData.playlists.length === 0) {
      list.innerHTML = `<p style="color: var(--text-dim); text-align: center; padding: 20px;">No tienes playlists creadas todavía.</p>`;
    } else {
      list.innerHTML = this.userData.playlists.map(pl => `
        <div class="queue-item" data-plid="${this.escapeHTML(pl.id)}">
          <div class="queue-item-info">
            <div class="queue-item-title">${this.escapeHTML(pl.name)}</div>
            <div class="queue-item-artist">${pl.songs.length} canciones</div>
          </div>
        </div>
      `).join('');

      list.querySelectorAll('.queue-item').forEach(el => {
        el.addEventListener('click', () => {
          const plId = el.getAttribute('data-plid');
          const pl = this.userData.playlists.find(p => p.id === plId);
          if (pl && this.trackToAdd) {
            const id = this.trackToAdd.id || this.trackToAdd.videoId;
            if (!pl.songs.some(s => (s.id || s.videoId) === id)) {
              pl.songs.push({ ...this.trackToAdd });
              this._cacheCovers([this.trackToAdd]);
              this._saveUserData();
              this._renderPlaylistsSidebar();
              this._songStatesChanged({ rerender: this.activeView === 'playlist' && this.selectedPlaylistId === pl.id });
              this._continueWithPlaylist(pl, id);
            }
          }
          modal.classList.remove('active');
          this.trackToAdd = null;
        });
      });
    }

    modal.classList.add('active');
  }

  // A song playing on its own (from the search, the home screen…) that was just added to a
  // playlist: what follows it is that playlist, not other search results or suggestions
  _continueWithPlaylist(pl, id) {
    const current = this.queue[this.queueIndex];
    const currentId = current && (current.id || current.videoId);
    if (!currentId || currentId !== id || this._queueContext.get(currentId)) return;
    const songs = (pl.songs || []).slice();
    const idx = songs.findIndex(s => (s.id || s.videoId) === id);
    if (idx < 0) return;
    songs[idx] = current; // the very song playing now
    const ctx = { kind: 'playlist', id: pl.id, title: pl.name };
    this.queue = songs;
    this.queueIndex = idx;
    this._shuffleOrder = [];
    this._queueContext.clear();
    this._tagContext(songs, ctx);
    // Recently played shows it under the playlist too
    const last = (this.userData.history || [])[0];
    if (last && (last.id || last.videoId) === id) last.ctx = ctx;
    this._planNext();
    this._renderQueueList();
    this._showToast(`Después seguirá la playlist "${pl.name}"`);
  }

  _renderPlaylistsSidebar() {
    const list = document.getElementById('sidebarPlaylistsList');
    if (!list) return;

    list.innerHTML = this.userData.playlists.map(pl => `
      <a class="nav-item ${this.selectedPlaylistId === pl.id && this.activeView === 'playlist' ? 'active' : ''}" data-plid="${this.escapeHTML(pl.id)}">
        <svg viewBox="0 0 24 24" fill="none" stroke-width="2"><line x1="8" y1="6" x2="21" y2="6"></line><line x1="8" y1="12" x2="21" y2="12"></line><line x1="8" y1="18" x2="21" y2="18"></line><line x1="3" y1="6" x2="3.01" y2="6"></line><line x1="3" y1="12" x2="3.01" y2="12"></line><line x1="3" y1="18" x2="3.01" y2="18"></line></svg>
        <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${this.escapeHTML(pl.name)}</span>
      </a>
    `).join('');

    list.querySelectorAll('.nav-item').forEach(item => {
      item.addEventListener('click', () => {
        const plId = item.getAttribute('data-plid');
        this.navigateTo('playlist', plId);
      });
    });
  }

  _renderPlaylistView(playlistId) {
    const pl = this.userData.playlists.find(p => p.id === playlistId);
    if (!pl) return;

    // Each playlist starts unfiltered and in its own order
    if (this._listViewPlaylistId !== playlistId) {
      this._resetListView('playlist');
      this._listViewPlaylistId = playlistId;
    }

    const shown = this._applyListView('playlist', pl.songs);
    const title = document.getElementById('playlistTitle');
    const desc = document.getElementById('playlistDesc');
    if (title) title.textContent = pl.name;
    if (desc) desc.textContent = this._listSummary(`${pl.description} • ${pl.songs.length} canciones`, pl.songs, shown);
    this._renderPlaylistCover(pl);

    this._renderSongTable('playlistSongList', shown, 'playlist');
    if (this._isListInStoredOrder('playlist')) {
      this._enableRowReorder('playlistSongList', (from, to) => this.moveInPlaylist(playlistId, from, to));
    }
  }

  moveInPlaylist(playlistId, from, to) {
    const pl = this.userData.playlists.find(p => p.id === playlistId);
    if (!pl || from < 0 || to < 0 || from >= pl.songs.length || to >= pl.songs.length) return;
    const [moved] = pl.songs.splice(from, 1);
    pl.songs.splice(to, 0, moved);
    this._saveUserData();
    this._renderPlaylistView(playlistId);
  }

  // Custom image, or a mosaic of the first four covers (like Spotify)
  _renderPlaylistCover(pl) {
    const el = document.getElementById('playlistCover');
    if (!el) return;
    if (pl.cover) {
      el.className = 'playlist-cover';
      el.innerHTML = `<img src="${this.escapeHTML(pl.cover)}" alt="">`;
      return;
    }
    const covers = [...new Set(pl.songs.map(s => s.cover || s.thumbnail).filter(Boolean))].slice(0, 4);
    if (covers.length >= 4) {
      el.className = 'playlist-cover mosaic';
      el.innerHTML = covers.map(c => `<img src="${this.escapeHTML(c)}" alt="">`).join('');
    } else {
      el.className = 'playlist-cover';
      el.innerHTML = `<img src="${this.escapeHTML(covers[0] || 'assets/default-cover.svg')}" alt="">`;
    }
  }

  _openPlaylistCoverMenu(x, y) {
    const pl = this.userData.playlists.find(p => p.id === this.selectedPlaylistId);
    if (!pl) return;
    const items = [{ label: 'Elegir imagen…', run: () => this._pickPlaylistCover(pl) }];
    if (pl.cover) items.push({ label: 'Usar portada automática', run: () => this._clearPlaylistCover(pl) });
    this._showMenu(pl.name, 'Portada de la playlist', items, x, y);
  }

  async _pickPlaylistCover(pl) {
    try {
      const url = await window.chainsawAPI.pickPlaylistCover(pl.id);
      if (!url) return;
      pl.cover = url;
      this._saveUserData();
      this._renderPlaylistView(pl.id);
    } catch (e) {
      this._showToast(`No se pudo usar esa imagen: ${e.message}`);
    }
  }

  async _clearPlaylistCover(pl) {
    pl.cover = null;
    await window.chainsawAPI.removePlaylistCover(pl.id).catch(() => {});
    this._saveUserData();
    this._renderPlaylistView(pl.id);
  }

  openPlaylistEditor(pl = null) {
    this._editingPlaylistId = pl ? pl.id : null;
    document.getElementById('createPlaylistModalTitle').textContent = pl ? 'Editar Playlist' : 'Crear Nueva Playlist';
    document.getElementById('btnConfirmCreatePl').textContent = pl ? 'Guardar' : 'Crear Playlist';
    const nameInput = document.getElementById('inputPlaylistName');
    nameInput.value = pl ? pl.name : '';
    document.getElementById('inputPlaylistDesc').value = pl ? pl.description : '';
    document.getElementById('createPlaylistModal').classList.add('active');
    nameInput.focus();
  }

  _createPlaylist({ name, description, songs = [], cover = null, sourceId = null }) {
    const pl = {
      id: 'pl_' + Date.now(),
      name,
      description: description || 'Mi lista de reproducción',
      songs: songs.map(s => ({ ...s })),
      cover,
      sourceId
    };
    this.userData.playlists.push(pl);
    this._saveUserData();
    this._renderPlaylistsSidebar();
    this._cacheCovers(cover ? [...pl.songs, { cover }] : pl.songs);
    return pl;
  }

  // "Guardar en Mis Listas" on an album or YouTube Music playlist page
  saveCurrentCollection() {
    const col = this.currentAlbum;
    if (!col || !col.tracks || col.tracks.length === 0) return;
    const existing = col.sourceId && this.userData.playlists.find(p => p.sourceId === col.sourceId);
    if (existing) {
      this._showToast(`"${existing.name}" ya está en tus listas`);
      this.navigateTo('playlist', existing.id);
      return;
    }
    const pl = this._createPlaylist({
      name: col.title,
      description: col.description,
      songs: col.tracks.filter(t => t.videoId),
      cover: col.thumbnail || null,
      sourceId: col.sourceId
    });
    this._showToast(`"${pl.name}" guardada en Mis Listas`);
  }

  // Accepts a full link (…?list=ID) or a bare playlist ID
  _parsePlaylistId(text) {
    const value = String(text || '').trim();
    try {
      const list = new URL(value).searchParams.get('list');
      if (list) return list;
    } catch (e) {}
    return /^(PL|OLAK5uy_|RD|VL|LM|UU|FL)[\w-]{8,}$/.test(value) ? value : null;
  }

  // ════════════════════════════════════════════════════════════════
  //  Import playlists: YouTube Music directly; Spotify, Apple Music, Deezer and
  //  files by searching each song in YouTube Music
  // ════════════════════════════════════════════════════════════════
  openImportModal() {
    this._importResultPlaylistId = null;
    document.getElementById('inputImportUrl').value = '';
    document.getElementById('importStatus').innerHTML = '';
    this._setImportBusy(false);
    document.getElementById('importPlaylistModal').classList.add('active');
    document.getElementById('inputImportUrl').focus();
  }

  _setImportBusy(busy) {
    const confirmBtn = document.getElementById('btnConfirmImport');
    confirmBtn.disabled = busy;
    confirmBtn.textContent = this._importResultPlaylistId ? 'Ver playlist' : busy ? 'Importando...' : 'Importar';
    document.getElementById('btnImportFile').disabled = busy;
    document.getElementById('inputImportUrl').disabled = busy;
  }

  _closeImportModal() {
    if (this._importJob) this._importJob.cancelled = true; // "Cancelar" also stops a running import
    document.getElementById('importPlaylistModal').classList.remove('active');
  }

  _isYouTubeLink(text) {
    try {
      return /(^|\.)youtube\.com$/i.test(new URL(String(text).trim()).hostname);
    } catch (e) {
      return !!this._parsePlaylistId(text);
    }
  }

  async onImportConfirm() {
    if (this._importResultPlaylistId) {
      const id = this._importResultPlaylistId;
      this._closeImportModal();
      this.navigateTo('playlist', id);
      return;
    }
    const link = document.getElementById('inputImportUrl').value.trim();
    if (!link) return;
    if (this._isYouTubeLink(link)) {
      await this.importPlaylistFromLink();
      return;
    }
    this._setImportBusy(true);
    const status = document.getElementById('importStatus');
    status.textContent = 'Leyendo la playlist...';
    try {
      const source = await window.chainsawAPI.readExternalPlaylist(link);
      await this._importExternalTracks(source);
    } catch (e) {
      status.textContent = this._ipcErrorText(e);
    } finally {
      this._setImportBusy(false);
    }
  }

  async importPlaylistFromFile() {
    const status = document.getElementById('importStatus');
    this._setImportBusy(true);
    try {
      const source = await window.chainsawAPI.readPlaylistFile();
      if (source) await this._importExternalTracks(source);
    } catch (e) {
      status.textContent = this._ipcErrorText(e);
    } finally {
      this._setImportBusy(false);
    }
  }

  // Errors thrown in the main process arrive wrapped as "Error invoking remote method…"
  _ipcErrorText(e) {
    return String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  }

  async importPlaylistFromLink() {
    const input = document.getElementById('inputImportUrl');
    const status = document.getElementById('importStatus');
    const playlistId = this._parsePlaylistId(input.value);
    if (!playlistId) {
      status.textContent = 'Ese enlace de YouTube no parece de una playlist';
      return;
    }
    this._setImportBusy(true);
    status.textContent = 'Leyendo la playlist...';
    try {
      const res = await window.chainsawAPI.getPlaylist(playlistId);
      const remote = res.playlist;
      if (!remote.tracks.length) throw new Error('La playlist está vacía');
      const pl = this._createPlaylist({
        name: remote.title || 'Playlist importada',
        description: remote.author ? `Importada de YouTube Music · ${remote.author}` : 'Importada de YouTube Music',
        songs: remote.tracks,
        cover: remote.thumbnail || null,
        sourceId: playlistId
      });
      this._closeImportModal();
      this._showToast(`"${pl.name}" importada con ${pl.songs.length} canciones`);
      this.navigateTo('playlist', pl.id);
    } catch (e) {
      status.textContent = 'No se pudo importar: la playlist es privada o el enlace no es válido';
    } finally {
      this._setImportBusy(false);
    }
  }

  // Finds every song in YouTube Music (3 at a time) and saves the ones found, in order.
  // Local files referenced by M3U/XML playlists are added as they are.
  async _importExternalTracks({ service, title, tracks }) {
    const status = document.getElementById('importStatus');
    const job = this._importJob = { cancelled: false };
    const found = new Array(tracks.length).fill(null);
    const missing = [];
    let done = 0;
    const update = () => {
      status.textContent = `${service === 'archivo' ? 'Archivo' : service}: "${title}" · buscando en YouTube Music ${done} de ${tracks.length} (encontradas ${found.filter(Boolean).length})`;
      this._setBackgroundTask('import', `Importando "${title}": ${done} de ${tracks.length}`);
    };
    update();

    let next = 0;
    const worker = async () => {
      while (next < tracks.length && !job.cancelled) {
        const i = next++;
        const track = tracks[i];
        if (track.local) {
          found[i] = track.local;
        } else {
          try {
            found[i] = await this._matchTrack(track);
          } catch (e) {}
          if (!found[i]) missing.push({ i, track });
        }
        done++;
        update();
      }
    };
    try {
      await Promise.all([worker(), worker(), worker()]);
    } finally {
      this._setBackgroundTask('import', null);
    }
    this._importJob = null;
    if (job.cancelled) return;

    const seen = new Set();
    const songs = found.filter(s => {
      const id = s && (s.id || s.videoId);
      if (!id || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    if (songs.length === 0) {
      status.textContent = 'No se encontró ninguna de esas canciones en YouTube Music';
      return;
    }
    const pl = this._createPlaylist({
      name: title || 'Playlist importada',
      description: service === 'archivo' ? 'Importada desde un archivo' : `Importada de ${service}`,
      songs
    });
    this._importResultPlaylistId = pl.id;
    missing.sort((a, b) => a.i - b.i);
    status.innerHTML = `
      <div class="import-result">Se importaron <b>${songs.length}</b> de ${tracks.length} canciones en "${this.escapeHTML(pl.name)}".</div>
      ${missing.length ? `
        <div class="import-missing-title">No se encontraron (${missing.length}):</div>
        <ul class="import-missing">${missing.slice(0, 40).map(({ track }) =>
          `<li>${this.escapeHTML(track.title)}${track.artist ? ' — ' + this.escapeHTML(track.artist) : ''}</li>`).join('')}
          ${missing.length > 40 ? `<li>… y ${missing.length - 40} más</li>` : ''}
        </ul>` : ''}
    `;
  }

  async _matchTrack(track) {
    const query = `${track.title} ${track.artist || ''}`.trim();
    const res = await window.chainsawAPI.searchMusic(query, 'songs');
    let best = null;
    let bestScore = 0;
    for (const candidate of (res?.songs || []).slice(0, 6)) {
      const score = this._matchScore(track, candidate);
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
    return bestScore >= 0.45 ? best : null;
  }

  // 0..1: how well a YouTube Music result matches the imported song
  _matchScore(source, candidate) {
    const tokens = (text) => String(text || '')
      .normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
      .replace(/\(.*?\)|\[.*?\]/g, ' ')                      // (feat. …), [Remastered]
      .replace(/\s-\s.*$/, ' ')                              // " - Remastered 2011"
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .split(' ').filter(Boolean);
    const overlap = (a, b) => (a.length ? a.filter(t => b.includes(t)).length / a.length : 0);

    const srcTitle = tokens(source.title);
    const candTitle = tokens(candidate.title);
    const title = (overlap(srcTitle, candTitle) + overlap(candTitle, srcTitle)) / 2;
    const srcArtist = tokens(source.artist);
    const artist = srcArtist.length ? (overlap(srcArtist, tokens(candidate.artist)) > 0 ? 1 : 0) : 0.5;
    const diff = source.duration && candidate.duration ? Math.abs(source.duration - candidate.duration) : null;
    const duration = diff === null ? 0.5 : diff <= 5 ? 1 : diff <= 20 ? 0.5 : 0;
    return title * 0.6 + artist * 0.3 + duration * 0.1;
  }

  removeFromPlaylist(playlistId, song) {
    const pl = this.userData.playlists.find(p => p.id === playlistId);
    if (!pl || !song) return;
    const id = song.id || song.videoId;
    pl.songs = pl.songs.filter(s => (s.id || s.videoId) !== id);
    this._saveUserData();
    this._renderPlaylistsSidebar();
    this._songStatesChanged({ rerender: false });
    if (this.activeView === 'playlist' && this.selectedPlaylistId === playlistId) this._renderPlaylistView(playlistId);
  }

  deleteCurrentPlaylist() {
    if (!this.selectedPlaylistId) return;
    const pl = this.userData.playlists.find(p => p.id === this.selectedPlaylistId);
    if (!pl || !confirm(`¿Eliminar la playlist "${pl.name}"? Las canciones no se borran.`)) return;
    window.chainsawAPI.removePlaylistCover(pl.id).catch(() => {});
    this.userData.playlists = this.userData.playlists.filter(p => p.id !== this.selectedPlaylistId);
    this._saveUserData();
    this._renderPlaylistsSidebar();
    this.navigateTo('home');
  }

  _updateBadges() {
    const favBadge = document.getElementById('favCountBadge');
    const localBadge = document.getElementById('localTracksBadge');
    const dlBadge = document.getElementById('downloadsCountBadge');
    const recentBadge = document.getElementById('recentCountBadge');
    if (recentBadge) recentBadge.textContent = this.userData.history?.length || 0;

    if (favBadge) favBadge.textContent = this.userData.favorites.length;
    if (localBadge) localBadge.textContent = this.localLibrary.length;
    if (dlBadge) dlBadge.textContent = this.userData.downloads?.length || 0;
  }

  // A song's state changed (downloaded or not, favorite or not, in a playlist or not):
  // every screen shows it at once — the lists already drawn (also the hidden ones, like
  // a playlist or album opened earlier), the player bar, the counters and the list on
  // screen when its contents depend on it (Descargas, Favoritos, a playlist).
  _songStatesChanged({ rerender = true } = {}) {
    const downloaded = new Set((this.userData.downloads || []).map(d => d.id || d.videoId));
    const favorites = new Set((this.userData.favorites || []).map(f => f.id || f.videoId));
    const downloadIcon = `<svg viewBox="0 0 24 24" fill="none" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`;
    const doneIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="#34d399" stroke-width="2.5"><polyline points="20 6 9 17 4 12"></polyline></svg>`;
    document.querySelectorAll('.song-row[data-id]').forEach((row) => {
      const id = row.getAttribute('data-id');
      // The row's song, to recognize a download made under another id
      const song = row.closest('tbody')?._songTable?.songList?.[Number(row.getAttribute('data-index'))];
      const isDownloaded = downloaded.has(id) || !!(song && this._downloadFor(song));
      const badge = row.querySelector('.song-dl-badge');
      if (badge) badge.hidden = !isDownloaded;
      const fav = row.querySelector('[data-action="fav"]');
      if (fav) fav.classList.toggle('liked', favorites.has(id));
      const dl = row.querySelector('[data-action="download"]');
      if (dl && !this.downloadingIds.has(id) && dl.classList.contains('downloaded') !== isDownloaded) {
        dl.classList.toggle('downloaded', isDownloaded);
        dl.title = isDownloaded ? 'Descargada (Offline)' : 'Descargar para escuchar sin internet';
        dl.innerHTML = isDownloaded ? doneIcon : downloadIcon;
      }
    });
    this._highlightCurrentPlayingRows();
    this._refreshPlayerButtons(this.audio?.currentTrack);
    this._updateBadges();
    this._refreshBulkButtons?.();
    if (!rerender) return;
    if (this.activeView === 'downloads') this._renderDownloads();
    else if (this.activeView === 'favorites') this._renderFavorites();
    else if (this.activeView === 'playlist' && this.selectedPlaylistId) this._renderPlaylistView(this.selectedPlaylistId);
    else if (this.activeView === 'recent') this._renderRecent();
  }

  _highlightCurrentPlayingRows() {
    const currId = this.audio.currentTrack ? (this.audio.currentTrack.id || this.audio.currentTrack.videoId) : null;
    document.querySelectorAll('.song-row').forEach(row => {
      row.classList.toggle('playing', currId !== null && row.getAttribute('data-id') === String(currId));
    });
  }

  // Desktop: audio files dropped on the window play right away; folders join the local library
  _setupFileDrop() {
    if (!window.chainsawAPI?.addDroppedFiles) return; // Android
    const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
    let depth = 0;
    const setHint = (on) => document.body.classList.toggle('file-drop-active', on);
    document.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      depth++;
      setHint(true);
    });
    document.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setHint(false);
    });
    document.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    document.addEventListener('drop', async (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setHint(false);
      try {
        const { songs = [], folders = [] } = await window.chainsawAPI.addDroppedFiles(e.dataTransfer.files);
        for (const folder of folders) {
          if (!this.userData.scannedFolders.includes(folder)) this.userData.scannedFolders.push(folder);
          const scanned = await window.chainsawAPI.scanFolder(folder);
          const existing = new Set(this.localLibrary.map(s => s.path));
          this.localLibrary.push(...(scanned || []).filter(s => !existing.has(s.path)));
          this._restoreLocalCovers(scanned);
        }
        if (folders.length) {
          this._saveUserData();
          this._updateBadges();
          this.navigateTo('local');
          this._showToast(folders.length === 1 ? 'Carpeta añadida a tu música local' : `${folders.length} carpetas añadidas`);
        }
        if (songs.length) {
          this.playFromList(songs, 0);
          if (!folders.length) this._showToast(songs.length === 1 ? `Reproduciendo "${songs[0].title}"` : `${songs.length} canciones añadidas a la cola`);
        }
        if (!songs.length && !folders.length) this._showToast('No hay archivos de audio compatibles');
      } catch (err) {
        console.error('Drop failed:', err);
        this._showToast('No se pudieron añadir esos archivos');
      }
    });
  }

  _setupShortcutsHelp() {
    const modal = document.getElementById('shortcutsModal');
    document.getElementById('btnShowShortcuts')?.addEventListener('click', () => modal?.classList.add('active'));
    document.getElementById('btnCloseShortcuts')?.addEventListener('click', () => modal?.classList.remove('active'));
    modal?.addEventListener('click', (e) => { if (e.target === modal) modal.classList.remove('active'); });
  }

  // Desktop: closing the window can leave the app in the tray (the music goes on)
  _setupCloseBehavior() {
    const group = document.getElementById('settingsWindowGroup');
    if (!window.chainsawAPI?.setCloseToTray) {
      if (group) group.style.display = 'none'; // Android
      return;
    }
    const options = document.getElementById('closeBehaviorOptions');
    const apply = (toTray) => {
      options?.querySelectorAll('[data-close]').forEach(b => b.classList.toggle('active', (b.dataset.close === 'tray') === toTray));
      window.chainsawAPI.setCloseToTray(toTray);
    };
    options?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-close]');
      if (!btn) return;
      this.userData.settings.closeToTray = btn.dataset.close === 'tray';
      apply(this.userData.settings.closeToTray);
      this._saveUserData();
    });
    apply(!!this.userData.settings.closeToTray);
  }

  _setupShortcuts() {
    window.addEventListener('keydown', (e) => {
      if (['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) {
        if (e.key === 'Escape') {
          document.activeElement.blur();
        }
        return;
      }

      if (e.code === 'Space') {
        e.preventDefault();
        this.togglePlayback();
      } else if (e.ctrlKey && e.code === 'ArrowRight') {
        e.preventDefault();
        this.playNext();
      } else if (e.ctrlKey && e.code === 'ArrowLeft') {
        e.preventDefault();
        this.playPrevious();
      } else if (e.ctrlKey && e.code === 'ArrowUp') {
        e.preventDefault();
        this.setVolume((this.audio.isMuted ? 0 : this.audio.audio.volume) + 0.05);
      } else if (e.ctrlKey && e.code === 'ArrowDown') {
        e.preventDefault();
        this.setVolume((this.audio.isMuted ? 0 : this.audio.audio.volume) - 0.05);
      } else if (e.ctrlKey && e.code === 'KeyK') {
        e.preventDefault();
        document.getElementById('globalSearchInput')?.focus();
      } else if (e.code === 'KeyF' && document.getElementById('lyricsOverlay')?.classList.contains('active')) {
        e.preventDefault();
        this.toggleNowPlayingFullscreen();
      } else if (e.code === 'KeyL') {
        e.preventDefault();
        this.toggleLyrics();
      } else if (e.code === 'KeyE') {
        e.preventDefault();
        document.getElementById('equalizerModal')?.classList.toggle('active');
      } else if (e.code === 'KeyX') {
        e.preventDefault();
        document.getElementById('effectsModal')?.classList.toggle('active');
        document.getElementById('btnEffectsToggle')?.classList.toggle(
          'active',
          document.getElementById('effectsModal')?.classList.contains('active')
        );
      } else if (e.code === 'KeyM') {
        e.preventDefault();
        this.toggleMute();
      } else if (e.key === '?' || e.code === 'F1') {
        e.preventDefault();
        document.getElementById('shortcutsModal')?.classList.toggle('active');
      } else if (e.code === 'Escape') {
        this._closeSongMenu();
        this.toggleLyrics(false);
        document.querySelectorAll('.modal-overlay').forEach(m => m.classList.remove('active'));
        document.getElementById('queueDrawer')?.classList.remove('open');
        document.getElementById('btnEffectsToggle')?.classList.remove('active');
      }
    });
  }

  async _loadUserData() {
    try {
      const data = await window.chainsawAPI?.loadUserData();
      if (data) {
        const { loadError, ...saved } = data;
        if (loadError) this._blockSaving(loadError);
        const defaults = this.userData;
        const clean = window.ChainsawLibraryGuard.sanitizeLibrary(saved);
        this.userData = { ...defaults, ...clean, settings: { ...defaults.settings, ...clean.settings } };
        this._libraryRead = true;
        if (this._tidyLibrary()) this._saveUserData();
        const s = this.userData.settings;

        // Volume
        if (s.volume !== undefined) {
          this.audio.setVolume(s.volume);
          this._syncVolumeUI();
        }

        if (['all', 'one', 'none'].includes(s.repeatMode)) {
          this.repeatMode = s.repeatMode;
          this._applyRepeatUI();
        }

        const autoplayToggle = document.getElementById('autoplayToggle');
        if (autoplayToggle) autoplayToggle.checked = s.autoplay !== false;

        this.applyTheme(s.theme);

        // Equalizer: the saved bands (they were saved but not applied on start)
        if (!Array.isArray(s.equalizerGains) || s.equalizerGains.length !== 10) {
          s.equalizerGains = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        }
        this._applyEqGains(s.equalizerGains.slice(), s.equalizerPreset, { save: false });
        this._renderCustomEqPresets();

        // ── Restore Effects settings ───────────────────────────────
        // Crossfade
        if (s.crossfadeSeconds !== undefined) {
          this.audio.setCrossfade(s.crossfadeSeconds);
          const cfSlider = document.getElementById('crossfadeSlider');
          const cfValue  = document.getElementById('crossfadeValue');
          if (cfSlider) cfSlider.value = s.crossfadeSeconds;
          if (cfValue)  cfValue.textContent = s.crossfadeSeconds === 0 ? 'OFF' : `${s.crossfadeSeconds}s`;
        }

        // Normalization
        if (s.normalizationEnabled !== undefined) {
          this.audio.setNormalization(s.normalizationEnabled);
          const toggle = document.getElementById('normalizationToggle');
          if (toggle) toggle.checked = s.normalizationEnabled;
        }

        // Effect preset / speed
        const preset = s.effectPreset || 'normal';
        const speed  = s.customSpeed  || 1.0;
        const reverbOn = s.reverbEnabled || false;
        const reverbWet = s.reverbWetness !== undefined ? s.reverbWetness : 0.35;

        this.audio.customSpeed    = speed;
        this.audio.reverbWetness  = reverbWet;
        this.audio.setReverb(reverbOn, reverbWet);
        if (preset !== 'custom') this.audio.setEffectPreset(preset);

        const speedSlider  = document.getElementById('speedSlider');
        const speedValue   = document.getElementById('speedValue');
        const reverbToggle = document.getElementById('reverbToggle');
        const reverbWetSl  = document.getElementById('reverbWetSlider');
        const reverbWetVal = document.getElementById('reverbWetValue');

        if (speedSlider)  speedSlider.value = speed;
        if (speedValue)   speedValue.textContent = `${speed.toFixed(2)}×`;
        if (reverbToggle) reverbToggle.checked = reverbOn;
        if (reverbWetSl)  reverbWetSl.value = reverbWet;
        if (reverbWetVal) reverbWetVal.textContent = `${Math.round(reverbWet * 100)}%`;

        // Highlight correct effect pill
        document.querySelectorAll('.effect-pill[data-effect]').forEach(p => {
          p.classList.toggle('active', p.getAttribute('data-effect') === preset);
        });
      }
    } catch (e) {
      console.warn('Could not load user data:', e);
      // Without the saved library, saving would replace it with an empty one
      if (!this._libraryRead) this._blockSaving('No se pudo leer tu biblioteca. No se ha borrado nada: cierra la app y vuelve a abrirla. Lo que cambies ahora no se guardará.');
    }

    // Clean up corrupted or mangled artist names in existing user data
    ['history', 'downloads', 'favorites'].forEach(key => {
      if (Array.isArray(this.userData[key])) {
        this.userData[key] = this.userData[key].map(item => ({
          ...item,
          artist: this.cleanArtistName(item.artist, item.title)
        }));
      }
    });

    this._updateBadges();
    this._renderPlaylistsSidebar();

    // Re-scan local folders in the background so a large library doesn't delay startup
    this._rescanLocalFolders();

    // The last song listened to is shown (not played) so play resumes it. On a first
    // start there is none: nothing is loaded until the user picks a song.
    // The queue and position of the last session come back as they were
    const restored = this._restorePlayback();
    if (await this._reattachPlayer()) return;
    if (restored) return;
    const initialTrack = this.userData.history && this.userData.history.length > 0
      ? this.userData.history[0]
      : null;

    if (initialTrack) {
      this.currentTrack = initialTrack;
      this.audio.currentTrack = initialTrack;
      this.queue = [...this.userData.history];
      this.queueIndex = 0;
      this._updatePlayerMetadata(initialTrack);
    }
  }

  // Android: the page was loaded again (its process was closed to free memory) while the
  // service kept playing. It follows that song, instead of showing the last one paused.
  async _reattachPlayer() {
    const now = await this.audio.currentInPlayer?.();
    if (!now) return false;
    const is = (s) => !!s && (s.id || s.videoId) === now.id;
    let idx = is(this.queue[this.queueIndex]) ? this.queueIndex : this.queue.findIndex(is);
    if (idx < 0) {
      const d = this.userData;
      const song = [...d.downloads, ...d.history, ...d.favorites, ...d.playlists.flatMap(p => p.songs)].find(is);
      if (!song) return false;
      this.queue = [song];
      idx = 0;
    }
    const track = this._withDownload(this.queue[idx]);
    if (!(await this.audio.attachTo(track, now))) return false;
    this.queueIndex = idx;
    this.currentTrack = track;
    this._pendingSeekRatio = null;
    this._startListenSession(track);
    this._updatePlayerMetadata(track);
    this._renderQueueList();
    this._highlightCurrentPlayingRows();
    this.lyrics?.fetchLyrics(track);
    this._planNext();
    return true;
  }

  // The library could not be read: this session works, but writes nothing over it
  _blockSaving(message) {
    this._savingBlocked = true;
    setTimeout(() => this._showToast(message), 1500);
  }

  _restorePlayback() {
    const pb = this.userData.playback;
    if (!pb || !Array.isArray(pb.queue) || pb.queue.length === 0) return false;
    const queue = pb.queue.filter(s => s && typeof s === 'object' && (s.id || s.videoId));
    const index = Number.isInteger(pb.index) ? pb.index : 0;
    if (queue.length !== pb.queue.length || index < 0 || index >= queue.length) return false;
    const track = queue[index];
    this.queue = queue;
    this.queueIndex = index;
    this._queueContext.clear();
    (Array.isArray(pb.contexts) ? pb.contexts : []).forEach((entry) => {
      if (!entry || !entry.ctx || typeof entry.ctx !== 'object' || !Array.isArray(entry.ids)) return;
      entry.ids.forEach(id => { if (typeof id === 'string') this._queueContext.set(id, entry.ctx); });
    });
    this.currentTrack = track;
    this.audio.currentTrack = track;
    this._updatePlayerMetadata(track);
    this._renderQueueList?.();

    // The first press of play continues at the saved second (see togglePlayback)
    const position = Number(pb.position) || 0;
    const duration = Number(pb.duration) || Number(track.duration) || 0;
    if (position > 3 && duration > 0 && position < duration - 3) {
      this._pendingSeekRatio = position / duration;
      const fill = document.getElementById('progressFill');
      const thumb = document.getElementById('progressThumb');
      if (fill) fill.style.width = `${(position / duration) * 100}%`;
      if (thumb) thumb.style.left = `${(position / duration) * 100}%`;
      const cur = document.getElementById('timeCurrent');
      const tot = document.getElementById('timeTotal');
      if (cur) cur.textContent = this.formatSeconds(position);
      if (tot) tot.textContent = this.formatSeconds(duration);
    }
    return true;
  }

  async _rescanLocalFolders() {
    for (const folder of this.userData.scannedFolders || []) {
      try {
        const songs = await window.chainsawAPI?.scanFolder(folder);
        if (!songs) continue;
        const existingPaths = new Set(this.localLibrary.map(s => s.path));
        this.localLibrary.push(...songs.filter(s => !existingPaths.has(s.path)));
        this._restoreLocalCovers(songs);
        this._updateBadges();
        if (this.activeView === 'local') this._renderLocalMusic();
      } catch (e) {}
    }
  }

  // Embedded covers of local files (data: URLs) are not saved in the library (see
  // _persistableUserData): they come back from the files when the folders are scanned
  _restoreLocalCovers(scanned) {
    const coverByPath = new Map();
    (scanned || []).forEach(s => { if (s && s.path && s.cover) coverByPath.set(s.path, s.cover); });
    if (coverByPath.size === 0) return;
    let currentChanged = false;
    const fill = (s) => {
      if (!s || !s.isLocal || s.cover || !coverByPath.has(s.path)) return;
      s.cover = coverByPath.get(s.path);
      if (s === this.currentTrack) currentChanged = true;
    };
    [this.userData.favorites, this.userData.history, this.userData.downloads,
      ...(this.userData.playlists || []).map(p => p && p.songs)]
      .forEach(list => (Array.isArray(list) ? list : []).forEach(fill));
    (this.queue || []).forEach(fill);
    if (currentChanged) this._updatePlayerMetadata(this.currentTrack);
  }

  // The library as it is saved: embedded covers of local files are left out, since
  // they can weigh hundreds of KB each and the library is rewritten often
  _persistableUserData() {
    const strip = (s) => (s && typeof s.cover === 'string' && s.cover.startsWith('data:'))
      ? { ...s, cover: null }
      : s;
    const list = (value) => (Array.isArray(value) ? value.map(strip) : value);
    const data = this.userData;
    return {
      ...data,
      playback: this._playbackSnapshot(strip) || data.playback,
      favorites: list(data.favorites),
      history: list(data.history),
      downloads: list(data.downloads),
      playlists: Array.isArray(data.playlists)
        ? data.playlists.map(p => (p && Array.isArray(p.songs) ? { ...p, songs: p.songs.map(strip) } : p))
        : data.playlists
    };
  }

  // The queue, the song and the second it is at, so the next start continues from there.
  // At most 300 songs around the current one are kept.
  _playbackSnapshot(strip) {
    const track = this.audio.currentTrack;
    if (!track || !Array.isArray(this.queue) || this.queue.length === 0) return null;
    const index = this.queue.indexOf(track) >= 0 ? this.queue.indexOf(track) : this.queueIndex;
    if (index < 0 || index >= this.queue.length) return null;
    const from = Math.max(0, index - 100);
    const media = this.audio.audio;
    let position = Number(media && media.currentTime) || 0;
    let duration = Number(media && media.duration) || Number(track.duration) || 0;
    // Restored but not played yet: the song isn't loaded, so keep the saved second
    const saved = this.userData.playback;
    const loaded = !!this.audio.activeDeck.audio.getAttribute('src');
    if (!loaded && saved && Array.isArray(saved.queue) && saved.queue[saved.index]
        && (saved.queue[saved.index].id || saved.queue[saved.index].videoId) === (track.id || track.videoId)) {
      position = Number(saved.position) || 0;
      duration = Number(saved.duration) || duration;
    }
    const queue = this.queue.slice(from, index + 200);
    // The list each queued song came from, grouped so it is saved once per list
    const contexts = new Map();
    queue.forEach((s) => {
      const id = s && (s.id || s.videoId);
      const ctx = id && this._queueContext.get(id);
      if (!ctx) return;
      if (!contexts.has(ctx)) contexts.set(ctx, []);
      contexts.get(ctx).push(id);
    });
    return {
      queue: queue.map(strip),
      contexts: [...contexts].map(([ctx, ids]) => ({ ctx, ids })),
      index: index - from,
      position: Math.round(position),
      duration: Math.round(duration),
      savedAt: Date.now()
    };
  }

  // Saves are grouped: changes made within SAVE_DELAY_MS are written once. The returned
  // promise resolves when that write is done. Pending changes are written right away
  // when the window closes or the app goes to the background (see _setupSaveFlush).
  _saveUserData() {
    if (!this._savePending) {
      this._savePending = new Promise((resolve) => { this._saveResolve = resolve; });
    }
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this._flushSave(), SAVE_DELAY_MS);
    return this._savePending;
  }

  // Writes now. With force, also when nothing changed (the main process waits for it).
  async _flushSave(force = false) {
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    const resolve = this._saveResolve;
    this._savePending = null;
    this._saveResolve = null;
    if (!resolve && !force) return;
    // Also while the library is still being read (the window closed at once): what is in
    // memory then is an empty library
    if (this._savingBlocked || (window.chainsawAPI && !this._libraryRead)) {
      if (resolve) resolve();
      return;
    }
    let saved = true;
    try {
      saved = await window.chainsawAPI?.saveUserData(this._persistableUserData());
    } catch (e) {
      console.error('Failed saving user data:', e);
      saved = false;
    }
    // Usually a full disk. Said once, and again only if it happens after working
    if (saved === false && !this._saveFailed) {
      this._showToast('No se pudo guardar tu biblioteca: comprueba que queda espacio libre');
    }
    this._saveFailed = saved === false;
    if (resolve) resolve();
  }

  _setupSaveFlush() {
    // Android may freeze or close the page once it is in the background
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') this._flushSave();
    });
    window.addEventListener('pagehide', () => this._flushSave());

    // Losing or getting back the connection changes which songs can play next
    window.addEventListener('offline', () => this._planNext());
    window.addEventListener('online', () => {
      this._offlineUntil = 0;
      window.chainsawAPI?.forgetStream?.(null); // links from the previous connection
      this._planNext();
    });
  }

  formatSeconds(sec) {
    if (isNaN(sec) || sec < 0) return '0:00';
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  }

  escapeHTML(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
}

window.addEventListener('DOMContentLoaded', () => {
  window.app = new ChainsawApp();
  window.app.init();
});
