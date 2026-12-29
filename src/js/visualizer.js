/**
 * Chainsaw Music - High Performance Canvas Visualizer & Dynamic Fluid Ambient Mesh
 */

class AudioVisualizer {
  constructor(canvasElement, audioEngine) {
    this.canvas = canvasElement;
    this.ctx = canvasElement.getContext('2d');
    this.audioEngine = audioEngine;

    this.mode = 'ambient'; // 'ambient' or 'bars'
    this.animationId = null;
    this.isRunning = false;

    this.fftData = new Uint8Array(128);
    this.primaryColor = [99, 102, 241]; // default indigo rgb
    this.secondaryColor = [236, 72, 153]; // default pink rgb
    this.accentColor = [59, 130, 246]; // default blue rgb

    this.meshPoints = [
      { x: 0.2, y: 0.3, vx: 0.002, vy: 0.0015, r: 0.4 },
      { x: 0.8, y: 0.2, vx: -0.0018, vy: 0.002, r: 0.45 },
      { x: 0.5, y: 0.8, vx: 0.0012, vy: -0.0016, r: 0.5 },
      { x: 0.85, y: 0.75, vx: -0.0015, vy: -0.0012, r: 0.4 }
    ];

    // Phones: a small canvas, 15 frames per second (1 while paused) and no drawing while
    // the app is hidden
    this.lowPower = document.documentElement.classList.contains('is-android');
    this._lastFrame = 0;

    this._resize();
    window.addEventListener('resize', () => this._resize());
  }

  _resize() {
    if (!this.canvas) return;
    const rect = this.canvas.getBoundingClientRect();
    // The canvas is shown blurred, so a phone draws it at a fraction of the screen's
    // resolution: the same look for a small part of the work
    const dpr = this.lowPower ? 0.25 : Math.min(window.devicePixelRatio || 1, 2);
    this.width = rect.width;
    this.height = rect.height;
    this.canvas.width = Math.round(rect.width * dpr);
    this.canvas.height = Math.round(rect.height * dpr);
    this.ctx.scale(dpr, dpr);
  }

  setPaletteFromImage(imgElement) {
    let imgData;
    try {
      imgData = this._readPixels(imgElement);
    } catch (e) {
      // Online covers are served through the app's cover cache (another origin), which
      // makes the shown image unreadable. A CORS copy of the cached image is readable.
      // Covers of local files come from chainsaw-media:// already, which allows CORS.
      const src = imgElement.src;
      const isAppMedia = /^chainsaw-media:/.test(src);
      if (!isAppMedia && !/^https:/.test(src)) return;
      const copy = new Image();
      copy.crossOrigin = 'anonymous';
      copy.onload = () => {
        try {
          this._applyPalette(this._readPixels(copy));
        } catch (err) {}
      };
      copy.src = isAppMedia
        ? src
        : (window.chainsawAPI?.mediaUrl?.('cover', src) || `chainsaw-media://cover/?u=${encodeURIComponent(src)}`);
      return;
    }
    this._applyPalette(imgData);
  }

