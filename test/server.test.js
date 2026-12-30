'use strict';

/*
 * Pruebas de integración del servidor SIN proveedores externos:
 * autenticación, protección de rutas, WebSocket 4001 y respuestas cuando
 * faltan claves. No hace llamadas a Deepgram, Gemini, Claude ni Google.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const path = require('path');
const WebSocket = require('ws');

const PORT = 3907;
const BASE = `http://127.0.0.1:${PORT}`;
const PASSWORD = 'prueba-segura-2026';
let proc;

function waitForServer(timeoutMs = 8000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const r = await fetch(`${BASE}/healthz`);
        if (r.ok) return resolve();
      } catch {
        /* aún no */
      }
      if (Date.now() - start > timeoutMs) return reject(new Error('El servidor no arrancó'));
      setTimeout(tick, 150);
    };
    tick();
  });
}

test.before(async () => {
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      PATH: process.env.PATH,
      PORT: String(PORT),
      APP_PASSWORD: PASSWORD,
      STT_PROVIDER: 'deepgram',
      DEEPGRAM_API_KEY: '',
      LLM_API_KEY: '',
      GOOGLE_SCRIPT_URL: '',
      SHEETS_TOKEN: '',
    },
    cwd: path.join(__dirname, '..'),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitForServer();
});

test.after(() => {
  if (proc) proc.kill('SIGTERM');
});

async function login() {
  const r = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: BASE },
    body: JSON.stringify({ password: PASSWORD }),
  });
  assert.equal(r.status, 204);
  const cookie = r.headers.get('set-cookie');
  assert.match(cookie, /dross_sid=/);
  assert.match(cookie, /HttpOnly/);
  return cookie.split(';')[0];
}

test('sin sesión: la app redirige a /login y la API responde 401', async () => {
  const r = await fetch(`${BASE}/`, { redirect: 'manual', headers: { Accept: 'text/html' } });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/login.html');
  const js = await fetch(`${BASE}/js/app.js`, { redirect: 'manual', headers: { Accept: '*/*' } });
  assert.equal(js.status, 401);
  const api = await fetch(`${BASE}/api/config`);
  assert.equal(api.status, 401);
  const pub = await fetch(`${BASE}/manifest.json`);
  assert.equal(pub.status, 200);
  assert.ok(pub.headers.get('content-security-policy').includes("script-src 'self'"));
});

test('contraseña incorrecta → 401; origen ajeno → 403', async () => {
  const bad = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'nop' }),
  });
  assert.equal(bad.status, 401);
  const foreign = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ password: PASSWORD }),
  });
  assert.equal(foreign.status, 403);
});

test('con sesión: config sin claves y errores claros por proveedor no configurado', async () => {
  const cookie = await login();
  const headers = { Cookie: cookie, Origin: BASE, 'Content-Type': 'application/json' };
  const cfg = await (await fetch(`${BASE}/api/config`, { headers })).json();
  assert.equal(cfg.stt.configured, false);
  assert.equal(cfg.llm.configured, false);
  assert.equal(cfg.sheets.configured, false);
  assert.ok(!JSON.stringify(cfg).toLowerCase().includes('key'));

  const app = await fetch(`${BASE}/`, { headers: { Cookie: cookie } });
  assert.equal(app.status, 200);

  const synth = await fetch(`${BASE}/api/synthesize`, { method: 'POST', headers, body: JSON.stringify({ transcripcion: 'hola' }) });
  assert.equal(synth.status, 503);
  assert.equal((await synth.json()).error, 'llm_not_configured');

  const sheets = await fetch(`${BASE}/api/sheets`, { method: 'POST', headers, body: JSON.stringify({ nota: { paciente: 'x' } }) });
  assert.equal(sheets.status, 503);
  assert.equal((await sheets.json()).error, 'sheets_not_configured');

  const fd = new FormData();
  fd.append('audio', new Blob([Buffer.from('RIFF0000WAVE')], { type: 'audio/wav' }), 'a.wav');
  const tr = await fetch(`${BASE}/api/transcribe`, { method: 'POST', headers: { Cookie: cookie, Origin: BASE }, body: fd });
  assert.equal(tr.status, 503);
  assert.equal((await tr.json()).error, 'stt_not_configured');

  const fd2 = new FormData();
  fd2.append('audio', new Blob([Buffer.from('x')]), 'nota.pdf');
  const bad = await fetch(`${BASE}/api/transcribe`, { method: 'POST', headers: { Cookie: cookie, Origin: BASE }, body: fd2 });
  assert.equal(bad.status, 415);
});

test('imágenes: multipart válido llega a la IA; archivo que no es imagen → 415; prueba de Sheets sin configurar → 503', async () => {
  const cookie = await login();
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001', 'hex');

  const ok = new FormData();
  ok.append('payload', JSON.stringify({ transcripcion: 'Caries en la 30.', imagenes: [{ tipo: 'Rx periapical', pieza: '30' }] }));
  ok.append('imagen', new Blob([png], { type: 'image/png' }), 'imagen-1.jpg');
  const r1 = await fetch(`${BASE}/api/synthesize`, { method: 'POST', headers: { Cookie: cookie, Origin: BASE }, body: ok });
  assert.equal(r1.status, 503);
  assert.equal((await r1.json()).error, 'llm_not_configured');

  const bad = new FormData();
  bad.append('payload', JSON.stringify({ transcripcion: 'Caries en la 30.' }));
  bad.append('imagen', new Blob([Buffer.from('esto no es una imagen')], { type: 'image/jpeg' }), 'x.jpg');
  const r2 = await fetch(`${BASE}/api/synthesize`, { method: 'POST', headers: { Cookie: cookie, Origin: BASE }, body: bad });
  assert.equal(r2.status, 415);
  assert.equal((await r2.json()).error, 'bad_image');

  const tr = await fetch(`${BASE}/api/translate`, { method: 'POST', headers: { Cookie: cookie, Origin: BASE, 'Content-Type': 'application/json' }, body: JSON.stringify({ nota: { S: 'Niega dolor.' } }) });
  assert.equal(tr.status, 503);
  assert.equal((await tr.json()).error, 'llm_not_configured');

  const t = await fetch(`${BASE}/api/sheets/test`, { headers: { Cookie: cookie } });
  assert.equal(t.status, 503);
  assert.equal((await t.json()).error, 'sheets_not_configured');
});

function wsClose(headers) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/live?mode=pcm`, { headers });
    ws.on('close', (code) => resolve(code));
    ws.on('error', () => {});
  });
}

test('WebSocket /live: 4001 sin sesión, 4002 sin clave de STT', async () => {
  assert.equal(await wsClose({ Origin: BASE }), 4001);
  const cookie = await login();
  assert.equal(await wsClose({ Origin: BASE, Cookie: cookie }), 4002);
  assert.equal(await wsClose({ Origin: 'https://evil.example', Cookie: cookie }), 4003);
});

test('logout invalida la sesión', async () => {
  const cookie = await login();
  const out = await fetch(`${BASE}/api/logout`, { method: 'POST', headers: { Cookie: cookie, Origin: BASE } });
  assert.equal(out.status, 204);
  const after = await fetch(`${BASE}/api/config`, { headers: { Cookie: cookie } });
  assert.equal(after.status, 401);
});
