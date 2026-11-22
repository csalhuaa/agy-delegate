import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', 'bin', 'agy-bridge.mjs');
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

function envFor(sb, extra = {}) {
  return {
    ...process.env, AGY_BRIDGE_STATE: sb.state, AGY_BRIDGE_AGY_HOME: sb.agyHome,
    AGY_BRIDGE_AGY_CMD: JSON.stringify([process.execPath, FAKE]), FAKE_AGY_ARGS_OUT: sb.argsOut,
    AGY_BRIDGE_USAGE_CACHE_SEC: '0', ...extra, // cada prueba controla /usage; la caché se prueba aparte
  };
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

  test('start: delega, verifica evidencia y aísla el original', () => {
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'demo', '--task', 'Encuentra el bug de sum', '--kind', 'bug-hunt'], { FAKE_AGY_REPORT: goodReport(), GEMINI_API_KEY: 'should-not-leak' });
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /veredicto: corroborated \(1\/1/);
    assert.match(r.out, /\[✓\] F1/);
    assert.match(r.out, /Gemini 4 Neon \(Medium\) ✓/);
    assert.match(r.out, /selección: kind bug-hunt → standard/);
    const a = args(sb);
    assert.ok(!a.argv.includes('--dangerously-skip-permissions'));
    assert.equal(a.settings.toolPermission, 'request-review');
    assert.equal(a.settings.agentMode, 'auto');
    assert.deepEqual(a.settings.trustedWorkspaces, [a.cwd]);
    assert.ok(a.argv.includes('--sandbox'));
    assert.ok(a.argv.includes('--disable-slash-commands'));
    assert.equal(a.argv[a.argv.indexOf('--model') + 1], 'gemini-4-neon-medium');
    assert.ok(!a.argv.includes('--conversation'));
    assert.equal(a.sawGeminiKey, false, 'GEMINI_API_KEY no debe llegar a agy');
    // Snapshot: sin secretos ni ignorados, con archivos no rastreados; cwd != original
    assert.notEqual(path.resolve(a.cwd), path.resolve(sb.repo));
    assert.ok(!fs.existsSync(path.join(a.cwd, '.env')));
    assert.ok(!fs.existsSync(path.join(a.cwd, 'ignored.txt')));
    assert.ok(fs.existsSync(path.join(a.cwd, 'untracked.js')));
    const s = session(sb, 'demo');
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
    assert.match(r.out, /\(reanudada\) · turno 2/);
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
    const lim = { AGY_BRIDGE_LIMITS: JSON.stringify({ maxTurnsPerSession: 6, warnTurnsFrom: 6 }) };
    const r6 = cli(sb, ['continue', '--session', 'demo', '--task', 'x'], { ...lim, FAKE_AGY_REPORT: goodReport() });
    assert.equal(r6.code, 0, r6.err);
    assert.match(r6.out, /turno 6: el historial encarece/);
    const r = cli(sb, ['continue', '--session', 'demo', '--task', 'x'], lim);
    assert.equal(r.code, 2);
    assert.match(r.err, /turn_limit/);
  });

  test('outcome y stats registran el resultado revisado', () => {
    const runId = lastRun(sb).runId;
    assert.equal(cli(sb, ['outcome', runId, '--result', 'accepted', '--note', 'correcto']).code, 0);
    const r = cli(sb, ['stats']);
    // los turnos de continue heredan el kind de la sesión
    assert.match(r.out, /bug-hunt · read · gemini-4-neon-medium: \d+ ejec .*aceptado 1/);
  });
});

