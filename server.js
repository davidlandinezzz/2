'use strict';

const path = require('path');
const http = require('http');
const express = require('express');
const multer = require('multer');
const { WebSocketServer, WebSocket } = require('ws');

const config = require('./lib/config');
const log = require('./lib/log');

if (!config.appPassword || config.appPassword.length < 8) {
  console.error('[dross] APP_PASSWORD es obligatorio (mínimo 8 caracteres). Configúralo en .env y reinicia.');
  process.exit(1);
}

const auth = require('./lib/auth');
const stt = require('./lib/stt');
const llm = require('./lib/llm');
const sheets = require('./lib/sheets');
const { CDT_CATALOG } = require('./lib/cdt-catalog');
const { normalizeNote, FASES } = require('./lib/normalize');
const images = require('./lib/images');
const { mergeEnglish } = require('./lib/translate');

const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;
const AUDIO_EXTENSIONS = new Set(['m4a', 'mp3', 'wav', 'ogg', 'aac', 'webm']);
const EXT_MIME = {
  m4a: 'audio/mp4',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  aac: 'audio/aac',
  webm: 'audio/webm',
};

// Rutas estáticas accesibles sin sesión: solo lo necesario para la pantalla de
// acceso y para que el navegador pueda instalar la PWA. Sin datos clínicos.
const PUBLIC_FILES = new Set(['/login.html', '/login.js', '/styles.css', '/manifest.json', '/sw.js', '/favicon.ico', '/robots.txt']);
const PUBLIC_PREFIXES = ['/icons/'];

const app = express();
app.disable('x-powered-by');
if (config.trustProxy) app.set('trust proxy', config.trustProxy);

/* ── Encabezados de seguridad ─────────────────────────────────── */
function safeHost(req) {
  const host = String(req.headers.host || '');
  return /^[A-Za-z0-9.\-:[\]]{1,255}$/.test(host) ? host : '';
}

app.use((req, res, next) => {
  const host = safeHost(req);
  const wsSrc = host ? ` wss://${host}${req.secure ? '' : ` ws://${host}`}` : '';
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data: blob:",
      "media-src 'self' blob:",
      `connect-src 'self'${wsSrc}`,
      "worker-src 'self'",
      "manifest-src 'self'",
      "font-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; ')
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'microphone=(self), camera=(self), geolocation=(), payment=()');
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

/* ── Utilidades ───────────────────────────────────────────────── */
function sendError(res, status, code, message) {
  res.status(status).json({ error: code, message });
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) {
    const site = req.headers['sec-fetch-site'];
    return !site || site === 'same-origin' || site === 'none';
  }
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function requireAuth(req, res, next) {
  if (auth.sessionFromRequest(req)) return next();
  res.setHeader('Cache-Control', 'no-store');
  return sendError(res, 401, 'unauthorized', 'Tu sesión expiró o no es válida. Vuelve a iniciar sesión.');
}

function todayLocalISO() {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

/* ── API ──────────────────────────────────────────────────────── */
app.get('/healthz', (req, res) => res.json({ ok: true }));

app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET' && req.method !== 'HEAD' && !originAllowed(req)) {
    return sendError(res, 403, 'forbidden_origin', 'Origen no permitido.');
  }
  next();
});
app.use('/api', express.json({ limit: '1mb' }));

app.get('/api/session', (req, res) => {
  res.json({ authenticated: Boolean(auth.sessionFromRequest(req)) });
});

app.post('/api/login', (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const wait = auth.loginBlocked(ip);
  if (wait) {
    res.setHeader('Retry-After', String(wait));
    return sendError(res, 429, 'too_many_attempts', `Demasiados intentos. Espera ${Math.ceil(wait / 60)} min e inténtalo de nuevo.`);
  }
  const password = req.body && typeof req.body.password === 'string' ? req.body.password : '';
  if (!auth.checkPassword(password)) {
    auth.recordFailure(ip);
    log.warn('login_failed');
    return sendError(res, 401, 'invalid_password', 'Contraseña incorrecta.');
  }
  auth.clearFailures(ip);
  auth.issueSession(req, res);
  log.info('login_ok');
  res.status(204).end();
});

app.post('/api/logout', (req, res) => {
  auth.clearSession(req, res);
  res.status(204).end();
});

