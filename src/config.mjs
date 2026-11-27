// Rutas, perfiles y entorno. Todo configurable por variables de entorno para poder
// probar con un `agy` simulado sin tocar el estado real del usuario.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Fusión profunda: los objetos planos se combinan recursivamente; arrays y escalares se reemplazan. */
export function deepMerge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) return Array.isArray(override) ? [...override] : override;
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = isPlainObject(v)
      ? deepMerge(isPlainObject(out[k]) ? out[k] : {}, v)
      : Array.isArray(v) ? [...v] : v;
  }
  return out;
}

export function defaultStateDir({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  if (env.AGY_DELEGATE_STATE) return env.AGY_DELEGATE_STATE;
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'win32') return p.join(env.LOCALAPPDATA || p.join(home, 'AppData', 'Local'), 'agy-delegate', 'state');
  if (platform === 'darwin') return p.join(home, 'Library', 'Application Support', 'agy-delegate', 'state');
  return p.join(env.XDG_STATE_HOME || p.join(home, '.local', 'state'), 'agy-delegate');
}

export function defaultConfigDir({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  if (env.AGY_DELEGATE_CONFIG) return env.AGY_DELEGATE_CONFIG;
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'win32') return p.join(env.APPDATA || p.join(home, 'AppData', 'Roaming'), 'agy-delegate');
  if (platform === 'darwin') return p.join(home, 'Library', 'Application Support', 'agy-delegate');
  return p.join(env.XDG_CONFIG_HOME || p.join(home, '.config'), 'agy-delegate');
}

export function normalizePath(p, platform = process.platform) {
  const mod = platform === 'win32' ? path.win32 : path.posix;
  const resolved = platform === process.platform ? path.resolve(p) : mod.normalize(p);
  const root = mod.parse(resolved).root;
  const trimmed = resolved.length > root.length ? resolved.replace(/[\\/]+$/, '') : resolved;
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

export function samePath(a, b, platform = process.platform) {
  return normalizePath(a, platform) === normalizePath(b, platform);
}

export function isDevCheckout(root = ROOT) {
  return fs.existsSync(path.join(root, '.git'));
}

export function loadConfig(env = process.env) {
  const configDir = path.resolve(defaultConfigDir({ platform: process.platform, env, home: os.homedir() }));
  const userConfigFiles = [];
  const loadJsonMerged = (name) => {
    let data = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', name), 'utf8'));
    const userFile = path.join(configDir, name);
    if (fs.existsSync(userFile)) {
      // "$replace": claves que sustituyen por completo a las del paquete en lugar de fusionarse
      // (init lo usa para groups/tiers/fallback: un plan sin Argon no debe heredar el grupo Argon).
      const { $replace = [], ...user } = JSON.parse(fs.readFileSync(userFile, 'utf8'));
      data = deepMerge(data, user);
      for (const k of $replace) if (k in user) data[k] = user[k];
      userConfigFiles.push(userFile);
    }
    return data;
  };
  const profiles = loadJsonMerged('profiles.json');
  const models = loadJsonMerged('models.json');
  // AGY_DELEGATE_LIMITS (JSON) permite ajustar límites sin editar el archivo (pruebas, casos puntuales).
  const limits = { ...profiles.limits, ...(env.AGY_DELEGATE_LIMITS ? JSON.parse(env.AGY_DELEGATE_LIMITS) : {}) };
  // AGY_DELEGATE_SANDBOX=0|1 cambia el sandbox solo para ese proceso (pruebas o una sesión puntual).
  if (env.AGY_DELEGATE_SANDBOX === '0' || env.AGY_DELEGATE_SANDBOX === '1') profiles.sandbox = { ...profiles.sandbox, enabled: env.AGY_DELEGATE_SANDBOX === '1' };
  if (env.AGY_DELEGATE_USAGE_CACHE_SEC !== undefined) models.quota = { ...models.quota, cacheSec: Number(env.AGY_DELEGATE_USAGE_CACHE_SEC) };

  const preferredStateDir = path.resolve(defaultStateDir({ platform: process.platform, env, home: os.homedir() }));
  const legacyPath = path.join(ROOT, '.state');
  const legacyState = !env.AGY_DELEGATE_STATE && fs.existsSync(legacyPath) && !fs.existsSync(preferredStateDir);
  const stateDir = legacyState ? legacyPath : preferredStateDir;

  const cliCmd = env.AGY_DELEGATE_CLI
    || (isDevCheckout(ROOT) ? `node "${path.join(ROOT, 'bin', 'agy-delegate.mjs').replace(/\\/g, '/')}"` : 'agy-delegate');

  return {
    profiles,
    models,
    limits,
    schemaPath: path.join(ROOT, 'config', 'report.schema.json'),
    configDir,
    userConfigFiles,
    stateDir,
    legacyState,
    cliCmd,
    sessionsDir: path.join(stateDir, 'sessions'),
    runsDir: path.join(stateDir, 'runs'),
    workspacesDir: path.join(stateDir, 'ws'),
    ledgerPath: path.join(stateDir, 'ledger.jsonl'),
    // Perfil habitual de agy del usuario: así se pueden reanudar sus conversaciones, también las creadas
    // fuera del puente. Se usa SOLO para comprobar que una conversación existe.
    agyHome: path.resolve(env.AGY_DELEGATE_AGY_HOME || path.join(os.homedir(), '.gemini', 'antigravity-cli')),
    // HOME cuyas rutas de credenciales se deniegan a agy (configurable para pruebas).
    userHome: env.AGY_DELEGATE_USER_HOME || os.homedir(),
    // Comando agy como array JSON (permite ["node","test/fake-agy.mjs"] en pruebas).
    agyCmd: env.AGY_DELEGATE_AGY_CMD ? JSON.parse(env.AGY_DELEGATE_AGY_CMD) : ['agy'],
  };
}

// Variables que harían que agy usara facturación por tokens (API key / ADC) en lugar de la
// suscripción, o que exponen credenciales innecesarias al agente.
const STRIP_EXACT = new Set([
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_API_KEY', 'AGY_ADC_AUTH', 'GOOGLE_APPLICATION_CREDENTIALS',
  'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'GH_TOKEN', 'NPM_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN',
]);
const STRIP_RE = /(_TOKEN|_SECRET|_PASSWORD|_API_KEY|_ACCESS_KEY|^AWS_|^AZURE_)/i;

export function sanitizedEnv(env = process.env) {
  /** @type {Record<string, string>} */
  const out = {};
  const removed = [];
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith('AGY_DELEGATE_') || k.startsWith('FAKE_AGY_')) { out[k] = v; continue; }
    if (STRIP_EXACT.has(k.toUpperCase()) || STRIP_RE.test(k)) { removed.push(k); continue; }
    out[k] = v;
  }
  return { env: out, removed };
}
