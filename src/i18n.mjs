// Language for human-facing commands. English by default; Spanish with AGY_DELEGATE_LANG=es.
// Agent-facing output (start/continue/show, errors, the prompt sent to Gemini) is always English.
// @ts-check

/** @param {Record<string, string | undefined>} [env] */
export const lang = (env = process.env) => (String(env.AGY_DELEGATE_LANG ?? '').toLowerCase().startsWith('es') ? 'es' : 'en');

/** Picks the string for the current language: tr('Runs', 'Ejecuciones'). */
export const tr = (/** @type {string} */ en, /** @type {string} */ es) => (lang() === 'es' ? es : en);
