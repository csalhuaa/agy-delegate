// Command guard: an agy PreToolUse hook that blocks destructive or outward-facing commands in delegated turns.
//
// agy's `permissions.deny` command rules are ignored with toolPermission "always-proceed" (measured with agy
// 1.5.21), while a PreToolUse hook that answers {"decision":"deny"} blocks the command in any mode. The hook is
// installed once in agy's shared hooks.json, so it also runs in the user's own agy sessions: there it does nothing.
// It acts only when the bridge launches agy with AGY_DELEGATE_GUARD set to this turn's rules file.
//
// It guards against mistakes, not against an adversary: a determined agent can always phrase a command so that
// no pattern matches. The turn's diff and revert remain the safety net inside the repository.
// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const GUARD_ENV = 'AGY_DELEGATE_GUARD';
export const HOOK_NAME = 'agy-delegate-guard';
const SCRIPT = fileURLToPath(import.meta.url);

/** @typedef {{ id: string, pattern: string, reason: string }} Rule */
/** @typedef {{ rules: Rule[], credentialPaths: string[], home: string, workspaces: string[], platform: string, checks: { deleteOutside: boolean, homeCredentials: boolean } }} GuardContext */

/** Effective guard settings from the profiles config: package rules + extraRules, minus the ids in `disable`. */
export function guardConfig(profiles) {
  const g = profiles.guard ?? {};
  const off = new Set(g.disable ?? []);
  const rules = [...(g.rules ?? []), ...(g.extraRules ?? [])].filter((r) => !off.has(r.id));
  for (const r of rules) {
    if (!r?.id || typeof r.pattern !== 'string') throw new Error(`guard rule without id or pattern: ${JSON.stringify(r)}`);
    try { new RegExp(r.pattern, 'i'); } catch (e) { throw new Error(`guard rule "${r.id}": invalid pattern (${/** @type {Error} */ (e).message})`); }
  }
  return {
    enabled: g.enabled !== false,
    rules,
    credentialPaths: g.credentialPaths ?? [],
    checks: { deleteOutside: !off.has('delete-outside-workspace'), homeCredentials: !off.has('home-credentials') },
  };
}

const lowerIfWin = (/** @type {string} */ s, /** @type {string} */ platform) => (platform === 'win32' ? s.toLowerCase() : s);
const slashes = (/** @type {string} */ s) => s.replace(/\\/g, '/');

