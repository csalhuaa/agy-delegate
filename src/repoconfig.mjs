// Per-repository settings: `.agy-delegate.json` at the repository root (committed or local).
//
//   {
//     "verify": "npm test",        // default command for `verify` (and the PROJECT CHECK hint sent to Gemini)
//     "autoVerify": false,         // opt-in: run `verify` natively right after each write turn with changes
//     "verifyTimeoutSec": 600,
//     "timeoutSec": 1200           // default turn timeout for this repo (overrides the per-kind default)
//   }
//
// Security: auto-verify runs code that Gemini just wrote, natively and outside agy's sandbox, before
// anyone reviewed it. That is why it is opt-in per repository, why the settings are read BEFORE the
// turn, and why a turn that touches this file never triggers auto-verify.
// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import { BridgeError, EXIT } from './store.mjs';

export const REPO_CONFIG = '.agy-delegate.json';

/**
 * @param {string} root
 * @returns {{ file: string | null, verify: string | null, autoVerify: boolean, verifyTimeoutSec: number | null, timeoutSec: number | null }}
 */
export function loadRepoConfig(root) {
  const file = path.join(root, REPO_CONFIG);
  const empty = { file: null, verify: null, autoVerify: false, verifyTimeoutSec: null, timeoutSec: null };
  if (!root || !fs.existsSync(file)) return empty;
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    throw new BridgeError('bad_repo_config', `${file} is not valid JSON: ${/** @type {Error} */ (e).message}`, EXIT.usage);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BridgeError('bad_repo_config', `${file} must contain a JSON object`, EXIT.usage);
  const posNum = (/** @type {string} */ k) => {
    if (raw[k] == null) return null;
    if (typeof raw[k] !== 'number' || !(raw[k] > 0)) throw new BridgeError('bad_repo_config', `${file}: "${k}" must be a positive number of seconds`, EXIT.usage);
    return raw[k];
  };
  if (raw.verify != null && (typeof raw.verify !== 'string' || !raw.verify.trim())) throw new BridgeError('bad_repo_config', `${file}: "verify" must be a non-empty command string`, EXIT.usage);
  if (raw.autoVerify != null && typeof raw.autoVerify !== 'boolean') throw new BridgeError('bad_repo_config', `${file}: "autoVerify" must be true or false`, EXIT.usage);
  return {
    file,
    verify: raw.verify?.trim() ?? null,
    autoVerify: raw.autoVerify === true && Boolean(raw.verify),
    verifyTimeoutSec: posNum('verifyTimeoutSec'),
    timeoutSec: posNum('timeoutSec'),
  };
}

/**
 * Guesses the project's test command from its files, for `repo-config`. Returns null when nothing is recognized.
 * Python uses the virtualenv's interpreter when there is one: in the repository, or (for a git worktree, which has
 * no copy of it) in the main checkout `mainRoot`. Commands run through the platform shell (cmd.exe on Windows,
 * which does not accept a relative path written with "/"), so paths are written natively.
 * @param {string} root @param {{ platform?: string, mainRoot?: string | null }} [o]
 * @returns {{ command: string, why: string, absolute: boolean } | null}
 */
export function detectVerify(root, { platform = process.platform, mainRoot = null } = {}) {
  const has = (/** @type {string} */ f) => fs.existsSync(path.join(root, f));
  const read = (/** @type {string} */ f) => { try { return fs.readFileSync(path.join(root, f), 'utf8'); } catch { return ''; } };
  if (has('package.json')) {
    let pkg = {};
    try { pkg = JSON.parse(read('package.json')); } catch { /* not JSON */ }
    const test = /** @type {any} */ (pkg).scripts?.test;
    if (typeof test === 'string' && test.trim() && !/no test specified/i.test(test)) {
      const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : (has('bun.lockb') || has('bun.lock')) ? 'bun' : 'npm';
      return { command: `${pm} test`, why: `package.json "test" script (${pm})`, absolute: false };
    }
  }
  const pyproject = read('pyproject.toml');
  const pytest = /\[tool\.pytest/.test(pyproject) || has('pytest.ini') || has('conftest.py') || /\[tool:pytest\]/.test(read('setup.cfg'))
    || (has('tests') && fs.readdirSync(path.join(root, 'tests')).some((f) => /^test_.*\.py$|_test\.py$/.test(f)));
  if (pytest) {
    const win = platform === 'win32';
    // File checks use the host's separators; the command uses the target platform's.
    const parts = win ? ['Scripts', 'python.exe'] : ['bin', 'python'];
    const sep = win ? '\\' : '/';
    for (const venv of ['.venv', 'venv']) {
      if (fs.existsSync(path.join(root, venv, ...parts))) return { command: [venv, ...parts].join(sep) + ' -m pytest -q', why: `pytest with the ${venv} virtualenv`, absolute: false };
    }
    for (const venv of mainRoot ? ['.venv', 'venv'] : []) {
      const p = path.join(/** @type {string} */ (mainRoot), venv, ...parts);
      if (fs.existsSync(p)) return { command: `"${p}" -m pytest -q`, why: `pytest with the main checkout's ${venv} (this is a git worktree)`, absolute: true };
    }
    return { command: 'python -m pytest -q', why: 'pytest (no virtualenv found: uses python from PATH)', absolute: false };
  }
  if (has('go.mod')) return { command: 'go test ./...', why: 'go.mod', absolute: false };
  if (has('Cargo.toml')) return { command: 'cargo test', why: 'Cargo.toml', absolute: false };
  return null;
}
