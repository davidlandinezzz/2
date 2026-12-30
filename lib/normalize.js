'use strict';

const { CDT_MAP } = require('./cdt-catalog');

const FASES = Object.freeze([
  'Realizado hoy',
  'Urgente',
  'Fase 1 · Control',
  'Fase 2 · Restaurador',
  'Fase 3 · Mantenimiento',
]);

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TEXT = 20000;
const MAX_PLAN_ITEMS = 200;

/* ── Parseo defensivo de la respuesta del LLM ─────────────────── */

function extractJson(text) {
  if (typeof text !== 'string') return { ok: false };
  let t = text.replace(/^﻿/, '').trim();
  const fence = t.match(/```(?:json|JSON)?\s*([\s\S]*?)```/);
  if (fence) t = fence[1].trim();

  const candidates = [t];
  const first = t.indexOf('{');
  const last = t.lastIndexOf('}');
  if (first !== -1 && last > first) candidates.push(t.slice(first, last + 1));
  // Último recurso: comillas tipográficas y comas finales.
  for (const c of candidates.slice()) {
    candidates.push(c.replace(/[“”]/g, '"').replace(/,\s*([}\]])/g, '$1'));
  }
  for (const c of candidates) {
    try {
      const v = JSON.parse(c);
      if (v && typeof v === 'object' && !Array.isArray(v)) return { ok: true, value: v };
    } catch {
      /* siguiente candidato */
    }
  }
  return { ok: false };
}

/* ── Utilidades de normalización ─────────────────────────────── */

function str(v, max = MAX_TEXT) {
  if (v === undefined || v === null) return '';
  if (Array.isArray(v)) return v.map((x) => str(x, max)).filter(Boolean).join('\n').slice(0, max);
  if (typeof v === 'object') return '';
  return String(v).replace(/\r\n?/g, '\n').trim().slice(0, max);
}

function stripAccents(s) {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '');
}

