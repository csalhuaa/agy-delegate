// Command-line interface. Agent-facing commands (start, continue, verify, revert, show, outcome) print
// plain, compact English text. Human-facing commands (stats, quota, sessions, doctor, init, skill, prune)
// use colours on a TTY, aligned tables and English or Spanish (AGY_DELEGATE_LANG=es); all accept --json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';
import { loadConfig, sanitizedEnv, ROOT, defaultStateDir, normalizePath, samePath, isDevCheckout } from './config.mjs';
import { buildAgySettings, terminalIsolated } from './permissions.mjs';
import { guardStatus, installGuard, uninstallGuard } from './guard.mjs';
import { delegate, storeUsage, verifySession, revertRun } from './delegate.mjs';
import { repoRoot } from './tree.mjs';
import { loadRepoConfig, detectVerify, REPO_CONFIG } from './repoconfig.mjs';
import { killTree, isAlive } from './agy.mjs';
import { queryUsage, quotaCheck, normalizeKind } from './models.mjs';
import { parseModelList, buildPolicy } from './discover.mjs';
import { BridgeError, EXIT, UUID_RE, readJson, loadSession, readLock, readLedger, appendLedger, checkName, median } from './store.mjs';
import { style as S, table, bar, duration, relTime, percent, fmtBytes } from './fmt.mjs';
import { lang, tr } from './i18n.mjs';

const PKG = readJson(path.join(ROOT, 'package.json'));
// agy versions whose log and stream formats this release was tested against (the parsers depend on them).
const TESTED_AGY = ['1.5.14', '1.5.15', '1.5.16', '1.5.17', '1.5.18', '1.5.19', '1.5.20', '1.5.21', '1.6.1'];

const HELP_EN = `agy-delegate ${PKG.version} — delegate engineering work to Gemini (Antigravity CLI) in your repository

Agent commands (plain output for Claude Code, Codex or any agent with a shell):
  start     --repo DIR (--task TEXT | --task-file F|-) [--session NAME] [--mode read|write]
            [--kind KIND] [--tier light|standard|strong|deep|argon] [--model ID] [--allow-fallback]
            [--timeout SEC] [--conversation UUID] [--isolation direct|copy]
            [--exclude PATH]... [--link node_modules]...        (copy isolation only)
  continue  --session NAME (--task ... | --task-file ...) [--timeout SEC] [--force-turn]
            [--refresh | --allow-stale]                          (copy isolation only)
  verify    --session NAME [--cmd "CMD"] [--verify-timeout SEC]   runs natively on the exact code of the last
            turn (default command: "verify" in .agy-delegate.json); failures go to Gemini on the next continue
  revert    RUN_ID          undo a direct-mode turn, only if nobody touched those files afterwards
  show      RUN_ID [--section summary|findings|changes|commands|uncertainties|next|patch|prompt|raw]
  outcome   RUN_ID --result accepted|rework|rejected [--note TEXT] [--close]

Setup and status (for humans; --json for machines):
  setup     [--agent A] [--no-instructions] [--project [--repo DIR]]  init + skill install + doctor in one step
  repo-config [--repo DIR] [--verify CMD] [--auto-verify] [--dry-run]  write .agy-delegate.json (test command detected)
  init      [--dry-run] [--force]      detect your plan's models and quota groups (no quota used)
  doctor                               check agy, models, permissions, quota and installation
  quota                                remaining quota per group
  stats     [--by model|kind]          acceptance, rework, time and quota per model+effort (or per task kind)
  sessions  [--repo DIR]               open sessions
  skill     install|uninstall|status [--agent claude|codex|all] [--instructions] [--project [--repo DIR]]
  guard     install|uninstall|status   command guard for delegated turns (agy hook; inactive in your own agy use)
  prune     [--keep N] [--idle-days N] [--dry-run] · cancel --session NAME · drop --session NAME [--delete-conv]

Kinds: explore, bug-hunt, debug, review, tests (standard) · impl, architecture (deep) · logs, inventory,
docs (light). Model: --model > --tier > kind > mode default. --allow-fallback allows the separate-quota
tier (e.g. Argon) only when the main group is below its threshold. Claude/GPT models are never used.
Exit codes: 0 ok · 1 error · 2 usage · 3 agy · 4 timeout · 5 cancelled · 6 busy · 7 invalid output ·
8 integrity · 9 quota.  Spanish output for human commands: AGY_DELEGATE_LANG=es`;

const HELP_ES = `agy-delegate ${PKG.version} — delega trabajo de ingeniería en Gemini (Antigravity CLI) en tu repositorio

Comandos para el agente (salida plana para Claude Code, Codex o cualquier agente con shell):
  start     --repo DIR (--task TEXTO | --task-file F|-) [--session NOMBRE] [--mode read|write]
            [--kind TIPO] [--tier light|standard|strong|deep|argon] [--model ID] [--allow-fallback]
            [--timeout SEG] [--conversation UUID] [--isolation direct|copy]
            [--exclude RUTA]... [--link node_modules]...        (solo aislamiento copy)
  continue  --session NOMBRE (--task ... | --task-file ...) [--timeout SEG] [--force-turn]
            [--refresh | --allow-stale]                          (solo aislamiento copy)
  verify    --session NOMBRE [--cmd "CMD"] [--verify-timeout SEG]  ejecuta en nativo sobre el código exacto del
            último turno (por defecto: "verify" de .agy-delegate.json); los fallos van a Gemini en el próximo continue
  revert    RUN_ID          deshace un turno en modo directo, solo si nadie tocó esos archivos después
  show      RUN_ID [--section summary|findings|changes|commands|uncertainties|next|patch|prompt|raw]
  outcome   RUN_ID --result accepted|rework|rejected [--note TEXTO] [--close]

Configuración y estado (para personas; --json para máquinas):
  setup     [--agent A] [--no-instructions] [--project [--repo DIR]]  init + skill install + doctor en un paso
  repo-config [--repo DIR] [--verify CMD] [--auto-verify] [--dry-run]  escribe .agy-delegate.json (detecta el comando de pruebas)
  init      [--dry-run] [--force]      detecta los modelos y grupos de cuota de tu plan (sin gastar cuota)
  doctor                               comprueba agy, modelos, permisos, cuota e instalación
  quota                                cuota restante por grupo
  stats     [--by model|kind]          aceptación, retrabajo, tiempo y cuota por modelo+effort (o por tipo de tarea)
  sessions  [--repo DIR]               sesiones abiertas
  skill     install|uninstall|status [--agent claude|codex|all] [--instructions] [--project [--repo DIR]]
  guard     install|uninstall|status   guardia de comandos de los turnos delegados (hook de agy; inactivo en tu uso de agy)
  prune     [--keep N] [--idle-days N] [--dry-run] · cancel --session NOMBRE · drop --session NOMBRE [--delete-conv]

Tipos: explore, bug-hunt, debug, review, tests (standard) · impl, architecture (deep) · logs, inventory,
docs (light). Modelo: --model > --tier > tipo > modo. --allow-fallback permite el tier con cuota propia
(p. ej. Argon) solo si el grupo principal está bajo umbral. Nunca se usan modelos Claude/GPT.
Códigos de salida: 0 ok · 1 error · 2 uso · 3 agy · 4 timeout · 5 cancelado · 6 ocupado · 7 salida inválida ·
8 integridad · 9 cuota.`;

/** @type {import("node:util").ParseArgsConfig["options"]} */
const OPTIONS = {
  repo: { type: 'string' }, task: { type: 'string' }, 'task-file': { type: 'string' }, session: { type: 'string' },
  mode: { type: 'string' }, model: { type: 'string' }, tier: { type: 'string' }, 'allow-fallback': { type: 'boolean' },
  'allow-argon': { type: 'boolean' }, timeout: { type: 'string' }, verify: { type: 'string' }, cmd: { type: 'string' },
  isolation: { type: 'string' }, 'verify-timeout': { type: 'string' }, kind: { type: 'string' },
  exclude: { type: 'string', multiple: true }, link: { type: 'string', multiple: true }, conversation: { type: 'string' },
  refresh: { type: 'boolean' }, 'allow-stale': { type: 'boolean' }, 'force-turn': { type: 'boolean' },
  section: { type: 'string' }, result: { type: 'string' }, note: { type: 'string' }, keep: { type: 'string' }, 'idle-days': { type: 'string' },
  'dry-run': { type: 'boolean' }, 'delete-conv': { type: 'boolean' }, close: { type: 'boolean' }, force: { type: 'boolean' },
  agent: { type: 'string' }, instructions: { type: 'boolean' }, 'no-instructions': { type: 'boolean' }, project: { type: 'boolean' }, 'auto-verify': { type: 'boolean' },
  by: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
};

const num = (v, name) => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new BridgeError('usage', `--${name} must be a positive number`, EXIT.usage);
  return n;
};

function readTask(values) {
  if (values.task) return values.task;
  const f = values['task-file'];
  if (!f) return undefined;
  return f === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(f, 'utf8');
}

