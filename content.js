/**
 * YouTube Liquid Glass Visualizer — Content Script
 *
 * - High-resolution spectrum: fftSize=8192, 27.5Hz-15kHz logarithmic axis, 200 vertical columns,
 *   log1p compression, sub-bass trim (<130Hz), spatial smoothing, volume-compensated fixed gain
 * - Real-time Liquid Glass optics:
 *   samples the live playing <video> frame directly for nonlinear edge refraction & prismatic RGB dispersion
 * - Shortcut: Shift + V to toggle on/off
 */

(() => {
  "use strict";

  const DEFAULT_SETTINGS = {
    enabled: true,
    style: "glass", // "glass" | "glass_raw" | "white"
    heightPct: 50,
    gain: 1.0,
    aberration: 4.5,
  };

  let settings = { ...DEFAULT_SETTINGS };

  // Keep AudioContext/Analyser per <video> element (createMediaElementSource can only be called once per element)
  const audioNodesMap = new WeakMap();

  const BAR_COUNT = 200;
  const MIN_HZ = 27.5;
  const MAX_HZ = 15000.0;
  const LOG_RATIO = Math.log(MAX_HZ / MIN_HZ);

  class YouTubeLiquidVisualizer {
    constructor() {
      this.video = null;
      this.playerEl = null;
      this.canvas = null;
      this.ctx = null;
      this.rafId = null;

      this.rawBars = new Float32Array(BAR_COUNT);
      this.smoothed = new Float32Array(BAR_COUNT);
      this.colTopY = new Int32Array(0);
      this.outImageData = null;

      // Offscreen buffers for real-time video frame sampling
      this.probeCanvas = document.createElement("canvas");
      this.probeCtx = this.probeCanvas.getContext("2d", { willReadFrequently: true });
      this.cleanCanvas = document.createElement("canvas");
      this.cleanCtx = this.cleanCanvas.getContext("2d", { willReadFrequently: true });
      this.refCanvas = document.createElement("canvas");
      this.refCtx = this.refCanvas.getContext("2d", { willReadFrequently: true });

      this.corsBlocked = false;
      this.frameTick = 0;
      this.isBrightBg = false;
      this.cachedClean = null;
      this.cachedRef = null;
      this.bufW = 0;
      this.bufH = 0;
    }

    attach() {
      const player = document.querySelector("#movie_player") || document.querySelector(".html5-video-player");
      const video = player?.querySelector("video.html5-main-video") || document.querySelector("video.html5-main-video");
      if (!player || !video) return false;

      if (this.video === video && this.canvas && player.contains(this.canvas)) {
        this.applyCanvasStyle();
        return true;
      }

      this.detachCanvas();
      this.video = video;
      this.playerEl = player;
      this.corsBlocked = false;

      const canvas = document.createElement("canvas");
      canvas.id = "yt-liquid-glass-visualizer";
      canvas.style.cssText = [
        "position: absolute",
        "left: 0",
        "right: 0",
        "bottom: 0",
        "width: 100%",
        "pointer-events: none",
        "z-index: 12",
        "display: block",
      ].join(";");
      player.appendChild(canvas);

      this.canvas = canvas;
      this.ctx = canvas.getContext("2d");
      this.applyCanvasStyle();

      // Resume AudioContext on play or user interaction (autoplay policy)
      video.addEventListener("play", () => this.ensureAudioNodes(), { passive: true });
      if (!video.paused) {
        this.ensureAudioNodes();
      }

      this.startLoop();
      return true;
    }

    applyCanvasStyle() {
      if (!this.canvas) return;
      this.canvas.style.height = `${settings.heightPct}%`;
      this.canvas.style.display = settings.enabled ? "block" : "none";
    }

    detachCanvas() {
      if (this.canvas && this.canvas.parentElement) {
        this.canvas.parentElement.removeChild(this.canvas);
      }
      this.canvas = null;
      this.ctx = null;
    }

    ensureAudioNodes() {
      if (!this.video) return null;
      let bundle = audioNodesMap.get(this.video);
      if (bundle) {
        if (bundle.audioCtx.state === "suspended") {
          bundle.audioCtx.resume().catch(() => {});
        }
        return bundle;
      }
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        const audioCtx = new AudioCtx();
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 8192;
        analyser.smoothingTimeConstant = 0.4;
        const source = audioCtx.createMediaElementSource(this.video);
        source.connect(analyser);
        analyser.connect(audioCtx.destination);
        const freqDb = new Float32Array(analyser.frequencyBinCount);
        bundle = { audioCtx, analyser, source, freqDb };
        audioNodesMap.set(this.video, bundle);
        return bundle;
      } catch (err) {
        console.warn("[YT Liquid Glass Visualizer] Web Audio init skipped:", err);
        return null;
      }
    }

    startLoop() {
      if (this.rafId) return;
      const tick = () => {
        this.rafId = requestAnimationFrame(tick);
        this.renderFrame();
      };
      tick();
    }

    computeSpectrum(bundle) {
      const { analyser, freqDb, audioCtx } = bundle;
      analyser.getFloatFrequencyData(freqDb);
      const binCount = freqDb.length;
      const sr = audioCtx.sampleRate || 48000;
      const nyquist = sr / 2;
      const maxHz = Math.min(MAX_HZ, nyquist * 0.9);
      const logRatio = Math.log(maxHz / MIN_HZ);
      const vol = this.video.muted ? 0 : Math.max(0.08, this.video.volume || 1);
      const userGain = settings.gain || 1.0;

      for (let i = 0; i < BAR_COUNT; i++) {
        const t0 = i / BAR_COUNT;
        const t1 = (i + 1) / BAR_COUNT;
        const hz0 = MIN_HZ * Math.exp(logRatio * t0);
        const hz1 = MIN_HZ * Math.exp(logRatio * t1);

        const f0 = (hz0 / nyquist) * binCount;
        const f1 = (hz1 / nyquist) * binCount;
        const b0 = Math.max(1, Math.floor(f0));
        const b1 = Math.min(binCount - 1, Math.max(b0, Math.floor(f1)));

        let peakDb = -140;
        if (b1 === b0) {
          const frac = f0 - Math.floor(f0);
          const d0 = freqDb[b0];
          const d1 = freqDb[Math.min(binCount - 1, b0 + 1)];
          peakDb = d0 * (1 - frac) + d1 * frac;
        } else {
          for (let b = b0; b <= b1; b++) {
            if (freqDb[b] > peakDb) peakDb = freqDb[b];
          }
        }

        const lin = Number.isFinite(peakDb) && peakDb > -110 ? (Math.pow(10, peakDb / 20) * 2.0) / vol : 0;
        const centerHz = Math.sqrt(hz0 * hz1);
        const bassTrim =
          centerHz < 130
            ? 0.55 + 0.45 * Math.pow(Math.max(0, (centerHz - MIN_HZ) / (130 - MIN_HZ)), 1.1)
            : 1.0;
        this.rawBars[i] = (Math.log1p(80.0 * lin * bassTrim * userGain) / 2.15);
      }

      for (let i = 0; i < BAR_COUNT; i++) {
        const l = i > 0 ? this.rawBars[i - 1] : this.rawBars[i];
        const c = this.rawBars[i];
        const r = i < BAR_COUNT - 1 ? this.rawBars[i + 1] : this.rawBars[i];
        const spatial = c * 0.76 + (l + r) * 0.12;
        const norm = Math.min(1, spatial);

        const prev = this.smoothed[i];
        this.smoothed[i] = norm > prev ? prev * 0.2 + norm * 0.8 : prev * 0.65 + norm * 0.35;
      }
    }

    sampleVideoGlassBuffers(w, h) {
      if (this.corsBlocked || !this.video || this.video.readyState < 2 || !this.video.videoWidth) {
        return false;
      }

      // Refresh live video frame every 2nd frame (~30fps glass background) for silky 60fps wave motion
      this.frameTick++;
      if (this.cachedClean && this.bufW === w && this.bufH === h && this.frameTick % 2 !== 0) {
        return true;
      }

      const vw = this.video.videoWidth;
      const vh = this.video.videoHeight;
      const vRect = this.video.getBoundingClientRect();
      const cRect = this.canvas.getBoundingClientRect();
      if (vRect.width <= 0 || vRect.height <= 0 || cRect.width <= 0 || cRect.height <= 0) return false;

      // Map canvas region accurately into video's displayed rectangle
      const scaleX = w / cRect.width;
      const scaleY = h / cRect.height;
      const dx = (vRect.left - cRect.left) * scaleX;
      const dy = (vRect.top - cRect.top) * scaleY;
      const dw = vRect.width * scaleX;
      const dh = vRect.height * scaleY;

      try {
        // Measure luminance every 20 frames to adapt brightness shift smoothly
        if (this.frameTick % 20 === 1) {
          this.probeCanvas.width = 16;
          this.probeCanvas.height = 8;
          this.probeCtx.drawImage(this.video, 0, Math.floor(vh * 0.55), vw, Math.max(1, Math.floor(vh * 0.45)), 0, 0, 16, 8);
          const pd = this.probeCtx.getImageData(0, 0, 16, 8).data;
          let sum = 0;
          for (let i = 0; i < pd.length; i += 4) {
            sum += (pd[i] * 0.299 + pd[i + 1] * 0.587 + pd[i + 2] * 0.114) / 255;
          }
          this.isBrightBg = sum / (pd.length / 4) > 0.54;
        }

        if (this.cleanCanvas.width !== w || this.cleanCanvas.height !== h) {
          this.cleanCanvas.width = w;
          this.cleanCanvas.height = h;
          this.refCanvas.width = w;
          this.refCanvas.height = h;
        }

        const isRawGlass = settings.style === "glass_raw";
        const cleanFilter = isRawGlass
          ? "none"
          : this.isBrightBg
          ? "blur(1.2px) brightness(0.84) contrast(1.05)"
          : "blur(1.2px) brightness(1.24) contrast(1.05)";
        const refFilter = isRawGlass
          ? "blur(1.6px)"
          : this.isBrightBg
          ? "blur(2.4px) brightness(0.78) contrast(1.08)"
          : "blur(2.4px) brightness(1.32) contrast(1.08)";

        this.cleanCtx.clearRect(0, 0, w, h);
        this.cleanCtx.filter = cleanFilter;
        this.cleanCtx.drawImage(this.video, dx, dy, dw, dh);
        this.cleanCtx.filter = "none";

        this.refCtx.clearRect(0, 0, w, h);
        this.refCtx.filter = refFilter;
        this.refCtx.drawImage(this.video, dx, dy, dw, dh);
        this.refCtx.filter = "none";

        this.cachedClean = this.cleanCtx.getImageData(0, 0, w, h).data;
        this.cachedRef = this.refCtx.getImageData(0, 0, w, h).data;
        this.bufW = w;
        this.bufH = h;
        return true;
      } catch {
        // DRM / cross-origin protected video -> fall back cleanly
        this.corsBlocked = true;
        return false;
      }
    }

    renderFrame() {
      if (!settings.enabled || !this.canvas || !this.video) return;
      if (this.video.paused || this.video.ended) {
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
        return;
      }

      const bundle = audioNodesMap.get(this.video);
      if (!bundle || bundle.audioCtx.state !== "running") return;

      const rect = this.canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const scaleDown = Math.min(1, 480 / rect.width);
      const w = Math.max(200, Math.floor(rect.width * scaleDown));
      const h = Math.max(70, Math.floor(rect.height * scaleDown));
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
        this.outImageData = this.ctx.createImageData(w, h);
        this.colTopY = new Int32Array(w);
        this.cachedClean = null;
      }

      this.computeSpectrum(bundle);

      const baseLine = h - 1;
      const maxH = h * 0.92;

      // Crisp White style OR CORS fallback
      const isGlassStyle = settings.style === "glass" || settings.style === "glass_raw";
      const useGlass = isGlassStyle && this.sampleVideoGlassBuffers(w, h);
      if (!useGlass) {
        this.ctx.clearRect(0, 0, w, h);
        const step = w / BAR_COUNT;
        const barW = Math.max(1.5, step * 1.22);
        this.ctx.fillStyle = isGlassStyle ? "rgba(255, 255, 255, 0.28)" : "rgba(255, 255, 255, 0.94)";
        for (let i = 0; i < BAR_COUNT; i++) {
          const bh = Math.max(1.5, this.smoothed[i] * maxH);
          const x = i * step - (barW - step) / 2;
          this.ctx.fillRect(x, baseLine - bh, barW, bh);
        }
        return;
      }

      const colTop = this.colTopY;
      for (let x = 0; x < w; x++) {
        const barIdx = Math.min(BAR_COUNT - 1, ((x * BAR_COUNT) / w) | 0);
        const bh = Math.max(2, (this.smoothed[barIdx] * maxH) | 0);
        colTop[x] = Math.max(0, baseLine - bh);
      }

      const srcClean = this.cachedClean;
      const srcRef = this.cachedRef;
      const dst = this.outImageData.data;
      dst.fill(0);

      const ringThickness = Math.max(9, (h * 0.085) | 0);
      const invRing = 1.0 / ringThickness;
      const maxPull = ringThickness * 1.45;
      const maxAber = Number(settings.aberration ?? 4.5);

      for (let x = 0; x < w; x++) {
        const topY = colTop[x];
        const topL = x > 0 ? colTop[x - 1] : topY;
        const topR = x < w - 1 ? colTop[x + 1] : topY;
        const isSideRim = Math.abs((topR - topL) * 0.5) > 3;

        for (let y = topY; y <= baseLine; y++) {
          const dTop = y - topY;
          const dLeft = y < topL ? 0 : ringThickness;
          const dRight = y < topR ? 0 : ringThickness;
          const distFromEdge = Math.min(dTop, dLeft, dRight);
          const destIdx = (y * w + x) << 2;

          if (distFromEdge >= ringThickness && !isSideRim) {
            dst[destIdx] = srcClean[destIdx];
            dst[destIdx + 1] = srcClean[destIdx + 1];
            dst[destIdx + 2] = srcClean[destIdx + 2];
            dst[destIdx + 3] = 248;
            continue;
          }

          const ratio = Math.max(0, Math.min(1, 1.0 - distFromEdge * invRing));
          const r2 = ratio * ratio;
          const r4 = r2 * r2;
          const compressed = r4 * Math.sqrt(ratio);

          const pullY = compressed * maxPull;
          const pullX = (y < topL ? 1 : y < topR ? -1 : 0) * compressed * 8.0;
          const aber = maxAber * r4;

          const gx = Math.max(0, Math.min(w - 1, (x + pullX + 0.5) | 0));
          const gy = Math.max(0, Math.min(h - 1, (y + pullY + 0.5) | 0));
          const rx = Math.max(0, Math.min(w - 1, (x + pullX - aber + 0.5) | 0));
          const ry = Math.max(0, Math.min(h - 1, (y + pullY + aber * 0.5 + 0.5) | 0));
          const bx = Math.max(0, Math.min(w - 1, (x + pullX + aber + 0.5) | 0));
          const by = Math.max(0, Math.min(h - 1, (y + pullY - aber * 0.5 + 0.5) | 0));

          const iR = (ry * w + rx) << 2;
          const iG = (gy * w + gx) << 2;
          const iB = (by * w + bx) << 2;

          const t = r2 * (3 - 2 * ratio);
          const caustic = settings.style === "glass_raw" ? 0 : this.isBrightBg ? -r4 * 22 : r4 * 28;

          const rVal = srcClean[destIdx] + (srcRef[iR] - srcClean[destIdx]) * t + caustic;
          const gVal = srcClean[destIdx + 1] + (srcRef[iG + 1] - srcClean[destIdx + 1]) * t + caustic;
          const bVal = srcClean[destIdx + 2] + (srcRef[iB + 2] - srcClean[destIdx + 2]) * t + caustic * 1.1;

          dst[destIdx] = rVal < 0 ? 0 : rVal > 255 ? 255 : rVal;
          dst[destIdx + 1] = gVal < 0 ? 0 : gVal > 255 ? 255 : gVal;
          dst[destIdx + 2] = bVal < 0 ? 0 : bVal > 255 ? 255 : bVal;
          dst[destIdx + 3] = 252;
        }
      }

      this.ctx.putImageData(this.outImageData, 0, 0);
    }
  }

  const vis = new YouTubeLiquidVisualizer();

  // Load saved settings
  if (typeof chrome !== "undefined" && chrome.storage?.sync) {
    chrome.storage.sync.get(DEFAULT_SETTINGS, (res) => {
      settings = { ...DEFAULT_SETTINGS, ...res };
      vis.applyCanvasStyle();
    });
    chrome.storage.onChanged.addListener((changes) => {
      for (const [k, { newValue }] of Object.entries(changes)) {
        if (k in settings) settings[k] = newValue;
      }
      vis.applyCanvasStyle();
    });
  }

  // Keyboard shortcut: Shift + V toggles visualizer
  window.addEventListener("keydown", (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || document.activeElement?.isContentEditable) return;
    if (e.shiftKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === "v") {
      settings.enabled = !settings.enabled;
      vis.applyCanvasStyle();
      chrome.storage?.sync?.set({ enabled: settings.enabled });
    }
  });

  // Watch YouTube SPA navigation & dynamic player mounts
  const tryAttach = () => vis.attach();
  window.addEventListener("yt-navigate-finish", () => setTimeout(tryAttach, 350));
  const observer = new MutationObserver(() => {
    if (!vis.canvas || !document.contains(vis.canvas)) {
      tryAttach();
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  setTimeout(tryAttach, 600);
})();
