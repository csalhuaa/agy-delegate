#!/usr/bin/env node
// agy-delegate: delegación mínima y verificable de Claude Code a Antigravity CLI.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { loadConfig, sanitizedEnv, ROOT, defaultStateDir, normalizePath, samePath, isDevCheckout } from '../src/config.mjs';
import { buildAgySettings } from '../src/permissions.mjs';
import { delegate, storeUsage, verifySession, revertRun } from '../src/delegate.mjs';
import { repoRoot } from '../src/tree.mjs';
import { killTree, isAlive } from '../src/agy.mjs';
import { queryUsage, quotaCheck, pct } from '../src/models.mjs';
import { parseModelList, buildPolicy } from '../src/discover.mjs';
import { BridgeError, EXIT, UUID_RE, readJson, loadSession, readLock, readLedger, appendLedger, checkName, median } from '../src/store.mjs';

const HELP = `agy-delegate — delega tareas a Antigravity (Gemini) en el repo real (modo directo, por defecto)

  start    --repo DIR (--task TEXTO | --task-file F|-) [--session N] [--mode read|write]
           [--kind ETIQUETA] [--tier light|standard|deep|argon] [--model ID] [--allow-fallback]
           [--timeout S] [--conversation ID]
           (--conversation: continúa una conversación existente de agy, p. ej. creada en tu Antigravity)
           [--isolation direct|copy]   copy: copia desechable (paralelismo o repos sin git)
           [--exclude RUTA]... [--link node_modules]...  (solo copy)
  continue --session N (--task ... | --task-file ...) [--timeout S] [--force-turn]
           [--refresh | --allow-stale]  (solo copy)            reanuda EXACTAMENTE esa conversación
  verify   --session N --cmd "CMD" [--verify-timeout S]    ejecuta CMD sobre el código exacto del último turno
           (nativo, sin sandbox); si falla, el resultado va a Gemini en el próximo continue
  revert   RUN_ID     deshace los cambios de ese turno (modo directo) solo si nadie los tocó después
  show     RUN_ID [--section summary|findings|changes|commands|uncertainties|next|patch|raw|prompt]
  outcome  RUN_ID --result accepted|rework|rejected [--note TEXTO] [--close]
           (--close: al dar por cerrada la tarea/PR, limpia la sesión y su .db si lo creó el puente)
  quota    estado de cuota por grupo (agy -p /usage, sin gastar cuota)
  sessions [--repo DIR] | stats | prune [--keep N] [--dry-run] | cancel --session N | drop --session N [--delete-conv] | doctor
  init     [--dry-run] [--force]   detecta tus modelos (agy models) y grupos de cuota (/usage) y genera
           tu política de modelos en la configuración de usuario (sin gastar cuota)
  skill    install | uninstall | status   skill personal de Claude Code (enlace en dev o copia de skill/agy-delegate)

Modelo: --model > --tier > tabla kinds de la política > modo. --allow-fallback autoriza usar el tier
alternativo con cuota propia (p. ej. Argon) SOLO si el grupo principal está bajo umbral
(--allow-argon: alias antiguo). Claude/GPT nunca.
Códigos de salida: 0 ok · 1 error · 2 uso · 3 agy · 4 timeout · 5 cancelado · 6 sesión ocupada · 7 salida inválida · 8 integridad · 9 cuota`;

const OPTIONS = {
  repo: { type: 'string' }, task: { type: 'string' }, 'task-file': { type: 'string' }, session: { type: 'string' },
  mode: { type: 'string' }, model: { type: 'string' }, tier: { type: 'string' }, 'allow-argon': { type: 'boolean' }, 'allow-fallback': { type: 'boolean' }, force: { type: 'boolean' }, timeout: { type: 'string' }, verify: { type: 'string' }, cmd: { type: 'string' }, isolation: { type: 'string' },
  'verify-timeout': { type: 'string' }, kind: { type: 'string' }, exclude: { type: 'string', multiple: true },
  link: { type: 'string', multiple: true }, conversation: { type: 'string' }, refresh: { type: 'boolean' }, 'allow-stale': { type: 'boolean' },
  'force-turn': { type: 'boolean' }, section: { type: 'string' }, result: { type: 'string' }, note: { type: 'string' },
  keep: { type: 'string' }, 'dry-run': { type: 'boolean' }, 'delete-conv': { type: 'boolean' }, close: { type: 'boolean' },
  json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
};

