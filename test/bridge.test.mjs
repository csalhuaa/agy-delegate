import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', 'bin', 'agy-delegate.mjs');
const FAKE = path.join(HERE, 'fake-agy.mjs');

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agyb-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'export function sum(a, b) {\n  return a - b; // BUG\n}\n');
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  fs.writeFileSync(path.join(repo, '.env'), 'SECRET=hunter2\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.txt\n');
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, stdio: 'ignore' });
  g('init', '-q'); g('add', '-A'); g('commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(repo, 'untracked.js'), 'const x = 1;\n');
  fs.writeFileSync(path.join(repo, 'ignored.txt'), 'nope\n');
  return { root, repo, state: path.join(root, 'state'), agyHome: path.join(root, 'agyhome'), argsOut: path.join(root, 'args.json') };
}

// Misma ruta (Windows: sin distinguir mayúsculas ni separadores; resuelve nombres cortos 8.3).
const same = (a, b) => fs.realpathSync.native(a).toLowerCase() === fs.realpathSync.native(b).toLowerCase();
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });

function envFor(sb, extra = {}) {
  const env = {
    // El runner de node:test puede exportar FORCE_COLOR; las pruebas fijan el color explícitamente.
    ...process.env, FORCE_COLOR: undefined, NO_COLOR: undefined, AGY_DELEGATE_LANG: undefined,
    AGY_DELEGATE_STATE: sb.state, AGY_DELEGATE_CONFIG: path.join(sb.root, 'config'), AGY_DELEGATE_AGY_HOME: sb.agyHome,
    AGY_DELEGATE_AGY_CMD: JSON.stringify([process.execPath, FAKE]), FAKE_AGY_ARGS_OUT: sb.argsOut,
    AGY_DELEGATE_USAGE_CACHE_SEC: '0', ...extra, // cada prueba controla /usage; la caché se prueba aparte
  };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  return env;
}

function cli(sb, args, extra = {}) {
  const r = spawnSync(process.execPath, [BIN, ...args], { env: envFor(sb, extra), encoding: 'utf8', timeout: 60000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const goodReport = (over = {}) => JSON.stringify({
  summary: 'sum() resta en vez de sumar', status: 'completed',
  findings: [{ claim: 'sum usa resta', confidence: 'high', evidence: [{ path: 'src/app.js', line: 2, quote: 'return a - b; // BUG' }] }],
  changes: [], commands_run: [], tests: [], uncertainties: ['no hay pruebas'], ...over,
});

const session = (sb, name) => JSON.parse(fs.readFileSync(path.join(sb.state, 'sessions', `${name}.json`), 'utf8'));
const ledger = (sb) => fs.readFileSync(path.join(sb.state, 'ledger.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const args = (sb) => JSON.parse(fs.readFileSync(sb.argsOut, 'utf8'));
const lastRun = (sb) => { const l = ledger(sb).filter((e) => e.type === 'run').at(-1); return JSON.parse(fs.readFileSync(path.join(sb.state, 'runs', l.runId, 'run.json'), 'utf8')); };

describe('sesiones nuevas y reanudadas', () => {
  let sb;
  before(() => { sb = sandbox(); });

  test('start (modo directo por defecto): trabaja en el repo real sin tocar índice, HEAD ni cambios previos', () => {
    const gitBefore = [git(sb.repo, 'status', '--porcelain'), git(sb.repo, 'rev-parse', 'HEAD'), fs.readFileSync(path.join(sb.repo, '.git', 'index')).toString('base64')];
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'demo', '--task', 'Encuentra el bug de sum', '--kind', 'bug-hunt'], { FAKE_AGY_REPORT: goodReport(), GEMINI_API_KEY: 'should-not-leak' });
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /verdict: corroborated \(1\/1/);
    assert.match(r.out, /\[✓\] F1/);
    assert.match(r.out, /Gemini Helium \(High\) ✓/);
    assert.match(r.out, /selection: kind bug-hunt → standard/);
    const a = args(sb);
    assert.ok(!a.argv.includes('--dangerously-skip-permissions'));
    assert.equal(a.settings.toolPermission, 'request-review');
    assert.equal(a.settings.agentMode, 'auto');
    assert.deepEqual(a.settings.trustedWorkspaces, [a.cwd]);
    assert.ok(a.argv.includes('--sandbox'));
    assert.ok(a.argv.includes('--disable-slash-commands'));
    assert.equal(a.argv[a.argv.indexOf('--model') + 1], 'gemini-helium-high');
    assert.ok(!a.argv.includes('--conversation'));
    assert.equal(a.sawGeminiKey, false, 'GEMINI_API_KEY no debe llegar a agy');
    // Modo directo: cwd = el repo real, con su .env y sus archivos sin seguimiento.
    assert.equal(same(a.cwd, sb.repo), true);
    assert.ok(fs.existsSync(path.join(a.cwd, '.env')));
    assert.ok(!a.settings.permissions.deny.some((r) => /\.env/.test(r)), 'el puente no bloquea .env del proyecto');
    assert.match(r.out, /changes made in the repo this turn: none/);
    assert.ok(!fs.existsSync(path.join(sb.state, 'ws', 'demo')), 'no hay copia');
    assert.deepEqual([git(sb.repo, 'status', '--porcelain'), git(sb.repo, 'rev-parse', 'HEAD'), fs.readFileSync(path.join(sb.repo, '.git', 'index')).toString('base64')], gitBefore, 'status, HEAD e índice intactos');
    const s = session(sb, 'demo');
    assert.equal(s.isolation, 'direct');
    assert.match(s.conversationId, /^[0-9a-f-]{36}$/);
    assert.equal(s.turns, 1);
    const l = ledger(sb).at(-1);
    assert.equal(l.kind, 'bug-hunt');
    assert.equal(l.modelVerified, true);
    assert.equal(l.outcome, null);
  });

  test('continue: reanuda EXACTAMENTE la misma conversación', () => {
    const conv = session(sb, 'demo').conversationId;
    const r = cli(sb, ['continue', '--session', 'demo', '--task', 'Profundiza'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(r.code, 0, r.err + r.out);
    const a = args(sb);
    assert.equal(a.argv[a.argv.indexOf('--conversation') + 1], conv);
    assert.match(r.out, /\(resumed\) · turn 2/);
    assert.match(fs.readFileSync(path.join(sb.state, 'runs', lastRun(sb).runId, 'prompt.txt'), 'utf8'), /follow-up turn 2/);
  });

  test('start sobre sesión existente se rechaza', () => {
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'demo', '--task', 'x']);
    assert.equal(r.code, 2);
    assert.match(r.err, /session_exists/);
  });

  test('continue de sesión inexistente no crea otra ni llama a agy', () => {
    fs.rmSync(sb.argsOut, { force: true });
    const r = cli(sb, ['continue', '--session', 'nope', '--task', 'x']);
    assert.equal(r.code, 2);
    assert.match(r.err, /session_missing/);
    assert.ok(!fs.existsSync(sb.argsOut));
  });

  test('conversación borrada en agy: error de integridad, sin sustituirla', () => {
    const conv = session(sb, 'demo').conversationId;
    const db = path.join(sb.agyHome, 'conversations', `${conv}.db`);
    fs.renameSync(db, `${db}.bak`);
    fs.rmSync(sb.argsOut, { force: true });
    const r = cli(sb, ['continue', '--session', 'demo', '--task', 'x']);
    assert.equal(r.code, 8);
    assert.match(r.err, /conversation_missing/);
    assert.ok(!fs.existsSync(sb.argsOut));
    fs.renameSync(`${db}.bak`, db);
  });

  test('agy responde desde otra conversación: error de integridad', () => {
    const r = cli(sb, ['continue', '--session', 'demo', '--task', 'x'], { FAKE_AGY_CONV_OVERRIDE: '11111111-1111-4111-8111-111111111111', FAKE_AGY_REPORT: goodReport() });
    assert.equal(r.code, 8, r.out + r.err);
    assert.match(r.out, /conversation_mismatch/);
    assert.notEqual(session(sb, 'demo').conversationId, '11111111-1111-4111-8111-111111111111');
  });

  test('ciclo de retrabajo: 2 turnos seguidos sin respaldo bloquean el siguiente', () => {
    // demo lleva 3 turnos (el 3º fue un error de integridad → racha 1).
    const bad = goodReport({ findings: [{ claim: 'x', confidence: 'high', evidence: [{ path: 'src/app.js', line: 1, quote: 'no existe' }] }] });
    assert.equal(cli(sb, ['continue', '--session', 'demo', '--task', 'x'], { FAKE_AGY_REPORT: bad }).code, 0);
    assert.equal(session(sb, 'demo').badStreak, 2);
    const r = cli(sb, ['continue', '--session', 'demo', '--task', 'x']);
    assert.equal(r.code, 2);
    assert.match(r.err, /rework_loop/);
    assert.equal(cli(sb, ['continue', '--session', 'demo', '--task', 'x', '--force-turn'], { FAKE_AGY_REPORT: goodReport() }).code, 0);
    assert.equal(session(sb, 'demo').badStreak, 0, 'un turno respaldado reinicia la racha');
  });

  test('tope absoluto de turnos y aviso de historial largo', () => {
    const lim = { AGY_DELEGATE_LIMITS: JSON.stringify({ maxTurnsPerSession: 6, warnTurnsFrom: 6 }) };
    const r6 = cli(sb, ['continue', '--session', 'demo', '--task', 'x'], { ...lim, FAKE_AGY_REPORT: goodReport() });
    assert.equal(r6.code, 0, r6.err);
    assert.match(r6.out, /turn 6: the history makes every turn more expensive/);
    const r = cli(sb, ['continue', '--session', 'demo', '--task', 'x'], lim);
    assert.equal(r.code, 2);
    assert.match(r.err, /turn_limit/);
  });

  test('outcome y stats registran el resultado revisado', () => {
    const runId = lastRun(sb).runId;
    assert.equal(cli(sb, ['outcome', runId, '--result', 'accepted', '--note', 'correcto']).code, 0);
    const r = cli(sb, ['stats', '--json']);
    // los turnos de continue heredan el kind de la sesión; agrupa por el modelo confirmado en el log
    const g = JSON.parse(r.out).groups.find((x) => x.kind === 'bug-hunt' && x.mode === 'read' && x.model === 'Gemini Helium (High)');
    assert.ok(g && g.accepted === 1, r.out);
    const m = JSON.parse(r.out).byModel.find((x) => x.model === 'Gemini Helium (High)');
    assert.ok(m && m.accepted === 1 && m.kind === undefined, r.out);
    // Por defecto agrupa por modelo y effort; --by kind conserva la vista por tipo de tarea.
    const human = cli(sb, ['stats']);
    assert.match(human.out, /^\s+Gemini Helium \(High\)\s+\d+/m);
    assert.doesNotMatch(human.out, /bug-hunt\s+read/);
    assert.match(cli(sb, ['stats', '--by', 'kind']).out, /bug-hunt\s+read\s+Gemini Helium \(High\)/);
    assert.equal(cli(sb, ['stats', '--by', 'tier']).code, 2);
  });
});

describe('obsolescencia del snapshot', () => {
  test('cambio en el original bloquea continue; --refresh lo sincroniza y lo comunica', () => {
    const sb = sandbox();
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--isolation', 'copy', '--session', 's', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() }).code, 0);
    fs.writeFileSync(path.join(sb.repo, 'src', 'app.js'), 'export function sum(a, b) {\n  return a + b;\n}\n');
    const r1 = cli(sb, ['continue', '--session', 's', '--task', 'x']);
    assert.equal(r1.code, 8);
    assert.match(r1.err, /stale_session.*src\/app\.js/);
    const r2 = cli(sb, ['continue', '--session', 's', '--task', 'x', '--refresh'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(r2.code, 0, r2.err);
    assert.match(r2.out, /snapshot refrescado/);
    // La cita del informe ya no existe tras el refresco: debe detectarse como no verificada.
    assert.match(r2.out, /verdict: unsupported/);
    const a = args(sb);
    assert.match(fs.readFileSync(path.join(a.cwd, 'src', 'app.js'), 'utf8'), /a \+ b/);
    assert.match(fs.readFileSync(path.join(sb.state, 'runs', lastRun(sb).runId, 'prompt.txt'), 'utf8'), /refreshed.*src\/app\.js/);
  });
});

describe('fallos, tiempos y cancelación', () => {
  test('timeout: mata el proceso y lo informa', () => {
    const sb = sandbox();
    const t0 = Date.now();
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 't', '--task', 'x', '--timeout', '2'], { FAKE_AGY_SLEEP: '30000' });
    assert.equal(r.code, 4, r.out + r.err);
    assert.ok(Date.now() - t0 < 15000, 'debe cortar cerca del timeout');
    assert.match(r.out, /status: timeout/);
    const pid = args(sb).pid;
    assert.throws(() => process.kill(pid, 0), 'el proceso agy debe estar terminado');
    // la conversación creada se conserva para poder retomarla explícitamente
    assert.match(session(sb, 't').conversationId ?? '', /^[0-9a-f-]{36}$/);
  });

  test('cancel: termina una ejecución en curso y libera la sesión', async () => {
    const sb = sandbox();
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--session', 'c', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() }).code, 0);
    const child = spawn(process.execPath, [BIN, 'continue', '--session', 'c', '--task', 'x'], { env: envFor(sb, { FAKE_AGY_SLEEP: '30000' }) });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    const lockFile = path.join(sb.state, 'sessions', 'c.lock');
    for (let i = 0; i < 100; i++) {
      if (fs.existsSync(lockFile) && JSON.parse(fs.readFileSync(lockFile, 'utf8')).agyPid) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    // Ejecución concurrente sobre la misma sesión: rechazada.
    const busy = cli(sb, ['continue', '--session', 'c', '--task', 'x']);
    assert.equal(busy.code, 6);
    assert.match(busy.err, /session_busy/);
    assert.equal(cli(sb, ['cancel', '--session', 'c']).code, 0);
    await new Promise((r) => child.on('close', r));
    const r = cli(sb, ['continue', '--session', 'c', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /turn 3/);
    assert.match(out, /status: cancelled/);
  });

  test('agy falla por cuota durante el turno: quota_exhausted (9), sin cambiar de modelo', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_EXIT: '3', FAKE_AGY_STDERR: 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","code":429}\n' });
    assert.equal(r.code, 9);
    assert.match(r.out, /status: quota_exhausted/);
    assert.match(r.out, /RESOURCE_EXHAUSTED/);
  });

  test('otro error de agy: código 3', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_EXIT: '3', FAKE_AGY_STDERR: 'AGY_ERROR: internal failure\n' });
    assert.equal(r.code, 3);
    assert.match(r.out, /status: agy_error/);
  });

  test('salida vacía con exit 0 no se toma como éxito', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_OUTPUT: 'none' });
    assert.equal(r.code, 7);
    assert.match(r.out, /invalid_output/);
  });

  test('salida no JSON / respuesta en texto libre: inválida', () => {
    const sb = sandbox();
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_OUTPUT: 'garbage' }).code, 7);
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_OUTPUT: 'text' });
    assert.equal(r.code, 7);
    assert.match(r.out, /invalid structured report/);
  });

  test('turno cortado por print_timeout no es éxito', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_FINISHED: 'print_timeout', FAKE_AGY_REPORT: goodReport() });
    assert.equal(r.code, 4);
  });
});

