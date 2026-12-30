'use strict';

const config = require('./config');
const log = require('./log');
const { planTotal } = require('./normalize');
const { PHASE_EN } = require('./translate');

const HEADERS = Object.freeze([
  'Fecha', 'Paciente', 'Edad', 'S', 'O', 'A', 'P', 'Plan CDT', 'Total', 'Próxima cita', 'Advertencias',
  'Imágenes', 'Hallazgos IA (imágenes)',
]);

const HEADERS_EN = Object.freeze([
  'Date', 'Patient', 'Age', 'S', 'O', 'A', 'P', 'CDT plan', 'Total', 'Next visit', 'Review warnings',
  'Images', 'AI image findings (non-diagnostic)',
]);

/** Versión del Apps Script que este servidor espera (ping/image/append y pestaña en inglés). */
const SCRIPT_VERSION = 3;
const DRIVE_URL = /^https:\/\/(drive|docs)\.google\.com\/[^\s]{5,300}$/;

const CELL_LIMIT = 49000; // Google Sheets admite 50 000 caracteres por celda
const RETRY_DELAYS = [1000, 3000];

class SheetsError extends Error {
  constructor(code, message, status = 502, retryable = false) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

function isConfigured() {
  return Boolean(config.sheets.url && config.sheets.token);
}

function money(n) {
  return Number(n).toFixed(2);
}

/** "código #pieza superficie fase costo; ..." (lang "en": fases y etiquetas en inglés). */
function planToString(plan, lang = 'es') {
  const en = lang === 'en';
  return (plan || [])
    .map((it) => {
      const none = en ? 'no code' : 'sin código';
      const code = it.cdt || (it.descripcion ? `[${none}: ${it.descripcion}]` : `[${none}]`);
      return [
        code,
        it.pieza ? `#${it.pieza}` : '',
        it.superficie || '',
        (en ? PHASE_EN[it.fase] : '') || it.fase || '',
        typeof it.costo === 'number' ? money(it.costo) : '',
      ]
        .filter(Boolean)
        .join(' ');
    })
    .join('; ');
}

function cell(v) {
  const s = v === undefined || v === null ? '' : String(v);
  return s.length > CELL_LIMIT ? s.slice(0, CELL_LIMIT) + ' […]' : s;
}

/** "Imagen 1 · Rx periapical · pieza 30: https://drive.google.com/…" (una por línea). */
function imagesToString(images, lang = 'es') {
  const en = lang === 'en';
  return (images || [])
    .map((img, i) => {
      const head = [
        `${en ? 'Image' : 'Imagen'} ${img.n || i + 1}`,
        (en ? img.tipo_en : img.tipo) || img.tipo || (en ? 'Image' : 'Imagen'),
        img.pieza ? `${en ? 'tooth' : 'pieza'} ${img.pieza}` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      return `${head}: ${img.url || (en ? 'not uploaded (still on the device)' : 'no se pudo subir (sigue en el dispositivo)')}`;
    })
    .join('\n');
}

function buildRow(nota, images = [], lang = 'es') {
  return [
    cell(nota.fecha),
    cell(nota.paciente),
    cell(nota.edad),
    cell(nota.S),
    cell(nota.O),
    cell(nota.A),
    cell(nota.P),
    cell(planToString(nota.plan, lang)),
    planTotal(nota.plan),
    cell(nota.proxima_cita),
    cell((nota.advertencias || []).join(' | ')),
    cell(imagesToString(images, lang)),
    cell((nota.hallazgos_imagen || []).join('\n')),
  ];
}

async function postScript(payload, { timeoutMs = 30000 } = {}) {
  let res;
  try {
    res = await fetch(config.sheets.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: config.sheets.token, version: SCRIPT_VERSION, ...payload }),
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new SheetsError('sheets_network', 'No se pudo contactar a Google Apps Script.', 504, true);
  }
  const text = await res.text();
  if (!res.ok) {
    const retry = res.status === 429 || res.status >= 500;
    if (res.status === 404) {
      throw new SheetsError('sheets_bad_url', 'La URL del Apps Script no existe (GOOGLE_SCRIPT_URL). Copia la URL que termina en /exec.', 502, false);
    }
    throw new SheetsError('sheets_http', `Google Apps Script respondió ${res.status}.`, 502, retry);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new SheetsError(
      'sheets_bad_response',
      'El Apps Script no devolvió JSON. Verifica que esté implementado como "Aplicación web" con acceso "Cualquier persona" y que la URL termine en /exec.',
      502,
      false
    );
  }
  if (!data || data.ok !== true) {
    const code = data && data.error;
    if (code === 'unauthorized') throw new SheetsError('sheets_unauthorized', 'El token de Google Sheets no coincide: SHEETS_TOKEN en Render y en las propiedades del Apps Script deben ser idénticos.', 502, false);
    if (code === 'server_misconfigured') throw new SheetsError('sheets_script_config', 'Falta la propiedad SHEETS_TOKEN en el Apps Script.', 502, false);
    if (code === 'bad_request') throw new SheetsError('sheets_bad_request', 'El Apps Script rechazó la solicitud. Pega la versión más reciente de apps-script.gs y crea una nueva versión de la implementación.', 502, false);
    if (code === 'drive_denied') throw new SheetsError('sheets_drive_denied', 'El Apps Script no tiene permiso para Google Drive. Ábrelo, ejecuta la función "autorizar" y acepta los permisos.', 502, false);
    throw new SheetsError('sheets_script_error', 'El Apps Script reportó un error al escribir.', 502, true);
  }
  return data;
}

async function withRetries(label, fn) {
  let lastErr;
  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
    try {
      const out = await fn();
      if (attempt) log.info(`${label}_ok`, { attempt: attempt + 1 });
      return out;
    } catch (err) {
      lastErr = err;
      log.warn(`${label}_failed`, { code: err.code, attempt: attempt + 1 });
      if (!err.retryable || attempt === RETRY_DELAYS.length) break;
      await new Promise((r) => setTimeout(r, RETRY_DELAYS[attempt]));
    }
  }
  throw lastErr;
}

