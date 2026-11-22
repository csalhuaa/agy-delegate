// Rutas, perfiles y entorno. Todo configurable por variables de entorno para poder
// probar con un `agy` simulado sin tocar el estado real del usuario.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function loadConfig(env = process.env) {
  const profiles = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'profiles.json'), 'utf8'));
  const models = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'models.json'), 'utf8'));
  // AGY_BRIDGE_LIMITS (JSON) permite ajustar límites sin editar el archivo (pruebas, casos puntuales).
  const limits = { ...profiles.limits, ...(env.AGY_BRIDGE_LIMITS ? JSON.parse(env.AGY_BRIDGE_LIMITS) : {}) };
  // AGY_BRIDGE_SANDBOX=0|1 cambia el sandbox solo para ese proceso (pruebas o una sesión puntual).
  if (env.AGY_BRIDGE_SANDBOX === '0' || env.AGY_BRIDGE_SANDBOX === '1') profiles.sandbox = { ...profiles.sandbox, enabled: env.AGY_BRIDGE_SANDBOX === '1' };
  if (env.AGY_BRIDGE_USAGE_CACHE_SEC !== undefined) models.quota = { ...models.quota, cacheSec: Number(env.AGY_BRIDGE_USAGE_CACHE_SEC) };
  const stateDir = path.resolve(env.AGY_BRIDGE_STATE || path.join(ROOT, '.state'));
  return {
    profiles,
    models,
    limits,
    schemaPath: path.join(ROOT, 'config', 'report.schema.json'),
    stateDir,
    sessionsDir: path.join(stateDir, 'sessions'),
    runsDir: path.join(stateDir, 'runs'),
    workspacesDir: path.join(stateDir, 'ws'),
    ledgerPath: path.join(stateDir, 'ledger.jsonl'),
    // Perfil habitual de agy del usuario: así se pueden reanudar sus conversaciones, también las creadas
    // fuera del puente. Se usa SOLO para comprobar que una conversación existe.
    agyHome: path.resolve(env.AGY_BRIDGE_AGY_HOME || path.join(os.homedir(), '.gemini', 'antigravity-cli')),
    // HOME cuyas rutas de credenciales se deniegan a agy (configurable para pruebas).
    userHome: env.AGY_BRIDGE_USER_HOME || os.homedir(),
    // Comando agy como array JSON (permite ["node","test/fake-agy.mjs"] en pruebas).
    agyCmd: env.AGY_BRIDGE_AGY_CMD ? JSON.parse(env.AGY_BRIDGE_AGY_CMD) : ['agy'],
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
  const out = {};
  const removed = [];
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith('AGY_BRIDGE_') || k.startsWith('FAKE_AGY_')) { out[k] = v; continue; }
    if (STRIP_EXACT.has(k.toUpperCase()) || STRIP_RE.test(k)) { removed.push(k); continue; }
    out[k] = v;
  }
  return { env: out, removed };
}
