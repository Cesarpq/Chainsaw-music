/**
 * Chainsaw Music - Apple Music Style Synchronized Lyrics Engine
 * Leverages LRCLIB API for zero-ad, community-driven millisecond synced lyrics.
 */

class LyricsEngine {
  constructor(containerElement, onSeekCallback) {
    this.container = containerElement;
    this.onSeek = onSeekCallback;

    this.lyricsData = []; // [{ time: number, text: string }]
    this.isSynced = false;
    this.plainText = '';
    this.currentLineIndex = -1;
    this.isLoading = false;
    this.currentTrackId = null;
  }

  // Parse LRC timestamp format [mm:ss.xx] or [mm:ss.xxx]
  parseLRC(lrcText) {
    if (!lrcText) return [];
    const lines = lrcText.split('\n');
    const result = [];
    const timeRegex = /\[(\d{2}):(\d{2})\.?(\d{2,3})?\]/g;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;

      let match;
      timeRegex.lastIndex = 0;
      const times = [];

      while ((match = timeRegex.exec(line)) !== null) {
        const minutes = parseInt(match[1], 10);
        const seconds = parseInt(match[2], 10);
        const msRaw = match[3] || '0';
        const milliseconds = msRaw.length === 2 ? parseInt(msRaw, 10) * 10 : parseInt(msRaw, 10);
        const totalSeconds = minutes * 60 + seconds + milliseconds / 1000;
        times.push(totalSeconds);
      }

      const text = line.replace(timeRegex, '').trim();
      if (text && times.length > 0) {
        for (const t of times) {
          result.push({ time: t, text });
        }
      }
    }

