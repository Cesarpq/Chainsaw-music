/**
 * Chainsaw Music - High Performance Dual-Deck Audio Engine
 * Web Audio API: 10-Band EQ · Analyser · MediaSession
 * + Seamless Dual-Deck Crossfade · Volume Normalization · Real-time Effects · Sleep Timer
 */

class AudioEngine {
  constructor() {
    // ── Dual Decks for seamless crossfade and gapless playback ────
    this.deckA = {
      name: 'A',
      audio: new Audio(),
      gainNode: null,
      sourceNode: null
    };

    this.deckB = {
      name: 'B',
      audio: new Audio(),
      gainNode: null,
      sourceNode: null
    };

    this.activeDeckName = 'A';
    this._playRequestId = 0;

    // Configure decks
    [this.deckA, this.deckB].forEach(deck => {
      deck.audio.preload = 'auto';
      deck.audio.crossOrigin = 'anonymous';
      this._attachDeckListeners(deck);
    });

    // ── Web Audio nodes ───────────────────────────────────────────
    this.audioCtx      = null;
    this.analyser      = null;
    this.eqFilters     = [];
    this.preampGain    = null;   // normalization + master level
    this.convolverNode = null;   // reverb
    this.reverbWetGain = null;
    this.reverbDryGain = null;
    this.isInitialized = false;

    // ── Playback state ────────────────────────────────────────────
    this.currentTrack     = null;
    this.isPlaying        = false;
    this.isMuted          = false;
    this.volumeBeforeMute = 0.85;

    // ── Crossfade ─────────────────────────────────────────────────
    this.crossfadeSeconds = 0;      // 0 = disabled (instant switch)
    this._cfTimer         = null;
    this._isCrossfading   = false;
    this._cfNextTrack     = null;
    this._cfDeferredTrack = null;   // prepared while a fade was running
    this._cfPrepareId     = 0;      // latest prepare request; older ones are ignored
    this._cfFinish        = null;   // finishes the running fade

    // ── Volume Normalization ──────────────────────────────────────
    this.normalizationEnabled = false;
    this._normTarget          = -14;  // target LUFS-ish (-14 dB RMS)
    this._normRequestId       = 0;    // latest analysis; older results are ignored

    // ── Real-time effects ─────────────────────────────────────────
    this.effectPreset     = 'normal';  // 'slowed' | 'normal' | 'sped' | 'custom'
    this.customSpeed      = 1.0;
    this.reverbEnabled    = false;
    this.reverbWetness    = 0.35;

    // ── Sleep Timer ───────────────────────────────────────────────
    this.sleepTimerMinutes  = 0;
    this._sleepTimeout      = null;
    this._sleepInterval     = null;
    this._sleepFadeInterval = null;
    this._sleepStartTime    = null;
    this._sleepFadeStartVol = null;   // volume to restore if the fade is cancelled

    // ── Callbacks ─────────────────────────────────────────────────
    this.onTrackChange         = null;
    this.onPlayStateChange     = null;
    this.onTimeUpdate          = null;
    this.onProgress            = null;
    this.onEnded               = null;
    this.onError               = null;
    this.onLoadingChange       = null;
    this.onCrossfadeTransition = null; // (nextTrack) => void
    this.onSleepTimerTick      = null; // (remainingSeconds) => void
    this.onSleepTimerEnd       = null; // () => void

    // ── 10-Band EQ ────────────────────────────────────────────────
    this.bandFrequencies = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
    this.currentGains    = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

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

    this._setupMediaSession();
  }

  // ── Accessors for current active deck ───────────────────────────
  get activeDeck() {
    return this.activeDeckName === 'A' ? this.deckA : this.deckB;
  }

  get inactiveDeck() {
    return this.activeDeckName === 'A' ? this.deckB : this.deckA;
  }

  // Backward compatibility: app.js frequently accesses this.audio.audio
  get audio() {
    return this.activeDeck.audio;
  }

