// Descubrimiento del plan del usuario: modelos (`agy models`) y grupos de cuota (`agy -p /usage`).
// Funciones puras: `init` las usa para generar la política de modelos del usuario a partir de la del
// paquete, de modo que el puente se adapta a cualquier plan sin editar config/models.json a mano.

const EFFORT_RE = /-(minimal|low|medium|high|xhigh|max)$/i;

/** Parsea la salida de `agy models` ("id<TAB>Etiqueta (Esfuerzo)"), ignorando cabeceras y líneas sueltas. */
export function parseModelList(text) {
  const out = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const [id, label] = line.split('\t').map((s) => s?.trim());
    if (!id || !label || !/^[a-z0-9][a-z0-9.-]*$/i.test(id)) continue;
    const effort = id.match(EFFORT_RE)?.[1]?.toLowerCase() ?? null;
    const base = effort ? id.slice(0, -(effort.length + 1)) : id;
    out.push({ id, label, effort, base, familyLabel: label.replace(/\s*\([^)]*\)\s*$/, '').trim() });
  }
  return out;
}

/** Compara versiones tipo "4", "3.8", "4.1" numéricamente (mayor primero). */
function compareVersions(a, b) {
  const pa = a.split(/[.-]/).map(Number);
  const pb = b.split(/[.-]/).map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (d) return Number.isNaN(d) ? 0 : d;
  }
  return 0;
}

/**
 * Resuelve un patrón como "gemini-*-flash-high" contra los ids disponibles. "*" equivale a la versión
 * (uno o más segmentos); si hay varias, gana la más alta. Sin "*", coincidencia exacta.
 */
export function resolvePattern(pattern, ids) {
  if (!pattern.includes('*')) return ids.includes(pattern) ? pattern : null;
  const esc = pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`^${esc.join('([0-9][0-9.]*)')}$`, 'i');
  const hits = ids.map((id) => ({ id, m: id.match(re) })).filter((x) => x.m);
  hits.sort((x, y) => compareVersions(x.m[1], y.m[1]));
  return hits[0]?.id ?? null;
}

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/**
 * Agrupa las familias de modelos en los grupos de cuota de /usage:
 * - un grupo con el mismo nombre que la familia (p. ej. "Gemini 4 Argon") es su cuota propia;
 * - el resto de Gemini va al grupo Gemini general;
 * - Claude/GPT van al grupo de terceros, siempre deshabilitado (el puente solo delega en Gemini).
 * Orchestrator se excluye (coste y modelo efectivo no verificables).
 */
export function assignGroups(models, usageGroupNames, basePolicy = { groups: {} }) {
  const families = new Map();
  for (const m of models) {
    if (/orchestrator/i.test(m.id)) continue;
    if (!families.has(m.base)) families.set(m.base, { prefix: `${m.base}-`, label: m.familyLabel, ids: [] });
    families.get(m.base).ids.push(m.id);
  }
  const lower = usageGroupNames.map((n) => n.toLowerCase());
  const dedicated = new Set();
  for (const f of families.values()) if (lower.includes(f.label.toLowerCase())) dedicated.add(f.label.toLowerCase());
  const generic = usageGroupNames.find((n) => /^gemini/i.test(n) && !dedicated.has(n.toLowerCase()));
  const third = usageGroupNames.find((n) => /claude|gpt/i.test(n));
  const groups = {};
  const unassigned = [];
  const unreported = new Set();
  const merged = new Set();
  const add = (key, usageGroup, allowed, fam, extra = {}) => {
    groups[key] ??= { usageGroup, allowed, families: [], ...extra };
    groups[key].families.push({ prefix: fam.prefix, label: fam.label });
  };
  // Separate-quota groups known to the package policy (e.g. Argon). If /usage reports them they keep their
  // own group; if it does not but reports a general Gemini group, the plan merged them into it; with no
  // general group either they stay separate and blocked (fails closed).
  const known = new Map();
  for (const [key, g] of Object.entries(basePolicy.groups ?? {})) {
    if (key === 'gemini' || key === 'thirdparty') continue;
    for (const fam of g.families ?? []) known.set(fam.prefix.toLowerCase(), { key, usageGroup: g.usageGroup });
  }
  for (const f of families.values()) {
    const isGemini = f.prefix.startsWith('gemini-');
    const k = known.get(f.prefix.toLowerCase());
    if (k && lower.includes(k.usageGroup.toLowerCase())) add(k.key, k.usageGroup, true, f, { dedicated: true });
    else if (k && isGemini && generic) {
      // The plan no longer reports a separate quota for it (e.g. Google merged Argon into "Gemini Models"):
      // it shares the general group's quota, which is what /usage measures.
      merged.add(`${f.label} → ${generic}`);
      add('gemini', generic, true, f);
    } else if (k) {
      unreported.add(k.usageGroup);
      add(k.key, k.usageGroup, true, f, { dedicated: true });
    } else if (isGemini && dedicated.has(f.label.toLowerCase())) {
      const name = usageGroupNames[lower.indexOf(f.label.toLowerCase())];
      add(slug(f.label.split(/\s+/).pop()), name, true, f, { dedicated: true });
    } else if (isGemini && generic) add('gemini', generic, true, f);
    else if (!isGemini && third) add('thirdparty', third, false, f);
    else unassigned.push(f.label);
  }
  return { groups, unassigned, unreported: [...unreported], merged: [...merged] };
}

