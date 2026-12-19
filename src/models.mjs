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

// agy 1.6 dropped the version from labels ("Gemini 4 Neon" → "Gemini Neon"): compare without it.
const normLabel = (s) => s.toLowerCase().replace(/^gemini\s+\d+(?:\.\d+)?\s+/, 'gemini ');

/** Grupo de cuota al que pertenece una etiqueta del log de agy ("Gemini 4 Hydrogen (Medium)", "Gemini Neon (Medium)"). */
export function labelFamily(policy, label) {
  for (const [group, g] of Object.entries(policy.groups)) {
    for (const f of g.families) if (normLabel(label).startsWith(normLabel(f.label))) return { group, ...f };
  }
  return null;
}

function checkAllowed(policy, modelId) {
  if (/orchestrator/i.test(modelId)) throw new BridgeError('model_not_allowed', `Model not allowed: "${modelId}" (Orchestrator spreads work across models; cost and effective model cannot be verified).`, EXIT.usage);
  const f = family(policy, modelId);
  if (!f) throw new BridgeError('model_not_allowed', `Model unknown to the policy: "${modelId}". Run "agy-delegate init" to detect your plan's models.`, EXIT.usage);
  if (!policy.groups[f.group].allowed) throw new BridgeError('model_not_allowed', `Model "${modelId}" belongs to group ${policy.groups[f.group].usageGroup}, which is disabled for delegation.`, EXIT.usage);
  return f;
}

/**
 * Canonical task kind: trims, lowercases and resolves aliases ("implement" → "impl"), so the ledger and
 * `stats` do not split one kind into several. `known` is false for kinds the policy does not list.
 */
export function normalizeKind(policy, kind) {
  if (kind == null || String(kind).trim() === '') return { kind: null, known: true };
  const k = String(kind).trim().toLowerCase();
  const canon = policy.kindAliases?.[k] ?? k;
  return { kind: canon, known: Object.hasOwn(policy.kinds ?? {}, canon) };
}

/** Decide el modelo: --model explícito > --tier > kind > modo. Devuelve la razón para registrarla. */
/** @param {any} policy @param {{ mode?: string, kind?: string, tier?: string, model?: string }} sel */
export function selectModel(policy, { mode, kind, tier, model }) {
  if (model) {
    const f = checkAllowed(policy, model);
    return { model, tier: null, group: f.group, family: f, reason: `explicit model (${model})` };
  }
  const t = tier ?? policy.kinds[kind] ?? policy.defaults[mode];
  const def = policy.tiers[t];
  if (!def) throw new BridgeError('usage', `Tier desconocido: ${t} (opciones: ${Object.keys(policy.tiers).join(', ')})`, EXIT.usage);
  const f = checkAllowed(policy, def.model);
  const src = tier ? `--tier ${tier}` : policy.kinds[kind] ? `kind ${kind}` : `mode ${mode}`;
  return { model: def.model, tier: t, group: f.group, family: f, reason: `${src} → ${t}: ${def.why}` };
}

/** Consulta `agy -p /usage` (no inicia un turno ni gasta cuota, agy ≥ 1.5.x). Nunca lanza. */
/** @param {{ agyCmd: string[], env: any, cwd: string, model: string, settingsPath?: string }} o */
export function queryUsage({ agyCmd, env, cwd, model, settingsPath }) {
  const args = [...agyCmd.slice(1), '--print', '/usage', '--output-format', 'json', '--model', model];
  if (settingsPath) args.push('--settings', settingsPath);
  const started = performance.now();
  const r = spawnSync(agyCmd[0], args, { encoding: 'utf8', env, cwd, timeout: 45000, windowsHide: true });
  const ms = Math.round(performance.now() - started);
  try {
    const j = JSON.parse(r.stdout);
    // agy refuses an unknown model before running anything (e.g. a family the plan dropped after an update).
    if (/invalid model selection|not recognized as a known model/i.test(j.error ?? '')) return { ok: false, ms, error: `model "${model}" is not available in your plan (run "agy-delegate init" to refresh the tiers)` };
    // Defensa: si agy hubiera tratado "/usage" como prompt, habría gastado tokens; se marca como error.
    if (j.command?.name !== 'usage' || (j.usage?.total_tokens ?? 0) !== 0) return { ok: false, ms, error: 'unexpected /usage answer (was it run as a prompt?)' };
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
  if (!buckets || !Object.keys(buckets).length) return { ok: false, unknown: true, blocked: [`/usage does not report group "${g.usageGroup}"`], warnings: [], summary: '?' };
  const blocked = [];
  const warnings = [];
  for (const [win, b] of Object.entries(buckets)) {
    const floor = policy.quota.minRemaining[win] ?? 0;
    if (b.remaining < floor) blocked.push(`${win} at ${pct(b.remaining)} (threshold ${pct(floor)}, resets ${b.reset})`);
    if (win === 'weekly' && g.pace) {
      const expected = Math.min(1, Math.max(0, (Date.parse(b.reset) - now) / WEEK_MS));
      if (b.remaining < expected - g.pace.slack) warnings.push(`${g.usageGroup}: ${pct(b.remaining)} left with ${pct(expected)} of the week ahead (spending faster than the weekly pace)`);
    }
  }
  const summary = Object.entries(buckets).map(([w, b]) => `${w} ${pct(b.remaining)}`).join(', ');
  return { ok: blocked.length === 0, blocked, warnings, summary, pace: quotaPace(policy, buckets, now) };
}

const WINDOW_MS = { weekly: WEEK_MS, '5h': 5 * 3600 * 1000 };

/**
 * Spending pace per window: remaining quota against the share of the window still ahead. "surplus" means quota
 * that will be lost at the reset if it is not used; "behind" means spending faster than the window lasts.
 * Advisory only (never blocks): the hard stop is quota.minRemaining. Overall: behind if any window is behind,
 * surplus if the weekly window (the one tied to the plan) is, else on-pace.
 */
export function quotaPace(policy, buckets, now = Date.now()) {
  const slack = policy.quota?.paceSlack ?? 0.15;
  const windows = Object.entries(buckets ?? {}).filter(([w]) => WINDOW_MS[w]).map(([window, b]) => {
    // An unused window reports no future reset (e.g. 1970): nothing spent, the whole window ahead.
    const left = Date.parse(b.reset) - now;
    const ahead = left > 0 ? Math.min(1, left / WINDOW_MS[window]) : 1;
    const diff = b.remaining - ahead;
    return { window, remaining: b.remaining, ahead, status: diff > slack ? 'surplus' : diff < -slack ? 'behind' : 'on-pace' };
  });
  if (!windows.length) return null;
  const overall = windows.some((w) => w.status === 'behind') ? 'behind'
    : windows.find((w) => w.window === 'weekly')?.status === 'surplus' ? 'surplus' : 'on-pace';
  const text = `${overall} (${windows.map((w) => `${w.window} ${pct(w.remaining)} left, ${pct(w.ahead)} of window ahead`).join('; ')})`;
  return { overall, windows, text };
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