const num = (v, name) => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new BridgeError('usage', `--${name} debe ser un número positivo`, EXIT.usage);
  return n;
};

function readTask(values) {
  if (values.task) return values.task;
  const f = values['task-file'];
  if (!f) return undefined;
  return f === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(f, 'utf8');
}

function runFile(cfg, runId) {
  if (!/^r[\w-]+$/.test(runId ?? '')) throw new BridgeError('usage', 'RUN_ID inválido', EXIT.usage);
  const f = path.join(cfg.runsDir, runId, 'run.json');
  if (!fs.existsSync(f)) throw new BridgeError('no_run', `No existe la ejecución ${runId}`, EXIT.usage);
  return readJson(f);
}

function show(cfg, runId, section = 'summary') {
  const run = runFile(cfg, runId);
  const dir = path.join(cfg.runsDir, runId);
  const v = run.verification;
  switch (section) {
    case 'summary': return fs.readFileSync(path.join(dir, 'compact.txt'), 'utf8');
    case 'findings': return JSON.stringify(v?.findings.map((f, i) => ({ ...f, evidence: f.evidence.map((e, j) => ({ ...e, quote: run.report.findings[i].evidence[j]?.quote })) })) ?? [], null, 2);
    case 'changes': return JSON.stringify({ verified: v?.changes ?? run.changes, claimed: run.report?.changes ?? [], patch: run.patch, applyHint: run.applyHint, revertHint: run.revertHint ?? null }, null, 2);
    case 'commands': return JSON.stringify({ claimed: { commands: v?.commands ?? [], tests: v?.tests ?? [] }, observedToolCalls: run.toolCalls, localVerify: run.verifyCmd }, null, 2);
    case 'uncertainties': return (run.report?.uncertainties ?? []).map((u) => `- ${u}`).join('\n') || '(ninguna)';
    case 'next': return (run.report?.next_steps ?? []).map((u) => `- ${u}`).join('\n') || '(ninguno)';
    case 'patch': return run.patch ? fs.readFileSync(run.patch, 'utf8') : '(sin cambios)';
    case 'prompt': return fs.readFileSync(path.join(dir, 'prompt.txt'), 'utf8');
    case 'raw': return JSON.stringify(run, null, 2);
    default: throw new BridgeError('usage', `Sección desconocida: ${section}`, EXIT.usage);
  }
}

function stats(cfg) {
  const entries = readLedger(cfg);
  const outcomes = new Map(entries.filter((e) => e.type === 'outcome').map((e) => [e.runId, e.result]));
  const runs = entries.filter((e) => e.type === 'run');
  const groups = new Map();
  for (const r of runs) {
    // Agrupa por el modelo que el log confirmó (variante incluida); también unifica registros previos a V1.1 con modelLabels.
    const confirmed = r.modelActual ?? (r.modelVerified && r.modelLabels?.length ? [...new Set(r.modelLabels)].join(', ') : null);
    const k = `${r.kind ?? '(sin etiqueta)'} · ${r.mode} · ${confirmed ?? r.model}`;
    const g = groups.get(k) ?? { runs: 0, completed: 0, corroborated: 0, partial: 0, unsupported: 0, accepted: 0, rework: 0, rejected: 0, pending: 0, wall: [], quota: [] };
    const qd = r.quotaDelta?.['5h'] ?? r.quotaDelta?.weekly;
    if (qd != null) g.quota.push(qd);
    g.runs++;
    if (r.status === 'completed') g.completed++;
    if (r.verdict) g[r.verdict]++;
    const o = outcomes.get(r.runId);
    if (o) g[o]++; else g.pending++;
    g.wall.push(r.wallMs);
    groups.set(k, g);
  }
  const lines = [`${runs.length} ejecuciones registradas`];
  for (const [k, g] of groups) {
    const med = median(g.wall) ?? 0;
    const qmed = median(g.quota);
    const qmax = g.quota.length > 1 ? Math.max(...g.quota) : null;
    lines.push(`${k}: ${g.runs} ejec · completadas ${g.completed} · veredicto ✓${g.corroborated} ~${g.partial} ✗${g.unsupported} · resultado aceptado ${g.accepted} / retrabajo ${g.rework} / rechazado ${g.rejected} / pendiente ${g.pending} · mediana ${Math.round(med / 1000)}s${qmed != null ? ` · cuota mediana ${(qmed * 100).toFixed(2)} pp${qmax != null ? ` (máx ${(qmax * 100).toFixed(2)} pp)` : ''}` : ''}`);
  }
  return lines.join('\n');
}

