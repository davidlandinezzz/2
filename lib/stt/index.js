'use strict';

const config = require('../config');
const deepgram = require('./deepgram');
const google = require('./google');
const { SttError } = require('./errors');

const PROVIDERS = { deepgram, google };

function provider() {
  return PROVIDERS[config.stt.provider] || deepgram;
}

module.exports = { provider, SttError };
