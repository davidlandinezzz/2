'use strict';

const config = require('../config');
const log = require('../log');
const { extractJson } = require('../normalize');
const { SYSTEM_PROMPT, buildUserPrompt, JSON_RETRY_MESSAGE, TRANSLATE_SYSTEM_PROMPT, buildTranslateUserPrompt } = require('./prompt');

const TIMEOUT_MS = 90000;
/** Presupuesto total de la síntesis (reintentos y respaldos incluidos). */
const BUDGET_MS = 170000;
/** Esperas entre reintentos del mismo modelo ante 429/5xx (más un poco de azar). */
let RETRY_DELAYS_MS = [2000, 5000];

/** La traducción es una tarea simple: debe terminar rápido o fallar con un mensaje claro. */
const TRANSLATE_BUDGET_MS = 75000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class LlmError extends Error {
  constructor(code, message, status = 502, httpStatus = 0, detail = '') {
    super(message);
    this.code = code;
    this.status = status;
    this.httpStatus = httpStatus;
    this.detail = detail;
  }
}

function isConfigured() {
  return Boolean(config.llm.key);
}

const PROVIDER_NAME = { gemini: 'Google Gemini', claude: 'Anthropic Claude' };
const providerName = () => PROVIDER_NAME[config.llm.provider] || 'El proveedor de IA';

/**
 * Resumen corto del error que devolvió el proveedor (sin datos clínicos: los
 * proveedores no repiten el contenido de la solicitud en sus errores).
 * Gemini: { error: { code, status, message, details:[{ reason }] } }
 * Anthropic: { error: { type, message } }
 */
function providerError(data) {
  const e = data && typeof data === 'object' ? data.error : null;
  if (!e || typeof e !== 'object') return { detail: '', reason: '' };
  const details = Array.isArray(e.details) ? e.details : [];
  const info = details.find((d) => d && typeof d.reason === 'string');
  const label = [e.status || e.type, e.message].filter((x) => typeof x === 'string' && x).join(': ');
  const detail = label
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[clave]')
    .replace(/sk-ant-[0-9A-Za-z_-]+/g, '[clave]')
    .replace(/\s+/g, ' ')
    .slice(0, 220);
  return { detail, reason: info ? info.reason : '' };
}

function httpError(st, data) {
  const { detail, reason } = providerError(data);
  const who = providerName();
  const tail = detail ? ` Respuesta del proveedor: «${detail}».` : '';
  if (st === 401 || st === 403 || reason === 'API_KEY_INVALID' || /api key/i.test(detail)) {
    return new LlmError('llm_auth', `${who} rechazó la clave (LLM_API_KEY, ${st}). Cópiala de nuevo, sin espacios, en Render → Environment.${tail}`, 502, st, detail);
  }
  if (st === 404) {
    return new LlmError('llm_model', `${who}: el modelo no existe o tu cuenta no tiene acceso (404).${tail}`, 502, st, detail);
  }
  if (st === 429) {
    return new LlmError('llm_rate_limit', `${who}: límite de uso alcanzado (429). Espera un minuto e intenta de nuevo.${tail}`, 503, st, detail);
  }
  if (st >= 500) {
    return new LlmError('llm_unavailable', `${who} está saturado o caído (${st}). Intenta de nuevo en unos minutos.${tail}`, 503, st, detail);
  }
  if (st === 400 && /FAILED_PRECONDITION/.test(detail)) {
    return new LlmError('llm_precondition', `${who} no permite usar la API con esta cuenta (región o facturación).${tail}`, 502, st, detail);
  }
  return new LlmError('llm_bad_request', `${who} devolvió un error (${st}).${tail}`, 502, st, detail);
}

async function requestJson(url, { method = 'POST', headers = {}, body, timeoutMs = TIMEOUT_MS } = {}) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json', ...headers } : headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    throw new LlmError(
      timeout ? 'llm_timeout' : 'llm_network',
      timeout ? 'El modelo tardó demasiado en responder. Intenta de nuevo.' : `No se pudo contactar a ${providerName()} desde el servidor.`,
      504
    );
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) throw httpError(res.status, data);
  return data || {};
}