    result.sort((a, b) => a.time - b.time);
    return result;
  }

  // Clean song titles from extra suffixes like "(Official Video)", "[Audio]", etc.
  cleanTitle(title) {
    if (!title) return '';
    return title
      .replace(/\(Official (Music )?Video\)/gi, '')
      .replace(/\[Official (Music )?Video\]/gi, '')
      .replace(/\(Audio\)/gi, '')
      .replace(/\[Audio\]/gi, '')
      .replace(/\(Visualizer\)/gi, '')
      .replace(/\(Lyric Video\)/gi, '')
      .replace(/\(feat\.[^)]+\)/gi, '')
      .replace(/ft\.[^ -]+/gi, '')
      .trim();
  }

  // ── Offline cache ───────────────────────────────────────────────
  // Lyrics found are kept (in the page's local storage) so they show again without
  // internet; downloaded songs get theirs saved at download time (see prefetch).
  // "Not found" is remembered for a few days, so it is asked again later.
  static get CACHE_KEY() { return 'chainsaw.lyrics.v1'; }
  static get CACHE_MAX() { return 600; }
  static get MISS_TTL_MS() { return 3 * 24 * 60 * 60 * 1000; }

  _readCache() {
    if (this._cache) return this._cache;
    try {
      const data = JSON.parse(localStorage.getItem(LyricsEngine.CACHE_KEY) || '{}');
      this._cache = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    } catch (e) {
      this._cache = {};
    }
    return this._cache;
  }

  _writeCache() {
    const cache = this._readCache();
    const keys = Object.keys(cache);
    if (keys.length > LyricsEngine.CACHE_MAX) {
      // Drop the least recently used
      keys.sort((a, b) => (cache[a].t || 0) - (cache[b].t || 0))
        .slice(0, keys.length - LyricsEngine.CACHE_MAX)
        .forEach(k => delete cache[k]);
    }
    try {
      localStorage.setItem(LyricsEngine.CACHE_KEY, JSON.stringify(cache));
    } catch (e) {
      // Storage full: keep half and try once more
      Object.keys(cache).sort((a, b) => (cache[a].t || 0) - (cache[b].t || 0))
        .slice(0, Math.ceil(Object.keys(cache).length / 2)).forEach(k => delete cache[k]);
      try { localStorage.setItem(LyricsEngine.CACHE_KEY, JSON.stringify(cache)); } catch (err) {}
    }
  }

  _cached(trackId) {
    const entry = trackId && this._readCache()[trackId];
    if (!entry) return null;
    if (entry.miss && Date.now() - (entry.t || 0) > LyricsEngine.MISS_TTL_MS) return null;
    entry.t = Date.now();
    return entry;
  }

  _store(trackId, data) {
    if (!trackId) return;
    const cache = this._readCache();
    cache[trackId] = data && (data.syncedLyrics || data.plainLyrics || data.instrumental)
      ? { s: data.syncedLyrics || null, p: data.plainLyrics || null, i: !!data.instrumental, t: Date.now() }
      : { miss: true, t: Date.now() };
    this._writeCache();
  }

  // Looks the song up on lrclib: exact match first, then a general search
  async _lookup(track) {
    const title = this.cleanTitle(track.title);
    const artist = track.artist || '';
    const duration = track.duration || 0;
    let url = `https://lrclib.net/api/get?track_name=${encodeURIComponent(title)}&artist_name=${encodeURIComponent(artist)}`;
    if (duration > 0) url += `&duration=${Math.round(duration)}`;

    let data = null;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
      if (res.ok) data = await res.json();
    } catch (e) {
      // Timed out or failed: the search below may still find them
    }
    // Fallback: general search query (also when the exact match had no lyrics text)
    if (!data || (!data.syncedLyrics && !data.plainLyrics && !data.instrumental)) {
      const searchUrl = `https://lrclib.net/api/search?q=${encodeURIComponent(`${title} ${artist}`)}`;
      const searchRes = await fetch(searchUrl, { signal: AbortSignal.timeout(8000) });
      if (searchRes.ok) {
        const list = await searchRes.json();
        if (Array.isArray(list) && list.length > 0) {
          data = list.find(item => item.syncedLyrics) || list.find(item => item.plainLyrics) || data;
        }
      }
    }
    return data;
  }

  // Saves the lyrics of a song ahead of time (used when a song is downloaded)
  async prefetch(track) {
    const trackId = track && (track.id || track.videoId);
    if (!trackId || this._cached(trackId)) return;
    try {
      this._store(trackId, await this._lookup(track));
    } catch (e) {
      // No connection: they are looked up when the song plays
    }
  }

  async fetchLyrics(track) {
    if (!track) return;
    const trackId = track.id || track.videoId;
    this.currentTrackId = trackId;
    // A slower request for a previous song must not overwrite the current lyrics
    const isStale = () => this.currentTrackId !== trackId;

    const cached = this._cached(trackId);
    if (cached) {
      this._show(track, cached.miss ? null : { syncedLyrics: cached.s, plainLyrics: cached.p });
      return;
    }

    this.isLoading = true;
    this.renderLoading();
    try {
      const data = await this._lookup(track);
      this._store(trackId, data);
      if (isStale()) return;
      this._show(track, data);
    } catch (err) {
      // Offline or lrclib down: not remembered as "not found"
      if (isStale()) return;
      this.isLoading = false;
      this.renderNotFound(track);
    }
  }

  _show(track, data) {
    this.isLoading = false;
    if (data && data.syncedLyrics) {
      this.isSynced = true;
      this.lyricsData = this.parseLRC(data.syncedLyrics);
      this.renderSynced();
    } else if (data && data.plainLyrics) {
      this.isSynced = false;
      this.plainText = data.plainLyrics;
      this.renderPlain();
    } else {
      this.renderNotFound(track);
    }
  }

  renderLoading() {
    this.container.innerHTML = `
      <div class="lyrics-placeholder">
        <div class="spinner"></div>
        <p>Buscando letra sincronizada...</p>
      </div>
    `;
  }

  renderNotFound(track) {
    this.container.innerHTML = `
      <div class="lyrics-placeholder">
        <div class="lyrics-empty-icon">🎵</div>
        <h3>No encontramos la letra para esta canción</h3>
        <p>${this.escapeHTML(track.title)} • ${this.escapeHTML(track.artist)}</p>
        <span class="subtext">Las letras se actualizan constantemente en la base de datos libre.</span>
      </div>
    `;
  }

  renderPlain() {
    const lines = this.plainText.split('\n').filter(l => l.trim().length > 0);
    this.container.innerHTML = `
      <div class="lyrics-plain-view">
        ${lines.map(line => `<p class="lyrics-plain-line">${this.escapeHTML(line)}</p>`).join('')}
      </div>
    `;
  }

  renderSynced() {
    this.currentLineIndex = -1;
    this.container.innerHTML = `
      <div class="lyrics-synced-view" id="lyricsSyncedList">
        ${this.lyricsData.map((item, index) => `
          <div class="lyrics-line" data-index="${index}" data-time="${item.time}">
            ${this.escapeHTML(item.text)}
          </div>
        `).join('')}
      </div>
    `;

    // Attach click events for interactive seeking
    const lineElements = this.container.querySelectorAll('.lyrics-line');
    lineElements.forEach(el => {
      el.addEventListener('click', () => {
        const time = parseFloat(el.getAttribute('data-time'));
        if (this.onSeek && !isNaN(time)) {
          this.onSeek(time);
        }
      });
    });
  }

  updateTime(currentTime) {
    if (!this.isSynced || this.lyricsData.length === 0) return;

    // Find the current active line
    let activeIndex = -1;
    for (let i = 0; i < this.lyricsData.length; i++) {
      if (currentTime >= this.lyricsData[i].time) {
        activeIndex = i;
      } else {
        break;
      }
    }

    if (activeIndex !== this.currentLineIndex) {
      this.currentLineIndex = activeIndex;
      this._highlightLine(activeIndex);
    }
  }

  _highlightLine(index) {
    const lines = this.container.querySelectorAll('.lyrics-line');
    lines.forEach((el, i) => {
      if (i === index) {
        el.classList.add('active');
        // Smoothly scroll active line to center
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } else {
        el.classList.remove('active');
      }
    });
  }

  escapeHTML(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }
}

window.LyricsEngine = LyricsEngine;
