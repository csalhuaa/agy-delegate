// Ejecución de agy: proceso, timeout, cancelación en Windows y lectura de su log.
import fs from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';

const MAX_CAPTURE = 32 * 1024 * 1024;

export function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      // agy ignora SIGTERM (observado por otros integradores); /T /F mata también sus hijos.
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch { /* ya terminó */ }
}

export function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/**
 * Lanza agy y espera. `guard(logText)` se evalúa periódicamente sobre el log de agy y,
 * si devuelve un motivo, se aborta la ejecución (p. ej. permisos o modelo incorrectos).
 */
export function runAgy({ cmd, args, cwd, env, timeoutMs, logFile, streamFile, guard, onSpawn }) {
  return new Promise((resolve) => {
    const started = performance.now();
    const out = fs.createWriteStream(streamFile);
    let stdout = '';
    let stderr = '';
    let abortReason = null;
    let settled = false;
    let child;
    try {
      child = spawn(cmd[0], [...cmd.slice(1), ...args], {
        cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
      });
    } catch (e) {
      out.end();
      resolve({ exitCode: null, stdout, stderr, abortReason: 'spawn_error', spawnError: e.message, wallMs: 0 });
      return;
    }
    onSpawn?.(child.pid, (reason) => abort(reason));

    function abort(reason) {
      if (settled || abortReason) return;
      abortReason = reason;
      killTree(child.pid);
    }

    const watchdog = setTimeout(() => abort('timeout'), timeoutMs);
    const poll = setInterval(() => {
      if (!guard) return;
      let text = '';
      try { text = fs.readFileSync(logFile, 'utf8'); } catch { text = ''; }
      const reason = guard(text);
      if (reason) abort(reason);
    }, 400);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    // stream.jsonl se guarda por líneas completas y con credenciales ocultas.
    let pendingLine = '';
    child.stdout.on('data', (c) => {
      pendingLine += c;
      const nl = pendingLine.lastIndexOf('\n');
      if (nl >= 0) { out.write(redact(pendingLine.slice(0, nl + 1))); pendingLine = pendingLine.slice(nl + 1); }
      if (stdout.length < MAX_CAPTURE) stdout += c;
    });
    child.stderr.on('data', (c) => { if (stderr.length < MAX_CAPTURE) stderr += c; });

    const finish = (extra) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      clearInterval(poll);
      if (pendingLine) { out.write(redact(pendingLine)); pendingLine = ''; }
      out.end();
      // Último chequeo del log una vez terminado el proceso.
      if (!abortReason && guard && logFile) {
        try { abortReason = guard(fs.readFileSync(logFile, 'utf8')) || null; } catch { /* sin log */ }
      }
      resolve({ stdout, stderr, abortReason, wallMs: Math.round(performance.now() - started), ...extra });
    };
    child.on('error', (e) => finish({ exitCode: null, spawnError: e.message, abortReason: abortReason || 'spawn_error' }));
    child.on('close', (code) => finish({ exitCode: code }));
  });
}

const RE = {
  settings: /CLI settings initialized: permissions=(.*?), toolPermission=([\w-]+)/,
  workspace: /workspaceDirs=\[([^\]]*)\]/,
  start: /Print mode: starting \(promptLength=(\d+), model="([^"]*)", conversationID="([^"]*)"\)/,
  resuming: /Print mode: resuming conversation ([0-9a-f-]{36})/g,
  sending: /Print mode: conversation=([0-9a-f-]{36}), sending message/g,
  label: /Propagating selected model override to backend: label="([^"]+)"/g,
  notFound: /conversation [0-9a-f-]+ not found/i,
};

export function parseAgyLog(text) {
  const s = text.match(RE.settings);
  const w = text.match(RE.workspace);
  const st = text.match(RE.start);
  const all = (re) => [...text.matchAll(re)].map((m) => m[1]);
  return {
    toolPermission: s ? s[2] : null,
    workspaceDirs: w ? w[1].split(/\s+/).filter(Boolean) : null,
    requestedModel: st ? st[2] : null,
    requestedConversation: st ? st[3] || null : null,
    resumed: [...new Set(all(RE.resuming))],
    sentTo: [...new Set(all(RE.sending))],
    modelLabels: [...new Set(all(RE.label))],
    conversationNotFound: RE.notFound.test(text),
    // Ruta de facturación: Code Assist (suscripción) frente a la API de Gemini (pago por tokens).
    usedCodeAssist: /cloudcode-pa\.googleapis\.com/.test(text),
    usedGeminiApi: /generativelanguage\.googleapis\.com/.test(text),
    // "Print mode: enabling terminal sandbox for this session" (agy 1.5.14)
    sandbox: /enabling terminal sandbox/i.test(text),
  };
}

