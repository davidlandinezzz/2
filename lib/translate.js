'use strict';

/*
 * Versión en inglés del reporte. La IA traduce solo los textos; todo lo
 * estructural (códigos CDT, piezas, superficies, fases, costos, fechas,
 * paciente) se copia de la nota original para que no pueda cambiar.
 */

const { CDT_MAP_EN } = require('./cdt-catalog');

/** Fases en inglés para el reporte y Google Sheets (la clave interna sigue en español). */
const PHASE_EN = Object.freeze({
  'Realizado hoy': 'Completed today',
  Urgente: 'Urgent',
  'Fase 1 · Control': 'Phase 1 · Disease control',
  'Fase 2 · Restaurador': 'Phase 2 · Restorative',
  'Fase 3 · Mantenimiento': 'Phase 3 · Maintenance',
});

const text = (v, max = 50000) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Usa la lista traducida solo si conserva el número de elementos; si no, deja el original. */
function sameLength(translated, source) {
  const src = Array.isArray(source) ? source : [];
  if (!Array.isArray(translated) || translated.length !== src.length) return src.slice();
  return translated.map((t, i) => text(typeof t === 'string' ? t : t && (t.texto || t.text), 1000) || src[i]);
}

function mergeEnglish(source, tr) {
  const t = tr && typeof tr === 'object' ? tr : {};
  const pick = (key) => (source[key] ? text(t[key]) || source[key] : '');
  const plan = (source.plan || []).map((it, i) => {
    const row = Array.isArray(t.plan) ? t.plan[i] : null;
    const translated = row && typeof row === 'object' ? text(row.descripcion, 500) : '';
    return { ...it, descripcion: (it.cdt && CDT_MAP_EN[it.cdt]) || translated || it.descripcion };
  });
  return {
    paciente: source.paciente,
    fecha: source.fecha,
    edad: pick('edad'),
    S: pick('S'),
    O: pick('O'),
    A: pick('A'),
    P: pick('P'),
    proxima_cita: pick('proxima_cita'),
    plan,
    advertencias: sameLength(t.advertencias, source.advertencias),
    hallazgos_imagen: sameLength(t.hallazgos_imagen, source.hallazgos_imagen),
  };
}

module.exports = { PHASE_EN, mergeEnglish };