app.get('/api/config', requireAuth, (req, res) => {
  const p = stt.provider();
  res.json({
    version: config.version,
    commit: config.commit,
    stt: { provider: p.name, configured: p.isConfigured(), live: p.supportsLive && p.isConfigured() },
    llm: { provider: config.llm.provider, model: config.llm.model, configured: llm.isConfigured() },
    sheets: { configured: sheets.isConfigured() },
    limits: { maxUploadMB: MAX_UPLOAD_BYTES / (1024 * 1024), extensions: [...AUDIO_EXTENSIONS] },
    fases: FASES,
  });
});

app.get('/api/catalog', requireAuth, (req, res) => {
  res.json({ catalog: CDT_CATALOG });
});

/* Transcripción de archivo: audio solo en memoria, nunca en disco. */
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 5, fieldSize: 1024 },
  fileFilter(req, file, cb) {
    const ext = path.extname(file.originalname || '').slice(1).toLowerCase();
    if (AUDIO_EXTENSIONS.has(ext)) return cb(null, true);
    const err = new Error('unsupported');
    err.code = 'UNSUPPORTED_AUDIO';
    return cb(err);
  },
});

app.post(
  '/api/transcribe',
  requireAuth,
  (req, res, next) => {
    upload.single('audio')(req, res, (err) => {
      if (!err) return next();
      if (err.code === 'LIMIT_FILE_SIZE') return sendError(res, 413, 'file_too_large', 'El archivo supera el límite de 200 MB.');
      if (err.code === 'UNSUPPORTED_AUDIO') {
        return sendError(res, 415, 'unsupported_audio', 'Formato no admitido. Usa m4a, mp3, wav, ogg, aac o webm.');
      }
      return sendError(res, 400, 'upload_failed', 'No se pudo recibir el archivo. Intenta de nuevo.');
    });
  },
  async (req, res) => {
    const provider = stt.provider();
    if (!req.file || !req.file.buffer || !req.file.buffer.length) {
      return sendError(res, 400, 'no_file', 'No se recibió ningún archivo de audio.');
    }
    if (!provider.isConfigured()) {
      req.file.buffer = null;
      return sendError(res, 503, 'stt_not_configured', 'La transcripción no está configurada en el servidor (falta la clave del proveedor).');
    }
    const ext = path.extname(req.file.originalname || '').slice(1).toLowerCase();
    const mimetype = /^(audio|video)\//.test(req.file.mimetype || '') ? req.file.mimetype : EXT_MIME[ext];
    const bytes = req.file.size;
    const started = Date.now();
    try {
      const result = await provider.transcribeFile({
        buffer: req.file.buffer,
        mimetype,
        ext,
        diarize: req.body && req.body.diarize === '1',
      });
      log.info('transcribe_ok', { provider: provider.name, bytes, ms: Date.now() - started });
      if (!result.text || !result.text.trim()) {
        return sendError(res, 422, 'no_speech', 'No se detectó voz en el archivo. Verifica que el audio tenga sonido y esté en español.');
      }
      res.json({ text: result.text, duration: result.duration });
    } catch (err) {
      const status = err.status || 502;
      log.warn('transcribe_failed', { provider: provider.name, code: err.code, status });
      sendError(res, status, err.code || 'stt_error', err.message || 'No se pudo transcribir el audio.');
    } finally {
      if (req.file) req.file.buffer = null; // liberar el audio de la memoria cuanto antes
    }
  }
);

/*
 * Imágenes clínicas (multipart): solo en memoria, nunca en disco.
 * Campo "payload" = JSON con los datos; campos "imagen" = archivos.
 */
const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: images.MAX_IMAGE_BYTES, files: images.MAX_IMAGES, fields: 2, fieldSize: 2 * 1024 * 1024 },
});

function multipartPayload(req, res, next) {
  if (!req.is('multipart/form-data')) return next();
  imageUpload.array('imagen', images.MAX_IMAGES)(req, res, (err) => {
    if (err) {
      images.releaseFiles(req);
      if (err.code === 'LIMIT_FILE_SIZE') return sendError(res, 413, 'image_too_large', 'Una imagen supera 8 MB.');
      if (err.code === 'LIMIT_FILE_COUNT') return sendError(res, 413, 'too_many_images', `Máximo ${images.MAX_IMAGES} imágenes por nota.`);
      if (err.code === 'LIMIT_FIELD_VALUE') return sendError(res, 413, 'payload_too_large', 'La nota es demasiado larga.');
      return sendError(res, 400, 'upload_failed', 'No se pudieron recibir las imágenes. Intenta de nuevo.');
    }
    try {
      req.body = JSON.parse((req.body && req.body.payload) || '{}');
    } catch {
      images.releaseFiles(req);
      return sendError(res, 400, 'bad_payload', 'Los datos enviados no son válidos.');
    }
    next();
  });
}

