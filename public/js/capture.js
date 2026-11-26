/*
 * Captura de audio + transcripción en vivo por WebSocket (/live).
 *
 * Diseño:
 *  - Grabación "archivo": un MediaRecorder captura TODO el audio (para el
 *    reproductor local y para re-transcribir). Nunca se interrumpe por cortes
 *    de red.
 *  - Streaming en vivo:
 *      · "container": MediaRecorder WebM/Ogg en fragmentos de 250 ms
 *        (Chrome/Edge en Windows, Firefox, Safari reciente).
 *      · "pcm": PCM 16 kHz vía AudioWorklet cuando el navegador solo graba MP4
 *        (Safari en iPhone): Deepgram no decodifica MP4 fragmentado en vivo.
 *  - Reconexión automática con backoff. Mientras no hay conexión el audio se
 *    acumula y se envía al reconectar; en modo "container" se reinicia el
 *    grabador para que el nuevo stream empiece con un encabezado válido.
 *  - Al detener: se vacían los últimos fragmentos, se envía {type:'close'}
 *    (el servidor manda CloseStream al proveedor) y se esperan los últimos
 *    resultados finales antes de cerrar.
 */

const CONTAINER_TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/ogg'];
const ARCHIVE_TYPES = [...CONTAINER_TYPES, 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/aac'];
const FATAL_CODES = new Set([4001, 4002, 4003, 4004, 4010]);
const MAX_PENDING_BYTES = { container: 8 * 1024 * 1024, pcm: 16 * 1024 * 1024 };
const PCM_RATE = 16000;

export function pickMime(list) {
  if (typeof window.MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return '';
  for (const t of list) {
    try {
      if (MediaRecorder.isTypeSupported(t)) return t;
    } catch {
      /* siguiente */
    }
  }
  return '';
}

export function extForMime(m) {
  const s = String(m || '').toLowerCase();
  if (s.includes('webm')) return 'webm';
  if (s.includes('ogg')) return 'ogg';
  if (s.includes('wav')) return 'wav';
  if (s.includes('mp4') || s.includes('aac') || s.includes('m4a')) return 'm4a';
  return 'webm';
}

export class MicError extends Error {
  constructor(kind, cause) {
    super(kind);
    this.kind = kind;
    this.cause = cause;
  }
}

function mapMicError(err) {
  const name = err && err.name;
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') return 'denied';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') return 'notfound';
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') return 'busy';
  return 'unknown';
}

function sizeOf(data) {
  return data instanceof Blob ? data.size : data.byteLength || 0;
}

function stopRecorder(rec) {
  return new Promise((resolve) => {
    if (!rec || rec.state === 'inactive') return resolve();
    const done = () => resolve();
    rec.addEventListener('stop', done, { once: true });
    try {
      rec.stop();
    } catch {
      resolve();
    }
    setTimeout(resolve, 3000);
  });
}

/** Downsampler en hilo principal (respaldo si no hay AudioWorklet). */
class Downsampler {
  constructor(inRate, outRate, onChunk) {
    this.ratio = inRate / outRate;
    this.chunk = Math.round(outRate / 4);
    this.onChunk = onChunk;
    this.buf = new Int16Array(this.chunk);
    this.len = 0;
    this.acc = 0;
    this.n = 0;
    this.pos = 0;
  }
  push(f32) {
    for (let i = 0; i < f32.length; i++) {
      this.acc += f32[i];
      this.n++;
      this.pos += 1;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        let v = this.acc / this.n;
        this.acc = 0;
        this.n = 0;
        v = v > 1 ? 1 : v < -1 ? -1 : v;
        this.buf[this.len++] = v < 0 ? v * 0x8000 : v * 0x7fff;
        if (this.len === this.chunk) this.flush();
      }
    }
  }
  flush() {
    if (!this.len) return;
    const out = this.buf.slice(0, this.len);
    this.buf = new Int16Array(this.chunk);
    this.len = 0;
    this.onChunk(out.buffer);
  }
}

