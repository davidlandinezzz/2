'use strict';

const WebSocket = require('ws');
const config = require('../config');
const log = require('../log');
const { SttError } = require('./errors');

const BASE_PARAMS = {
  model: 'nova-3',
  language: 'es',
  smart_format: 'true',
  punctuate: 'true',
};

const FILE_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_QUEUE_BYTES = 8 * 1024 * 1024;

function isConfigured() {
  return Boolean(config.stt.deepgramKey);
}

function mapHttpError(status) {
  if (status === 401 || status === 403) return new SttError('stt_auth', 'Deepgram rechazó la clave (DEEPGRAM_API_KEY).', 502);
  if (status === 402) return new SttError('stt_quota', 'La cuenta de Deepgram no tiene saldo disponible.', 502);
  if (status === 400 || status === 415) return new SttError('stt_format', 'Deepgram no pudo leer el audio: formato no soportado o archivo dañado.', 422);
  if (status === 413) return new SttError('stt_too_large', 'El archivo es demasiado grande para Deepgram.', 413);
  if (status === 429) return new SttError('stt_rate_limit', 'Límite de uso de Deepgram alcanzado. Intenta en un momento.', 503);
  return new SttError('stt_unavailable', `Deepgram no está disponible (${status}). Intenta de nuevo.`, 503);
}

function speakerLabel(n) {
  return `Hablante ${Number(n) + 1}`;
}

function buildFileTranscript(json, diarize) {
  const results = json && json.results;
  if (diarize && results && Array.isArray(results.utterances) && results.utterances.length) {
    const speakers = new Set(results.utterances.map((u) => u.speaker));
    if (speakers.size > 1) {
      const lines = [];
      let current = null;
      for (const u of results.utterances) {
        const text = String(u.transcript || '').trim();
        if (!text) continue;
        if (current && current.speaker === u.speaker) current.text += ' ' + text;
        else {
          current = { speaker: u.speaker, text };
          lines.push(current);
        }
      }
      return lines.map((l) => `${speakerLabel(l.speaker)}: ${l.text}`).join('\n\n');
    }
  }
  const alt = results && results.channels && results.channels[0] && results.channels[0].alternatives && results.channels[0].alternatives[0];
  if (!alt) return '';
  const para = alt.paragraphs && typeof alt.paragraphs.transcript === 'string' ? alt.paragraphs.transcript : '';
  return String(para || alt.transcript || '').trim();
}

async function transcribeFile({ buffer, mimetype, diarize }) {
  const params = new URLSearchParams(BASE_PARAMS);
  if (diarize) {
    params.set('diarize', 'true');
    params.set('utterances', 'true');
  }
  let res;
  try {
    res = await fetch(`https://api.deepgram.com/v1/listen?${params}`, {
      method: 'POST',
      headers: {
        Authorization: `Token ${config.stt.deepgramKey}`,
        'Content-Type': mimetype || 'application/octet-stream',
      },
      body: buffer,
      signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
    });
  } catch (err) {
    const timeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    throw new SttError(
      timeout ? 'stt_timeout' : 'stt_network',
      timeout ? 'La transcripción tardó demasiado. Intenta con un archivo más corto.' : 'No se pudo contactar a Deepgram.',
      504
    );
  }
  if (!res.ok) {
    log.warn('deepgram_file_error', { status: res.status });
    try {
      await res.arrayBuffer();
    } catch {
      /* descartar cuerpo */
    }
    throw mapHttpError(res.status);
  }
  const json = await res.json();
  const duration = json && json.metadata && json.metadata.duration;
  return { text: buildFileTranscript(json, diarize), duration: typeof duration === 'number' ? duration : null };
}

function dominantSpeaker(words) {
  if (!Array.isArray(words) || !words.length) return null;
  const counts = new Map();
  for (const w of words) {
    if (typeof w.speaker !== 'number') continue;
    counts.set(w.speaker, (counts.get(w.speaker) || 0) + 1);
  }
  let best = null;
  let bestN = 0;
  for (const [s, n] of counts) if (n > bestN) {
    best = s;
    bestN = n;
  }
  return best;
}

/**
 * Sesión de streaming con Deepgram.
 * @param {{mode: 'container'|'pcm', sampleRate?: number, diarize?: boolean}} opts
 * @param {{onOpen, onTranscript, onError, onClose}} cb
 *   onClose({finished, fatal, code}) — finished=true tras CloseStream.
 */