  // ════════════════════════════════════════════════════════════════
  //  Web Audio Graph
  // ════════════════════════════════════════════════════════════════
  initWebAudio() {
    if (this.isInitialized) return;
    try {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      // On phones the smallest ("interactive") audio buffers run dry whenever the page is
      // busy (changing views, loading covers), which is heard as crackling. Music needs no
      // low latency, so Android uses the larger "playback" buffers.
      const isAndroid = document.documentElement.classList.contains('is-android');
      this.audioCtx = isAndroid
        ? new AudioContextClass({ latencyHint: 'playback' })
        : new AudioContextClass();

      // Analyser Node for visualizer
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.82;

      // Preamp (normalization + EQ output)
      this.preampGain = this.audioCtx.createGain();
      this.preampGain.gain.value = 1.0;

      // Deck A & Deck B faders
      this.deckA.gainNode = this.audioCtx.createGain();
      this.deckA.gainNode.gain.value = 1.0;

      this.deckB.gainNode = this.audioCtx.createGain();
      this.deckB.gainNode.gain.value = 0.0;

      // Create permanent MediaElementSources for each deck
      this.deckA.sourceNode = this.audioCtx.createMediaElementSource(this.deckA.audio);
      this.deckA.sourceNode.connect(this.deckA.gainNode);

      this.deckB.sourceNode = this.audioCtx.createMediaElementSource(this.deckB.audio);
      this.deckB.sourceNode.connect(this.deckB.gainNode);

      // Mix Bus: sums both deck faders into EQ
      const mixBus = this.audioCtx.createGain();
      mixBus.gain.value = 1.0;
      this.deckA.gainNode.connect(mixBus);
      this.deckB.gainNode.connect(mixBus);

      // Reverb path (parallel wet / dry)
      this.reverbDryGain = this.audioCtx.createGain();
      this.reverbDryGain.gain.value = 1.0;

      this.reverbWetGain = this.audioCtx.createGain();
      this.reverbWetGain.gain.value = 0.0;

      this.convolverNode = this.audioCtx.createConvolver();
      this._generateReverbImpulse(2.5, 2.0);

      // 10-Band Biquad Filters
      let previousNode = mixBus;
      this.eqFilters = this.bandFrequencies.map((freq, index) => {
        const filter = this.audioCtx.createBiquadFilter();
        if (index === 0) {
          filter.type = 'lowshelf';
        } else if (index === this.bandFrequencies.length - 1) {
          filter.type = 'highshelf';
        } else {
          filter.type = 'peaking';
          filter.Q.value = 1.4;
        }
        filter.frequency.value = freq;
        filter.gain.value = this.currentGains[index] || 0;
        previousNode.connect(filter);
        previousNode = filter;
        return filter;
      });

      // Split into Dry and Reverb paths
      previousNode.connect(this.reverbDryGain);
      previousNode.connect(this.convolverNode);
      this.convolverNode.connect(this.reverbWetGain);

      // Converge at Preamp
      this.reverbDryGain.connect(this.preampGain);
      this.reverbWetGain.connect(this.preampGain);

      // Preamp -> Analyser -> Speakers
      this.preampGain.connect(this.analyser);
      this.analyser.connect(this.audioCtx.destination);

      this.isInitialized = true;
    } catch (err) {
      console.warn('Web Audio initialization fallback:', err);
    }
  }