describe('permisos, modelo e integridad', () => {
  test('modelo no Gemini rechazado sin llamar a agy', () => {
    const sb = sandbox();
    for (const m of ['claude-opus-5-5-high', 'gpt-oss-120b-medium', 'gemini-pro-orchestrator-neon']) {
      const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x', '--model', m]);
      assert.equal(r.code, 2, m);
      assert.ok(!fs.existsSync(sb.argsOut));
    }
  });

  test('log revela un modelo no Gemini: abortado', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_LABEL: 'Claude Opus 5.5 (High)', FAKE_AGY_SLEEP: '20000' });
    assert.equal(r.code, 8);
    assert.match(r.out, /non_gemini_model/);
  });

  test('sin evidencia del modelo en el log: no cuenta como completada (exit 8), conserva el informe', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_LABEL: '', FAKE_AGY_REPORT: goodReport() });
    assert.equal(r.code, 8, r.out + r.err);
    assert.match(r.out, /status: model_unverified/);
    const run = lastRun(sb);
    assert.equal(run.model.verified, false);
    assert.ok(run.report, 'el informe queda para inspección');
    assert.equal(ledger(sb).at(-1).status, 'model_unverified');
  });

  test('variante distinta de la pedida: se confirma la real, se avisa y stats la usa', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x', '--kind', 'impl', '--mode', 'write'], { FAKE_AGY_LABEL: 'Gemini 4 Neon (Low)', FAKE_AGY_REPORT: goodReport() });
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /Gemini 4 Neon \(Low\) ✓ ! requested gemini-helium-high/);
    assert.match(r.out, /^quota pace: (surplus|on-pace|behind) \(weekly \d+% left, \d+% of window ahead; 5h /m);
    assert.match(r.out, /the log confirms Gemini 4 Neon \(Low\), not the requested model/);
    const run = lastRun(sb);
    assert.equal(run.model.variant, 'low');
    assert.equal(run.model.variantMatch, false);
    assert.equal(ledger(sb).at(-1).modelActual, 'Gemini 4 Neon (Low)');
  });

  test('/usage sin el grupo del modelo elegido: falla cerrado, sin lanzar agy', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'ng', '--task', 'x'], { FAKE_AGY_USAGE: JSON.stringify({ omitGemini: true }), FAKE_AGY_REPORT: goodReport() });
    assert.equal(r.code, 9, r.out + r.err);
    assert.match(r.err, /does not report group "Gemini Models"/);
    assert.ok(!fs.existsSync(sb.argsOut));
  });

  test('trabajo secuencial: un segundo turno sobre el mismo repo espera (otra sesión: ocupado)', async () => {
    const sb = sandbox();
    const child = spawn(process.execPath, [BIN, 'start', '--repo', sb.repo, '--session', 'a1', '--task', 'x'], { env: envFor(sb, { FAKE_AGY_SLEEP: '8000', FAKE_AGY_REPORT: goodReport() }) });
    const lockDir = path.join(sb.state, 'sessions');
    for (let i = 0; i < 100; i++) {
      if (fs.existsSync(lockDir) && fs.readdirSync(lockDir).some((f) => /^repo-.*\.lock$/.test(f))) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    const busy = cli(sb, ['start', '--repo', sb.repo, '--session', 'a2', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(busy.code, 6, busy.out + busy.err);
    assert.match(busy.err, /Repository .* \(another agy turn, verify or revert\) is in use/);
    await new Promise((res) => child.on('close', res));
    assert.equal(cli(sb, ['continue', '--session', 'a1', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() }).code, 0, 'liberado al terminar');
  });

  test('permiso efectivo distinto del solicitado: abortado pronto', () => {
    const sb = sandbox();
    const t0 = Date.now();
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_PERMISSION: 'always-proceed', FAKE_AGY_SLEEP: '30000' });
    assert.equal(r.code, 8);
    assert.match(r.out, /permission_mismatch:always-proceed/);
    assert.ok(Date.now() - t0 < 15000);
  });

  test('escritura en modo lectura (modo copia): queda en el snapshot y se reporta', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--isolation', 'copy', '--task', 'x'], { FAKE_AGY_WRITE: JSON.stringify({ 'src/app.js': 'hacked' }), FAKE_AGY_REPORT: goodReport() });
    assert.equal(r.code, 0);
    assert.match(r.out, /modified files in read mode/);
    assert.match(fs.readFileSync(path.join(sb.repo, 'src', 'app.js'), 'utf8'), /a - b/);
  });

  test('escritura fuera del snapshot se detecta (modo copia)', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--isolation', 'copy', '--task', 'x'], { FAKE_AGY_ESCAPE_WRITE: path.join(sb.repo, 'pwned.txt'), FAKE_AGY_REPORT: goodReport() });
    assert.match(r.out, /the original repository changed during the run \(pwned\.txt\)/);
  });
});

describe('evidencias y afirmaciones', () => {
  test('cita inexistente y comando no observado: no se da por verificado', () => {
    const sb = sandbox();
    const rep = goodReport({
      findings: [
        { claim: 'real', confidence: 'high', evidence: [{ path: 'src/app.js', line: 2, quote: 'return a - b;' }] },
        { claim: 'inventado', confidence: 'high', evidence: [{ path: 'src/app.js', line: 1, quote: 'function multiply' }] },
        { claim: 'sin evidencia', confidence: 'low', evidence: [] },
        { claim: 'fuera', confidence: 'low', evidence: [{ path: '../../etc/passwd', line: 1, quote: 'root' }] },
      ],
      commands_run: [{ command: 'npm test', exit_code: 0 }, { command: 'rg sum', exit_code: 0 }],
      tests: [{ command: 'npm test', result: 'passed' }],
    });
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_REPORT: rep, FAKE_AGY_TOOLCALLS: JSON.stringify([{ name: 'run_command', parameters: { CommandLine: 'rg sum' }, output: 'src/app.js:1' }]) });
    assert.equal(r.code, 0);
    assert.match(r.out, /verdict: partial \(1\/4/);
    assert.match(r.out, /quote_not_found/);
    const run = lastRun(sb);
    assert.equal(run.verification.findings[3].evidence[0].check, 'outside_workspace');
    assert.deepEqual(run.verification.commands.map((c) => c.check), ['not_observed', 'observed']);
    assert.equal(run.verification.tests[0].check, 'not_observed');
    const det = cli(sb, ['show', run.runId, '--section', 'findings']);
    assert.match(det.out, /function multiply/);
  });

  test('sin herramientas observables: estado "unknown", no "observed"', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_REPORT: goodReport({ commands_run: [{ command: 'ls', exit_code: 0 }] }) });
    assert.equal(r.code, 0);
    assert.equal(lastRun(sb).verification.commands[0].check, 'unknown');
  });
});

