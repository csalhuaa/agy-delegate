// Selección de modelo y control de cuota. Política en config/models.json (datos, no código).
// Principios: grupo Gemini principal por defecto; Argon solo explícito o como alternativa
// autorizada; Claude/GPT prohibidos; nunca se cambia de grupo en silencio.
import { spawnSync } from 'node:child_process';
import { BridgeError, EXIT } from './store.mjs';

const WEEK_MS = 7 * 24 * 3600 * 1000;

function family(policy, modelId) {
  for (const [group, g] of Object.entries(policy.groups)) {
    for (const f of g.families) if (modelId.toLowerCase().startsWith(f.prefix)) return { group, ...f };
  }
  return null;
}

/** Grupo de cuota al que pertenece una etiqueta del log de agy ("Gemini 4 Hydrogen (Medium)"). */
export function labelFamily(policy, label) {
  for (const [group, g] of Object.entries(policy.groups)) {
    for (const f of g.families) if (label.toLowerCase().startsWith(f.label.toLowerCase())) return { group, ...f };
  }
  return null;
}

function checkAllowed(policy, modelId) {
  if (/orchestrator/i.test(modelId)) throw new BridgeError('model_not_allowed', `Modelo no permitido: "${modelId}" (Orchestrator reparte el trabajo entre modelos; coste y modelo efectivo no verificables).`, EXIT.usage);
  const f = family(policy, modelId);
  if (!f) throw new BridgeError('model_not_allowed', `Modelo desconocido para la política: "${modelId}". Añádelo a config/models.json si es un Gemini válido.`, EXIT.usage);
  if (!policy.groups[f.group].allowed) throw new BridgeError('model_not_allowed', `Modelo "${modelId}" pertenece al grupo ${policy.groups[f.group].usageGroup}, deshabilitado para delegaciones.`, EXIT.usage);
  return f;
}

/** Decide el modelo: --model explícito > --tier > kind > modo. Devuelve la razón para registrarla. */
export function selectModel(policy, { mode, kind, tier, model }) {
  if (model) {
    const f = checkAllowed(policy, model);
    return { model, tier: null, group: f.group, family: f, reason: `modelo explícito (${model})` };
  }
  const t = tier ?? policy.kinds[kind] ?? policy.defaults[mode];
  const def = policy.tiers[t];
  if (!def) throw new BridgeError('usage', `Tier desconocido: ${t} (opciones: ${Object.keys(policy.tiers).join(', ')})`, EXIT.usage);
  const f = checkAllowed(policy, def.model);
  const src = tier ? `--tier ${tier}` : policy.kinds[kind] ? `kind ${kind}` : `modo ${mode}`;
  return { model: def.model, tier: t, group: f.group, family: f, reason: `${src} → ${t}: ${def.why}` };
}

/** Consulta `agy -p /usage` (no inicia un turno ni gasta cuota, agy ≥ 1.5.x). Nunca lanza. */
export function queryUsage({ agyCmd, env, cwd, model, settingsPath }) {
  const args = [...agyCmd.slice(1), '--print', '/usage', '--output-format', 'json', '--model', model];
  if (settingsPath) args.push('--settings', settingsPath);
  const started = performance.now();
  const r = spawnSync(agyCmd[0], args, { encoding: 'utf8', env, cwd, timeout: 45000, windowsHide: true });
  const ms = Math.round(performance.now() - started);
  try {
    const j = JSON.parse(r.stdout);
    // Defensa: si agy hubiera tratado "/usage" como prompt, habría gastado tokens; se marca como error.
    if (j.command?.name !== 'usage' || (j.usage?.total_tokens ?? 0) !== 0) return { ok: false, ms, error: 'respuesta de /usage inesperada (¿se ejecutó como prompt?)' };
    const groups = {};
    for (const g of j.command.data?.groups ?? []) {
      groups[g.name] = Object.fromEntries((g.buckets ?? []).map((b) => [b.window, { remaining: b.remaining_fraction, reset: b.reset_time }]));
    }
    return { ok: true, ms, groups, at: new Date().toISOString() };
  } catch {
    return { ok: false, ms, error: `no interpretable (exit ${r.status}) ${(r.stderr || r.error?.message || '').slice(0, 200)}` };
  }
}

/** ¿Hay cuota suficiente en el grupo? Bloquea por debajo de los umbrales; avisa del ritmo de Argon. */
export function quotaCheck(policy, group, usage, now = Date.now()) {
  const g = policy.groups[group];
  const buckets = usage.groups[g.usageGroup];
  // Sin datos del grupo no hay control de cuota: falla cerrado (igual que si /usage no respondiera).
  if (!buckets || !Object.keys(buckets).length) return { ok: false, unknown: true, blocked: [`/usage no informa del grupo "${g.usageGroup}"`], warnings: [], summary: '?' };
  const blocked = [];
  const warnings = [];
  for (const [win, b] of Object.entries(buckets)) {
    const floor = policy.quota.minRemaining[win] ?? 0;
    if (b.remaining < floor) blocked.push(`${win} al ${pct(b.remaining)} (umbral ${pct(floor)}, renueva ${b.reset})`);
    if (win === 'weekly' && g.pace) {
      const expected = Math.min(1, Math.max(0, (Date.parse(b.reset) - now) / WEEK_MS));
      if (b.remaining < expected - g.pace.slack) warnings.push(`${g.usageGroup}: queda ${pct(b.remaining)} con ${pct(expected)} de la semana por delante (gasto por encima del ritmo semanal)`);
    }
  }
  const summary = Object.entries(buckets).map(([w, b]) => `${w} ${pct(b.remaining)}`).join(', ');
  return { ok: blocked.length === 0, blocked, warnings, summary };
}

export const pct = (f) => `${(f * 100).toFixed(f < 0.995 && f > 0.005 ? 0 : 1).replace(/\.0$/, '')}%`;

/** Fracción consumida por la ejecución (aproximada: incluye cualquier otro uso concurrente de la cuenta). */
export function quotaDelta(policy, group, before, after) {
  const name = policy.groups[group].usageGroup;
  const a = before?.groups?.[name];
  const b = after?.groups?.[name];
  if (!a || !b) return null;
  return Object.fromEntries(Object.keys(a).filter((w) => b[w]).map((w) => [w, Number((a[w].remaining - b[w].remaining).toFixed(6))]));
}

export const QUOTA_ERROR_RE = /quota|RESOURCE_EXHAUSTED|exhausted|rate.?limit|out of credits|spend.?cap/i;