let diagnosing = false;
app.get('/api/diagnostico', requireAuth, async (req, res) => {
  if (diagnosing) return sendError(res, 429, 'busy', 'Ya hay una prueba en curso. Espera unos segundos.');
  diagnosing = true;
  try {
    res.json({ version: config.version, commit: config.commit, llm: await llm.diagnose() });
  } catch (err) {
    log.warn('diagnose_failed', { code: err.code });
    sendError(res, 500, 'diagnose_failed', 'No se pudo completar la prueba.');
  } finally {
    diagnosing = false;
  }
});

app.post('/api/synthesize', requireAuth, multipartPayload, async (req, res) => {
  const body = req.body || {};
  const transcript = typeof body.transcripcion === 'string' ? body.transcripcion.trim() : '';
  try {
    if (!transcript) return sendError(res, 400, 'empty_transcript', 'La transcripción está vacía.');
    if (transcript.length > 200000) return sendError(res, 413, 'transcript_too_long', 'La transcripción es demasiado larga (máx. 200 000 caracteres).');
    const fechaConsulta = /^\d{4}-\d{2}-\d{2}$/.test(body.fecha_consulta || '') ? body.fecha_consulta : todayLocalISO();
    const files = images.validateImages(req.files);
    const meta = Array.isArray(body.imagenes) ? body.imagenes : [];
    const imgs = files.map((f, i) => {
      const m = meta[i] && typeof meta[i] === 'object' ? meta[i] : {};
      return {
        n: i + 1,
        tipo: String(m.tipo || 'Imagen').slice(0, 40),
        pieza: String(m.pieza || '').slice(0, 20),
        mime: f.mime,
        data: f.buffer.toString('base64'),
      };
    });
    const raw = await llm.synthesize({ transcript, fechaConsulta, images: imgs });
    const nota = normalizeNote(raw, { fechaConsulta, warn: true, imageCount: imgs.length });
    res.json({ nota });
  } catch (err) {
    log.warn('synthesize_failed', { code: err.code, status: err.status, items: (req.files || []).length });
    sendError(res, err.status || 502, err.code || 'llm_error', err.message || 'No se pudo generar la nota.');
  } finally {
    images.releaseFiles(req);
  }
});

app.post('/api/translate', requireAuth, async (req, res) => {
  const body = req.body || {};
  if (!body.nota || typeof body.nota !== 'object') return sendError(res, 400, 'no_note', 'Falta la nota a traducir.');
  try {
    const nota = normalizeNote(body.nota, { fechaConsulta: body.nota.fecha, warn: false });
    const tr = await llm.translate(nota);
    res.json({ nota: mergeEnglish(nota, tr) });
  } catch (err) {
    log.warn('translate_failed', { code: err.code, status: err.status });
    sendError(res, err.status || 502, err.code || 'llm_error', err.message || 'No se pudo traducir la nota.');
  }
});