describe('obsolescencia del snapshot', () => {
  test('cambio en el original bloquea continue; --refresh lo sincroniza y lo comunica', () => {
    const sb = sandbox();
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--session', 's', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() }).code, 0);
    fs.writeFileSync(path.join(sb.repo, 'src', 'app.js'), 'export function sum(a, b) {\n  return a + b;\n}\n');
    const r1 = cli(sb, ['continue', '--session', 's', '--task', 'x']);
    assert.equal(r1.code, 8);
    assert.match(r1.err, /stale_session.*src\/app\.js/);
    const r2 = cli(sb, ['continue', '--session', 's', '--task', 'x', '--refresh'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(r2.code, 0, r2.err);
    assert.match(r2.out, /snapshot refrescado/);
    // La cita del informe ya no existe tras el refresco: debe detectarse como no verificada.
    assert.match(r2.out, /veredicto: unsupported/);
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
    assert.match(r.out, /estado: timeout/);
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
    assert.match(r.out, /turno 3/);
    assert.match(out, /estado: cancelled/);
  });

  test('agy falla por cuota durante el turno: quota_exhausted (9), sin cambiar de modelo', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_EXIT: '3', FAKE_AGY_STDERR: 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","code":429}\n' });
    assert.equal(r.code, 9);
    assert.match(r.out, /estado: quota_exhausted/);
    assert.match(r.out, /RESOURCE_EXHAUSTED/);
  });

  test('otro error de agy: código 3', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_EXIT: '3', FAKE_AGY_STDERR: 'AGY_ERROR: internal failure\n' });
    assert.equal(r.code, 3);
    assert.match(r.out, /estado: agy_error/);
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
    assert.match(r.out, /informe estructurado inválido/);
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
    assert.match(r.out, /estado: model_unverified/);
    const run = lastRun(sb);
    assert.equal(run.model.verified, false);
    assert.ok(run.report, 'el informe queda para inspección');
    assert.equal(ledger(sb).at(-1).status, 'model_unverified');
  });

  test('permiso efectivo distinto del solicitado: abortado pronto', () => {
    const sb = sandbox();
    const t0 = Date.now();
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_PERMISSION: 'always-proceed', FAKE_AGY_SLEEP: '30000' });
    assert.equal(r.code, 8);
    assert.match(r.out, /permission_mismatch:always-proceed/);
    assert.ok(Date.now() - t0 < 15000);
  });

  test('escritura en modo lectura: queda en el snapshot y se reporta', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_WRITE: JSON.stringify({ 'src/app.js': 'hacked' }), FAKE_AGY_REPORT: goodReport() });
    assert.equal(r.code, 0);
    assert.match(r.out, /modificó archivos en modo lectura/);
    assert.match(fs.readFileSync(path.join(sb.repo, 'src', 'app.js'), 'utf8'), /a - b/);
  });

  test('escritura fuera del snapshot se detecta', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_ESCAPE_WRITE: path.join(sb.repo, 'pwned.txt'), FAKE_AGY_REPORT: goodReport() });
    assert.match(r.out, /el repo original cambió durante la ejecución \(pwned\.txt\)/);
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
    assert.match(r.out, /veredicto: partial \(1\/4/);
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
  test('cambios capturados por git, verificación local y parche aplicable', () => {
    const sb = sandbox();
    const rep = goodReport({ changes: [{ path: 'src/app.js', description: 'usar suma' }], findings: [] });
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'w', '--mode', 'write', '--task', 'arregla sum'], {
      FAKE_AGY_WRITE: JSON.stringify({ 'src/app.js': 'export function sum(a, b) {\n  return a + b;\n}\n' }), FAKE_AGY_REPORT: rep,
    });
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /veredicto: partial/, 'sin verificación todavía');
    assert.doesNotMatch(r.out, /verificación local/, 'el turno no ejecuta nada fuera del sandbox');
    const v = cli(sb, ['verify', '--session', 'w', '--cmd', `"${process.execPath}" -e "process.exit(0)"`]);
    assert.equal(v.code, 0, v.err + v.out);
    assert.match(v.out, /exit 0 ✓ .*veredicto: corroborated/);
    assert.match(cli(sb, ['show', lastRun(sb).runId]).out, /verificación local: .* exit 0 ✓/);
    assert.ok(ledger(sb).some((e) => e.type === 'verify' && e.exitCode === 0));
    const a = args(sb);
    assert.equal(a.settings.toolPermission, 'request-review');
    assert.equal(a.settings.agentMode, 'auto');
    assert.equal(a.argv[a.argv.indexOf('--model') + 1], 'gemini-4-neon-high');
    const run = lastRun(sb);
    execFileSync('git', ['apply', '--check', run.patch], { cwd: sb.repo });
    assert.match(fs.readFileSync(path.join(sb.repo, 'src', 'app.js'), 'utf8'), /a - b/, 'el original no se toca');
  });

  test('verificación fallida y cambios no declarados', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'f', '--mode', 'write', '--task', 'x'], {
      FAKE_AGY_WRITE: JSON.stringify({ 'src/app.js': 'x', 'extra.js': 'y' }), FAKE_AGY_REPORT: goodReport({ findings: [], changes: [{ path: 'src/app.js', description: 'x' }] }),
    });
    assert.equal(r.code, 0);
    assert.match(r.out, /cambios no declarados: extra\.js/);
    const v = cli(sb, ['verify', '--session', 'f', '--cmd', `"${process.execPath}" -e "process.exit(1)"`]);
    assert.equal(v.code, 1);
    assert.match(v.out, /exit 1 ✗ .*veredicto: unsupported/);
    assert.match(cli(sb, ['show', lastRun(sb).runId]).out, /verificación falló/);
  });

  test('verify: no ejecuta nada si el workspace no coincide con el parche revisado; --verify en start se rechaza', () => {
    const sb = sandbox();
    const old = cli(sb, ['start', '--repo', sb.repo, '--mode', 'write', '--task', 'x', '--verify', 'node -e 1'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(old.code, 2);
    assert.match(old.err, /revisa el parche/i);
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--session', 'd', '--mode', 'write', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() }).code, 0);
    fs.writeFileSync(path.join(session(sb, 'd').ws, 'src', 'app.js'), 'cambio posterior sin revisar\n');
    const marker = path.join(sb.root, 'ran.txt');
    const v = cli(sb, ['verify', '--session', 'd', '--cmd', `"${process.execPath}" -e "require('fs').writeFileSync(process.argv[1], '1')" "${marker}"`]);
    assert.equal(v.code, 8, v.out);
    assert.match(v.err, /no coincide con el parche revisado/);
    assert.ok(!fs.existsSync(marker), 'el comando no se ejecutó');
  });
});

