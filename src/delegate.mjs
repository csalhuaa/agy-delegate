// Un turno de delegación: start (conversación nueva, o adoptada por ID con --conversation) o continue.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { sanitizedEnv, normalizePath, samePath } from './config.mjs';
import { buildAgySettings, outsideWorkspacePaths, sandboxEnabled, terminalIsolated, agyFlags } from './permissions.mjs';
import { runAgy, parseAgyLog, parseStream, isGeminiLabel, excerpt, redact } from './agy.mjs';
import { createSnapshot, fingerprint, diffFingerprints, captureTurnChanges, gitPrefix, BRIDGE_DIR } from './snapshot.mjs';
import { repoRoot, treeSnapshot, treeChanges, treeDiffEntries, gitState, revertTurn, saveRevertData } from './tree.mjs';
import { buildPrompt, extractReport, verifyReport, renderCompact } from './report.mjs';
import { selectModel, normalizeKind, labelFamily, queryUsage, quotaCheck, quotaDelta, QUOTA_ERROR_RE } from './models.mjs';
import { loadRepoConfig, REPO_CONFIG } from './repoconfig.mjs';
import { guardConfig, guardStatus, GUARD_ENV } from './guard.mjs';
import {
  BridgeError, EXIT, UUID_RE, checkName, loadSession, saveSession, acquireLock, activeTurns, newRunId, appendLedger, writeJsonAtomic,
} from './store.mjs';

function makeGuard({ expectedPermission, expectedConversation, ws, policy, expectedGroup }) {
  return (text) => {
    const p = parseAgyLog(text);
    if (p.toolPermission && p.toolPermission !== expectedPermission) return `permission_mismatch:${p.toolPermission}`;
    if (p.modelLabels.some((l) => !isGeminiLabel(l))) return `non_gemini_model:${p.modelLabels.join('|')}`;
    // Un Gemini de OTRO grupo de cuota (p. ej. Argon cuando se pidió el grupo principal) también se corta.
    const foreign = p.modelLabels.filter((l) => labelFamily(policy, l)?.group !== expectedGroup);
    if (foreign.length) return `model_group_mismatch:${foreign.join('|')}`;
    if (p.usedGeminiApi) return 'api_billing_route';
    const wsMatch = p.workspaceDirs && (process.platform === 'win32'
      ? p.workspaceDirs.join(' ').toLowerCase().includes(ws.toLowerCase())
      : p.workspaceDirs.join(' ').includes(ws));
    if (p.workspaceDirs && !wsMatch) return 'workspace_mismatch';
    if (expectedConversation) {
      if (p.conversationNotFound) return 'conversation_not_found';
      if (p.requestedConversation && p.requestedConversation !== expectedConversation) return 'conversation_mismatch';
      if (p.sentTo.some((id) => id !== expectedConversation)) return 'conversation_mismatch';
    }
    return null;
  };
}

// /usage tarda ~5 s. La consulta posterior de cada ejecución se guarda y sirve de consulta previa de la
// siguiente si es reciente: el delta sigue siendo el consumo entre ambas (más cualquier otro uso de la cuenta).
function usageCached(cfg, fetch) {
  const file = path.join(cfg.stateDir, 'usage-cache.json');
  const ttl = (cfg.models.quota.cacheSec ?? 600) * 1000;
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (c.ok && Date.now() - Date.parse(c.at) < ttl) return { ...c, cached: true };
  } catch { /* sin caché */ }
  return storeUsage(cfg, fetch());
}
export function storeUsage(cfg, u) {
  if (u?.ok) writeJsonAtomic(path.join(cfg.stateDir, 'usage-cache.json'), u);
  return u;
}

// Bloqueo por repo (modo directo): Claude, verify y revert esperan a que termine el turno de agy.
const repoLockName = (root) => `repo-${crypto.createHash('sha1').update(normalizePath(root)).digest('hex').slice(0, 16)}`;
const VARIANT_RE = /-(minimal|low|medium|high|max)$/i;
const idVariant = (id) => (id.match(VARIANT_RE)?.[1] ?? '').toLowerCase() || null;
const labelVariant = (label) => (label.match(/\(([^)]+)\)\s*$/)?.[1] ?? '').toLowerCase() || null;

function sessionOwning(cfg, conversationId) {
  if (!fs.existsSync(cfg.sessionsDir)) return null;
  for (const f of fs.readdirSync(cfg.sessionsDir).filter((x) => x.endsWith('.json') && !x.endsWith('.fingerprint.json'))) {
    try { const s = JSON.parse(fs.readFileSync(path.join(cfg.sessionsDir, f), 'utf8')); if (s.conversationId === conversationId) return s.name; } catch { /* ilegible */ }
  }
  return null;
}

function lockSessionAndRepo(cfg, session) {
  const lock = acquireLock(cfg, session.name);
  let repoLock = null;
  try { if (session.isolation === 'direct') repoLock = acquireLock(cfg, repoLockName(session.root), `Repository ${session.root} (another agy turn, verify or revert)`); } catch (e) { lock.release(); throw e; }
  return { release() { repoLock?.release(); lock.release(); } };
}

/**
 * Verificación local: ejecuta el comando que escribe Claude o el usuario (nunca uno propuesto por Gemini)
 * a velocidad nativa y sin sandbox. Queda ligada al árbol exacto que se verificó: solo corre si el código
 * coincide con el que dejó el último turno (lo revisado) y su resultado solo se envía a Gemini si el
 * código no cambió antes del siguiente turno.
 */