function encodeWav(chunks, rate) {
  const samples = chunks.reduce((n, c) => n + c.length, 0);
  const buffer = new ArrayBuffer(44 + samples * 2);
  const v = new DataView(buffer);
  const writeStr = (o, s) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  v.setUint32(4, 36 + samples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  writeStr(36, 'data');
  v.setUint32(40, samples * 2, true);
  let o = 44;
  for (const c of chunks) {
    for (let i = 0; i < c.length; i++, o += 2) v.setInt16(o, c[i], true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

export class CaptureSession {
  /**
   * @param {{live: boolean, diarize: boolean, on: object}} opts
   * on: state(state, detail), interim(text), final(text, speaker), level(0..1),
   *     tick(ms), notice(message, code), fatal(code, reason), interrupted(), unauthorized()
   */
  constructor({ live = true, diarize = true, on = {} } = {}) {
    this.live = live;
    this.diarize = diarize;
    this.on = on;
    this.hasMR = typeof window.MediaRecorder !== 'undefined';
    this.state = 'idle';
    this.ws = null;
    this.ready = false;
    this.pending = [];
    this.pendingBytes = 0;
    this.pendingOverflow = false;
    this.attempts = 0;
    this.streamGen = 0;
    this.everConnected = false;
    this.liveUsed = false;
    this.liveFailed = false;
    this.hadGaps = false;
    this.stopped = false;
    this.finishing = false;
    this._onOnline = () => {
      if (this.waitingOnline && !this.stopped) {
        this.waitingOnline = false;
        clearTimeout(this.reconnectTimer);
        this._connect();
      }
    };
    this._onVisible = () => {
      if (document.visibilityState === 'visible' && this.ctx && this.ctx.state !== 'running' && this.ctx.state !== 'closed') {
        this.ctx.resume().catch(() => {});
      }
    };
  }

  _emit(name, ...args) {
    const fn = this.on[name];
    if (typeof fn === 'function') {
      try {
        fn(...args);
      } catch (err) {
        console.error(err);
      }
    }
  }

  _setState(s, detail) {
    this.state = s;
    this._emit('state', s, detail);
  }

  elapsed() {
    return this.t0 ? performance.now() - this.t0 : 0;
  }

  async start() {
    if (!window.isSecureContext) throw new MicError('insecure');
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') throw new MicError('unsupported');
    if (!this.hasMR && !(window.AudioContext || window.webkitAudioContext)) throw new MicError('unsupported');

    this._setState('starting');
    // iOS: el AudioContext debe crearse dentro del gesto del usuario.
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) {
      try {
        this.ctx = new AC();
      } catch {
        this.ctx = null;
      }
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
    } catch (err) {
      this._cleanup();
      this._setState('idle');
      throw new MicError(mapMicError(err), err);
    }
    try {
      await this._setup();
    } catch (err) {
      this._cleanup();
      this._setState('idle');
      throw err instanceof MicError ? err : new MicError('unknown', err);
    }
  }

  async _setup() {
    if (this.ctx) {
      try {
        if (this.ctx.state !== 'running') await this.ctx.resume();
        this.source = this.ctx.createMediaStreamSource(this.stream);
        this.analyser = this.ctx.createAnalyser();
        this.analyser.fftSize = 1024;
        this.source.connect(this.analyser);
      } catch {
        try {
          this.ctx.close();
        } catch {
          /* ignore */
        }
        this.ctx = null;
      }
    }

    this.archiveMime = pickMime(ARCHIVE_TYPES);
    this.containerMime = pickMime(CONTAINER_TYPES);
    if (!this.live) this.streamMode = 'none';
    else if (this.containerMime) this.streamMode = 'container';
    else if (this.ctx) this.streamMode = 'pcm';
    else this.streamMode = 'none';

    if (this.streamMode === 'pcm' || !this.hasMR) {
      const ok = await this._startPcm();
      if (!ok) {
        if (!this.hasMR) throw new MicError('unsupported');
        this.streamMode = 'none';
      }
    }

    if (this.hasMR) {
      this.archiveChunks = [];
      this.archive = new MediaRecorder(this.stream, this.archiveMime ? { mimeType: this.archiveMime } : undefined);
      this.archive.ondataavailable = (e) => {
        if (e.data && e.data.size) this.archiveChunks.push(e.data);
      };
      this.archive.start(1000);
    }

    const track = this.stream.getAudioTracks()[0];
    if (track) {
      this._onTrackEnded = () => {
        if (!this.stopped) this._emit('interrupted');
      };
      track.addEventListener('ended', this._onTrackEnded);
    }
    window.addEventListener('online', this._onOnline);
    document.addEventListener('visibilitychange', this._onVisible);

    this.t0 = performance.now();
    this.tickTimer = setInterval(() => this._emit('tick', this.elapsed()), 250);
    this._emit('tick', 0);
    this._meter();

    if (this.streamMode === 'container') this._startStreamRecorder();
    if (this.streamMode === 'none') {
      if (this.live) this.liveFailed = true;
      this._setState('local');
    } else {
      this._connect();
    }
  }

  async _startPcm() {
    if (!this.ctx || !this.source) return false;
    if (!this.hasMR) this.pcmArchive = [];
    const onPcm = (buf) => {
      if (this.pcmArchive) this.pcmArchive.push(new Int16Array(buf.slice(0)));
      if (this.streamMode === 'pcm') this._sendAudio(buf);
    };
    const mute = this.ctx.createGain();
    mute.gain.value = 0;
    mute.connect(this.ctx.destination);

    if (this.ctx.audioWorklet && typeof window.AudioWorkletNode !== 'undefined') {
      try {
        await this.ctx.audioWorklet.addModule('/pcm-worklet.js');
        const node = new AudioWorkletNode(this.ctx, 'pcm-downsampler', {
          processorOptions: { targetRate: PCM_RATE },
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        });
        node.port.onmessage = (e) => {
          const d = e.data;
          if (d && d.flushed) {
            if (this._pcmFlushed) this._pcmFlushed();
            return;
          }
          if (d instanceof ArrayBuffer) onPcm(d);
        };
        this.source.connect(node);
        node.connect(mute);
        this.pcm = { kind: 'worklet', node, mute };
        return true;
      } catch {
        /* respaldo con ScriptProcessor */
      }
    }
    if (typeof this.ctx.createScriptProcessor === 'function') {
      const proc = this.ctx.createScriptProcessor(4096, 1, 1);
      const ds = new Downsampler(this.ctx.sampleRate, PCM_RATE, onPcm);
      proc.onaudioprocess = (e) => ds.push(e.inputBuffer.getChannelData(0));
      this.source.connect(proc);
      proc.connect(mute);
      this.pcm = { kind: 'script', node: proc, mute, ds };
      return true;
    }
    mute.disconnect();
    return false;
  }

  _flushPcm() {
    if (!this.pcm) return Promise.resolve();
    if (this.pcm.kind === 'script') {
      this.pcm.ds.flush();
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this._pcmFlushed = () => {
        this._pcmFlushed = null;
        resolve();
      };
      try {
        this.pcm.node.port.postMessage('flush');
      } catch {
        resolve();
      }
      setTimeout(resolve, 600);
    });
  }

  _startStreamRecorder() {
    const gen = ++this.streamGen;
    let rec;
    try {
      rec = new MediaRecorder(this.stream, { mimeType: this.containerMime });
    } catch {
      return;
    }
    rec.ondataavailable = (e) => {
      if (gen !== this.streamGen) return;
      if (e.data && e.data.size) this._sendAudio(e.data);
    };
    rec.start(250);
    this.streamRec = rec;
  }

  _restartStreamRecorder() {
    const old = this.streamRec;
    this.streamGen++;
    this.streamRec = null;
    if (old && old.state !== 'inactive') {
      try {
        old.stop();
      } catch {
        /* ignore */
      }
    }
    // Lo pendiente del stream anterior ya no sirve: el nuevo empieza con encabezado.
    this.pending = [];
    this.pendingBytes = 0;
    this.pendingOverflow = false;
    if (!this.stopped) this._startStreamRecorder();
  }

  _sendAudio(data) {
    if (this.ws && this.ready && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(data);
        return;
      } catch {
        /* se acumula abajo */
      }
    }
    const size = sizeOf(data);
    const max = MAX_PENDING_BYTES[this.streamMode] || MAX_PENDING_BYTES.pcm;
    if (this.streamMode === 'container') {
      // En contenedor no se pueden descartar fragmentos intermedios.
      if (this.pendingOverflow) return;
      if (this.pendingBytes + size > max) {
        this.pendingOverflow = true;
        this.hadGaps = true;
        return;
      }
    } else {
      while (this.pendingBytes + size > max && this.pending.length) {
        this.pendingBytes -= sizeOf(this.pending.shift());
        this.hadGaps = true;
      }
    }
    this.pending.push(data);
    this.pendingBytes += size;
  }

  _flushPending() {
    const ws = this.ws;
    while (this.pending.length && ws && ws.readyState === WebSocket.OPEN) {
      const d = this.pending.shift();
      this.pendingBytes -= sizeOf(d);
      ws.send(d);
    }
  }

  _connect() {
    if (this.stopped || this.streamMode === 'none') return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const params = new URLSearchParams({ mode: this.streamMode, diarize: this.diarize ? '1' : '0' });
    if (this.streamMode === 'pcm') params.set('sample_rate', String(PCM_RATE));
    let ws;
    try {
      ws = new WebSocket(`${proto}//${location.host}/live?${params}`);
    } catch {
      this._scheduleReconnect();
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.ready = false;
    this._setState(this.everConnected ? 'reconnecting' : 'connecting', { attempt: this.attempts });

    const connectTimer = setTimeout(() => {
      if (!this.ready) {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      }
    }, 12000);

    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      let m;
      try {
        m = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (m.type === 'ready') {
        clearTimeout(connectTimer);
        this.ready = true;
        this.everConnected = true;
        this.liveUsed = true;
        this.attempts = 0;
        this._flushPending();
        if (!this.stopped) this._setState('live');
      } else if (m.type === 'transcript') {
        if (m.is_final) this._emit('final', m.text || '', typeof m.speaker === 'number' ? m.speaker : null);
        else this._emit('interim', m.text || '');
      } else if (m.type === 'closed') {
        if (this._finishResolve) this._finishResolve();
      } else if (m.type === 'error') {
        this._emit('notice', m.message || 'Error en la transcripción en vivo.', m.code);
      }
    };

    ws.onerror = () => {
      /* 'close' llega a continuación */
    };

    ws.onclose = (ev) => {
      clearTimeout(connectTimer);
      if (this.ws === ws) {
        this.ws = null;
        this.ready = false;
      }
      this._emit('interim', '');
      if (this.finishing) {
        if (this._finishResolve) this._finishResolve();
        return;
      }
      if (this.stopped) return;

      if (ev.code === 4001) {
        this._goLocal();
        this._emit('unauthorized');
        return;
      }
      if (FATAL_CODES.has(ev.code)) {
        this._goLocal();
        this._emit('fatal', ev.code, ev.reason);
        return;
      }
      if (this.everConnected) this.hadGaps = true;
      if (ev.code === 4415 && this.streamMode === 'container' && this.ctx) {
        // El proveedor no decodificó el contenedor: cambiar a PCM.
        this._switchToPcm();
        return;
      }
      if (this.streamMode === 'container') this._restartStreamRecorder();
      this._scheduleReconnect();
    };
  }

  async _switchToPcm() {
    this.streamGen++;
    const old = this.streamRec;
    this.streamRec = null;
    if (old && old.state !== 'inactive') {
      try {
        old.stop();
      } catch {
        /* ignore */
      }
    }
    this.pending = [];
    this.pendingBytes = 0;
    this.streamMode = 'pcm';
    const ok = this.pcm ? true : await this._startPcm();
    if (!ok) {
      this._goLocal();
      this._emit('fatal', 4415, 'Formato no decodificable');
      return;
    }
    this._scheduleReconnect();
  }

  _goLocal() {
    this.liveFailed = true;
    this.streamGen++;
    if (this.streamRec && this.streamRec.state !== 'inactive') {
      try {
        this.streamRec.stop();
      } catch {
        /* ignore */
      }
    }
    this.streamRec = null;
    this.streamMode = 'none';
    this.pending = [];
    this.pendingBytes = 0;
    if (!this.stopped) this._setState('local');
  }

  _scheduleReconnect() {
    if (this.stopped) return;
    clearTimeout(this.reconnectTimer);
    this.attempts++;
    const delay = Math.min(15000, 500 * 2 ** Math.min(this.attempts, 5)) + Math.round(Math.random() * 400);
    this._setState('reconnecting', { attempt: this.attempts, delay });
    if (navigator.onLine === false) {
      this.waitingOnline = true;
      return;
    }
    this.reconnectTimer = setTimeout(() => this._connect(), delay);
  }

  _meter() {
    if (!this.analyser) return;
    const data = new Uint8Array(this.analyser.fftSize);
    let last = 0;
    const loop = (t) => {
      if (this.stopped || !this.analyser) return;
      this.raf = requestAnimationFrame(loop);
      if (t - last < 66) return;
      last = t;
      this.analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) {
        const v = (data[i] - 128) / 128;
        sum += v * v;
      }
      this._emit('level', Math.min(1, Math.sqrt(sum / data.length) * 4));
    };
    this.raf = requestAnimationFrame(loop);
  }

  /** Detiene la captura y devuelve el audio completo. */
  async stop() {
    if (this.result) return this.result;
    if (this._stopping) return this._stopping;
    this._stopping = (async () => {
      this.stopped = true;
      this._setState('stopping');
      clearTimeout(this.reconnectTimer);
      clearInterval(this.tickTimer);
      const durationMs = this.elapsed();

      // 1) Últimos fragmentos del stream en vivo.
      if (this.streamRec) await stopRecorder(this.streamRec);
      if (this.pcm && this.streamMode === 'pcm') await this._flushPcm();

      // 2) Cierre ordenado: CloseStream y espera de resultados finales.
      if (this.ws && this.ready && this.ws.readyState === WebSocket.OPEN) {
        this.finishing = true;
        const done = new Promise((r) => {
          this._finishResolve = r;
        });
        try {
          this.ws.send(JSON.stringify({ type: 'close' }));
        } catch {
          /* ignore */
        }
        await Promise.race([done, new Promise((r) => setTimeout(r, 7000))]);
        try {
          if (this.ws) this.ws.close(1000);
        } catch {
          /* ignore */
        }
      } else {
        if (this.ws) {
          try {
            this.ws.close();
          } catch {
            /* ignore */
          }
        }
        if (this.streamMode !== 'none' && (this.pending.length || !this.liveUsed)) this.hadGaps = true;
      }
      if (this.streamMode !== 'none' && !this.liveUsed) this.liveFailed = true;

      // 3) Audio completo.
      let blob = null;
      let mimeType = '';
      if (this.archive) {
        await stopRecorder(this.archive);
        mimeType = (this.archive.mimeType || this.archiveMime || 'audio/webm').split(';')[0];
        blob = new Blob(this.archiveChunks || [], { type: mimeType });
      } else if (this.pcmArchive) {
        if (this.pcm && this.streamMode !== 'pcm') await this._flushPcm();
        blob = encodeWav(this.pcmArchive, PCM_RATE);
        mimeType = 'audio/wav';
      }

      this._cleanup();
      this._setState('idle');
      this.result = {
        blob,
        mimeType,
        durationMs,
        hadGaps: this.hadGaps,
        liveUsed: this.liveUsed,
        liveFailed: this.liveFailed,
      };
      return this.result;
    })();
    return this._stopping;
  }

  _cleanup() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.tickTimer);
    if (this.raf) cancelAnimationFrame(this.raf);
    window.removeEventListener('online', this._onOnline);
    document.removeEventListener('visibilitychange', this._onVisible);
    if (this.stream) {
      for (const t of this.stream.getTracks()) {
        if (this._onTrackEnded) t.removeEventListener('ended', this._onTrackEnded);
        try {
          t.stop();
        } catch {
          /* ignore */
        }
      }
    }
    if (this.pcm) {
      try {
        this.pcm.node.disconnect();
        this.pcm.mute.disconnect();
        if (this.pcm.kind === 'worklet') this.pcm.node.port.onmessage = null;
        else this.pcm.node.onaudioprocess = null;
      } catch {
        /* ignore */
      }
    }
    if (this.source) {
      try {
        this.source.disconnect();
      } catch {
        /* ignore */
      }
    }
    if (this.ctx && this.ctx.state !== 'closed') this.ctx.close().catch(() => {});
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        /* ignore */
      }
    }
    this.analyser = null;
    this.stream = null;
  }
}
