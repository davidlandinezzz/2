'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

process.env.APP_PASSWORD = process.env.APP_PASSWORD || 'test-password-123';

const { extractJson, normalizeNote, planTotal, parseCost, fdiToUniversal, _test } = require('../lib/normalize');
const { buildRow, planToString, HEADERS } = require('../lib/sheets');
const { _test: dg } = require('../lib/stt/deepgram');
const { SYSTEM_PROMPT } = require('../lib/llm/prompt');

const expected = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'caso-30.expected.json'), 'utf8'));

test('extractJson: JSON limpio, con bloque markdown y con texto extra', () => {
  assert.equal(extractJson('{"a":1}').value.a, 1);
  assert.equal(extractJson('```json\n{"a":2}\n```').value.a, 2);
  assert.equal(extractJson('Aquí está la nota:\n{"a":3}\nSaludos').value.a, 3);
  assert.equal(extractJson('{"a":[1,2,],}').value.a.length, 2);
  assert.equal(extractJson('no es json').ok, false);
  assert.equal(extractJson('[1,2]').ok, false);
});

test('el prompt del sistema contiene literalmente las 7 reglas', () => {
  const reglas = [
    '1) No inventar datos, hallazgos, dosis, piezas ni diagnósticos; lo no mencionado queda como "".',
    '2) Separar lo que refiere el paciente (S) de lo que observa el clínico (O), atribuyendo a cada hablante si hay varios.',
    '3) Respetar negaciones sin convertirlas en afirmaciones.',
    '4) Redactar en español clínico conciso, frases cortas, sin muletillas ni repeticiones, corrigiendo errores evidentes de dictado sin alterar el sentido.',
    '5) Notación dental del Sistema Universal (1–32 permanentes, A–T temporales; convertir FDI a Universal si se dicta en ese sistema) y superficies con letras M, D, O, I, B o F (vestibular) y L (o P).',
    '6) Si hay ambigüedad o contradicción, no resolverla y añadirla a advertencias para revisión del odontólogo.',
    '7) Devolver SOLO el objeto JSON válido, sin texto extra ni bloques markdown.',
  ];
  for (const r of reglas) assert.ok(SYSTEM_PROMPT.includes(r), `Falta la regla: ${r.slice(0, 40)}…`);
  for (const f of ['Realizado hoy', 'Urgente', 'Fase 1 · Control', 'Fase 2 · Restaurador', 'Fase 3 · Mantenimiento']) {
    assert.ok(SYSTEM_PROMPT.includes(`"${f}"`));
  }
});

test('normalizeNote: el JSON esperado del caso 30 se conserva intacto', () => {
  const out = normalizeNote(expected, { fechaConsulta: '2026-11-26' });
  assert.deepEqual(out, expected);
  assert.equal(planTotal(out.plan), 275);
});

test('normalizeNote: corrige tipos, fases y superficies; advierte lo dudoso', () => {
  const raw = {
    paciente: 'Ana',
    fecha: '26/11/2026',
    edad: 7,
    S: ['Dolor', 'al masticar'],
    plan: [
      { cdt: 'd2393', pieza: 36, superficie: 'mesio-ocluso-distal', fase: 'fase 2 - restaurador', costo: '$1.200,50' },
      { cdt: 'X123', descripcion: 'Algo raro', fase: 'hoy' },
      { cdt: 'D3120', descripcion: 'Protección pulpar', pieza: '40', fase: 'otra cosa' },
      { cdt: '', descripcion: '' },
      'basura',
    ],
    advertencias: 'Una sola advertencia',
  };
  const out = normalizeNote(raw, { fechaConsulta: '2026-11-26' });
  assert.equal(out.fecha, '2026-11-26');
  assert.equal(out.edad, '7');
  assert.equal(out.S, 'Dolor\nal masticar');
  assert.equal(out.plan.length, 3);
  assert.deepEqual(out.plan[0], {
    cdt: 'D2393',
    descripcion: 'Resina compuesta posterior, 3 superficies',
    pieza: '19',
    superficie: 'MOD',
    fase: 'Fase 2 · Restaurador',
    costo: 1200.5,
  });
  assert.equal(out.plan[1].cdt, '');
  assert.equal(out.plan[1].fase, 'Realizado hoy');
  assert.equal(out.plan[2].fase, '');
  const adv = out.advertencias.join('\n');
  assert.match(adv, /Una sola advertencia/);
  assert.match(adv, /X123/);
  assert.match(adv, /D3120 fuera del catálogo/);
  assert.match(adv, /Pieza "40"/);
  assert.match(adv, /Pieza 36 \(FDI\) convertida a 19 \(Universal\)/);
  assert.match(adv, /Fase "otra cosa"/);
});