  // ════════════════════════════════════════════════════════════════
  //  Event Listeners for both Decks
  // ════════════════════════════════════════════════════════════════
  _attachDeckListeners(deck) {
    deck.audio.addEventListener('play', () => {
      if (this.activeDeckName === deck.name) {
        this.isPlaying = true;
        if (this.audioCtx && this.audioCtx.state === 'suspended') {
          this.audioCtx.resume();
        }
        if (this.onPlayStateChange) this.onPlayStateChange(true);
        if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
      }
    });

    deck.audio.addEventListener('pause', () => {
      if (this.activeDeckName === deck.name && !this._isCrossfading) {
        this.isPlaying = false;
        if (this.onPlayStateChange) this.onPlayStateChange(false);
        if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
      }
    });

    deck.audio.addEventListener('timeupdate', () => {
      if (this.activeDeckName === deck.name) {
        if (this.onTimeUpdate) {
          this.onTimeUpdate(deck.audio.currentTime, deck.audio.duration || 0);
        }
        if ('mediaSession' in navigator && !isNaN(deck.audio.duration)) {
          try {
            navigator.mediaSession.setPositionState({
              duration: deck.audio.duration || 0,
              playbackRate: deck.audio.playbackRate,
              position: deck.audio.currentTime || 0
            });
          } catch (e) {}
        }
        this._checkCrossfadeTrigger(deck);
      }
    });

    deck.audio.addEventListener('progress', () => {
      if (this.activeDeckName === deck.name) {
        if (deck.audio.buffered.length > 0 && this.onProgress) {
          const bufferedEnd = deck.audio.buffered.end(deck.audio.buffered.length - 1);
          this.onProgress(bufferedEnd, deck.audio.duration || 0);
        }
      }
    });

    deck.audio.addEventListener('waiting', () => {
      if (this.activeDeckName === deck.name && this.onLoadingChange) {
        this.onLoadingChange(true);
      }
    });

    deck.audio.addEventListener('playing', () => {
      if (this.activeDeckName === deck.name && this.onLoadingChange) {
        this.onLoadingChange(false);
      }
    });

    deck.audio.addEventListener('ended', () => {
      if (this.activeDeckName === deck.name && !this._isCrossfading) {
        this.isPlaying = false;
        if (this.onEnded) this.onEnded();
      }
    });

    deck.audio.addEventListener('error', (e) => {
      if (this.activeDeckName === deck.name) {
        if (this.onLoadingChange) this.onLoadingChange(false);
        const code = deck.audio.error ? deck.audio.error.code : 'UNKNOWN';
        console.error(`Audio playback error on deck ${deck.name}:`, code, e);
        if (this.onError) this.onError(code);
      }
    });
  }