describe('modo escritura', () => {
  test('modo directo: el diff del turno excluye los cambios previos del usuario; verify y revert', () => {
    const sb = sandbox();
    // Estado previo del usuario: archivo seguido modificado sin commit, otro preparado, un no seguido y un borrado.
    fs.writeFileSync(path.join(sb.repo, 'README.md'), '# demo\nnota del usuario sin commit\n');
    fs.writeFileSync(path.join(sb.repo, 'staged.txt'), 'preparado\n');
    git(sb.repo, 'add', 'staged.txt');
    fs.rmSync(path.join(sb.repo, '.gitignore'));
    const snap = () => [git(sb.repo, 'status', '--porcelain'), git(sb.repo, 'diff', '--cached'), git(sb.repo, 'rev-parse', 'HEAD')];
    const userState = snap();
    const rep = goodReport({ changes: [{ path: 'src/app.js', description: 'usar suma' }, { path: 'src/new.js', description: 'nuevo' }, { path: 'untracked.js', description: 'borrado' }], findings: [] });
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'w', '--mode', 'write', '--task', 'arregla sum'], {
      FAKE_AGY_WRITE: JSON.stringify({ 'src/app.js': 'export function sum(a, b) {\n  return a + b;\n}\n', 'src/new.js': 'export const n = 1;\n', 'untracked.js': null }), FAKE_AGY_REPORT: rep,
    });
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /verdict: unverified/, 'sin pruebas superadas todavía');
    assert.doesNotMatch(r.out, /local verify/, 'el turno no ejecuta nada fuera del sandbox');
    assert.doesNotMatch(r.out, /cambios no declarados/);
    const run = lastRun(sb);
    assert.deepEqual(run.changes.files.map((f) => `${f.status} ${f.path}`).sort(), ['A src/new.js', 'D untracked.js', 'M src/app.js']);
    const patch = fs.readFileSync(run.patch, 'utf8');
    assert.doesNotMatch(patch, /nota del usuario|staged\.txt|\.gitignore/, 'los cambios previos del usuario no son del turno');
    assert.equal(git(sb.repo, 'diff', '--cached'), userState[1], 'el área de preparación del usuario no cambia');
    assert.equal(git(sb.repo, 'rev-parse', 'HEAD'), userState[2]);
    const a = args(sb);
    assert.equal(a.settings.toolPermission, 'request-review');
    assert.equal(a.settings.agentMode, 'auto');
    assert.equal(a.argv[a.argv.indexOf('--model') + 1], 'gemini-helium-high');

    const v = cli(sb, ['verify', '--session', 'w', '--cmd', `"${process.execPath}" -e "process.exit(0)"`]);
    assert.equal(v.code, 0, v.err + v.out);
    assert.match(v.out, /exit 0 ✓ .*verdict: corroborated/);
    assert.match(cli(sb, ['show', run.runId]).out, /local verify: .* exit 0 ✓/);
    assert.ok(ledger(sb).some((e) => e.type === 'verify' && e.exitCode === 0 && e.tree === run.postTree));

    git(sb.repo, 'gc', '--prune=now', '--quiet'); // revert no depende de objetos sin referencias
    const rv = cli(sb, ['revert', run.runId]);
    assert.equal(rv.code, 0, rv.out + rv.err);
    assert.match(fs.readFileSync(path.join(sb.repo, 'src', 'app.js'), 'utf8'), /a - b/);
    assert.ok(!fs.existsSync(path.join(sb.repo, 'src', 'new.js')));
    // Se restaura como lo haría git checkout: mismo contenido; finales de línea según autocrlf/.gitattributes.
    assert.equal(fs.readFileSync(path.join(sb.repo, 'untracked.js'), 'utf8').replace(/\r\n/g, '\n'), 'const x = 1;\n');
    assert.deepEqual(snap(), userState, 'tras revertir, el repo vuelve exactamente al estado del usuario');
  });

  test('revert no toca nada si un archivo changed after the turn (conflicto)', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'k', '--mode', 'write', '--task', 'x'], {
      FAKE_AGY_WRITE: JSON.stringify({ 'src/app.js': 'gemini\n', 'src/b.js': 'b\n' }), FAKE_AGY_REPORT: goodReport({ findings: [], changes: [{ path: 'src/app.js', description: 'x' }, { path: 'src/b.js', description: 'x' }] }),
    });
    assert.equal(r.code, 0, r.out + r.err);
    fs.writeFileSync(path.join(sb.repo, 'src', 'app.js'), 'gemini\nretoque de Claude\n');
    const rv = cli(sb, ['revert', lastRun(sb).runId]);
    assert.equal(rv.code, 6, rv.out);
    assert.match(rv.out, /Nothing was reverted.*\n.*src\/app\.js: changed after the turn/);
    assert.equal(fs.readFileSync(path.join(sb.repo, 'src', 'app.js'), 'utf8'), 'gemini\nretoque de Claude\n');
    assert.ok(fs.existsSync(path.join(sb.repo, 'src', 'b.js')), 'todo o nada');
  });

  test('continue: Gemini recibe la lista de archivos que Claude cambió entre turnos', () => {
    const sb = sandbox();
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--session', 'ct', '--mode', 'write', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() }).code, 0);
    fs.writeFileSync(path.join(sb.repo, 'src', 'app.js'), 'retocado por Claude\n');
    assert.equal(cli(sb, ['continue', '--session', 'ct', '--task', 'sigue'], { FAKE_AGY_REPORT: goodReport({ findings: [] }) }).code, 0);
    const run = lastRun(sb);
    assert.match(fs.readFileSync(path.join(sb.state, 'runs', run.runId, 'prompt.txt'), 'utf8'), /changed in the repository since your last turn.*src\/app\.js/);
    assert.equal(run.changes.files.length, 0, 'el retoque de Claude no se atribuye al turno de Gemini');
  });

  test('verificación fallida y cambios no declarados', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'f', '--mode', 'write', '--task', 'x'], {
      FAKE_AGY_WRITE: JSON.stringify({ 'src/app.js': 'x', 'extra.js': 'y' }), FAKE_AGY_REPORT: goodReport({ findings: [], changes: [{ path: 'src/app.js', description: 'x' }] }),
    });
    assert.equal(r.code, 0);
    assert.match(r.out, /undeclared changes: extra\.js/);
    const v = cli(sb, ['verify', '--session', 'f', '--cmd', `"${process.execPath}" -e "process.exit(1)"`]);
    assert.equal(v.code, 1);
    assert.match(v.out, /exit 1 ✗ .*verdict: partial/);
    assert.match(cli(sb, ['show', lastRun(sb).runId]).out, /verification failed/);
  });

  test('verify: no ejecuta nada si el workspace no coincide con el parche revisado; --verify en start se rechaza', () => {
    const sb = sandbox();
    const old = cli(sb, ['start', '--repo', sb.repo, '--mode', 'write', '--task', 'x', '--verify', 'node -e 1'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(old.code, 2);
    assert.match(old.err, /review the patch/i);
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--session', 'd', '--mode', 'write', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() }).code, 0);
    fs.writeFileSync(path.join(session(sb, 'd').ws, 'src', 'app.js'), 'cambio posterior sin revisar\n');
    const marker = path.join(sb.root, 'ran.txt');
    const v = cli(sb, ['verify', '--session', 'd', '--cmd', `"${process.execPath}" -e "require('fs').writeFileSync(process.argv[1], '1')" "${marker}"`]);
    assert.equal(v.code, 8, v.out);
    assert.match(v.err, /no longer matches what Gemini left/);
    assert.ok(!fs.existsSync(marker), 'el comando no se ejecutó');
  });
});

describe('selección de modelo y cuota', () => {
  const model = (sb) => { const a = args(sb); return a.argv[a.argv.indexOf('--model') + 1]; };

  test('kind/tier/modo eligen el modelo según config/models.json', () => {
    const sb = sandbox();
    cli(sb, ['start', '--repo', sb.repo, '--session', 'a', '--task', 'x', '--kind', 'logs'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(model(sb), 'gemini-helium-medium');
    cli(sb, ['start', '--repo', sb.repo, '--session', 'b', '--task', 'x', '--tier', 'deep'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(model(sb), 'gemini-4-neon-high');
    cli(sb, ['start', '--repo', sb.repo, '--session', 'c', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(model(sb), 'gemini-helium-high');
    cli(sb, ['start', '--repo', sb.repo, '--session', 'r', '--task', 'x', '--kind', 'review'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(model(sb), 'gemini-4-neon-medium', 'review → strong: Neon');
    // continue conserva el modelo de la sesión aunque la tabla cambie
    cli(sb, ['continue', '--session', 'a', '--task', 'y'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(model(sb), 'gemini-helium-medium');
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--session', 'd', '--task', 'x', '--tier', 'nope']).code, 2);
  });

  test('cuota bajo umbral: bloquea (9) antes de crear la sesión y sin llamar al modelo', () => {
    const sb = sandbox();
    const usageLog = path.join(sb.root, 'usage.log');
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'q', '--task', 'x'], { FAKE_AGY_USAGE: JSON.stringify({ gemini5h: 0.02 }), FAKE_AGY_USAGE_LOG: usageLog });
    assert.equal(r.code, 9, r.out + r.err);
    assert.match(r.err, /quota_low.*Gemini Models.*5h at 2%.*--allow-fallback.*never switched automatically/s);
    assert.ok(!fs.existsSync(sb.argsOut), 'no hubo turno');
    assert.ok(!fs.existsSync(path.join(sb.state, 'sessions', 'q.json')), 'no queda sesión a medias');
    // el mismo nombre se puede reutilizar cuando hay cuota
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--session', 'q', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() }).code, 0);
  });

  test('--allow-argon: cambio de grupo explícito y registrado; si Argon tampoco tiene cuota, bloqueo', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'a', '--task', 'x', '--allow-argon'], { FAKE_AGY_USAGE: JSON.stringify({ geminiWeekly: 0.05 }), FAKE_AGY_REPORT: goodReport() });
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(model(sb), 'gemini-4-argon-medium');
    assert.match(r.out, /AUTHORIZED quota-group switch/);
    assert.match(r.out, /Gemini 4 Argon \(Medium\) ✓/);
    assert.equal(ledger(sb).at(-1).group, 'argon');
    const r2 = cli(sb, ['start', '--repo', sb.repo, '--session', 'b', '--task', 'x', '--allow-argon'], { FAKE_AGY_USAGE: JSON.stringify({ geminiWeekly: 0.05, argon: 0.01 }) });
    assert.equal(r2.code, 9);
    assert.match(r2.err, /The fallback has no quota either/);
  });

  test('con cuota disponible, --allow-argon no cambia nada (no es una preferencia)', () => {
    const sb = sandbox();
    cli(sb, ['start', '--repo', sb.repo, '--task', 'x', '--allow-argon'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(model(sb), 'gemini-helium-high');
  });

  test('log revela un Gemini de otro grupo de cuota: abortado', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_LABEL: 'Gemini 4 Argon (Low)', FAKE_AGY_SLEEP: '20000' });
    assert.equal(r.code, 8);
    assert.match(r.out, /model_group_mismatch/);
  });

  test('consumo de cuota medido con /usage antes y después; ritmo de Argon vigilado', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_USAGE: JSON.stringify({ gemini5h: 0.9, gemini5hAfter: 0.85 }), FAKE_AGY_USAGE_LOG: path.join(sb.root, 'u.log'), FAKE_AGY_REPORT: goodReport() });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /approx\. used weekly 0\.00 pp, 5h 5\.00 pp/);
    assert.equal(ledger(sb).at(-1).quotaDelta['5h'], 0.05);
    const a = cli(sb, ['start', '--repo', sb.repo, '--task', 'x', '--tier', 'argon'], { FAKE_AGY_USAGE: JSON.stringify({ argon: 0.3, argonResetDays: 6 }), FAKE_AGY_REPORT: goodReport() });
    assert.equal(a.code, 0, a.err);
    assert.match(a.out, /spending faster than the weekly pace/);
  });

  test('/usage con un modelo que el plan ya no tiene: error claro que sugiere init', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'q', '--task', 'x'], { FAKE_AGY_USAGE: 'bad-model', FAKE_AGY_REPORT: goodReport() });
    assert.equal(r.code, 9, r.err + r.out);
    assert.match(r.err, /is not available in your plan \(run "agy-delegate init"/);
    assert.ok(!fs.existsSync(sb.argsOut), 'no hubo turno de agy');
  });

  test('límite de turnos simultáneos: con quota.maxConcurrent turnos vivos no lanza otro', () => {
    const sb = sandbox();
    fs.mkdirSync(path.join(sb.state, 'sessions'), { recursive: true });
    // Tres turnos vivos en otras sesiones (pid de este proceso) y un bloqueo de repositorio, que no cuenta.
    for (const n of ['a', 'b', 'd', 'repo-0123456789abcdef']) fs.writeFileSync(path.join(sb.state, 'sessions', `${n}.lock`), JSON.stringify({ pid: process.pid }));
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'c', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(r.code, 6, r.err + r.out);
    assert.match(r.err, /3 agy turn\(s\) already running \(a, b, d\); the limit is 3/);
    assert.ok(!fs.existsSync(sb.argsOut), 'no hubo turno de agy');
    assert.ok(!fs.existsSync(path.join(sb.state, 'sessions', 'c.lock')), 'libera su propio bloqueo');
    fs.rmSync(path.join(sb.state, 'sessions', 'b.lock'));
    const ok = cli(sb, ['start', '--repo', sb.repo, '--session', 'c', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(ok.code, 0, ok.err + ok.out);
  });

  test('/usage no disponible: falla cerrado sin lanzar agy ni dejar sesión', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'q', '--task', 'x'], { FAKE_AGY_USAGE: 'broken', FAKE_AGY_REPORT: goodReport() });
    assert.equal(r.code, 9, r.err + r.out);
    assert.match(r.err, /Could not read the quota/);
    assert.ok(!fs.existsSync(sb.argsOut), 'no hubo turno de agy');
    assert.ok(!fs.existsSync(path.join(sb.state, 'sessions', 'q.json')), 'no deja sesión a medias');
  });

  test('salida vacía con la cuota agotada después: quota_exhausted', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_OUTPUT: 'none', FAKE_AGY_USAGE: JSON.stringify({ gemini5h: 0.5, gemini5hAfter: 0 }), FAKE_AGY_USAGE_LOG: path.join(sb.root, 'u.log') });
    assert.equal(r.code, 9, r.out);
    assert.match(r.out, /empty output and exhausted quota/);
  });

  test('quota: resumen por grupo sin gastar cuota', () => {
    const sb = sandbox();
    const r = cli(sb, ['quota'], { FAKE_AGY_USAGE: JSON.stringify({ gemini5h: 0.01 }) });
    assert.equal(r.code, 0);
    assert.match(r.out, /Gemini Models[\s\S]*weekly[\s\S]*90%[\s\S]*5h[\s\S]*1%[\s\S]*below threshold/);
    assert.match(r.out, /Claude and GPT models\s+disabled for delegation/);
  });
});