const postJson = (url, headers, body) => requestJson(url, { headers, body });

/* ── Descubrimiento de modelos de Gemini ──────────────────────── */
const MODELS_TTL_MS = 60 * 60 * 1000;
let modelsCache = { at: 0, list: null };

/** Ordena los modelos de texto: Flash estable más nuevo primero, luego Flash-Lite, luego el resto. */
function rankGeminiModels(names) {
  const usable = names.filter(
    (n) => /^gemini-/.test(n) && !/(embed|image|imagen|tts|audio|live|vision|robotics|computer|aqa|learnlm|native)/i.test(n)
  );
  const version = (n) => {
    const m = n.match(/^gemini-(\d+(?:\.\d+)?)/);
    return m ? parseFloat(m[1]) : 0;
  };
  const tier = (n) => (/flash/.test(n) && !/lite/.test(n) ? 0 : /flash-lite/.test(n) ? 1 : /pro/.test(n) ? 2 : 3);
  const unstable = (n) => (/(preview|exp|latest|\d{2}-\d{2}|-\d{3}$)/.test(n) ? 1 : 0);
  return [...new Set(usable)].sort(
    (a, b) => unstable(a) - unstable(b) || tier(a) - tier(b) || version(b) - version(a) || a.localeCompare(b)
  );
}

/** Modelos de Gemini que la clave puede usar con generateContent (en caché 1 h). */
async function listGeminiModels({ fresh = false } = {}) {
  if (!fresh && modelsCache.list && Date.now() - modelsCache.at < MODELS_TTL_MS) return modelsCache.list;
  const names = [];
  let pageToken = '';
  for (let page = 0; page < 5; page++) {
    const q = new URLSearchParams({ pageSize: '1000' });
    if (pageToken) q.set('pageToken', pageToken);
    const data = await requestJson(`https://generativelanguage.googleapis.com/v1beta/models?${q}`, {
      method: 'GET',
      headers: { 'x-goog-api-key': config.llm.key },
      timeoutMs: 15000,
    });
    for (const m of Array.isArray(data.models) ? data.models : []) {
      const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
      if (m && typeof m.name === 'string' && methods.includes('generateContent')) names.push(m.name.replace(/^models\//, ''));
    }
    pageToken = data.nextPageToken || '';
    if (!pageToken) break;
  }
  modelsCache = { at: Date.now(), list: rankGeminiModels(names) };
  return modelsCache.list;
}

/** Contenido de un mensaje: texto plano o lista de partes { type: 'text'|'image' }. */
function contentParts(content) {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
}

/** Mensaje del usuario: instrucciones + transcripción y, si hay, cada imagen con su rótulo. */
function userContent(transcript, fechaConsulta, images) {
  const text = buildUserPrompt(transcript, fechaConsulta, images);
  if (!images || !images.length) return text;
  const parts = [{ type: 'text', text }];
  for (const img of images) {
    parts.push({ type: 'text', text: `IMAGEN ${img.n} — ${img.tipo}${img.pieza ? ` · pieza indicada: ${img.pieza}` : ''}` });
    parts.push({ type: 'image', mime: img.mime, data: img.data });
  }
  return parts;
}

/* ── Gemini (Google AI) ───────────────────────────────────────── */
/** Modelos que rechazaron el ajuste de razonamiento: se les vuelve a llamar sin él. */
const noThinkingConfig = new Set();

/**
 * Menos razonamiento interno para tareas simples (traducción): Gemini 3 usa
 * thinkingLevel; Gemini 2.5 Flash/Flash-Lite, thinkingBudget 0. Otros: nada.
 */
function lowThinkingFor(model) {
  if (noThinkingConfig.has(model)) return null;
  if (/^gemini-([3-9]|\d{2,})/.test(model)) return { thinkingLevel: 'low' };
  if (/^gemini-2\.5-flash/.test(model)) return { thinkingBudget: 0 };
  return null;
}

async function callGemini(messages, model, system = SYSTEM_PROMPT, opts = {}) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: messages.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: contentParts(m.content).map((p) =>
        p.type === 'image' ? { inlineData: { mimeType: p.mime, data: p.data } } : { text: p.text }
      ),
    })),
    generationConfig: { responseMimeType: 'application/json' },
  };
  const thinking = opts.lowThinking ? lowThinkingFor(model) : null;
  if (thinking) body.generationConfig.thinkingConfig = thinking;
  let data;
  try {
    data = await requestJson(url, { headers: { 'x-goog-api-key': config.llm.key }, body, timeoutMs: opts.timeoutMs });
  } catch (err) {
    // Si el modelo no acepta el ajuste de razonamiento, se repite sin él.
    if (thinking && err instanceof LlmError && err.code === 'llm_bad_request' && /think/i.test(err.detail || '')) {
      noThinkingConfig.add(model);
      delete body.generationConfig.thinkingConfig;
      data = await requestJson(url, { headers: { 'x-goog-api-key': config.llm.key }, body, timeoutMs: opts.timeoutMs });
    } else {
      throw err;
    }
  }
  if (data.promptFeedback && data.promptFeedback.blockReason) {
    throw new LlmError('llm_blocked', 'El proveedor de IA bloqueó la solicitud. Revisa la transcripción.', 502);
  }
  const cand = Array.isArray(data.candidates) ? data.candidates[0] : null;
  const parts = (cand && cand.content && cand.content.parts) || [];
  const text = parts.filter((p) => p && !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
  if (!text) {
    const reason = cand && cand.finishReason ? cand.finishReason : 'sin contenido';
    throw new LlmError('llm_empty', `El modelo no devolvió contenido (${reason}).`, 502);
  }
  return text;
}

