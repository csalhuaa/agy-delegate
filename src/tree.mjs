// Modo directo: Gemini trabaja en el repo real. Los cambios de cada turno se registran con
// instantáneas del árbol de trabajo (índice TEMPORAL + write-tree), sin tocar el índice del usuario,
// HEAD, ramas ni sus cambios sin commit. git usa la configuración del repo (autocrlf, .gitattributes),
// así que las instantáneas son coherentes con lo que git vería. Solo se añaden objetos sueltos a
// .git/objects (sin referencias; git gc los limpia).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

/** @param {string} cwd @param {string[]} args @param {{ env?: Record<string, string>, encoding?: BufferEncoding | 'buffer' }} [o] @returns {any} */
function g(cwd, args, { env, encoding = 'utf8' } = {}) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd, encoding, env: env ? { ...process.env, ...env } : process.env, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
}

/** Raíz del repo git que contiene dir, o null. */
export function repoRoot(dir) {
  try { return path.resolve(g(dir, ['rev-parse', '--show-toplevel']).trim()); } catch { return null; }
}

/** Árbol git del estado actual del directorio de trabajo (seguidos + nuevos no ignorados, sin eliminados). */
export function treeSnapshot(root, tmpDir) {
  fs.mkdirSync(tmpDir, { recursive: true });
  const idx = path.join(tmpDir, `index-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  // Partir de una copia del índice real: reutiliza su caché de stat (rápido) y respeta sparse-checkout.
  const real = path.resolve(root, g(root, ['rev-parse', '--git-path', 'index']).trim());
  if (fs.existsSync(real)) fs.copyFileSync(real, idx);
  const env = { GIT_INDEX_FILE: idx };
  try {
    g(root, ['add', '-A', '--', '.'], { env });
    return g(root, ['write-tree'], { env }).trim();
  } finally {
    fs.rmSync(idx, { force: true });
    fs.rmSync(`${idx}.lock`, { force: true });
  }
}

/** Cambios entre dos árboles: [{status, path, oldMode, newMode, oldBlob, newBlob}] (sin detección de renombres). */
export function treeDiffEntries(root, a, b) {
  if (a === b) return [];
  const parts = g(root, ['diff', '--raw', '--no-renames', '--no-abbrev', '-z', a, b]).split('\0').filter(Boolean);
  const out = [];
  for (let i = 0; i < parts.length; i += 2) {
    const [oldMode, newMode, oldBlob, newBlob, status] = parts[i].slice(1).split(' ');
    out.push({ status, path: parts[i + 1], oldMode, newMode, oldBlob, newBlob });
  }
  return out;
}

/** Mismo formato que captureTurnChanges (modo copia): archivos, estadística y parche del turno. */
export function treeChanges(root, a, b, outDir) {
  const entries = treeDiffEntries(root, a, b);
  if (!entries.length) return { files: [], stat: '', turnPatch: null, cumulativePatch: null };
  const turnPatch = path.join(outDir, 'turn.patch');
  fs.writeFileSync(turnPatch, g(root, ['diff', '--binary', '--no-renames', a, b], { encoding: 'buffer' }));
  return { files: entries.map((e) => ({ status: e.status, path: e.path })), stat: g(root, ['diff', '--shortstat', a, b]).trim(), turnPatch, cumulativePatch: null };
}

/** HEAD, rama e índice del usuario: el puente nunca los cambia; si cambian durante un turno, se avisa. */
export function gitState(root) {
  const tryG = (args) => { try { return g(root, args).trim(); } catch { return null; } };
  const real = path.resolve(root, g(root, ['rev-parse', '--git-path', 'index']).trim());
  const index = fs.existsSync(real) ? crypto.createHash('sha1').update(fs.readFileSync(real)).digest('hex') : null;
  return { head: tryG(['rev-parse', '-q', '--verify', 'HEAD']), ref: tryG(['symbolic-ref', '-q', 'HEAD']), index };
}

const blobOf = (root, rel) => {
  const abs = path.join(root, rel);
  const st = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile()) return 'not-a-file';
  return g(root, ['hash-object', '--', rel]).trim(); // aplica los mismos filtros que git add
};

/**
 * Datos para revertir un turno, guardados en el estado del puente al terminarlo: lista de cambios con el hash
 * esperado de cada archivo y los bytes previos de los modificados o borrados. No dependen de los objetos sin
 * referencias de .git/objects, que `git gc` elimina (por defecto, a las 2 semanas o con --prune=now).
 */
export function saveRevertData(root, pre, post, outDir) {
  /** @type {any[]} */
  const entries = treeDiffEntries(root, pre, post);
  const dir = path.join(outDir, 'revert');
  entries.forEach((e, i) => {
    if (e.status === 'A' || [e.oldMode, e.newMode].some((m) => m === '120000' || m === '160000')) return;
    fs.mkdirSync(dir, { recursive: true });
    e.saved = `revert/${String(i).padStart(4, '0')}`;
    fs.writeFileSync(path.join(outDir, e.saved), preBytes(root, pre, e, path.join(root, e.path)));
  });
  return entries;
}

/**
 * Revierte los cambios de un turno SOLO si cada archivo sigue exactamente como lo dejó ese turno.
 * Si alguno cambió después (Claude, el usuario u otro turno), no toca nada y devuelve los conflictos.
 * Usa los datos de saveRevertData (runDir); sin ellos, recurre a los árboles si git aún los conserva.
 */
/** @param {string} root @param {string} pre @param {string} post @param {{ entries?: any[], runDir?: string }} [o] */
export function revertTurn(root, pre, post, { entries: savedEntries, runDir } = {}) {
  const entries = savedEntries ?? treeDiffEntries(root, pre, post);
  const conflicts = [];
  for (const e of entries) {
    if ([e.oldMode, e.newMode].some((m) => m === '120000' || m === '160000')) { conflicts.push(`${e.path}: symlink or submodule (review it by hand)`); continue; }
    const now = blobOf(root, e.path);
    const expected = e.status === 'D' ? null : e.newBlob;
    if (now !== expected) conflicts.push(`${e.path}: changed after the turn`);
  }
  if (conflicts.length) return { ok: false, conflicts, restored: [] };
  const restored = [];
  for (const e of entries) {
    const abs = path.join(root, e.path);
    if (e.status === 'A') fs.rmSync(abs); // creado por el turno y sin cambios desde entonces
    else {
      const content = e.saved && runDir ? fs.readFileSync(path.join(runDir, e.saved)) : preBytes(root, pre, e, abs);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    }
    restored.push(`${e.status} ${e.path}`);
  }
  return { ok: true, conflicts: [], restored };
}

// Bytes previos al turno. El blob guarda el contenido normalizado (autocrlf/.gitattributes), así que hay
// dos candidatos: bruto o con filtros de checkout. Se elige el que coincide con el tamaño que el índice
// del usuario registró para ese archivo (bytes exactos en el caso habitual); si no hay referencia, se
// imita al archivo actual o, en último caso, se hace lo mismo que git checkout.
function preBytes(root, pre, e, abs) {
  const raw = g(root, ['cat-file', 'blob', e.oldBlob], { encoding: 'buffer' });
  const smudged = g(root, ['cat-file', '--filters', `${pre}:${e.path}`], { encoding: 'buffer' });
  if (raw.equals(smudged)) return raw;
  const idx = indexEntry(root, e.path);
  if (idx && idx.blob === e.oldBlob) {
    if (idx.size === raw.length) return raw;
    if (idx.size === smudged.length) return smudged;
  }
  if (e.status === 'M' && fs.existsSync(abs)) {
    const crlf = fs.readFileSync(abs).includes('\r\n');
    return smudged.includes('\r\n') === crlf ? smudged : raw;
  }
  return smudged;
}

function indexEntry(root, rel) {
  try {
    const out = g(root, ['ls-files', '-s', '--debug', '--', rel]);
    const blob = out.match(/^\d+ ([0-9a-f]{40,64}) \d\t/m)?.[1];
    const size = Number(out.match(/size: (\d+)/)?.[1]);
    return blob && Number.isFinite(size) ? { blob, size } : null;
  } catch { return null; }
}