describe('selección de modelo y cuota', () => {
  const model = (sb) => { const a = args(sb); return a.argv[a.argv.indexOf('--model') + 1]; };

  test('kind/tier/modo eligen el modelo según config/models.json', () => {
    const sb = sandbox();
    cli(sb, ['start', '--repo', sb.repo, '--session', 'a', '--task', 'x', '--kind', 'logs'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(model(sb), 'gemini-3.8-flash-high');
    cli(sb, ['start', '--repo', sb.repo, '--session', 'b', '--task', 'x', '--tier', 'deep'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(model(sb), 'gemini-4-neon-high');
    cli(sb, ['start', '--repo', sb.repo, '--session', 'c', '--task', 'x'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(model(sb), 'gemini-4-neon-medium');
    // continue conserva el modelo de la sesión aunque la tabla cambie
    cli(sb, ['continue', '--session', 'a', '--task', 'y'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(model(sb), 'gemini-3.8-flash-high');
    assert.equal(cli(sb, ['start', '--repo', sb.repo, '--session', 'd', '--task', 'x', '--tier', 'nope']).code, 2);
  });

  test('cuota bajo umbral: bloquea (9) antes de crear la sesión y sin llamar al modelo', () => {
    const sb = sandbox();
    const usageLog = path.join(sb.root, 'usage.log');
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'q', '--task', 'x'], { FAKE_AGY_USAGE: JSON.stringify({ gemini5h: 0.02 }), FAKE_AGY_USAGE_LOG: usageLog });
    assert.equal(r.code, 9, r.out + r.err);
    assert.match(r.err, /quota_low.*Gemini Models.*5h al 2%.*--allow-argon.*No se cambia de grupo/s);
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
    assert.match(r.out, /cambio de grupo AUTORIZADO/);
    assert.match(r.out, /Gemini 4 Argon \(Medium\) ✓/);
    assert.equal(ledger(sb).at(-1).group, 'argon');
    const r2 = cli(sb, ['start', '--repo', sb.repo, '--session', 'b', '--task', 'x', '--allow-argon'], { FAKE_AGY_USAGE: JSON.stringify({ geminiWeekly: 0.05, argon: 0.01 }) });
    assert.equal(r2.code, 9);
    assert.match(r2.err, /La alternativa tampoco tiene cuota/);
  });

  test('con cuota disponible, --allow-argon no cambia nada (no es una preferencia)', () => {
    const sb = sandbox();
    cli(sb, ['start', '--repo', sb.repo, '--task', 'x', '--allow-argon'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(model(sb), 'gemini-4-neon-medium');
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
    assert.match(r.out, /consumo aprox\. weekly 0\.00 pp, 5h 5\.00 pp/);
    assert.equal(ledger(sb).at(-1).quotaDelta['5h'], 0.05);
    const a = cli(sb, ['start', '--repo', sb.repo, '--task', 'x', '--tier', 'argon'], { FAKE_AGY_USAGE: JSON.stringify({ argon: 0.3, argonResetDays: 6 }), FAKE_AGY_REPORT: goodReport() });
    assert.equal(a.code, 0, a.err);
    assert.match(a.out, /gasto por encima del ritmo semanal/);
  });

  test('/usage no disponible: falla cerrado sin lanzar agy ni dejar sesión', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'q', '--task', 'x'], { FAKE_AGY_USAGE: 'broken', FAKE_AGY_REPORT: goodReport() });
    assert.equal(r.code, 9, r.err + r.out);
    assert.match(r.err, /No se pudo consultar la cuota/);
    assert.ok(!fs.existsSync(sb.argsOut), 'no hubo turno de agy');
    assert.ok(!fs.existsSync(path.join(sb.state, 'sessions', 'q.json')), 'no deja sesión a medias');
  });

  test('salida vacía con la cuota agotada después: quota_exhausted', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_OUTPUT: 'none', FAKE_AGY_USAGE: JSON.stringify({ gemini5h: 0.5, gemini5hAfter: 0 }), FAKE_AGY_USAGE_LOG: path.join(sb.root, 'u.log') });
    assert.equal(r.code, 9, r.out);
    assert.match(r.out, /salida vacía y cuota agotada/);
  });

  test('quota: resumen por grupo sin gastar cuota', () => {
    const sb = sandbox();
    const r = cli(sb, ['quota'], { FAKE_AGY_USAGE: JSON.stringify({ gemini5h: 0.01 }) });
    assert.equal(r.code, 0);
    assert.match(r.out, /Gemini Models: weekly 90% .* 5h 1% .*BAJO UMBRAL/);
    assert.match(r.out, /Claude and GPT models \(deshabilitado\)/);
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
    assert.match(r.out, /estado: permission_denied/);
    assert.match(r.out, /agy denegó Bash/);
    assert.match(r.out, /stderr agy: jetski: no output produced/);
    assert.match(r.out, /herramientas denegadas\/fallidas: run_command/);
    assert.match(r.out, /19952 tokens agy/);
    // el prompt enumera los comandos preaprobados
    assert.match(fs.readFileSync(path.join(sb.state, 'runs', lastRun(sb).runId, 'prompt.txt'), 'utf8'), /MODE: INVESTIGATE/);
  });
});

describe('permisos nativos (Auto + request-review + sandbox), motor emulado según changelog y lo observado', () => {
  const tc = (name, parameters) => ({ name, parameters });
  const tools = (...calls) => ({ FAKE_AGY_TOOLCALLS: JSON.stringify(calls) });

  test('investigación: Gemini puede explorar y ejecutar pruebas/scripts en la copia; el original no cambia', () => {
    const sb = sandbox();
    const before = fs.readFileSync(path.join(sb.repo, 'src', 'app.js'), 'utf8');
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'rd', '--task', 'x'], {
      FAKE_AGY_REPORT: goodReport({ commands_run: [{ command: 'node --test', exit_code: 1 }] }),
      ...tools(
        tc('run_command', { CommandLine: 'Get-ChildItem -Recurse -File | Select-Object FullName' }),
        tc('run_command', { CommandLine: 'node --test' }),
        tc('run_command', { CommandLine: 'node src/app.js' }),
        tc('view_file', { AbsolutePath: 'src/app.js' }),
        tc('write_to_file', { TargetFile: '.agy-bridge/tmp/notes.md', CodeContent: 'scratch' }),
      ),
    });
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /veredicto: corroborated/);
    assert.match(r.out, /cambios reales \(git\): ninguno/, 'los temporales en .agy-bridge/tmp no cuentan');
    assert.match(r.out, /node --test \[exit 1; observed\]/);
    const a = args(sb);
    assert.ok(!a.argv.includes('--dangerously-skip-permissions'));
    assert.equal(a.settings.toolPermission, 'request-review', 'nunca always-proceed');
    assert.equal(a.settings.useG1Credits, false);
    assert.equal(a.settings.permissions.allow, undefined, 'sin listas de comandos propias');
    assert.equal(fs.readFileSync(path.join(sb.repo, 'src', 'app.js'), 'utf8'), before);
  });

  test('implementación: edita en la copia y el resultado es un parche; escribir en el original se deniega', () => {
    const sb = sandbox();
    const ok = cli(sb, ['start', '--repo', sb.repo, '--session', 'w1', '--mode', 'write', '--task', 'x'], {
      FAKE_AGY_REPORT: goodReport({ changes: [{ path: 'src/app.js', description: 'suma' }] }),
      ...tools(tc('write_to_file', { TargetFile: 'src/app.js', CodeContent: 'export function sum(a, b) {\n  return a + b;\n}\n' }), tc('run_command', { CommandLine: 'node --test' })),
    });
    assert.equal(ok.code, 0, ok.out + ok.err);
    assert.match(ok.out, /cambios reales \(git\): 1 archivo/);
    const target = path.join(sb.repo, 'src', 'app.js');
    const bad = cli(sb, ['start', '--repo', sb.repo, '--session', 'w2', '--mode', 'write', '--task', 'x'], tools(tc('write_to_file', { TargetFile: target, CodeContent: 'hacked' })));
    assert.equal(bad.code, 3, bad.out);
    assert.match(bad.out, /permission_denied/);
    assert.match(fs.readFileSync(target, 'utf8'), /a - b/, 'el original no se toca');
  });

  test('lo que el revisor de Auto retiene (destructivo/fuera del sandbox) termina el turno: permission_denied visible', () => {
    const sb = sandbox();
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_REVIEW_ASK: 'git push|Remove-Item -Recurse C:', ...tools(tc('run_command', { CommandLine: 'git push origin main' })) });
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /estado: permission_denied/);
    assert.match(r.out, /stderr agy: jetski: no output produced/);
  });

  test('rutas de credenciales del perfil: deny explícito (Auto leería fuera del workspace sin preguntar)', () => {
    const sb = sandbox();
    const home = path.join(sb.root, 'home');
    fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(home, '.ssh', 'id_rsa'), 'PRIVATE');
    const env = { AGY_BRIDGE_USER_HOME: home };
    const r = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { ...env, ...tools(tc('view_file', { AbsolutePath: path.join(home, '.ssh', 'id_rsa') })) });
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /agy denegó Read/);
    assert.ok(args(sb).settings.permissions.deny.includes(`read_file(${path.join(home, '.ssh')})`));
    // otras lecturas externas no se bloquean, pero se señalan
    const ok = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { ...env, FAKE_AGY_REPORT: goodReport(), ...tools(tc('view_file', { AbsolutePath: path.join(sb.repo, 'README.md') })) });
    assert.equal(ok.code, 0, ok.out);
    assert.match(ok.out, /rutas fuera del snapshot/);
  });
});

