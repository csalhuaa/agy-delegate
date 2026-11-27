// Snapshot aislado del repositorio de origen. agy trabaja SOLO sobre esta copia:
// - las tareas de lectura no pueden modificar el original aunque el agente lo intente
//   dentro de su workspace;
// - las tareas de escritura producen un parche verificable (git diff) en vez de
//   modificar el original.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const BRIDGE_DIR = '.agy-delegate';
const BASELINE_TAG = 'agy-baseline';
const ALWAYS_SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.gradle', '.idea', 'dist', 'build', 'target', '.next', '.turbo', '.cache', BRIDGE_DIR]);
const SECRET_PATTERNS = [
  /(^|\/)\.env(\..+)?$/i, /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk)$/i, /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /(^|\/)(credentials|service[-_]?account)[^/]*\.json$/i, /(^|\/)(\.npmrc|\.pypirc|\.netrc|_netrc|\.git-credentials|\.htpasswd)$/i,
  /(^|\/)[^/]*secrets?[^/]*\.(json|ya?ml|toml|ini|env)$/i, /(^|\/)google-services\.json$/i, /(^|\/)local\.properties$/i,
];
const SECRET_ALLOW = /(^|\/)\.env\.(example|sample|template|dist)$/i;

export function git(cwd, args, opts = {}) {
  return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.quotepath=false', ...args], {
    cwd, encoding: opts.encoding ?? 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function denyReason(rel, extraExcludes = []) {
  const p = rel.replace(/\\/g, '/');
  if (p.split('/').some((seg) => seg === '.git' || seg === BRIDGE_DIR)) return 'internal';
  if (!SECRET_ALLOW.test(p) && SECRET_PATTERNS.some((re) => re.test(p))) return 'sensitive';
  if (extraExcludes.some((x) => p === x || p.startsWith(x.replace(/\/?$/, '/')))) return 'excluded';
  return null;
}

function isGitWorktree(dir) {
  try { return git(dir, ['rev-parse', '--is-inside-work-tree']).trim() === 'true'; } catch { return false; }
}

export function listSourceFiles(src) {
  if (isGitWorktree(src)) {
    const out = git(src, ['ls-files', '-z', '-c', '-o', '--exclude-standard']);
    const files = [...new Set(out.split('\0').filter(Boolean))];
    return { files: files.filter((f) => fs.existsSync(path.join(src, f))), isGit: true };
  }
  const files = [];
  const walk = (dir, rel) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) { if (!ALWAYS_SKIP_DIRS.has(ent.name)) walk(path.join(dir, ent.name), r); }
      else if (ent.isFile()) files.push(r);
    }
  };
  walk(src, '');
  return { files, isGit: false };
}

// Huella del origen basada en contenido: detecta cambios aunque se conserven tamaño y mtime.
function hashFile(filePath, buf) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    const h = crypto.createHash('sha256');
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
    return `${st.size}:${h.digest('hex')}`;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ya cerrado */ } }
  }
}

export function fingerprint(src) {
  const { files, isGit } = listSourceFiles(src);
  const entries = {};
  const buf = Buffer.allocUnsafe(64 * 1024);
  for (const f of files.sort()) {
    const entry = hashFile(path.join(src, f), buf);
    if (entry !== null) entries[f] = entry;
  }
  let head = null;
  if (isGit) { try { head = git(src, ['rev-parse', 'HEAD']).trim(); } catch { head = null; } }
  const hash = crypto.createHash('sha256').update(JSON.stringify([head, entries])).digest('hex');
  return { hash, head, entries };
}

export function diffFingerprints(a, b) {
  const changed = [];
  for (const k of new Set([...Object.keys(a.entries), ...Object.keys(b.entries)])) {
    if (a.entries[k] !== b.entries[k]) changed.push(k);
  }
  return { headChanged: a.head !== b.head, changed: changed.sort() };
}

export function createSnapshot(src, dest, { limits, excludes = [], links = [] }) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  const { files } = listSourceFiles(src);
  const skipped = [];
  let bytes = 0;
  let copied = 0;
  for (const rel of files) {
    const reason = denyReason(rel, excludes);
    if (reason) { skipped.push({ path: rel, reason }); continue; }
    const from = path.join(src, rel);
    let st;
    try { st = fs.lstatSync(from); } catch { continue; }
    if (!st.isFile()) { skipped.push({ path: rel, reason: 'not_regular_file' }); continue; }
    if (st.size > limits.maxFileBytes) { skipped.push({ path: rel, reason: 'too_large' }); continue; }
    if (bytes + st.size > limits.maxSnapshotBytes) { skipped.push({ path: rel, reason: 'snapshot_limit' }); continue; }
    const to = path.join(dest, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    bytes += st.size;
    copied++;
  }
  git(dest, ['init', '-q']);
  const exclude = [`${BRIDGE_DIR}/`, ...links.map((l) => `/${l}`)];
  fs.appendFileSync(path.join(dest, '.git', 'info', 'exclude'), `\n${exclude.join('\n')}\n`);
  // Enlaces opcionales (p. ej. node_modules) para poder ejecutar pruebas. Riesgo documentado:
  // una unión (junction) es escribible, así que expone ESE directorio del original.
  for (const l of links) {
    const target = path.join(src, l);
    if (fs.existsSync(target)) fs.symlinkSync(target, path.join(dest, l), process.platform === 'win32' ? 'junction' : 'dir');
  }
  fs.mkdirSync(path.join(dest, BRIDGE_DIR), { recursive: true });
  git(dest, ['add', '-A']);
  git(dest, ['-c', 'user.name=agy-delegate', '-c', 'user.email=agy-delegate@localhost', 'commit', '-q', '--no-verify', '--allow-empty', '-m', 'baseline']);
  git(dest, ['tag', '-f', BASELINE_TAG]);
  return { copied, bytes, skipped };
}

// Registra lo que cambió en el snapshot durante un turno. Las diferencias las calcula git,
// no el agente: es la fuente de verdad sobre "cambios".
export function captureTurnChanges(dest, label, outDir) {
  git(dest, ['add', '-A']);
  const nameStatus = git(dest, ['diff', '--cached', '--name-status', '-z', 'HEAD']);
  const parts = nameStatus.split('\0').filter(Boolean);
  const files = [];
  for (let i = 0; i < parts.length;) {
    const st = parts[i++];
    if (st.startsWith('R') || st.startsWith('C')) { files.push({ status: st[0], from: parts[i++], path: parts[i++] }); }
    else files.push({ status: st, path: parts[i++] });
  }
  let turnPatch = null;
  let cumulativePatch = null;
  let stat = '';
  if (files.length) {
    turnPatch = path.join(outDir, 'turn.patch');
    fs.writeFileSync(turnPatch, git(dest, ['diff', '--cached', '--binary', 'HEAD']));
    stat = git(dest, ['diff', '--cached', '--shortstat', 'HEAD']).trim();
    git(dest, ['-c', 'user.name=agy-delegate', '-c', 'user.email=agy-delegate@localhost', 'commit', '-q', '--no-verify', '-m', label]);
  }
  const cum = git(dest, ['diff', '--binary', BASELINE_TAG, 'HEAD']);
  if (cum.trim()) { cumulativePatch = path.join(outDir, 'cumulative.patch'); fs.writeFileSync(cumulativePatch, cum); }
  return { files, stat, turnPatch, cumulativePatch };
}

export function gitPrefix(src) {
  try { return { top: git(src, ['rev-parse', '--show-toplevel']).trim(), prefix: git(src, ['rev-parse', '--show-prefix']).trim() }; }
  catch { return null; }
}