  _readPixels(img) {
    const offscreen = document.createElement('canvas');
    offscreen.width = 16;
    offscreen.height = 16;
    // Kept in normal memory: reading pixels back from the graphics card can stall the page
    const ctx = offscreen.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, 16, 16);
    return ctx.getImageData(0, 0, 16, 16).data;
  }

  _applyPalette(imgData) {
    try {

      let r1 = 0, g1 = 0, b1 = 0, count1 = 0;
      let r2 = 0, g2 = 0, b2 = 0, count2 = 0;

      for (let i = 0; i < imgData.length; i += 16) {
        const r = imgData[i];
        const g = imgData[i + 1];
        const b = imgData[i + 2];
        const brightness = (r * 299 + g * 587 + b * 114) / 1000;
        // Pick vibrant non-grayscale colors
        if (brightness > 30 && brightness < 230) {
          if (count1 < 8) {
            r1 += r; g1 += g; b1 += b; count1++;
          } else {
            r2 += r; g2 += g; b2 += b; count2++;
          }
        }
      }

      if (count1 > 0) {
        this.primaryColor = [Math.round(r1 / count1), Math.round(g1 / count1), Math.round(b1 / count1)];
      }
      if (count2 > 0) {
        this.secondaryColor = [Math.round(r2 / count2), Math.round(g2 / count2), Math.round(b2 / count2)];
      }

      // Update CSS ambient root variables for glowing player UI
      document.documentElement.style.setProperty('--ambient-color-1', `rgb(${this.primaryColor.join(',')})`);
      document.documentElement.style.setProperty('--ambient-color-2', `rgb(${this.secondaryColor.join(',')})`);
    } catch (e) {
      // Fallback
    }
  }

  start() {
    if (this.isRunning) return;
    this.isRunning = true;
    this._loop();
  }

  stop() {
    this.isRunning = false;
    clearTimeout(this._lowPowerTimer);
    if (this.animationId) {
      cancelAnimationFrame(this.animationId);
      this.animationId = null;
    }
    this.ctx.clearRect(0, 0, this.width, this.height);
  }

  _loop() {
    if (!this.isRunning) return;
    if (this.lowPower) {
      // 15 frames per second while music plays, one per second while paused, none while
      // the app is hidden. Waits with a timer rather than asking for every screen frame,
      // which would keep the phone's CPU and GPU awake.
      clearTimeout(this._lowPowerTimer);
      const interval = document.hidden ? 1000 : this.audioEngine.isPlaying ? 66 : 1000;
      this._lowPowerTimer = setTimeout(() => {
        this.animationId = requestAnimationFrame(() => this._loop());
      }, interval);
      if (document.hidden) return;
      this._drawFrame();
      return;
    }
    // Paused: the background moves slowly and 10 frames per second are enough
    const now = performance.now();
    if (this.audioEngine.isPlaying || now - (this._lastFrame || 0) >= 100) {
      this._lastFrame = now;
      this._drawFrame();
    }
    this.animationId = requestAnimationFrame(() => this._loop());
  }

  _drawFrame() {

    this.audioEngine.getFrequencyData(this.fftData);

    // Calculate energy in bass region (first 10 bins)
    let bassSum = 0;
    for (let i = 0; i < 10; i++) {
      bassSum += this.fftData[i];
    }
    const bassRatio = bassSum / (10 * 255); // 0.0 to 1.0

    this.ctx.clearRect(0, 0, this.width, this.height);

    if (this.mode === 'ambient') {
      this._renderAmbientMesh(bassRatio);
    } else {
      this._renderSpectrumBars();
    }
  }

  _renderAmbientMesh(bassRatio) {
    const w = this.width;
    const h = this.height;

    // Pulse effect driven by bass
    const scale = 1.0 + bassRatio * 0.25;

    // Render smooth radial blurred blobs
    this.meshPoints.forEach((p, index) => {
      p.x += p.vx;
      p.y += p.vy;
      if (p.x < 0.1 || p.x > 0.9) p.vx *= -1;
      if (p.y < 0.1 || p.y > 0.9) p.vy *= -1;

      const cx = p.x * w;
      const cy = p.y * h;
      const radius = Math.min(w, h) * p.r * scale;

      const color = index % 2 === 0 ? this.primaryColor : this.secondaryColor;
      const alpha = 0.35 + bassRatio * 0.2;

      const grad = this.ctx.createRadialGradient(cx, cy, 10, cx, cy, radius);
      grad.addColorStop(0, `rgba(${color[0]}, ${color[1]}, ${color[2]}, ${alpha})`);
      grad.addColorStop(0.7, `rgba(${color[0]}, ${color[1]}, ${color[2]}, ${alpha * 0.3})`);
      grad.addColorStop(1, 'rgba(10, 10, 13, 0)');

      this.ctx.fillStyle = grad;
      this.ctx.beginPath();
      this.ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      this.ctx.fill();
    });
  }

  _renderSpectrumBars() {
    const w = this.width;
    const h = this.height;
    const barCount = 48;
    const barWidth = (w / barCount) * 0.7;
    const gap = (w / barCount) * 0.3;

    for (let i = 0; i < barCount; i++) {
      const dataIndex = Math.floor((i / barCount) * (this.fftData.length / 2));
      const value = this.fftData[dataIndex] / 255;
      const barHeight = Math.max(4, value * (h * 0.85));
      const x = i * (barWidth + gap);
      const y = h - barHeight;

      const grad = this.ctx.createLinearGradient(0, y, 0, h);
      grad.addColorStop(0, `rgb(${this.secondaryColor.join(',')})`);
      grad.addColorStop(1, `rgb(${this.primaryColor.join(',')})`);

      this.ctx.fillStyle = grad;
      this.ctx.beginPath();
      this.ctx.roundRect(x, y, barWidth, barHeight, [3, 3, 0, 0]);
      this.ctx.fill();
    }
  }
}

window.AudioVisualizer = AudioVisualizer;
