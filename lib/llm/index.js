'use strict';

const config = require('../config');
const log = require('../log');
const { extractJson } = require('../normalize');
const { SYSTEM_PROMPT, buildUserPrompt, JSON_RETRY_MESSAGE } = require('./prompt');

const TIMEOUT_MS = 90000;
/** Presupuesto total de la síntesis (reintentos y respaldos incluidos). */
const BUDGET_MS = 170000;
/** Esperas entre reintentos del mismo modelo ante 429/5xx (más un poco de azar). */
const RETRY_DELAYS_MS = [2000, 5000];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class LlmError extends Error {
  constructor(code, message, status = 502, httpStatus = 0) {
    super(message);
    this.code = code;
    this.status = status;
    this.httpStatus = httpStatus;
  }
}

function isConfigured() {
  return Boolean(config.llm.key);
}

async function postJson(url, headers, body) {
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const timeout = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    throw new LlmError(
      timeout ? 'llm_timeout' : 'llm_network',
      timeout ? 'El modelo tardó demasiado en responder. Intenta de nuevo.' : 'No se pudo contactar al proveedor de IA.',
      504
    );
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const st = res.status;
    if (st === 401 || st === 403) {
      throw new LlmError('llm_auth', `El proveedor de IA rechazó la clave (LLM_API_KEY, ${st}). Revisa que esté bien copiada.`, 502, st);
    }
    if (st === 404) {
      throw new LlmError('llm_model', 'El modelo configurado no existe o no está disponible (LLM_MODEL).', 502, st);
    }
    if (st === 429) {
      throw new LlmError('llm_rate_limit', 'Límite de uso del proveedor de IA alcanzado. Espera un minuto e intenta de nuevo.', 503, st);
    }
    if (st >= 500) {
      throw new LlmError('llm_unavailable', `El proveedor de IA está saturado o caído (${st}). Intenta de nuevo en unos minutos.`, 503, st);
    }
    throw new LlmError('llm_bad_request', `El proveedor de IA devolvió un error (${st}).`, 502, st);
  }
  return data || {};
}

/* ── Gemini (Google AI) ───────────────────────────────────────── */
async function callGemini(messages, model) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
    generationConfig: { responseMimeType: 'application/json' },
  };
  const data = await postJson(url, { 'x-goog-api-key': config.llm.key }, body);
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
async function callClaude(messages, model) {
  const body = {
    model,
    max_tokens: 8000,
    system: SYSTEM_PROMPT,
    messages: messages.map((m) => ({ role: m.role, content: m.content })),
  };
  const data = await postJson(
    'https://api.anthropic.com/v1/messages',
    { 'x-api-key': config.llm.key, 'anthropic-version': '2023-06-01' },
    body
  );
  const blocks = Array.isArray(data.content) ? data.content : [];
  const text = blocks.filter((b) => b && b.type === 'text').map((b) => b.text).join('');
  if (!text) throw new LlmError('llm_empty', `El modelo no devolvió contenido (${data.stop_reason || 'sin contenido'}).`, 502);
  return text;
}

function callOnce(messages, model) {
  return config.llm.provider === 'claude' ? callClaude(messages, model) : callGemini(messages, model);
}

/** 429, 5xx, caída de red o tiempo agotado: vale la pena reintentar. */
function isTransient(err) {
  return ['llm_rate_limit', 'llm_unavailable', 'llm_timeout', 'llm_network'].includes(err.code);
}

/**
 * Llama al modelo con reintentos (backoff con azar) y, si sigue fallando por
 * saturación o el modelo no existe, pasa al siguiente modelo de respaldo.
 * Devuelve { text, model } para reutilizar el modelo que respondió.
 */
async function callResilient(messages, models, deadline) {
  let lastErr = null;
  for (const model of models) {
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      if (Date.now() > deadline) break;
      try {
        const text = await callOnce(messages, model);
        return { text, model };
      } catch (err) {
        if (!(err instanceof LlmError)) throw err;
        lastErr = err;
        log.warn('llm_call_failed', { provider: config.llm.provider, model, status: err.httpStatus, code: err.code, attempt: attempt + 1 });
        if (err.code === 'llm_model') break; // probar el siguiente modelo
        if (!isTransient(err)) throw err; // clave inválida, solicitud rechazada…
        if (attempt < RETRY_DELAYS_MS.length) {
          const wait = RETRY_DELAYS_MS[attempt] + Math.floor(Math.random() * 1000);
          if (Date.now() + wait > deadline) break;
          await sleep(wait);
        }
      }
    }
  }
  if (lastErr && lastErr.code === 'llm_model' && models.length > 1) {
    throw new LlmError('llm_model', 'Ninguno de los modelos configurados está disponible (LLM_MODEL / LLM_FALLBACK_MODELS).', 502, lastErr.httpStatus);
  }
  throw lastErr || new LlmError('llm_timeout', 'El modelo tardó demasiado en responder. Intenta de nuevo.', 504);
}

/**
 * Genera la nota SOAP + plan a partir de la transcripción.
 * Devuelve el objeto crudo (sin normalizar) ya parseado como JSON.
 */
async function synthesize({ transcript, fechaConsulta }) {
  if (!isConfigured()) {
    throw new LlmError('llm_not_configured', 'La síntesis no está configurada en el servidor (LLM_API_KEY).', 503);
  }
  const started = Date.now();
  const deadline = started + BUDGET_MS;
  const models = [config.llm.model, ...config.llm.fallbackModels];
  const messages = [{ role: 'user', content: buildUserPrompt(transcript, fechaConsulta) }];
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
  log.info('llm_synthesis_ok', { provider: config.llm.provider, model, ms: Date.now() - started });
  return parsed.value;
}

module.exports = { synthesize, isConfigured, LlmError, _test: { callResilient, isTransient } };
