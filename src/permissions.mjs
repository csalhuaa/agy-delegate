// Permisos de agy para una sesión: modos nativos (Auto + request-review + sandbox) y solo las reglas
// que los modos nativos no cubren: deny de LECTURA sobre rutas de credenciales del perfil, porque
// Auto lee fuera del workspace sin preguntar.
// Sintaxis oficial: permissions.{allow,deny,ask} con command(...), read_file(<ruta>), write_file(<ruta>),
// read_url(<dominio>), mcp(<srv>/<tool>).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Resolves symbolic links in the longest existing prefix of an absolute path (macOS: /var → /private/var,
 * /tmp → /private/tmp), so the same location written two ways compares equal. Returns null if nothing resolves.
 * @param {string} p
 */
function realPrefix(p) {
  let cur = p;
  const rest = [];
  for (let i = 0; i < 64; i++) {
    try { return path.join(fs.realpathSync.native(cur), ...rest.reverse()); } catch { /* does not exist (yet) */ }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    rest.push(path.basename(cur));
    cur = parent;
  }
  return null;
}

export function denyRules(cfg, home = os.homedir(), platform = process.platform) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const spec = cfg.profiles.denyHomePaths.paths;
  const list = Array.isArray(spec) ? spec : [...(spec.common ?? []), ...(spec[platform] ?? [])];
  return list.map((rel) => `read_file(${p.join(home, ...rel.split('/'))})`);
}

/** settings de sesión: perfil del modo + workspace de confianza (el repo, o la copia) + deny de credenciales del perfil de usuario (fuera del proyecto; .env y la configuración del proyecto no se bloquean). */
export function buildAgySettings(cfg, mode, ws, home) {
  return {
    ...cfg.profiles[mode].settings, enableTerminalSandbox: sandboxEnabled(cfg),
    trustedWorkspaces: [ws], permissions: { deny: denyRules(cfg, home) },
  };
}

/** Interruptor único del sandbox de terminal (config/profiles.json → sandbox.enabled). */
export const sandboxEnabled = (cfg) => cfg.profiles.sandbox?.enabled !== false;

/**
 * Whether Gemini's terminal commands run isolated (loopback, git-ignored paths and network blocked). Measured with
 * agy 1.5.21: toolPermission "request-review" isolates commands even with the sandbox off; only "always-proceed"
 * with the sandbox off runs them natively.
 */
export const terminalIsolated = (cfg, mode) => sandboxEnabled(cfg) || cfg.profiles[mode]?.settings?.toolPermission !== 'always-proceed';

/** Flags de agy para el modo, con --sandbox solo si el sandbox está activado. */
export const agyFlags = (cfg, mode) => [...(sandboxEnabled(cfg) ? ['--sandbox'] : []), ...cfg.profiles[mode].flags];

function collectStrings(v, out) {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) collectStrings(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) collectStrings(x, out);
}

const URL_RE = /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'|;,)}\]]*/g;
const DOUBLE_SLASH_RE = /(^|[\s"'=:(,;|])\/\/[^\s"'|;,)}\]]*/g;
const WIN_ABS_RE = /(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^"'\s|;,)}\]]*/g;
const POSIX_ABS_RE = /(?<![A-Za-z0-9_.:/\\-])\/[^/\s"'|;,)}\]]+\/[^/\s"'|;,)}\]]+(?:\/[^/\s"'|;,)}\]]*)*/g;

/** Rutas absolutas usadas por las herramientas fuera del workspace (visibilidad, no bloqueo). */
export function outsideWorkspacePaths(toolCalls, allowedRoots, platform = process.platform) {
  const norm = (s) => {
    const clean = s.replace(/\\/g, '/').replace(/\/+$/, '');
    return platform === 'win32' ? clean.toLowerCase() : clean;
  };
  // Each root also in its symlink-resolved form; a candidate is resolved only when the plain check fails
  // and only on the platform we are running on (the resolution touches the real filesystem).
  const live = platform === process.platform;
  const roots = [...new Set(allowedRoots.filter(Boolean).flatMap((r) => [r, live ? realPrefix(r) : null]).filter(Boolean).map(norm))];
  const under = (p) => roots.some((r) => p === r || p.startsWith(`${r}/`));
  const isAllowed = (candidate) => {
    if (under(norm(candidate))) return true;
    if (!live || !path.isAbsolute(candidate)) return false;
    const real = realPrefix(candidate);
    return Boolean(real && under(norm(real)));
  };
  const found = new Set();
  for (const c of toolCalls) {
    const strings = [];
    collectStrings(c.params ?? '', strings);
    for (const str of strings) {
      if (isAllowed(str)) continue;
      let s = str.replace(URL_RE, ' ');
      s = s.replace(DOUBLE_SLASH_RE, '$1 ');
      s = s.replace(WIN_ABS_RE, (m) => {
        if (!isAllowed(m)) found.add(m);
        return ' ';
      });
      for (const m of s.matchAll(POSIX_ABS_RE)) {
        if (!isAllowed(m[0])) found.add(m[0]);
      }
    }
  }
  return [...found];
}
