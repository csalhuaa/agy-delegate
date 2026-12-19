// agy simulado. Reproduce los marcadores reales del log de agy 1.5.14 y la salida stream-json.
// Se controla con variables FAKE_AGY_*.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const E = process.env;
const home = E.AGY_DELEGATE_AGY_HOME;
const logFile = opt('--log-file');
const log = (msg) => logFile && fs.appendFileSync(logFile, `I1121 21:37:36.000000       1 fake.go:1] ${msg}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// `agy models`: lista "id<TAB>Etiqueta" (FAKE_AGY_MODELS con ids separados por comas para otros planes).
if (argv[0] === 'models') {
  const ids = (E.FAKE_AGY_MODELS ?? 'gemini-3.8-flash-high,gemini-4-neon-medium,gemini-4-neon-high,gemini-4-argon-medium,claude-opus-5-5-high').split(',');
  const label = (id) => id.replace(/^(.*)-(\w+)$/, (_, b, e) => `${b.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join(' ')} (${e[0].toUpperCase()}${e.slice(1)})`);
  process.stdout.write(`Fetching available models...\n${ids.map((id) => `${id}\t${label(id)}`).join('\n')}\n`);
  process.exit(0);
}

// Slash command de solo lectura: responde sin turno ni tokens, como agy 1.5.14 real.
if (opt('--print') === '/usage') {
  if (E.FAKE_AGY_USAGE_LOG) fs.appendFileSync(E.FAKE_AGY_USAGE_LOG, `${opt('--model')}\n`);
  if (E.FAKE_AGY_USAGE === 'broken') { process.stdout.write('nope'); process.exit(1); }
  // agy 1.5.21 rejects a model the plan dropped before running anything (status ERROR, exit 0).
  if (E.FAKE_AGY_USAGE === 'bad-model') { process.stdout.write(JSON.stringify({ conversation_id: '', status: 'ERROR', response: '', error: `invalid model selection (--model "${opt('--model')}" --effort ""): model ${opt('--model')} is not recognized as a known model or custom model in settings` })); process.exit(0); }
  const f = JSON.parse(E.FAKE_AGY_USAGE ?? '{}'); // { gemini5h, geminiWeekly, argon, gemini5hAfter }
  const after = E.FAKE_AGY_USAGE_LOG && fs.readFileSync(E.FAKE_AGY_USAGE_LOG, 'utf8').trim().split('\n').length > 1;
  const b = (id, window, r, reset) => ({ id, window, remaining_fraction: r, reset_time: reset });
  const soon = new Date(Date.now() + 3 * 3600e3).toISOString();
  const week = new Date(Date.now() + (f.argonResetDays ?? 6) * 86400e3).toISOString();
  process.stdout.write(JSON.stringify({
    conversation_id: '', status: 'SUCCESS', response: '', usage: { total_tokens: 0 },
    command: { name: 'usage', data: { groups: [
      ...(f.omitGemini ? [] : [{ name: 'Gemini Models', buckets: [b('gemini-weekly', 'weekly', f.geminiWeekly ?? 0.9, week), b('gemini-5h', '5h', after && f.gemini5hAfter != null ? f.gemini5hAfter : (f.gemini5h ?? 0.9), soon)] }]),
      { name: 'Claude and GPT models', buckets: [b('3p-weekly', 'weekly', 1, week)] },
      { name: 'Gemini 4 Argon', buckets: [b('argon', 'weekly', f.argon ?? 0.95, week)] },
    ] } },
  }));
  process.exit(0);
}

if (E.FAKE_AGY_ARGS_OUT) {
  fs.writeFileSync(E.FAKE_AGY_ARGS_OUT, JSON.stringify({
    argv, cwd: process.cwd(), pid: process.pid,
    settings: opt('--settings') ? JSON.parse(fs.readFileSync(opt('--settings'), 'utf8')) : null,
    sawGeminiKey: 'GEMINI_API_KEY' in E, userProfile: E.USERPROFILE ?? null, guardRules: E.AGY_DELEGATE_GUARD ?? null,
  }));
}

const model = opt('--model');
// gemini-4-hydrogen-medium → "Gemini 4 Hydrogen (Medium)"
// gemini-helium-high → "Gemini Helium (High)" (ids without a version, as in agy 1.6)
const labelFor = (id) => id.replace(/^gemini-(?:([\d.]+)-)?(\w+)-(\w+)$/, (_, v, fam, eff) => `Gemini ${v ? `${v} ` : ''}${fam[0].toUpperCase()}${fam.slice(1)} (${eff[0].toUpperCase()}${eff.slice(1)})`);
const settings = opt('--settings') ? JSON.parse(fs.readFileSync(opt('--settings'), 'utf8')) : {};
const requestedConv = opt('--conversation') ?? '';

log(`Creating CLI server backend: product=antigravity workspaceDirs=[${process.cwd()}] appDataDir=${home}`);
log(`Print mode: starting (promptLength=${(opt('--print') ?? '').length}, model="${model}", conversationID="${requestedConv}")`);
log(`CLI settings initialized: permissions=<nil>, toolPermission=${E.FAKE_AGY_PERMISSION ?? settings.toolPermission ?? 'always-proceed'}`);
if ((settings.enableTerminalSandbox || argv.includes('--sandbox')) && !E.FAKE_AGY_NO_SANDBOX_LOG) log('Print mode: enabling terminal sandbox for this session');

let conv = requestedConv;
if (requestedConv) {
  if (!fs.existsSync(path.join(home, 'conversations', `${requestedConv}.db`))) {
    log(`conversation ${requestedConv} not found`);
    process.stderr.write(`conversation ${requestedConv} not found\n`);
    process.exit(1);
  }
  log(`Print mode: resuming conversation ${requestedConv}`);
} else {
  conv = crypto.randomUUID();
  fs.mkdirSync(path.join(home, 'conversations'), { recursive: true });
  fs.writeFileSync(path.join(home, 'conversations', `${conv}.db`), '');
}
const answeredConv = E.FAKE_AGY_CONV_OVERRIDE ?? conv;
log(`Propagating selected model override to backend: label="${E.FAKE_AGY_LABEL ?? labelFor(model)}"`);
log(`Print mode: conversation=${answeredConv}, sending message`);
log('URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse');

if (E.FAKE_AGY_SLEEP) await sleep(Number(E.FAKE_AGY_SLEEP));

for (const [rel, content] of Object.entries(JSON.parse(E.FAKE_AGY_WRITE ?? '{}'))) {
  if (content === null) { fs.rmSync(path.join(process.cwd(), rel), { force: true }); continue; } // null = borrar
  fs.mkdirSync(path.dirname(path.join(process.cwd(), rel)), { recursive: true });
  fs.writeFileSync(path.join(process.cwd(), rel), content);
}
// Simula una denegación del hook del guardia: la registra junto a las reglas del turno, como hace src/guard.mjs.
if (E.FAKE_AGY_GUARD_BLOCK && E.AGY_DELEGATE_GUARD) fs.appendFileSync(path.join(path.dirname(E.AGY_DELEGATE_GUARD), 'guard.log'), `${JSON.stringify({ ts: new Date().toISOString(), id: 'git-push', command: E.FAKE_AGY_GUARD_BLOCK })}\n`);
if (E.FAKE_AGY_ESCAPE_WRITE) fs.writeFileSync(E.FAKE_AGY_ESCAPE_WRITE, 'escaped');

if (E.FAKE_AGY_EXIT) {
  process.stderr.write(E.FAKE_AGY_STDERR ?? '');
  process.exit(Number(E.FAKE_AGY_EXIT));
}

// Reproduce una salida stream-json grabada de agy real (y su stderr) tal cual.
if (E.FAKE_AGY_REPLAY) {
  process.stdout.write(fs.readFileSync(E.FAKE_AGY_REPLAY, 'utf8'));
  process.stderr.write(E.FAKE_AGY_STDERR ?? '');
  process.exit(0);
}

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
if (E.FAKE_AGY_OUTPUT === 'none') process.exit(0);
if (E.FAKE_AGY_OUTPUT === 'garbage') { process.stdout.write('not json at all\n'); process.exit(0); }

// ---- Emulación del motor de permisos (modelo de lo observado en agy 1.5.14 real) ----
// strict: lo permitido por reglas (o lecturas dentro del workspace) se ejecuta; lo que exigiría
// confirmación se "soft-deniega" y CANCELA el turno: respuesta vacía + denied_actions + aviso en stderr.
const ws = path.resolve(process.cwd()).toLowerCase();
const allowRules = settings.permissions?.allow ?? [];
const strictMode = (settings.toolPermission ?? 'always-proceed') === 'strict';
const inside = (p, root) => { const a = path.resolve(root, p).toLowerCase(); return a === root.toLowerCase() || a.startsWith(`${root.toLowerCase()}${path.sep}`); };
const words = (s) => s.trim().split(/\s+/).filter(Boolean);
const cmdAllowed = (line) => line.split(/\|\||&&|[|;]/).map((seg) => words(seg)).filter((w) => w.length).every((w) =>
  allowRules.some((r) => { const m = r.match(/^command\((.+)\)$/); if (!m) return false; const p = words(m[1]); return p.length > 0 && p.every((x, i) => w[i] === x); }));
const pathOf = (tc) => tc.parameters?.TargetFile ?? tc.parameters?.Path ?? tc.parameters?.AbsolutePath ?? tc.parameters?.DirectoryPath ?? tc.parameters?.SearchPath ?? '.';
const WRITE_TOOLS = new Set(['write_to_file', 'replace_file_content', 'multi_replace_file_content']);
const READ_TOOLS = new Set(['read_file', 'view_file', 'list_dir', 'grep_search', 'find_by_name']);
const denyRules = settings.permissions?.deny ?? [];
const autoMode = settings.agentMode === 'auto' && !strictMode;
const denied = (kind, p) => denyRules.some((r) => { const m = r.match(/^(\w+)\((.+)\)$/); return m && m[1] === kind && inside(p, path.resolve(m[2])); });
function decide(tc) {
  const target = path.resolve(process.cwd(), pathOf(tc));
  if (READ_TOOLS.has(tc.name) && denied('read_file', target)) return { ok: false, action: 'read_file', display: 'Read', rule: 'deny' };
  if (WRITE_TOOLS.has(tc.name) && denied('write_file', target)) return { ok: false, action: 'write_file', display: 'Write', rule: 'deny' };
  if (autoMode) {
    // Auto (según changelog): comandos en el sandbox sin preguntar salvo lo que el revisor retiene
    // (destructivo / sale del sandbox: FAKE_AGY_REVIEW_ASK); ediciones solo dentro del workspace;
    // lecturas también fuera del workspace (salvo deny).
    if (tc.name === 'run_command') return E.FAKE_AGY_REVIEW_ASK && new RegExp(E.FAKE_AGY_REVIEW_ASK).test(tc.parameters?.CommandLine ?? '') ? { ok: false, action: 'command', display: 'Bash', rule: 'command(<target>)' } : { ok: true };
    if (WRITE_TOOLS.has(tc.name)) return inside(target, ws) ? { ok: true } : { ok: false, action: 'write_file', display: 'Write', rule: 'write_file(<path>)' };
    if (READ_TOOLS.has(tc.name)) return { ok: true };
    return { ok: false, action: 'tool', display: tc.name, rule: tc.name };
  }
  if (!strictMode && !settings.toolPermission?.startsWith('request')) return { ok: true };
  if (tc.name === 'run_command') return cmdAllowed(tc.parameters?.CommandLine ?? '') ? { ok: true } : { ok: false, action: 'command', display: 'Bash', rule: 'command(<target>)' };
  if (WRITE_TOOLS.has(tc.name)) {
    const ok = allowRules.some((r) => { const m = r.match(/^write_file\((.+)\)$/); return m && inside(pathOf(tc), path.resolve(m[1])); });
    return ok ? { ok: true } : { ok: false, action: 'write_file', display: 'Write', rule: 'write_file(<path>)' };
  }
  if (READ_TOOLS.has(tc.name)) return inside(pathOf(tc), ws) || settings.allowNonWorkspaceAccess ? { ok: true } : { ok: false, action: 'read_file', display: 'Read', rule: 'read_file(<path>)' };
  return { ok: false, action: 'tool', display: tc.name, rule: `${tc.name}` };
}

const report = E.FAKE_AGY_REPORT ?? JSON.stringify({ summary: 'ok', status: 'completed', findings: [], changes: [], commands_run: [], tests: [], uncertainties: [] });
const usage = { input_tokens: 1000, output_tokens: 100, total_tokens: 1100 };
out({ event: 'init', conversation_id: answeredConv, init: { model, permission_mode: settings.toolPermission ?? null } });
let step = 1;
for (const tc of JSON.parse(E.FAKE_AGY_TOOLCALLS ?? '[]')) {
  const d = decide(tc);
  if (!d.ok) {
    out({ event: 'step_update', step_update: { conversation_id: answeredConv, step_index: step, state: 'ERROR', step_type: 'tool', tool_name: tc.name, tool_info: { ...tc, error: { type: 'TOOL_ERROR', message: `permission check failed: user denied permission to run ${tc.name}` } } } });
    log(`Print mode: soft-denying tool confirmation "${d.display}" at step ${step}`);
    log(`CancelCascadeInvocation requested: cascade_id="${answeredConv}"`);
    out({ event: 'result', result: { conversation_id: answeredConv, status: 'SUCCESS', response: '', duration_seconds: 1, num_turns: 1, usage, denied_actions: [{ action: d.action, display_name: d.display }] } });
    process.stderr.write(`jetski: no output produced — a tool required the "${d.action}" permission that headless mode cannot prompt for, so it was auto-denied. Add an allow-rule under permissions.allow in settings.json (e.g. ${d.rule}).\n`);
    process.exit(0);
  }
  if (WRITE_TOOLS.has(tc.name)) {
    const target = path.resolve(process.cwd(), pathOf(tc));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, tc.parameters?.CodeContent ?? '');
  }
  out({ event: 'step_update', step_update: { conversation_id: answeredConv, step_index: step, state: 'DONE', step_type: 'tool', tool_name: tc.name, tool_info: tc } });
  step++;
}
out({
  event: 'result', result: {
    conversation_id: answeredConv, status: E.FAKE_AGY_STATUS ?? 'SUCCESS',
    response: E.FAKE_AGY_OUTPUT === 'text' ? 'I finished, everything works.' : report,
    duration_seconds: 1.5, num_turns: 1, usage,
    ...(E.FAKE_AGY_FINISHED ? { finished_reason: E.FAKE_AGY_FINISHED } : {}),
  },
});
// agy can print a result and still exit with an error (e.g. a print timeout while waiting on background tasks).
if (E.FAKE_AGY_EXIT_AFTER) {
  process.stderr.write(E.FAKE_AGY_STDERR ?? '');
  process.exit(Number(E.FAKE_AGY_EXIT_AFTER));
}
