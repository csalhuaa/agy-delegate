// Portabilidad: rutas de usuario por plataforma, configuración superpuesta, reglas deny y detección de rutas.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultStateDir, defaultConfigDir, deepMerge, loadConfig, samePath } from '../src/config.mjs';
import { denyRules, outsideWorkspacePaths } from '../src/permissions.mjs';

const isolatedEnv = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agyd-cfg-'));
  return { dir, env: { AGY_DELEGATE_CONFIG: dir, AGY_DELEGATE_STATE: path.join(dir, 'state') } };
};

test('directorios de estado y configuración por plataforma', () => {
  const w = { platform: 'win32', home: 'C:\\Users\\u', env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', APPDATA: 'C:\\Users\\u\\AppData\\Roaming' } };
  assert.equal(defaultStateDir(w), 'C:\\Users\\u\\AppData\\Local\\agy-delegate\\state');
  assert.equal(defaultConfigDir(w), 'C:\\Users\\u\\AppData\\Roaming\\agy-delegate');
  assert.equal(defaultStateDir({ ...w, env: {} }), 'C:\\Users\\u\\AppData\\Local\\agy-delegate\\state');
  const m = { platform: 'darwin', home: '/Users/u', env: {} };
  assert.equal(defaultStateDir(m), '/Users/u/Library/Application Support/agy-delegate/state');
  assert.equal(defaultConfigDir(m), '/Users/u/Library/Application Support/agy-delegate');
  const l = { platform: 'linux', home: '/home/u', env: {} };
  assert.equal(defaultStateDir(l), '/home/u/.local/state/agy-delegate');
  assert.equal(defaultConfigDir(l), '/home/u/.config/agy-delegate');
  assert.equal(defaultStateDir({ ...l, env: { XDG_STATE_HOME: '/x/s' } }), '/x/s/agy-delegate');
  assert.equal(defaultConfigDir({ ...l, env: { XDG_CONFIG_HOME: '/x/c' } }), '/x/c/agy-delegate');
  assert.equal(defaultStateDir({ ...l, env: { AGY_DELEGATE_STATE: '/o' } }), '/o');
  assert.equal(defaultConfigDir({ ...l, env: { AGY_DELEGATE_CONFIG: '/c' } }), '/c');
});

test('deepMerge: objetos recursivos, arrays y escalares reemplazados, sin contaminar prototipos', () => {
  const base = { a: { b: 1, c: [1, 2] }, d: 'x', e: { f: { g: 1 } } };
  const out = deepMerge(base, JSON.parse('{"a":{"c":[3]},"e":{"f":{"h":2}},"__proto__":{"polluted":true}}'));
  assert.deepEqual(out, { a: { b: 1, c: [3] }, d: 'x', e: { f: { g: 1, h: 2 } } });
  assert.equal({}.polluted, undefined);
  assert.deepEqual(base.a.c, [1, 2], 'no muta la base');
});

test('loadConfig aplica la configuración de usuario encima de la del paquete', () => {
  const { dir, env } = isolatedEnv();
  fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ tiers: { standard: { model: 'gemini-x-medium' } } }));
  const cfg = loadConfig(env);
  assert.equal(cfg.models.tiers.standard.model, 'gemini-x-medium');
  assert.ok(cfg.models.tiers.deep.model, 'conserva el resto de tiers del paquete');
  assert.deepEqual(cfg.userConfigFiles, [path.join(dir, 'models.json')]);
  assert.equal(cfg.legacyState, false);
});

test('denyRules por plataforma; en win32 conserva exactamente las reglas anteriores', () => {
  const cfg = loadConfig(isolatedEnv().env);
  const home = 'C:\\Users\\u';
  const before = ['.ssh', '.aws', '.azure', '.kube', '.docker', '.git-credentials', '.npmrc', '.netrc',
    '.gemini\\oauth_creds.json', '.gemini\\google_accounts.json', '.claude\\.credentials.json',
    'AppData\\Roaming', 'AppData\\Local\\Google', 'AppData\\Local\\Microsoft']
    .map((r) => `read_file(${path.win32.join(home, r)})`);
  const win = denyRules(cfg, home, 'win32');
  for (const r of before) assert.ok(win.includes(r), `falta ${r}`);
  assert.ok(win.includes('read_file(C:\\Users\\u\\.gnupg)'));
  assert.equal(win.length, before.length + 1, 'solo se añade .gnupg');
  const lin = denyRules(cfg, '/home/u', 'linux');
  assert.ok(lin.includes('read_file(/home/u/.gemini/oauth_creds.json)'));
  assert.ok(lin.includes('read_file(/home/u/.config/gcloud)'));
  assert.ok(!lin.some((r) => r.includes('\\') || r.includes('AppData')));
  assert.ok(denyRules(cfg, '/Users/u', 'darwin').includes('read_file(/Users/u/Library/Keychains)'));
});

test('outsideWorkspacePaths detecta rutas POSIX y Windows según plataforma', () => {
  const calls = [
    { name: 'read_file', params: { Path: '/home/u/repo/src/a.js' } },
    { name: 'read_file', params: { Path: '/etc/passwd' } },
    { name: 'run_command', params: { CommandLine: 'curl https://example.com/a/b && cat /home/u/.ssh/id_rsa' } },
    { name: 'run_command', params: { CommandLine: 'ls / && echo //comment/x' } },
  ];
  assert.deepEqual(outsideWorkspacePaths(calls, ['/home/u/repo'], 'linux').sort(), ['/etc/passwd', '/home/u/.ssh/id_rsa']);
  assert.deepEqual(outsideWorkspacePaths([{ name: 'read_file', params: { Path: '/HOME/u/repo/x' } }], ['/home/u/repo'], 'linux'),
    ['/HOME/u/repo/x'], 'Linux distingue mayúsculas');
  const win = [{ name: 'read_file', params: { Path: 'c:\\work\\repo\\a.js' } }, { name: 'read_file', params: { Path: 'D:\\otro\\b.js' } }];
  assert.deepEqual(outsideWorkspacePaths(win, ['C:\\work\\repo'], 'win32'), ['D:\\otro\\b.js']);
});

test('samePath: sin distinguir mayúsculas solo en win32', () => {
  assert.ok(samePath('C:\\Work\\Repo\\', 'c:\\work\\repo', 'win32'));
  assert.ok(!samePath('/home/U/repo', '/home/u/repo', 'linux'));
  assert.ok(samePath('/home/u/repo/', '/home/u/repo', 'linux'));
});

test('outsideWorkspacePaths: una ruta escrita a través de un enlace simbólico sigue dentro del repo (macOS /var → /private/var)', () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agylink-')));
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo);
  const alias = path.join(base, 'alias');
  fs.symlinkSync(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const via = path.join(alias, '.env');
  const newFile = path.join(alias, 'sub', 'new.js');
  const calls = [{ name: 'view_file', params: { AbsolutePath: via } }, { name: 'write_file', params: { Path: newFile } }];
  assert.deepEqual(outsideWorkspacePaths(calls, [repo]), [], 'mismo sitio, aunque el archivo aún no exista');
  assert.deepEqual(outsideWorkspacePaths([{ name: 'view_file', params: { AbsolutePath: path.join(base, 'other.txt') } }], [repo]).length, 1);
});