test('normalizeNote sin advertencias (envío a Sheets) no agrega textos nuevos', () => {
  const out = normalizeNote({ plan: [{ cdt: 'D9999', pieza: '99' }], advertencias: [] }, { warn: false });
  assert.deepEqual(out.advertencias, []);
});

test('parseCost y validaciones del Sistema Universal', () => {
  assert.equal(parseCost('120'), 120);
  assert.equal(parseCost('1,250.00'), 1250);
  assert.equal(parseCost('1.250,75'), 1250.75);
  assert.equal(parseCost('12,5'), 12.5);
  assert.equal(parseCost('1.200'), 1200);
  assert.equal(parseCost('sin costo'), '');
  assert.equal(parseCost(-5), '');
  assert.deepEqual(_test.normPieza('30'), { value: '30', invalid: false, converted: [] });
  assert.equal(_test.normPieza('k').value, 'K');
  assert.equal(_test.normPieza('#3 y 14').value, '3 y 14');
  assert.equal(_test.normPieza('U').invalid, true);
  assert.equal(_test.normPieza('0').invalid, true);
  assert.equal(_test.normPieza('40').invalid, true);
  assert.deepEqual(_test.normPieza('46'), { value: '30', invalid: false, converted: [['46', '30']] });
  assert.equal(_test.normPieza('46, 47').value, '30, 31');
  assert.equal(_test.normSurface('V L').value, 'VL');
  assert.equal(_test.normSurface('disto facial').value, 'DF');
  assert.equal(_test.toIsoDate('8 de enero de 2027'), '2027-01-08');
});

test('fila de Google Sheets: 13 columnas y formato del plan', () => {
  const row = buildRow(expected);
  assert.equal(row.length, HEADERS.length);
  assert.equal(row[0], '2026-11-26');
  assert.equal(row[8], 275);
  const plan = planToString(expected.plan);
  assert.ok(plan.includes('D2392 #30 MO Realizado hoy 120.00'));
  assert.ok(plan.includes('D1110 Fase 3 · Mantenimiento'));
  assert.ok(plan.startsWith('[sin código: Consulta / evaluación oral (tipo no especificado)] Realizado hoy 45.00'));
});

test('Deepgram: transcripción con hablantes y hablante dominante', () => {
  const json = {
    results: {
      channels: [{ alternatives: [{ transcript: 'hola doctora me duele' }] }],
      utterances: [
        { speaker: 0, transcript: 'Buenos días.' },
        { speaker: 0, transcript: '¿Qué le trae?' },
        { speaker: 1, transcript: 'Me duele una muela.' },
      ],
    },
  };
  assert.equal(dg.buildFileTranscript(json, true), 'Hablante 1: Buenos días. ¿Qué le trae?\n\nHablante 2: Me duele una muela.');
  assert.equal(dg.buildFileTranscript(json, false), 'hola doctora me duele');
  assert.equal(dg.dominantSpeaker([{ speaker: 1 }, { speaker: 0 }, { speaker: 1 }]), 1);
});

test('conversión FDI → Universal en toda la dentición', () => {
  const pares = {
    18: '1', 11: '8', 21: '9', 28: '16', 38: '17', 31: '24', 41: '25', 46: '30', 48: '32',
    55: 'A', 51: 'E', 61: 'F', 65: 'J', 75: 'K', 71: 'O', 81: 'P', 85: 'T',
  };
  for (const [fdi, uni] of Object.entries(pares)) assert.equal(fdiToUniversal(Number(fdi)), uni, `FDI ${fdi}`);
  assert.equal(fdiToUniversal(19), null);
  assert.equal(fdiToUniversal(56), null);
});