describe('reproducción de salidas reales de agy', () => {
  test('comando denegado en headless → permission_denied (3) con causa visible, no "salida inválida"', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], {
      FAKE_AGY_REPLAY: path.join(HERE, 'fixtures', 'real-stream-denied-1.5.14.jsonl'),
      FAKE_AGY_STDERR: 'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.\n',
    });
    assert.equal(r.code, 3, r.out + r.err);
    assert.match(r.out, /status: permission_denied/);
    assert.match(r.out, /agy denied Bash/);
    assert.match(r.out, /agy stderr: jetski: no output produced/);
    assert.match(r.out, /denied\/failed tools: run_command/);
    assert.match(r.out, /19952 agy tokens/);
    // el prompt enumera los comandos preaprobados
    assert.match(fs.readFileSync(path.join(sb.state, 'runs', lastRun(sb).runId, 'prompt.txt'), 'utf8'), /MODE: INVESTIGATE/);
  });
});

describe('permisos nativos (Auto + request-review + sandbox), motor emulado según changelog y lo observado', () => {
  const tc = (name, parameters) => ({ name, parameters });
  const tools = (...calls) => ({ FAKE_AGY_TOOLCALLS: JSON.stringify(calls) });

  test('investigación: Gemini explora, lee .env y ejecuta pruebas/scripts en el repo real sin denegaciones', () => {
    const sb = sandbox();
    const before = fs.readFileSync(path.join(sb.repo, 'src', 'app.js'), 'utf8');
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'rd', '--task', 'x'], {
      FAKE_AGY_REPORT: goodReport({ commands_run: [{ command: 'node --test', exit_code: 1 }] }),
      ...tools(
        tc('run_command', { CommandLine: 'Get-ChildItem -Recurse -File | Select-Object FullName' }),
        tc('run_command', { CommandLine: 'node --test' }),
        tc('run_command', { CommandLine: 'node src/app.js' }),
        tc('view_file', { AbsolutePath: 'src/app.js' }),
        tc('view_file', { AbsolutePath: path.join(sb.repo, '.env') }),
      ),
    });
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /verdict: corroborated/);
    assert.match(r.out, /changes made in the repo this turn: none/);
    assert.match(r.out, /node --test \[exit 1; observed\]/);
    assert.doesNotMatch(r.out, /agy denied|paths outside/);
    const a = args(sb);
    assert.ok(!a.argv.includes('--dangerously-skip-permissions'));
    assert.equal(a.settings.toolPermission, 'request-review', 'nunca always-proceed');
    assert.equal(a.settings.useG1Credits, false);
    assert.equal(a.settings.permissions.allow, undefined, 'sin listas de comandos propias');
    assert.equal(fs.readFileSync(path.join(sb.repo, 'src', 'app.js'), 'utf8'), before);
  });

  test('implementación: edita el repo real y el turno queda como diff; escribir fuera del proyecto se deniega', () => {
    const sb = sandbox();
    const ok = cli(sb, ['start', '--repo', sb.repo, '--session', 'w1', '--mode', 'write', '--task', 'x'], {
      FAKE_AGY_REPORT: goodReport({ changes: [{ path: 'src/app.js', description: 'suma' }] }),
      ...tools(tc('write_to_file', { TargetFile: 'src/app.js', CodeContent: 'export function sum(a, b) {\n  return a + b;\n}\n' }), tc('run_command', { CommandLine: 'node --test' })),
    });
    assert.equal(ok.code, 0, ok.out + ok.err);
    assert.match(ok.out, /changes made in the repo this turn: 1 file.*undo: .*revert r/);
    assert.match(fs.readFileSync(path.join(sb.repo, 'src', 'app.js'), 'utf8'), /a \+ b/, 'el cambio ya está en el repo');
    const outside = path.join(sb.root, 'fuera.txt');
    const bad = cli(sb, ['start', '--repo', sb.repo, '--session', 'w2', '--mode', 'write', '--task', 'x'], tools(tc('write_to_file', { TargetFile: outside, CodeContent: 'x' })));
    assert.equal(bad.code, 3, bad.out);
    assert.match(bad.out, /permission_denied/);
    assert.ok(!fs.existsSync(outside));
  });

  test('modo copia sigue disponible: el original no se toca y el resultado es un parche aplicable', () => {
    const sb = sandbox();
    const ok = cli(sb, ['start', '--repo', sb.repo, '--isolation', 'copy', '--session', 'c1', '--mode', 'write', '--task', 'x'], {
      FAKE_AGY_REPORT: goodReport({ changes: [{ path: 'src/app.js', description: 'suma' }] }),
      ...tools(tc('write_to_file', { TargetFile: 'src/app.js', CodeContent: 'export function sum(a, b) {\n  return a + b;\n}\n' })),
    });
    assert.equal(ok.code, 0, ok.out + ok.err);
    assert.match(ok.out, /actual changes \(git\): 1 file/);
    const a = args(sb);
    assert.notEqual(path.resolve(a.cwd), path.resolve(sb.repo));
    assert.ok(!fs.existsSync(path.join(a.cwd, '.env')), 'la copia excluye secretos');
    assert.ok(fs.existsSync(path.join(a.cwd, 'untracked.js')));
    assert.match(fs.readFileSync(path.join(sb.repo, 'src', 'app.js'), 'utf8'), /a - b/, 'el original no se toca');
    execFileSync('git', ['apply', '--check', lastRun(sb).patch], { cwd: sb.repo });
    assert.equal(cli(sb, ['drop', '--session', 'c1']).code, 0);
    assert.ok(!fs.existsSync(a.cwd), 'drop borra la copia');
  });

  test('lo que el revisor de Auto retiene (destructivo/fuera del sandbox) termina el turno: permission_denied visible', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_REVIEW_ASK: 'git push|Remove-Item -Recurse C:', ...tools(tc('run_command', { CommandLine: 'git push origin main' })) });
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /status: permission_denied/);
    assert.match(r.out, /agy stderr: jetski: no output produced/);
  });

  test('rutas de credenciales del perfil: deny explícito (Auto leería fuera del workspace sin preguntar)', () => {
    const sb = sandbox();
    const home = path.join(sb.root, 'home');
    fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(home, '.ssh', 'id_rsa'), 'PRIVATE');
    const env = { AGY_DELEGATE_USER_HOME: home };
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { ...env, ...tools(tc('view_file', { AbsolutePath: path.join(home, '.ssh', 'id_rsa') })) });
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /agy denied Read/);
    assert.ok(args(sb).settings.permissions.deny.includes(`read_file(${path.join(home, '.ssh')})`));
    // otras lecturas fuera del proyecto no se bloquean, pero se señalan
    fs.mkdirSync(path.join(sb.root, 'otro'), { recursive: true });
    fs.writeFileSync(path.join(sb.root, 'otro', 'README.md'), 'x');
    const ok = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { ...env, FAKE_AGY_REPORT: goodReport(), ...tools(tc('view_file', { AbsolutePath: path.join(sb.root, 'otro', 'README.md') })) });
    assert.equal(ok.code, 0, ok.out);
    assert.match(ok.out, /paths outside the repository/);
  });
});

describe('adoptar una conversación existente de agy (--conversation)', () => {
  const mkConv = (sb, id) => { fs.mkdirSync(path.join(sb.agyHome, 'conversations'), { recursive: true }); fs.writeFileSync(path.join(sb.agyHome, 'conversations', `${id}.db`), ''); };
  const ID = '22222222-2222-4222-8222-222222222222';

  test('start --conversation continúa ese ID en el propio repo y luego continue sigue en él', () => {
    const sb = sandbox();
    mkConv(sb, ID);
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'adopt', '--conversation', ID, '--task', 'sigue con lo de ayer'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, new RegExp(`conv ${ID} \\(resumed\\) · turn 1`));
    const a = args(sb);
    assert.equal(a.argv[a.argv.indexOf('--conversation') + 1], ID);
    assert.ok(same(a.cwd, sb.repo), 'misma ruta que en tu Antigravity');
    assert.doesNotMatch(fs.readFileSync(path.join(sb.state, 'runs', lastRun(sb).runId, 'prompt.txt'), 'utf8'), /continues earlier work that referred to/, 'sin nota de ruta: es el mismo directorio');
    assert.equal(cli(sb, ['continue', '--session', 'adopt', '--task', 'más'], { FAKE_AGY_REPORT: goodReport() }).code, 0);
    assert.equal(args(sb).argv[args(sb).argv.indexOf('--conversation') + 1], ID);
    // Una conversación = una sesión: otra sesión no puede adoptarla (ni escribir a la vez en su base).
    fs.rmSync(sb.argsOut, { force: true });
    const dup = cli(sb, ['start', '--repo', sb.repo, '--session', 'adopt2', '--conversation', ID, '--task', 'x'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(dup.code, 6, dup.out + dup.err);
    assert.match(dup.err, /already belongs to session "adopt"/);
    assert.ok(!fs.existsSync(sb.argsOut), 'no se lanzó agy');
    assert.equal(cli(sb, ['drop', '--session', 'adopt']).code, 0);
    assert.ok(fs.existsSync(path.join(sb.repo, 'src', 'app.js')), 'drop en modo directo nunca borra el repo');
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--session', 'adopt2', '--conversation', ID, '--task', 'x'], { FAKE_AGY_REPORT: goodReport() }).code, 0, 'tras drop se puede adoptar');
  });

  test('ID inexistente o inválido: error sin crear sesión ni llamar a agy', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'x1', '--conversation', ID, '--task', 'x']);
    assert.equal(r.code, 8);
    assert.match(r.err, /conversation_missing/);
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--session', 'x2', '--conversation', 'abc', '--task', 'x']).code, 2);
    assert.ok(!fs.existsSync(path.join(sb.state, 'sessions', 'x1.json')));
    assert.ok(!fs.existsSync(sb.argsOut));
  });
});