function notConfigured() {
  return new SheetsError('sheets_not_configured', 'Google Sheets no está configurado en el servidor (GOOGLE_SCRIPT_URL y SHEETS_TOKEN).', 503);
}

const safeName = (v, max = 80) =>
  String(v || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

function folderNameFor(nota) {
  return [safeName(nota.fecha, 10) || 'sin-fecha', safeName(nota.paciente) || 'Paciente sin nombre', safeName(nota.id, 8)].filter(Boolean).join(' · ');
}

/**
 * Agrega la nota a la hoja. images: [{ id, n, tipo, pieza, url?, buffer?, mime? }].
 * Las imágenes con búfer se suben primero a Drive (una por solicitud, sin
 * duplicar: el script reutiliza el archivo si ya existe con ese nombre).
 */
async function appendNote(nota, images = [], { en = null, langs = ['es'] } = {}) {
  if (!isConfigured()) throw notConfigured();
  const folder = folderNameFor(nota);
  const done = [];
  for (const img of images) {
    let url = img.url && DRIVE_URL.test(img.url) ? img.url : '';
    if (!url && img.buffer) {
      const ext = img.mime === 'image/png' ? 'png' : img.mime === 'image/webp' ? 'webp' : 'jpg';
      const fileName = `${String(img.n).padStart(2, '0')} ${safeName(img.tipo, 40)}${img.pieza ? ` pieza ${safeName(img.pieza, 12)}` : ''} · ${safeName(img.id, 24)}.${ext}`;
      const data = await withRetries('sheets_image', () =>
        postScript({ action: 'image', folder, fileName, mimeType: img.mime, data: img.buffer.toString('base64') }, { timeoutMs: 90000 })
      );
      url = DRIVE_URL.test(data.url || '') ? data.url : '';
    }
    done.push({ id: img.id, n: img.n, tipo: img.tipo, tipo_en: img.tipo_en, pieza: img.pieza, url });
  }
  const wanted = langs.filter((l) => l === 'es' || (l === 'en' && en));
  if (!wanted.length) wanted.push('es');
  let firstRow = null;
  for (const lang of wanted) {
    const row = lang === 'en' ? buildRow(en, done, 'en') : buildRow(nota, done, 'es');
    const headers = lang === 'en' ? HEADERS_EN : HEADERS;
    const data = await withRetries('sheets_append', () => postScript({ action: 'append', sheet: lang, headers, row }));
    if (firstRow === null) firstRow = data.row || null;
  }
  log.info('sheets_append_ok', { items: done.length, mode: wanted.join('+') });
  return { ok: true, row: firstRow, langs: wanted, imagenes: done.filter((d) => d.url).map(({ id, url }) => ({ id, url })) };
}

/** Comprueba token, hoja y carpeta de Drive sin escribir datos clínicos. */
async function ping() {
  if (!isConfigured()) throw notConfigured();
  try {
    const data = await postScript({ action: 'ping' }, { timeoutMs: 30000 });
    if (Number(data.version || 1) < SCRIPT_VERSION) {
      throw new SheetsError('sheets_script_outdated', 'El Apps Script es una versión anterior. Pega la versión más reciente de apps-script.gs y crea una nueva versión de la implementación.', 502, false);
    }
    return {
      ok: true,
      spreadsheet: String(data.spreadsheet || ''),
      sheet: String(data.sheet || ''),
      folder: String(data.folder || ''),
      drive: data.drive === true,
      version: Number(data.version || 1),
    };
  } catch (err) {
    if (err.code === 'sheets_bad_request') {
      throw new SheetsError('sheets_script_outdated', 'El Apps Script es una versión anterior. Pega la versión más reciente de apps-script.gs y crea una nueva versión de la implementación.', 502, false);
    }
    throw err;
  }
}

module.exports = { HEADERS, HEADERS_EN, SCRIPT_VERSION, isConfigured, appendNote, ping, buildRow, planToString, imagesToString, folderNameFor, SheetsError };