test('hallazgos de imagen: objetos y textos, pieza FDI → Universal, sin imágenes inexistentes', () => {
  const adv = [];
  const out = _test.normFindings(
    [
      { imagen: 1, pieza: '30', hallazgo: 'Radiolucidez oclusomesial próxima a la cámara pulpar.' },
      'Imagen 2 · pieza 46: posible cálculo interproximal.',
      { imagen: 9, hallazgo: 'No existe esta imagen' },
      { imagen: 1, pieza: 'xx', hallazgo: 'Imagen poco nítida.' },
      '',
    ],
    { imageCount: 2, addWarn: (m) => adv.push(m) }
  );
  assert.deepEqual(out, [
    'Imagen 1 · pieza 30: Radiolucidez oclusomesial próxima a la cámara pulpar.',
    'Imagen 2 · pieza 30: posible cálculo interproximal.',
    'Imagen 1: Imagen poco nítida.',
  ]);
  assert.match(adv.join(), /46 \(FDI\) convertida a 30/);
  assert.deepEqual(normalizeNote({ plan: [] }).hallazgos_imagen, []);
});

test('imágenes: el tipo real se detecta por sus bytes y se rechaza lo que no es imagen', () => {
  const { sniff, validateImages } = require('../lib/images');
  assert.equal(sniff(Buffer.from('ffd8ffe000104a464946000101', 'hex')), 'image/jpeg');
  assert.equal(sniff(Buffer.from('89504e470d0a1a0a0000000d', 'hex')), 'image/png');
  assert.equal(sniff(Buffer.from('RIFF0000WEBPVP8 ', 'ascii')), 'image/webp');
  assert.throws(() => validateImages([{ buffer: Buffer.from('%PDF-1.7 hola mundo') }]), /no es JPG/);
  assert.throws(() => validateImages(Array.from({ length: 11 }, () => ({ buffer: Buffer.alloc(20) }))), /Máximo 10/);
});

test('Sheets: sube las imágenes a Drive y pone los enlaces en la fila', async () => {
  process.env.GOOGLE_SCRIPT_URL = 'https://script.google.com/macros/s/prueba/exec';
  process.env.SHEETS_TOKEN = 'token-de-prueba';
  delete require.cache[require.resolve('../lib/config')];
  delete require.cache[require.resolve('../lib/sheets')];
  const sheets = require('../lib/sheets');
  const sent = [];
  const original = global.fetch;
  global.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    sent.push(body);
    const reply = body.action === 'image' ? { ok: true, url: `https://drive.google.com/file/d/${sent.length}/view` } : { ok: true, row: 7 };
    return new Response(JSON.stringify(reply), { status: 200 });
  };
  try {
    const nota = { ...expected, id: 'nota-123456789' };
    const out = await sheets.appendNote(nota, [
      { id: 'img1', n: 1, tipo: 'Rx periapical', pieza: '30', buffer: Buffer.from('ffd8ff', 'hex'), mime: 'image/jpeg' },
      { id: 'img2', n: 2, tipo: 'Foto intraoral', pieza: '', url: 'https://drive.google.com/file/d/ya-subida/view' },
      { id: 'img3', n: 3, tipo: 'Otra', pieza: '', url: 'https://sitio-malicioso.example/x' },
    ]);
    assert.equal(sent.filter((b) => b.action === 'image').length, 1);
    assert.equal(sent[0].token, 'token-de-prueba');
    assert.equal(sent[0].folder, '2026-11-26 · María Fernanda Rojas · nota-123');
    const append = sent.find((b) => b.action === 'append');
    assert.equal(append.row.length, 13);
    assert.match(append.row[11], /Imagen 1 · Rx periapical · pieza 30: https:\/\/drive\.google\.com\/file\/d\/1\/view/);
    assert.match(append.row[11], /ya-subida/);
    assert.ok(!append.row[11].includes('malicioso'));
    assert.equal(out.row, 7);
    assert.deepEqual(out.imagenes.map((i) => i.id), ['img1', 'img2']);
  } finally {
    global.fetch = original;
  }
});

