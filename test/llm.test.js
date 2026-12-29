'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.APP_PASSWORD = process.env.APP_PASSWORD || 'test-password-123';
process.env.LLM_PROVIDER = 'gemini';
process.env.LLM_API_KEY = 'clave-de-prueba';
process.env.LLM_MODEL = 'modelo-principal';
process.env.LLM_FALLBACK_MODELS = 'modelo-respaldo';

const llm = require('../lib/llm');

const NOTE = JSON.stringify({ paciente: 'Prueba', plan: [], advertencias: [] });
const ok = () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: NOTE }] } }] }), { status: 200 });
const fail = (status) => new Response(JSON.stringify({ error: { code: status } }), { status });

function mockFetch(responder) {
  const calls = [];
  const original = global.fetch;
  global.fetch = async (url) => {
    const model = decodeURIComponent(String(url).match(/models\/([^:]+):/)[1]);
    calls.push(model);
    return responder(model, calls.length);
  };
  return { calls, restore: () => { global.fetch = original; } };
}

test('Gemini saturado (503) una vez: reintenta el mismo modelo y genera la nota', async () => {
  const m = mockFetch((_model, n) => (n === 1 ? fail(503) : ok()));
  try {
    const out = await llm.synthesize({ transcript: 'texto', fechaConsulta: '2026-12-29' });
    assert.equal(out.paciente, 'Prueba');
    assert.deepEqual(m.calls, ['modelo-principal', 'modelo-principal']);
  } finally {
    m.restore();
  }
});

test('modelo principal inexistente (404): pasa al modelo de respaldo', async () => {
  const m = mockFetch((model) => (model === 'modelo-principal' ? fail(404) : ok()));
  try {
    const out = await llm.synthesize({ transcript: 'texto', fechaConsulta: '2026-12-29' });
    assert.equal(out.paciente, 'Prueba');
    assert.deepEqual(m.calls, ['modelo-principal', 'modelo-respaldo']);
  } finally {
    m.restore();
  }
});

test('clave rechazada (403): no reintenta y explica el problema', async () => {
  const m = mockFetch(() => fail(403));
  try {
    await assert.rejects(llm.synthesize({ transcript: 'texto', fechaConsulta: '2026-12-29' }), (err) => {
      assert.equal(err.code, 'llm_auth');
      assert.match(err.message, /LLM_API_KEY/);
      return true;
    });
    assert.equal(m.calls.length, 1);
  } finally {
    m.restore();
  }
});
