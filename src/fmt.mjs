// Human-facing terminal formatting: colours only on a TTY (respects NO_COLOR / FORCE_COLOR), aligned
// tables, quota bars and relative times. Agent-facing output (start/continue/show) never uses this:
// it stays plain text so it costs Claude/Codex as few tokens as possible.
// @ts-check

const ESC = '\u001b[';
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;]*m/g;

/** @param {{ isTTY?: boolean }} [stream] @param {Record<string, string | undefined>} [env] */
export function colorEnabled(stream = process.stdout, env = process.env) {
  if (env.FORCE_COLOR !== undefined) return env.FORCE_COLOR !== '0';
  if ('NO_COLOR' in env || env.TERM === 'dumb') return false;
  return Boolean(stream?.isTTY);
}

/** @param {boolean} on */
export function makeStyle(on) {
  /** @param {number} a @param {number} b */
  const w = (a, b) => (/** @type {unknown} */ s) => (on ? `${ESC}${a}m${s}${ESC}${b}m` : String(s));
  return {
    on,
    bold: w(1, 22), dim: w(2, 22), red: w(31, 39), green: w(32, 39), yellow: w(33, 39), cyan: w(36, 39), gray: w(90, 39),
    ok: (/** @type {unknown} */ s = '') => `${on ? `${ESC}32m✓${ESC}39m` : '✓'}${s ? ` ${s}` : ''}`,
    fail: (/** @type {unknown} */ s = '') => `${on ? `${ESC}31m✗${ESC}39m` : '✗'}${s ? ` ${s}` : ''}`,
    warn: (/** @type {unknown} */ s = '') => `${on ? `${ESC}33m!${ESC}39m` : '!'}${s ? ` ${s}` : ''}`,
  };
}

/** Default style for stdout. */
export const style = makeStyle(colorEnabled());

export const stripAnsi = (/** @type {string} */ s) => String(s).replace(ANSI_RE, '');
const width = (/** @type {string} */ s) => [...stripAnsi(s)].length;

/**
 * Aligned table. `align` per column: 'l' (default) or 'r'. Cells may contain ANSI colours.
 * @param {string[][]} rows @param {{ head?: string[], align?: string[], indent?: string, gap?: string, st?: ReturnType<typeof makeStyle> }} [o]
 */
export function table(rows, { head, align = [], indent = '', gap = '  ', st = style } = {}) {
  const all = head ? [head, ...rows] : rows;
  if (!all.length) return '';
  const cols = Math.max(...all.map((r) => r.length));
  const wd = Array.from({ length: cols }, (_, i) => Math.max(...all.map((r) => width(r[i] ?? ''))));
  const line = (/** @type {string[]} */ r) => r.map((c = '', i) => {
    const pad = ' '.repeat(wd[i] - width(c));
    return i === cols - 1 && align[i] !== 'r' ? c : align[i] === 'r' ? pad + c : c + pad;
  }).join(gap).replace(/\s+$/, '');
  const out = all.map((r, i) => indent + (head && i === 0 ? st.bold(line(r)) : line(r)));
  return out.join('\n');
}

/** Quota bar: ███████░░░ coloured by remaining fraction. */
export function bar(/** @type {number} */ frac, size = 10, st = style) {
  const f = Math.max(0, Math.min(1, Number(frac) || 0));
  const n = Math.round(f * size);
  const s = '█'.repeat(n) + st.dim('░'.repeat(size - n));
  return f >= 0.5 ? st.green(s) : f >= 0.2 ? st.yellow(s) : st.red(s);
}

/** Human duration: 45s, 14m 28s, 2h 05m, 3d 4h. */
export function duration(/** @type {number} */ ms) {
  if (ms == null || !Number.isFinite(ms)) return '-';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** Relative time to an ISO date ("in 3h 12m" / "en 3h 12m"); null for missing or placeholder dates (epoch). */
export function relTime(/** @type {string | null | undefined} */ iso, now = Date.now(), lang = 'en') {
  const t = Date.parse(iso ?? '');
  if (!Number.isFinite(t) || t < 86400e3) return null;
  const d = t - now;
  const txt = duration(Math.abs(d));
  if (lang === 'es') return d >= 0 ? `en ${txt}` : `hace ${txt}`;
  return d >= 0 ? `in ${txt}` : `${txt} ago`;
}

export const percent = (/** @type {number} */ f) => `${Math.round((Number(f) || 0) * 100)}%`;

export function fmtBytes(/** @type {number | null | undefined} */ b) {
  if (b == null) return '-';
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(b / 1024))} KB`;
}
