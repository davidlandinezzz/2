'use strict';

/*
 * Registro mínimo y seguro.
 * Regla: aquí solo llegan eventos técnicos (rutas, códigos de estado, tamaños,
 * duraciones). Nunca transcripciones, notas clínicas, nombres de pacientes,
 * cuerpos de petición ni claves.
 */

const SAFE_KEYS = new Set([
  'route', 'status', 'code', 'provider', 'bytes', 'ms', 'attempt', 'mode', 'reason', 'items', 'port', 'model',
]);

function clean(meta) {
  if (!meta || typeof meta !== 'object') return '';
  const out = [];
  for (const [k, v] of Object.entries(meta)) {
    if (!SAFE_KEYS.has(k)) continue;
    if (v === undefined || v === null) continue;
    const s = String(v).replace(/\s+/g, ' ').slice(0, 120);
    out.push(`${k}=${s}`);
  }
  return out.length ? ' ' + out.join(' ') : '';
}

function stamp() {
  return new Date().toISOString();
}

module.exports = {
  info(event, meta) {
    console.log(`${stamp()} [dross] ${event}${clean(meta)}`);
  },
  warn(event, meta) {
    console.warn(`${stamp()} [dross] WARN ${event}${clean(meta)}`);
  },
  error(event, meta) {
    console.error(`${stamp()} [dross] ERROR ${event}${clean(meta)}`);
  },
};
