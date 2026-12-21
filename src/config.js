'use strict';
// Central configuration. Secrets come from the environment only.
// A tiny .env loader is included so `npm start` works without dependencies;
// real environment variables always win over .env values.
const fs = require('fs');
const path = require('path');

function loadDotEnv(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (!m || line.trim().startsWith('#')) continue;
      const [, key, raw] = m;
      if (process.env[key] !== undefined) continue;
      process.env[key] = raw.replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch {
    // No .env file: fine, environment-only configuration.
  }
}
loadDotEnv(path.join(__dirname, '..', '.env'));

function env(name, fallback = undefined) {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

const config = {
  port: Number(env('PORT', '3000')),
  host: env('HOST', '0.0.0.0'),
  nodeEnv: env('NODE_ENV', 'development'),
  publicBaseUrl: env('PUBLIC_BASE_URL', '').replace(/\/$/, ''),
  dataDir: path.resolve(env('DATA_DIR', path.join(__dirname, '..', 'data'))),
  sessionTimeoutMs: Number(env('SESSION_TIMEOUT_MS', String(30 * 60 * 1000))),

  linq: {
    apiKey: env('LINQ_API_KEY', ''),
    baseUrl: env('LINQ_BASE_URL', 'https://api.linqapp.com/api/partner/v3').replace(/\/$/, ''),
    webhookSecret: env('LINQ_WEBHOOK_SECRET', ''),
  },

  llm: {
    provider: env('LLM_PROVIDER', 'mock'),
    timeoutMs: Number(env('LLM_TIMEOUT_MS', '12000')),
    geminiApiKey: env('GEMINI_API_KEY', ''),
    geminiModel: env('GEMINI_MODEL', 'gemini-2.5-flash'),
    geminiBaseUrl: env('GEMINI_BASE_URL', 'https://generativelanguage.googleapis.com/v1beta'),
    openaiApiKey: env('OPENAI_API_KEY', ''),
    openaiBaseUrl: env('OPENAI_BASE_URL', 'https://api.openai.com/v1'),
    openaiModel: env('OPENAI_MODEL', 'gpt-4o-mini'),
    temperature: Number(env('LLM_TEMPERATURE', '0.7')),
  },
};

module.exports = config;