function runFile(cfg, runId) {
  if (!/^r[\w-]+$/.test(runId ?? '')) throw new BridgeError('usage', 'Invalid RUN_ID', EXIT.usage);
  const f = path.join(cfg.runsDir, runId, 'run.json');
  if (!fs.existsSync(f)) throw new BridgeError('no_run', `Run ${runId} does not exist`, EXIT.usage);
  return readJson(f);
}

// ---------------------------------------------------------------------------------------------- show

function show(cfg, runId, section = 'summary') {
  const run = runFile(cfg, runId);
  const dir = path.join(cfg.runsDir, runId);
  const v = run.verification;
  switch (section) {
    case 'summary': return fs.readFileSync(path.join(dir, 'compact.txt'), 'utf8');
    case 'findings': return JSON.stringify(v?.findings.map((f, i) => ({ ...f, evidence: f.evidence.map((e, j) => ({ ...e, quote: run.report.findings[i].evidence[j]?.quote })) })) ?? [], null, 2);
    case 'changes': return JSON.stringify({ verified: v?.changes ?? run.changes, claimed: run.report?.changes ?? [], patch: run.patch, applyHint: run.applyHint, revertHint: run.revertHint ?? null }, null, 2);
    case 'commands': return JSON.stringify({ claimed: { commands: v?.commands ?? [], tests: v?.tests ?? [] }, observedToolCalls: run.toolCalls, localVerify: run.verifyCmd }, null, 2);
    case 'uncertainties': return (run.report?.uncertainties ?? []).map((u) => `- ${u}`).join('\n') || '(none)';
    case 'next': return (run.report?.next_steps ?? []).map((u) => `- ${u}`).join('\n') || '(none)';
    case 'patch': return run.patch ? fs.readFileSync(run.patch, 'utf8') : '(no changes)';
    case 'prompt': return fs.readFileSync(path.join(dir, 'prompt.txt'), 'utf8');
    case 'raw': return JSON.stringify(run, null, 2);
    default: throw new BridgeError('usage', `Unknown section: ${section} (summary|findings|changes|commands|uncertainties|next|patch|prompt|raw)`, EXIT.usage);
  }
}

// --------------------------------------------------------------------------------------------- stats

export function statsData(cfg) {
  const entries = readLedger(cfg);
  const outcomes = new Map(entries.filter((e) => e.type === 'outcome').map((e) => [e.runId, e.result]));
  const runs = entries.filter((e) => e.type === 'run');
  // The model the log confirmed, effort variant included ("Gemini 4 Neon (High)").
  const modelOf = (r) => r.modelActual ?? (r.modelVerified && r.modelLabels?.length ? [...new Set(r.modelLabels)].join(', ') : null) ?? r.model;
  const byKind = aggregate(runs, outcomes, (r) => ({ kind: normalizeKind(cfg.models, r.kind).kind ?? '-', mode: r.mode, model: modelOf(r) }));
  const byModel = aggregate(runs, outcomes, (r) => ({ model: modelOf(r) }));
  return summarize(runs, byKind, byModel);
}

/** Aggregates runs by the fields `keyOf` returns: acceptance, rework, timeouts, median time and quota. */
function aggregate(runs, outcomes, keyOf) {
  const groups = new Map();
  for (const r of runs) {
    const key = keyOf(r);
    const k = Object.values(key).join('\u0000');
    const g = groups.get(k) ?? { ...key, runs: 0, completed: 0, timeouts: 0, verdicts: {}, accepted: 0, rework: 0, rejected: 0, pending: 0, wall: [], quota: [] };
    const qd = r.quotaDelta?.['5h'] ?? r.quotaDelta?.weekly;
    if (qd != null) g.quota.push(qd);
    g.runs++;
    if (r.status === 'completed') g.completed++;
    if (r.status === 'timeout') g.timeouts++;
    if (r.verdict) g.verdicts[r.verdict] = (g.verdicts[r.verdict] ?? 0) + 1;
    const o = outcomes.get(r.runId);
    if (o) g[o]++; else g.pending++;
    g.wall.push(r.wallMs);
    groups.set(k, g);
  }
  return [...groups.values()].map((g) => {
    const decided = g.accepted + g.rework + g.rejected;
    return {
      ...g, wall: undefined, quota: undefined, decided,
      acceptance: decided ? g.accepted / decided : null,
      medianMs: median(g.wall), medianQuota: median(g.quota), maxQuota: g.quota.length ? Math.max(...g.quota) : null,
    };
  }).sort((a, b) => b.runs - a.runs);
}

function summarize(runs, list, byModel) {
  const decided = list.reduce((s, g) => s + g.decided, 0);
  const accepted = list.reduce((s, g) => s + g.accepted, 0);
  const pending = list.reduce((s, g) => s + g.pending, 0);
  const lastTs = runs.at(-1)?.ts ?? null;
  const insights = [];
  if (pending) insights.push({ type: 'pending', count: pending });
  for (const g of list) {
    if (g.decided >= 3 && (g.rework + g.rejected) / g.decided >= 0.4) insights.push({ type: 'rework', kind: g.kind, model: g.model, rate: (g.rework + g.rejected) / g.decided });
    if (g.timeouts) insights.push({ type: 'timeouts', kind: g.kind, count: g.timeouts });
  }
  const unverified = list.reduce((s, g) => s + (g.verdicts.unverified ?? 0), 0);
  if (unverified) insights.push({ type: 'unverified', count: unverified });
  return {
    runs: runs.length, decided, accepted, pending, acceptance: decided ? accepted / decided : null,
    medianMs: median(runs.map((r) => r.wallMs)), lastRun: lastTs, groups: list, byModel, insights,
  };
}