/* ── Claude (Anthropic) ───────────────────────────────────────── */
async function callClaude(messages, model, system = SYSTEM_PROMPT, opts = {}) {
  const body = {
    model,
    max_tokens: 8000,
    system,
    messages: messages.map((m) => ({
      role: m.role,
      content:
        typeof m.content === 'string'
          ? m.content
          : contentParts(m.content).map((p) =>
              p.type === 'image'
                ? { type: 'image', source: { type: 'base64', media_type: p.mime, data: p.data } }
                : { type: 'text', text: p.text }
            ),
    })),
  };
  const data = await requestJson('https://api.anthropic.com/v1/messages', {
    headers: { 'x-api-key': config.llm.key, 'anthropic-version': '2023-06-01' },
    body,
    timeoutMs: opts.timeoutMs,
  });
  const blocks = Array.isArray(data.content) ? data.content : [];
  const text = blocks.filter((b) => b && b.type === 'text').map((b) => b.text).join('');
  if (!text) throw new LlmError('llm_empty', `El modelo no devolvió contenido (${data.stop_reason || 'sin contenido'}).`, 502);
  return text;
}

function callOnce(messages, model, system, opts) {
  return config.llm.provider === 'claude' ? callClaude(messages, model, system, opts) : callGemini(messages, model, system, opts);
}

/** 429, 5xx, caída de red o tiempo agotado: vale la pena reintentar. */
function isTransient(err) {
  return ['llm_rate_limit', 'llm_unavailable', 'llm_timeout', 'llm_network'].includes(err.code);
}

/**
 * Llama al modelo con reintentos (backoff con azar). Si sigue fallando por
 * saturación, límite o porque el modelo no existe, pasa al siguiente modelo;
 * con Gemini, si se agotan, consulta qué modelos tiene la clave y prueba esos.
 * Devuelve { text, model } para reutilizar el modelo que respondió.
 */