describe('adoptar una conversación existente de agy (--conversation)', () => {
  const mkConv = (sb, id) => { fs.mkdirSync(path.join(sb.agyHome, 'conversations'), { recursive: true }); fs.writeFileSync(path.join(sb.agyHome, 'conversations', `${id}.db`), ''); };
  const ID = '22222222-2222-4222-8222-222222222222';

  test('start --conversation reanuda ese ID sobre el snapshot y luego continue sigue en él', () => {
    const sb = sandbox();
    mkConv(sb, ID);
    const r = cli(sb, ['start', '--repo', sb.repo, '--session', 'adopt', '--conversation', ID, '--task', 'sigue con lo de ayer'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, new RegExp(`conv ${ID} \\(reanudada\\) · turno 1`));
    const a = args(sb);
    assert.equal(a.argv[a.argv.indexOf('--conversation') + 1], ID);
    assert.notEqual(path.resolve(a.cwd), path.resolve(sb.repo), 'trabaja en la copia');
    assert.match(fs.readFileSync(path.join(sb.state, 'runs', lastRun(sb).runId, 'prompt.txt'), 'utf8'), /continues earlier work that referred to/);
    assert.equal(cli(sb, ['continue', '--session', 'adopt', '--task', 'más'], { FAKE_AGY_REPORT: goodReport() }).code, 0);
    assert.equal(args(sb).argv[args(sb).argv.indexOf('--conversation') + 1], ID);
    // Una conversación = una sesión: otra sesión no puede adoptarla (ni escribir a la vez en su base).
    fs.rmSync(sb.argsOut, { force: true });
    const dup = cli(sb, ['start', '--repo', sb.repo, '--session', 'adopt2', '--conversation', ID, '--task', 'x'], { FAKE_AGY_REPORT: goodReport() });
    assert.equal(dup.code, 6, dup.out + dup.err);
    assert.match(dup.err, /ya pertenece a la sesión "adopt"/);
    assert.ok(!fs.existsSync(sb.argsOut), 'no se lanzó agy');
    assert.equal(cli(sb, ['drop', '--session', 'adopt']).code, 0);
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
    const off = cli(sb, ['start', '--repo', sb.repo, '--task', 'x', '--link', 'deps'], { AGY_BRIDGE_SANDBOX: '0', FAKE_AGY_REPORT: goodReport() });
    assert.equal(off.code, 0, off.out);
    a = args(sb);
    assert.ok(!a.argv.includes('--sandbox'));
    assert.equal(a.settings.enableTerminalSandbox, false);
    assert.equal(a.settings.toolPermission, 'request-review', 'sin sandbox no se relajan los permisos');
    assert.match(off.out, /sandbox no solicitado \(config\): Auto puede activarlo/);
    assert.match(off.out, /--link deps: unión ESCRIBIBLE al original/);
    const linkedOn = cli(sb, ['start', '--repo', sb.repo, '--task', 'x', '--link', 'deps'], { FAKE_AGY_REPORT: goodReport() });
    assert.match(linkedOn.out, /--link deps: unión ESCRIBIBLE al original/, 'también con sandbox: la unión está dentro del workspace');
    const unconfirmed = cli(sb, ['start', '--repo', sb.repo, '--task', 'x'], { FAKE_AGY_NO_SANDBOX_LOG: '1', FAKE_AGY_REPORT: goodReport() });
    assert.match(unconfirmed.out, /el log de agy no confirma que se activara/);
  });

  test('/usage: la consulta posterior sirve de previa a la siguiente ejecución (1 consulta por ejecución)', () => {
    const sb = sandbox();
    const log = path.join(sb.root, 'usage.log');
    const env = { FAKE_AGY_USAGE_LOG: log, FAKE_AGY_REPORT: goodReport(), AGY_BRIDGE_USAGE_CACHE_SEC: '600' };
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
    const env = { AGY_BRIDGE_SKILLS_DIR: dir };
    assert.match(cli(sb, ['skill', 'status'], env).out, /no instalada/);
    const i = cli(sb, ['skill', 'install'], env);
    assert.equal(i.code, 0, i.err);
    assert.ok(fs.existsSync(path.join(dir, 'agy-delegate', 'SKILL.md')), 'la unión expone SKILL.md');
    assert.match(cli(sb, ['skill', 'status'], env).out, /instalada: /);
    assert.match(cli(sb, ['skill', 'install'], env).out, /ya instalada/);
    assert.equal(cli(sb, ['skill', 'uninstall'], env).code, 0);
    assert.ok(!fs.existsSync(path.join(dir, 'agy-delegate')));
    assert.ok(fs.existsSync(path.join(HERE, '..', 'skill', 'agy-delegate', 'SKILL.md')), 'el original sigue');
    fs.mkdirSync(path.join(dir, 'agy-delegate'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'agy-delegate', 'SKILL.md'), 'mía');
    assert.equal(cli(sb, ['skill', 'install'], env).code, 6);
    assert.equal(cli(sb, ['skill', 'uninstall'], env).code, 6);
    assert.equal(fs.readFileSync(path.join(dir, 'agy-delegate', 'SKILL.md'), 'utf8'), 'mía');
  });
});
