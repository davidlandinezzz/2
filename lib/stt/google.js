'use strict';

/*
 * Google Cloud Speech-to-Text (REST v1p1beta1, API key).
 * Alternativa para transcribir ARCHIVOS. El streaming en vivo de Google requiere
 * gRPC con cuenta de servicio, por lo que con este proveedor la app graba
 * localmente y transcribe el audio completo al detener.
 * Límite del envío en línea (inline) de Google: 10 MB por solicitud.
 */

const config = require('../config');
const log = require('../log');
const { SttError } = require('./errors');

const BASE = 'https://speech.googleapis.com/v1p1beta1';
const INLINE_LIMIT = 10 * 1024 * 1024;
const POLL_MS = 2500;
const MAX_WAIT_MS = 15 * 60 * 1000;

function isConfigured() {
  return Boolean(config.stt.googleKey);
}

function encodingFor(ext, mimetype) {
  const e = (ext || '').toLowerCase();
  const m = (mimetype || '').toLowerCase();
  if (e === 'webm' || m.includes('webm')) return { encoding: 'WEBM_OPUS', sampleRateHertz: 48000 };
  if (e === 'ogg' || m.includes('ogg')) return { encoding: 'OGG_OPUS', sampleRateHertz: 48000 };
  if (e === 'wav' || m.includes('wav')) return {}; // el encabezado WAV define codificación y frecuencia
  if (e === 'mp3' || m.includes('mpeg')) return { encoding: 'MP3', sampleRateHertz: 44100 };
  return null;
}

async function gfetch(url, init) {
  let res;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(120000) });
  } catch {
    throw new SttError('stt_network', 'No se pudo contactar a Google Speech-to-Text.', 504);
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    log.warn('google_stt_error', { status: res.status });
    if (res.status === 400) throw new SttError('stt_format', 'Google no pudo procesar el audio (formato o frecuencia no compatibles).', 422);
    if (res.status === 401 || res.status === 403) throw new SttError('stt_auth', 'Google rechazó la clave (GOOGLE_STT_API_KEY) o la API no está habilitada.', 502);
    if (res.status === 429) throw new SttError('stt_rate_limit', 'Límite de uso de Google alcanzado. Intenta en un momento.', 503);
    throw new SttError('stt_unavailable', `Google Speech-to-Text no está disponible (${res.status}).`, 503);
  }
  return data || {};
}

async function transcribeFile({ buffer, mimetype, ext }) {
  const enc = encodingFor(ext, mimetype);
  if (!enc) {
    throw new SttError(
      'stt_format',
      'Google Speech-to-Text no admite m4a/aac. Convierte el audio a wav, mp3, ogg o webm, o usa Deepgram (STT_PROVIDER=deepgram).',
      415
    );
  }
  if (buffer.length > INLINE_LIMIT) {
    throw new SttError('stt_too_large', 'Con Google, el archivo debe pesar menos de 10 MB. Usa Deepgram para archivos grandes.', 413);
  }
  const key = encodeURIComponent(config.stt.googleKey);
  const body = {
    config: {
      ...enc,
      languageCode: 'es-US',
      alternativeLanguageCodes: ['es-MX', 'es-CO', 'es-AR'],
      enableAutomaticPunctuation: true,
      audioChannelCount: 1,
    },
    audio: { content: buffer.toString('base64') },
  };
  const op = await gfetch(`${BASE}/speech:longrunningrecognize?key=${key}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!op.name) throw new SttError('stt_unavailable', 'Google no inició la transcripción.', 502);

  const started = Date.now();
  for (;;) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    const status = await gfetch(`${BASE}/operations/${encodeURIComponent(op.name)}?key=${key}`, { method: 'GET' });
    if (status.done) {
      if (status.error) throw new SttError('stt_format', 'Google no pudo transcribir el audio.', 422);
      const results = (status.response && status.response.results) || [];
      const text = results
        .map((r) => (r.alternatives && r.alternatives[0] && r.alternatives[0].transcript) || '')
        .map((t) => t.trim())
        .filter(Boolean)
        .join(' ');
      return { text, duration: null };
    }
    if (Date.now() - started > MAX_WAIT_MS) {
      throw new SttError('stt_timeout', 'Google tardó demasiado en transcribir.', 504);
    }
  }
}

module.exports = {
  name: 'google',
  supportsLive: false,
  isConfigured,
  transcribeFile,
  createLiveSession() {
    throw new SttError('live_not_supported', 'El proveedor Google no admite transcripción en vivo.', 501);
  },
};
