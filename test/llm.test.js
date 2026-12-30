'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.APP_PASSWORD = process.env.APP_PASSWORD || 'test-password-123';
process.env.LLM_PROVIDER = 'gemini';
process.env.LLM_API_KEY = 'clave-de-prueba';
process.env.LLM_MODEL = 'modelo-principal';
process.env.LLM_FALLBACK_MODELS = 'modelo-respaldo';

const llm = require('../lib/llm');

llm._test.setRetryDelays([10, 20]);

const NOTE = JSON.stringify({ paciente: 'Prueba', plan: [], advertencias: [] });
const ok = () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: NOTE }] } }] }), { status: 200 });
const fail = (status, status2 = 'UNAVAILABLE', message = 'The model is overloaded. Please try again later.', reason) =>
  new Response(JSON.stringify({ error: { code: status, status: status2, message, details: reason ? [{ reason }] : [] } }), { status });
const modelList = (names) =>
  new Response(JSON.stringify({ models: names.map((n) => ({ name: `models/${n}`, supportedGenerationMethods: ['generateContent'] })) }), { status: 200 });

/** Simula la API de Gemini. responder(model, n) para generateContent; list() para el listado de modelos. */
function mockFetch(responder, list = () => modelList([])) {
  const calls = [];
  const original = global.fetch;
  global.fetch = async (url) => {
    const m = String(url).match(/models\/([^:?]+):generateContent/);
    if (!m) {
      calls.push('LIST');
      return list();
    }
    calls.push(decodeURIComponent(m[1]));
    return responder(calls[calls.length - 1], calls.length);
  };
  llm._test.resetModelsCache();
  return { calls, restore: () => { global.fetch = original; } };
}

const run = () => llm.synthesize({ transcript: 'texto', fechaConsulta: '2026-12-29' });

test('Gemini saturado (503) una vez: reintenta el mismo modelo y genera la nota', async () => {
  const m = mockFetch((_model, n) => (n === 1 ? fail(503) : ok()));
  try {
    assert.equal((await run()).paciente, 'Prueba');
    assert.deepEqual(m.calls, ['modelo-principal', 'modelo-principal']);
  } finally {
    m.restore();
  }
});

test('modelo principal inexistente (404): pasa al modelo de respaldo', async () => {
  const m = mockFetch((model) => (model === 'modelo-principal' ? fail(404, 'NOT_FOUND', 'models/x is not found') : ok()));
  try {
    assert.equal((await run()).paciente, 'Prueba');
    assert.deepEqual(m.calls, ['modelo-principal', 'modelo-respaldo']);
  } finally {
    m.restore();
  }
});

test('todos los modelos configurados saturados: consulta los modelos de la clave y usa uno que responda', async () => {
  const m = mockFetch(
    (model) => (model === 'gemini-9.0-flash' ? ok() : fail(503)),
    () => modelList(['gemini-9.0-flash', 'gemini-9.0-flash-lite', 'text-embedding-004', 'modelo-principal'])
  );
  try {
    assert.equal((await run()).paciente, 'Prueba');
    assert.equal(m.calls.filter((c) => c === 'modelo-principal').length, 3);
    assert.ok(m.calls.includes('LIST'));
    assert.equal(m.calls[m.calls.length - 1], 'gemini-9.0-flash');
    assert.ok(!m.calls.includes('text-embedding-004'));
  } finally {
    m.restore();
  }
});

test('si todo falla, el error muestra la respuesta real de Google (no un 404 de un respaldo)', async () => {
  const m = mockFetch((model) => (model === 'modelo-principal' ? fail(503) : fail(404, 'NOT_FOUND', 'not found')));
  try {
    await assert.rejects(run(), (err) => {
      assert.equal(err.code, 'llm_unavailable');
      assert.match(err.message, /saturado o caído \(503\)/);
      assert.match(err.message, /UNAVAILABLE: The model is overloaded/);
      return true;
    });
  } finally {
    m.restore();
  }
});

test('clave rechazada (403) o inválida (400 API_KEY_INVALID): no reintenta y lo explica', async () => {
  for (const res of [() => fail(403, 'PERMISSION_DENIED', 'Permission denied'), () => fail(400, 'INVALID_ARGUMENT', 'API key not valid. Please pass a valid API key.', 'API_KEY_INVALID')]) {
    const m = mockFetch(res);
    try {
      await assert.rejects(run(), (err) => {
        assert.equal(err.code, 'llm_auth');
        assert.match(err.message, /LLM_API_KEY/);
        return true;
      });
      assert.equal(m.calls.length, 1);
    } finally {
      m.restore();
    }
  }
});

test('orden de modelos descubiertos: Flash estable más nuevo primero, sin embeddings ni imagen', () => {
  const ranked = llm._test.rankGeminiModels([
    'gemini-2.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash-preview', 'gemini-3.5-pro',
    'text-embedding-004', 'gemini-3.5-flash-image', 'gemini-3.6-flash',
  ]);
  assert.deepEqual(ranked, ['gemini-3.6-flash', 'gemini-2.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.5-pro', 'gemini-3.8-flash-preview']);
});

test('los errores del proveedor nunca muestran una clave', () => {
  const { detail } = llm._test.providerError({ error: { status: 'INVALID_ARGUMENT', message: 'bad key AIzaSyA1234567890abcdefXYZ' } });
  assert.ok(!detail.includes('AIzaSy'));
});

test('las imágenes viajan a Gemini como inlineData con su rótulo, después de la transcripción', async () => {
  let body;
  const original = global.fetch;
  global.fetch = async (_url, opts) => {
    body = JSON.parse(opts.body);
    return ok();
  };
  try {
    await llm.synthesize({
      transcript: 'texto',
      fechaConsulta: '2026-12-29',
      images: [{ n: 1, tipo: 'Rx periapical', pieza: '30', mime: 'image/jpeg', data: 'QUJD' }],
    });
    const parts = body.contents[0].parts;
    assert.match(parts[0].text, /IMÁGENES ADJUNTAS: 1/);
    assert.equal(parts[1].text, 'IMAGEN 1 — Rx periapical · pieza indicada: 30');
    assert.deepEqual(parts[2], { inlineData: { mimeType: 'image/jpeg', data: 'QUJD' } });
    assert.match(body.systemInstruction.parts[0].text, /no agregues procedimientos al plan por lo que veas/);
  } finally {
    global.fetch = original;
  }
});

test('traducción: usa primero el modelo rápido con poco razonamiento; si no acepta el ajuste, repite sin él', async () => {
  const bodies = [];
  const original = global.fetch;
  global.fetch = async (url, opts) => {
    const model = decodeURIComponent(String(url).match(/models\/([^:?]+):/)[1]);
    const body = JSON.parse(opts.body);
    bodies.push({ model, thinking: body.generationConfig.thinkingConfig || null });
    if (body.generationConfig.thinkingConfig) {
      return fail(400, 'INVALID_ARGUMENT', 'Thinking level is not supported for this model.');
    }
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ S: 'Denies pain.' }) }] } }] }), { status: 200 });
  };
  try {
    const out = await llm.translate({ S: 'Niega dolor.', plan: [], advertencias: [], hallazgos_imagen: [] });
    assert.equal(out.S, 'Denies pain.');
    assert.deepEqual(bodies, [
      { model: 'gemini-3.5-flash-lite', thinking: { thinkingLevel: 'low' } },
      { model: 'gemini-3.5-flash-lite', thinking: null },
    ]);
  } finally {
    global.fetch = original;
  }
});
