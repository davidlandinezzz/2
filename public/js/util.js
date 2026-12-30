/* Utilidades compartidas del frontend. Sin dependencias externas. */

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

/** Crea elementos sin innerHTML (compatible con CSP estricta). */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = Boolean(v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c === undefined || c === null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

/* ── Almacenamiento local seguro ──────────────────────────────
 * Safari en modo privado (versiones antiguas) lanza excepciones en setItem;
 * la cuota llena lanza QuotaExceededError. Nunca dejamos que eso rompa la app:
 * se usa memoria como respaldo y se informa al llamador. */
function createSafeStorage() {
  const mem = new Map();
  let ls = null;
  let available = false;
  try {
    ls = window.localStorage;
    const probe = '__dross_probe__';
    ls.setItem(probe, '1');
    ls.removeItem(probe);
    available = true;
  } catch {
    available = false;
  }
  return {
    get available() {
      return available;
    },
    get(key, fallback = null) {
      try {
        const raw = available ? ls.getItem(key) : mem.get(key);
        if (raw === null || raw === undefined) return fallback;
        return JSON.parse(raw);
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      let raw;
      try {
        raw = JSON.stringify(value);
      } catch (error) {
        return { ok: false, quota: false, error };
      }
      if (!available) {
        mem.set(key, raw);
        return { ok: true, persisted: false };
      }
      try {
        ls.setItem(key, raw);
        return { ok: true, persisted: true };
      } catch (error) {
        mem.set(key, raw);
        const quota = Boolean(
          error && (error.name === 'QuotaExceededError' || error.name === 'NS_ERROR_DOM_QUOTA_REACHED' || error.code === 22 || error.code === 1014)
        );
        return { ok: false, quota, error };
      }
    },
    remove(key) {
      mem.delete(key);
      try {
        if (available) ls.removeItem(key);
      } catch {
        /* ignore */
      }
    },
  };
}

export const storage = createSafeStorage();

export function sessionFlag(key, value) {
  try {
    if (value === undefined) return window.sessionStorage.getItem(key) === '1';
    window.sessionStorage.setItem(key, value ? '1' : '0');
  } catch {
    if (value === undefined) return Boolean(sessionFlag._mem && sessionFlag._mem[key]);
    sessionFlag._mem = sessionFlag._mem || {};
    sessionFlag._mem[key] = value;
  }
  return value;
}

/* ── Fechas, ids, números ─────────────────────────────────────── */
export function todayISO() {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

/** Hash corto (FNV-1a de 32 bits) para saber si un texto cambió. */
export function hashText(str) {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36) + ':' + s.length.toString(36);
}

export function uid() {
  try {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
  } catch {
    /* contexto no seguro */
  }
  return 'n-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

export function parseCost(v) {
  if (v === '' || v === undefined || v === null) return '';
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? Math.round(v * 100) / 100 : '';
  let s = String(v).replace(/[^\d.,]/g, '');
  if (!s) return '';
  const lc = s.lastIndexOf(',');
  const ld = s.lastIndexOf('.');
  if (lc > -1 && ld > -1) s = lc > ld ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (lc > -1) s = s.length - lc - 1 === 3 || s.split(',').length > 2 ? s.replace(/,/g, '') : s.replace(',', '.');
  else if (ld > -1) {
    const parts = s.split('.');
    if (parts.length > 2 || (parts.length === 2 && parts[1].length === 3)) s = parts.join('');
  }
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : '';
}

/** Sistema Universal: permanentes 1–32, temporales A–T. */
export function isUniversal(token) {
  const t = String(token).trim().toUpperCase();
  if (/^\d+$/.test(t)) {
    const n = Number(t);
    return n >= 1 && n <= 32;
  }
  return /^[A-T]$/.test(t);
}

export function validPieza(s) {
  const t = String(s || '').replace(/^#/, '').trim();
  if (!t) return true;
  const tokens = (t.match(/[A-Za-z]+|\d+/g) || []).filter((x) => !/^y$/i.test(x));
  return tokens.length > 0 && tokens.every(isUniversal);
}

export function validSurface(s) {
  const t = String(s || '').toUpperCase().replace(/[\s,;/+-]/g, '');
  return /^[MDOVBFLPI]*$/.test(t);
}

let numberFmt = null;
export function formatNumber(n) {
  if (!numberFmt) {
    try {
      numberFmt = new Intl.NumberFormat('es-419', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    } catch {
      numberFmt = { format: (x) => Number(x).toFixed(2) };
    }
  }
  return numberFmt.format(Number(n) || 0);
}

export function formatMoney(n, currency = 'USD', lang = 'es') {
  try {
    return new Intl.NumberFormat(lang === 'en' ? 'en-US' : 'es-419', { style: 'currency', currency, currencyDisplay: 'narrowSymbol' }).format(Number(n) || 0);
  } catch {
    return `${currency} ${formatNumber(n)}`;
  }
}

export function formatBytes(b) {
  if (b < 1024 * 1024) return `${Math.max(1, Math.round(b / 1024))} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function debounce(fn, ms) {
  let t = null;
  const d = (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
  d.flush = (...args) => {
    clearTimeout(t);
    fn(...args);
  };
  return d;
}

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* ── Red ──────────────────────────────────────────────────────── */
export class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * fetch JSON con manejo uniforme de errores y reintento ante fallos de red.
 * `retries` solo aplica a errores de red/5xx transitorios.
 */
export async function api(path, { method = 'GET', body, retries = 0, signal } = {}) {
  let attempt = 0;
  for (;;) {
    let res;
    try {
      const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
      res = await fetch(path, {
        method,
        credentials: 'same-origin',
        headers: body !== undefined && !isForm ? { 'Content-Type': 'application/json' } : {},
        body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
        signal,
        cache: 'no-store',
      });
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      if (attempt < retries) {
        attempt++;
        await wait(1500 * attempt);
        continue;
      }
      throw new ApiError(
        navigator.onLine === false ? 'Sin conexión a internet. Revisa tu red e inténtalo de nuevo.' : 'No se pudo contactar al servidor. Inténtalo de nuevo.',
        0,
        'network'
      );
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (res.status === 401) window.dispatchEvent(new CustomEvent('dross:unauthorized'));
    if (res.ok) return data || {};
    if ((res.status === 502 || res.status === 504) && attempt < retries && !(data && data.error)) {
      attempt++;
      await wait(1500 * attempt);
      continue;
    }
    throw new ApiError((data && data.message) || `Error del servidor (${res.status}).`, res.status, (data && data.error) || 'http');
  }
}

/* ── Portapapeles ─────────────────────────────────────────────── */
export async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* respaldo abajo */
  }
  const ta = h('textarea', { class: 'clipboard-fallback', readonly: true, 'aria-hidden': 'true' });
  ta.value = text;
  document.body.append(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

/* ── Notificaciones ───────────────────────────────────────────── */
export function toast(message, { type = 'info', timeout = 5000, action } = {}) {
  const region = document.getElementById('toasts');
  if (!region) return;
  const item = h('div', { class: `toast toast-${type}`, role: type === 'error' ? 'alert' : 'status' }, h('span', { class: 'toast-text', text: message }));
  if (action) {
    item.append(
      h('button', {
        class: 'toast-action',
        type: 'button',
        text: action.label,
        onclick: () => {
          action.onClick();
          item.remove();
        },
      })
    );
  }
  item.append(h('button', { class: 'toast-close', type: 'button', 'aria-label': 'Cerrar aviso', text: '×', onclick: () => item.remove() }));
  region.append(item);
  while (region.children.length > 4) region.firstElementChild.remove();
  if (timeout) setTimeout(() => item.remove(), timeout);
}

/* ── Diálogos ─────────────────────────────────────────────────── */
export function openDialog(d) {
  if (!d) return;
  if (typeof d.showModal === 'function') {
    if (!d.open) d.showModal();
  } else {
    d.setAttribute('open', '');
    d.classList.add('dialog-fallback');
  }
}

export function closeDialog(d, value) {
  if (!d) return;
  if (typeof d.close === 'function') {
    if (d.open) d.close(value);
  } else {
    d.removeAttribute('open');
    d.returnValue = value || '';
    d.dispatchEvent(new Event('close'));
  }
}

export function isIOS() {
  const ua = navigator.userAgent || '';
  return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

export function isStandalone() {
  try {
    return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  } catch {
    return false;
  }
}
