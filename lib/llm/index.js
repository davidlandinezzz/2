'use strict';

const config = require('../config');
const log = require('../log');
const { extractJson } = require('../normalize');
const { SYSTEM_PROMPT, buildUserPrompt, JSON_RETRY_MESSAGE } = require('./prompt');

const TIMEOUT_MS = 120000;

class LlmError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.code = code;
    this.status = status;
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
    log.warn('llm_http_error', { provider: config.llm.provider, status: res.status });
    if (res.status === 401 || res.status === 403) {
      throw new LlmError('llm_auth', 'El proveedor de IA rechazó la clave (LLM_API_KEY).', 502);
    }
    if (res.status === 404) {
      throw new LlmError('llm_model', `El modelo "${config.llm.model}" no existe o no está disponible (LLM_MODEL).`, 502);
    }
    if (res.status === 429) {
      throw new LlmError('llm_rate_limit', 'Límite de uso del proveedor de IA alcanzado. Espera un momento e intenta de nuevo.', 503);
    }
    if (res.status >= 500 || res.status === 529) {
      throw new LlmError('llm_unavailable', 'El proveedor de IA no está disponible en este momento. Intenta de nuevo.', 503);
    }
    throw new LlmError('llm_bad_request', `El proveedor de IA devolvió un error (${res.status}).`, 502);
  }
  return data || {};
}

/* ── Gemini (Google AI) ───────────────────────────────────────── */
async function callGemini(messages) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.llm.model)}:generateContent`;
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
async function callClaude(messages) {
  const body = {
    model: config.llm.model,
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

function call(messages) {
  return config.llm.provider === 'claude' ? callClaude(messages) : callGemini(messages);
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
  const messages = [{ role: 'user', content: buildUserPrompt(transcript, fechaConsulta) }];
  let text = await call(messages);
  let parsed = extractJson(text);
  if (!parsed.ok) {
    log.warn('llm_invalid_json_retry', { provider: config.llm.provider });
    messages.push({ role: 'assistant', content: text.slice(0, 20000) });
    messages.push({ role: 'user', content: JSON_RETRY_MESSAGE });
    text = await call(messages);
    parsed = extractJson(text);
    if (!parsed.ok) throw new LlmError('llm_bad_json', 'El modelo no devolvió un JSON válido. Intenta de nuevo.', 502);
  }
  log.info('llm_synthesis_ok', { provider: config.llm.provider, model: config.llm.model, ms: Date.now() - started });
  return parsed.value;
}

module.exports = { synthesize, isConfigured, LlmError };