/** Splits a command line into the segments a shell would run separately (;, &&, ||, |, newlines). */
const segments = (/** @type {string} */ cmd) => cmd.split(/\r?\n|;|&&|\|\||\|/).map((s) => s.trim()).filter(Boolean);
const tokens = (/** @type {string} */ seg) => (seg.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((t) => t.replace(/^["']|["']$/g, ''));

const DELETE_CMD = /^(?:sudo\s+)?(rm|rmdir|rd|del|erase|unlink|shred|remove-item|ri)$/i;
const HOME_VARS = ['~', '$home', '${home}', '$env:userprofile', '%userprofile%', '${env:userprofile}'];

/**
 * A delete command (rm, rmdir, del, Remove-Item...) whose target is outside the workspace, is the workspace root
 * itself, is inside .git, or cannot be resolved (a variable other than the home directory).
 * @param {string} cmd @param {GuardContext} ctx @param {string} cwd
 */
function deleteOutside(cmd, ctx, cwd) {
  const p = ctx.platform === 'win32' ? path.win32 : path.posix;
  const norm = (/** @type {string} */ x) => lowerIfWin(slashes(p.resolve(x)).replace(/\/+$/, ''), ctx.platform);
  const roots = ctx.workspaces.map(norm);
  for (const seg of segments(cmd)) {
    const t = tokens(seg);
    const at = t.findIndex((x) => DELETE_CMD.test(x));
    if (at < 0 || at > 1) continue; // only when the segment starts with the delete command (optionally after sudo)
    for (const raw of t.slice(at + 1)) {
      if (/^-/.test(raw) || (ctx.platform === 'win32' && /^\/[a-z]$/i.test(raw))) continue; // flags (-rf, /s /q)
      let target = raw;
      const lower = raw.toLowerCase();
      const homeVar = HOME_VARS.find((v) => lower === v || lower.startsWith(`${v}/`) || lower.startsWith(`${v}\\`));
      if (homeVar) target = ctx.home + raw.slice(homeVar.length);
      else if (/[$%]/.test(raw)) return { target: raw, why: 'a variable the guard cannot resolve' };
      const abs = norm(p.isAbsolute(target) ? target : p.join(cwd, target));
      const inside = roots.find((r) => abs === r || abs.startsWith(`${r}/`));
      if (!inside) return { target: raw, why: 'outside the workspace' };
      if (abs === inside) return { target: raw, why: 'the workspace root itself' };
      if (abs === `${inside}/.git` || abs.startsWith(`${inside}/.git/`)) return { target: raw, why: "git's own data (.git)" };
    }
  }
  return null;
}

/** A credential path of the home directory named in the command (~/.ssh, %USERPROFILE%\.aws, C:\Users\x\.npmrc...). */
function homeCredential(cmd, ctx) {
  const c = lowerIfWin(slashes(cmd), ctx.platform).toLowerCase();
  const homes = [...HOME_VARS, lowerIfWin(slashes(ctx.home), ctx.platform).toLowerCase()];
  for (const rel of ctx.credentialPaths) {
    const r = rel.toLowerCase();
    for (const h of homes) {
      let from = 0;
      for (;;) {
        const i = c.indexOf(`${h}/${r}`, from);
        if (i < 0) break;
        const next = c[i + h.length + 1 + r.length];
        if (next === undefined || !/[a-z0-9_.-]/.test(next)) return rel;
        from = i + 1;
      }
    }
  }
  return null;
}

/**
 * Decision for one command line: the first matching check or rule, or null to let it run.
 * @param {string} cmd @param {GuardContext} ctx @param {string} [cwd] the agent's working directory
 * @returns {{ id: string, reason: string } | null}
 */
export function guardDecision(cmd, ctx, cwd = ctx.workspaces[0]) {
  if (typeof cmd !== 'string' || !cmd.trim()) return null;
  if (ctx.checks?.deleteOutside !== false) {
    const d = deleteOutside(cmd, ctx, cwd);
    if (d) return { id: 'delete-outside-workspace', reason: `deleting ${d.target} (${d.why}) is not allowed; delete only files inside the workspace, by literal path` };
  }
  if (ctx.checks?.homeCredentials !== false) {
    const rel = homeCredential(cmd, ctx);
    if (rel) return { id: 'home-credentials', reason: `credential files in the home directory (${rel}) are off limits` };
  }
  for (const r of ctx.rules) if (new RegExp(r.pattern, 'i').test(cmd)) return { id: r.id, reason: r.reason };
  return null;
}

// ------------------------------------------------------------------------------------------- installation

/** agy's shared hooks file (the TUI and the headless CLI both read it): ~/.gemini/config/hooks.json. */
export const hooksFile = (/** @type {{ agyHome: string }} */ cfg) => path.join(path.dirname(cfg.agyHome), 'config', 'hooks.json');
export const hookCommand = () => `node "${SCRIPT}"`;

function readHooks(file) {
  if (!fs.existsSync(file)) return {};
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error(`${file} must contain a JSON object`);
  return j;
}

/** @param {{ agyHome: string }} cfg */
export function guardStatus(cfg) {
  const file = hooksFile(cfg);
  let hooks;
  try { hooks = readHooks(file); } catch (e) { return { file, installed: false, current: false, error: /** @type {Error} */ (e).message }; }
  const entry = hooks[HOOK_NAME];
  const cmd = entry?.PreToolUse?.[0]?.hooks?.[0]?.command ?? null;
  return { file, installed: Boolean(entry) && entry.enabled !== false, current: cmd === hookCommand(), command: cmd };
}

/** Adds (or refreshes) the guard hook, keeping every other hook in the file. @param {{ agyHome: string }} cfg */
export function installGuard(cfg) {
  const file = hooksFile(cfg);
  const hooks = readHooks(file);
  hooks[HOOK_NAME] = { PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: hookCommand(), timeout: 10 }] }] };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(hooks, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return file;
}

/** Removes the guard hook; deletes the file if nothing else is left in it. @param {{ agyHome: string }} cfg */
export function uninstallGuard(cfg) {
  const file = hooksFile(cfg);
  const hooks = readHooks(file);
  if (!(HOOK_NAME in hooks)) return false;
  delete hooks[HOOK_NAME];
  if (Object.keys(hooks).length) fs.writeFileSync(file, `${JSON.stringify(hooks, null, 2)}\n`);
  else fs.rmSync(file, { force: true });
  return true;
}

// ------------------------------------------------------------------------------------------- hook entry point

/** Runs as agy's PreToolUse hook: reads the tool call on stdin and answers {"decision":"deny"} or nothing. */
async function main() {
  const rulesFile = process.env[GUARD_ENV];
  if (!rulesFile) return; // the user's own agy session: the guard stays out of the way
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const deny = (/** @type {string} */ id, /** @type {string} */ reason, /** @type {string} */ command) => {
    try { fs.appendFileSync(path.join(path.dirname(rulesFile), 'guard.log'), `${JSON.stringify({ ts: new Date().toISOString(), id, command })}\n`); } catch { /* the denial matters more than the log */ }
    process.stdout.write(JSON.stringify({ decision: 'deny', reason: `agy-delegate guard (${id}): ${reason}. Do not look for another way to do it; report it in "uncertainties" so the reviewer can decide.` }));
  };
  let call;
  try { call = JSON.parse(input); } catch { deny('unreadable-input', 'the guard could not read this tool call', ''); return; }
  const cmd = call?.toolCall?.args?.CommandLine;
  if (typeof cmd !== 'string') return;
  let ctx;
  try { ctx = JSON.parse(fs.readFileSync(rulesFile, 'utf8')); } catch { deny('rules-missing', 'the guard rules for this turn are missing', cmd); return; }
  const d = guardDecision(cmd, ctx, typeof call.cwd === 'string' && call.cwd ? call.cwd : undefined);
  if (d) deny(d.id, d.reason, cmd);
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT) main();