  _setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.setActionHandler('play',          () => this.play());
    navigator.mediaSession.setActionHandler('pause',         () => this.pause());
    navigator.mediaSession.setActionHandler('previoustrack', () => window.app?.playPrevious());
    navigator.mediaSession.setActionHandler('nexttrack',     () => window.app?.playNext());
    navigator.mediaSession.setActionHandler('seekto', (details) => {
      if (details.seekTime !== undefined) this.seek(details.seekTime);
    });
    navigator.mediaSession.setActionHandler('seekbackward', (details) => {
      this.seek(Math.max(this.activeDeck.audio.currentTime - (details.seekOffset || 5), 0));
    });
    navigator.mediaSession.setActionHandler('seekforward', (details) => {
      this.seek(Math.min(this.activeDeck.audio.currentTime + (details.seekOffset || 5), this.activeDeck.audio.duration || 0));
    });
  }

  // ════════════════════════════════════════════════════════════════
  //  Playback Control
  // ════════════════════════════════════════════════════════════════
  async playTrack(track) {
    if (!track) return;
    this.initWebAudio();

    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      await this.audioCtx.resume().catch(() => {});
    }

    // Cancel any pending crossfade or timers
    clearTimeout(this._cfTimer);
    this._cfFinish = null;
    this._isCrossfading = false;
    this._normRequestId++; // the previous song's analysis no longer applies
    this._cfPrepareId++;
    this._cfNextTrack = null;
    this._cfDeferredTrack = null;

    const activeDeck = this.activeDeck;
    const inactiveDeck = this.inactiveDeck;

    // Silence and stop the inactive deck
    inactiveDeck.audio.pause();
    inactiveDeck.audio.src = '';
    if (inactiveDeck.gainNode && this.audioCtx) {
      inactiveDeck.gainNode.gain.cancelScheduledValues(this.audioCtx.currentTime);
      inactiveDeck.gainNode.gain.setValueAtTime(0, this.audioCtx.currentTime);
    }

    // Ensure active deck gain is fully open (1.0)
    if (activeDeck.gainNode && this.audioCtx) {
      activeDeck.gainNode.gain.cancelScheduledValues(this.audioCtx.currentTime);
      activeDeck.gainNode.gain.setValueAtTime(1.0, this.audioCtx.currentTime);
    }

    this.currentTrack = track;
    if (this.onLoadingChange) this.onLoadingChange(true);
    if (this.onTrackChange) this.onTrackChange(track);

    const playReqId = ++this._playRequestId;

    try {
      let streamSrc = null;
      if (track.isLocal) {
        streamSrc = this._localMediaSrc(track.path);
      } else {
        const streamData = await window.chainsawAPI.resolveStream(track.videoId || track.id);
        if (playReqId !== this._playRequestId) return; // Stale request
        if (!streamData || !streamData.url) throw new Error('No se pudo obtener el flujo de audio');
        streamSrc = this._remoteMediaSrc(streamData.url);
      }

      if (playReqId !== this._playRequestId) return;

      activeDeck.audio.src = streamSrc;
      this._applyPlaybackRate(activeDeck.audio);
      activeDeck.audio.volume = this.isMuted ? 0 : this.volumeBeforeMute;

      await activeDeck.audio.play();

      this.isPlaying = true;
      if (this.onLoadingChange) this.onLoadingChange(false);
      if (this.onPlayStateChange) this.onPlayStateChange(true);

      // Normalization analysis (non-blocking)
      if (this.normalizationEnabled) {
        this._analyzeAndNormalize(streamSrc).catch(() => {});
      } else if (this.preampGain) {
        this.preampGain.gain.value = 1.0;
      }

      this.updateMediaSessionMetadata(track);
    } catch (err) {
      // Pausing while the song was still starting cancels play(): the track is
      // loaded and simply paused, which is not an error
      if (err && err.name === 'AbortError' && playReqId === this._playRequestId) {
        if (this.onLoadingChange) this.onLoadingChange(false);
        return;
      }
      if (playReqId === this._playRequestId) {
        if (this.onLoadingChange) this.onLoadingChange(false);
        console.error('Failed to play track:', err);
        if (this.onError) this.onError(err.message || 'Error al reproducir');
      }
      throw err;
    }
  }

  updateMediaSessionMetadata(track) {
    if (!('mediaSession' in navigator) || !track) return;
    const artwork = [];
    const coverUrl = track.cover || track.thumbnail;
    if (coverUrl) artwork.push({ src: coverUrl, sizes: '512x512', type: 'image/jpeg' });
    navigator.mediaSession.metadata = new MediaMetadata({
      title:  track.title  || 'Canción',
      artist: track.artist || 'Artista',
      album:  track.album  || 'Chainsaw Music',
      artwork
    });
  }

  async play() {
    this.initWebAudio();
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      await this.audioCtx.resume().catch(() => {});
    }
    const deck = this.activeDeck;
    if (deck.audio.src) {
      try {
        await deck.audio.play();
      } catch (err) {
        console.warn('Play error:', err);
      }
    }
  }

  pause() {
    // Pausing mid-crossfade finishes it, so the old song cannot resume underneath
    if (this._cfFinish) this._cfFinish();
    this.deckA.audio.pause();
    this.deckB.audio.pause();
  }

  togglePlay() {
    if (this.isPlaying) this.pause();
    else this.play();
  }

  seek(seconds) {
    if (isFinite(seconds) && seconds >= 0) {
      this.activeDeck.audio.currentTime = seconds;
    }
  }

  setVolume(vol) {
    const clamped = Math.max(0, Math.min(1, vol));
    this.deckA.audio.volume = clamped;
    this.deckB.audio.volume = clamped;
    if (clamped > 0) {
      this.isMuted = false;
      this.volumeBeforeMute = clamped;
    } else {
      this.isMuted = true;
    }
    return clamped;
  }

  toggleMute() {
    if (this.isMuted) {
      this.setVolume(this.volumeBeforeMute || 0.8);
      return false;
    } else {
      this.volumeBeforeMute = this.activeDeck.audio.volume;
      this.setVolume(0);
      return true;
    }
  }

  // ════════════════════════════════════════════════════════════════
  //  10-Band EQ
  // ════════════════════════════════════════════════════════════════
  setBandGain(bandIndex, gainDb) {
    this.currentGains[bandIndex] = gainDb;
    if (this.eqFilters[bandIndex] && this.audioCtx) {
      this.eqFilters[bandIndex].gain.setTargetAtTime(gainDb, this.audioCtx.currentTime, 0.05);
    }
  }

  applyPreset(presetName) {
    const preset = this.presets[presetName];
    if (!preset) return;
    preset.forEach((gain, index) => this.setBandGain(index, gain));
    return preset;
  }

  // ════════════════════════════════════════════════════════════════
  //  Visualizer Helpers
  // ════════════════════════════════════════════════════════════════
  getFrequencyData(dataArray) {
    if (this.analyser) {
      this.analyser.getByteFrequencyData(dataArray);
      return true;
    }
    return false;
  }

  getWaveformData(dataArray) {
    if (this.analyser) {
      this.analyser.getByteTimeDomainData(dataArray);
      return true;
    }
    return false;
  }

  // ════════════════════════════════════════════════════════════════
  //  FEATURE 1 — Seamless Dual-Deck Crossfade
  // ════════════════════════════════════════════════════════════════
  setCrossfade(seconds) {
    this.crossfadeSeconds = Math.max(0, Math.min(6, seconds));
  }

  _checkCrossfadeTrigger(deck) {
    if (this.crossfadeSeconds <= 0 || this._isCrossfading || !this._cfNextTrack) return;
    const dur = deck.audio.duration;
    if (!isFinite(dur) || dur <= 0) return;
    const remaining = dur - deck.audio.currentTime;
    if (remaining > this.crossfadeSeconds || remaining <= 0) return;

    this._startCrossfade(this._cfNextTrack);
  }

  // Audio goes through chainsaw-media:// (main.js), which adds CORS headers for Web Audio.
  // On Android the bridge serves the same routes under the page's origin (mediaUrl).
  _localMediaSrc(filePath) {
    return window.chainsawAPI?.mediaUrl?.('local', filePath) || `chainsaw-media://local/?p=${encodeURIComponent(filePath)}`;
  }

  _remoteMediaSrc(url) {
    return window.chainsawAPI?.mediaUrl?.('remote', url) || `chainsaw-media://remote/?u=${encodeURIComponent(url)}`;
  }

  async prepareCrossfadeNext(track) {
    const prepareId = ++this._cfPrepareId; // a newer request or track change wins
    this._cfNextTrack = null;
    this._cfDeferredTrack = null;
    if (!track || this.crossfadeSeconds <= 0) return;
    try {
      let src = null;
      if (track.isLocal) {
        src = this._localMediaSrc(track.path);
      } else {
        const streamData = await window.chainsawAPI.resolveStream(track.videoId || track.id);
        if (streamData && streamData.url) src = this._remoteMediaSrc(streamData.url);
      }
      if (prepareId !== this._cfPrepareId) return;
      if (src) {
        // The inactive deck is still fading out: load the track when the fade ends
        if (this._isCrossfading) {
          this._cfDeferredTrack = track;
          return;
        }
        const targetDeck = this.inactiveDeck;
        targetDeck.audio.src = src;
        targetDeck.audio.currentTime = 0;
        this._applyPlaybackRate(targetDeck.audio);
        targetDeck.audio.volume = this.isMuted ? 0 : this.volumeBeforeMute;
        if (targetDeck.gainNode && this.audioCtx) {
          targetDeck.gainNode.gain.cancelScheduledValues(this.audioCtx.currentTime);
          targetDeck.gainNode.gain.setValueAtTime(0.001, this.audioCtx.currentTime);
        }
        this._cfNextTrack = { track, src };
      }
    } catch (e) {
      console.warn('CF prefetch error:', e);
    }
  }

  _startCrossfade(cfData) {
    if (!this.isInitialized || this._isCrossfading) return;
    this._isCrossfading = true;

    const dur = this.crossfadeSeconds;
    const ctx = this.audioCtx;
    const now = ctx.currentTime;

    const fromDeck = this.activeDeck;
    const toDeck   = this.inactiveDeck;

    // Smoothly fade out the active deck
    if (fromDeck.gainNode) {
      fromDeck.gainNode.gain.cancelScheduledValues(now);
      fromDeck.gainNode.gain.setValueAtTime(fromDeck.gainNode.gain.value, now);
      fromDeck.gainNode.gain.linearRampToValueAtTime(0.001, now + dur);
    }

    // Smoothly fade in the new deck
    if (toDeck.gainNode) {
      toDeck.gainNode.gain.cancelScheduledValues(now);
      toDeck.gainNode.gain.setValueAtTime(0.001, now);
      toDeck.gainNode.gain.linearRampToValueAtTime(1.0, now + dur);
    }

    // Start playing target deck from 0
    toDeck.audio.currentTime = 0;
    toDeck.audio.play().catch(e => console.warn('CF start error:', e));

    // Switch active deck immediately so all player controls and metadata point to the new song
    this.activeDeckName = toDeck.name;
    this.currentTrack   = cfData.track;
    this._cfNextTrack   = null;

    if (this.onCrossfadeTransition) {
      this.onCrossfadeTransition(cfData.track);
    }
    if (this.onTrackChange) {
      this.onTrackChange(cfData.track);
    }
    this.updateMediaSessionMetadata(cfData.track);

    // The new song needs its own volume level
    if (this.normalizationEnabled) {
      this._analyzeAndNormalize(cfData.src).catch(() => {});
    }

    // After dur seconds, cleanly stop the old deck
    this._cfFinish = () => {
      clearTimeout(this._cfTimer);
      this._cfFinish = null;
      fromDeck.audio.pause();
      fromDeck.audio.src = '';
      if (fromDeck.gainNode && this.audioCtx) {
        fromDeck.gainNode.gain.cancelScheduledValues(ctx.currentTime);
        fromDeck.gainNode.gain.setValueAtTime(0, ctx.currentTime);
      }
      if (toDeck.gainNode && this.audioCtx) {
        toDeck.gainNode.gain.cancelScheduledValues(ctx.currentTime);
        toDeck.gainNode.gain.setValueAtTime(1.0, ctx.currentTime);
      }
      this._isCrossfading = false;

      const deferred = this._cfDeferredTrack;
      if (deferred) this.prepareCrossfadeNext(deferred).catch(() => {});
    };
    this._cfTimer = setTimeout(() => this._cfFinish?.(), dur * 1000);
  }

  // ════════════════════════════════════════════════════════════════
  //  FEATURE 2 — Volume Normalization
  // ════════════════════════════════════════════════════════════════
  setNormalization(enabled) {
    this.normalizationEnabled = enabled;
    if (!enabled) {
      this._normRequestId++; // an analysis still running must not apply its gain
      this._rampPreamp(1.0);
    }
  }

  _rampPreamp(gainLinear) {
    if (!this.preampGain || !this.audioCtx) return;
    const now = this.audioCtx.currentTime;
    const gain = this.preampGain.gain;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(gain.value, now);
    gain.linearRampToValueAtTime(gainLinear, now + 0.5);
  }

  async _analyzeAndNormalize(src) {
    if (!this.normalizationEnabled || !this.audioCtx) return;
    const normId = ++this._normRequestId; // only the latest track may set the gain
    try {
      const response = await fetch(src, { headers: { Range: 'bytes=0-1048576' } });
      const arrayBuffer = await response.arrayBuffer();
      if (normId !== this._normRequestId) return;

      // The first MB holds about a minute of audio. Up to 30 s of it are mixed to mono.
      const sampleRate = 44100;
      const offlineCtx = new OfflineAudioContext(1, sampleRate * 30, sampleRate);
      const audioBuffer = await offlineCtx.decodeAudioData(arrayBuffer.slice(0));

      const bufSrc = offlineCtx.createBufferSource();
      bufSrc.buffer = audioBuffer;
      bufSrc.connect(offlineCtx.destination);
      bufSrc.start(0);

      const rendered = await offlineCtx.startRendering();
      if (normId !== this._normRequestId) return;
      const channelData = rendered.getChannelData(0);
      const available = Math.min(channelData.length, Math.ceil(audioBuffer.duration * sampleRate));

      // Loudness of the first 15 s that have sound, in 50 ms blocks: silence and quiet
      // gaps (below -50 dBFS) are skipped, so a soft or silent intro isn't over-boosted
      // (the same measurement as the Android player's NormalizerProcessor)
      const block = Math.round(sampleRate * 0.05);
      const gate = 0.00316; // -50 dBFS
      const wanted = sampleRate * 15;
      let sumSq = 0;
      let counted = 0;
      for (let start = 0; start + block <= available && counted < wanted; start += block) {
        let blockSq = 0;
        for (let i = start; i < start + block; i++) blockSq += channelData[i] * channelData[i];
        if (Math.sqrt(blockSq / block) < gate) continue;
        sumSq += blockSq;
        counted += block;
      }

      if (counted < sampleRate) {
        this._rampPreamp(1.0); // Under a second of sound: don't keep the previous song's gain
        return;
      }
      const rms = Math.sqrt(sumSq / counted);

      const dbRms = 20 * Math.log10(rms);
      const gainDb = this._normTarget - dbRms;
      const gainLinear = Math.pow(10, Math.min(gainDb, 10) / 20); // cap at +10dB

      this._rampPreamp(gainLinear);
    } catch (e) {
      // Usually the start of the file could not be decoded: the song plays at normal level
      console.warn('Normalization skipped:', e && e.message ? e.message : e);
      if (normId === this._normRequestId) this._rampPreamp(1.0);
    }
  }

  // ════════════════════════════════════════════════════════════════
  //  FEATURE 3 — Real-Time Effects (Slowed/Sped + Reverb)
  // ════════════════════════════════════════════════════════════════
  setEffectPreset(preset) {
    this.effectPreset = preset;
    switch (preset) {
      case 'slowed':
        this.customSpeed = 0.80;
        this.setReverb(true, 0.45);
        break;
      case 'sped':
        this.customSpeed = 1.25;
        this.setReverb(false, 0);
        break;
      default:
        this.customSpeed = 1.0;
        this.setReverb(false, 0);
        break;
    }
    this._applyPlaybackRate(this.deckA.audio);
    this._applyPlaybackRate(this.deckB.audio);
  }

  setCustomSpeed(rate) {
    this.customSpeed = Math.max(0.25, Math.min(3.0, rate));
    this.effectPreset = 'custom';
    this._applyPlaybackRate(this.deckA.audio);
    this._applyPlaybackRate(this.deckB.audio);
  }

  _applyPlaybackRate(audioEl) {
    audioEl.playbackRate = this.customSpeed;
  }

  setReverb(enabled, wetness = 0.35) {
    this.reverbEnabled = enabled;
    this.reverbWetness = Math.max(0, Math.min(1, wetness));

    if (!this.reverbWetGain || !this.reverbDryGain || !this.audioCtx) return;
    const now = this.audioCtx.currentTime;

    if (enabled) {
      this.reverbWetGain.gain.setTargetAtTime(this.reverbWetness, now, 0.1);
      this.reverbDryGain.gain.setTargetAtTime(1 - this.reverbWetness * 0.4, now, 0.1);
    } else {
      this.reverbWetGain.gain.setTargetAtTime(0, now, 0.1);
      this.reverbDryGain.gain.setTargetAtTime(1, now, 0.1);
    }
  }

  _generateReverbImpulse(duration = 2.5, decay = 2.0) {
    if (!this.audioCtx || !this.convolverNode) return;
    const sampleRate = this.audioCtx.sampleRate;
    const length     = Math.floor(sampleRate * duration);
    const impulse    = this.audioCtx.createBuffer(2, length, sampleRate);

    for (let channel = 0; channel < 2; channel++) {
      const data = impulse.getChannelData(channel);
      for (let i = 0; i < length; i++) {
        data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / length, decay);
      }
    }
    this.convolverNode.buffer = impulse;
  }

  // ════════════════════════════════════════════════════════════════
  //  FEATURE 4 — Sleep Timer
  // ════════════════════════════════════════════════════════════════
  setSleepTimer(minutes) {
    this._clearSleepTimer();
    if (!minutes || minutes <= 0) {
      this.sleepTimerMinutes = 0;
      return;
    }

    this.sleepTimerMinutes = minutes;
    this._sleepStartTime   = Date.now();
    const totalMs = minutes * 60 * 1000;
    const fadeMs  = 30 * 1000; // 30-second gradual fade

    this._sleepInterval = setInterval(() => {
      const elapsed   = Date.now() - this._sleepStartTime;
      const remaining = Math.max(0, totalMs - elapsed);
      if (this.onSleepTimerTick) this.onSleepTimerTick(Math.ceil(remaining / 1000));
    }, 1000);

    this._sleepTimeout = setTimeout(() => {
      this._startSleepFade(fadeMs);
    }, Math.max(0, totalMs - fadeMs));
  }

  _startSleepFade(fadeMs) {
    const steps    = 60;
    const interval = fadeMs / steps;
    const startVol = this.activeDeck.audio.volume;
    this._sleepFadeStartVol = startVol;
    let step = 0;

    this._sleepFadeInterval = setInterval(() => {
      step++;
      const newVol = startVol * (1 - step / steps);
      this.deckA.audio.volume = Math.max(0, newVol);
      this.deckB.audio.volume = Math.max(0, newVol);

      if (step >= steps) {
        clearInterval(this._sleepFadeInterval);
        clearInterval(this._sleepInterval);
        this._sleepFadeStartVol = null;
        this.pause();
        this.setVolume(startVol);
        this.sleepTimerMinutes = 0;
        if (this.onSleepTimerEnd) this.onSleepTimerEnd();
      }
    }, interval);
  }

  cancelSleepTimer() {
    this._clearSleepTimer();
    this.sleepTimerMinutes = 0;
    if (this.onSleepTimerTick) this.onSleepTimerTick(0);
  }

  _clearSleepTimer() {
    clearTimeout(this._sleepTimeout);
    clearInterval(this._sleepInterval);
    clearInterval(this._sleepFadeInterval);
    // Cancelled in the middle of the fade: bring the volume back
    if (this._sleepFadeStartVol !== null) {
      this.setVolume(this._sleepFadeStartVol);
      this._sleepFadeStartVol = null;
    }
    this._sleepTimeout      = null;
    this._sleepInterval     = null;
    this._sleepFadeInterval = null;
    this._sleepStartTime    = null;
  }
}

window.AudioEngine = AudioEngine;