async function callResilient(messages, models, deadline, { discover = true, system, lowThinking = false, timeoutMs } = {}) {
  const queue = [...models];
  const tried = new Set();
  let bestErr = null;
  let discovered = !discover || config.llm.provider !== 'gemini';
  const remember = (err) => {
    // Un 404 de un respaldo no debe tapar el error real (p. ej. 503 del principal).
    if (!bestErr || bestErr.code === 'llm_model' || err.code !== 'llm_model') bestErr = err;
  };

  while (Date.now() < deadline) {
    if (!queue.length) {
      if (discovered) break;
      discovered = true;
      try {
        const available = await listGeminiModels();
        queue.push(...available.filter((m) => !tried.has(m)).slice(0, 3));
        log.info('llm_models_discovered', { provider: 'gemini', items: available.length, model: queue[0] || '' });
      } catch (err) {
        if (err instanceof LlmError) remember(err);
        log.warn('llm_models_list_failed', { status: err.httpStatus, code: err.code });
      }
      if (!queue.length) break;
    }
    const model = queue.shift();
    if (tried.has(model)) continue;
    tried.add(model);

    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      if (Date.now() > deadline) break;
      try {
        const left = deadline - Date.now();
        const text = await callOnce(messages, model, system, {
          lowThinking,
          timeoutMs: Math.max(5000, Math.min(timeoutMs || TIMEOUT_MS, left)),
        });
        return { text, model };
      } catch (err) {
        if (!(err instanceof LlmError)) throw err;
        remember(err);
        log.warn('llm_call_failed', {
          provider: config.llm.provider, model, status: err.httpStatus, code: err.code, attempt: attempt + 1, reason: err.detail,
        });
        if (err.code === 'llm_model') break; // siguiente modelo
        if (!isTransient(err)) throw err; // clave inválida, región, solicitud rechazada…
        if (err.code === 'llm_rate_limit' && attempt >= 1) break; // cuota del modelo: probar otro
        if (attempt < RETRY_DELAYS_MS.length) {
          const wait = RETRY_DELAYS_MS[attempt] + Math.floor(Math.random() * 1000);
          if (Date.now() + wait > deadline) break;
          await sleep(wait);
        }
      }
    }
  }
  throw bestErr || new LlmError('llm_timeout', 'El modelo tardó demasiado en responder. Intenta de nuevo.', 504);
}

/**
 * Genera la nota SOAP + plan a partir de la transcripción.
 * Devuelve el objeto crudo (sin normalizar) ya parseado como JSON.
 */
async function synthesize({ transcript, fechaConsulta, images = [] }) {
  if (!isConfigured()) {
    throw new LlmError('llm_not_configured', 'La síntesis no está configurada en el servidor (LLM_API_KEY).', 503);
  }
  const started = Date.now();
  const deadline = started + BUDGET_MS;
  const models = [config.llm.model, ...config.llm.fallbackModels];
  const messages = [{ role: 'user', content: userContent(transcript, fechaConsulta, images) }];
  let { text, model } = await callResilient(messages, models, deadline);
  let parsed = extractJson(text);
  if (!parsed.ok) {
    log.warn('llm_invalid_json_retry', { provider: config.llm.provider, model });
    messages.push({ role: 'assistant', content: text.slice(0, 20000) });
    messages.push({ role: 'user', content: JSON_RETRY_MESSAGE });
    ({ text, model } = await callResilient(messages, [model], deadline + 60000));
    parsed = extractJson(text);
    if (!parsed.ok) throw new LlmError('llm_bad_json', 'El modelo no devolvió un JSON válido. Intenta de nuevo.', 502);
  }
  log.info('llm_synthesis_ok', { provider: config.llm.provider, model, ms: Date.now() - started, items: images.length });
  return parsed.value;
}

/**
 * Traduce al inglés los textos de una nota ya normalizada. Devuelve el JSON
 * crudo del modelo ({ edad, S, O, A, P, proxima_cita, plan:[{descripcion}],
 * advertencias, hallazgos_imagen }); quien llama lo combina con la nota.
 */
async function translate(note) {
  return (await translateWithModel(note)).value;
}

