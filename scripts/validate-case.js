#!/usr/bin/env node
'use strict';

/*
 * Valida la síntesis SOAP con el caso clínico de prueba (caries profunda en la pieza 30, Sistema Universal)
 * contra un servidor en ejecución con LLM_API_KEY configurada.
 *
 * Uso:
 *   npm start                     # en otra terminal
 *   npm run validate:case         # usa APP_PASSWORD y PORT del .env
 *   BASE_URL=https://mi-app.example npm run validate:case
 *
 * Los LLM no son deterministas: se verifican hechos clínicos clave (no el texto
 * exacto). El JSON de referencia está en test/fixtures/caso-30.expected.json.
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');

const BASE = (process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, '');
const PASSWORD = process.env.APP_PASSWORD;
const transcript = fs.readFileSync(path.join(__dirname, '..', 'test', 'fixtures', 'caso-30.txt'), 'utf8');

async function main() {
  if (!PASSWORD) throw new Error('Define APP_PASSWORD en .env');
  const login = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: BASE },
    body: JSON.stringify({ password: PASSWORD }),
  });
  if (login.status !== 204) throw new Error(`Login falló (${login.status})`);
  const cookie = login.headers.get('set-cookie').split(';')[0];

  const t0 = Date.now();
  const res = await fetch(`${BASE}/api/synthesize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: BASE },
    body: JSON.stringify({ transcripcion: transcript, fecha_consulta: '2026-11-26' }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Síntesis falló (${res.status}): ${data.message}`);
  const n = data.nota;
  console.log(`Síntesis en ${((Date.now() - t0) / 1000).toFixed(1)} s\n`);

  const find = (code) => n.plan.find((p) => p.cdt === code);
  const sameSurface = (a, b) => [...(a || '')].sort().join('') === [...b].sort().join('');
  const checks = [
    ['Paciente', /María Fernanda Rojas/i.test(n.paciente)],
    ['Edad 34', /34/.test(n.edad)],
    ['Fecha de consulta', n.fecha === '2026-11-26'],
    ['Próxima cita 2027-01-08', n.proxima_cita === '2027-01-08'],
    ['S conserva negaciones (niega dolor espontáneo/nocturno)', /niega|no refiere|sin dolor/i.test(n.S)],
    ['S no afirma dolor espontáneo', !/(presenta|refiere) dolor espont/i.test(n.S)],
    ['O menciona 30 y prueba de frío', /\b30\b/.test(n.O) && /fr[ií]o/i.test(n.O)],
    ['A: pulpitis reversible', /pulpitis reversible/i.test(n.A)],
    ['Ninguna pieza en FDI (46/47)', !n.plan.some((p) => /\b4[67]\b/.test(p.pieza))],
    ['D2392 · 30 · MO · Realizado hoy · 120', (() => {
      const p = find('D2392');
      return p && p.pieza === '30' && sameSurface(p.superficie, 'MO') && p.fase === 'Realizado hoy' && p.costo === 120;
    })()],
    ['D0220 · 30 · Realizado hoy · 25', (() => {
      const p = find('D0220');
      return p && p.fase === 'Realizado hoy' && p.costo === 25;
    })()],
    ['D2391 · 31 · O · Fase 2 · 85', (() => {
      const p = find('D2391');
      return p && p.pieza === '31' && p.superficie === 'O' && p.fase === 'Fase 2 · Restaurador' && p.costo === 85;
    })()],
    ['D0274 en Fase 1 · Control', (() => {
      const p = find('D0274');
      return p && p.fase === 'Fase 1 · Control';
    })()],
    ['D1110 en Fase 3 sin costo (dudoso)', (() => {
      const p = find('D1110');
      return p && p.fase === 'Fase 3 · Mantenimiento' && p.costo === '';
    })()],
    ['Endodoncia condicional NO está en el plan', !n.plan.some((p) => /^D33[123]0$/.test(p.cdt) || /endodon|conducto/i.test(p.descripcion))],
    ['Advertencia por costo dudoso de profilaxis', n.advertencias.some((a) => /profilaxis|limpieza/i.test(a))],
    ['Advertencia por procedimiento condicional', n.advertencias.some((a) => /endodon|condicion/i.test(a))],
  ];

  let fail = 0;
  for (const [name, ok] of checks) {
    if (!ok) fail++;
    console.log(`${ok ? '✔' : '✘'} ${name}`);
  }
  console.log(`\n${checks.length - fail}/${checks.length} verificaciones correctas.`);
  console.log('\nNota obtenida:\n' + JSON.stringify(n, null, 2));
  process.exitCode = fail ? 1 : 0;
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
