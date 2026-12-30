'use strict';

require('dotenv').config();

const env = (key, fallback = '') => {
  const v = process.env[key];
  return (v === undefined || v === null ? fallback : String(v)).trim();
};

const DEFAULT_MODELS = {
  gemini: 'gemini-3.8-flash',
  claude: 'claude-sonnet-5-5',
};

function llmProvider() {
  const p = env('LLM_PROVIDER', 'gemini').toLowerCase();
  if (p === 'anthropic') return 'claude';
  if (p === 'google') return 'gemini';
  return p === 'claude' ? 'claude' : 'gemini';
}

const provider = llmProvider();

/*
 * Modelos de respaldo: si el principal está saturado (429/5xx) o no existe (404)
 * se prueba el siguiente. LLM_FALLBACK_MODELS="a,b" los reemplaza; "none" los desactiva.
 */
const DEFAULT_FALLBACKS = {
  gemini: ['gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-2.5-flash'],
  claude: [],
};

function fallbackModels(primary) {
  const raw = env('LLM_FALLBACK_MODELS');
  if (/^none$/i.test(raw)) return [];
  const list = raw ? raw.split(',').map((m) => m.trim()).filter(Boolean) : DEFAULT_FALLBACKS[provider];
  return [...new Set(list)].filter((m) => m !== primary);
}

const primaryModel = env('LLM_MODEL') || DEFAULT_MODELS[provider];

/*
 * Modelos para traducir el reporte al inglés: primero uno rápido y económico
 * (la traducción no necesita el modelo más potente) y luego los de la síntesis.
 * LLM_TRANSLATE_MODELS="a,b" los reemplaza.
 */
const DEFAULT_TRANSLATE_FIRST = { gemini: ['gemini-3.5-flash-lite'], claude: ['claude-haiku-5-5'] };

function translateModels() {
  const raw = env('LLM_TRANSLATE_MODELS');
  const first = raw ? raw.split(',').map((m) => m.trim()).filter(Boolean) : DEFAULT_TRANSLATE_FIRST[provider];
  return [...new Set([...first, primaryModel, ...fallbackModels(primaryModel)])];
}

function trustProxy() {
  const raw = env('TRUST_PROXY');
  if (!raw) return false;
  if (/^\d+$/.test(raw)) return parseInt(raw, 10);
  if (raw === 'true') return true;
  return raw;
}

module.exports = Object.freeze({
  version: require('../package.json').version,
  // Render define RENDER_GIT_COMMIT en cada despliegue; sirve para saber qué versión corre.
  commit: env('RENDER_GIT_COMMIT').slice(0, 7),
  port: parseInt(env('PORT', '3000'), 10) || 3000,
  appPassword: env('APP_PASSWORD'),
  trustProxy: trustProxy(),
  stt: Object.freeze({
    provider: env('STT_PROVIDER', 'deepgram').toLowerCase() === 'google' ? 'google' : 'deepgram',
    deepgramKey: env('DEEPGRAM_API_KEY'),
    googleKey: env('GOOGLE_STT_API_KEY'),
  }),
  llm: Object.freeze({
    provider,
    model: primaryModel,
    fallbackModels: Object.freeze(fallbackModels(primaryModel)),
    translateModels: Object.freeze(translateModels()),
    key: env('LLM_API_KEY'),
  }),
  sheets: Object.freeze({
    url: env('GOOGLE_SCRIPT_URL'),
    token: env('SHEETS_TOKEN'),
  }),
});
