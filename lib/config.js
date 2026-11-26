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

function trustProxy() {
  const raw = env('TRUST_PROXY');
  if (!raw) return false;
  if (/^\d+$/.test(raw)) return parseInt(raw, 10);
  if (raw === 'true') return true;
  return raw;
}

module.exports = Object.freeze({
  version: require('../package.json').version,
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
    model: env('LLM_MODEL') || DEFAULT_MODELS[provider],
    key: env('LLM_API_KEY'),
  }),
  sheets: Object.freeze({
    url: env('GOOGLE_SCRIPT_URL'),
    token: env('SHEETS_TOKEN'),
  }),
});