export function verifySession(cfg, { session: name, command, timeoutSec }) {
  const session = loadSession(cfg, checkName(name));
  if (!session) throw new BridgeError('session_missing', `Session "${name}" does not exist.`, EXIT.usage);
  if (!session.lastRunId) throw new BridgeError('usage', 'The session has no turn to verify yet.', EXIT.usage);
  // Without --cmd, the repository's own verify command (.agy-delegate.json) is used.
  const repoCfg = loadRepoConfig(session.repo);
  command = command?.trim() || repoCfg.verify;
  if (!command) throw new BridgeError('usage', `Missing --cmd "COMMAND" (e.g. "npm test"), or set "verify" in ${REPO_CONFIG} at the repository root.`, EXIT.usage);
  timeoutSec ??= repoCfg.verifyTimeoutSec ?? cfg.limits.verifyTimeoutSec ?? 600;
  session.isolation ??= 'copy';
  session.root ??= session.ws;
  const locks = lockSessionAndRepo(cfg, session);
  try {
    const runDir = path.join(cfg.runsDir, session.lastRunId);
    const runPath = path.join(runDir, 'run.json');
    const run = JSON.parse(fs.readFileSync(runPath, 'utf8'));
    const tree = treeSnapshot(session.root, runDir);
    const expected = run.postTree ?? session.lastPostTree;
    // También vale el estado que dejó una verificación anterior de este mismo turno (p. ej. snapshots de pruebas).
    if (expected && tree !== expected && tree !== session.lastVerify?.tree) {
      let files = [];
      try { files = treeDiffEntries(session.root, expected, tree).map((e) => e.path); } catch { files = ['(details unavailable: git gc removed the earlier tree)']; }
      throw new BridgeError('workspace_changed', `The code changed after the last turn (${files.slice(0, 8).join(', ')}${files.length > 8 ? '…' : ''}); it no longer matches what Gemini left. Run the tests directly or start a new turn.`, EXIT.integrity);
    }
    const v = runVerify(command, session.ws, timeoutSec, sanitizedEnv().env, runDir);
    const after = treeSnapshot(session.root, runDir);
    v.tree = tree;
    v.leftChanges = after !== tree ? excerpt(treeDiffEntries(session.root, tree, after).map((e) => `${e.status} ${e.path}`).join(', '), 600) : null;
    run.verifyCmd = v;
    if (run.report) run.verification = verifyReport({ report: run.report, ws: session.ws, mode: run.mode, actualChanges: run.changes, toolCalls: run.toolCalls ?? [], verifyCmd: v });
    writeJsonAtomic(runPath, run);
    fs.writeFileSync(path.join(runDir, 'compact.txt'), renderCompact(run));
    // Si la verificación dejó cambios (snapshots, artefactos), el árbol válido para el feedback es el posterior.
    session.lastVerify = { command: v.command, exitCode: v.exitCode, tail: excerpt(v.tail, 1200), tree: after };
    session.updatedAt = new Date().toISOString();
    saveSession(cfg, session);
    appendLedger(cfg, { type: 'verify', runId: run.runId, session: session.name, command: v.command, exitCode: v.exitCode, timedOut: v.timedOut, wallMs: v.wallMs, tree });
    const ok = v.exitCode === 0;
    const lines = [
      `local verify ${run.runId}: \`${v.command}\` → ${v.timedOut ? 'TIMEOUT' : `exit ${v.exitCode}`} ${ok ? '✓' : '✗'} · ${Math.round(v.wallMs / 100) / 10}s${run.verification ? ` · verdict: ${run.verification.verdict}` : ''}`,
    ];
    if (!ok) lines.push(`output (tail):\n${v.tail}`, `The result will be sent to Gemini on the next "continue --session ${session.name}".`);
    if (v.leftChanges) lines.push(`! verify modified files (not part of Gemini's turn): ${v.leftChanges}`);
    return { exitCode: ok ? EXIT.ok : EXIT.failed, text: lines.join('\n') };
  } finally {
    locks.release();
  }
}

/**
 * Revierte los cambios de un turno en modo directo, sin operaciones destructivas sobre trabajo ajeno: solo
 * si cada archivo sigue exactamente como lo dejó ese turno. Si no, informa del conflicto y no toca nada.
 */
export function revertRun(cfg, runId) {
  const runPath = path.join(cfg.runsDir, runId, 'run.json');
  if (!/^r[\w-]+$/.test(runId ?? '') || !fs.existsSync(runPath)) throw new BridgeError('no_run', `Run ${runId} does not exist`, EXIT.usage);
  const run = JSON.parse(fs.readFileSync(runPath, 'utf8'));
  if (run.isolation !== 'direct') throw new BridgeError('usage', 'Only direct-mode turns can be reverted (in copy mode the original was never modified).', EXIT.usage);
  if (run.preTree === run.postTree) return { exitCode: EXIT.ok, text: 'That turn did not change any files.' };
  const session = loadSession(cfg, run.session) ?? { name: run.session, isolation: 'direct', root: run.root };
  const locks = lockSessionAndRepo(cfg, { ...session, isolation: 'direct', root: run.root });
  try {
    const r = revertTurn(run.root, run.preTree, run.postTree, { entries: run.revert ?? undefined, runDir: path.join(cfg.runsDir, runId) });
    appendLedger(cfg, { type: 'revert', runId, ok: r.ok, restored: r.restored.length, conflicts: r.conflicts.length });
    if (!r.ok) return { exitCode: EXIT.conflict, text: `Nothing was reverted: ${r.conflicts.length} file(s) changed after the turn.\n${r.conflicts.map((c) => `  ${c}`).join('\n')}\nReview the patch (${run.patch}) and decide what to keep.` };
    return { exitCode: EXIT.ok, text: `Reverted ${runId}: ${r.restored.length} file(s) restored to their state before the turn.\n${r.restored.map((c) => `  ${c}`).join('\n')}\nThe turn's contents remain in git (tree ${run.postTree}).` };
  } finally {
    locks.release();
  }
}