app.post('/api/sheets', requireAuth, multipartPayload, async (req, res) => {
  const body = req.body || {};
  try {
    if (!body.nota || typeof body.nota !== 'object') return sendError(res, 400, 'no_note', 'Falta la nota a enviar.');
    if (!sheets.isConfigured()) {
      return sendError(res, 503, 'sheets_not_configured', 'Google Sheets no está configurado en el servidor (GOOGLE_SCRIPT_URL y SHEETS_TOKEN). La nota quedó guardada en este dispositivo.');
    }
    const nota = normalizeNote(body.nota, { fechaConsulta: body.nota.fecha, warn: false });
    nota.id = typeof body.nota.id === 'string' ? body.nota.id.slice(0, 64) : '';
    // Archivos nuevos: su nombre es "<id>.jpg"; los ya subidos traen su URL de Drive.
    const files = images.validateImages(req.files, { maxTotal: images.MAX_SHEETS_TOTAL_BYTES });
    const byId = new Map(files.map((f) => [f.name.replace(/\.[a-z]+$/i, ''), f]));
    const meta = (Array.isArray(body.imagenes) ? body.imagenes : []).slice(0, images.MAX_IMAGES);
    const list = meta.map((m, i) => {
      const id = String((m && m.id) || '').slice(0, 64);
      const f = byId.get(id);
      return {
        id,
        n: Number(m && m.n) || i + 1,
        tipo: String((m && m.tipo) || 'Imagen').slice(0, 40),
        tipo_en: String((m && m.tipo_en) || '').slice(0, 40),
        pieza: String((m && m.pieza) || '').slice(0, 20),
        url: typeof (m && m.url) === 'string' ? m.url : '',
        buffer: f ? f.buffer : null,
        mime: f ? f.mime : '',
      };
    });
    const langs = (Array.isArray(body.idiomas) ? body.idiomas : ['es']).filter((l) => l === 'es' || l === 'en');
    const en = body.en && typeof body.en === 'object' ? normalizeNote(body.en, { fechaConsulta: nota.fecha, warn: false }) : null;
    if (langs.includes('en') && !en) return sendError(res, 400, 'no_translation', 'Falta la versión en inglés de la nota.');
    const result = await sheets.appendNote(nota, list, { en, langs: langs.length ? langs : ['es'] });
    res.json({ ok: true, row: result.row, langs: result.langs, imagenes: result.imagenes });
  } catch (err) {
    sendError(res, err.status || 502, err.code || 'sheets_error', err.message || 'No se pudo enviar a Google Sheets.');
  } finally {
    images.releaseFiles(req);
  }
});

app.get('/api/sheets/test', requireAuth, async (req, res) => {
  try {
    res.json(await sheets.ping());
  } catch (err) {
    log.warn('sheets_ping_failed', { code: err.code });
    sendError(res, err.status || 502, err.code || 'sheets_error', err.message || 'No se pudo contactar a Google Sheets.');
  }
});

app.use('/api', (req, res) => sendError(res, 404, 'not_found', 'Ruta no encontrada.'));

// Errores de parseo JSON u otros en /api
// eslint-disable-next-line no-unused-vars
app.use('/api', (err, req, res, next) => {
  if (err && err.type === 'entity.too.large') return sendError(res, 413, 'payload_too_large', 'La solicitud es demasiado grande.');
  if (err && err.type === 'entity.parse.failed') return sendError(res, 400, 'bad_json', 'JSON no válido.');
  log.error('api_error', { reason: err && err.name });
  sendError(res, 500, 'internal', 'Error interno del servidor.');
});

/* ── Frontend (protegido salvo recursos públicos) ─────────────── */
function isPublicPath(p) {
  return PUBLIC_FILES.has(p) || PUBLIC_PREFIXES.some((pre) => p.startsWith(pre));
}

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (isPublicPath(req.path)) return next();
  if (auth.sessionFromRequest(req)) return next();
  res.setHeader('Cache-Control', 'no-store');
  const wantsPage = String(req.headers.accept || '').includes('text/html') || req.headers['sec-fetch-dest'] === 'document';
  if (wantsPage) return res.redirect(302, '/login.html');
  return res.status(401).end();
});

app.get(['/', '/index.html'], (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

app.get('/login.html', (req, res, next) => {
  if (auth.sessionFromRequest(req)) return res.redirect(302, '/');
  next();
});

app.use(
  express.static(PUBLIC_DIR, {
    index: false,
    setHeaders(res, filePath) {
      if (filePath.endsWith('sw.js')) {
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Service-Worker-Allowed', '/');
      } else if (filePath.includes(`${path.sep}icons${path.sep}`)) {
        res.setHeader('Cache-Control', 'public, max-age=604800');
      } else {
        res.setHeader('Cache-Control', 'no-cache');
      }
      if (filePath.endsWith('manifest.json')) res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    },
  })
);

app.use((req, res) => res.status(404).type('text/plain').send('No encontrado'));

/* ── WebSocket /live: transcripción en vivo ───────────────────── */
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });

