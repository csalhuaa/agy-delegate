// Un turno de delegación: start (conversación nueva, o adoptada por ID con --conversation) o continue.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { sanitizedEnv, normalizePath, samePath } from './config.mjs';
import { buildAgySettings, outsideWorkspacePaths, sandboxEnabled, agyFlags } from './permissions.mjs';
import { runAgy, parseAgyLog, parseStream, isGeminiLabel, excerpt, redact } from './agy.mjs';
import { createSnapshot, fingerprint, diffFingerprints, captureTurnChanges, gitPrefix, BRIDGE_DIR } from './snapshot.mjs';
import { repoRoot, treeSnapshot, treeChanges, treeDiffEntries, gitState, revertTurn, saveRevertData } from './tree.mjs';
import { buildPrompt, extractReport, verifyReport, renderCompact } from './report.mjs';
import { selectModel, labelFamily, queryUsage, quotaCheck, quotaDelta, QUOTA_ERROR_RE } from './models.mjs';
import {
  BridgeError, EXIT, UUID_RE, checkName, loadSession, saveSession, acquireLock, newRunId, appendLedger, writeJsonAtomic,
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
  try { if (session.isolation === 'direct') repoLock = acquireLock(cfg, repoLockName(session.root), `El repo ${session.root} (otro turno de agy, verify o revert)`); } catch (e) { lock.release(); throw e; }
  return { release() { repoLock?.release(); lock.release(); } };
}

/**
 * Verificación local: ejecuta el comando que escribe Claude o el usuario (nunca uno propuesto por Gemini)
 * a velocidad nativa y sin sandbox. Queda ligada al árbol exacto que se verificó: solo corre si el código
 * coincide con el que dejó el último turno (lo revisado) y su resultado solo se envía a Gemini si el
 * código no cambió antes del siguiente turno.
 */
export function verifySession(cfg, { session: name, command, timeoutSec = 300 }) {
  if (!command?.trim()) throw new BridgeError('usage', 'Falta --cmd "COMANDO" (p. ej. "npm test").', EXIT.usage);
  const session = loadSession(cfg, checkName(name));
  if (!session) throw new BridgeError('session_missing', `No existe la sesión "${name}".`, EXIT.usage);
  if (!session.lastRunId) throw new BridgeError('usage', 'La sesión no tiene ningún turno que verificar.', EXIT.usage);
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
      try { files = treeDiffEntries(session.root, expected, tree).map((e) => e.path); } catch { files = ['(detalle no disponible: git gc limpió el árbol anterior)']; }
      throw new BridgeError('workspace_changed', `El código cambió después del último turno (${files.slice(0, 8).join(', ')}${files.length > 8 ? '…' : ''}); no coincide con lo que dejó Gemini. Ejecuta las pruebas directamente o haz un nuevo turno.`, EXIT.integrity);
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
      `verificación local ${run.runId}: \`${v.command}\` → ${v.timedOut ? 'TIMEOUT' : `exit ${v.exitCode}`} ${ok ? '✓' : '✗'} · ${Math.round(v.wallMs / 100) / 10}s${run.verification ? ` · veredicto: ${run.verification.verdict}` : ''}`,
    ];
    if (!ok) lines.push(`salida (final):\n${v.tail}`, `El resultado se enviará a Gemini en el próximo "continue --session ${session.name}".`);
    if (v.leftChanges) lines.push(`⚠ la verificación modificó archivos (no son del turno de Gemini): ${v.leftChanges}`);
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
  if (!/^r[\w-]+$/.test(runId ?? '') || !fs.existsSync(runPath)) throw new BridgeError('no_run', `No existe la ejecución ${runId}`, EXIT.usage);
  const run = JSON.parse(fs.readFileSync(runPath, 'utf8'));
  if (run.isolation !== 'direct') throw new BridgeError('usage', 'Solo se revierten turnos en modo directo (en modo copia el original no se modificó).', EXIT.usage);
  if (run.preTree === run.postTree) return { exitCode: EXIT.ok, text: 'Ese turno no cambió archivos.' };
  const session = loadSession(cfg, run.session) ?? { name: run.session, isolation: 'direct', root: run.root };
  const locks = lockSessionAndRepo(cfg, { ...session, isolation: 'direct', root: run.root });
  try {
    const r = revertTurn(run.root, run.preTree, run.postTree, { entries: run.revert ?? undefined, runDir: path.join(cfg.runsDir, runId) });
    appendLedger(cfg, { type: 'revert', runId, ok: r.ok, restored: r.restored.length, conflicts: r.conflicts.length });
    if (!r.ok) return { exitCode: EXIT.conflict, text: `No se revirtió nada: ${r.conflicts.length} archivo(s) cambiaron después del turno.\n${r.conflicts.map((c) => `  ${c}`).join('\n')}\nRevisa el parche (${run.patch}) y decide qué conservar.` };
    return { exitCode: EXIT.ok, text: `Revertido ${runId}: ${r.restored.length} archivo(s) vuelven al estado previo al turno.\n${r.restored.map((c) => `  ${c}`).join('\n')}\nLos contenidos del turno siguen en git (árbol ${run.postTree}).` };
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
    command, exitCode: r.error ? null : r.status, timedOut: r.error?.code === 'ETIMEDOUT',
    wallMs: Math.round(performance.now() - started), tail: excerpt(output.slice(-1500), 1500),
  };
}