function renderStats(d, by = 'model') {
  if (!d.runs) return tr('No runs recorded yet. Delegate a task with `agy-delegate start`.', 'Aún no hay ejecuciones. Delega una tarea con `agy-delegate start`.');
  const L = [];
  const head = [
    `${S.bold(d.runs)} ${tr('runs', 'ejecuciones')}`,
    `${d.decided} ${tr('with outcome', 'con resultado')}`,
    `${tr('acceptance', 'aceptación')} ${d.acceptance == null ? '-' : S.bold(percent(d.acceptance))}`,
    `${tr('median', 'mediana')} ${duration(d.medianMs)}`,
  ];
  const last = relTime(d.lastRun, Date.now(), lang());
  if (last) head.push(`${tr('last', 'última')} ${last}`);
  L.push(head.join(S.dim(' · ')), '');
  const byKind = by === 'kind';
  const rows = (byKind ? d.groups : d.byModel).map((g) => [
    ...(byKind ? [g.kind, g.mode] : []), g.model, String(g.runs),
    g.acceptance == null ? S.dim('-') : (g.acceptance >= 0.75 ? S.green : g.acceptance >= 0.5 ? S.yellow : S.red)(percent(g.acceptance)),
    `${g.accepted}/${g.rework}/${g.rejected}${g.pending ? S.dim(` +${g.pending}`) : ''}`,
    duration(g.medianMs),
    g.medianQuota == null ? '-' : `${(g.medianQuota * 100).toFixed(1)} pp`,
  ]);
  L.push(table(rows, {
    head: [...(byKind ? [tr('KIND', 'TIPO'), tr('MODE', 'MODO')] : []), tr('MODEL', 'MODELO'), tr('RUNS', 'EJEC'), tr('ACCEPT', 'ACEPT'), tr('OK/REWORK/REJ', 'OK/RETRAB/RECH'), tr('MEDIAN', 'MEDIANA'), tr('QUOTA', 'CUOTA')],
    align: [...(byKind ? ['l', 'l'] : []), 'l', 'r', 'r', 'r', 'r', 'r'], indent: '  ',
  }));
  L.push('', S.dim(tr(`  OK/REWORK/REJ: outcomes (+N without outcome) · QUOTA: median 5h-window use per run${byKind ? '' : ' · per task kind: --by kind'}`,
    `  OK/RETRAB/RECH: resultados (+N sin resultado) · CUOTA: consumo mediano de la ventana de 5 h por ejecución${byKind ? '' : ' · por tipo de tarea: --by kind'}`)));
  if (d.insights.length) {
    L.push('', S.bold(tr('Insights', 'Conclusiones')));
    for (const i of d.insights) {
      if (i.type === 'pending') L.push(`  ${S.warn()} ${tr(`${i.count} run(s) without an outcome: record them with \`outcome RUN_ID --result …\` (stats depend on it)`, `${i.count} ejecución(es) sin resultado: regístralo con \`outcome RUN_ID --result …\` (las estadísticas dependen de ello)`)}`);
      if (i.type === 'rework') L.push(`  ${S.warn()} ${tr(`${i.kind} on ${i.model}: ${percent(i.rate)} rework/rejected — brief it differently, change tier or keep it yourself`, `${i.kind} con ${i.model}: ${percent(i.rate)} retrabajo/rechazo — encárgalo de otra forma, cambia de tier o hazlo tú`)}`);
      if (i.type === 'timeouts') L.push(`  ${S.warn()} ${tr(`${i.count} timeout(s) in ${i.kind}: split large briefs into smaller turns`, `${i.count} timeout(s) en ${i.kind}: divide los encargos grandes en turnos más pequeños`)}`);
      if (i.type === 'unverified') L.push(`  ${S.warn()} ${tr(`${i.count} write turn(s) ended without passing tests: set "verify" in .agy-delegate.json and use \`verify\``, `${i.count} turno(s) de escritura sin pruebas superadas: define "verify" en .agy-delegate.json y usa \`verify\``)}`);
    }
  }
  return L.join('\n');
}

// --------------------------------------------------------------------------------------------- prune

function dirBytes(dir) {
  let total = 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) continue;
    try { total += ent.isDirectory() ? dirBytes(p) : fs.statSync(p).size; } catch { /* skipped */ }
  }
  return total;
}

// Removes old runs/ and orphan copies in ws/. Never touches ledger.jsonl, a live session's last run, or sessions in use.
function prune(cfg, { keep = 20, dryRun = false, idleDays = sessionTtlDays() } = {}) {
  const expired = expireSessions(cfg, { days: idleDays, dryRun });
  const keepRuns = new Set();
  const activeWs = new Set();
  if (fs.existsSync(cfg.sessionsDir)) {
    for (const f of fs.readdirSync(cfg.sessionsDir).filter((x) => x.endsWith('.json') && !x.endsWith('.fingerprint.json'))) {
      try {
        const s = readJson(path.join(cfg.sessionsDir, f));
        if (s.lastRunId) keepRuns.add(s.lastRunId);
        if ((s.isolation ?? 'copy') === 'copy') activeWs.add(path.basename(s.ws));
      } catch { /* unreadable */ }
    }
  }
  const removedRuns = [];
  const removedWs = [];
  let bytes = 0;
  if (fs.existsSync(cfg.runsDir)) {
    // Oldest first. Run ids have one-second resolution plus a random suffix, so order by when the run
    // finished (run.json) or started (directory), and by id only as a tie-break.
    const when = (id) => {
      const p = path.join(cfg.runsDir, id);
      return (fs.statSync(path.join(p, 'run.json'), { throwIfNoEntry: false }) ?? fs.statSync(p)).mtimeMs;
    };
    const all = fs.readdirSync(cfg.runsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => ({ id: e.name, t: when(e.name) }))
      .sort((a, b) => a.t - b.t || a.id.localeCompare(b.id)).map((e) => e.id);
    if (keep > 0) for (const id of all.slice(-keep)) keepRuns.add(id);
    const now = Date.now();
    for (const id of all) {
      if (keepRuns.has(id)) continue;
      const p = path.join(cfg.runsDir, id);
      // Leave a possibly running turn alone (no run.json yet and created less than 10 minutes ago).
      if (!fs.existsSync(path.join(p, 'run.json')) && now - fs.statSync(p).mtimeMs < 600e3) continue;
      bytes += dirBytes(p);
      removedRuns.push(id);
      if (!dryRun) fs.rmSync(p, { recursive: true, force: true });
    }
  }
  if (fs.existsSync(cfg.workspacesDir)) {
    for (const ent of fs.readdirSync(cfg.workspacesDir, { withFileTypes: true })) {
      if (!ent.isDirectory() || activeWs.has(ent.name)) continue;
      const p = path.join(cfg.workspacesDir, ent.name);
      bytes += dirBytes(p);
      removedWs.push(ent.name);
      if (!dryRun) fs.rmSync(p, { recursive: true, force: true });
    }
  }
  const expMsg = expired.length ? tr(`${expired.length} session(s) idle for ${idleDays}+ days (${expired.join(', ')}), `, `${expired.length} sesión(es) inactiva(s) ${idleDays}+ días (${expired.join(', ')}), `) : '';
  if (!removedRuns.length && !removedWs.length && !expired.length) return tr(`Nothing to clean (keeping the last ${keep} runs and active sessions).`, `Nada que limpiar (se conservan las últimas ${keep} ejecuciones y las sesiones activas).`);
  const what = expMsg + tr(`${removedRuns.length} old run(s), ${removedWs.length} orphan copy(ies) (${fmtBytes(bytes)}; ledger intact)`,
    `${removedRuns.length} ejecución(es) antigua(s), ${removedWs.length} copia(s) huérfana(s) (${fmtBytes(bytes)}; ledger intacto)`);
  return `${dryRun ? tr('Dry run, would remove', 'Simulación, se eliminarían') : tr('Removed', 'Eliminado')}: ${what}`;
}

// ------------------------------------------------------------------------------------ sessions / drop

function dropSession(cfg, name, { deleteConv = false, keepAdopted = false } = {}) {
  const s = loadSession(cfg, checkName(name));
  if (!s) throw new BridgeError('session_missing', `Session "${name}" does not exist`, EXIT.usage);
  const lock = readLock(cfg, s.name);
  if (lock && isAlive(lock.pid)) throw new BridgeError('session_busy', `Session "${name}" is in use`, EXIT.conflict);
  if (lock) fs.rmSync(path.join(cfg.sessionsDir, `${s.name}.lock`), { force: true }); // left by a dead process
  if (deleteConv && s.adopted && !keepAdopted) {
    throw new BridgeError('adopted_conversation', `The adopted conversation ${s.conversationId ?? ''} was created outside the bridge and is never deleted. Run drop without --delete-conv to remove only the bridge session.`, EXIT.conflict);
  }
  // Only a copy-mode session's COPY is deleted; in direct mode the workspace is the real repository.
  const copyWs = (s.isolation ?? 'copy') === 'copy' && normalizePath(s.ws).startsWith(normalizePath(cfg.workspacesDir) + path.sep);
  if (copyWs) fs.rmSync(s.ws, { recursive: true, force: true });
  for (const suf of ['.json', '.fingerprint.json']) fs.rmSync(path.join(cfg.sessionsDir, s.name + suf), { force: true });
  let convMsg = `conversation ${s.conversationId ?? '-'} kept in agy`;
  if (deleteConv && !s.adopted && s.conversationId && UUID_RE.test(s.conversationId)) {
    const db = path.join(cfg.agyHome, 'conversations', `${s.conversationId}.db`);
    const existed = fs.existsSync(db);
    for (const ext of ['', '-wal', '-shm']) fs.rmSync(`${db}${ext}`, { force: true });
    convMsg = existed ? `conversation ${s.conversationId} deleted from agy` : `conversation ${s.conversationId} no longer existed in agy`;
  } else if (deleteConv && s.adopted) {
    convMsg = `adopted conversation ${s.conversationId ?? '-'} kept in agy`;
  }
  return `Session ${s.name} removed${copyWs ? ' with its copy' : ' (the repository is untouched)'}; ${convMsg}.`;
}

/** Default inactivity after which a session is closed automatically (`start` and `prune`). */
const SESSION_TTL_DAYS = 7;

/**
 * Closes sessions with no activity for `days` days and no live turn, as `outcome --close` would: the bridge
 * session, its copy and the agy conversation the bridge created (adopted conversations are kept).
 * @param {any} cfg @param {{ days?: number, dryRun?: boolean }} [o]
 */
function expireSessions(cfg, { days = SESSION_TTL_DAYS, dryRun = false } = {}) {
  if (!(days > 0) || !fs.existsSync(cfg.sessionsDir)) return [];
  const cutoff = Date.now() - days * 86400e3;
  const out = [];
  for (const f of fs.readdirSync(cfg.sessionsDir).filter((x) => x.endsWith('.json') && !x.endsWith('.fingerprint.json'))) {
    let s;
    try { s = readJson(path.join(cfg.sessionsDir, f)); } catch { continue; }
    const t = Date.parse(s.updatedAt ?? s.createdAt ?? '');
    if (!s.name || !(t < cutoff)) continue;
    const lock = readLock(cfg, s.name);
    if (lock && isAlive(lock.pid)) continue;
    if (!dryRun) {
      try { dropSession(cfg, s.name, { deleteConv: true, keepAdopted: true }); } catch { continue; }
      appendLedger(cfg, { type: 'session_expired', session: s.name, idleDays: days });
    }
    out.push(s.name);
  }
  return out;
}

/** `AGY_DELEGATE_SESSION_TTL_DAYS` (0 disables automatic expiry). */
function sessionTtlDays() {
  const v = process.env.AGY_DELEGATE_SESSION_TTL_DAYS;
  if (v === undefined || v === '') return SESSION_TTL_DAYS;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : SESSION_TTL_DAYS;
}

function sessionsData(cfg, repo) {
  if (!fs.existsSync(cfg.sessionsDir)) return [];
  const targets = [];
  if (repo) {
    const resolved = path.resolve(repo);
    targets.push(resolved);
    const root = repoRoot(resolved);
    if (root) targets.push(root);
  }
  return fs.readdirSync(cfg.sessionsDir)
    .filter((x) => x.endsWith('.json') && !x.endsWith('.fingerprint.json'))
    .map((f) => { try { return readJson(path.join(cfg.sessionsDir, f)); } catch { return null; } })
    .filter(Boolean)
    .filter((s) => !targets.length || targets.some((t) => samePath(t, s.repo ?? '') || samePath(t, s.root ?? '')))
    .sort((a, b) => Date.parse(b.updatedAt ?? b.createdAt ?? 0) - Date.parse(a.updatedAt ?? a.createdAt ?? 0))
    .map((s) => {
      const lock = readLock(cfg, s.name);
      const db = s.conversationId ? path.join(cfg.agyHome, 'conversations', `${s.conversationId}.db`) : null;
      return {
        name: s.name, mode: s.mode, isolation: s.isolation ?? 'copy', kind: s.kind ?? null, turns: s.turns, model: s.model,
        conversationId: s.conversationId ?? null, adopted: Boolean(s.adopted), convBytes: db && fs.existsSync(db) ? fs.statSync(db).size : null,
        updatedAt: s.updatedAt ?? s.createdAt ?? null, inUse: lock && isAlive(lock.pid) ? lock.pid : null, staleLock: Boolean(lock && !isAlive(lock.pid)), lastRunId: s.lastRunId ?? null, repo: s.repo,
      };
    });
}

function renderSessions(list, repo) {
  if (!list.length) return repo ? tr(`No sessions for ${path.resolve(repo)}.`, `Sin sesiones para ${path.resolve(repo)}.`) : tr('No open sessions.', 'No hay sesiones abiertas.');
  const rows = list.map((s) => [
    S.bold(s.name), s.mode, s.isolation, s.kind ?? '-', String(s.turns),
    s.convBytes == null ? '-' : (s.convBytes > 15 * 1024 * 1024 ? S.yellow(fmtBytes(s.convBytes)) : fmtBytes(s.convBytes)),
    relTime(s.updatedAt, Date.now(), lang()) ?? '-',
    s.inUse ? S.yellow(tr(`running (pid ${s.inUse})`, `en curso (pid ${s.inUse})`)) : s.staleLock ? S.red(tr('interrupted', 'interrumpida')) : s.adopted ? tr('adopted', 'adoptada') : '',
    S.dim(s.repo),
  ]);
  return table(rows, {
    head: [tr('SESSION', 'SESIÓN'), tr('MODE', 'MODO'), tr('ISOLATION', 'AISLAM.'), tr('KIND', 'TIPO'), tr('TURNS', 'TURNOS'), tr('HISTORY', 'HISTORIAL'), tr('UPDATED', 'ACTUALIZ.'), tr('STATE', 'ESTADO'), 'REPO'],
    align: ['l', 'l', 'l', 'l', 'r', 'r', 'l', 'l', 'l'],
  });
}

// ------------------------------------------------------------------------------------- quota / init

// Model used for free slash commands (/usage, /config, /permissions): the standard tier (the one init
// always resolves; light can go stale when a plan drops its cheap family), else any tier.
const probeModel = (cfg) => (cfg.models.tiers.standard ?? cfg.models.tiers.light ?? Object.values(cfg.models.tiers)[0])?.model;

function runAgySync(cfg, args, timeout = 90000) {
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  return spawnSync(cfg.agyCmd[0], [...cfg.agyCmd.slice(1), ...args], { encoding: 'utf8', env: sanitizedEnv().env, timeout, windowsHide: true, cwd: cfg.stateDir });
}

function quotaData(cfg) {
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  const u = storeUsage(cfg, queryUsage({ agyCmd: cfg.agyCmd, env: sanitizedEnv().env, cwd: cfg.stateDir, model: probeModel(cfg) }));
  if (!u.ok) return { ok: false, error: u.error };
  const groups = Object.entries(cfg.models.groups).map(([key, g]) => {
    const b = u.groups[g.usageGroup];
    const st = b ? quotaCheck(cfg.models, key, u) : null;
    return {
      key, usageGroup: g.usageGroup, allowed: g.allowed !== false, reported: Boolean(b),
      windows: b ? Object.entries(b).map(([window, x]) => ({ window, remaining: x.remaining, reset: x.reset })) : [],
      belowThreshold: st ? !st.ok : null, warnings: st?.warnings ?? [], pace: g.allowed !== false ? st?.pace ?? null : null,
    };
  });
  return { ok: true, ms: u.ms, at: u.at, thresholds: cfg.models.quota.minRemaining, maxConcurrent: cfg.models.quota.maxConcurrent ?? 0, groups };
}

function renderQuota(q) {
  if (!q.ok) return `${S.fail()} ${tr('Quota unavailable', 'Cuota no disponible')}: ${q.error}`;
  const L = [`${S.bold(tr('Quota', 'Cuota'))} ${S.dim(`(agy /usage · ${(q.ms / 1000).toFixed(1)} s · ${tr('no tokens used', 'sin gastar tokens')})`)}`, ''];
  const rows = [];
  for (const g of q.groups) {
    const name = g.allowed ? S.bold(g.usageGroup) : S.dim(g.usageGroup);
    if (!g.allowed) { rows.push([name, S.dim(tr('disabled for delegation', 'deshabilitado para delegar')), '', '', '']); continue; }
    if (!g.reported) { rows.push([name, S.dim(tr('not reported by /usage', 'no informado por /usage')), '', '', '']); continue; }
    g.windows.forEach((w, i) => {
      const floor = q.thresholds[w.window] ?? 0;
      const low = w.remaining < floor;
      const reset = relTime(w.reset, Date.now(), lang());
      rows.push([
        i === 0 ? name : '', w.window, bar(w.remaining), (low ? S.red : (x) => x)(percent(w.remaining)),
        `${reset ? `${tr('resets', 'renueva')} ${reset}` : ''}${low ? ` ${S.red(tr('below threshold', 'bajo umbral'))}` : ''}`,
      ]);
    });
  }
  L.push(table(rows, { align: ['l', 'l', 'l', 'r', 'l'], indent: '  ' }));
  const warns = q.groups.flatMap((g) => g.warnings);
  for (const w of warns) L.push(`  ${S.warn(w)}`);
  const paceLabel = { surplus: tr('surplus: delegate freely, unused quota is lost at the reset', 'sobra: delega sin reparo, la cuota sin usar se pierde al renovarse'),
    'on-pace': tr('on pace', 'al ritmo'), behind: tr('behind: prefer fewer, larger turns; keep small tasks yourself', 'por debajo: menos turnos y más grandes; las tareas pequeñas, hazlas tú') };
  const paced = q.groups.filter((g) => g.pace);
  if (paced.length) L.push('');
  for (const g of paced) L.push(`  ${tr('Pace', 'Ritmo')} ${S.bold(g.usageGroup)}: ${(g.pace.overall === 'behind' ? S.yellow : g.pace.overall === 'surplus' ? S.green : (x) => x)(paceLabel[g.pace.overall])}`);
  return L.join('\n');
}

/** init: builds the user's model policy from their real plan (agy models + /usage). */
function init(cfg, { dryRun = false, force = false } = {}) {
  const m = runAgySync(cfg, ['models']);
  if (m.error) throw new BridgeError('agy_missing', `Could not run agy (${m.error.message}). Is Antigravity CLI installed and on the PATH?`, EXIT.agy);
  const models = parseModelList(m.stdout);
  if (!models.length) throw new BridgeError('agy_models', `"agy models" returned no models (exit ${m.status}). Are you signed in to agy?\n${(m.stderr || '').slice(0, 300)}`, EXIT.agy);
  const ids = models.map((x) => x.id);
  const probe = ids.includes(probeModel(cfg)) ? probeModel(cfg) : ids.find((i) => i.startsWith('gemini-') && !/orchestrator/i.test(i));
  const u = queryUsage({ agyCmd: cfg.agyCmd, env: sanitizedEnv().env, cwd: cfg.stateDir, model: probe });
  if (!u.ok) throw new BridgeError('quota_unknown', `Could not read /usage (${u.error}); quota groups are needed to build the policy.`, EXIT.quota);
  const base = readJson(path.join(ROOT, 'config', 'models.json'));
  const { policy, notes, ok } = buildPolicy(base, models, Object.keys(u.groups));
  const L = [`${S.bold(tr('Models detected', 'Modelos detectados'))}: ${models.length} (${new Set(models.map((x) => x.familyLabel)).size} ${tr('families', 'familias')})`, ''];
  L.push(S.bold(tr('Quota groups', 'Grupos de cuota')));
  L.push(table(Object.entries(policy.groups).map(([key, g]) => [key, g.allowed ? g.usageGroup : S.dim(`${g.usageGroup} (${tr('disabled', 'deshabilitado')})`), S.dim(g.families.map((f) => f.label).join(', '))]), { indent: '  ' }));
  L.push('', S.bold('Tiers'));
  L.push(table(Object.entries(policy.tiers).map(([name, t]) => [name, t.model, t.borrowedFrom ? S.yellow(tr(`borrowed from ${t.borrowedFrom}`, `prestado de ${t.borrowedFrom}`)) : '']), { indent: '  ' }));
  if (notes.length) L.push('', ...notes.map((n) => `  ${S.warn(n)}`));
  if (!ok) throw new BridgeError('init_incomplete', `${L.join('\n')}\nYour plan has no usable Gemini models for the basic tiers; nothing was written.`, EXIT.failed);
  const file = path.join(cfg.configDir, 'models.json');
  const existing = fs.existsSync(file) ? readJson(file) : null;
  if (existing && existing.$generatedBy !== 'agy-delegate init' && !force && !dryRun) {
    throw new BridgeError('config_exists', `${L.join('\n')}\n${file} exists and was not generated by init (edited by hand?). Use --force to replace groups/tiers/fallback (other keys are kept).`, EXIT.conflict);
  }
  const out = { ...(existing ?? {}), $generatedBy: 'agy-delegate init', generatedAt: new Date().toISOString(), $replace: ['groups', 'tiers', 'fallback'], ...policy };
  if (dryRun) return `${L.join('\n')}\n\n${S.dim(tr(`--dry-run: ${file} was not written`, `--dry-run: no se escribió ${file}`))}`;
  fs.mkdirSync(cfg.configDir, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
  return `${L.join('\n')}\n\n${S.ok(tr(`Written: ${file}`, `Escrito: ${file}`))}\n${S.dim(tr('Run init again when your plan changes or new models ship; doctor warns when a tier is no longer available.', 'Vuelve a ejecutar init si cambia tu plan o salen modelos nuevos; doctor avisa si un tier deja de estar disponible.'))}`;
}

// --------------------------------------------------------------------------------------------- skill

const BLOCK_BEGIN = '<!-- agy-delegate:begin -->';
const BLOCK_END = '<!-- agy-delegate:end -->';
const SKILL_MARKER = '.agy-delegate-installed';
const SKILL_SRC = path.join(ROOT, 'skills', 'agy-delegate');
const INSTRUCTIONS_SRC = path.join(ROOT, 'instructions', 'agy-delegate.md');

/**
 * Where each agent keeps skills and instructions. Personal scope (default; overridable for tests) or, with
 * `project`, inside that repository so the setup can be committed and shared with the team.
 * @param {any} [env] @param {string | null} [project]
 */
function agentTargets(env = process.env, project = null) {
  if (project) {
    return {
      // Project files are shared: a self-contained block, never an import of a path on this machine.
      claude: { label: 'Claude Code', home: project, skillsDir: path.join(project, '.claude', 'skills'), instructionsFile: path.join(project, 'CLAUDE.md'), instructionsMode: 'block', legacySkillsDirs: [] },
      codex: { label: 'Codex', home: project, skillsDir: path.join(project, '.agents', 'skills'), instructionsFile: path.join(project, 'AGENTS.md'), instructionsMode: 'block', legacySkillsDirs: [] },
    };
  }
  const codexHome = env.CODEX_HOME || path.join(os.homedir(), '.codex');
  return {
    claude: {
      label: 'Claude Code',
      home: env.AGY_DELEGATE_SKILLS_DIR ? path.dirname(env.AGY_DELEGATE_SKILLS_DIR) : path.join(os.homedir(), '.claude'),
      skillsDir: env.AGY_DELEGATE_SKILLS_DIR || path.join(os.homedir(), '.claude', 'skills'),
      instructionsFile: env.AGY_DELEGATE_CLAUDE_MD || path.join(os.homedir(), '.claude', 'CLAUDE.md'),
      // Claude Code imports files with "@path": one line, the instructions stay in sync with the package.
      instructionsMode: 'import',
      legacySkillsDirs: [],
    },
    codex: {
      label: 'Codex',
      home: codexHome,
      // Codex's current personal skills folder is ~/.agents/skills (next to CODEX_HOME's parent, as Codex's own
      // migration resolves it); $CODEX_HOME/skills still loads but is deprecated, so copies there are moved.
      skillsDir: env.AGY_DELEGATE_CODEX_SKILLS_DIR || path.join(path.dirname(codexHome), '.agents', 'skills'),
      instructionsFile: env.AGY_DELEGATE_CODEX_AGENTS_MD || path.join(codexHome, 'AGENTS.md'),
      // AGENTS.md has no imports: a delimited block that install refreshes and uninstall removes.
      instructionsMode: 'block',
      legacySkillsDirs: env.AGY_DELEGATE_CODEX_SKILLS_DIR ? [] : [path.join(codexHome, 'skills')],
    },
  };
}

function instructionsState(t) {
  const text = fs.existsSync(t.instructionsFile) ? fs.readFileSync(t.instructionsFile, 'utf8') : '';
  if (t.instructionsMode === 'import') {
    const line = `@${INSTRUCTIONS_SRC.replace(/\\/g, '/')}`;
    const lines = text.split(/\r?\n/).map((l) => l.trim());
    return { text, line, present: lines.includes(line), legacy: lines.includes(LEGACY_IMPORT) };
  }
  const re = new RegExp(`${BLOCK_BEGIN}[\\s\\S]*?${BLOCK_END}\\r?\\n?`);
  // For removal, also the blank line install put before the block.
  const reRemove = new RegExp(`(?:(?<=\\n)\\r?\\n)?${BLOCK_BEGIN}[\\s\\S]*?${BLOCK_END}\\r?\\n?`);
  return { text, re, reRemove, present: re.test(text) };
}

function addInstructions(t) {
  const st = instructionsState(t);
  const eol = st.text.includes('\r\n') ? '\r\n' : '\n';
  const sep = st.text && !st.text.endsWith('\n') ? eol : '';
  fs.mkdirSync(path.dirname(t.instructionsFile), { recursive: true });
  if (t.instructionsMode === 'import') {
    // An import line from an older layout is replaced in place, keeping its position in the file.
    if (st.legacy) {
      fs.writeFileSync(t.instructionsFile, st.text.split(/(?<=\n)/).map((l) => (l.trim() === LEGACY_IMPORT ? (st.present ? '' : l.replace(LEGACY_IMPORT, st.line)) : l)).join(''));
      return st.present ? 'already present' : 'refreshed';
    }
    if (!st.present) fs.appendFileSync(t.instructionsFile, `${sep}${st.line}${eol}`);
    return st.present ? 'already present' : 'added';
  }
  const body = fs.readFileSync(INSTRUCTIONS_SRC, 'utf8').trim().replace(/\r?\n/g, eol);
  const block = `${BLOCK_BEGIN}${eol}${body}${eol}${BLOCK_END}${eol}`;
  fs.writeFileSync(t.instructionsFile, st.present ? st.text.replace(st.re, block) : `${st.text}${sep}${st.text ? eol : ''}${block}`);
  return st.present ? 'refreshed' : 'added';
}

function removeInstructions(t) {
  const st = instructionsState(t);
  if (!st.present && !st.legacy) return false;
  if (t.instructionsMode === 'import') {
    // Removes only those exact lines; keeps the rest of the file and its line endings.
    fs.writeFileSync(t.instructionsFile, st.text.split(/(?<=\n)/).filter((l) => l.trim() !== st.line && l.trim() !== LEGACY_IMPORT).join(''));
  } else {
    const rest = st.text.replace(st.reRemove, '');
    if (rest.trim()) fs.writeFileSync(t.instructionsFile, rest);
    else fs.rmSync(t.instructionsFile, { force: true }); // the file only held our block
  }
  return true;
}

// Layout of versions before 0.2 (skill/ instead of skills/): their links and import lines are migrated.
const LEGACY_SKILL_SRC = path.join(ROOT, 'skill', 'agy-delegate');
const LEGACY_IMPORT = `@${path.join(ROOT, 'skill', 'claude-md-agy.md').replace(/\\/g, '/')}`;

function skillState(t) {
  const dst = path.join(t.skillsDir, 'agy-delegate');
  const st = fs.lstatSync(dst, { throwIfNoEntry: false });
  const target = st?.isSymbolicLink() ? path.resolve(path.dirname(dst), fs.readlinkSync(dst)) : null;
  const isLink = Boolean(target && (samePath(target, SKILL_SRC) || samePath(target, LEGACY_SKILL_SRC)));
  const marker = path.join(dst, SKILL_MARKER);
  const isCopy = Boolean(st?.isDirectory() && !st.isSymbolicLink() && fs.existsSync(marker));
  return { dst, exists: Boolean(st), isLink, legacy: Boolean(target && samePath(target, LEGACY_SKILL_SRC)), isCopy, ours: isLink || isCopy, version: isCopy ? fs.readFileSync(marker, 'utf8').trim() : null };
}

/** Removes our own copy or link of the skill from a folder an older version used (never someone else's). */
function removeLegacyCopies(t) {
  const out = [];
  for (const dir of t.legacySkillsDirs ?? []) {
    const old = skillState({ skillsDir: dir });
    if (!old.ours) continue;
    fs.rmSync(old.dst, { recursive: !old.isLink, force: true });
    out.push(old.dst);
  }
  return out;
}

/** @param {any} cfg @param {string} action @param {{ agent?: string, instructions?: boolean, project?: string | null }} [o] */
function skill(cfg, action, { agent = 'claude', instructions = false, project = null } = {}) {
  if (project && !fs.statSync(project, { throwIfNoEntry: false })?.isDirectory()) throw new BridgeError('usage', `--project: ${project} is not a directory`, EXIT.usage);
  const all = agentTargets(process.env, project);
  const names = agent === 'all' ? Object.keys(all) : [agent];
  for (const n of names) if (!all[n]) throw new BridgeError('usage', `--agent must be claude, codex or all (got "${agent}")`, EXIT.usage);
  if (!['install', 'uninstall', 'status'].includes(action)) throw new BridgeError('usage', 'skill install|uninstall|status [--agent claude|codex|all] [--instructions]', EXIT.usage);
  // Development checkout: link (edits are live). npm install: copy with a version marker.
  // A project install is always a copy: it is committed and used on other machines.
  const devMode = project ? false : process.env.AGY_DELEGATE_SKILL_MODE ? process.env.AGY_DELEGATE_SKILL_MODE === 'link' : isDevCheckout(ROOT);
  const L = [];
  for (const n of names) {
    const t = all[n];
    const s = skillState(t);
    if (action === 'status') {
      const what = !s.exists ? tr('not installed', 'no instalada')
        : s.isLink ? tr(`installed (link → ${SKILL_SRC})`, `instalada (enlace → ${SKILL_SRC})`)
          : s.isCopy ? tr(`installed (copy v${s.version}${s.version !== PKG.version ? `, package is v${PKG.version}: run skill install to update` : ''})`, `instalada (copia v${s.version}${s.version !== PKG.version ? `, el paquete es v${PKG.version}: ejecuta skill install para actualizar` : ''})`)
            : tr(`${s.dst} exists but was not installed by agy-delegate (left alone)`, `${s.dst} existe pero no la instaló agy-delegate (no se toca)`);
      const ins = instructionsState(t).present;
      L.push(`${S.bold(t.label)}: ${s.ours ? S.ok(what) : what}`, `  ${tr('persistent instructions', 'instrucción persistente')}: ${ins ? tr(`yes (${t.instructionsFile})`, `sí (${t.instructionsFile})`) : tr('no', 'no')}`);
      continue;
    }
    if (s.exists && !s.ours) throw new BridgeError('skill_conflict', `${s.dst} exists and was not installed by agy-delegate; it is not ${action === 'install' ? 'overwritten' : 'removed'}.`, EXIT.conflict);
    if (action === 'install') {
      let already;
      if (devMode) {
        already = s.isLink && !s.legacy;
        if (!already) {
          if (s.isCopy) fs.rmSync(s.dst, { recursive: true, force: true });
          else if (s.legacy) fs.rmSync(s.dst, { force: true });
          fs.mkdirSync(t.skillsDir, { recursive: true });
          fs.symlinkSync(SKILL_SRC, s.dst, process.platform === 'win32' ? 'junction' : 'dir');
        }
      } else {
        already = s.isCopy && s.version === PKG.version;
        if (!already) {
          if (s.isLink) fs.rmSync(s.dst, { force: true });
          else if (s.isCopy) fs.rmSync(s.dst, { recursive: true, force: true });
          fs.mkdirSync(t.skillsDir, { recursive: true });
          fs.cpSync(SKILL_SRC, s.dst, { recursive: true });
          fs.writeFileSync(path.join(s.dst, SKILL_MARKER), `${PKG.version}\n`);
        }
      }
      L.push(`${S.ok()} ${t.label}: ${already ? tr('already installed', 'ya instalada') : tr('installed', 'instalada')}: ${s.dst}${devMode ? ` → ${SKILL_SRC}` : ` (${tr('copy', 'copia')} v${PKG.version})`}`);
      for (const old of removeLegacyCopies(t)) L.push(`  ${tr(`moved from the deprecated location ${old}`, `movida desde la ubicación obsoleta ${old}`)}`);
      // An import from an older layout points to a file that no longer exists: always migrate it.
      if (instructions || instructionsState(t).legacy) {
        const r = addInstructions(t);
        L.push(`  ${tr('persistent instructions', 'instrucción persistente')}: ${r === 'already present' ? tr('already present', 'ya estaba') : r === 'refreshed' ? tr('refreshed', 'actualizada') : tr('added', 'añadida')} ${tr('in', 'en')} ${t.instructionsFile}`);
      }
    } else {
      if (s.isLink) fs.rmSync(s.dst, { force: true });
      else if (s.isCopy) fs.rmSync(s.dst, { recursive: true, force: true });
      removeLegacyCopies(t);
      const removed = removeInstructions(t);
      L.push(`${S.ok()} ${t.label}: ${s.ours ? tr(`removed ${s.dst}`, `eliminada ${s.dst}`) : tr('was not installed', 'no estaba instalada')}${removed ? tr(`; instructions removed from ${t.instructionsFile}`, `; instrucción quitada de ${t.instructionsFile}`) : ''}`);
    }
  }
  if (action === 'install') {
    L.push(S.dim(tr('Start a new agent session to load the skill.', 'Abre una sesión nueva del agente para que cargue la skill.')));
    if (project) L.push(S.dim(tr(`Commit the new files so the team gets them; each person still needs the CLI installed (npm i -g agy-delegate) and agy signed in.`, `Sube los archivos nuevos al repo para que el equipo los tenga; cada persona necesita igualmente el CLI instalado (npm i -g agy-delegate) y agy con sesión iniciada.`)));
    if (!instructions) L.push(S.dim(tr('Optional: --instructions also adds a short "delegate by default" rule to the agent\'s global instructions.', 'Opcional: --instructions añade además una regla breve de «delegar por defecto» a las instrucciones globales del agente.')));
  }
  return L.join('\n');
}

// ---------------------------------------------------------------------------------------- repo-config

/**
 * Writes (or updates) `.agy-delegate.json` for a repository: the test command, detected from the project's files
 * unless given, and optionally autoVerify. Keys already in the file are kept.
 * @param {{ repo?: string, verify?: string, autoVerify?: boolean, dryRun?: boolean }} o
 */
function repoConfigCmd({ repo = '.', verify, autoVerify = false, dryRun = false }) {
  const dir = path.resolve(repo);
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new BridgeError('usage', `--repo: ${dir} is not a directory`, EXIT.usage);
  const root = repoRoot(dir) ?? dir;
  // A git worktree has no virtualenv of its own: look in the main checkout too.
  const common = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, encoding: 'utf8', windowsHide: true });
  const mainRoot = common.status === 0 ? path.dirname(common.stdout.trim()) : null;
  const current = loadRepoConfig(root); // validates an existing file before touching it
  const file = path.join(root, REPO_CONFIG);
  const existing = current.file ? readJson(file) : {};
  const detected = verify ? null : detectVerify(root, { mainRoot: mainRoot && !samePath(mainRoot, root) ? mainRoot : null });
  const command = verify?.trim() || detected?.command || existing.verify;
  if (!command) throw new BridgeError('usage', `Could not detect this project's test command in ${root}. Pass it: agy-delegate repo-config --verify "<command>"`, EXIT.usage);
  const out = { ...existing, verify: command, ...(autoVerify ? { autoVerify: true } : {}) };
  const L = [S.bold(file), JSON.stringify(out, null, 2), ''];
  L.push(`  verify: ${verify ? tr('given with --verify', 'indicado con --verify') : detected ? tr(`detected (${detected.why})`, `detectado (${detected.why})`) : tr('kept from the file', 'se mantiene el del archivo')}`);
  if (detected?.absolute) L.push(`  ${S.warn(tr('the command uses an absolute path on this machine: keep the file out of git, or change it before committing', 'el comando usa una ruta absoluta de esta máquina: no subas el archivo a git, o cámbialo antes'))}`);
  if (out.autoVerify) L.push(`  ${S.warn(tr('autoVerify runs the code Gemini just wrote natively, outside the sandbox, before you review it', 'autoVerify ejecuta el código que acaba de escribir Gemini de forma nativa, fuera del sandbox, antes de que lo revises'))}`);
  else L.push(S.dim(tr('  Tests that hang in agy\'s sandbox (local sockets, web test clients): add --auto-verify so the bridge runs them natively after each write turn.', '  Pruebas que se cuelgan en el sandbox de agy (sockets locales, clientes web de prueba): añade --auto-verify para que el puente las ejecute de forma nativa tras cada turno de escritura.')));
  L.push(S.dim(tr(`  Check it: run the command once yourself (or agy-delegate verify --session NAME after a turn).`, `  Compruébalo: ejecuta el comando una vez tú mismo (o agy-delegate verify --session NOMBRE tras un turno).`)));
  if (dryRun) return `${L.join('\n')}\n${S.dim(tr('--dry-run: nothing written', '--dry-run: no se escribió nada'))}`;
  fs.writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
  return `${L.join('\n')}\n${S.ok(tr(`Written: ${file}`, `Escrito: ${file}`))}`;
}

// --------------------------------------------------------------------------------------------- setup

// --------------------------------------------------------------------------------------------- guard

function guardCmd(cfg, action) {
  if (action === 'install') {
    const file = installGuard(cfg);
    return `${S.ok()} ${tr(`command guard installed in ${file} (it acts only in delegated turns)`, `guardia de comandos instalado en ${file} (solo actúa en los turnos delegados)`)}`;
  }
  if (action === 'uninstall') return uninstallGuard(cfg) ? tr('command guard removed', 'guardia de comandos eliminado') : tr('command guard was not installed', 'el guardia de comandos no estaba instalado');
  if (action === 'status' || action == null) {
    const g = guardStatus(cfg);
    if (g.error) return `${S.fail()} ${g.file}: ${g.error}`;
    return g.installed ? `${g.current ? S.ok() : S.warn()} ${tr('installed', 'instalado')}: ${g.file}${g.current ? '' : ` (${tr('another copy; run guard install', 'otra copia; ejecuta guard install')})`}` : `${S.warn()} ${tr('not installed', 'no instalado')}: ${cfg.cliCmd} guard install`;
  }
  throw new BridgeError('usage', 'guard install|uninstall|status', EXIT.usage);
}

/**
 * One-step setup: model policy for the user's plan, the skill (plus the "delegate by default" rule) for every
 * agent found on this machine, then the doctor report. Each step is idempotent, so setup can be re-run.
 * With `project`, the skill and rule go into that repository instead of the user's folders.
 * @param {any} cfg @param {{ agent?: string, instructions?: boolean, project?: string | null }} [o]
 */
function setup(cfg, { agent, instructions = true, project = null } = {}) {
  const L = [S.bold(tr('1/3 Models for your plan', '1/3 Modelos de tu plan'))];
  try { L.push(init(cfg)); } catch (e) {
    if (!(e instanceof BridgeError) || e.code !== 'config_exists') throw e;
    L.push(S.warn(tr(`${path.join(cfg.configDir, 'models.json')} was edited by hand: kept as is (agy-delegate init --force replaces it).`,
      `${path.join(cfg.configDir, 'models.json')} se editó a mano: se mantiene (agy-delegate init --force lo reemplaza).`)));
  }
  const all = agentTargets(process.env, project);
  // Agents present on this machine (their personal folder exists); Claude Code when none is found.
  const personal = agentTargets();
  const found = Object.keys(personal).filter((n) => fs.existsSync(personal[n].home));
  const names = agent ? (agent === 'all' ? Object.keys(all) : [agent]) : (found.length ? found : ['claude']);
  const where = project ? tr(` in ${project}`, ` en ${project}`) : '';
  L.push('', S.bold(tr(`2/3 Skill for ${names.map((n) => all[n]?.label ?? n).join(', ')}${where}`, `2/3 Skill para ${names.map((n) => all[n]?.label ?? n).join(', ')}${where}`)));
  for (const n of names) L.push(skill(cfg, 'install', { agent: n, instructions, project }).split('\n').filter((l) => !l.includes('--instructions')).join('\n'));
  L.push(guardCmd(cfg, 'install'));
  const checks = doctorData(cfg);
  L.push('', S.bold(tr('3/3 Check', '3/3 Comprobación')), renderDoctor(checks));
  return { text: L.join('\n'), failed: checks.some((c) => c.status === 'fail') };
}

// -------------------------------------------------------------------------------------------- doctor

function doctorData(cfg) {
  const checks = [];
  const add = (section, status, label, detail = null) => checks.push({ section, status, label, detail });
  const [maj] = process.versions.node.split('.').map(Number);
  add('setup', maj >= 22 ? 'ok' : 'fail', `Node.js ${process.versions.node}`, maj >= 22 ? null : 'Node.js 22 or newer is required');
  add('setup', cfg.legacyState ? 'warn' : 'ok', `state: ${cfg.stateDir}`, cfg.legacyState ? `legacy location; move the folder to ${path.resolve(defaultStateDir())} to migrate` : null);
  const userModels = cfg.userConfigFiles.some((f) => path.basename(f) === 'models.json');
  add('setup', userModels ? 'ok' : 'warn', `config: ${cfg.configDir}`, userModels ? `applied: ${cfg.userConfigFiles.map((f) => path.basename(f)).join(', ')}` : `package default model policy; adapt it to your plan with: ${cfg.cliCmd} init`);
  const v = runAgySync(cfg, ['--version'], 60000);
  if (v.error) { add('agy', 'fail', 'agy not found', `${v.error.message}. Install Antigravity CLI and sign in.`); return checks; }
  const ver = (v.stdout || v.stderr).trim().match(/\d+\.\d+\.\d+/)?.[0] ?? (v.stdout || v.stderr).trim();
  add('agy', TESTED_AGY.includes(ver) ? 'ok' : 'warn', `agy ${ver}`, TESTED_AGY.includes(ver) ? null : `not tested with this release (tested: ${TESTED_AGY[0]}–${TESTED_AGY.at(-1)}); log/stream parsing may need an update`);
  const m = runAgySync(cfg, ['models']);
  const ids = parseModelList(m.stdout).map((x) => x.id);
  add('models', ids.length ? 'ok' : 'fail', `${ids.filter((i) => i.startsWith('gemini-')).length} Gemini models available`, ids.length ? null : 'agy models returned nothing: are you signed in?');
  for (const [tier, t] of Object.entries(cfg.models.tiers)) {
    const okTier = ids.includes(t.model);
    add('models', okTier ? 'ok' : t.fallbackOnly ? 'warn' : 'fail', `tier ${tier}: ${t.model}`, okTier ? null : `not available in your plan; run: ${cfg.cliCmd} init`);
  }
  const safeModel = probeModel(cfg);
  const ws = path.join(cfg.workspacesDir, '_doctor');
  for (const mode of ['read', 'write']) {
    // "/config" and "/permissions" in print mode answer without starting a turn or using quota.
    const sp = path.join(cfg.stateDir, `doctor-${mode}.json`);
    const settings = buildAgySettings(cfg, mode, ws, cfg.userHome);
    fs.writeFileSync(sp, JSON.stringify(settings));
    const ask = (cmd) => { const c = runAgySync(cfg, ['--print', cmd, '--output-format', 'json', '--model', safeModel, '--settings', sp], 60000); try { return JSON.parse(c.stdout); } catch { return { error: `exit ${c.status} ${(c.stderr || '').slice(0, 200)}` }; } };
    const c = ask('/config');
    const p = ask('/permissions');
    fs.rmSync(sp, { force: true });
    if (c.error || p.error) { add('permissions', 'fail', `${mode} mode`, `unreadable answer: ${c.error ?? p.error}`); continue; }
    const conf = c.command?.data?.config ?? {};
    const bad = Object.entries(settings).filter(([k]) => !['permissions', 'trustedWorkspaces'].includes(k)).filter(([k, val]) => conf[k] !== val).map(([k]) => k);
    // Effective rules per scope: the session's appear as "global"; project/shared ones should be empty.
    const scopes = p.command?.data?.permissions ?? [];
    const global = scopes.find((x) => x.scope === 'global') ?? {};
    const missing = settings.permissions.deny.filter((r) => !(global.deny ?? []).includes(r));
    const foreign = scopes.filter((x) => x.scope !== 'global' && ['allow', 'deny', 'ask'].some((k) => x[k]?.length)).map((x) => x.scope);
    if (missing.length) bad.push(`rules not applied: ${missing.slice(0, 3).join(', ')}`);
    add('permissions', bad.length ? 'fail' : foreign.length ? 'warn' : 'ok', `${mode} mode: ${(global.deny ?? []).length} credential deny rules`,
      bad.length ? bad.join('; ') : foreign.length ? `rules in other scopes (${foreign.join(', ')}) take precedence: review them with agy -p /permissions` : null);
  }
  const isolated = ['read', 'write'].every((mode) => terminalIsolated(cfg, mode));
  const g = guardStatus(cfg);
  add('permissions', 'ok', isolated ? 'terminal: isolated (sandbox or request-review)' : 'terminal: native (sandbox off, toolPermission always-proceed)',
    isolated ? null : "Gemini's commands run unreviewed with your access to this machine; the command guard is the barrier");
  if (cfg.profiles.guard?.enabled === false) add('permissions', isolated ? 'ok' : 'warn', 'command guard: disabled in profiles.json', isolated ? null : 'nothing blocks destructive commands');
  else add('permissions', g.installed && g.current ? 'ok' : isolated ? 'warn' : 'fail', `command guard: ${g.installed ? (g.current ? 'installed' : 'installed from another copy') : 'not installed'}`,
    g.error ?? (g.installed && g.current ? g.file : `run: ${cfg.cliCmd} guard install`));
  const q = quotaData(cfg);
  if (!q.ok) add('quota', 'fail', 'quota unavailable', q.error);
  else {
    for (const g of q.groups.filter((x) => x.allowed)) {
      if (!g.reported) { add('quota', 'warn', g.usageGroup, 'not reported by /usage: its models stay blocked while unreadable'); continue; }
      const summary = g.windows.map((w) => `${w.window} ${percent(w.remaining)} left`).join(', ');
      add('quota', g.belowThreshold ? 'warn' : 'ok', `${g.usageGroup}: ${summary}`, g.belowThreshold ? 'below threshold: delegation is blocked until it resets' : g.warnings.join('; ') || null);
    }
  }
  for (const [n, t] of Object.entries(agentTargets())) {
    if (!fs.existsSync(path.dirname(t.skillsDir))) continue; // agent not installed on this machine
    const s = skillState(t);
    add('agents', s.ours ? (s.isCopy && s.version !== PKG.version ? 'warn' : 'ok') : 'warn', `${t.label} skill`,
      s.ours ? (s.isCopy && s.version !== PKG.version ? `copy v${s.version} is older than v${PKG.version}: ${cfg.cliCmd} skill install --agent ${n}` : null) : `not installed: ${cfg.cliCmd} skill install --agent ${n}`);
  }
  return checks;
}

function renderDoctor(checks) {
  const titles = { setup: tr('Setup', 'Instalación'), agy: 'agy', models: tr('Models', 'Modelos'), permissions: tr('Permissions', 'Permisos'), quota: tr('Quota', 'Cuota'), agents: tr('Agents', 'Agentes') };
  const L = [];
  let section = null;
  for (const c of checks) {
    if (c.section !== section) { if (section) L.push(''); L.push(S.bold(titles[c.section] ?? c.section)); section = c.section; }
    const icon = c.status === 'ok' ? S.ok() : c.status === 'warn' ? S.warn() : S.fail();
    L.push(`  ${icon} ${c.label}${c.detail ? `\n      ${S.dim(c.detail)}` : ''}`);
  }
  const fails = checks.filter((c) => c.status === 'fail').length;
  const warns = checks.filter((c) => c.status === 'warn').length;
  L.push('', fails ? S.red(tr(`${fails} problem(s), ${warns} warning(s)`, `${fails} problema(s), ${warns} aviso(s)`)) : warns ? S.yellow(tr(`Ready, with ${warns} warning(s)`, `Listo, con ${warns} aviso(s)`)) : S.green(tr('All checks passed', 'Todo correcto')));
  return L.join('\n');
}

// ---------------------------------------------------------------------------------------------- main

const print = (values, data, render) => console.log(values.json ? JSON.stringify(data, null, 2) : render(data));

export async function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { console.log(lang() === 'es' ? HELP_ES : HELP_EN); return EXIT.ok; }
  if (cmd === 'version' || cmd === '--version' || cmd === '-v') { console.log(PKG.version); return EXIT.ok; }
  /** @type {{ values: Record<string, any>, positionals: string[] }} */
  const { values, positionals } = parseArgs({ args: rest, options: OPTIONS, allowPositionals: true });
  if (values.help) { console.log(lang() === 'es' ? HELP_ES : HELP_EN); return EXIT.ok; }
  const cfg = loadConfig();

  switch (cmd) {
    case 'start':
    case 'continue': {
      if (cmd === 'continue' && values.conversation) throw new BridgeError('usage', '--conversation only applies to start (continue already resumes the session\'s conversation).', EXIT.usage);
      let cancel = null;
      const onSig = () => { if (cancel) cancel(); else process.exit(EXIT.cancelled); };
      process.on('SIGINT', onSig);
      process.on('SIGTERM', onSig);
      if (process.platform === 'win32') process.on('SIGBREAK', onSig);
      // Housekeeping: sessions nobody closed are closed after a week of inactivity (best effort).
      if (cmd === 'start') try { expireSessions(cfg, { days: sessionTtlDays() }); } catch { /* never blocks a turn */ }
      const { exitCode, compact, run } = await delegate(cfg, {
        action: cmd, session: values.session, repo: values.repo, task: readTask(values), mode: values.mode, model: values.model,
        timeoutSec: num(values.timeout, 'timeout'), verify: values.verify,
        kind: values.kind, tier: values.tier, allowFallback: values['allow-fallback'] || values['allow-argon'], refresh: values.refresh, allowStale: values['allow-stale'], forceTurn: values['force-turn'],
        excludes: values.exclude, links: values.link, conversation: values.conversation, isolation: values.isolation, onCancelHook: (fn) => { cancel = fn; },
      });
      console.log(values.json ? JSON.stringify({ exitCode, runId: run.runId, status: run.status, verdict: run.verification?.verdict ?? null }) : compact);
      return exitCode;
    }
    case 'revert': {
      const { exitCode, text } = revertRun(cfg, positionals[0]);
      console.log(text);
      return exitCode;
    }
    case 'verify': {
      const { exitCode, text } = verifySession(cfg, { session: values.session, command: values.cmd, timeoutSec: num(values['verify-timeout'], 'verify-timeout') });
      console.log(text);
      return exitCode;
    }
    case 'show': console.log(show(cfg, positionals[0], values.section)); return EXIT.ok;
    case 'outcome': {
      const run = runFile(cfg, positionals[0]);
      if (!['accepted', 'rework', 'rejected'].includes(values.result)) throw new BridgeError('usage', '--result must be accepted|rework|rejected', EXIT.usage);
      let closeMsg = null;
      if (values.close && run.session) {
        const s = loadSession(cfg, run.session);
        closeMsg = s ? dropSession(cfg, run.session, { deleteConv: true, keepAdopted: true }) : `Session ${run.session} was already closed.`;
      }
      appendLedger(cfg, { type: 'outcome', runId: positionals[0], result: values.result, note: values.note ?? null, ...(values.close ? { closed: true } : {}) });
      console.log(`recorded: ${positionals[0]} → ${values.result}${closeMsg ? `\n${closeMsg}` : ''}`);
      return EXIT.ok;
    }
    case 'sessions': print(values, sessionsData(cfg, values.repo), (d) => renderSessions(d, values.repo)); return EXIT.ok;
    case 'stats': {
      const by = values.by ?? 'model';
      if (!['model', 'kind'].includes(by)) throw new BridgeError('usage', '--by must be model or kind', EXIT.usage);
      print(values, statsData(cfg), (d) => renderStats(d, by));
      return EXIT.ok;
    }
    case 'quota': {
      const q = quotaData(cfg);
      print(values, q, renderQuota);
      return q.ok ? EXIT.ok : EXIT.quota;
    }
    case 'prune': {
      const k = values.keep === undefined ? 20 : Number(values.keep);
      if (!Number.isInteger(k) || k < 0) throw new BridgeError('usage', '--keep must be an integer ≥ 0', EXIT.usage);
      const idle = values['idle-days'] === undefined ? sessionTtlDays() : Number(values['idle-days']);
      if (!Number.isFinite(idle) || idle < 0) throw new BridgeError('usage', '--idle-days must be a number ≥ 0', EXIT.usage);
      console.log(prune(cfg, { keep: k, dryRun: Boolean(values['dry-run']), idleDays: idle }));
      return EXIT.ok;
    }
    case 'guard': console.log(guardCmd(cfg, positionals[0])); return EXIT.ok;
    case 'skill': console.log(skill(cfg, positionals[0], { agent: values.agent ?? 'claude', instructions: Boolean(values.instructions), project: values.project ? path.resolve(values.repo ?? '.') : null })); return EXIT.ok;
    case 'cancel': {
      const lock = readLock(cfg, checkName(values.session));
      if (!lock) { console.log('No active run in that session.'); return EXIT.ok; }
      // The marker makes the runner record "cancelled"; killing agy ends the wait immediately.
      fs.writeFileSync(path.join(cfg.sessionsDir, `${values.session}.cancel`), String(Date.now()));
      if (lock.agyPid && isAlive(lock.agyPid)) killTree(lock.agyPid);
      console.log(`Cancellation requested (runner ${lock.pid}, agy ${lock.agyPid ?? '-'}).`);
      return EXIT.ok;
    }
    case 'drop': console.log(dropSession(cfg, values.session, { deleteConv: Boolean(values['delete-conv']) })); return EXIT.ok;
    case 'doctor': {
      const checks = doctorData(cfg);
      print(values, checks, renderDoctor);
      return checks.some((c) => c.status === 'fail') ? EXIT.failed : EXIT.ok;
    }
    case 'repo-config': console.log(repoConfigCmd({ repo: values.repo, verify: values.verify, autoVerify: Boolean(values['auto-verify']), dryRun: Boolean(values['dry-run']) })); return EXIT.ok;
    case 'setup': {
      const r = setup(cfg, { agent: values.agent, instructions: !values['no-instructions'], project: values.project ? path.resolve(values.repo ?? '.') : null });
      console.log(r.text);
      return r.failed ? EXIT.failed : EXIT.ok;
    }
    case 'init': console.log(init(cfg, { dryRun: Boolean(values['dry-run']), force: Boolean(values.force) })); return EXIT.ok;
    default: throw new BridgeError('usage', `Unknown command: ${cmd}. Run "agy-delegate help".`, EXIT.usage);
  }
}

/** Entry point used by bin/agy-delegate.mjs. */
export function run(argv) {
  return main(argv).then((code) => { process.exitCode = code; }, (e) => {
    if (e instanceof BridgeError) { console.error(`agy-delegate [${e.code}]: ${e.message}`); process.exitCode = e.exitCode; }
    else if (e?.code?.startsWith?.('ERR_PARSE_ARGS')) { console.error(`agy-delegate [usage]: ${e.message}`); process.exitCode = EXIT.usage; }
    else { console.error(`agy-delegate [internal]: ${e?.stack ?? e}\nPlease report this at ${PKG.bugs ?? 'the project issue tracker'}.`); process.exitCode = EXIT.failed; }
  });
}
