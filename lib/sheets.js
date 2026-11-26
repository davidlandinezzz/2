'use strict';

const config = require('./config');
const log = require('./log');
const { planTotal } = require('./normalize');

const HEADERS = Object.freeze([
  'Fecha', 'Paciente', 'Edad', 'S', 'O', 'A', 'P', 'Plan CDT', 'Total', 'Próxima cita', 'Advertencias',
]);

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

/** "código #pieza superficie fase costo; ..." */
function planToString(plan) {
  return (plan || [])
    .map((it) => {
      const code = it.cdt || (it.descripcion ? `[sin código: ${it.descripcion}]` : '[sin código]');
      return [
        code,
        it.pieza ? `#${it.pieza}` : '',
        it.superficie || '',
        it.fase || '',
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

function buildRow(nota) {
  return [
    cell(nota.fecha),
    cell(nota.paciente),
    cell(nota.edad),
    cell(nota.S),
    cell(nota.O),
    cell(nota.A),
    cell(nota.P),
    cell(planToString(nota.plan)),
    planTotal(nota.plan),
    cell(nota.proxima_cita),
    cell((nota.advertencias || []).join(' | ')),
  ];
}

async function postOnce(row) {
  let res;
  try {
    res = await fetch(config.sheets.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: config.sheets.token, headers: HEADERS, row }),
      redirect: 'follow',
      signal: AbortSignal.timeout(30000),
    });
  } catch {
    throw new SheetsError('sheets_network', 'No se pudo contactar a Google Apps Script.', 504, true);
  }
  const text = await res.text();
  if (!res.ok) {
    const retry = res.status === 429 || res.status >= 500;
    throw new SheetsError('sheets_http', `Google Apps Script respondió ${res.status}.`, 502, retry);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new SheetsError(
      'sheets_bad_response',
      'El Apps Script no devolvió JSON. Verifica que esté desplegado como "Aplicación web" con acceso "Cualquier persona".',
      502,
      false
    );
  }
  if (!data || data.ok !== true) {
    const code = data && data.error;
    if (code === 'unauthorized') throw new SheetsError('sheets_unauthorized', 'El token de Google Sheets no coincide (SHEETS_TOKEN).', 502, false);
    if (code === 'server_misconfigured') throw new SheetsError('sheets_script_config', 'Falta la propiedad SHEETS_TOKEN en el Apps Script.', 502, false);
    if (code === 'bad_request') throw new SheetsError('sheets_bad_request', 'El Apps Script rechazó el formato de la fila.', 502, false);
    throw new SheetsError('sheets_script_error', 'El Apps Script reportó un error al escribir la fila.', 502, true);
  }
  return data;
}

async function appendNote(nota) {
  if (!isConfigured()) {
    throw new SheetsError('sheets_not_configured', 'Google Sheets no está configurado en el servidor (GOOGLE_SCRIPT_URL y SHEETS_TOKEN).', 503);
  }
  const row = buildRow(nota);
  let lastErr;
  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
    try {
      const data = await postOnce(row);
      log.info('sheets_append_ok', { attempt: attempt + 1 });
      return { ok: true, row: data.row || null, attempts: attempt + 1 };
    } catch (err) {
      lastErr = err;
      log.warn('sheets_append_failed', { code: err.code, attempt: attempt + 1 });
      if (!err.retryable || attempt === RETRY_DELAYS.length) break;
      await new Promise((r) => setTimeout(r, RETRY_DELAYS[attempt]));
    }
  }
  throw lastErr;
}

module.exports = { HEADERS, isConfigured, appendNote, buildRow, planToString, SheetsError };