/** opts: { action:'start'|'continue', session, repo, task, mode, model, tier, allowFallback, timeoutSec, verify, verifyTimeoutSec, kind, refresh, allowStale, excludes, links, forceTurn, onCancelHook } */
export async function delegate(cfg, opts) {
  const runId = newRunId();
  const name = checkName(opts.session || `s-${runId.slice(1)}`);
  const existing = loadSession(cfg, name);
  if (opts.action === 'start' && existing) throw new BridgeError('session_exists', `La sesión "${name}" ya existe (conv ${existing.conversationId ?? '?'}). Usa "continue" o elige otro nombre.`, EXIT.usage);
  if (opts.action === 'continue' && !existing) throw new BridgeError('session_missing', `No existe la sesión "${name}". No se crea una nueva automáticamente: usa "start".`, EXIT.usage);
  if (!opts.task?.trim()) throw new BridgeError('no_task', 'Falta la tarea (--task o --task-file).', EXIT.usage);
  if (opts.verify) throw new BridgeError('usage', '--verify ya no se ejecuta al terminar el turno (correría código sin revisar fuera del sandbox). Revisa el parche y después: agy-delegate verify --session N --cmd "CMD".', EXIT.usage);

  const lock = acquireLock(cfg, name);
  const warnings = [...lock.warnings];
  const runDir = path.join(cfg.runsDir, runId);
  fs.mkdirSync(runDir, { recursive: true });
  let session = existing;
  let repoLock = null;
  try {
    const mode = existing?.mode ?? opts.mode ?? 'read';
    if (!['read', 'write'].includes(mode)) throw new BridgeError('bad_mode', `Modo inválido: ${mode}`, EXIT.usage);
    if (existing && opts.mode && opts.mode !== existing.mode) throw new BridgeError('mode_change', `La sesión es de modo ${existing.mode}; no se puede cambiar a ${opts.mode}.`, EXIT.usage);
    // En continue se mantiene el modelo de la sesión salvo --model/--tier explícitos.
    let sel = existing && !opts.model && !opts.tier
      ? { ...selectModel(cfg.models, { model: existing.model }), tier: existing.tier ?? null, reason: `modelo de la sesión (${existing.modelReason ?? existing.model})` }
      : selectModel(cfg.models, { mode, kind: opts.kind ?? existing?.kind, tier: opts.tier, model: opts.model });
    const limits = cfg.limits;
    const timeoutSec = opts.timeoutSec ?? limits.timeoutSec;
    let refreshedFiles = null;
    const profile = cfg.profiles[mode];
    const { env, removed } = sanitizedEnv();
    if (removed.some((k) => /GEMINI|GOOGLE|AGY_ADC/i.test(k))) warnings.push(`variables de facturación por API eliminadas del entorno: ${removed.filter((k) => /GEMINI|GOOGLE|AGY_ADC/i.test(k)).join(', ')}`);
    const usageSettings = path.join(runDir, 'usage-settings.json');
    writeJsonAtomic(usageSettings, profile.settings);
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
        if (!quotaBefore.ok) throw new BridgeError('quota_unknown', `No se pudo consultar la cuota (${quotaBefore.error}); no se delega sin control de cuota. Revisa "agy-delegate quota"; para omitir el control a sabiendas: quota.check=false en config/models.json.`, EXIT.quota);
        {
          quotaState = quotaCheck(cfg.models, sel.group, quotaBefore);
          if (quotaState.unknown) throw new BridgeError('quota_unknown', `${quotaState.blocked.join('; ')}: no se puede comprobar la cuota del modelo elegido; no se delega. Revisa "agy-delegate quota".`, EXIT.quota);
          warnings.push(...quotaState.warnings);
          if (!quotaState.ok) {
            const alt = cfg.models.fallback[sel.group];
            const altSel = alt && opts.allowFallback ? selectModel(cfg.models, { tier: alt }) : null;
            const altState = altSel ? quotaCheck(cfg.models, altSel.group, quotaBefore) : null;
            if (!altState?.ok) {
              const hint = alt && !opts.allowFallback ? ` Alternativa posible: --allow-fallback (${cfg.models.tiers[alt]?.model}, cuota semanal propia).` : '';
              throw new BridgeError('quota_low', `Cuota insuficiente en ${cfg.models.groups[sel.group].usageGroup}: ${quotaState.blocked.join('; ')}.${altState ? ` La alternativa tampoco tiene cuota: ${altState.blocked.join('; ')}.` : hint} No se cambia de grupo automáticamente.`, EXIT.quota);
            }
            warnings.push(`cambio de grupo AUTORIZADO (--allow-fallback): ${sel.model} bloqueado (${quotaState.blocked.join('; ')}) → ${altSel.model}`);
            sel = { ...altSel, reason: `fallback autorizado → ${altSel.reason}` };
            quotaState = altState;
            warnings.push(...altState.warnings);
          }
        }
      }
    };

    if (!existing) {
      const repo = path.resolve(opts.repo ?? '');
      if (!opts.repo || !fs.statSync(repo, { throwIfNoEntry: false })?.isDirectory()) throw new BridgeError('bad_repo', `--repo no es un directorio: ${opts.repo}`, EXIT.usage);
      if (samePath(repo, cfg.stateDir) || normalizePath(repo).startsWith(normalizePath(cfg.stateDir) + path.sep)) throw new BridgeError('bad_repo', 'El repo no puede estar dentro del estado del bridge.', EXIT.usage);
      // Adoptar una conversación existente de agy (p. ej. creada en tu Antigravity habitual): se reanuda
      // tal cual, pero trabajando sobre el snapshot del repo indicado.
      if (opts.conversation) {
        if (!UUID_RE.test(opts.conversation)) throw new BridgeError('usage', `--conversation debe ser un UUID: ${opts.conversation}`, EXIT.usage);
        const convDb = path.join(cfg.agyHome, 'conversations', `${opts.conversation}.db`);
        if (!fs.existsSync(convDb)) throw new BridgeError('conversation_missing', `La conversación ${opts.conversation} no existe en agy (${cfg.agyHome}).`, EXIT.integrity);
        const dbBytes = fs.statSync(convDb).size;
        const mb = (b) => `${(b / (1024 * 1024)).toFixed(1)} MB`;
        if (limits.maxAdoptConversationBytes && dbBytes > limits.maxAdoptConversationBytes && !opts.forceTurn) {
          throw new BridgeError('conversation_too_large', `La conversación ${opts.conversation} ocupa ${mb(dbBytes)} (límite ${mb(limits.maxAdoptConversationBytes)}): reanudarla dispara tiempo y cuota. Inicia una sesión nueva con un resumen, o usa --force-turn para adoptarla igualmente.`, EXIT.usage);
        }
        if (limits.warnConversationBytes && dbBytes > limits.warnConversationBytes) {
          warnings.push(`conversación adoptada grande (${mb(dbBytes)}): el historial encarece cada turno; considera una sesión nueva con un resumen`);
        }
        // Una conversación = una sesión del puente: dos sesiones sobre el mismo ID escribirían a la vez en la
        // misma base de agy y mezclarían historiales de workspaces distintos.
        const owner = sessionOwning(cfg, opts.conversation);
        if (owner) throw new BridgeError('conversation_in_use', `La conversación ${opts.conversation} ya pertenece a la sesión "${owner}". Usa "continue --session ${owner}" o elimínala con "drop".`, EXIT.conflict);
        warnings.push(`conversación adoptada ${opts.conversation}: no la uses a la vez desde tu Antigravity mientras el puente trabaja`);
      }
      const isolation = opts.isolation ?? 'direct';
      if (!['direct', 'copy'].includes(isolation)) throw new BridgeError('usage', `--isolation debe ser direct o copy: ${isolation}`, EXIT.usage);
      const base = {
        name, mode, model: sel.model, tier: sel.tier, kind: opts.kind ?? null, modelReason: sel.reason, isolation,
        conversationId: opts.conversation ?? null, adopted: Boolean(opts.conversation), turns: 0, createdAt: new Date().toISOString(),
      };
      if (isolation === 'direct') {
        // Modo directo (por defecto): Gemini trabaja en el repo real, desde su raíz git.
        const root = repoRoot(repo);
        if (!root) throw new BridgeError('bad_repo', `${repo} no es un repositorio git: el modo directo necesita git para registrar los cambios de cada turno. Usa --isolation copy.`, EXIT.usage);
        if (opts.links?.length || opts.excludes?.length) throw new BridgeError('usage', '--link y --exclude solo tienen sentido con --isolation copy.', EXIT.usage);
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
      if (!session.conversationId || !UUID_RE.test(session.conversationId)) throw new BridgeError('conversation_missing', `La sesión "${name}" no tiene un ID de conversación válido (¿falló su primer turno?). Inicia una sesión nueva.`, EXIT.integrity);
      const convDb = path.join(cfg.agyHome, 'conversations', `${session.conversationId}.db`);
      if (!fs.existsSync(convDb)) throw new BridgeError('conversation_missing', `La conversación ${session.conversationId} ya no existe en agy. No se creará otra en su lugar.`, EXIT.integrity);
      const dbBytes = fs.statSync(convDb).size;
      if (limits.warnConversationBytes && dbBytes > limits.warnConversationBytes) {
        warnings.push(`historial de conversación grande (${(dbBytes / (1024 * 1024)).toFixed(1)} MB en agy): encarece cada turno; considera una sesión nueva con un resumen`);
      }
      session.isolation ??= 'copy'; // sesiones anteriores a la V1.1
      session.root ??= session.ws;
      if (session.isolation === 'copy' && !fs.existsSync(path.join(session.ws, '.git'))) throw new BridgeError('workspace_missing', `Falta el snapshot de la sesión: ${session.ws}`, EXIT.integrity);
      if (session.turns >= limits.maxTurnsPerSession && !opts.forceTurn) throw new BridgeError('turn_limit', `La sesión alcanzó ${session.turns} turnos (tope ${limits.maxTurnsPerSession}). Evalúa si conviene seguir; usa --force-turn para continuar.`, EXIT.usage);
      if ((session.badStreak ?? 0) >= limits.maxConsecutiveBad && !opts.forceTurn) throw new BridgeError('rework_loop', `Los últimos ${session.badStreak} turnos fallaron o no tuvieron respaldo verificable. Repetir rara vez lo arregla: replantea la tarea, hazla tú o usa --force-turn.`, EXIT.usage);
      if (session.turns + 1 >= limits.warnTurnsFrom) warnings.push(`turno ${session.turns + 1}: el historial encarece cada turno; considera una sesión nueva con un resumen`);
      if (!fs.existsSync(session.repo)) throw new BridgeError('bad_repo', `El repo original ya no existe: ${session.repo}`, EXIT.integrity);
      checkQuota();
      const now = session.isolation === 'copy' ? fingerprint(session.repo) : null;
      if (now && now.hash !== session.sourceFingerprint) {
        const prevEntries = JSON.parse(fs.readFileSync(path.join(cfg.sessionsDir, `${name}.fingerprint.json`), 'utf8'));
        const d = diffFingerprints({ head: session.sourceHead, entries: prevEntries }, now);
        const desc = `${d.headChanged ? 'HEAD cambió; ' : ''}${d.changed.length} archivo(s): ${d.changed.slice(0, 8).join(', ')}${d.changed.length > 8 ? '…' : ''}`;
        if (opts.refresh) {
          if (session.mode === 'write') throw new BridgeError('refresh_write', 'No se puede refrescar una sesión de escritura (perdería sus cambios). Inicia una sesión nueva.', EXIT.usage);
          createSnapshot(session.repo, session.ws, { limits, excludes: session.excludes, links: session.links });
          refreshedFiles = d.changed;
          session.sourceFingerprint = now.hash;
          session.sourceHead = now.head;
          writeJsonAtomic(path.join(cfg.sessionsDir, `${name}.fingerprint.json`), now.entries);
          warnings.push(`snapshot refrescado (${desc})`);
        } else if (opts.allowStale) {
          warnings.push(`snapshot obsoleto respecto al original (${desc})`);
        } else {
          throw new BridgeError('stale_session', `El repo original cambió desde que se creó el snapshot (${desc}). Usa --refresh (solo lectura), --allow-stale o una sesión nueva.`, EXIT.integrity);
        }
      }
    }

    const turn = session.turns + 1;
    const direct = session.isolation === 'direct';
    // Reanudar = la sesión ya tiene conversación (continue, o start adoptando un ID).
    const resuming = Boolean(session.conversationId);
    // Trabajo secuencial: un único turno de agy por repo a la vez (también entre sesiones distintas).
    if (direct) repoLock = acquireLock(cfg, repoLockName(session.root), `El repo ${session.root} (otro turno de agy, verify o revert)`);
    const preTree = treeSnapshot(session.root, runDir);
    const gitBefore = direct ? gitState(session.root) : null;
    // Cambios hechos por Claude o el usuario desde el turno anterior: se le dicen a Gemini.
    if (direct && session.lastPostTree && session.lastPostTree !== preTree) {
      try { refreshedFiles = treeDiffEntries(session.root, session.lastPostTree, preTree).map((e) => e.path); } catch { refreshedFiles = ['(no se pudo calcular)']; }
    }
    // La verificación solo vale para el código exacto que se verificó.
    const verifyFeedback = turn > 1 && session.lastVerify && (!session.lastVerify.tree || session.lastVerify.tree === preTree) ? session.lastVerify : null;
    const prompt = buildPrompt({
      mode, task: opts.task, turn, isolation: session.isolation, omittedCount: session.snapshot?.omitted ?? 0, refreshedFiles,
      adoptedFrom: !direct && session.adopted && turn === 1 ? session.repo : null, verifyFeedback,
    });
    if (prompt.length > limits.maxPromptChars) throw new BridgeError('prompt_too_long', `Prompt de ${prompt.length} caracteres (máx. ${limits.maxPromptChars}). Pon el contexto extenso en un archivo del repo y referéncialo.`, EXIT.usage);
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
    try { logText = fs.readFileSync(logPath, 'utf8'); } catch { warnings.push('agy no escribió su log: no se pudo verificar modelo/permisos/conversación'); }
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
    if (outside.length) warnings.push(`el agente usó rutas fuera del ${direct ? 'repo' : 'snapshot'}: ${outside.slice(0, 5).join(', ')}${outside.length > 5 ? '…' : ''}`);
    const external = stream.toolCalls.filter((c) => /mcp|engram|mem_|browser|chrome|firebase|url|web/i.test(c.name ?? ''));
    if (external.length) warnings.push(`el agente usó herramientas externas al workspace: ${[...new Set(external.map((c) => c.name))].join(', ')}`);
    if (/engram|ephemeralMessage/i.test(logText)) warnings.push('el log de agy menciona Engram/inyección de hooks: revisa agy.log');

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
      if (gitAfter.head !== gitBefore.head || gitAfter.ref !== gitBefore.ref) warnings.push(`HEAD o la rama cambiaron durante el turno (${gitBefore.ref ?? gitBefore.head} → ${gitAfter.ref ?? gitAfter.head}): revisa git log`);
      if (gitAfter.index !== gitBefore.index) warnings.push('el índice de git (área de preparación) cambió durante el turno: revisa git status');
    } else {
      // ¿Modificó alguien el original durante la ejecución? (detector, no atribuye autoría)
      const d = diffFingerprints(fpBefore, fingerprint(session.repo));
      if (d.headChanged || d.changed.length) warnings.push(`el repo original cambió durante la ejecución (${d.changed.slice(0, 6).join(', ')}${d.changed.length > 6 ? '…' : ''}); revisa si fue el agente`);
      changes = captureTurnChanges(session.ws, `turn ${turn} (${runId})`, runDir);
      postTree = treeSnapshot(session.root, runDir);
    }

    let status = 'completed';
    let error = null;
    let exitCode = EXIT.ok;
    const stderrErr = (res.stderr.match(/AGY_ERROR:.*$/m) || [])[0];
    if (res.abortReason) {
      const r = res.abortReason;
      if (r === 'timeout') { status = 'timeout'; exitCode = EXIT.timeout; error = `sin respuesta en ${timeoutSec}s; proceso terminado`; }
      else if (r === 'cancelled') { status = 'cancelled'; exitCode = EXIT.cancelled; error = 'cancelado por el usuario'; }
      else if (r === 'spawn_error') { status = 'agy_error'; exitCode = EXIT.agy; error = `no se pudo ejecutar agy: ${res.spawnError}`; }
      else { status = 'integrity_error'; exitCode = EXIT.integrity; error = `abortado por control de integridad: ${r}`; }
    } else if (res.exitCode !== 0) {
      status = res.exitCode === 3 && /timeout/i.test(res.stderr) ? 'timeout' : QUOTA_ERROR_RE.test(res.stderr) ? 'quota_exhausted' : 'agy_error';
      exitCode = { timeout: EXIT.timeout, quota_exhausted: EXIT.quota }[status] ?? EXIT.agy;
      error = `agy salió con código ${res.exitCode}${stderrErr ? `: ${excerpt(stderrErr, 400)}` : ''}`;
    } else if (!result) {
      status = 'invalid_output'; exitCode = EXIT.invalid; error = 'agy no devolvió un evento de resultado (ver stderr; una causa conocida es la cuota agotada)';
    } else if (result.status && result.status !== 'SUCCESS') {
      const quota = QUOTA_ERROR_RE.test(`${result.status} ${result.error ?? ''} ${typeof result.response === 'string' ? result.response.slice(0, 500) : ''}`);
      status = quota ? 'quota_exhausted' : 'agy_error'; exitCode = quota ? EXIT.quota : EXIT.agy; error = `agy status=${result.status}`;
    } else if (result.finished_reason) {
      status = result.finished_reason === 'print_timeout' ? 'timeout' : 'agy_error';
      exitCode = status === 'timeout' ? EXIT.timeout : EXIT.agy; error = `turno incompleto: ${result.finished_reason}`;
    }
    if (resuming && conversationId && conversationId !== session.conversationId && status === 'completed') {
      status = 'integrity_error'; exitCode = EXIT.integrity; error = `agy respondió desde otra conversación (${conversationId})`;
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
      error = `el log de agy no prueba que respondiera Gemini del grupo ${cfg.models.groups[sel.group].usageGroup} por la suscripción (etiquetas: ${labels.join(', ') || 'ninguna'}; ruta cloudcode: ${log.usedCodeAssist ? 'sí' : 'no'}; API Gemini: ${log.usedGeminiApi ? 'sí' : 'no'})`;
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
        error = `agy denegó ${denied.join(', ')} (headless no puede pedir aprobación) y terminó el turno sin informe`;
      } else if (!report && status === 'completed') { status = 'invalid_output'; exitCode = EXIT.invalid; error = `informe estructurado inválido (${reportIssues.join(', ')})`; }
      else if (denied.length) warnings.push(`agy denegó: ${denied.join(', ')}`);
    }
    if (report) {
      verification = verifyReport({ report, ws: session.ws, mode, actualChanges: changes, toolCalls: stream.toolCalls, verifyCmd: null });
      if (reportIssues.length) warnings.push(`informe con defectos de esquema: ${reportIssues.join(', ')}`);
    }

    const quotaAfter = quotaBefore?.ok ? storeUsage(cfg, queryUsage({ agyCmd: cfg.agyCmd, env, cwd: runDir, model, settingsPath: usageSettings })) : null;
    const delta = quotaAfter?.ok ? quotaDelta(cfg.models, sel.group, quotaBefore, quotaAfter) : null;
    const qAfter = quotaAfter?.ok ? quotaCheck(cfg.models, sel.group, quotaAfter) : null;
    if (status === 'invalid_output' && qAfter && !qAfter.ok && !qAfter.unknown) {
      status = 'quota_exhausted'; exitCode = EXIT.quota; error = `salida vacía y cuota agotada en ${cfg.models.groups[sel.group].usageGroup}`;
    }

    if (model_.verified && (!model_.familyMatch || !model_.variantMatch)) warnings.push(`el log confirma ${model_.actual}, distinto del modelo pedido (${model}): el resultado corresponde a ese modelo`);
    if (log.toolPermission && log.toolPermission !== profile.settings.toolPermission && status === 'completed') warnings.push(`permiso efectivo inesperado: ${log.toolPermission}`);
    const sandbox = sandboxEnabled(cfg);
    if (!sandbox) warnings.push(`sandbox no solicitado (config): Auto puede activarlo por su cuenta (documentación de agy), así que el aislamiento real no está garantizado en ningún sentido${log.sandbox ? ' (el log indica que se activó)' : ''}`);
    // La copia no protege lo enlazado: la unión está dentro del workspace (Auto escribe ahí sin preguntar) y apunta
    // al original; esos cambios no salen en el parche ni en la huella.
    if (session.links?.length) warnings.push(`--link ${session.links.join(', ')}: unión ESCRIBIBLE al original, fuera de la protección de la copia; sus cambios no aparecen en el parche`);
    if (sandbox && logText && !log.sandbox && status === 'completed') warnings.push('se pidió sandbox pero el log de agy no confirma que se activara');

    // Persistir la conversación aunque el turno falle, para poder retomarla explícitamente.
    if (!resuming && conversationId && UUID_RE.test(conversationId)) session.conversationId = conversationId;
    session.turns = turn;
    session.badStreak = (status !== 'completed' || verification?.verdict === 'unsupported') ? (session.badStreak ?? 0) + 1 : 0;
    if (opts.model || opts.tier || sel.reason.startsWith('fallback')) Object.assign(session, { model: sel.model, tier: sel.tier, modelReason: sel.reason });
    session.lastRunId = runId;
    session.lastVerify = null; // la verificación anterior ya no describe el código de este turno
    session.lastPostTree = postTree;
    session.updatedAt = new Date().toISOString();
    saveSession(cfg, session);

    // Modo directo: los cambios ya están en el repo; el parche del turno es para revisarlos (o revertirlos).
    const patch = direct ? changes.turnPatch : changes.cumulativePatch;
    const convDbPath = conversationId ? path.join(cfg.agyHome, 'conversations', `${conversationId}.db`) : null;
    const convDbBytes = convDbPath && fs.existsSync(convDbPath) ? fs.statSync(convDbPath).size : null;
    const run = {
      runId, session: name, turn, mode, isolation: session.isolation, root: session.root, preTree, postTree, revert: revertEntries,
      kind: opts.kind ?? session.kind ?? null, repo: session.repo, ws: session.ws, conversationId, convDbBytes,
      newConversation: !resuming, status, error, warnings, model: model_, effectivePermission: log.toolPermission, sandbox: { requested: sandbox, effective: log.sandbox },
      wallMs: res.wallMs, exitCode: res.exitCode, abortReason: res.abortReason ?? null,
      quota: quotaBefore ? { before: quotaBefore, after: quotaAfter, delta, state: quotaState } : null, snapshotOmitted: session.snapshot?.omitted ?? 0,
      agyReported: result ? { status: result.status, finished_reason: result.finished_reason ?? null, duration_seconds: result.duration_seconds ?? null, num_turns: result.num_turns ?? null, usage: result.usage ?? null, turnUsage: stream.turnUsage ?? null } : null,
      toolCallCount: stream.toolCalls.length, toolCalls: stream.toolCalls, streamEvents: stream.events, report, reportIssues, verification, verifyCmd: null,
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
      type: 'run', runId, session: name, turn, mode, isolation: session.isolation, kind: opts.kind ?? session.kind ?? null, model, modelActual: model_.verified ? model_.actual : null, tier: sel.tier, group: sel.group, modelVerified: model_.verified, modelLabels: labels, quotaDelta: delta,
      conversationId, convDbBytes, newConversation: !resuming, status, verdict: verification?.verdict ?? null,
      findings: verification?.counts.findings ?? 0, corroborated: verification?.counts.corroborated ?? 0,
      changedFiles: changes.files.length, verifyExit: null, wallMs: res.wallMs,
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