/**
 * Política del usuario: tiers resueltos con los candidatos de la política del paquete. Un tier sin
 * candidatos disponibles toma el de un tier vecino (standard → deep → light), salvo los tiers
 * "fallbackOnly" (cuota propia, p. ej. Argon), que se omiten si el plan no los incluye.
 */
export function buildPolicy(basePolicy, models, usageGroupNames) {
  const { groups, unassigned, unreported, merged } = assignGroups(models, usageGroupNames, basePolicy);
  // Conserva los ajustes de la política del paquete para el mismo grupo (ritmo semanal, deshabilitado).
  for (const [key, g] of Object.entries(groups)) {
    const base = basePolicy.groups?.[key];
    if (base?.pace) g.pace = base.pace;
    if (base && base.allowed === false) g.allowed = false;
  }
  const allowedIds = models.map((m) => m.id).filter((id) => Object.values(groups)
    .some((g) => g.allowed && g.families.some((f) => id.toLowerCase().startsWith(f.prefix))));
  const tiers = {};
  const notes = [];
  const missing = [];
  for (const [name, t] of Object.entries(basePolicy.tiers)) {
    const candidates = t.candidates ?? [t.model];
    let model = null;
    for (const c of candidates) if ((model = resolvePattern(c, allowedIds))) break;
    if (model) tiers[name] = { model, why: t.why, candidates, ...(t.fallbackOnly ? { fallbackOnly: true } : {}) };
    else if (t.fallbackOnly) notes.push(`tier ${name}: no candidate available in your plan (${candidates.join(', ')}); omitted`);
    else missing.push(name);
  }
  for (const name of missing) {
    const donor = ['standard', 'strong', 'deep', 'light'].find((d) => tiers[d] && !tiers[d].borrowedFrom);
    if (!donor) continue;
    const t = basePolicy.tiers[name];
    tiers[name] = { model: tiers[donor].model, why: `${t.why} (no candidate in your plan: uses the ${donor} tier's model)`, candidates: t.candidates ?? [], borrowedFrom: donor };
    notes.push(`tier ${name}: no candidate available; uses ${tiers[donor].model} (tier ${donor})`);
  }
  const fallback = {};
  // A fallback only makes sense towards another quota group.
  const groupOf = (id) => Object.entries(groups).find(([, g]) => g.families.some((f) => id.toLowerCase().startsWith(f.prefix)))?.[0];
  for (const [g, tier] of Object.entries(basePolicy.fallback ?? {})) if (tiers[tier] && groups[g] && groupOf(tiers[tier].model) !== g) fallback[g] = tier;
  for (const m of merged) notes.push(`${m}: no separate quota reported by /usage, so it shares that group's quota`);
  for (const u of unreported) notes.push(`/usage does not report group "${u}" right now: its models are only used while its quota can be read (fails closed)`);
  if (unassigned.length) notes.push(`families without a recognizable quota group (not used): ${unassigned.join(', ')}`);
  return { policy: { groups, tiers, fallback }, notes, ok: Boolean(tiers.standard && tiers.light && tiers.deep) };
}