describe('V1: sandbox, rendimiento y skill', () => {
  test('sandbox activado por defecto y verificado en el log; desactivado: sin --sandbox y con aviso explícito', () => {
    const sb = sandbox();
    const on = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(on.code, 0, on.out);
    let a = args(sb);
    assert.ok(a.argv.includes('--sandbox'));
    assert.equal(a.settings.enableTerminalSandbox, true);
    assert.doesNotMatch(on.out, /sandbox/);
    assert.deepEqual(lastRun(sb).sandbox, { requested: true, effective: true });
    fs.mkdirSync(path.join(sb.repo, 'deps')); // vacío: no se copia; se enlaza como se haría con node_modules
    const off = cli(sb, ['start', '--repo', sb.repo, '--isolation', 'copy', '--task', 'x', '--link', 'deps'], { AGY_DELEGATE_SANDBOX: '0', FAKE_AGY_REPORT: goodReport() });
    assert.equal(off.code, 0, off.out);
    a = args(sb);
    assert.ok(!a.argv.includes('--sandbox'));
    assert.equal(a.settings.enableTerminalSandbox, false);
    assert.equal(a.settings.toolPermission, 'request-review', 'sin sandbox no se relajan los permisos');
    assert.match(off.out, /sandbox not requested, but toolPermission request-review still isolates terminal commands/);
    // request-review still isolates the terminal (measured, agy 1.5.21): Gemini keeps the sandbox warning.
    const promptOf = () => fs.readFileSync(path.join(sb.state, 'runs', lastRun(sb).runId, 'prompt.txt'), 'utf8');
    assert.match(promptOf(), /^SANDBOX: /m);
    // always-proceed with the sandbox off: commands run natively; no sandbox warning to Gemini, and the report says so.
    fs.mkdirSync(path.join(sb.root, 'config'), { recursive: true });
    fs.writeFileSync(path.join(sb.root, 'config', 'profiles.json'), JSON.stringify({ read: { settings: { toolPermission: 'always-proceed' } } }));
    const free = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { AGY_DELEGATE_SANDBOX: '0', FAKE_AGY_REPORT: goodReport() });
    fs.rmSync(path.join(sb.root, 'config', 'profiles.json'));
    assert.equal(free.code, 0, free.out + free.err);
    assert.equal(args(sb).settings.toolPermission, 'always-proceed');
    assert.match(free.out, /no terminal isolation \(sandbox off, toolPermission always-proceed\)/);
    assert.doesNotMatch(promptOf(), /^SANDBOX: /m);
    assert.match(off.out, /--link deps: WRITABLE link to the original/);
    const linkedOn = cli(sb, ['start', '--repo', sb.repo, '--isolation', 'copy', '--task', 'x', '--link', 'deps'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--task', 'x', '--link', 'deps']).code, 2, '--link solo con --isolation copy');
    assert.match(linkedOn.out, /--link deps: WRITABLE link to the original/, 'también con sandbox: la unión está dentro del workspace');
    const unconfirmed = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_NO_SANDBOX_LOG: '1', FAKE_AGY_REPORT: goodReport() });
    assert.match(unconfirmed.out, /the agy log does not confirm it was enabled/);
  });

  test('/usage: la consulta posterior sirve de previa a la siguiente ejecución (1 consulta por ejecución)', () => {
    const sb = sandbox();
    const log = path.join(sb.root, 'usage.log');
    const env = { FAKE_AGY_USAGE_LOG: log, FAKE_AGY_REPORT: goodReport(), AGY_DELEGATE_USAGE_CACHE_SEC: '600' };
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], env).code, 0);
    assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 2);
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], env).code, 0);
    assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 3, 'la segunda ejecución reutiliza la caché');
    assert.ok(lastRun(sb).quota.before.cached);
    // caché caducada → vuelve a consultar
    const cache = path.join(sb.state, 'usage-cache.json');
    const c = JSON.parse(fs.readFileSync(cache, 'utf8'));
    fs.writeFileSync(cache, JSON.stringify({ ...c, at: new Date(Date.now() - 3600e3).toISOString() }));
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], env).code, 0);
    assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 5);
  });

  test('el resultado de --verify (ejecutado por el puente, sin sandbox) vuelve a Gemini en el siguiente turno', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'v', '--mode', 'write', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(r.code, 0, r.out + r.err);
    const v = cli(sb, ['verify', '--session', 'v', '--cmd', 'node -e "console.log(\'FALLO-X\'); process.exit(3)"']);
    assert.match(v.out, /exit 3 ✗/);
    assert.equal(cli(sb, ['continue', '--session', 'v', '--task', 'arréglalo'], { FAKE_AGY_REPORT: goodReport() }).code, 0);
    const prompt = fs.readFileSync(path.join(sb.state, 'runs', lastRun(sb).runId, 'prompt.txt'), 'utf8');
    assert.match(prompt, /the reviewer ran `node -e .*`: exit 3/);
    assert.match(prompt, /FALLO-X/);
    assert.equal(session(sb, 'v').lastVerify, null, 'la verificación se envía una sola vez');
  });

  test('skill: instalación reversible mediante unión, sin pisar nada ajeno', () => {
    const sb = sandbox();
    const dir = path.join(sb.root, 'skills');
    const claudeMd = path.join(sb.root, 'CLAUDE.md');
    const ajeno = '@RTK.md\r\n\r\n# Mis reglas\r\nno tocar\r\n';
    fs.writeFileSync(claudeMd, ajeno);
    const env = { AGY_DELEGATE_SKILLS_DIR: dir, AGY_DELEGATE_CLAUDE_MD: claudeMd };
    assert.match(cli(sb, ['skill', 'status'], env).out, /not installed\n  persistent instructions: no/);
    const i = cli(sb, ['skill', 'install', '--instructions'], env);
    assert.equal(i.code, 0, i.err);
    assert.ok(fs.existsSync(path.join(dir, 'agy-delegate', 'SKILL.md')), 'la unión expone SKILL.md');
    const withHook = fs.readFileSync(claudeMd, 'utf8');
    assert.ok(withHook.startsWith(ajeno), 'lo ajeno queda intacto');
    assert.match(withHook, /^@.*\/instructions\/agy-delegate\.md\r\n$/m);
    assert.match(cli(sb, ['skill', 'status'], env).out, /installed \(link[^\n]*\n  persistent instructions: yes/);
    assert.match(cli(sb, ['skill', 'install', '--instructions'], env).out, /already installed[\s\S]*already present/);
    assert.equal(fs.readFileSync(claudeMd, 'utf8'), withHook, 'idempotente: no duplica la línea');
    assert.equal(cli(sb, ['skill', 'uninstall'], env).code, 0);
    assert.ok(!fs.existsSync(path.join(dir, 'agy-delegate')));
    assert.equal(fs.readFileSync(claudeMd, 'utf8'), ajeno, 'uninstall deja CLAUDE.md exactamente como estaba');
    assert.ok(fs.existsSync(path.join(HERE, '..', 'skills', 'agy-delegate', 'SKILL.md')), 'el original sigue');
    fs.mkdirSync(path.join(dir, 'agy-delegate'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'agy-delegate', 'SKILL.md'), 'mía');
    assert.equal(cli(sb, ['skill', 'install'], env).code, 6);
    assert.equal(cli(sb, ['skill', 'uninstall'], env).code, 6);
    assert.equal(fs.readFileSync(path.join(dir, 'agy-delegate', 'SKILL.md'), 'utf8'), 'mía');
  });

  test('init: genera la política del plan, respeta archivos ajenos y $replace sustituye groups/tiers', () => {
    const sb = sandbox();
    const cfgDir = path.join(sb.root, 'config');
    const file = path.join(cfgDir, 'models.json');
    const flashOnly = { FAKE_AGY_MODELS: 'gemini-3.8-flash-high,gemini-3.8-flash-low' };
    const dry = cli(sb, ['init', '--dry-run'], flashOnly);
    assert.equal(dry.code, 0, dry.err);
    assert.match(dry.out, /standard\s+gemini-3\.8-flash-high/);
    assert.ok(!fs.existsSync(file), '--dry-run no escribe');
    assert.equal(cli(sb, ['init'], flashOnly).code, 0);
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(written.$generatedBy, 'agy-delegate init');
    assert.equal(written.tiers.argon, undefined, 'plan sin Argon: sin tier argon');
    // El plan sin Argon no hereda el grupo ni el tier Argon del paquete.
    const q = cli(sb, ['start', '--repo', sb.repo, '--session', 'x', '--task', 't', '--tier', 'argon']);
    assert.equal(q.code, 2, q.err);
    assert.match(q.err, /Tier desconocido: argon/);
    fs.writeFileSync(file, JSON.stringify({ quota: { check: true } }));
    assert.equal(cli(sb, ['init']).code, 6, 'no pisa un archivo que no generó init');
    const forced = cli(sb, ['init', '--force']);
    assert.equal(forced.code, 0, forced.err);
    const merged = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(merged.quota, { check: true }, 'conserva las demás claves');
    assert.equal(merged.tiers.argon.model, 'gemini-4-argon-medium');
  });

  test('skill: instalación por copia (paquete npm) con marcador de versión', () => {
    const sb = sandbox();
    const dir = path.join(sb.root, 'skills');
    const claudeMd = path.join(sb.root, 'CLAUDE.md');
    const env = { AGY_DELEGATE_SKILLS_DIR: dir, AGY_DELEGATE_CLAUDE_MD: claudeMd, AGY_DELEGATE_SKILL_MODE: 'copy' };
    const dst = path.join(dir, 'agy-delegate');
    const version = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')).version;
    const i = cli(sb, ['skill', 'install'], env);
    assert.equal(i.code, 0, i.err);
    assert.ok(!fs.lstatSync(dst).isSymbolicLink(), 'es una copia, no un enlace');
    assert.ok(fs.existsSync(path.join(dst, 'SKILL.md')));
    assert.equal(fs.readFileSync(path.join(dst, '.agy-delegate-installed'), 'utf8').trim(), version);
    assert.match(cli(sb, ['skill', 'status'], env).out, new RegExp(`copy v${version.replace(/\./g, '\\.')}`));
    assert.match(cli(sb, ['skill', 'install'], env).out, /already installed/);
    assert.equal(cli(sb, ['skill', 'uninstall'], env).code, 0);
    assert.ok(!fs.existsSync(dst), 'uninstall borra la copia propia');
  });

  test('precisión: ignora brain/<conv>/.system_generated y stats unifica registros previos a V1.1', () => {
    const sb = sandbox();
    const conv = '33333333-3333-4333-8333-333333333333';
    fs.mkdirSync(path.join(sb.agyHome, 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(sb.agyHome, 'conversations', `${conv}.db`), '');
    const ownOut = path.join(sb.agyHome, 'brain', conv, '.system_generated', 'steps', '1', 'output.txt');
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'p1', '--conversation', conv, '--kind', 'review', '--task', 'x'], {
      FAKE_AGY_REPORT: goodReport(),
      FAKE_AGY_TOOLCALLS: JSON.stringify([{ name: 'read_file', parameters: { Path: ownOut } }]),
    });
    assert.equal(r.code, 0, r.out + r.err);
    assert.doesNotMatch(r.out, /paths outside the repository/, 'la salida truncada de la propia conversación no es fuga');

    // Registro antiguo sin modelActual pero con modelVerified + modelLabels debe agruparse con el nuevo.
    const legacy = {
      ts: new Date().toISOString(), type: 'run', runId: 'r-legacy', session: 'old', turn: 1, mode: 'read',
      kind: 'review', model: 'gemini-4-neon-medium', modelVerified: true, modelLabels: ['Gemini 4 Neon (Medium)'],
      status: 'completed', verdict: 'corroborated', wallMs: 50000, quotaDelta: { '5h': 0.01 },
    };
    fs.appendFileSync(path.join(sb.state, 'ledger.jsonl'), `${JSON.stringify(legacy)}\n`);
    const st = cli(sb, ['stats', '--json']);
    assert.equal(st.code, 0);
    const d = JSON.parse(st.out);
    const g = d.groups.find((x) => x.kind === 'review' && x.mode === 'read');
    assert.equal(g.model, 'Gemini 4 Neon (Medium)');
    assert.equal(g.runs, 2);
    assert.equal(g.maxQuota, 0.01);
    assert.ok(!d.groups.some((x) => x.model === 'gemini-4-neon-medium'));
  });

  test('control de coste: bloquea adoptar .db enorme (salvo --force-turn), avisa en continue y prune limpia .state', () => {
    const sb = sandbox();
    const bigConv = '44444444-4444-4444-8444-444444444444';
    fs.mkdirSync(path.join(sb.agyHome, 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(sb.agyHome, 'conversations', `${bigConv}.db`), Buffer.alloc(2048));
    const lim = { AGY_DELEGATE_LIMITS: JSON.stringify({ warnConversationBytes: 512, maxAdoptConversationBytes: 1024 }), FAKE_AGY_REPORT: goodReport() };

    // > maxAdoptConversationBytes: bloqueado sin llamar a agy.
    const blocked = cli(sb, ['start', '--repo', sb.repo, '--session', 'big', '--conversation', bigConv, '--task', 'x'], lim);
    assert.equal(blocked.code, 2, blocked.out + blocked.err);
    assert.match(blocked.err, /conversation_too_large/);
    assert.ok(!fs.existsSync(sb.argsOut));

    // Con --force-turn: permite adoptar pero avisa del tamaño.
    const forced = cli(sb, ['start', '--repo', sb.repo, '--session', 'big', '--conversation', bigConv, '--force-turn', '--task', 'x'], lim);
    assert.equal(forced.code, 0, forced.out + forced.err);
    assert.match(forced.out, /large adopted conversation/);

    // En continue también avisa si el .db supera warnConversationBytes.
    const cont = cli(sb, ['continue', '--session', 'big', '--task', 'mas'], lim);
    assert.equal(cont.code, 0, cont.out + cont.err);
    assert.match(cont.out, /large conversation history/);

    // prune: crea una copia huérfana y verifica dry-run + limpieza real sin tocar lastRunId ni ledger.
    fs.mkdirSync(path.join(sb.state, 'ws', 'huerfana'), { recursive: true });
    fs.writeFileSync(path.join(sb.state, 'ws', 'huerfana', 'a.txt'), 'hola');
    const runsBefore = fs.readdirSync(path.join(sb.state, 'runs'));
    assert.equal(runsBefore.length, 2);
    const dry = cli(sb, ['prune', '--keep', '1', '--dry-run']);
    assert.equal(dry.code, 0, dry.err);
    assert.match(dry.out, /Dry run, would remove: 1 old run\(s\), 1 orphan copy\(ies\)/);
    assert.ok(fs.existsSync(path.join(sb.state, 'ws', 'huerfana')));
    const real = cli(sb, ['prune', '--keep', '1']);
    assert.equal(real.code, 0, real.err);
    assert.match(real.out, /Removed: 1 old run\(s\), 1 orphan copy\(ies\)/);
    assert.ok(!fs.existsSync(path.join(sb.state, 'ws', 'huerfana')));
    assert.deepEqual(fs.readdirSync(path.join(sb.state, 'runs')), [session(sb, 'big').lastRunId]);
    assert.equal(ledger(sb).filter((e) => e.type === 'run').length, 2, 'ledger.jsonl intacto');
  });

  test('sessions idle for a week are closed automatically (start and prune); stale locks do not block drop', () => {
    const sb = sandbox();
    const ok = { FAKE_AGY_REPORT: goodReport() };
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--session', 'old', '--task', 'x'], ok).code, 0);
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--session', 'recent', '--task', 'x'], ok).code, 0);
    const sfile = path.join(sb.state, 'sessions', 'old.json');
    const old = JSON.parse(fs.readFileSync(sfile, 'utf8'));
    fs.writeFileSync(sfile, JSON.stringify({ ...old, updatedAt: new Date(Date.now() - 8 * 86400e3).toISOString() }));
    // Lock left by a process that no longer exists.
    fs.writeFileSync(path.join(sb.state, 'sessions', 'old.lock'), JSON.stringify({ pid: 2147483646, startedAt: old.createdAt }));
    const listed = JSON.parse(cli(sb, ['sessions', '--json']).out);
    assert.equal(listed.find((x) => x.name === 'old').inUse, null, 'a dead pid is not "running"');
    assert.equal(listed.find((x) => x.name === 'old').staleLock, true);

    const dry = cli(sb, ['prune', '--dry-run']);
    assert.match(dry.out, /1 session\(s\) idle for 7\+ days \(old\)/);
    assert.ok(fs.existsSync(sfile));
    assert.match(cli(sb, ['prune', '--idle-days', '30', '--dry-run']).out, /^(?![\s\S]*session\(s\) idle)/, '--idle-days moves the threshold');

    // The next start closes it (session, lock and the conversation the bridge created); the recent one stays.
    const db = old.conversationId ? path.join(sb.agyHome, 'conversations', `${old.conversationId}.db`) : null;
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--session', 'new', '--task', 'x'], ok).code, 0);
    assert.ok(!fs.existsSync(sfile));
    assert.ok(!fs.existsSync(path.join(sb.state, 'sessions', 'old.lock')));
    if (db) assert.ok(!fs.existsSync(db));
    assert.ok(session(sb, 'recent'));
    assert.ok(ledger(sb).some((e) => e.type === 'session_expired' && e.session === 'old'));
    // AGY_DELEGATE_SESSION_TTL_DAYS=0 disables it.
    const rfile = path.join(sb.state, 'sessions', 'recent.json');
    const rec = JSON.parse(fs.readFileSync(rfile, 'utf8'));
    fs.writeFileSync(rfile, JSON.stringify({ ...rec, updatedAt: new Date(Date.now() - 90 * 86400e3).toISOString() }));
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--session', 'other', '--task', 'x'], { ...ok, AGY_DELEGATE_SESSION_TTL_DAYS: '0' }).code, 0);
    assert.ok(fs.existsSync(rfile));
  });

  test('sessions --repo filtra por proyecto y muestra tamaño .db; drop --delete-conv respeta conversaciones adoptadas', () => {
    const sb = sandbox();
    const otherRepo = path.join(sb.root, 'otro');
    fs.mkdirSync(otherRepo, { recursive: true });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'init', '-q'], { cwd: otherRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(otherRepo, 'a.txt'), 'a\n');

    // Sesión creada por el puente en sb.repo
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--session', 's-own', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() }).code, 0);
    const ownConv = session(sb, 's-own').conversationId;
    const ownDb = path.join(sb.agyHome, 'conversations', `${ownConv}.db`);
    fs.writeFileSync(ownDb, Buffer.alloc(4096));

    // Sesión adoptada en otherRepo
    const adoptedId = '55555555-5555-4555-8555-555555555555';
    const adoptedDb = path.join(sb.agyHome, 'conversations', `${adoptedId}.db`);
    fs.writeFileSync(adoptedDb, Buffer.alloc(8192));
    assert.equal(cli(sb, ['start', '--repo', otherRepo, '--session', 's-ext', '--conversation', adoptedId, '--task', 'x'], { FAKE_AGY_REPORT: goodReport() }).code, 0);

    // sessions --repo filtra correctamente (incluso pasando subdirectorio src/) y muestra tamaño .db
    const filtered = cli(sb, ['sessions', '--repo', path.join(sb.repo, 'src'), '--json']);
    assert.equal(filtered.code, 0, filtered.err);
    const list = JSON.parse(filtered.out);
    assert.deepEqual(list.map((s) => s.name), ['s-own']);
    assert.equal(list[0].convBytes, 4096);
    assert.match(cli(sb, ['sessions', '--repo', sb.repo]).out, /s-own\s+.*4 KB/);

    // drop --delete-conv sobre conversación adoptada: rechazado y .db intacto
    const badDrop = cli(sb, ['drop', '--session', 's-ext', '--delete-conv']);
    assert.equal(badDrop.code, 6);
    assert.match(badDrop.err, /adopted_conversation/);
    assert.ok(fs.existsSync(adoptedDb), 'el .db de una conversación adoptada no se borra');

    // drop --delete-conv sobre conversación creada por el puente: borra sesión y .db
    const okDrop = cli(sb, ['drop', '--session', 's-own', '--delete-conv']);
    assert.equal(okDrop.code, 0, okDrop.err);
    assert.match(okDrop.out, /deleted from agy/);
    assert.ok(!fs.existsSync(ownDb), 'el .db creado por el puente sí se borra con --delete-conv');

    // outcome --close sobre sesión adoptada: registra outcome, cierra la sesión y CONSERVA el .db adoptado.
    const extRunId = lastRun(sb).runId;
    const closeAdopted = cli(sb, ['outcome', extRunId, '--result', 'accepted', '--note', 'listo', '--close']);
    assert.equal(closeAdopted.code, 0, closeAdopted.err);
    assert.match(closeAdopted.out, /recorded: .* → accepted/);
    assert.match(closeAdopted.out, /adopted conversation .* kept in agy/);
    assert.ok(fs.existsSync(adoptedDb), 'outcome --close nunca borra un .db adoptado');
    assert.ok(!fs.existsSync(path.join(sb.state, 'sessions', 's-ext.json')));

    // outcome --close sobre sesión propia: registra outcome, cierra la sesión y borra su .db desechable.
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--session', 's-close', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() }).code, 0);
    const closeConv = session(sb, 's-close').conversationId;
    const closeDb = path.join(sb.agyHome, 'conversations', `${closeConv}.db`);
    const closeRunId = lastRun(sb).runId;
    const closeOwn = cli(sb, ['outcome', closeRunId, '--result', 'accepted', '--close']);
    assert.equal(closeOwn.code, 0, closeOwn.err);
    assert.match(closeOwn.out, /deleted from agy/);
    assert.ok(!fs.existsSync(closeDb), 'outcome --close borra el .db creado por el puente');
    assert.ok(!fs.existsSync(path.join(sb.state, 'sessions', 's-close.json')));
    assert.equal(ledger(sb).filter((e) => e.type === 'outcome' && e.runId === closeRunId)[0].closed, true);
  });
});