const CLOSE = {
  UNAUTHORIZED: 4001,
  STT_NOT_CONFIGURED: 4002,
  FORBIDDEN_ORIGIN: 4003,
  LIVE_NOT_SUPPORTED: 4004,
  PROVIDER_FATAL: 4010,
  FORMAT: 4415,
  PROVIDER_LOST: 4502,
};
const MAX_SESSION_MS = 3 * 60 * 60 * 1000;

server.on('upgrade', (req, socket, head) => {
  let pathname = '';
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch {
    /* ignore */
  }
  if (pathname !== '/live') {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (!originAllowed(req)) return ws.close(CLOSE.FORBIDDEN_ORIGIN, 'Origen no permitido');
    if (!auth.sessionFromRequest(req)) return ws.close(CLOSE.UNAUTHORIZED, 'No autorizado');
    handleLive(ws, req);
  });
});

function handleLive(ws, req) {
  const url = new URL(req.url, 'http://localhost');
  const mode = url.searchParams.get('mode') === 'pcm' ? 'pcm' : 'container';
  const diarize = url.searchParams.get('diarize') === '1';
  const provider = stt.provider();
  const send = (obj) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  };

  if (!provider.isConfigured()) {
    send({ type: 'error', code: 'stt_not_configured', message: 'La transcripción no está configurada en el servidor.' });
    return ws.close(CLOSE.STT_NOT_CONFIGURED, 'STT no configurado');
  }
  if (!provider.supportsLive) {
    send({ type: 'error', code: 'live_not_supported', message: 'El proveedor actual no admite transcripción en vivo.' });
    return ws.close(CLOSE.LIVE_NOT_SUPPORTED, 'Sin streaming');
  }

  log.info('live_open', { provider: provider.name, mode });
  const started = Date.now();
  let alive = true;
  let session = null;

  session = provider.createLiveSession(
    { mode, sampleRate: 16000, diarize },
    {
      onOpen: () => send({ type: 'ready', mode }),
      onTranscript: (t) => send({ type: 'transcript', text: t.text, is_final: t.is_final, speech_final: t.speech_final, speaker: t.speaker }),
      onError: (code, message) => send({ type: 'error', code, message }),
      onClose: (info) => {
        log.info('live_provider_closed', { code: info.code, ms: Date.now() - started });
        if (ws.readyState !== WebSocket.OPEN) return;
        if (info.finished) {
          send({ type: 'closed' });
          ws.close(1000, 'Fin');
        } else if (info.fatal) {
          ws.close(CLOSE.PROVIDER_FATAL, 'Proveedor rechazo');
        } else if (info.code === 4415) {
          ws.close(CLOSE.FORMAT, 'Formato no decodificable');
        } else if (!info.aborted) {
          ws.close(CLOSE.PROVIDER_LOST, 'Proveedor desconectado');
        }
      },
    }
  );

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      session.send(Buffer.isBuffer(data) ? data : Buffer.from(data));
      return;
    }
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (msg && msg.type === 'close') session.finish();
  });

  ws.on('pong', () => {
    alive = true;
  });
  const heartbeat = setInterval(() => {
    if (!alive) {
      ws.terminate();
      return;
    }
    alive = false;
    try {
      ws.ping();
    } catch {
      /* ignore */
    }
    if (Date.now() - started > MAX_SESSION_MS) session.finish();
  }, 20000);

  ws.on('close', () => {
    clearInterval(heartbeat);
    session.abort();
    log.info('live_closed', { ms: Date.now() - started });
  });
  ws.on('error', () => {
    /* el cierre se maneja en 'close' */
  });
}

/* ── Arranque ─────────────────────────────────────────────────── */
process.on('unhandledRejection', (err) => log.error('unhandled_rejection', { reason: err && err.name }));
process.on('uncaughtException', (err) => {
  log.error('uncaught_exception', { reason: err && err.name });
});

function shutdown() {
  log.info('shutdown');
  for (const client of wss.clients) client.close(1001, 'Servidor reiniciando');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(config.port, () => {
  const p = stt.provider();
  log.info('server_listening', { port: config.port });
  log.info('providers', {
    provider: `stt:${p.name}${p.isConfigured() ? '' : '(sin clave)'} llm:${config.llm.provider}${llm.isConfigured() ? '' : '(sin clave)'} sheets:${sheets.isConfigured() ? 'si' : 'no'}`,
    model: config.llm.model,
  });
});

module.exports = { app, server };
