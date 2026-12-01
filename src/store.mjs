// Estado local: sesiones (nombre → conversación + snapshot), bloqueos y registro de ejecuciones.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isAlive } from './agy.mjs';

export class BridgeError extends Error {
  constructor(code, message, exitCode = 1) { super(message); this.code = code; this.exitCode = exitCode; }
}

export const EXIT = { ok: 0, failed: 1, usage: 2, agy: 3, timeout: 4, cancelled: 5, conflict: 6, invalid: 7, integrity: 8, quota: 9 };

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function checkName(name) {
  if (!NAME_RE.test(name ?? '')) throw new BridgeError('bad_session', `Invalid session name: "${name}" (use [a-z0-9._-], max 64)`, EXIT.usage);
  return name;
}

export function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

export const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

export function sessionFile(cfg, name) { return path.join(cfg.sessionsDir, `${checkName(name)}.json`); }
export function loadSession(cfg, name) {
  const f = sessionFile(cfg, name);
  return fs.existsSync(f) ? readJson(f) : null;
}
export function saveSession(cfg, s) { writeJsonAtomic(sessionFile(cfg, s.name), s); }

// Bloqueo exclusivo por sesión: impide dos turnos simultáneos sobre la misma conversación.
export function acquireLock(cfg, name, what = `Session "${name}"`) {
  fs.mkdirSync(cfg.sessionsDir, { recursive: true });
  const lockPath = path.join(cfg.sessionsDir, `${checkName(name)}.lock`);
  const warnings = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      const info = { pid: process.pid, agyPid: null, startedAt: new Date().toISOString() };
      fs.writeSync(fd, JSON.stringify(info));
      fs.closeSync(fd);
      return {
        warnings,
        setAgyPid(pid) { info.agyPid = pid; fs.writeFileSync(lockPath, JSON.stringify(info)); },
        release() { try { fs.unlinkSync(lockPath); } catch { /* ya liberado */ } },
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let held = {};
      try { held = readJson(lockPath); } catch { /* bloqueo corrupto */ }
      if (held.pid && isAlive(held.pid)) {
        throw new BridgeError('session_busy', `${what} is in use by process ${held.pid} (since ${held.startedAt}). Wait for it to finish or cancel it with: cancel --session <session>`, EXIT.conflict);
      }
      if (held.agyPid && isAlive(held.agyPid)) warnings.push(`orphan lock: agy pid ${held.agyPid} is still alive; use "cancel --session ${name}" if that is unexpected`);
      else warnings.push('removed an orphan lock left by an interrupted run');
      fs.unlinkSync(lockPath);
    }
  }
  throw new BridgeError('session_busy', `Could not lock session "${name}"`, EXIT.conflict);
}

/** Live session locks other than `except` (repository locks are not turns and are not counted). */
export function activeTurns(cfg, except) {
  if (!fs.existsSync(cfg.sessionsDir)) return [];
  return fs.readdirSync(cfg.sessionsDir)
    .filter((f) => f.endsWith('.lock') && !f.startsWith('repo-') && f !== `${except}.lock`)
    .filter((f) => { try { const h = readJson(path.join(cfg.sessionsDir, f)); return h.pid && isAlive(h.pid); } catch { return false; } })
    .map((f) => f.slice(0, -'.lock'.length));
}

export function readLock(cfg, name) {
  const p = path.join(cfg.sessionsDir, `${checkName(name)}.lock`);
  return fs.existsSync(p) ? readJson(p) : null;
}

export function newRunId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `r${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${crypto.randomBytes(2).toString('hex')}`;
}

export function appendLedger(cfg, entry) {
  fs.mkdirSync(path.dirname(cfg.ledgerPath), { recursive: true });
  fs.appendFileSync(cfg.ledgerPath, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`);
}

/** Mediana correcta también con un número par de observaciones (media de las dos centrales). */
export function median(values) {
  const v = values.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return undefined;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

export function readLedger(cfg) {
  if (!fs.existsSync(cfg.ledgerPath)) return [];
  return fs.readFileSync(cfg.ledgerPath, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