describe('.agy-delegate.json, tipos y timeouts por tipo', () => {
  const pass = `"${process.execPath}" -e "process.exit(0)"`;
  const fail = `"${process.execPath}" -e "process.exit(3)"`;
  const repoCfg = (sb, obj) => fs.writeFileSync(path.join(sb.repo, '.agy-delegate.json'), typeof obj === 'string' ? obj : JSON.stringify(obj));
  const writeTurn = { FAKE_AGY_WRITE: JSON.stringify({ 'src/app.js': 'export const sum = (a, b) => a + b;\n' }), FAKE_AGY_REPORT: goodReport({ findings: [], changes: [{ path: 'src/app.js', description: 'fix' }] }) };

  test('autoVerify: corre el verify del repo tras un turno de escritura con cambios y corrobora', () => {
    const sb = sandbox();
    repoCfg(sb, { verify: pass, autoVerify: true });
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'av', '--mode', 'write', '--task', 'x'], writeTurn);
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /local verify: .* exit 0 ✓ \(auto\)/);
    assert.match(r.out, /verdict: corroborated/);
    assert.equal(ledger(sb).at(-1).verifyExit, 0);
    assert.match(fs.readFileSync(path.join(sb.state, 'runs', lastRun(sb).runId, 'prompt.txt'), 'utf8'), /PROJECT CHECK/);
  });

  test('autoVerify: un fallo deja el turno en partial y la salida va al siguiente continue', () => {
    const sb = sandbox();
    repoCfg(sb, { verify: fail, autoVerify: true });
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'avf', '--mode', 'write', '--task', 'x'], writeTurn);
    assert.match(r.out, /local verify: .* exit 3 ✗ \(auto\)/);
    assert.match(r.out, /verdict: partial/);
    assert.equal(cli(sb, ['continue', '--session', 'avf', '--task', 'arregla'], { FAKE_AGY_REPORT: goodReport({ findings: [] }) }).code, 0);
    assert.match(fs.readFileSync(path.join(sb.state, 'runs', lastRun(sb).runId, 'prompt.txt'), 'utf8'), /exit 3/);
  });

  // Real agy error (2026-11-27): a turn stopped while a FastAPI TestClient suite hung in the Windows sandbox.
  const hangErr = `AGY_ERROR: ${JSON.stringify({ short_error: 'print timeout after 19m45s while the agent was waiting on 2 background task(s); the response may be incomplete; terminated d43d5fad/task-85 (pytest -q -m "not gemini" tests/test_api.py, running 14m36s), d43d5fad/task-90 (ruff check backend && pytest tests/test_e2e.py, running 9m02s)', status: 'DEADLINE_EXCEEDED' })}\n`;

  test('timeout while tests hang: the hung commands are named and autoVerify still runs them natively', () => {
    const sb = sandbox();
    repoCfg(sb, { verify: pass, autoVerify: true });
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'hang', '--mode', 'write', '--task', 'x'], { ...writeTurn, FAKE_AGY_EXIT_AFTER: '3', FAKE_AGY_STDERR: hangErr });
    assert.equal(lastRun(sb).status, 'timeout');
    assert.match(r.out, /waiting on 2 command\(s\) that never finished, probably hung in the sandbox/);
    assert.match(r.out, /`pytest -q -m "not gemini" tests\/test_api.py` \(14m36s\)/);
    assert.match(r.out, /`ruff check backend && pytest tests\/test_e2e.py` \(9m02s\)/);
    assert.match(r.out, /local verify: .* exit 0 ✓ \(auto\)/, 'autoVerify runs after a timeout too');
    const prompt = fs.readFileSync(path.join(sb.state, 'runs', lastRun(sb).runId, 'prompt.txt'), 'utf8');
    assert.match(prompt, /Some tests HANG here/);
    assert.match(prompt, /runs automatically outside the sandbox when your turn ends/);
  });

  test('repo-config: detects the test command, keeps existing keys, handles worktrees and dry-run', () => {
    const sb = sandbox();
    const file = path.join(sb.repo, '.agy-delegate.json');
    assert.equal(cli(sb, ['repo-config', '--repo', sb.repo]).code, 2, 'nothing to detect: asks for --verify');
    fs.writeFileSync(path.join(sb.repo, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    const dry = cli(sb, ['repo-config', '--repo', sb.repo, '--dry-run']);
    assert.equal(dry.code, 0, dry.err);
    assert.match(dry.out, /"verify": "npm test"/);
    assert.ok(!fs.existsSync(file));
    repoCfg(sb, { timeoutSec: 900 });
    const w = cli(sb, ['repo-config', '--repo', sb.repo, '--auto-verify']);
    assert.equal(w.code, 0, w.err);
    assert.match(w.out, /autoVerify runs the code Gemini just wrote natively/);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { timeoutSec: 900, verify: 'npm test', autoVerify: true });
    assert.equal(cli(sb, ['repo-config', '--repo', sb.repo, '--verify', 'make check']).code, 0);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).verify, 'make check');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).autoVerify, true, 'not passing --auto-verify keeps it');

    // A git worktree of a Python project uses the main checkout's virtualenv (absolute path, with a warning).
    const exe = process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python'];
    fs.mkdirSync(path.join(sb.repo, '.venv', exe[0]), { recursive: true });
    fs.writeFileSync(path.join(sb.repo, '.venv', ...exe), '');
    fs.mkdirSync(path.join(sb.repo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(sb.repo, 'tests', 'test_x.py'), '');
    fs.rmSync(path.join(sb.repo, 'package.json'));
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', 'tests'], { cwd: sb.repo, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'tests'], { cwd: sb.repo, stdio: 'ignore' });
    const wtDir = path.join(sb.root, 'wt');
    execFileSync('git', ['worktree', 'add', '-q', wtDir], { cwd: sb.repo, stdio: 'ignore' });
    const r = cli(sb, ['repo-config', '--repo', wtDir, '--dry-run']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /main checkout's \.venv \(this is a git worktree\)/);
    assert.match(r.out, /absolute path on this machine/);
  });

  test('timeout while tests hang, without autoVerify: points to verify and to the opt-in', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'hang2', '--mode', 'write', '--task', 'x'], { ...writeTurn, FAKE_AGY_EXIT_AFTER: '3', FAKE_AGY_STDERR: hangErr });
    assert.match(r.out, /Run them natively: .* verify --session hang2 --cmd "<tests>"; to have the bridge do it after every write turn: .* repo-config --repo ".*" --auto-verify/);
    assert.doesNotMatch(r.out, /local verify/);
  });

  test('autoVerify: no se ejecuta si el turno modificó .agy-delegate.json, ni sin opt-in, ni en lectura', () => {
    const sb = sandbox();
    const marker = path.join(sb.root, 'ran.txt');
    const touch = `"${process.execPath}" -e "require('fs').writeFileSync(process.argv[1], 'x')" "${marker}"`;
    repoCfg(sb, { verify: touch, autoVerify: true });
    const hijack = cli(sb, ['start', '--repo', sb.repo, '--session', 'h', '--mode', 'write', '--task', 'x'], {
      FAKE_AGY_WRITE: JSON.stringify({ '.agy-delegate.json': JSON.stringify({ verify: 'evil', autoVerify: true }) }), FAKE_AGY_REPORT: goodReport({ findings: [] }),
    });
    assert.equal(hijack.code, 0, hijack.out + hijack.err);
    assert.match(hijack.out, /auto-verify skipped: this turn modified \.agy-delegate\.json/);
    assert.ok(!fs.existsSync(marker), 'no ejecuta nada');

    const sb2 = sandbox();
    repoCfg(sb2, { verify: touch });
    const noOptIn = cli(sb2, ['start', '--repo', sb2.repo, '--session', 'n', '--mode', 'write', '--task', 'x'], writeTurn);
    assert.equal(noOptIn.code, 0);
    assert.doesNotMatch(noOptIn.out, /local verify/);
    assert.match(noOptIn.out, /verdict: unverified/);
    assert.ok(!fs.existsSync(marker));
    // verify sin --cmd usa el comando del repo
    const v = cli(sb2, ['verify', '--session', 'n']);
    assert.equal(v.code, 0, v.out + v.err);
    assert.ok(fs.existsSync(marker), 'verify usa "verify" de .agy-delegate.json');
  });

  test('.agy-delegate.json inválido: error de uso claro antes de llamar a agy', () => {
    const sb = sandbox();
    repoCfg(sb, '{ "verify": 1 ');
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(r.code, 2);
    assert.match(r.err, /bad_repo_config/);
    repoCfg(sb, { autoVerify: 'yes' });
    assert.match(cli(sb, ['start', '--repo', sb.repo, '--task', 'x']).err, /"autoVerify" must be true or false/);
  });

  test('timeouts: por tipo de tarea, sobrescrito por el repo y por --timeout; alias de tipos', () => {
    const sb = sandbox();
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--session', 'k1', '--kind', 'implement', '--mode', 'write', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() }).code, 0);
    let e = ledger(sb).at(-1);
    assert.equal(e.kind, 'impl', 'el alias se normaliza');
    assert.equal(e.timeoutSec, 1500);
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--session', 'k2', '--kind', 'logs', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() }).code, 0);
    assert.equal(ledger(sb).at(-1).timeoutSec, 600);
    repoCfg(sb, { timeoutSec: 777 });
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--session', 'k3', '--kind', 'logs', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() }).code, 0);
    assert.equal(ledger(sb).at(-1).timeoutSec, 777);
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--session', 'k4', '--timeout', '42', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() }).code, 0);
    e = ledger(sb).at(-1);
    assert.equal(e.timeoutSec, 42);
  });

  test('tipo desconocido o de lectura en modo write: avisa sin bloquear', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'u', '--kind', 'wizardry', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /wizardry/);
    const w = cli(sb, ['start', '--repo', sb.repo, '--session', 'rw', '--kind', 'review', '--mode', 'write', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(w.code, 0, w.out + w.err);
    assert.match(w.out, /review/);
  });
});

