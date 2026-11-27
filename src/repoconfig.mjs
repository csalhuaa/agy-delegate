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