async function translateWithModel(note) {
  if (!isConfigured()) {
    throw new LlmError('llm_not_configured', 'La IA no está configurada en el servidor (LLM_API_KEY).', 503);
  }
  const source = {
    edad: note.edad,
    S: note.S,
    O: note.O,
    A: note.A,
    P: note.P,
    proxima_cita: note.proxima_cita,
    plan: (note.plan || []).map((it) => ({ descripcion: it.descripcion })),
    advertencias: note.advertencias || [],
    hallazgos_imagen: note.hallazgos_imagen || [],
  };
  const started = Date.now();
  const deadline = started + TRANSLATE_BUDGET_MS;
  const models = config.llm.translateModels;
  const opts = { system: TRANSLATE_SYSTEM_PROMPT, lowThinking: true, timeoutMs: 45000, discover: false };
  const messages = [{ role: 'user', content: buildTranslateUserPrompt(source) }];
  let { text, model } = await callResilient(messages, models, deadline, opts);
  let parsed = extractJson(text);
  if (!parsed.ok) {
    messages.push({ role: 'assistant', content: text.slice(0, 20000) });
    messages.push({ role: 'user', content: 'Return ONLY the complete, valid JSON object with all keys, no extra text.' });
    ({ text, model } = await callResilient(messages, [model], Date.now() + 30000, opts));
    parsed = extractJson(text);
    if (!parsed.ok) throw new LlmError('llm_bad_json', 'La traducción no devolvió un JSON válido. Intenta de nuevo.', 502);
  }
  log.info('llm_translate_ok', { provider: config.llm.provider, model, ms: Date.now() - started });
  return { value: parsed.value, model };
}

/**
 * Prueba de conexión para el menú de ajustes: lista los modelos disponibles
 * (Gemini) y genera una nota con una consulta ficticia por el camino real.
 */
async function diagnose() {
  const out = {
    provider: config.llm.provider,
    model: config.llm.model,
    fallbacks: config.llm.fallbackModels,
    configured: isConfigured(),
    available: null,
    listError: '',
    test: null,
  };
  if (!out.configured) {
    out.test = { ok: false, message: 'Falta LLM_API_KEY en el servidor (Render → Environment).' };
    return out;
  }
  if (config.llm.provider === 'gemini') {
    try {
      out.available = (await listGeminiModels({ fresh: true })).slice(0, 12);
    } catch (err) {
      out.listError = err.message;
    }
  }
  const started = Date.now();
  try {
    const messages = [{ role: 'user', content: buildUserPrompt('Doctora: Paciente de prueba, control de rutina. Sin hallazgos. Próxima cita en seis meses.', '2026-01-15') }];
    const { text, model } = await callResilient(messages, [config.llm.model, ...config.llm.fallbackModels], started + 90000);
    const ok = extractJson(text).ok;
    out.test = { ok, model, ms: Date.now() - started, message: ok ? 'La IA respondió correctamente.' : 'La IA respondió, pero no con JSON válido.' };
  } catch (err) {
    out.test = { ok: false, ms: Date.now() - started, code: err.code, message: err.message };
  }
  const t0 = Date.now();
  try {
    const { model } = await translateWithModel({ edad: '34 años', S: 'Niega dolor nocturno.', plan: [{ descripcion: 'Resina compuesta' }], advertencias: [], hallazgos_imagen: [] });
    out.translate = { ok: true, model, ms: Date.now() - t0, message: 'La traducción al inglés funciona.' };
  } catch (err) {
    out.translate = { ok: false, ms: Date.now() - t0, code: err.code, message: err.message };
  }
  log.info('llm_diagnose', { provider: out.provider, model: out.test.model || out.model, code: out.test.ok ? 'ok' : out.test.code });
  return out;
}

module.exports = {
  synthesize, translate, diagnose, isConfigured, LlmError,
  _test: {
    callResilient, isTransient, rankGeminiModels, providerError, userContent,
    setRetryDelays: (d) => { RETRY_DELAYS_MS = d; },
    resetModelsCache: () => { modelsCache = { at: 0, list: null }; },
  },
};
