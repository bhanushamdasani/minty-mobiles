(function (global) {
  'use strict';

  function normalizeDigits(val) {
    return String(val || '').replace(/\D/g, '');
  }

  function luhnCheck(imei15) {
    const clean = normalizeDigits(imei15);
    if (!/^\d{15}$/.test(clean)) return false;
    let sum = 0;
    for (let i = 0; i < 15; i++) {
      let d = clean.charCodeAt(i) - 48;
      if (i % 2 === 1) {
        d *= 2;
        if (d > 9) d -= 9;
      }
      sum += d;
    }
    return sum % 10 === 0;
  }

  function classifyScannedCode(rawValue) {
    const raw = String(rawValue || '').trim();
    const digits = normalizeDigits(raw);
    if (/^\d{15}$/.test(raw) || (/^\d{15}$/.test(digits) && raw.length <= 18)) {
      if (luhnCheck(digits)) return { kind: 'IMEI', imei: digits, valid: true };
      return { kind: 'INVALID_LUHN', raw, digits, valid: false, reason: 'Failed 15-digit Luhn checksum' };
    }
    if (/^\d{30,34}$/.test(digits)) {
      return { kind: 'EID', value: digits, valid: false, reason: 'EID ignored (not IMEI)' };
    }
    const cleanUpper = raw.replace(/[^0-9A-Za-z]/g, '').toUpperCase();
    if (/^[0-9A-F]{14}$/.test(cleanUpper)) {
      return { kind: 'MEID', value: cleanUpper, valid: false, reason: 'MEID ignored (not IMEI)' };
    }
    if (/^[A-Z0-9]{8,14}$/.test(cleanUpper) && /[A-Z]/.test(cleanUpper)) {
      return { kind: 'SERIAL', value: cleanUpper, valid: false, reason: 'Serial ignored (not IMEI)' };
    }
    return { kind: 'INVALID', raw, valid: false, reason: 'Expected 15-digit IMEI' };
  }

  function extractImeisFromText(text) {
    const found = [];
    const seen = new Set();
    const cleaned = String(text || '').replace(/IMEI\s*[12]?\s*[:#\-]?/gi, ' ');
    const matches = cleaned.match(/\b\d{15}\b|\b\d[\d\s-]{13,18}\d\b/g) || [];
    for (const m of matches) {
      const d = normalizeDigits(m);
      if (d.length === 15 && luhnCheck(d) && !seen.has(d)) {
        seen.add(d);
        found.push(d);
      }
    }
    return found;
  }

  function formatInr(paise) {
    const num = Number(paise || 0) / 100;
    const sign = num < 0 ? '-' : '';
    const abs = Math.abs(num);
    return `${sign}₹${abs.toLocaleString('en-IN', {
      minimumFractionDigits: abs % 1 === 0 ? 0 : 2,
      maximumFractionDigits: 2
    })}`;
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function renderQrSvg(container, text, cellSize = 5) {
    if (!container || typeof global.qrcode !== 'function') return;
    const qr = global.qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    container.innerHTML = qr.createSvgTag({ cellSize, margin: 2 });
  }

  function uuid() {
    if (global.crypto && typeof global.crypto.randomUUID === 'function') {
      return global.crypto.randomUUID();
    }
    return 'scn_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  }

  // Audio feedback without external audio files
  let audioCtx = null;
  function playFeedback(type = 'success') {
    try {
      if (navigator.vibrate) {
        if (type === 'success') navigator.vibrate(65);
        else if (type === 'duplicate') navigator.vibrate([50, 50, 50]);
        else navigator.vibrate([120, 60, 120]);
      }
      const Ctx = global.AudioContext || global.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended') audioCtx.resume();

      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      const now = audioCtx.currentTime;

      if (type === 'success') {
        osc.type = 'sine';
        osc.frequency.setValueAtTime(880, now);
        osc.frequency.setValueAtTime(1180, now + 0.06);
        gain.gain.setValueAtTime(0.16, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
        osc.start(now);
        osc.stop(now + 0.17);
      } else {
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(type === 'duplicate' ? 440 : 240, now);
        gain.gain.setValueAtTime(0.18, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.24);
        osc.start(now);
        osc.stop(now + 0.25);
      }
    } catch {}
  }

  // IndexedDB Offline Scan Queue
  const OfflineScanQueue = {
    DB_NAME: 'minty_scanner_queue',
    STORE: 'pending_scans',
    open() {
      return new Promise((resolve, reject) => {
        const req = indexedDB.open(this.DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(this.STORE)) {
            db.createObjectStore(this.STORE, { keyPath: 'scan_id' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    },
    async add(item) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(this.STORE, 'readwrite');
        tx.objectStore(this.STORE).put(item);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
    async getAll() {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(this.STORE, 'readonly');
        const req = tx.objectStore(this.STORE).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
    },
    async remove(scanId) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(this.STORE, 'readwrite');
        tx.objectStore(this.STORE).delete(scanId);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }
  };

  /**
   * High-speed IMEI Barcode Camera Engine
   * Uses native BarcodeDetector when available (Chrome Android) or bundled ZXing Code-128 decoder.
   * Supports cropped ROI scanning, frame throttling, dual-IMEI capture, torch, camera switch, wake lock.
   */
  class ImeiCameraEngine {
    constructor(options) {
      this.videoEl = options.videoEl;
      this.onImeiDetected = options.onImeiDetected;
      this.onStatus = options.onStatus || (() => {});
      this.onError = options.onError || (() => {});

      this.stream = null;
      this.running = false;
      this.timerId = null;
      this.wakeLock = null;
      this.devices = [];
      this.deviceIdx = 0;
      this.torchOn = false;
      this.recentMap = new Map();
      this.pendingPairBuffer = []; // collects two IMEIs seen in the same *#06# pass

      this.canvas = document.createElement('canvas');
      this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });

      this.nativeDetector = null;
      if ('BarcodeDetector' in global) {
        try {
          this.nativeDetector = new global.BarcodeDetector({ formats: ['code_128', 'ean_13'] });
        } catch {
          this.nativeDetector = null;
        }
      }

      this.zxingReader = null;
      if (global.ZXing && global.ZXing.MultiFormatReader) {
        const hints = new Map();
        hints.set(global.ZXing.DecodeHintType.POSSIBLE_FORMATS, [
          global.ZXing.BarcodeFormat.CODE_128,
          global.ZXing.BarcodeFormat.EAN_13
        ]);
        hints.set(global.ZXing.DecodeHintType.TRY_HARDER, true);
        this.zxingReader = new global.ZXing.MultiFormatReader();
        this.zxingReader.setHints(hints);
      }
    }

    async start() {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('Camera API unavailable. Ensure you opened the secure HTTPS URL and trusted the shop certificate.');
      }

      await this.stop();
      this.running = true;

      const constraints = {
        audio: false,
        video: this.devices.length > 0 && this.devices[this.deviceIdx]
          ? { deviceId: { exact: this.devices[this.deviceIdx].deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
          : { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }
      };

      this.stream = await navigator.mediaDevices.getUserMedia(constraints);
      this.videoEl.srcObject = this.stream;
      await this.videoEl.play();

      // Enumerate cameras after permission granted
      try {
        const all = await navigator.mediaDevices.enumerateDevices();
        const vids = all.filter(d => d.kind === 'videoinput');
        if (vids.length > 0) {
          this.devices = vids;
          const activeTrack = this.stream.getVideoTracks()[0];
          const curId = activeTrack && activeTrack.getSettings().deviceId;
          const foundIdx = vids.findIndex(v => v.deviceId === curId);
          if (foundIdx >= 0) this.deviceIdx = foundIdx;
        }
      } catch {}

      // Enable continuous autofocus if supported
      try {
        const track = this.stream.getVideoTracks()[0];
        const caps = track.getCapabilities ? track.getCapabilities() : {};
        if (caps.focusMode && caps.focusMode.includes('continuous')) {
          await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
        }
      } catch {}

      // Screen Wake Lock while scanning
      if ('wakeLock' in navigator) {
        try {
          this.wakeLock = await navigator.wakeLock.request('screen');
        } catch {}
      }

      this.onStatus({
        active: true,
        engine: this.nativeDetector ? 'BarcodeDetector (Code 128)' : 'ZXing (Code 128)',
        cameras: this.devices.length
      });

      this.scheduleNextFrame();
    }

    scheduleNextFrame() {
      if (!this.running) return;
      this.timerId = setTimeout(() => this.scanFrame(), 150);
    }

    async scanFrame() {
      if (!this.running || !this.videoEl || this.videoEl.readyState < 2) {
        this.scheduleNextFrame();
        return;
      }

      try {
        const vw = this.videoEl.videoWidth;
        const vh = this.videoEl.videoHeight;
        if (!vw || !vh) {
          this.scheduleNextFrame();
          return;
        }

        // Crop center 84% width x 52% height for faster decoding & fewer background false reads
        const cropW = Math.floor(vw * 0.84);
        const cropH = Math.floor(vh * 0.52);
        const sx = Math.floor((vw - cropW) / 2);
        const sy = Math.floor((vh - cropH) / 2);

        this.canvas.width = cropW;
        this.canvas.height = cropH;
        this.ctx.drawImage(this.videoEl, sx, sy, cropW, cropH, 0, 0, cropW, cropH);

        const rawCodes = [];

        if (this.nativeDetector) {
          const detected = await this.nativeDetector.detect(this.canvas);
          for (const d of detected) {
            if (d.rawValue) rawCodes.push({ value: d.rawValue, format: d.format || 'CODE_128' });
          }
        } else if (this.zxingReader && global.ZXing) {
          try {
            const imgData = this.ctx.getImageData(0, 0, cropW, cropH);
            const lum = new global.ZXing.RGBLuminanceSource(imgData.data, cropW, cropH);
            const bin = new global.ZXing.BinaryBitmap(new global.ZXing.HybridBinarizer(lum));
            const res = this.zxingReader.decode(bin);
            if (res && res.getText()) {
              rawCodes.push({ value: res.getText(), format: 'CODE_128' });
            }
          } catch {}
        }

        if (rawCodes.length > 0) {
          this.handleDecodedBatch(rawCodes);
        }
      } catch (err) {
        // Non-fatal frame error
      }

      this.scheduleNextFrame();
    }

    handleDecodedBatch(rawCodes) {
      const now = Date.now();
      const validImeis = [];

      for (const item of rawCodes) {
        const cls = classifyScannedCode(item.value);
        if (cls.valid) {
          const lastSeen = this.recentMap.get(cls.imei) || 0;
          if (now - lastSeen > 1800) {
            this.recentMap.set(cls.imei, now);
            validImeis.push(cls.imei);
          }
        }
      }

      if (validImeis.length === 0) return;

      // Capture both IMEIs in one pass when *#06# displays dual barcodes
      const imei1 = validImeis[0];
      const imei2 = validImeis.length > 1 && validImeis[1] !== imei1 ? validImeis[1] : null;
      this.onImeiDetected({ imei1, imei2, symbology: rawCodes[0].format || 'CODE_128' });
    }

    async toggleTorch() {
      if (!this.stream) return false;
      const track = this.stream.getVideoTracks()[0];
      if (!track) return false;
      try {
        const caps = track.getCapabilities ? track.getCapabilities() : {};
        if (!caps.torch) throw new Error('Torch not supported on this camera');
        this.torchOn = !this.torchOn;
        await track.applyConstraints({ advanced: [{ torch: this.torchOn }] });
        return this.torchOn;
      } catch (err) {
        this.onError(err.message);
        return false;
      }
    }

    async switchCamera() {
      if (this.devices.length <= 1) return;
      this.deviceIdx = (this.deviceIdx + 1) % this.devices.length;
      await this.start();
    }

    async stop() {
      this.running = false;
      if (this.timerId) {
        clearTimeout(this.timerId);
        this.timerId = null;
      }
      if (this.stream) {
        for (const t of this.stream.getTracks()) {
          try { t.stop(); } catch {}
        }
        this.stream = null;
      }
      if (this.wakeLock) {
        try { await this.wakeLock.release(); } catch {}
        this.wakeLock = null;
      }
      this.torchOn = false;
      this.onStatus({ active: false });
    }
  }

  global.MintyClient = {
    normalizeDigits,
    luhnCheck,
    classifyScannedCode,
    extractImeisFromText,
    formatInr,
    escapeHtml,
    renderQrSvg,
    uuid,
    playFeedback,
    OfflineScanQueue,
    ImeiCameraEngine
  };
})(window);