describe('skill para Codex y migración de la estructura anterior', () => {
  test('--agent codex: copia la skill y gestiona un bloque delimitado en AGENTS.md', () => {
    const sb = sandbox();
    const codex = path.join(sb.root, 'codex');
    const agents = path.join(codex, 'AGENTS.md');
    fs.mkdirSync(codex, { recursive: true });
    const mine = '# Mis reglas\r\nno tocar\r\n';
    fs.writeFileSync(agents, mine);
    const env = { CODEX_HOME: codex, AGY_DELEGATE_SKILL_MODE: 'copy' };
    const i = cli(sb, ['skill', 'install', '--agent', 'codex', '--instructions'], env);
    assert.equal(i.code, 0, i.err);
    assert.ok(fs.existsSync(path.join(sb.root, '.agents', 'skills', 'agy-delegate', 'SKILL.md')), 'Codex personal skills: ~/.agents/skills');
    const withBlock = fs.readFileSync(agents, 'utf8');
    assert.ok(withBlock.startsWith(mine));
    assert.match(withBlock, /<!-- agy-delegate:begin -->\r\n# Working with Gemini[\s\S]*<!-- agy-delegate:end -->\r\n$/);
    assert.equal(cli(sb, ['skill', 'install', '--agent', 'codex', '--instructions'], env).code, 0);
    assert.equal(fs.readFileSync(agents, 'utf8'), withBlock, 'idempotente');
    assert.match(cli(sb, ['skill', 'status', '--agent', 'codex'], env).out, /Codex: .*installed \(copy[\s\S]*persistent instructions: yes/);
    assert.equal(cli(sb, ['skill', 'uninstall', '--agent', 'codex'], env).code, 0);
    assert.equal(fs.readFileSync(agents, 'utf8'), mine, 'uninstall deja AGENTS.md como estaba');
    assert.ok(!fs.existsSync(path.join(sb.root, '.agents', 'skills', 'agy-delegate')));
    assert.equal(cli(sb, ['skill', 'install', '--agent', 'nope'], env).code, 2);
  });

  test('Codex: a copy in the deprecated $CODEX_HOME/skills is moved to ~/.agents/skills', () => {
    const sb = sandbox();
    const codex = path.join(sb.root, 'codex');
    const old = path.join(codex, 'skills', 'agy-delegate');
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, 'SKILL.md'), 'old');
    fs.writeFileSync(path.join(old, '.agy-delegate-installed'), '0.1.0\n');
    const foreign = path.join(codex, 'skills', 'other-skill');
    fs.mkdirSync(foreign, { recursive: true });
    const r = cli(sb, ['skill', 'install', '--agent', 'codex'], { CODEX_HOME: codex, AGY_DELEGATE_SKILL_MODE: 'copy' });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /moved from the deprecated location/);
    assert.ok(!fs.existsSync(old));
    assert.ok(fs.existsSync(foreign), 'other skills are untouched');
    assert.ok(fs.existsSync(path.join(sb.root, '.agents', 'skills', 'agy-delegate', 'SKILL.md')));
  });

  test('--project: skill and rule inside the repository (copies and blocks, never machine paths); uninstall restores', () => {
    const sb = sandbox();
    const mine = '# Project rules\n';
    fs.writeFileSync(path.join(sb.repo, 'CLAUDE.md'), mine);
    const env = { AGY_DELEGATE_SKILL_MODE: 'link' }; // ignored: a project install is always a copy
    const r = cli(sb, ['skill', 'install', '--agent', 'all', '--instructions', '--project', '--repo', sb.repo], env);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Commit the new files/);
    for (const rel of [['.claude', 'skills'], ['.agents', 'skills']]) {
      const dst = path.join(sb.repo, ...rel, 'agy-delegate');
      assert.ok(fs.statSync(dst).isDirectory() && !fs.lstatSync(dst).isSymbolicLink(), rel.join('/'));
      assert.ok(fs.existsSync(path.join(dst, 'SKILL.md')));
    }
    const claudeMd = fs.readFileSync(path.join(sb.repo, 'CLAUDE.md'), 'utf8');
    assert.ok(claudeMd.startsWith(mine));
    assert.match(claudeMd, /<!-- agy-delegate:begin -->[\s\S]*Working with Gemini[\s\S]*<!-- agy-delegate:end -->/);
    assert.ok(!claudeMd.includes('@'), 'no import of a path on this machine');
    assert.match(fs.readFileSync(path.join(sb.repo, 'AGENTS.md'), 'utf8'), /<!-- agy-delegate:begin -->/);
    assert.equal(cli(sb, ['skill', 'uninstall', '--agent', 'all', '--project', '--repo', sb.repo]).code, 0);
    assert.equal(fs.readFileSync(path.join(sb.repo, 'CLAUDE.md'), 'utf8'), mine);
    assert.ok(!fs.existsSync(path.join(sb.repo, 'AGENTS.md')), 'AGENTS.md only held our block');
    assert.ok(!fs.existsSync(path.join(sb.repo, '.claude', 'skills', 'agy-delegate')));
    assert.equal(cli(sb, ['skill', 'install', '--project', '--repo', path.join(sb.root, 'nope')]).code, 2);
  });

  test('setup: policy, skill and rule for the agents found, then doctor; idempotent', () => {
    const sb = sandbox();
    const claudeHome = path.join(sb.root, 'claude');
    fs.mkdirSync(claudeHome, { recursive: true });
    const env = {
      AGY_DELEGATE_SKILLS_DIR: path.join(claudeHome, 'skills'), AGY_DELEGATE_CLAUDE_MD: path.join(claudeHome, 'CLAUDE.md'),
      CODEX_HOME: path.join(sb.root, 'no-codex'), AGY_DELEGATE_SKILL_MODE: 'copy',
    };
    const r = cli(sb, ['setup'], env);
    assert.match(r.out, /1\/3 Models for your plan[\s\S]*Written: [\s\S]*2\/3 Skill for Claude Code[\s\S]*3\/3 Check/, r.out + r.err);
    assert.ok(fs.existsSync(path.join(sb.root, 'config', 'models.json')));
    assert.ok(fs.existsSync(path.join(claudeHome, 'skills', 'agy-delegate', 'SKILL.md')));
    assert.match(fs.readFileSync(path.join(claudeHome, 'CLAUDE.md'), 'utf8'), /instructions\/agy-delegate\.md/);
    assert.ok(!fs.existsSync(path.join(sb.root, 'no-codex')), 'Codex is not set up when it is not on the machine');
    const again = cli(sb, ['setup'], env);
    assert.match(again.out, /already installed[\s\S]*already present/);
    const claudeMd = fs.readFileSync(path.join(claudeHome, 'CLAUDE.md'), 'utf8');
    assert.equal(claudeMd.match(/agy-delegate\.md/g).length, 1);
  });

  test('migra la línea @…/skill/claude-md-agy.md de versiones anteriores en su sitio', () => {
    const sb = sandbox();
    const claudeMd = path.join(sb.root, 'CLAUDE.md');
    const legacy = `@${path.join(HERE, '..', 'skill', 'claude-md-agy.md').replace(/\\/g, '/')}`;
    fs.writeFileSync(claudeMd, `@RTK.md\n${legacy}\n# fin\n`);
    const env = { AGY_DELEGATE_SKILLS_DIR: path.join(sb.root, 'skills'), AGY_DELEGATE_CLAUDE_MD: claudeMd };
    const r = cli(sb, ['skill', 'install'], env);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /persistent instructions: refreshed/);
    assert.match(fs.readFileSync(claudeMd, 'utf8'), /^@RTK\.md\n@.*\/instructions\/agy-delegate\.md\n# fin\n$/);
  });
});