test('inglés: la IA solo traduce textos; códigos, piezas, fases y costos no cambian', () => {
  const { mergeEnglish } = require('../lib/translate');
  const tr = {
    edad: '34 years old',
    S: 'Cold sensitivity in lower right molar for two weeks. Denies spontaneous and nocturnal pain.',
    O: 'Tooth 30: deep OM caries.',
    A: 'Reversible pulpitis of tooth 30.',
    P: 'Composite MO on 30.',
    proxima_cita: '2027-01-08',
    plan: expected.plan.map((it) => ({ descripcion: `EN ${it.descripcion}`, cdt: 'D9999', pieza: '1', costo: 999 })),
    advertencias: expected.advertencias.map((a) => `EN ${a}`),
    hallazgos_imagen: ['sobra'],
  };
  const en = mergeEnglish(expected, tr);
  assert.equal(en.paciente, expected.paciente);
  assert.equal(en.fecha, expected.fecha);
  assert.match(en.S, /Denies spontaneous/);
  assert.deepEqual(en.plan.map((p) => [p.cdt, p.pieza, p.superficie, p.fase, p.costo]), expected.plan.map((p) => [p.cdt, p.pieza, p.superficie, p.fase, p.costo]));
  assert.equal(en.plan.find((p) => p.cdt === 'D2392').descripcion, 'Posterior composite resin, 2 surfaces');
  assert.equal(en.plan[0].descripcion, 'EN Consulta / evaluación oral (tipo no especificado)');
  assert.equal(en.advertencias.length, expected.advertencias.length);
  assert.deepEqual(en.hallazgos_imagen, []);
  // Si la IA devuelve menos advertencias, se conservan las originales (no se pierde ninguna).
  assert.deepEqual(mergeEnglish(expected, { advertencias: ['solo una'] }).advertencias, expected.advertencias);
});

test('Sheets en ambos idiomas: una fila en "Notas SOAP" y otra en "SOAP Notes (EN)"', async () => {
  const sheets = require('../lib/sheets');
  const { mergeEnglish } = require('../lib/translate');
  const sent = [];
  const original = global.fetch;
  global.fetch = async (_url, opts) => {
    sent.push(JSON.parse(opts.body));
    return new Response(JSON.stringify({ ok: true, row: sent.length }), { status: 200 });
  };
  try {
    const en = mergeEnglish(expected, { S: 'Denies pain.', advertencias: expected.advertencias.map((a) => `EN ${a}`) });
    const out = await sheets.appendNote({ ...expected, id: 'n1' }, [], { en, langs: ['es', 'en'] });
    assert.deepEqual(out.langs, ['es', 'en']);
    assert.deepEqual(sent.map((b) => b.sheet), ['es', 'en']);
    assert.equal(sent[1].headers[0], 'Date');
    assert.equal(sent[1].row[3], 'Denies pain.');
    assert.match(sent[1].row[7], /D2392 #30 MO Completed today 120\.00/);
    assert.match(sent[1].row[7], /D1110 Phase 3 · Maintenance/);
    assert.match(sent[1].row[7], /^\[no code: /);
    assert.match(sent[0].row[7], /D2392 #30 MO Realizado hoy 120\.00/);
  } finally {
    global.fetch = original;
  }
});

test('la versión coincide en package.json, la página, el Service Worker y app.js', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const v = JSON.parse(read('package.json')).version;
  assert.match(read('public/index.html'), new RegExp(`data-build="${v.replace(/\./g, '\\.')}"`));
  assert.match(read('public/sw.js'), new RegExp(`const VERSION = 'dross-v${v.replace(/\./g, '\\.')}'`));
  assert.match(read('public/js/app.js'), new RegExp(`const APP_VERSION = '${v.replace(/\./g, '\\.')}'`));
});
