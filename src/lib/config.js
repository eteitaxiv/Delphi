import fs from 'node:fs';
import path from 'node:path';

const MODELS = new Set(['exa', 'exa-fast', 'exa-pro', 'exa-research']);

const DEFAULTS = {
  EXA_API_KEY: '',
  EXA_MODEL: 'exa',
  SYSTEM_PROMPT: 'Prefer primary and official sources. Research the web and answer the user’s question directly and concisely. Always cite the most relevant sources inline using [n] markers matching the source list.',
  USER_LOCATION: 'TR',
  INCLUDE_SOURCE_TEXT: false,
  FOLLOWUP_SUGGESTIONS: true,
  FOLLOWUP_MODEL: 'exa-fast',
  PORT: '8585',
  DATA_DIR: 'data',
  LOG_LEVEL: 'info'
};

export const KNOWN_KEYS = new Set(Object.keys(DEFAULTS));

function readDotEnv(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const rawLine of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (value.includes(' #')) value = value.split(' #')[0].trim();
    out[key] = value;
  }
  return out;
}

export function loadConfig({ env = process.env, dotenv = null } = {}) {
  const fileValues = dotenv ? readDotEnv(dotenv) : {};
  const raw = { ...DEFAULTS, ...fileValues, ...env };
  const config = {
    exaApiKey: raw.EXA_API_KEY,
    model: raw.EXA_MODEL,
    systemPrompt: raw.SYSTEM_PROMPT || DEFAULTS.SYSTEM_PROMPT,
    userLocation: raw.USER_LOCATION,
    includeSourceText: String(raw.INCLUDE_SOURCE_TEXT).toLowerCase() === 'true',
    followupSuggestions: String(raw.FOLLOWUP_SUGGESTIONS).toLowerCase() === 'true',
    followupModel: raw.FOLLOWUP_MODEL,
    port: Number.parseInt(raw.PORT, 10),
    dataDir: raw.DATA_DIR,
    logLevel: raw.LOG_LEVEL
  };

  const warnings = [];
  for (const key of Object.keys({ ...fileValues, ...env })) {
    if (!KNOWN_KEYS.has(key) && !key.startsWith('npm_') && key !== 'TZ') {
      warnings.push(`Unknown environment variable "${key}" — possible typo.`);
    }
  }
  if (!MODELS.has(config.model)) warnings.push(`EXA_MODEL "${config.model}" is not one of exa, exa-fast, exa-pro, exa-research; using it as-is.`);
  if (!config.exaApiKey) warnings.push('EXA_API_KEY is empty — /api/health reports unhealthy until it is set in .env.');
  config.databasePath = path.resolve(config.dataDir, 'delphi.db');

  return { config, warnings };
}

export default loadConfig;
