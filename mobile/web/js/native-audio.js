/**
 * Chainsaw Music for Android: the audio engine on top of the native player.
 *
 * Replaces src/js/audio.js in the Android build (see scripts/build-web.js). The music
 * plays in PlaybackService (ExoPlayer, with the media notification and lock screen
 * controls); this class keeps audio.js's interface — the same methods, fields and
 * callbacks — so app.js runs unchanged.
 *
 * The next song is always handed to the native player in advance (preloadsNext), which
 * moves on by itself when the current one ends — with no gap, or crossfading — and
 * reports it like the desktop crossfade does (onCrossfadeTransition).
 * Equalizer, reverb, loudness normalization, speed, volume and the sleep timer run
 * natively too. Not available here: audio data for the visualizer.
 */
class AudioEngine {
  constructor() {
    const cap = window.Capacitor;
    this._native = (method, options) => cap.nativePromise('Chainsaw', method, options || {});

    // What app.js reads from the <audio> element on the desktop
    const engine = this;
    const media = { currentTime: 0, duration: NaN, volume: 0.85, playbackRate: 1, error: null, src: null };
    this._media = media;
    this._fakeAudio = {
      get currentTime() { return media.currentTime; },
      set currentTime(v) { engine.seek(v); },
      get duration() { return media.duration; },
      get volume() { return media.volume; },
      set volume(v) { engine.setVolume(v); },
      get playbackRate() { return media.playbackRate; },
      get error() { return media.error; },
      get paused() { return !engine.isPlaying; },
      getAttribute(name) { return name === 'src' ? media.src : null; },
      play() { return engine.play(); },
      pause() { engine.pause(); }
    };

    // ── Playback state ────────────────────────────────────────────
    this.currentTrack = null;
    this.isPlaying = false;
    this.isMuted = false;
    this.volumeBeforeMute = 0.85;
    this.isInitialized = true;
    this.preloadsNext = true;  // app.js: always prepare the next song (see _planNext)

    this.crossfadeSeconds = 0;
    this.normalizationEnabled = false;
    this.effectPreset = 'normal';
    this.customSpeed = 1.0;
    this.reverbEnabled = false;
    this.reverbWetness = 0.35;
    this.sleepTimerMinutes = 0;

    // ── Callbacks (same as audio.js) ──────────────────────────────
    this.onTrackChange = null;
    this.onPlayStateChange = null;
    this.onTimeUpdate = null;
    this.onProgress = null;
    this.onEnded = null;
    this.onError = null;
    this.onLoadingChange = null;
    this.onCrossfadeTransition = null;
    this.onSleepTimerTick = null;
    this.onSleepTimerEnd = null;

    // ── 10-band EQ ────────────────────────────────────────────────
    this.bandFrequencies = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
    this.currentGains = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    this.presets = {
      'Plano':         [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      'Bajos Potentes':[6, 5, 4, 2, 0, 0, 1, 2, 3, 3],
      'Electrónica':   [4, 3, 1, 0,-1, 1, 2, 3, 4, 4],
      'Rock':          [4, 3, 2, 0,-1,-1, 1, 2, 3, 4],
      'Pop':           [-1,1, 3, 4, 3, 1,-1, 0, 2, 3],
      'Acústico':      [3, 2, 1, 1, 2, 2, 3, 3, 3, 2],
      'Voces Claras':  [-2,-2,-1,1, 3, 4, 3, 1, 0,-1],
      'En Vivo':       [2, 1, 0, 1, 2, 2, 2, 2, 3, 2]
    };

    this._loadId = 0;          // native load the events must belong to
    this._loading = false;
    this._endedFor = -1;       // load whose end was already reported
    this._errorFor = -1;       // load whose error was already reported
    this._playRequestId = 0;
    this._eqTimer = null;
    this._sleepInterval = null;
    this._sleepEndsAt = 0;
    this._early = null;        // failure of a song whose number is not known yet
    this._prepared = null;     // { key, track, url } handed to the native player as next
    this._prepareId = 0;       // latest prepare request; older ones are ignored

    cap.addListener('Chainsaw', 'playerState', (s) => this._onNativeState(s || {}));
    cap.addListener('Chainsaw', 'playerAdvanced', (e) => this._onNativeAdvanced(e || {}));
    cap.addListener('Chainsaw', 'playerCarTrack', (e) => this._onCarTrack(e || {}));
    this._external = false;    // a queue chosen in Android Auto plays (the service drives it)
    this.onExternalTrack = null;
    cap.addListener('Chainsaw', 'sleepEnded', () => {
      clearInterval(this._sleepInterval);
      this.sleepTimerMinutes = 0;
      if (this.onSleepTimerEnd) this.onSleepTimerEnd();
    });
  }

  // ── Compatibility accessors ─────────────────────────────────────
  get audio() { return this._fakeAudio; }
  get activeDeck() { return { name: 'A', audio: this._fakeAudio }; }
  get inactiveDeck() { return { name: 'B', audio: this._fakeAudio }; }
  initWebAudio() {}

  // ── Native player state → the desktop callbacks ─────────────────
  _onNativeState(s) {
    if (s.loadId !== this._loadId) { // an older song
      // …or the one just asked for, failing before this page heard its number: it is said
      // only once, so it is kept for _heard (otherwise playback stops with no reason)
      if (s.loadId > this._loadId && (s.error || s.state === 'ended')) this._early = s;
      return;
    }
    // Another song is already on its way: how the old one ended (or failed) no longer
    // matters, and must not be blamed on the new one
    if (this._switching && (s.error || s.state === 'ended')) return;
    const media = this._media;
    media.currentTime = Number(s.position) || 0;
    media.duration = Number(s.duration) > 0 ? Number(s.duration) : NaN;

    if (s.error && this._external) {
      this._setLoading(false); // the service skips a failing song of the car's queue
      return;
    }
    if (s.error) {
      // Reported once per song. app.js reads isPlaying to decide whether to reload an
      // expired stream in place, so it is left as it was (as the <audio> error event does)
      if (this._errorFor === this._loadId) return;
      this._errorFor = this._loadId;
      this._answerService(s.loadId, () => {
        media.error = { code: s.errorCode || s.error, message: s.error };
        this._setLoading(false);
        if (this.onError) this.onError(s.error);
      });
      return;
    }

    this._setLoading(s.state === 'buffering' && s.playWhenReady);
    this._setPlaying(!!s.isPlaying || (s.playWhenReady && s.state === 'buffering'));

    if (this.onTimeUpdate) this.onTimeUpdate(media.currentTime, media.duration || 0);
    if (this.onProgress) this.onProgress(Number(s.buffered) || 0, media.duration || 0);

    if (s.state === 'ended' && this._external) {
      this._setPlaying(false); // the car's queue ended: the page doesn't continue it
    } else if (s.state === 'ended' && this._endedFor !== this._loadId) {
      this._endedFor = this._loadId;
      this._answerService(s.loadId, () => {
        this._setPlaying(false);
        if (this.onEnded) this.onEnded();
      });
    }
  }

  // The page knows the player's current song number: a failure that came first counts now
  _heard(loadId) {
    this._loadId = loadId;
    this._endedFor = -1;
    this._errorFor = -1;
    const early = this._early;
    this._early = null;
    if (early && early.loadId === loadId) setTimeout(() => this._onNativeState(early), 0);
  }

  // What the player is playing, for a page that was loaded again (see app.js _reattachPlayer)
  async currentInPlayer() {
    const now = await this._native('playerCurrent').catch(() => null);
    return now && now.id ? now : null;
  }

  async attachTo(track, now) {
    if (now.carQueue) {
      const res = await this._native('playerAdoptTakeover', { loadId: now.loadId }).catch(() => null);
      if (!res || !res.adopted) return false; // a queue chosen in the car: it goes on by itself
    }
    this._external = false;
    this._heard(now.loadId);
    this._prepared = null;
    this._adopt({ track, url: track.path || track.filePath || 'adopted' });
    this._media.currentTime = Number(now.position) || 0;
    if (Number(now.duration) > 0) this._media.duration = Number(now.duration);
    this._setPlaying(!!now.playing);
    return true;
  }

  // The native player started the prepared song by itself (song end or crossfade)
  _onNativeAdvanced(e) {
    // The song this page prepared, or is still preparing: the player may move on to it
    // before the page hears that it was ready ("next" pressed right after a change).
    // Ignoring that left the page on the old song, with nothing prepared after the new one.
    // (The car's queue reports its songs with playerCarTrack: ids "car:N" are never found.)
    let prepared = [this._prepared, this._preparing].find((p) => p && p.key === e.id);
    if (!prepared && e.id && e.loadId > this._loadId && this.findQueued) {
      const track = this.findQueued(e.id);
      if (track) prepared = { key: e.id, track, url: track.path || track.filePath || 'adopted' };
    }
    if (!prepared) return;
    this._switching = false;
    this._prepareId++; // a prepare still in progress was for this very song
    this._preparing = null;
    this._heard(e.loadId);
    this._prepared = null;
    this._adopt(prepared);
    if (this.onCrossfadeTransition) this.onCrossfadeTransition(prepared.track);
  }

  // A song of the Android Auto queue started: shown and counted, but the service decides
  // what follows (errors and the end of the list are handled there, not by the page)
  async _onCarTrack(e) {
    if (!e.song || typeof e.song !== 'object') return;
    const track = e.song;
    // The service went on by itself with the page's own next songs (the page was frozen in
    // the background): when the song is in the page's queue, the page takes playback back
    // and its queue (the playlist) continues as usual
    if (e.takeover && this.canAdopt && this.canAdopt(track)) {
      const res = await this._native('playerAdoptTakeover', { loadId: e.loadId }).catch(() => null);
      if (!res || !res.adopted) return; // an older song: the latest report takes over
      this._external = false;
      this._loadId = e.loadId;
      this._endedFor = -1;
      this._errorFor = -1;
      this._prepared = null;
      this._adopt({ track, url: track.path || track.filePath || 'adopted' });
      if (this.onAdoptedTrack) this.onAdoptedTrack(track);
      this._setPlaying(true);
      return;
    }
    this._external = true;
    this._loadId = e.loadId;
    this._endedFor = -1;
    this._errorFor = -1;
    this._prepared = null;
    this.currentTrack = track;
    this._media.src = 'car';
    this._media.error = null;
    this._media.currentTime = 0;
    this._media.duration = track.duration > 0 ? track.duration : NaN;
    if (this.onExternalTrack) this.onExternalTrack(track);
  }

  // The page is running and takes care of what follows (see PlaybackService.watchForPage)
  // `then` runs only if that song is still the player's: after being frozen the page hears
  // old news, and acting on it would play again songs the player already went through.
  _answerService(loadId, then) {
    this._native('playerCommandAck', { loadId })
      .catch(() => null)
      .then((r) => {
        if ((r && r.stale) || this._loadId !== loadId || this._external) return;
        then();
      });
  }

  // The songs after the current one, so the service can go on if the page is frozen
  setUpcoming(songs) {
    const keep = ['id', 'videoId', 'title', 'artist', 'album', 'albumId', 'duration', 'durationStr',
      'thumbnail', 'cover', 'path', 'filePath', 'isLocal', 'isDownloaded', 'isOnline'];
    const list = (Array.isArray(songs) ? songs : []).slice(0, 30).map((song) => {
      const out = {};
      keep.forEach((k) => {
        const v = song && song[k];
        if (v === undefined || v === null) return;
        if (typeof v === 'string' && v.startsWith('data:')) return; // big embedded covers
        out[k] = v;
      });
      return out;
    }).filter((s) => s.videoId || s.path || s.filePath);
    const key = JSON.stringify(list);
    if (key === this._upcomingKey) return;
    this._upcomingKey = key;
    this._native('playerSetUpcoming', { songs: list }).catch(() => {});
  }

  isExternal() {
    return this._external;
  }

  externalSkip(direction) {
    this._native('playerCarSkip', { direction }).catch(() => {});
  }

  _adopt(prepared) {
    this.currentTrack = prepared.track;
    this._media.src = prepared.url;
    this._media.error = null;
    this._media.currentTime = 0;
    this._media.duration = prepared.track.duration > 0 ? prepared.track.duration : NaN;
  }

  static _key(track) {
    return track ? String(track.id || track.videoId || track.path || '') : '';
  }

  // URL the native player can open: a local file / document, or the YouTube stream
  async _urlFor(track) {
    if (track.isLocal) return track.path || track.filePath;
    const stream = await window.chainsawAPI.resolveStream(track.videoId || track.id);
    if (!stream || !stream.url) throw new Error('No se pudo obtener el flujo de audio');
    return stream.url;
  }

  _metaFor(track) {
    const cover = track.cover || track.thumbnail || '';
    return {
      title: track.title || 'Canción',
      artist: track.artist || '',
      album: track.album || 'Chainsaw Music',
      artwork: /^https:/.test(cover) ? cover.replace(/=(w\d+-h\d+|s\d+)/, '=w544-h544') : ''
    };
  }

  _setPlaying(playing) {
    if (this.isPlaying === playing) return;
    this.isPlaying = playing;
    if (this.onPlayStateChange) this.onPlayStateChange(playing);
  }

  _setLoading(loading) {
    if (this._loading === loading) return;
    this._loading = loading;
    if (this.onLoadingChange) this.onLoadingChange(loading);
  }

  // ── Playback ────────────────────────────────────────────────────
  async playTrack(track, startSeconds = 0) {
    if (!track) return;
    this._external = false; // the page drives playback again
    const playReqId = ++this._playRequestId;
    const loadIdAtStart = this._loadId;
    this._upcomingKey = null; // the player may be a new one: send it the list again
    this._prepareId++; // a prepare still resolving belongs to the previous song

    // "Next" for the song already loaded ahead: it starts at once
    const prepared = this._prepared;
    this._prepared = null;
    if (prepared && prepared.key === AudioEngine._key(track) && !startSeconds) {
      try {
        const res = await this._native('playerSkipToPrepared', { id: prepared.key });
        if (playReqId !== this._playRequestId) return;
        if (res && res.loadId >= 0) {
          this._switching = false;
          this._heard(res.loadId);
          this._adopt({ ...prepared, track });
          if (this.onTrackChange) this.onTrackChange(track);
          this._setPlaying(true);
          return;
        }
      } catch (e) { /* load it the normal way */ }
    }

    this._switching = true;
    this.currentTrack = track;
    this._media.error = null;
    this._media.currentTime = startSeconds || 0;
    this._media.duration = track.duration > 0 ? track.duration : NaN;
    this._setLoading(true);
    if (this.onTrackChange) this.onTrackChange(track);

    try {
      const url = await this._urlFor(track);
      if (playReqId !== this._playRequestId) return;
      // Meanwhile the player itself moved on to this very song ("next" pressed twice in the
      // notification: once handled here, once by the player): it is already playing, so it
      // is not loaded again from the start
      if (!startSeconds && this._loadId !== loadIdAtStart && this.currentTrack
          && AudioEngine._key(this.currentTrack) === AudioEngine._key(track)) {
        this._switching = false;
        this._setLoading(false);
        this._setPlaying(true);
        return;
      }

      const res = await this._native('playerLoad', {
        id: AudioEngine._key(track),
        url,
        ...this._metaFor(track),
        startSeconds: startSeconds || 0,
        autoplay: true
      });
      if (playReqId !== this._playRequestId) return;
      this._switching = false;
      this._heard(res.loadId);
      this._media.src = url;
      this._setPlaying(true);
    } catch (err) {
      if (playReqId === this._playRequestId) {
        this._switching = false;
        this._setLoading(false);
        console.error('Failed to play track:', err);
        if (this.onError) this.onError(err.message || 'Error al reproducir');
      }
      throw err;
    }
  }

  updateMediaSessionMetadata() {} // the notification shows what playerLoad sent

  async play() {
    if (!this._media.src) return;
    this._setPlaying(true);
    await this._native('playerPlay').catch((e) => console.warn('Play error:', e));
  }

  pause() {
    this._setPlaying(false);
    this._native('playerPause').catch(() => {});
  }

  togglePlay() {
    if (this.isPlaying) this.pause();
    else this.play();
  }

  seek(seconds) {
    if (!isFinite(seconds) || seconds < 0) return;
    this._media.currentTime = seconds;
    this._native('playerSeek', { seconds }).catch(() => {});
  }

  setVolume(vol) {
    const clamped = Math.max(0, Math.min(1, vol));
    this._media.volume = clamped;
    if (clamped > 0) {
      this.isMuted = false;
      this.volumeBeforeMute = clamped;
    } else {
      this.isMuted = true;
    }
    this._native('playerSetVolume', { volume: clamped }).catch(() => {});
    return clamped;
  }

  toggleMute() {
    if (this.isMuted) {
      this.setVolume(this.volumeBeforeMute || 0.8);
      return false;
    }
    this.volumeBeforeMute = this._media.volume;
    this.setVolume(0);
    return true;
  }

  // ── Equalizer ───────────────────────────────────────────────────
  setBandGain(bandIndex, gainDb) {
    this.currentGains[bandIndex] = gainDb;
    // Sliders send many values per second: the player gets the latest
    clearTimeout(this._eqTimer);
    this._eqTimer = setTimeout(() => {
      this._native('playerSetEq', { gains: this.currentGains.slice() }).catch(() => {});
    }, 60);
  }

  applyPreset(presetName) {
    const preset = this.presets[presetName];
    if (!preset) return;
    preset.forEach((gain, index) => this.setBandGain(index, gain));
    return preset;
  }

  // ── Visualizer: there is no audio analysis on Android ───────────
  getFrequencyData() { return false; }
  getWaveformData() { return false; }

  // ── Next song and crossfade (native) ────────────────────────────
  setCrossfade(seconds) {
    this.crossfadeSeconds = Math.max(0, Math.min(6, seconds));
    this._native('playerSetCrossfade', { seconds: this.crossfadeSeconds }).catch(() => {});
  }

  // Shuffle and repeat live in app.js; the notification only shows them
  setPlayModes(shuffle, repeat) {
    this._native('playerSetModes', { shuffle: !!shuffle, repeat: String(repeat || 'none') }).catch(() => {});
  }

  async prepareCrossfadeNext(track) {
    const prepareId = ++this._prepareId; // a newer request or track change wins
    if (!track) {
      this._prepared = null;
      await this._native('playerClearNext').catch(() => {});
      return;
    }
    const key = AudioEngine._key(track);
    if (this._prepared && this._prepared.key === key) return; // already loaded
    try {
      const url = await this._urlFor(track);
      if (prepareId !== this._prepareId) return;
      this._preparing = { key, track, url };
      await this._native('playerPrepareNext', { id: key, url, ...this._metaFor(track) });
      if (prepareId !== this._prepareId) return;
      this._prepared = { key, track, url };
      this._preparing = null;
    } catch (e) {
      // Not prepared: when the song ends, app.js plays the next one the usual way
      if (prepareId === this._prepareId) this._prepared = null;
    }
  }

  // Loudness normalization runs in the native player (NormalizerProcessor)
  setNormalization(enabled) {
    this.normalizationEnabled = !!enabled;
    this._native('playerSetNormalization', { enabled: this.normalizationEnabled }).catch(() => {});
  }

  // ── Speed and reverb ────────────────────────────────────────────
  setEffectPreset(preset) {
    this.effectPreset = preset;
    this.customSpeed = preset === 'slowed' ? 0.8 : preset === 'sped' ? 1.25 : 1.0;
    this.setReverb(preset === 'slowed', preset === 'slowed' ? 0.45 : 0);
    this._applySpeed();
  }

  setCustomSpeed(rate) {
    this.customSpeed = Math.max(0.25, Math.min(3.0, rate));
    this.effectPreset = 'custom';
    this._applySpeed();
  }

  _applySpeed() {
    this._media.playbackRate = this.customSpeed;
    this._native('playerSetSpeed', { speed: this.customSpeed }).catch(() => {});
  }

  setReverb(enabled, wetness = 0.35) {
    this.reverbEnabled = enabled;
    this.reverbWetness = Math.max(0, Math.min(1, wetness));
    this._native('playerSetReverb', { enabled: !!enabled, wetness: this.reverbWetness }).catch(() => {});
  }

  // ── Sleep timer: the native player pauses (and fades out) even with the screen off;
  //    the countdown here only updates the page ───────────────────
  setSleepTimer(minutes) {
    clearInterval(this._sleepInterval);
    if (!minutes || minutes <= 0) {
      this.cancelSleepTimer();
      return;
    }
    this.sleepTimerMinutes = minutes;
    this._sleepEndsAt = Date.now() + minutes * 60 * 1000;
    this._native('playerSleep', { seconds: minutes * 60 }).catch(() => {});
    this._sleepInterval = setInterval(() => {
      const remaining = Math.max(0, this._sleepEndsAt - Date.now());
      if (this.onSleepTimerTick) this.onSleepTimerTick(Math.ceil(remaining / 1000));
      if (remaining <= 0) clearInterval(this._sleepInterval);
    }, 1000);
  }

  cancelSleepTimer() {
    clearInterval(this._sleepInterval);
    this.sleepTimerMinutes = 0;
    this._native('playerSleep', { seconds: 0 }).catch(() => {});
    if (this.onSleepTimerTick) this.onSleepTimerTick(0);
  }
}

window.AudioEngine = AudioEngine;
