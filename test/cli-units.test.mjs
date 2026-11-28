import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { colorEnabled, makeStyle, stripAnsi, table, bar, duration, relTime, percent, fmtBytes } from '../src/fmt.mjs';
import { lang } from '../src/i18n.mjs';
import { normalizeKind } from '../src/models.mjs';
import { loadRepoConfig, detectVerify } from '../src/repoconfig.mjs';
import { readJson } from '../src/store.mjs';

const policy = readJson(new URL('../config/models.json', import.meta.url));

test('colorEnabled: FORCE_COLOR > NO_COLOR/TERM=dumb > TTY', () => {
  assert.equal(colorEnabled({ isTTY: true }, {}), true);
  assert.equal(colorEnabled({ isTTY: false }, {}), false);
  assert.equal(colorEnabled({ isTTY: true }, { NO_COLOR: '' }), false, 'NO_COLOR presente aunque vacío');
  assert.equal(colorEnabled({ isTTY: true }, { TERM: 'dumb' }), false);
  assert.equal(colorEnabled({ isTTY: false }, { FORCE_COLOR: '1' }), true);
  assert.equal(colorEnabled({ isTTY: true }, { FORCE_COLOR: '0' }), false);
});

test('table: alinea por ancho visible aunque haya colores y caracteres no ASCII', () => {
  const c = makeStyle(true);
  const out = table([[c.red('ñandú'), '1'], ['b', '22']], { head: ['NAME', 'N'], align: ['l', 'r'] });
  const lines = out.split('\n').map(stripAnsi);
  assert.equal(lines.length, 3);
  assert.equal(new Set(lines.map((l) => l.trimEnd().length)).size, 1, lines.join('|'));
  assert.match(lines[1], /^ñandú\s+1$/);
  assert.match(lines[2], /^b\s+22$/);
});

test('bar, percent, duration, fmtBytes', () => {
  const plain = makeStyle(false);
  assert.equal(stripAnsi(bar(0.5, 10)), '█████░░░░░');
  assert.equal(stripAnsi(bar(2, 4)), '████', 'se recorta a [0,1]');
  assert.equal(stripAnsi(bar(-1, 4)), '░░░░');
  assert.equal(percent(0.834), '83%');
  assert.equal(duration(65000), '1m 05s');
  assert.equal(duration(9000), '9s');
  assert.equal(duration(null), '-');
  assert.equal(fmtBytes(4096), '4 KB');
  assert.equal(plain.ok('x'), '✓ x');
});

test('relTime: pasado y futuro, en inglés o español; ignora fechas nulas o de época', () => {
  const now = Date.parse('2026-11-27T12:00:00Z');
  assert.equal(relTime('2026-11-27T11:59:30Z', now, 'en'), '30s ago');
  assert.equal(relTime('2026-11-27T15:00:00Z', now, 'en'), 'in 3h 00m');
  assert.match(relTime('2026-11-25T12:00:00Z', now, 'es'), /^hace 2d/);
  assert.equal(relTime('1970-01-01T00:00:00Z', now, 'en'), null);
  assert.equal(relTime(null, now, 'en'), null);
});

test('lang: español solo con AGY_DELEGATE_LANG=es*', () => {
  assert.equal(lang({}), 'en');
  assert.equal(lang({ AGY_DELEGATE_LANG: 'es-PE' }), 'es');
  assert.equal(lang({ AGY_DELEGATE_LANG: 'fr' }), 'en');
});

test('normalizeKind: minúsculas, alias y tipos desconocidos', () => {
  assert.deepEqual(normalizeKind(policy, ' Implement '), { kind: 'impl', known: true });
  assert.deepEqual(normalizeKind(policy, 'bug_hunt'), { kind: 'bug-hunt', known: true });
  assert.deepEqual(normalizeKind(policy, 'review'), { kind: 'review', known: true });
  assert.equal(normalizeKind(policy, 'wizardry').known, false);
  assert.equal(normalizeKind(policy, undefined).kind ?? null, null);
});

test('package.json y .claude-plugin/plugin.json declaran la misma versión', () => {
  const pkg = readJson(new URL('../package.json', import.meta.url));
  const plugin = readJson(new URL('../.claude-plugin/plugin.json', import.meta.url));
  assert.equal(plugin.version, pkg.version);
  for (const f of pkg.files) assert.ok(fs.existsSync(new URL(`../${f}`, import.meta.url)), `files: ${f}`);
});

test('loadRepoConfig: valores por defecto, autoVerify requiere verify y validación', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agyrc-'));
  const f = path.join(dir, '.agy-delegate.json');
  assert.equal(loadRepoConfig(dir).file, null);
  fs.writeFileSync(f, JSON.stringify({ autoVerify: true }));
  assert.equal(loadRepoConfig(dir).autoVerify, false, 'sin verify no hay autoVerify');
  fs.writeFileSync(f, JSON.stringify({ verify: ' npm test ', autoVerify: true, timeoutSec: 60 }));
  assert.deepEqual(loadRepoConfig(dir), { file: f, verify: 'npm test', autoVerify: true, verifyTimeoutSec: null, timeoutSec: 60 });
  for (const bad of ['[]', '{"verify": ""}', '{"timeoutSec": -1}', '{"autoVerify": "yes"}', '{']) {
    fs.writeFileSync(f, bad);
    assert.throws(() => loadRepoConfig(dir), (e) => e.code === 'bad_repo_config', bad);
  }
});

test('detectVerify: node (package manager by lockfile), python (venv, worktree, PATH), go, rust, nothing', () => {
  const mk = (files) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'agyd-dv-'));
    for (const [rel, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true }); fs.writeFileSync(path.join(d, rel), body); }
    return d;
  };
  assert.equal(detectVerify(mk({ 'package.json': '{"scripts":{"test":"vitest run"}}' })).command, 'npm test');
  assert.equal(detectVerify(mk({ 'package.json': '{"scripts":{"test":"vitest run"}}', 'pnpm-lock.yaml': '' })).command, 'pnpm test');
  assert.equal(detectVerify(mk({ 'package.json': '{"scripts":{"test":"echo Error: no test specified && exit 1"}}' })), null);
  const py = mk({ 'pyproject.toml': '[tool.pytest.ini_options]\n', '.venv/Scripts/python.exe': '', '.venv/bin/python': '' });
  assert.equal(detectVerify(py, { platform: 'win32' }).command, '.venv\\Scripts\\python.exe -m pytest -q', 'cmd.exe needs backslashes');
  assert.equal(detectVerify(py, { platform: 'linux' }).command, '.venv/bin/python -m pytest -q');
  const main = mk({ '.venv/Scripts/python.exe': '', '.venv/bin/python': '' });
  const wt = detectVerify(mk({ 'tests/test_a.py': '' }), { platform: process.platform, mainRoot: main });
  assert.ok(wt.absolute && wt.command.startsWith(`"${main}`), wt.command);
  assert.equal(detectVerify(mk({ 'pytest.ini': '' })).command, 'python -m pytest -q');
  assert.equal(detectVerify(mk({ 'go.mod': 'module x' })).command, 'go test ./...');
  assert.equal(detectVerify(mk({ 'Cargo.toml': '' })).command, 'cargo test');
  assert.equal(detectVerify(mk({ 'README.md': '' })), null);
});