function dirBytes(dir) {
  let total = 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) continue;
    try { total += ent.isDirectory() ? dirBytes(p) : fs.statSync(p).size; } catch { /* omitido */ }
  }
  return total;
}

// Limpia ejecuciones antiguas de .state/runs/ y copias huérfanas de .state/ws/.
// Nunca borra ledger.jsonl, la última ejecución de una sesión existente ni sesiones en uso.
function prune(cfg, { keep = 20, dryRun = false } = {}) {
  const keepRuns = new Set();
  const activeWs = new Set();
  if (fs.existsSync(cfg.sessionsDir)) {
    for (const f of fs.readdirSync(cfg.sessionsDir).filter((x) => x.endsWith('.json') && !x.endsWith('.fingerprint.json'))) {
      try {
        const s = readJson(path.join(cfg.sessionsDir, f));
        if (s.lastRunId) keepRuns.add(s.lastRunId);
        if ((s.isolation ?? 'copy') === 'copy') activeWs.add(path.basename(s.ws));
      } catch { /* ilegible */ }
    }
  }
  const removedRuns = [];
  const removedWs = [];
  let bytes = 0;
  if (fs.existsSync(cfg.runsDir)) {
    const all = fs.readdirSync(cfg.runsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    if (keep > 0) for (const id of all.slice(-keep)) keepRuns.add(id);
    const now = Date.now();
    for (const id of all) {
      if (keepRuns.has(id)) continue;
      const p = path.join(cfg.runsDir, id);
      // No tocar una ejecución posiblemente en curso (sin run.json y creada hace menos de 10 min).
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
  const mb = `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (!removedRuns.length && !removedWs.length) return `nada que limpiar (se conservan las últimas ${keep} ejecuciones y las sesiones activas)`;
  const prefix = dryRun ? 'simulación (dry-run)' : 'limpiado';
  return `${prefix}: ${removedRuns.length} ejecución(es) antigua(s), ${removedWs.length} copia(s) huérfana(s) (${mb}; ledger.jsonl intacto)`;
}

function dropSession(cfg, name, { deleteConv = false, keepAdopted = false } = {}) {
  const s = loadSession(cfg, checkName(name));
  if (!s) throw new BridgeError('session_missing', 'No existe esa sesión', EXIT.usage);
  if (readLock(cfg, s.name)) throw new BridgeError('session_busy', 'La sesión está en uso', EXIT.conflict);
  if (deleteConv && s.adopted && !keepAdopted) {
    throw new BridgeError('adopted_conversation', `No se borra el .db de la conversación adoptada ${s.conversationId ?? ''} (creada fuera del puente). Ejecuta drop sin --delete-conv para quitar solo la sesión del puente.`, EXIT.conflict);
  }
  // Solo se borra la COPIA de una sesión en modo copia; en modo directo el workspace es el repo real.
  const copyWs = (s.isolation ?? 'copy') === 'copy' && normalizePath(s.ws).startsWith(normalizePath(cfg.workspacesDir) + path.sep);
  if (copyWs) fs.rmSync(s.ws, { recursive: true, force: true });
  for (const suf of ['.json', '.fingerprint.json']) fs.rmSync(path.join(cfg.sessionsDir, s.name + suf), { force: true });
  let convMsg = `la conversación ${s.conversationId ?? '-'} sigue en agy`;
  if (deleteConv && !s.adopted && s.conversationId && UUID_RE.test(s.conversationId)) {
    const db = path.join(cfg.agyHome, 'conversations', `${s.conversationId}.db`);
    const existed = fs.existsSync(db);
    for (const ext of ['', '-wal', '-shm']) fs.rmSync(`${db}${ext}`, { force: true });
    convMsg = existed ? `conversación ${s.conversationId} eliminada de agy` : `la conversación ${s.conversationId} ya no existía en agy`;
  } else if (deleteConv && s.adopted) {
    convMsg = `conversación adoptada ${s.conversationId ?? '-'} conservada en agy`;
  }
  return `Sesión ${s.name} eliminada${copyWs ? ' junto con su copia' : ' (el repo no se toca)'}; ${convMsg}.`;
}

// Modelo para consultas sin coste (/usage, /config, /permissions): el tier ligero si existe; si no, cualquiera.
const probeModel = (cfg) => (cfg.models.tiers.light ?? Object.values(cfg.models.tiers)[0])?.model;

function runAgySync(cfg, args, timeout = 90000) {
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  return spawnSync(cfg.agyCmd[0], [...cfg.agyCmd.slice(1), ...args], { encoding: 'utf8', env: sanitizedEnv().env, timeout, windowsHide: true, cwd: cfg.stateDir });
}

/** init: genera la política de modelos del usuario a partir de su plan real (agy models + /usage). */
function init(cfg, { dryRun = false, force = false } = {}) {
  const m = runAgySync(cfg, ['models']);
  if (m.error) throw new BridgeError('agy_missing', `No se pudo ejecutar agy (${m.error.message}). ¿Está instalado y en el PATH?`, EXIT.agy);
  const models = parseModelList(m.stdout);
  if (!models.length) throw new BridgeError('agy_models', `"agy models" no devolvió modelos (exit ${m.status}). ¿Has iniciado sesión en agy?\n${(m.stderr || '').slice(0, 300)}`, EXIT.agy);
  const ids = models.map((x) => x.id);
  const probe = ids.includes(probeModel(cfg)) ? probeModel(cfg) : ids.find((i) => i.startsWith('gemini-') && !/orchestrator/i.test(i));
  const u = queryUsage({ agyCmd: cfg.agyCmd, env: sanitizedEnv().env, cwd: cfg.stateDir, model: probe });
  if (!u.ok) throw new BridgeError('quota_unknown', `No se pudo consultar /usage (${u.error}); sin grupos de cuota no se puede generar la política.`, EXIT.quota);
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'models.json'), 'utf8'));
  const { policy, notes, ok } = buildPolicy(base, models, Object.keys(u.groups));
  const L = [`modelos detectados: ${models.length} (${new Set(models.map((x) => x.familyLabel)).size} familias)`, 'grupos de cuota:'];
  for (const [key, g] of Object.entries(policy.groups)) L.push(`  ${key}: ${g.usageGroup}${g.allowed ? '' : ' (deshabilitado)'} · ${g.families.map((f) => f.label).join(', ')}`);
  L.push('tiers:');
  for (const [name, t] of Object.entries(policy.tiers)) L.push(`  ${name}: ${t.model}${t.borrowedFrom ? ` (prestado de ${t.borrowedFrom})` : ''}`);
  for (const n of notes) L.push(`  ⚠ ${n}`);
  if (!ok) throw new BridgeError('init_incomplete', `${L.join('\n')}\nTu plan no tiene modelos Gemini utilizables para los tiers básicos; no se escribe nada.`, EXIT.failed);
  const file = path.join(cfg.configDir, 'models.json');
  const existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  if (existing && existing.$generatedBy !== 'agy-delegate init' && !force && !dryRun) {
    throw new BridgeError('config_exists', `${L.join('\n')}\n${file} ya existe y no lo generó init (¿editado a mano?). Usa --force para reemplazar groups/tiers/fallback (el resto de claves se conserva).`, EXIT.conflict);
  }
  const out = { ...(existing ?? {}), $generatedBy: 'agy-delegate init', generatedAt: new Date().toISOString(), $replace: ['groups', 'tiers', 'fallback'], ...policy };
  if (dryRun) return `${L.join('\n')}\n(--dry-run: no se escribió ${file})`;
  fs.mkdirSync(cfg.configDir, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
  return `${L.join('\n')}\nescrito: ${file}\nVuelve a ejecutar init si cambia tu plan o salen modelos nuevos; doctor avisa si un tier deja de estar disponible.`;
}

function quota(cfg) {
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  const u = storeUsage(cfg, queryUsage({ agyCmd: cfg.agyCmd, env: sanitizedEnv().env, cwd: cfg.stateDir, model: probeModel(cfg) }));
  if (!u.ok) return `cuota: no consultable (${u.error})`;
  const lines = [`cuota (agy /usage, ${u.ms} ms, 0 tokens):`];
  for (const [key, g] of Object.entries(cfg.models.groups)) {
    const b = u.groups[g.usageGroup];
    const st = b ? quotaCheck(cfg.models, key, u) : null;
    lines.push(`  ${g.usageGroup}${g.allowed ? '' : ' (deshabilitado)'}: ${b ? Object.entries(b).map(([w, x]) => `${w} ${pct(x.remaining)} (renueva ${x.reset})`).join(' · ') : 'no informado'}${st && !st.ok ? ' ✗ BAJO UMBRAL' : ''}${st?.warnings.length ? ` ⚠ ${st.warnings.join('; ')}` : ''}`);
  }
  return lines.join('\n');
}

// Skill personal de Claude Code: enlace (junction en win32, dir en POSIX) en checkout de desarrollo
// o copia recursiva con archivo marcador .agy-delegate-installed cuando se instala como paquete npm.
// Instrucción persistente breve: UNA línea de import en ~/.claude/CLAUDE.md (el resto del archivo no se toca).
const SKILL_MARKER = '.agy-delegate-installed';

function claudeMdHook() {
  const file = process.env.AGY_DELEGATE_CLAUDE_MD || path.join(os.homedir(), '.claude', 'CLAUDE.md');
  const line = `@${path.join(ROOT, 'skill', 'claude-md-agy.md').replace(/\\/g, '/')}`;
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const present = text.split(/\r?\n/).some((l) => l.trim() === line);
  return { file, line, text, present };
}

function skill(cfg, action) {
  const src = path.join(ROOT, 'skill', 'agy-delegate');
  const dir = process.env.AGY_DELEGATE_SKILLS_DIR || path.join(os.homedir(), '.claude', 'skills');
  const dst = path.join(dir, 'agy-delegate');
  const devMode = process.env.AGY_DELEGATE_SKILL_MODE ? process.env.AGY_DELEGATE_SKILL_MODE === 'link' : isDevCheckout(ROOT);
  const pkgVersion = readJson(path.join(ROOT, 'package.json')).version;
  const st = fs.lstatSync(dst, { throwIfNoEntry: false });
  const isOurLink = Boolean(st?.isSymbolicLink() && samePath(path.resolve(path.dirname(dst), fs.readlinkSync(dst)), src));
  const markerPath = path.join(dst, SKILL_MARKER);
  const isOurCopy = Boolean(st?.isDirectory() && fs.existsSync(markerPath));
  const installedVersion = isOurCopy ? fs.readFileSync(markerPath, 'utf8').trim() : null;
  const ours = isOurLink || isOurCopy;
  const hook = claudeMdHook();
  if (action === 'status') {
    const s = !st
      ? 'no instalada'
      : isOurLink
        ? `instalada: ${dst} → ${src}`
        : isOurCopy
          ? `instalada: ${dst} (copia v${installedVersion || '?'})`
          : `existe ${dst} pero NO fue instalada por agy-delegate (no se toca)`;
    return `${s}\ninstrucción persistente: ${hook.present ? `sí (${hook.file}: ${hook.line})` : 'no'}`;
  }
  if (action === 'install') {
    if (st && !ours) throw new BridgeError('skill_conflict', `Ya existe ${dst} y no fue instalada por agy-delegate; no se sobrescribe.`, EXIT.conflict);
    let alreadyInstalled = false;
    let targetDesc;
    if (devMode) {
      alreadyInstalled = isOurLink;
      if (!isOurLink) {
        if (isOurCopy) fs.rmSync(dst, { recursive: true, force: true });
        fs.mkdirSync(dir, { recursive: true });
        fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
      }
      targetDesc = `${dst} → ${src}`;
    } else {
      alreadyInstalled = isOurCopy && installedVersion === pkgVersion;
      if (!alreadyInstalled) {
        if (isOurLink) fs.rmSync(dst, { recursive: false, force: true });
        else if (isOurCopy) fs.rmSync(dst, { recursive: true, force: true });
        fs.mkdirSync(dir, { recursive: true });
        fs.cpSync(src, dst, { recursive: true });
        fs.writeFileSync(markerPath, `${pkgVersion}\n`);
      }
      targetDesc = `${dst} (copia v${pkgVersion})`;
    }
    if (!hook.present) {
      const eol = hook.text.includes('\r\n') ? '\r\n' : '\n';
      const sep = hook.text && !hook.text.endsWith('\n') ? eol : '';
      fs.mkdirSync(path.dirname(hook.file), { recursive: true });
      fs.appendFileSync(hook.file, `${sep}${hook.line}${eol}`);
    }
    return `${alreadyInstalled ? 'ya instalada' : 'instalada'}: ${targetDesc}\ninstrucción persistente: ${hook.present ? 'ya estaba' : 'añadida'} en ${hook.file} (${hook.line})\nAbre una sesión nueva de Claude Code para que la cargue. Desinstalar: ${cfg.cliCmd} skill uninstall`;
  }
  if (action === 'uninstall') {
    if (st && !ours) throw new BridgeError('skill_conflict', `${dst} no fue instalada por agy-delegate; no se borra.`, EXIT.conflict);
    if (isOurLink) fs.rmSync(dst, { recursive: false, force: true });
    else if (isOurCopy) fs.rmSync(dst, { recursive: true, force: true });
    if (hook.present) {
      // Quita solo esa línea exacta; conserva el resto del archivo y sus finales de línea.
      const kept = hook.text.split(/(?<=\n)/).filter((l) => l.trim() !== hook.line).join('');
      fs.writeFileSync(hook.file, kept);
    }
    const removedDesc = isOurLink ? `se quitó el enlace ${dst}` : isOurCopy ? `se borró la copia ${dst}` : 'no estaba instalada';
    return `desinstalada (${removedDesc}; ${hook.present ? `se quitó la línea de ${hook.file}` : 'sin instrucción persistente'}; skill/agy-delegate sigue intacta)`;
  }
  throw new BridgeError('usage', 'skill install|uninstall|status', EXIT.usage);
}

function doctor(cfg) {
  const out = [];
  out.push(`estado: ${cfg.stateDir}${cfg.legacyState ? ' (heredado)' : ''}`);
  if (cfg.legacyState) {
    out.push(`  ⚠ estado heredado en ${cfg.stateDir}; mueve la carpeta a ${path.resolve(defaultStateDir())} para migrar a la nueva ruta de usuario`);
  }
  out.push(`configuración de usuario: ${cfg.configDir}${cfg.userConfigFiles.length ? ` (aplicados: ${cfg.userConfigFiles.map((f) => path.basename(f)).join(', ')})` : ' (ninguno aplicado)'}`);
  const { env } = sanitizedEnv();
  const run = (args, timeout = 60000) => spawnSync(cfg.agyCmd[0], [...cfg.agyCmd.slice(1), ...args], { encoding: 'utf8', env, timeout, windowsHide: true, cwd: cfg.stateDir });
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  const v = run(['--version']);
  out.push(`agy: ${v.error ? `NO ENCONTRADO (${v.error.message})` : (v.stdout || v.stderr).trim()}`);
  if (v.error) return out.join('\n');
  const m = run(['models']);
  const ids = (m.stdout || '').split(/\r?\n/).map((l) => l.split('\t')[0]).filter(Boolean);
  out.push(`modelos gemini disponibles: ${ids.filter((i) => i.startsWith('gemini-')).length}`);
  for (const [tier, t] of Object.entries(cfg.models.tiers)) out.push(`  tier ${tier}: ${t.model} ${ids.includes(t.model) ? '✓' : `✗ no disponible en tu plan (ejecuta: ${cfg.cliCmd} init)`}`);
  if (!cfg.userConfigFiles.some((f) => path.basename(f) === 'models.json')) out.push(`  ⚠ política de modelos por defecto del paquete; adáptala a tu plan con: ${cfg.cliCmd} init`);
  const safeModel = probeModel(cfg);
  const ws = path.join(cfg.workspacesDir, '_doctor');
  for (const mode of ['read', 'write']) {
    // "/config" y "/permissions" en modo print responden sin iniciar un turno ni gastar cuota (agy 1.5.14).
    const sp = path.join(cfg.stateDir, `doctor-${mode}.json`);
    const settings = buildAgySettings(cfg, mode, ws, cfg.userHome);
    fs.writeFileSync(sp, JSON.stringify(settings));
    const ask = (cmd) => { const c = run(['--print', cmd, '--output-format', 'json', '--model', safeModel, '--settings', sp]); try { return JSON.parse(c.stdout); } catch { return { error: `exit ${c.status} ${(c.stderr || '').slice(0, 200)}` }; } };
    const c = ask('/config');
    const p = ask('/permissions');
    if (c.error || p.error) { out.push(`  permisos ${mode}: ✗ respuesta no interpretable ${c.error ?? p.error}`); fs.rmSync(sp, { force: true }); continue; }
    const conf = c.command?.data?.config ?? {};
    const bad = Object.entries(settings).filter(([k]) => !['permissions', 'trustedWorkspaces'].includes(k)).filter(([k, val]) => conf[k] !== val).map(([k]) => k);
    // Reglas efectivas por ámbito: las de la sesión aparecen como "global"; project/shared deberían estar vacíos.
    const scopes = p.command?.data?.permissions ?? [];
    const global = scopes.find((x) => x.scope === 'global') ?? {};
    const missing = settings.permissions.deny.filter((r) => !(global.deny ?? []).includes(r));
    const foreign = scopes.filter((x) => x.scope !== 'global' && ['allow', 'deny', 'ask'].some((k) => x[k]?.length)).map((x) => x.scope);
    if (missing.length) bad.push(`reglas no aplicadas: ${missing.slice(0, 3).join(', ')}`);
    out.push(`  permisos ${mode}: ${bad.length ? `✗ ${bad.join('; ')}` : '✓ aplicados'} · ${(global.deny ?? []).length} reglas deny${foreign.length ? ` · ⚠ reglas en ámbitos ${foreign.join(', ')} (las de proyecto prevalecen: revísalas con agy -p /permissions)` : ' · sin reglas de otros ámbitos'} (tokens: ${(c.usage?.total_tokens ?? 0) + (p.usage?.total_tokens ?? 0)})`);
    fs.rmSync(sp, { force: true });
  }
  out.push(quota(cfg));
  return out.join('\n');
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { console.log(HELP); return EXIT.ok; }
  const { values, positionals } = parseArgs({ args: rest, options: OPTIONS, allowPositionals: true });
  const cfg = loadConfig();

  switch (cmd) {
    case 'start':
    case 'continue': {
      if (cmd === 'continue' && values.conversation) throw new BridgeError('usage', '--conversation solo se usa con start (continue ya reanuda la conversación de la sesión).', EXIT.usage);
      let cancel = null;
      const onSig = () => { if (cancel) cancel(); else process.exit(EXIT.cancelled); };
      process.on('SIGINT', onSig);
      process.on('SIGTERM', onSig);
      if (process.platform === 'win32') process.on('SIGBREAK', onSig);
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
      if (!['accepted', 'rework', 'rejected'].includes(values.result)) throw new BridgeError('usage', '--result debe ser accepted|rework|rejected', EXIT.usage);
      let closeMsg = null;
      if (values.close && run.session) {
        const s = loadSession(cfg, run.session);
        closeMsg = s ? dropSession(cfg, run.session, { deleteConv: true, keepAdopted: true }) : `Sesión ${run.session} ya estaba cerrada.`;
      }
      appendLedger(cfg, { type: 'outcome', runId: positionals[0], result: values.result, note: values.note ?? null, ...(values.close ? { closed: true } : {}) });
      console.log(`registrado: ${positionals[0]} → ${values.result}${closeMsg ? `\n${closeMsg}` : ''}`);
      return EXIT.ok;
    }
    case 'sessions': {
      if (!fs.existsSync(cfg.sessionsDir)) { console.log('(sin sesiones)'); return EXIT.ok; }
      const filterTargets = new Set();
      if (values.repo) {
        const resolved = path.resolve(values.repo);
        filterTargets.add(resolved.toLowerCase());
        const root = repoRoot(resolved);
        if (root) filterTargets.add(root.toLowerCase());
      }
      const list = fs.readdirSync(cfg.sessionsDir)
        .filter((x) => x.endsWith('.json') && !x.endsWith('.fingerprint.json'))
        .map((f) => readJson(path.join(cfg.sessionsDir, f)))
        .filter((s) => !filterTargets.size || filterTargets.has(path.resolve(s.repo ?? '').toLowerCase()) || filterTargets.has(path.resolve(s.root ?? '').toLowerCase()))
        .sort((a, b) => Date.parse(b.updatedAt ?? b.createdAt ?? 0) - Date.parse(a.updatedAt ?? a.createdAt ?? 0));
      if (!list.length) { console.log(values.repo ? `(sin sesiones para ${path.resolve(values.repo)})` : '(sin sesiones)'); return EXIT.ok; }
      const fmtSize = (b) => (b == null ? '-' : b >= 1024 * 1024 ? `${(b / (1024 * 1024)).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`);
      for (const s of list) {
        const lock = readLock(cfg, s.name);
        const dbPath = s.conversationId ? path.join(cfg.agyHome, 'conversations', `${s.conversationId}.db`) : null;
        const dbSize = dbPath && fs.existsSync(dbPath) ? fs.statSync(dbPath).size : null;
        const ts = (s.updatedAt ?? s.createdAt ?? '').slice(0, 16).replace('T', ' ') || '-';
        console.log(`${s.name}\t${s.mode}\t${s.isolation ?? 'copy'}\tturnos=${s.turns}\tdb=${fmtSize(dbSize)}\t${ts}\tconv=${s.conversationId ?? '-'}${s.adopted ? ' (adoptada)' : ''}\t${lock ? `EN USO pid ${lock.pid}\t` : ''}${s.repo}`);
      }
      return EXIT.ok;
    }
    case 'stats': console.log(stats(cfg)); return EXIT.ok;
    case 'prune': {
      const k = values.keep === undefined ? 20 : Number(values.keep);
      if (!Number.isInteger(k) || k < 0) throw new BridgeError('usage', '--keep debe ser un entero ≥ 0', EXIT.usage);
      console.log(prune(cfg, { keep: k, dryRun: Boolean(values['dry-run']) }));
      return EXIT.ok;
    }
    case 'quota': console.log(quota(cfg)); return EXIT.ok;
    case 'skill': console.log(skill(cfg, positionals[0])); return EXIT.ok;
    case 'cancel': {
      const lock = readLock(cfg, checkName(values.session));
      if (!lock) { console.log('No hay ejecución activa en esa sesión.'); return EXIT.ok; }
      // La marca hace que el runner registre "cancelled"; matar agy corta la espera de inmediato.
      fs.writeFileSync(path.join(cfg.sessionsDir, `${values.session}.cancel`), String(Date.now()));
      if (lock.agyPid && isAlive(lock.agyPid)) killTree(lock.agyPid);
      console.log(`Cancelación solicitada (runner ${lock.pid}, agy ${lock.agyPid ?? '-'}).`);
      return EXIT.ok;
    }
    case 'drop': {
      console.log(dropSession(cfg, values.session, { deleteConv: Boolean(values['delete-conv']) }));
      return EXIT.ok;
    }
    case 'doctor': console.log(doctor(cfg)); return EXIT.ok;
    case 'init': console.log(init(cfg, { dryRun: Boolean(values['dry-run']), force: Boolean(values.force) })); return EXIT.ok;
    default: throw new BridgeError('usage', `Comando desconocido: ${cmd}\n\n${HELP}`, EXIT.usage);
  }
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
  if (e instanceof BridgeError) { console.error(`agy-delegate [${e.code}]: ${e.message}`); process.exitCode = e.exitCode; }
  else if (e?.code?.startsWith?.('ERR_PARSE_ARGS')) { console.error(`agy-delegate [usage]: ${e.message}`); process.exitCode = EXIT.usage; }
  else { console.error(`agy-delegate [internal]: ${e?.stack ?? e}`); process.exitCode = EXIT.failed; }
});