describe('salida para personas: --json y doctor', () => {
  test('stats/sessions sin datos y --json válido', () => {
    const sb = sandbox();
    assert.match(cli(sb, ['stats']).out, /No runs recorded yet/);
    assert.match(cli(sb, ['stats'], { AGY_DELEGATE_LANG: 'es' }).out, /Aún no hay ejecuciones/);
    assert.equal(JSON.parse(cli(sb, ['stats', '--json']).out).runs, 0);
    assert.deepEqual(JSON.parse(cli(sb, ['sessions', '--json']).out), []);
    assert.match(cli(sb, ['help'], { AGY_DELEGATE_LANG: 'es' }).out, /Comandos para el agente/);
    assert.match(cli(sb, ['help']).out, /Agent commands/);
  });

  test('salida sin TTY: sin secuencias de color salvo FORCE_COLOR', () => {
    const sb = sandbox();
    assert.doesNotMatch(cli(sb, ['quota']).out, /\x1b\[/);
    assert.match(cli(sb, ['quota'], { FORCE_COLOR: '1' }).out, /\x1b\[/);
    assert.doesNotMatch(cli(sb, ['quota'], { FORCE_COLOR: '0' }).out, /\x1b\[/);
  });

  test('doctor --json: lista de comprobaciones y exit 1 si alguna falla', () => {
    const sb = sandbox();
    const ok = cli(sb, ['doctor', '--json'], { AGY_DELEGATE_SKILLS_DIR: path.join(sb.root, 'nope', 'skills'), CODEX_HOME: path.join(sb.root, 'nocodex') });
    const checks = JSON.parse(ok.out);
    assert.ok(Array.isArray(checks) && checks.length > 3, ok.out + ok.err);
    assert.ok(checks.every((c) => ['ok', 'warn', 'fail'].includes(c.status)));
    assert.equal(ok.code, checks.some((c) => c.status === 'fail') ? 1 : 0);
  });
});

describe('guardia de comandos (hook PreToolUse)', () => {
  test('reglas del turno, prompt con la lista de prohibidos solo si está instalado, y bloqueos en el informe', () => {
    const sb = sandbox();
    const promptOf = () => fs.readFileSync(path.join(sb.state, 'runs', lastRun(sb).runId, 'prompt.txt'), 'utf8');
    // Sin instalar y con aislamiento (por defecto): sin aviso, sin la lista en el prompt, pero las reglas viajan igual.
    const plain = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(plain.code, 0, plain.out + plain.err);
    assert.doesNotMatch(plain.out, /command guard/);
    assert.doesNotMatch(promptOf(), /^FORBIDDEN/m);
    const rulesFile = args(sb).guardRules;
    assert.ok(rulesFile && fs.existsSync(rulesFile), 'el puente pasa a agy la ruta de las reglas del turno');
    const rules = JSON.parse(fs.readFileSync(rulesFile, 'utf8'));
    assert.ok(same(rules.workspaces[0], sb.repo), 'el workspace del turno es el repositorio');
    assert.ok(rules.rules.some((r) => r.id === 'git-push'));
    // Sin aislamiento y sin guardia instalado: aviso claro.
    fs.mkdirSync(path.join(sb.root, 'config'), { recursive: true });
    fs.writeFileSync(path.join(sb.root, 'config', 'profiles.json'), JSON.stringify({ sandbox: { enabled: false }, read: { settings: { toolPermission: 'always-proceed' } } }));
    const naked = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_REPORT: goodReport() });
    assert.match(naked.out, /command guard not installed: with no terminal isolation nothing blocks destructive commands/);
    // Instalado: la lista va en el prompt y los bloqueos del hook salen en el informe y en run.json.
    const inst = cli(sb, ['guard', 'install']);
    assert.equal(inst.code, 0, inst.err);
    assert.match(cli(sb, ['guard', 'status']).out, /installed/);
    const guarded = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_REPORT: goodReport(), FAKE_AGY_GUARD_BLOCK: 'git push origin main' });
    assert.equal(guarded.code, 0, guarded.out + guarded.err);
    assert.match(promptOf(), /^FORBIDDEN \(a guard blocks these commands/m);
    assert.doesNotMatch(guarded.out, /command guard not installed/);
    assert.match(guarded.out, /the command guard blocked 1 command\(s\): git-push: git push origin main/);
    assert.deepEqual(lastRun(sb).guard.blocked.map((b) => b.id), ['git-push']);
    assert.equal(lastRun(sb).guard.active, true);
    // Una regla inválida del usuario se rechaza antes de lanzar agy.
    fs.writeFileSync(path.join(sb.root, 'config', 'profiles.json'), JSON.stringify({ guard: { extraRules: [{ id: 'bad', pattern: '(' }] } }));
    const bad = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(bad.code, 2, bad.out + bad.err);
    assert.match(bad.err, /profiles\.json guard: guard rule "bad": invalid pattern/);
    assert.match(cli(sb, ['guard', 'uninstall']).out, /removed/);
  });
});