export const isGeminiLabel = (label) => /^Gemini\b/i.test(label);

const EXIT_CODE_RE = /Command exited with code (-?\d+)\./;

// Gemini puede leer .env y configuración local (trabaja en el entorno real), pero los valores de
// credenciales no deben acabar en resúmenes, run.json ni el ledger. Se ocultan los de claves con nombre
// sensible (KEY=valor, "key": "valor") y los tokens con formato reconocible.
const SECRET_KV_RE = /\b([A-Za-z0-9_.-]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIALS?|AUTHORIZATION)[A-Za-z0-9_.-]*)(["']?\s*[:=]\s*["']?)([^\s"',;}\]]{4,})/gi;
const SECRET_TOKEN_RE = /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9_]{8,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bAIza[0-9A-Za-z_-]{30,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;
const NON_SECRET_VAL_RE = /^(?:true|false|null|undefined)$/i;
const TOKEN_COUNT_KEY_RE = /(?:^|[_-])tokens$/i;
export function redact(text) {
  if (typeof text !== 'string') return text;
  return text.replace(SECRET_KV_RE, (m, k, sep, val) => {
    // Evita corromper contadores numéricos (*_tokens en JSON de usage) o literales booleanos/null.
    if (NON_SECRET_VAL_RE.test(val) || (TOKEN_COUNT_KEY_RE.test(k) && /^\d+$/.test(val))) return m;
    return `${k}${sep}[oculto]`;
  }).replace(SECRET_TOKEN_RE, '[oculto]');
}

const USAGE_KEYS = ['input_tokens', 'output_tokens', 'thinking_tokens', 'cache_read_tokens', 'total_tokens'];

// Lee la salida stream-json: eventos NDJSON y un evento final de resultado.
export function parseStream(text) {
  const events = [];
  let parseErrors = 0;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try { events.push(JSON.parse(t)); } catch { parseErrors++; }
  }
  let result = null;
  for (let i = events.length - 1; i >= 0 && !result; i--) {
    const e = events[i];
    // agy 1.5.14 real: {"event":"result","result":{...}}. Se aceptan también formas planas.
    if (e?.event === 'result' && e.result && typeof e.result === 'object') result = e.result;
    else if (e && (e.type === 'result' || ('status' in e && 'conversation_id' in e))) result = e;
  }
  const calls = new Map();
  const stepUsage = new Map();
  const visit = (o) => {
    if (!o || typeof o !== 'object') return;
    if (o.step_index != null && o.usage && typeof o.usage === 'object' && typeof o.usage.total_tokens === 'number') {
      stepUsage.set(o.step_index, o.usage);
    }
    if (o.tool_info && typeof o.tool_info === 'object') {
      const ti = o.tool_info;
      const name = ti.name ?? ti.tool_name ?? ti.canonical_name ?? ti.tool ?? 'unknown';
      const params = ti.parameters ?? ti.params ?? ti.input ?? ti.arguments ?? null;
      // Real: step_update.{step_index, state: ACTIVE|DONE|ERROR, tool_info:{name, parameters, error}}.
      const key = o.step_index ?? o.step_id ?? o.id ?? `${name}:${JSON.stringify(params)}`;
      const prev = calls.get(key);
      const rawOutput = ti.output ?? ti.result;
      const parsedExit = name === 'run_command' && typeof rawOutput === 'string' ? rawOutput.match(EXIT_CODE_RE) : null;
      calls.set(key, {
        name, params, output: rawOutput != null ? excerpt(redact(typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput)), 600) : (prev?.output ?? null),
        exitCode: parsedExit ? Number(parsedExit[1]) : (prev?.exitCode ?? null),
        status: o.state ?? ti.status ?? o.status ?? prev?.status ?? null, error: ti.error?.message ? excerpt(redact(ti.error.message), 300) : (prev?.error ?? null),
      });
    }
    for (const v of Array.isArray(o) ? o : Object.values(o)) visit(v);
  };
  events.forEach(visit);
  let turnUsage = null;
  if (stepUsage.size) {
    turnUsage = Object.fromEntries(USAGE_KEYS.map((k) => [k, 0]));
    for (const u of stepUsage.values()) {
      for (const k of USAGE_KEYS) if (typeof u[k] === 'number') turnUsage[k] += u[k];
    }
  }
  return { events: events.length, parseErrors, result, turnUsage, toolCalls: [...calls.values()] };
}

export function excerpt(v, n = 300) {
  if (v == null) return null;
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