function runVerify(command, ws, timeoutSec, env, runDir) {
  const started = performance.now();
  const r = spawnSync(command, { cwd: ws, shell: true, encoding: 'utf8', timeout: timeoutSec * 1000, env, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  fs.writeFileSync(path.join(runDir, 'verify.log'), output);
  return {
    command, exitCode: r.error ? null : r.status, timedOut: /** @type {NodeJS.ErrnoException | undefined} */ (r.error)?.code === 'ETIMEDOUT',
    wallMs: Math.round(performance.now() - started), tail: excerpt(output.slice(-1500), 1500),
  };
}

/**
 * Commands agy was still waiting on when it stopped the turn. agy reports them in its error, e.g.
 * `print timeout after 19m45s while the agent was waiting on 1 background task(s); ... terminated <conv>/task-41
 * (pytest tests/test_api.py, running 14m17s)`. In the sandbox these are usually tests that hang (local sockets).
 * @param {string} stderr @returns {{ command: string, running: string }[]}
 */
export function hungTasks(stderr) {
  const text = String(stderr ?? '');
  let msg = text;
  const m = text.match(/AGY_ERROR:\s*(\{.*\})\s*$/m);
  if (m) { try { const j = JSON.parse(m[1]); msg = [j.short_error, j.error, j.message].filter((x) => typeof x === 'string').join(' ') || text; } catch { /* keep raw text */ } }
  const out = [];
  for (const t of msg.matchAll(/task-\d+ \((.+?), running ([0-9hms.]+)\)/g)) out.push({ command: t[1].trim(), running: t[2] });
  return out;
}

/** opts: { action:'start'|'continue', session, repo, task, mode, model, tier, allowFallback, timeoutSec, verify, verifyTimeoutSec, kind, refresh, allowStale, excludes, links, forceTurn, onCancelHook } */
export async function delegate(cfg, opts) {
  const runId = newRunId();
  const name = checkName(opts.session || `s-${runId.slice(1)}`);
  const existing = loadSession(cfg, name);
  if (opts.action === 'start' && existing) throw new BridgeError('session_exists', `Session "${name}" already exists (conv ${existing.conversationId ?? '?'}). Use "continue" or pick another name.`, EXIT.usage);
  if (opts.action === 'continue' && !existing) throw new BridgeError('session_missing', `Session "${name}" does not exist. A new one is never created implicitly: use "start".`, EXIT.usage);
  if (!opts.task?.trim()) throw new BridgeError('no_task', 'Missing task (--task or --task-file).', EXIT.usage);
  if (opts.verify) throw new BridgeError('usage', '--verify no longer runs at the end of a turn (it would run unreviewed code outside the sandbox). Review the patch, then: agy-delegate verify --session N [--cmd "CMD"], or opt in with "autoVerify" in .agy-delegate.json.', EXIT.usage);

  const lock = acquireLock(cfg, name);
  const warnings = [...lock.warnings];
  const runDir = path.join(cfg.runsDir, runId);
  fs.mkdirSync(runDir, { recursive: true });
  let session = existing;
  let repoLock = null;
  try {
    const mode = existing?.mode ?? opts.mode ?? 'read';
    if (!['read', 'write'].includes(mode)) throw new BridgeError('bad_mode', `Invalid mode: ${mode} (read|write)`, EXIT.usage);
    if (existing && opts.mode && opts.mode !== existing.mode) throw new BridgeError('mode_change', `The session is in ${existing.mode} mode; it cannot switch to ${opts.mode}. Start a new session.`, EXIT.usage);
    // Parallel turns drain the 5-hour window at once (and their quota deltas overlap): cap them.
    const maxConcurrent = cfg.models.quota?.maxConcurrent ?? 0;
    if (maxConcurrent > 0) {
      const others = activeTurns(cfg, name);
      if (others.length >= maxConcurrent) throw new BridgeError('too_many_turns', `${others.length} agy turn(s) already running (${others.join(', ')}); the limit is ${maxConcurrent} at once. Wait for one to finish, or raise quota.maxConcurrent in your models.json.`, EXIT.conflict);
    }
    // Canonical kind ("implement" → "impl") so the ledger and stats stay consistent.
    const kindInfo = normalizeKind(cfg.models, opts.kind ?? existing?.kind);
    const kind = kindInfo.kind;
    if (!kindInfo.known) warnings.push(`unknown kind "${opts.kind ?? existing?.kind}": using the ${mode}-mode default model; known kinds: ${Object.keys(cfg.models.kinds).join(', ')}`);
    if (kind && mode === 'write' && (cfg.models.readOnlyKinds ?? []).includes(kind)) warnings.push(`kind "${kind}" is an investigation kind but the session is in write mode (use --mode read unless Gemini must edit files)`);
    // En continue se mantiene el modelo de la sesión salvo --model/--tier explícitos.
    let sel = existing && !opts.model && !opts.tier
      ? { ...selectModel(cfg.models, { model: existing.model }), tier: existing.tier ?? null, reason: `session model (${existing.modelReason ?? existing.model})` }
      : selectModel(cfg.models, { mode, kind, tier: opts.tier, model: opts.model });
    const limits = cfg.limits;
    let refreshedFiles = null;
    const profile = cfg.profiles[mode];
    const { env, removed } = sanitizedEnv();
    if (removed.some((k) => /GEMINI|GOOGLE|AGY_ADC/i.test(k))) warnings.push(`API-billing variables removed from the environment: ${removed.filter((k) => /GEMINI|GOOGLE|AGY_ADC/i.test(k)).join(', ')}`);
    const usageSettings = path.join(runDir, 'usage-settings.json');
    writeJsonAtomic(usageSettings, profile.settings);
    /** @type {any} */
    let quotaBefore = null;
    let quotaState = null;
    // Se llama antes de crear el snapshot o lanzar agy: un bloqueo por cuota no deja sesiones a medias.
    const checkQuota = () => {
      // Cuota: "/usage" no gasta tokens. Bajo umbral se bloquea; solo se cambia de grupo si el usuario
      // lo autorizó (--allow-fallback) y la política declara esa alternativa. Nunca en silencio.
      if (cfg.models.quota.check) {
        quotaBefore = usageCached(cfg, () => queryUsage({ agyCmd: cfg.agyCmd, env, cwd: runDir, model: sel.model, settingsPath: usageSettings }));
        // Falla cerrado: sin /usage no se sabe si se rebasa el umbral (ni si /usage dejó de ser gratuito).
        // Para delegar igualmente, desactívalo a sabiendas: "quota": {"check": false} en config/models.json.
        if (!quotaBefore.ok) throw new BridgeError('quota_unknown', `Could not read the quota (${quotaBefore.error}); refusing to delegate without a quota check. See "agy-delegate quota"; to skip the check knowingly set quota.check=false in your models.json.`, EXIT.quota);
        {
          quotaState = quotaCheck(cfg.models, sel.group, quotaBefore);
          if (quotaState.unknown) throw new BridgeError('quota_unknown', `${quotaState.blocked.join('; ')}: the quota of the selected model cannot be checked; not delegating. See "agy-delegate quota".`, EXIT.quota);
          warnings.push(...quotaState.warnings);
          if (!quotaState.ok) {
            const alt = cfg.models.fallback[sel.group];
            const altSel = alt && opts.allowFallback ? selectModel(cfg.models, { tier: alt }) : null;
            const altState = altSel ? quotaCheck(cfg.models, altSel.group, quotaBefore) : null;
            if (!altState?.ok) {
              const hint = alt && !opts.allowFallback ? ` Possible alternative: --allow-fallback (${cfg.models.tiers[alt]?.model}, separate quota).` : '';
              throw new BridgeError('quota_low', `Not enough quota in ${cfg.models.groups[sel.group].usageGroup}: ${quotaState.blocked.join('; ')}.${altState ? ` The fallback has no quota either: ${altState.blocked.join('; ')}.` : hint} Quota groups are never switched automatically.`, EXIT.quota);
            }
            warnings.push(`AUTHORIZED quota-group switch (--allow-fallback): ${sel.model} blocked (${quotaState.blocked.join('; ')}) → ${altSel.model}`);
            sel = { ...altSel, reason: `authorized fallback → ${altSel.reason}` };
            quotaState = altState;
            warnings.push(...altState.warnings);
          }
        }
      }
    };

    if (!existing) {
      const repo = path.resolve(opts.repo ?? '');
      if (!opts.repo || !fs.statSync(repo, { throwIfNoEntry: false })?.isDirectory()) throw new BridgeError('bad_repo', `--repo is not a directory: ${opts.repo}`, EXIT.usage);
      if (samePath(repo, cfg.stateDir) || normalizePath(repo).startsWith(normalizePath(cfg.stateDir) + path.sep)) throw new BridgeError('bad_repo', 'The repository cannot be inside the bridge state directory.', EXIT.usage);
      // Adoptar una conversación existente de agy (p. ej. creada en tu Antigravity habitual): se reanuda
      // tal cual, pero trabajando sobre el snapshot del repo indicado.
      if (opts.conversation) {
        if (!UUID_RE.test(opts.conversation)) throw new BridgeError('usage', `--conversation must be a UUID: ${opts.conversation}`, EXIT.usage);
        const convDb = path.join(cfg.agyHome, 'conversations', `${opts.conversation}.db`);
        if (!fs.existsSync(convDb)) throw new BridgeError('conversation_missing', `Conversation ${opts.conversation} does not exist in agy (${cfg.agyHome}).`, EXIT.integrity);
        const dbBytes = fs.statSync(convDb).size;
        const mb = (b) => `${(b / (1024 * 1024)).toFixed(1)} MB`;
        if (limits.maxAdoptConversationBytes && dbBytes > limits.maxAdoptConversationBytes && !opts.forceTurn) {
          throw new BridgeError('conversation_too_large', `Conversation ${opts.conversation} is ${mb(dbBytes)} (limit ${mb(limits.maxAdoptConversationBytes)}): resuming it costs a lot of time and quota. Start a new session with a summary, or use --force-turn to adopt it anyway.`, EXIT.usage);
        }
        if (limits.warnConversationBytes && dbBytes > limits.warnConversationBytes) {
          warnings.push(`large adopted conversation (${mb(dbBytes)}): its history makes every turn more expensive; consider a new session with a summary`);
        }
        // Una conversación = una sesión del puente: dos sesiones sobre el mismo ID escribirían a la vez en la
        // misma base de agy y mezclarían historiales de workspaces distintos.
        const owner = sessionOwning(cfg, opts.conversation);
        if (owner) throw new BridgeError('conversation_in_use', `Conversation ${opts.conversation} already belongs to session "${owner}". Use "continue --session ${owner}" or remove it with "drop".`, EXIT.conflict);
        warnings.push(`adopted conversation ${opts.conversation}: do not use it from Antigravity at the same time`);
      }
      const isolation = opts.isolation ?? 'direct';
      if (!['direct', 'copy'].includes(isolation)) throw new BridgeError('usage', `--isolation must be direct or copy: ${isolation}`, EXIT.usage);
      const base = {
        name, mode, model: sel.model, tier: sel.tier, kind, modelReason: sel.reason, isolation,
        conversationId: opts.conversation ?? null, adopted: Boolean(opts.conversation), turns: 0, createdAt: new Date().toISOString(),
      };
      if (isolation === 'direct') {
        // Modo directo (por defecto): Gemini trabaja en el repo real, desde su raíz git.
        const root = repoRoot(repo);
        if (!root) throw new BridgeError('bad_repo', `${repo} is not a git repository: direct mode needs git to record each turn's changes. Use --isolation copy.`, EXIT.usage);
        if (opts.links?.length || opts.excludes?.length) throw new BridgeError('usage', '--link and --exclude only apply to --isolation copy.', EXIT.usage);
        checkQuota();
        session = { ...base, repo: root, ws: root, root };
      } else {
        checkQuota();
        const ws = path.join(cfg.workspacesDir, name);
        const fp = fingerprint(repo);
        const snap = createSnapshot(repo, ws, { limits, excludes: opts.excludes ?? [], links: opts.links ?? [] });
        fs.writeFileSync(path.join(ws, BRIDGE_DIR, 'omitted.txt'), snap.skipped.map((s) => `${s.reason}\t${s.path}`).join('\n'));
        session = {
          ...base, repo, ws, root: ws, gitPrefix: gitPrefix(repo),
          sourceFingerprint: fp.hash, sourceHead: fp.head, snapshot: { copied: snap.copied, bytes: snap.bytes, omitted: snap.skipped.length }, links: opts.links ?? [], excludes: opts.excludes ?? [],
        };
        writeJsonAtomic(path.join(cfg.sessionsDir, `${name}.fingerprint.json`), fp.entries);
      }
      saveSession(cfg, session);
    } else {
      // Continuar exactamente la conversación registrada; nunca sustituirla en silencio.
      if (!session.conversationId || !UUID_RE.test(session.conversationId)) throw new BridgeError('conversation_missing', `Session "${name}" has no valid conversation ID (did its first turn fail?). Start a new session.`, EXIT.integrity);
      const convDb = path.join(cfg.agyHome, 'conversations', `${session.conversationId}.db`);
      if (!fs.existsSync(convDb)) throw new BridgeError('conversation_missing', `Conversation ${session.conversationId} no longer exists in agy. A replacement is never created silently.`, EXIT.integrity);
      const dbBytes = fs.statSync(convDb).size;
      if (limits.warnConversationBytes && dbBytes > limits.warnConversationBytes) {
        warnings.push(`large conversation history (${(dbBytes / (1024 * 1024)).toFixed(1)} MB in agy): it makes every turn more expensive; consider a new session with a summary`);
      }
      session.isolation ??= 'copy'; // sesiones anteriores a la V1.1
      session.root ??= session.ws;
      if (session.isolation === 'copy' && !fs.existsSync(path.join(session.ws, '.git'))) throw new BridgeError('workspace_missing', `The session snapshot is missing: ${session.ws}`, EXIT.integrity);
      if (session.turns >= limits.maxTurnsPerSession && !opts.forceTurn) throw new BridgeError('turn_limit', `The session reached ${session.turns} turns (limit ${limits.maxTurnsPerSession}). Consider whether to continue; use --force-turn to go on.`, EXIT.usage);
      if ((session.badStreak ?? 0) >= limits.maxConsecutiveBad && !opts.forceTurn) throw new BridgeError('rework_loop', `The last ${session.badStreak} turns failed or had no verifiable support. Repeating rarely fixes it: rethink the task, do it yourself, or use --force-turn.`, EXIT.usage);
      if (session.turns + 1 >= limits.warnTurnsFrom) warnings.push(`turn ${session.turns + 1}: the history makes every turn more expensive; consider a new session with a summary`);
      if (!fs.existsSync(session.repo)) throw new BridgeError('bad_repo', `The original repository no longer exists: ${session.repo}`, EXIT.integrity);
      checkQuota();
      const now = session.isolation === 'copy' ? fingerprint(session.repo) : null;
      if (now && now.hash !== session.sourceFingerprint) {
        const prevEntries = JSON.parse(fs.readFileSync(path.join(cfg.sessionsDir, `${name}.fingerprint.json`), 'utf8'));
        const d = diffFingerprints({ head: session.sourceHead, entries: prevEntries }, now);
        const desc = `${d.headChanged ? 'HEAD changed; ' : ''}${d.changed.length} file(s): ${d.changed.slice(0, 8).join(', ')}${d.changed.length > 8 ? '…' : ''}`;
        if (opts.refresh) {
          if (session.mode === 'write') throw new BridgeError('refresh_write', 'A write session cannot be refreshed (it would lose its changes). Start a new session.', EXIT.usage);
          createSnapshot(session.repo, session.ws, { limits, excludes: session.excludes, links: session.links });
          refreshedFiles = d.changed;
          session.sourceFingerprint = now.hash;
          session.sourceHead = now.head;
          writeJsonAtomic(path.join(cfg.sessionsDir, `${name}.fingerprint.json`), now.entries);
          warnings.push(`snapshot refrescado (${desc})`);
        } else if (opts.allowStale) {
          warnings.push(`snapshot obsoleto respecto al original (${desc})`);
        } else {
          throw new BridgeError('stale_session', `The original repository changed since the snapshot was taken (${desc}). Use --refresh (read sessions only), --allow-stale or a new session.`, EXIT.integrity);
        }
      }
    }

    const turn = session.turns + 1;
    const direct = session.isolation === 'direct';
    // Per-repo settings are read BEFORE the turn: whatever Gemini writes to them cannot affect this turn.
    const repoCfg = loadRepoConfig(session.repo);
    const timeoutSec = opts.timeoutSec ?? repoCfg.timeoutSec ?? limits.timeoutByKind?.[kind] ?? limits.timeoutSec;
    // Reanudar = la sesión ya tiene conversación (continue, o start adoptando un ID).
    const resuming = Boolean(session.conversationId);
    // Trabajo secuencial: un único turno de agy por repo a la vez (también entre sesiones distintas).
    if (direct) repoLock = acquireLock(cfg, repoLockName(session.root), `Repository ${session.root} (another agy turn, verify or revert)`);
    const preTree = treeSnapshot(session.root, runDir);
    const gitBefore = direct ? gitState(session.root) : null;
    // Cambios hechos por Claude o el usuario desde el turno anterior: se le dicen a Gemini.
    if (direct && session.lastPostTree && session.lastPostTree !== preTree) {
      try { refreshedFiles = treeDiffEntries(session.root, session.lastPostTree, preTree).map((e) => e.path); } catch { refreshedFiles = ['(could not be computed)']; }
    }
    // La verificación solo vale para el código exacto que se verificó.
    // Command guard (agy PreToolUse hook): this turn's rules, and the marker that makes the hook act on this
    // process only (the user's own agy sessions stay unguarded).
    let guard = null;
    try { guard = guardConfig(cfg.profiles); } catch (e) { throw new BridgeError('bad_guard_config', `profiles.json guard: ${/** @type {Error} */ (e).message}`, EXIT.usage); }
    let guardActive = false;
    if (guard.enabled) {
      const rulesFile = path.join(runDir, 'guard-rules.json');
      writeJsonAtomic(rulesFile, { rules: guard.rules, credentialPaths: guard.credentialPaths, checks: guard.checks, home: cfg.userHome, workspaces: [session.ws], platform: process.platform });
      env[GUARD_ENV] = rulesFile;
      const st = guardStatus(cfg);
      guardActive = st.installed;
      if (!st.installed && !terminalIsolated(cfg, mode)) warnings.push(`command guard not installed: with no terminal isolation nothing blocks destructive commands (git push, docker volumes, deleting outside the repo...). Run: agy-delegate guard install`);
      else if (st.installed && !st.current) warnings.push(`the command guard hook in ${st.file} points to another agy-delegate copy (${st.command}); run: agy-delegate guard install`);
    }
    const verifyFeedback = turn > 1 && session.lastVerify && (!session.lastVerify.tree || session.lastVerify.tree === preTree) ? session.lastVerify : null;
    const prompt = buildPrompt({
      mode, task: opts.task, turn, isolation: session.isolation, omittedCount: session.snapshot?.omitted ?? 0, refreshedFiles,
      adoptedFrom: !direct && session.adopted && turn === 1 ? session.repo : null, verifyFeedback,
      sandbox: terminalIsolated(cfg, mode), guard: guardActive, repoVerify: repoCfg.verify, repoAutoVerify: Boolean(repoCfg.autoVerify),
    });
    if (prompt.length > limits.maxPromptChars) throw new BridgeError('prompt_too_long', `The prompt has ${prompt.length} characters (max ${limits.maxPromptChars}). Put long context in a file in the repository and reference it.`, EXIT.usage);
    const settingsPath = path.join(runDir, 'agy-settings.json');
    writeJsonAtomic(settingsPath, buildAgySettings(cfg, mode, session.ws, cfg.userHome));
    fs.writeFileSync(path.join(runDir, 'prompt.txt'), prompt);
    const logPath = path.join(runDir, 'agy.log');
    const args = [
      '--print', prompt, '--output-format', 'stream-json', '--json-schema', cfg.schemaPath,
      '--model', sel.model, '--settings', settingsPath, '--log-file', logPath,
      '--print-timeout', `${Math.max(10, timeoutSec - 15)}s`, ...agyFlags(cfg, mode),
    ];
    if (resuming) args.push('--conversation', session.conversationId);


    const model = sel.model;
    const fpBefore = direct ? null : fingerprint(session.repo);
    const cancelFile = path.join(cfg.sessionsDir, `${name}.cancel`);
    fs.rmSync(cancelFile, { force: true });
    const baseGuard = makeGuard({ expectedPermission: profile.settings.toolPermission, expectedConversation: resuming ? session.conversationId : null, ws: session.ws, policy: cfg.models, expectedGroup: sel.group });

    const res = await runAgy({
      cmd: cfg.agyCmd, args, cwd: session.ws, env, timeoutMs: timeoutSec * 1000, logFile: logPath,
      streamFile: path.join(runDir, 'stream.jsonl'),
      guard: (text) => (fs.existsSync(cancelFile) ? 'cancelled' : baseGuard(text)),
      onSpawn: (pid, abort) => { lock.setAgyPid(pid); opts.onCancelHook?.(() => abort('cancelled')); },
    });

    if (fs.existsSync(cancelFile)) { res.abortReason = 'cancelled'; fs.rmSync(cancelFile, { force: true }); }
    let logText = '';
    try { logText = fs.readFileSync(logPath, 'utf8'); } catch { warnings.push('agy did not write its log: model/permissions/conversation could not be verified'); }
    const log = parseAgyLog(logText);
    const stream = parseStream(res.stdout);
    const result = stream.result;
    const conversationId = result?.conversation_id || log.sentTo[0] || null;
    // Herramientas que actúan fuera del workspace (MCP de memoria, navegador, etc.): no rompen el aislamiento
    // del repo, pero pueden sacar datos del workspace. Se señalan siempre, salvo salidas truncadas de la
    // propia conversación de agy en brain/<convId>/.system_generated/.
    const activeConv = conversationId || session.conversationId;
    const allowedRoots = [session.ws, ...(activeConv ? [path.join(cfg.agyHome, 'brain', activeConv, '.system_generated')] : [])];
    const outside = outsideWorkspacePaths(stream.toolCalls, allowedRoots);
    if (outside.length) warnings.push(`the agent used paths outside the ${direct ? 'repository' : 'snapshot'}: ${outside.slice(0, 5).join(', ')}${outside.length > 5 ? '…' : ''}`);
    const external = stream.toolCalls.filter((c) => /mcp|engram|mem_|browser|chrome|firebase|url|web/i.test(c.name ?? ''));
    if (external.length) warnings.push(`the agent used tools outside the workspace: ${[...new Set(external.map((c) => c.name))].join(', ')}`);
    if (/engram|ephemeralMessage/i.test(logText)) warnings.push('the agy log mentions Engram/hook injection: check agy.log');

    let changes;
    let postTree;
    let revertEntries = null;
    if (direct) {
      // Lo que cambió en el árbol de trabajo durante el turno (Claude no edita mientras tanto).
      postTree = treeSnapshot(session.root, runDir);
      changes = treeChanges(session.root, preTree, postTree, runDir);
      // Lo necesario para revert, fuera de .git: sobrevive a git gc.
      if (changes.files.length) revertEntries = saveRevertData(session.root, preTree, postTree, runDir);
      const gitAfter = gitState(session.root);
      if (gitAfter.head !== gitBefore.head || gitAfter.ref !== gitBefore.ref) warnings.push(`HEAD or the branch changed during the turn (${gitBefore.ref ?? gitBefore.head} → ${gitAfter.ref ?? gitAfter.head}): check git log`);
      if (gitAfter.index !== gitBefore.index) warnings.push('the git index (staging area) changed during the turn: check git status');
    } else {
      // ¿Modificó alguien el original durante la ejecución? (detector, no atribuye autoría)
      const d = diffFingerprints(fpBefore, fingerprint(session.repo));
      if (d.headChanged || d.changed.length) warnings.push(`the original repository changed during the run (${d.changed.slice(0, 6).join(', ')}${d.changed.length > 6 ? '…' : ''}); check whether it was the agent`);
      changes = captureTurnChanges(session.ws, `turn ${turn} (${runId})`, runDir);
      postTree = treeSnapshot(session.root, runDir);
    }

    let status = 'completed';
    let error = null;
    let exitCode = EXIT.ok;
    const stderrErr = (res.stderr.match(/AGY_ERROR:.*$/m) || [])[0];
    if (res.abortReason) {
      const r = res.abortReason;
      if (r === 'timeout') { status = 'timeout'; exitCode = EXIT.timeout; error = `no answer within ${timeoutSec}s; process killed. Large briefs time out: split the task into smaller turns, or raise --timeout (or "timeoutSec" in .agy-delegate.json)`; }
      else if (r === 'cancelled') { status = 'cancelled'; exitCode = EXIT.cancelled; error = 'cancelled by the user'; }
      else if (r === 'spawn_error') { status = 'agy_error'; exitCode = EXIT.agy; error = `could not run agy: ${res.spawnError}`; }
      else { status = 'integrity_error'; exitCode = EXIT.integrity; error = `aborted by integrity check: ${r}`; }
    } else if (res.exitCode !== 0) {
      status = res.exitCode === 3 && /timeout/i.test(res.stderr) ? 'timeout' : QUOTA_ERROR_RE.test(res.stderr) ? 'quota_exhausted' : 'agy_error';
      exitCode = { timeout: EXIT.timeout, quota_exhausted: EXIT.quota }[status] ?? EXIT.agy;
      error = `agy exited with code ${res.exitCode}${stderrErr ? `: ${excerpt(stderrErr, 400)}` : ''}`;
    } else if (!result) {
      status = 'invalid_output'; exitCode = EXIT.invalid; error = 'agy returned no result event (see stderr; a known cause is exhausted quota)';
    } else if (result.status && result.status !== 'SUCCESS') {
      const quota = QUOTA_ERROR_RE.test(`${result.status} ${result.error ?? ''} ${typeof result.response === 'string' ? result.response.slice(0, 500) : ''}`);
      status = quota ? 'quota_exhausted' : 'agy_error'; exitCode = quota ? EXIT.quota : EXIT.agy; error = `agy status=${result.status}`;
    } else if (result.finished_reason) {
      status = result.finished_reason === 'print_timeout' ? 'timeout' : 'agy_error';
      exitCode = status === 'timeout' ? EXIT.timeout : EXIT.agy; error = `incomplete turn: ${result.finished_reason}`;
    }
    const hung = status === 'timeout' ? hungTasks(res.stderr) : [];
    if (hung.length) {
      warnings.push(`agy stopped while waiting on ${hung.length} command(s) that never finished, probably hung in the sandbox (tests that open local sockets or an event loop do this): ${hung.map((h) => `\`${excerpt(h.command, 160)}\` (${h.running})`).join('; ')}. Run them natively: ${cfg.cliCmd} verify --session ${session.name}${repoCfg.verify ? '' : ' --cmd "<tests>"'}${repoCfg.autoVerify ? '' : `; to have the bridge do it after every write turn: ${cfg.cliCmd} repo-config --repo "${session.root}" --auto-verify`}`);
    }
    if (resuming && conversationId && conversationId !== session.conversationId && status === 'completed') {
      status = 'integrity_error'; exitCode = EXIT.integrity; error = `agy answered from a different conversation (${conversationId})`;
    }

    // Modelo: sin evidencia en el log de Gemini del grupo esperado y de la ruta de suscripción, la ejecución
    // no cuenta como completada (el informe y el parche se conservan para inspección).
    const labels = log.modelLabels;
    const fams = labels.map((l) => labelFamily(cfg.models, l));
    const model_ = {
      requested: model, tier: sel.tier, group: sel.group, reason: sel.reason, labels, codeAssistRoute: log.usedCodeAssist,
      familyMatch: fams.some((f) => f?.label === sel.family.label),
      // Variante (esfuerzo) que el log confirma: "Gemini 4 Neon (High)" ↔ gemini-4-neon-high.
      variant: [...new Set(labels.map(labelVariant).filter(Boolean))].join(', ') || null,
      variantMatch: !idVariant(model) || (labels.length > 0 && labels.every((l) => labelVariant(l) === idVariant(model))),
      actual: [...new Set(labels)].join(', ') || null,
      verified: labels.length > 0 && labels.every(isGeminiLabel) && fams.every((f) => f?.group === sel.group) && log.usedCodeAssist && !log.usedGeminiApi,
    };
    if (!model_.verified && status === 'completed') {
      status = 'model_unverified'; exitCode = EXIT.integrity;
      error = `the agy log does not prove that a Gemini model of group ${cfg.models.groups[sel.group].usageGroup} answered through the subscription (labels: ${labels.join(', ') || 'none'}; cloudcode route: ${log.usedCodeAssist ? 'yes' : 'no'}; Gemini API: ${log.usedGeminiApi ? 'yes' : 'no'})`;
    }

    let report = null;
    let reportIssues = [];
    let verification = null;
    if (result && status !== 'integrity_error') {
      ({ report, issues: reportIssues } = extractReport(result));
      const denied = Array.isArray(result.denied_actions) ? result.denied_actions.map((d) => d.display_name ?? d.action ?? '?') : [];
      if (!report && status === 'completed' && denied.length) {
        // Observado en real: en headless, una acción que exige aprobación se deniega y el turno acaba sin respuesta.
        status = 'permission_denied'; exitCode = EXIT.agy;
        error = `agy denied ${denied.join(', ')} (headless mode cannot ask for approval) and ended the turn without a report`;
      } else if (!report && status === 'completed') { status = 'invalid_output'; exitCode = EXIT.invalid; error = `invalid structured report (${reportIssues.join(', ')})`; }
      else if (denied.length) warnings.push(`agy denied: ${denied.join(', ')}`);
    }
    if (report) {
      verification = verifyReport({ report, ws: session.ws, mode, actualChanges: changes, toolCalls: stream.toolCalls, verifyCmd: null });
      if (reportIssues.length) warnings.push(`report with schema defects: ${reportIssues.join(', ')}`);
    }

    // Opt-in auto-verify (.agy-delegate.json "autoVerify"): runs the repo's verify command natively right
    // after a write turn with changes, while the repo lock is still held. Never when the turn touched the
    // settings file itself (Gemini must not be able to choose what runs outside its sandbox).
    /** @type {any} */
    let verifyCmd = null;
    let verifyTree = null;
    // Also after a timeout: the usual cause is a test that hangs in the sandbox, which is exactly what a native
    // run settles. The code is whatever the turn left, reviewed the same way.
    if (verification && mode === 'write' && (status === 'completed' || status === 'timeout') && changes.files.length && repoCfg.autoVerify) {
      if (changes.files.some((f) => f.path.replace(/\\/g, '/') === REPO_CONFIG)) {
        warnings.push(`auto-verify skipped: this turn modified ${REPO_CONFIG}`);
      } else {
        verifyCmd = { ...runVerify(repoCfg.verify, session.ws, repoCfg.verifyTimeoutSec ?? limits.verifyTimeoutSec ?? 600, env, runDir), auto: true, tree: postTree };
        verifyTree = treeSnapshot(session.root, runDir);
        if (verifyTree !== postTree) verifyCmd.leftChanges = excerpt(treeDiffEntries(session.root, postTree, verifyTree).map((e) => `${e.status} ${e.path}`).join(', '), 600);
        if (verifyCmd.leftChanges) warnings.push(`auto-verify modified files (not part of Gemini's turn): ${verifyCmd.leftChanges}`);
        verification = verifyReport({ report, ws: session.ws, mode, actualChanges: changes, toolCalls: stream.toolCalls, verifyCmd });
      }
    }

    const quotaAfter = quotaBefore?.ok ? storeUsage(cfg, queryUsage({ agyCmd: cfg.agyCmd, env, cwd: runDir, model, settingsPath: usageSettings })) : null;
    const delta = quotaAfter?.ok ? quotaDelta(cfg.models, sel.group, quotaBefore, quotaAfter) : null;
    const qAfter = quotaAfter?.ok ? quotaCheck(cfg.models, sel.group, quotaAfter) : null;
    if (status === 'invalid_output' && qAfter && !qAfter.ok && !qAfter.unknown) {
      status = 'quota_exhausted'; exitCode = EXIT.quota; error = `empty output and exhausted quota in ${cfg.models.groups[sel.group].usageGroup}`;
    }

    if (model_.verified && (!model_.familyMatch || !model_.variantMatch)) warnings.push(`the log confirms ${model_.actual}, not the requested model (${model}): the result comes from that model`);
    if (log.toolPermission && log.toolPermission !== profile.settings.toolPermission && status === 'completed') warnings.push(`unexpected effective permission: ${log.toolPermission}`);
    const sandbox = sandboxEnabled(cfg);
    // Commands the guard denied during the turn (the hook logs them next to this turn's rules).
    const guardLog = path.join(runDir, 'guard.log');
    const guardBlocked = fs.existsSync(guardLog) ? fs.readFileSync(guardLog, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
    if (guardBlocked.length) warnings.push(`the command guard blocked ${guardBlocked.length} command(s): ${guardBlocked.slice(0, 3).map((b) => `${b.id}: ${String(b.command).slice(0, 80)}`).join(' | ')}${guardBlocked.length > 3 ? ' …' : ''}`);
    if (!terminalIsolated(cfg, mode)) warnings.push(`no terminal isolation (sandbox off, toolPermission always-proceed): Gemini's commands ran natively and unreviewed, with this user's access to the machine${log.sandbox ? ' (but the log shows the sandbox was enabled)' : ''}`);
    else if (!sandbox) warnings.push(`sandbox not requested, but toolPermission ${profile.settings.toolPermission} still isolates terminal commands (local connections blocked); only always-proceed runs them natively`);
    // A copy does not protect linked paths: the link lives inside the workspace (Auto writes there without
    // asking) and points to the original; those changes show up neither in the patch nor in the fingerprint.
    if (session.links?.length) warnings.push(`--link ${session.links.join(', ')}: WRITABLE link to the original, outside the copy's protection; its changes are not in the patch`);
    if (sandbox && logText && !log.sandbox && status === 'completed') warnings.push('sandbox was requested but the agy log does not confirm it was enabled');

    // Persistir la conversación aunque el turno falle, para poder retomarla explícitamente.
    if (!resuming && conversationId && UUID_RE.test(conversationId)) session.conversationId = conversationId;
    session.turns = turn;
    session.badStreak = (status !== 'completed' || verification?.verdict === 'unsupported' || (verifyCmd && verifyCmd.exitCode !== 0)) ? (session.badStreak ?? 0) + 1 : 0;
    if (opts.model || opts.tier || sel.reason.startsWith('fallback')) Object.assign(session, { model: sel.model, tier: sel.tier, modelReason: sel.reason });
    session.lastRunId = runId;
    // A previous verify no longer describes this turn's code; an auto-verify of this turn does.
    session.lastVerify = verifyCmd ? { command: verifyCmd.command, exitCode: verifyCmd.exitCode, tail: excerpt(verifyCmd.tail, 1200), tree: verifyTree } : null;
    session.lastPostTree = postTree;
    session.updatedAt = new Date().toISOString();
    saveSession(cfg, session);

    // Modo directo: los cambios ya están en el repo; el parche del turno es para revisarlos (o revertirlos).
    const patch = direct ? changes.turnPatch : changes.cumulativePatch;
    const convDbPath = conversationId ? path.join(cfg.agyHome, 'conversations', `${conversationId}.db`) : null;
    const convDbBytes = convDbPath && fs.existsSync(convDbPath) ? fs.statSync(convDbPath).size : null;
    const run = {
      runId, session: name, turn, mode, isolation: session.isolation, root: session.root, preTree, postTree, revert: revertEntries,
      kind: kind ?? null, repo: session.repo, ws: session.ws, conversationId, convDbBytes,
      newConversation: !resuming, status, error, warnings, model: model_, effectivePermission: log.toolPermission, sandbox: { requested: sandbox, effective: log.sandbox },
      wallMs: res.wallMs, exitCode: res.exitCode, abortReason: res.abortReason ?? null,
      quota: quotaBefore ? { before: quotaBefore, after: quotaAfter, delta, state: quotaState } : null, guard: { active: guardActive, blocked: guardBlocked }, snapshotOmitted: session.snapshot?.omitted ?? 0,
      agyReported: result ? { status: result.status, finished_reason: result.finished_reason ?? null, duration_seconds: result.duration_seconds ?? null, num_turns: result.num_turns ?? null, usage: result.usage ?? null, turnUsage: stream.turnUsage ?? null } : null,
      toolCallCount: stream.toolCalls.length, toolCalls: stream.toolCalls, streamEvents: stream.events, report, reportIssues, verification, verifyCmd,
      changes: { files: changes.files, stat: changes.stat, turnPatch: changes.turnPatch, cumulativePatch: patch },
      patch, applyHint: !direct && patch && session.gitPrefix ? `git -C "${session.gitPrefix.top}" apply --3way ${session.gitPrefix.prefix ? `--directory="${session.gitPrefix.prefix.replace(/\/$/, '')}" ` : ''}"${patch}"` : null,
      revertHint: direct && patch ? `${cfg.cliCmd} revert ${runId}` : null,
      stderrTail: excerpt(redact(res.stderr.slice(-2000)), 2000), promptChars: prompt.length,
      detailsCmd: `${cfg.cliCmd} show ${runId} --section findings|changes|commands|uncertainties|next|raw`,
    };
    const compact = renderCompact(run);
    run.compactChars = compact.length;
    writeJsonAtomic(path.join(runDir, 'run.json'), run);
    fs.writeFileSync(path.join(runDir, 'compact.txt'), compact);
    appendLedger(cfg, {
      type: 'run', runId, session: name, turn, mode, isolation: session.isolation, kind: kind ?? null, model, modelActual: model_.verified ? model_.actual : null, tier: sel.tier, group: sel.group, modelVerified: model_.verified, modelLabels: labels, quotaDelta: delta,
      conversationId, convDbBytes, newConversation: !resuming, status, verdict: verification?.verdict ?? null,
      findings: verification?.counts.findings ?? 0, corroborated: verification?.counts.corroborated ?? 0,
      changedFiles: changes.files.length, verifyExit: verifyCmd ? verifyCmd.exitCode : null, timeoutSec, wallMs: res.wallMs,
      agyUsage: result?.usage ?? null, turnUsage: stream.turnUsage ?? null, promptChars: prompt.length, compactChars: compact.length, toolCalls: stream.toolCalls.length,
      warnings: warnings.length, outcome: null,
    });
    return { exitCode, compact, run };
  } finally {
    // Si falló un prechequeo antes de lanzar agy (sin run.json ni agy.log), no dejar carpetas vacías en runs/.
    if (!fs.existsSync(path.join(runDir, 'run.json')) && !fs.existsSync(path.join(runDir, 'agy.log'))) {
      try { fs.rmSync(runDir, { recursive: true, force: true }); } catch { /* omitido */ }
    }
    repoLock?.release();
    lock.release();
  }
}