function normFase(v) {
  const raw = str(v, 80);
  if (!raw) return '';
  const s = stripAccents(raw).toLowerCase().replace(/[-–—·.]/g, ' ').replace(/\s+/g, ' ').trim();
  for (const f of FASES) {
    if (stripAccents(f).toLowerCase().replace(/[·]/g, ' ').replace(/\s+/g, ' ').trim() === s) return f;
  }
  if (/realizad|hoy/.test(s)) return FASES[0];
  if (/urgen/.test(s)) return FASES[1];
  if (/fase ?1\b|control/.test(s)) return FASES[2];
  if (/fase ?2\b|restaura/.test(s)) return FASES[3];
  if (/fase ?3\b|manten/.test(s)) return FASES[4];
  return null;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function parseCost(v) {
  if (v === '' || v === undefined || v === null) return '';
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? round2(v) : '';
  let s = String(v).replace(/[^\d.,]/g, '');
  if (!s) return '';
  const lc = s.lastIndexOf(',');
  const ld = s.lastIndexOf('.');
  if (lc > -1 && ld > -1) {
    s = lc > ld ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (lc > -1) {
    const after = s.length - lc - 1;
    s = after === 3 || s.split(',').length > 2 ? s.replace(/,/g, '') : s.replace(',', '.');
  } else if (ld > -1) {
    const parts = s.split('.');
    if (parts.length > 2 || (parts.length === 2 && parts[1].length === 3)) s = parts.join('');
  }
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? round2(n) : '';
}

function isFdi(n) {
  const q = Math.floor(n / 10);
  const u = n % 10;
  if (q >= 1 && q <= 4) return u >= 1 && u <= 8;
  if (q >= 5 && q <= 8) return u >= 1 && u <= 5;
  return false;
}

/** Sistema Universal: permanentes 1–32, temporales A–T. */
function isUniversal(token) {
  const t = String(token).trim().toUpperCase();
  if (/^\d+$/.test(t)) {
    const n = Number(t);
    return n >= 1 && n <= 32;
  }
  return /^[A-T]$/.test(t);
}

/** FDI → Universal ("46" → "30", "55" → "A"); null si no es FDI válido. */
function fdiToUniversal(n) {
  if (!isFdi(n)) return null;
  const q = Math.floor(n / 10);
  const u = n % 10;
  switch (q) {
    case 1: return String(9 - u);
    case 2: return String(8 + u);
    case 3: return String(25 - u);
    case 4: return String(24 + u);
    case 5: return String.fromCharCode(70 - u); // 51→E … 55→A
    case 6: return String.fromCharCode(69 + u); // 61→F … 65→J
    case 7: return String.fromCharCode(80 - u); // 71→O … 75→K
    case 8: return String.fromCharCode(79 + u); // 81→P … 85→T
    default: return null;
  }
}

/**
 * Valida piezas en Universal. Los números que solo existen en FDI (33–85)
 * se convierten a Universal y se informan en `converted` para advertir.
 */
function normPieza(v) {
  const s = str(v, 60).replace(/^#/, '').trim();
  if (!s) return { value: '', invalid: false, converted: [] };
  let invalid = false;
  let teeth = 0;
  const converted = [];
  const value = s.replace(/[A-Za-z]+|\d+/g, (tok) => {
    if (/^y$/i.test(tok)) return tok;
    teeth++;
    if (isUniversal(tok)) return tok.toUpperCase();
    if (/^\d+$/.test(tok)) {
      const u = fdiToUniversal(Number(tok));
      if (u) {
        converted.push([tok, u]);
        return u;
      }
    }
    invalid = true;
    return tok;
  });
  if (teeth === 0) invalid = true;
  return { value: invalid ? s : value, invalid, converted: invalid ? [] : converted };
}

const SURFACE_WORDS = [
  [/mesio/g, 'M'], [/disto/g, 'D'], [/ocluso/g, 'O'], [/vestibulo/g, 'V'], [/linguo/g, 'L'], [/palato/g, 'P'], [/inciso/g, 'I'],
  [/mesial/g, 'M'], [/distal/g, 'D'], [/oclusal/g, 'O'], [/occlusal/g, 'O'], [/vestibular/g, 'V'],
  [/bucal/g, 'B'], [/buccal/g, 'B'], [/facial/g, 'F'], [/labial/g, 'F'], [/lingual/g, 'L'], [/palatin[oa]/g, 'P'], [/palatal/g, 'P'], [/incisal/g, 'I'],
];

function normSurface(v) {
  const raw = str(v, 40);
  if (!raw) return { value: '', invalid: false };
  let s = stripAccents(raw).toLowerCase();
  for (const [re, letter] of SURFACE_WORDS) s = s.replace(re, letter);
  s = s.toUpperCase().replace(/[\s,;/+\-–]|\bY\b/g, '');
  const letters = [];
  let invalid = false;
  for (const ch of s) {
    if ('MDOVBFLPI'.includes(ch)) {
      if (!letters.includes(ch)) letters.push(ch);
    } else {
      invalid = true;
    }
  }
  return { value: invalid ? raw.toUpperCase() : letters.join(''), invalid };
}

const MONTHS = {
  enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7, agosto: 8,
  septiembre: 9, setiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
};

function validYmd(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function toIsoDate(s) {
  const t = stripAccents(String(s)).toLowerCase().trim();
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m && validYmd(+m[1], +m[2], +m[3])) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  m = t.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/); // DD/MM/AAAA (uso latinoamericano)
  if (m && validYmd(+m[3], +m[2], +m[1])) return `${m[3]}-${pad(m[2])}-${pad(m[1])}`;
  m = t.match(/^(\d{1,2}) de ([a-z]+) de (\d{4})$/);
  if (m && MONTHS[m[2]] && validYmd(+m[3], MONTHS[m[2]], +m[1])) return `${m[3]}-${pad(MONTHS[m[2]])}-${pad(m[1])}`;
  return '';
}

function strArray(v, max = 60) {
  const arr = Array.isArray(v) ? v : typeof v === 'string' && v.trim() ? [v] : [];
  const out = [];
  for (const x of arr) {
    const s = str(x, 1000);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

/* ── Normalización de la nota ────────────────────────────────── */

/**
 * Convierte cualquier objeto (salida del LLM o nota editada por el usuario)
 * en una nota con tipos y valores válidos.
 * @param {object} raw
 * @param {{fechaConsulta?: string, warn?: boolean}} opts
 *   warn=true agrega advertencias de validación (usado tras la síntesis).
 */
const MAX_FINDINGS = 30;

/**
 * Hallazgos de imágenes: acepta textos o { imagen, pieza, hallazgo } y los deja
 * como "Imagen N · pieza X: texto", con la pieza en Universal (convierte FDI).
 */
function normFindings(value, { imageCount = 0, addWarn = () => {} } = {}) {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  const out = [];
  for (const it of list.slice(0, MAX_FINDINGS)) {
    let text;
    if (it && typeof it === 'object') {
      const n = parseInt(it.imagen ?? it.image ?? it.n, 10);
      const body = str(it.hallazgo ?? it.descripcion ?? it.texto ?? it.text, 500);
      if (!body) continue;
      const pz = normPieza(it.pieza);
      const head = [Number.isFinite(n) ? `Imagen ${n}` : 'Imagen', pz.value && !pz.invalid ? `pieza ${pz.value}` : ''].filter(Boolean).join(' · ');
      text = `${head}: ${body}`;
    } else {
      text = str(it, 600);
    }
    if (!text) continue;
    // Pieza FDI dentro del texto ("pieza 46") → Universal.
    text = text.replace(/\bpieza (\d{2})\b/gi, (m, num) => {
      const p = normPieza(num);
      if (p.converted.length) {
        addWarn(`Hallazgo de imagen con pieza ${num} (FDI) convertida a ${p.value} (Universal); verifica.`);
        return `pieza ${p.value}`;
      }
      return m;
    });
    const ref = text.match(/^Imagen (\d+)/i);
    if (ref && imageCount && Number(ref[1]) > imageCount) continue; // referencia a una imagen inexistente
    if (!out.includes(text)) out.push(text);
  }
  return out;
}

function normalizeNote(raw, opts = {}) {
  const { fechaConsulta = '', warn = true, imageCount = 0 } = opts;
  const src = raw && typeof raw === 'object' ? raw : {};
  const advertencias = strArray(src.advertencias);
  const addWarn = (msg) => {
    if (warn && !advertencias.includes(msg)) advertencias.push(msg);
  };

  let fecha = str(src.fecha, 40);
  if (!fecha) {
    fecha = ISO_DATE.test(fechaConsulta) ? fechaConsulta : '';
  } else if (!ISO_DATE.test(fecha) || !toIsoDate(fecha)) {
    const conv = toIsoDate(fecha);
    if (conv) fecha = conv;
    else {
      addWarn(`Fecha dictada no reconocida ("${fecha}"); se usó la fecha de la consulta.`);
      fecha = ISO_DATE.test(fechaConsulta) ? fechaConsulta : '';
    }
  }

  const plan = [];
  const items = Array.isArray(src.plan) ? src.plan.slice(0, MAX_PLAN_ITEMS) : [];
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    let cdt = str(it.cdt, 20).toUpperCase().replace(/\s+/g, '');
    let descripcion = str(it.descripcion, 500);
    const label = descripcion || cdt || 'procedimiento sin descripción';

    if (cdt && !/^D\d{4}$/.test(cdt)) {
      addWarn(`Código "${cdt}" con formato no válido en "${label}"; se dejó vacío para revisión.`);
      cdt = '';
    } else if (cdt && !CDT_MAP[cdt]) {
      addWarn(`Código ${cdt} fuera del catálogo base; confírmalo con el manual CDT vigente.`);
    }
    if (!descripcion && cdt && CDT_MAP[cdt]) descripcion = CDT_MAP[cdt];
    if (!cdt && !descripcion) continue;

    const pieza = normPieza(it.pieza);
    if (pieza.invalid) addWarn(`Pieza "${pieza.value}" no corresponde al Sistema Universal (1–32, A–T) (${label}).`);
    for (const [from, to] of pieza.converted) {
      addWarn(`Pieza ${from} (FDI) convertida a ${to} (Universal) en ${label}; verifica.`);
    }

    const sup = normSurface(it.superficie);
    if (sup.invalid) addWarn(`Superficie "${sup.value}" no reconocida (${label}); usa M, D, O, I, B/F, L/P.`);

    let fase = normFase(it.fase);
    if (fase === null) {
      addWarn(`Fase "${str(it.fase, 80)}" no reconocida para ${label}; asígnala manualmente.`);
      fase = '';
    }

    plan.push({
      cdt,
      descripcion,
      pieza: pieza.value,
      superficie: sup.value,
      fase,
      costo: parseCost(it.costo),
    });
  }

  return {
    paciente: str(src.paciente, 200),
    fecha,
    edad: str(src.edad, 40),
    S: str(src.S),
    O: str(src.O),
    A: str(src.A),
    P: str(src.P),
    proxima_cita: str(src.proxima_cita, 200),
    plan,
    advertencias,
    hallazgos_imagen: normFindings(src.hallazgos_imagen, { imageCount, addWarn }),
  };
}

function planTotal(plan) {
  let t = 0;
  for (const it of plan || []) {
    const n = typeof it.costo === 'number' ? it.costo : parseCost(it.costo);
    if (typeof n === 'number') t += n;
  }
  return round2(t);
}

module.exports = {
  FASES,
  extractJson,
  normalizeNote,
  planTotal,
  parseCost,
  isFdi,
  isUniversal,
  fdiToUniversal,
  _test: { normFase, normSurface, normPieza, toIsoDate, normFindings },
};