function createLiveSession(opts, cb) {
  const params = new URLSearchParams({
    ...BASE_PARAMS,
    interim_results: 'true',
    endpointing: '300',
  });
  if (opts.diarize) params.set('diarize', 'true');
  if (opts.mode === 'pcm') {
    params.set('encoding', 'linear16');
    params.set('sample_rate', String(opts.sampleRate || 16000));
    params.set('channels', '1');
  }

  const dg = new WebSocket(`wss://api.deepgram.com/v1/listen?${params}`, {
    headers: { Authorization: `Token ${config.stt.deepgramKey}` },
    handshakeTimeout: 10000,
  });

  let open = false;
  let finishing = false;
  let closed = false;
  let lastSend = Date.now();
  let keepAlive = null;
  let finishTimer = null;
  let queue = [];
  let queuedBytes = 0;

  function finalize(info) {
    if (closed) return;
    closed = true;
    clearInterval(keepAlive);
    clearTimeout(finishTimer);
    queue = [];
    try {
      cb.onClose(info);
    } catch (err) {
      log.error('live_on_close_failed', { reason: err && err.name });
    }
  }

  function sendCloseStream() {
    try {
      dg.send(JSON.stringify({ type: 'CloseStream' }));
    } catch {
      /* el cierre se maneja abajo */
    }
    finishTimer = setTimeout(() => {
      try {
        dg.terminate();
      } catch {
        /* ignore */
      }
      finalize({ finished: true, fatal: false, code: 1000 });
    }, 8000);
  }

  dg.on('open', () => {
    open = true;
    for (const chunk of queue) dg.send(chunk);
    queue = [];
    queuedBytes = 0;
    lastSend = Date.now();
    keepAlive = setInterval(() => {
      if (dg.readyState === WebSocket.OPEN && Date.now() - lastSend > 4000) {
        try {
          dg.send(JSON.stringify({ type: 'KeepAlive' }));
          lastSend = Date.now();
        } catch {
          /* ignore */
        }
      }
    }, 4000);
    if (finishing) sendCloseStream();
    else cb.onOpen();
  });

  dg.on('message', (data, isBinary) => {
    if (isBinary) return;
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (msg.type !== 'Results') return;
    const alt = msg.channel && msg.channel.alternatives && msg.channel.alternatives[0];
    const text = String((alt && alt.transcript) || '').trim();
    if (!text && !msg.is_final) return;
    cb.onTranscript({
      text,
      is_final: Boolean(msg.is_final),
      speech_final: Boolean(msg.speech_final),
      speaker: opts.diarize ? dominantSpeaker(alt && alt.words) : null,
    });
  });

  dg.on('unexpected-response', (req, res) => {
    const status = res.statusCode;
    res.resume();
    const err = mapHttpError(status);
    log.warn('deepgram_live_rejected', { status });
    cb.onError(err.code, err.message);
    try {
      req.destroy();
    } catch {
      /* ignore */
    }
    finalize({ finished: false, fatal: status === 401 || status === 402 || status === 403, code: status });
  });

  dg.on('error', (err) => {
    log.warn('deepgram_live_error', { reason: err && err.code });
  });

  dg.on('close', (code) => {
    if (code === 1008) {
      cb.onError('stt_format', 'Deepgram no pudo decodificar el audio en vivo.');
      finalize({ finished: false, fatal: false, code: 4415 });
      return;
    }
    finalize({ finished: finishing, fatal: false, code });
  });

  return {
    send(chunk) {
      if (closed || finishing) return;
      if (open && dg.readyState === WebSocket.OPEN) {
        dg.send(chunk);
        lastSend = Date.now();
      } else if (queuedBytes + chunk.length <= MAX_QUEUE_BYTES) {
        queue.push(chunk);
        queuedBytes += chunk.length;
      }
    },
    finish() {
      if (closed || finishing) return;
      finishing = true;
      if (open) sendCloseStream();
      // Si aún no abre, el evento 'open' enviará la cola y luego CloseStream.
    },
    abort() {
      if (closed) return;
      try {
        if (dg.readyState === WebSocket.OPEN) dg.send(JSON.stringify({ type: 'CloseStream' }));
        dg.close();
      } catch {
        try {
          dg.terminate();
        } catch {
          /* ignore */
        }
      }
      finalize({ finished: false, fatal: false, code: 1000, aborted: true });
    },
  };
}

module.exports = {
  name: 'deepgram',
  supportsLive: true,
  isConfigured,
  transcribeFile,
  createLiveSession,
  _test: { buildFileTranscript, dominantSpeaker },
};
