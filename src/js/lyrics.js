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

  async fetchLyrics(track) {
    if (!track) return;
    const trackId = track.id || track.videoId;
    this.currentTrackId = trackId;
    // A slower request for a previous song must not overwrite the current lyrics
    const isStale = () => this.currentTrackId !== trackId;
    this.isLoading = true;
    this.renderLoading();

    const title = this.cleanTitle(track.title);
    const artist = track.artist || '';
    const duration = track.duration || 0;

    try {
      // First attempt: exact match query
      let url = `https://lrclib.net/api/get?track_name=${encodeURIComponent(title)}&artist_name=${encodeURIComponent(artist)}`;
      if (duration > 0) {
        url += `&duration=${Math.round(duration)}`;
      }

      let data = null;
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
        if (res.ok) data = await res.json();
      } catch (e) {
        // Timed out or failed: the search below may still find them
      }
      if (isStale()) return;

      // Fallback: general search query (also when the exact match had no lyrics text)
      if (!data || (!data.syncedLyrics && !data.plainLyrics && !data.instrumental)) {
        const searchUrl = `https://lrclib.net/api/search?q=${encodeURIComponent(`${title} ${artist}`)}`;
        const searchRes = await fetch(searchUrl, { signal: AbortSignal.timeout(8000) });
        if (searchRes.ok) {
          const list = await searchRes.json();
          if (Array.isArray(list) && list.length > 0) {
            // Find one with syncedLyrics if possible
            data = list.find(item => item.syncedLyrics) || list.find(item => item.plainLyrics) || data;
          }
        }
      }

      if (isStale()) return;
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
    } catch (err) {
      if (isStale()) return;
      this.isLoading = false;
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
