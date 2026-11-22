// Permisos de agy para una sesión: modos nativos (Auto + request-review + sandbox) y solo las reglas
// que los modos nativos no cubren: deny de LECTURA sobre rutas de credenciales del perfil, porque
// Auto lee fuera del workspace sin preguntar.
// Sintaxis oficial: permissions.{allow,deny,ask} con command(...), read_file(<ruta>), write_file(<ruta>),
// read_url(<dominio>), mcp(<srv>/<tool>).
import os from 'node:os';
import path from 'node:path';

export function denyRules(cfg, home = os.homedir()) {
  const rules = [];
  for (const rel of cfg.profiles.denyHomePaths.paths) rules.push(`read_file(${path.join(home, rel)})`);
  return rules;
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

/** Flags de agy para el modo, con --sandbox solo si el sandbox está activado. */
export const agyFlags = (cfg, mode) => [...(sandboxEnabled(cfg) ? ['--sandbox'] : []), ...cfg.profiles[mode].flags];

/** Rutas absolutas usadas por las herramientas fuera del workspace (visibilidad, no bloqueo). */
export function outsideWorkspacePaths(toolCalls, allowedRoots) {
  const roots = allowedRoots.filter(Boolean).map((r) => r.toLowerCase().replace(/\//g, '\\').replace(/\\+$/, ''));
  const found = new Set();
  for (const c of toolCalls) {
    const text = JSON.stringify(c.params ?? '').replace(/\\\\/g, '\\');
    for (const m of text.matchAll(/[A-Za-z]:[\\/][^"'\s|;,]*/g)) {
      const p = m[0].toLowerCase().replace(/\//g, '\\');
      if (!roots.some((r) => p === r || p.startsWith(`${r}\\`))) found.add(m[0]);
    }
  }
  return [...found];
}
