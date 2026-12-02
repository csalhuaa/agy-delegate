import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { parseAgyLog, parseStream, redact } from '../src/agy.mjs';
import { extractReport, verifyReport, renderCompact, checkEvidence } from '../src/report.mjs';
import { denyReason, fingerprint, diffFingerprints, git } from '../src/snapshot.mjs';
import { sanitizedEnv } from '../src/config.mjs';
import { outsideWorkspacePaths } from '../src/permissions.mjs';
import { treeSnapshot, treeDiffEntries, gitState, revertTurn, repoRoot, saveRevertData } from '../src/tree.mjs';
import { quotaCheck, quotaPace } from '../src/models.mjs';
import { median } from '../src/store.mjs';

// Repo git temporal con identidad local (no depende de la configuración global del usuario).
function tmpRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agyb-tree-'));
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g('init', '-q');
  const w = (p, s) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), s); };
  return { dir, g, w, state: () => [g('status', '--porcelain'), fs.readFileSync(path.join(dir, '.git', 'index')).toString('base64')] };
}

// Líneas copiadas de un log real de agy 1.5.14 (ejecución -p reanudando una conversación).
const REAL_LOG = String.raw`I1121 21:37:36.351725       1 server.go:315] Creating CLI server backend: product=antigravity workspaceDirs=[C:\Users\user\AppData\Local\Temp\agy-claude-smoke] appDataDir=C:\Users\user\.gemini\antigravity-cli languageServer=true codeAssist=true
I1121 21:37:36.391898       1 printmode.go:209] Print mode: starting (promptLength=82, model="gemini-3.8-flash-medium", conversationID="77e66f24-77f6-48c8-9c48-539519347ab3")
I1121 21:37:36.402124       1 cli_setting_manager.go:98] CLI settings initialized: permissions=<nil>, toolPermission=always-proceed
I1121 21:37:40.515982     693 model_config_manager.go:375] Propagating selected model override to backend: label="Gemini 3.8 Flash (Medium)"
I1121 21:37:40.562375       1 session.go:163] Print mode: resuming conversation 77e66f24-77f6-48c8-9c48-539519347ab3
I1121 21:37:40.572591       1 session.go:201] Print mode: conversation=77e66f24-77f6-48c8-9c48-539519347ab3, sending message
I1121 21:37:44.023643    2067 http_helpers.go:760] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse Trace: 0x243caf06a68f1598`;

test('parseAgyLog interpreta el log real de agy 1.5.14', () => {
  const p = parseAgyLog(REAL_LOG);
  assert.equal(p.toolPermission, 'always-proceed');
  assert.deepEqual(p.workspaceDirs, ['C:\\Users\\user\\AppData\\Local\\Temp\\agy-claude-smoke']);
  assert.equal(p.requestedModel, 'gemini-3.8-flash-medium');
  assert.equal(p.requestedConversation, '77e66f24-77f6-48c8-9c48-539519347ab3');
  assert.deepEqual(p.resumed, ['77e66f24-77f6-48c8-9c48-539519347ab3']);
  assert.deepEqual(p.sentTo, ['77e66f24-77f6-48c8-9c48-539519347ab3']);
  assert.deepEqual(p.modelLabels, ['Gemini 3.8 Flash (Medium)']);
  assert.equal(p.usedCodeAssist, true);
  assert.equal(p.usedGeminiApi, false);
});

test('extractReport acepta el formato JSON real (response como cadena JSON)', () => {
  // Forma real observada de --output-format json en agy 1.5.14.
  const real = { conversation_id: '534b4e9f-4e8f-41d3-8dfe-fcf97d020a4b', status: 'SUCCESS', response: '{"summary":"s","status":"completed","findings":[],"changes":[],"commands_run":[],"tests":[],"uncertainties":[]}', duration_seconds: 10.9, num_turns: 1, usage: { total_tokens: 23195 } };
  const { report, issues } = extractReport(real);
  assert.equal(report.summary, 's');
  assert.deepEqual(issues, []);
  assert.equal(extractReport({ ...real, response: 'texto libre' }).report, null);
  assert.equal(extractReport({ ...real, response: '```json\n{"summary":"x","status":"completed","findings":[],"changes":[],"commands_run":[],"tests":[],"uncertainties":[]}\n```' }).report.summary, 'x');
  assert.ok(extractReport({ ...real, response: '{"summary":"x"}' }).issues.includes('missing_findings'));
});

test('parseStream tolera líneas inválidas y deduplica tool calls por step', () => {
  const s = parseStream([
    '{"type":"init"}', 'basura', '{"type":"step_update","step_id":"a","tool_info":{"name":"run_command","parameters":{"CommandLine":"rg x"}}}',
    '{"type":"step_update","step_id":"a","tool_info":{"name":"run_command","parameters":{"CommandLine":"rg x"},"output":"done"}}',
    '{"type":"result","status":"SUCCESS","conversation_id":"c","response":"{}"}',
  ].join('\n'));
  assert.equal(s.parseErrors, 1);
  assert.equal(s.toolCalls.length, 1);
  assert.equal(s.toolCalls[0].output, 'done');
  assert.equal(s.result.conversation_id, 'c');
});

test('denyReason excluye secretos pero no ejemplos', () => {
  for (const p of ['.env', 'config/.env.local', 'keys/server.pem', '.ssh/id_rsa', 'gcp/service-account-prod.json', 'app/secrets.yaml', '.npmrc']) assert.equal(denyReason(p), 'sensitive', p);
  for (const p of ['.env.example', 'src/env.ts', 'README.md', 'src/keyboard.js']) assert.equal(denyReason(p), null, p);
  assert.equal(denyReason('docs/big', ['docs']), 'excluded');
});

test('sanitizedEnv elimina rutas de facturación por API y tokens', () => {
  const { env, removed } = sanitizedEnv({ PATH: 'x', GEMINI_API_KEY: 'k', GITHUB_TOKEN: 't', AWS_SECRET_ACCESS_KEY: 's', USERPROFILE: 'u', AGY_DELEGATE_STATE: 'st' });
  assert.deepEqual(Object.keys(env).sort(), ['AGY_DELEGATE_STATE', 'PATH', 'USERPROFILE']);
  assert.equal(removed.length, 3);
});

// Salida real de `agy -p "/usage" --output-format json` (agy 1.5.14, 2026-11-21), abreviada.
const REAL_USAGE = {"conversation_id":"","status":"SUCCESS","response":"…","duration_seconds":0,"num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0},"command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","window":"weekly","remaining_fraction":0.9983762502670288,"reset_time":"2026-11-29T02:36:01Z"},{"id":"gemini-5h","window":"5h","remaining_fraction":0.9943169355392456,"reset_time":"2026-11-22T07:36:01Z"}]},{"name":"Claude and GPT models","buckets":[{"id":"3p-weekly","window":"weekly","remaining_fraction":0.9995384216308594,"reset_time":"2026-11-25T00:20:16Z"},{"id":"3p-5h","window":"5h","remaining_fraction":1,"reset_time":"2026-11-22T09:36:01Z"}]},{"name":"Gemini 4 Argon","buckets":[{"id":"gemini-argon-wtu-weekly","window":"weekly","remaining_fraction":0.9679787755012512,"reset_time":"2026-11-29T04:33:33Z"}]}]}}};

test('queryUsage/quotaCheck interpretan la salida real de /usage; la política cubre todos los modelos', async () => {
  const { queryUsage, quotaCheck, labelFamily, selectModel } = await import('../src/models.mjs');
  const { loadConfig } = await import('../src/config.mjs');
  // Package policy only: the developer's own user config must not change the result.
  const policy = loadConfig({ AGY_DELEGATE_CONFIG: fs.mkdtempSync(path.join(os.tmpdir(), 'agyd-cfg-')) }).models;
  const u = queryUsage({ agyCmd: [process.execPath, '-e', `process.stdout.write(${JSON.stringify(JSON.stringify(REAL_USAGE))})`, '--'], env: process.env, cwd: process.cwd(), model: 'x' });
  assert.equal(u.ok, true, u.error);
  assert.equal(u.groups['Gemini 4 Argon'].weekly.remaining, 0.9679787755012512);
  const now = Date.parse('2026-11-22T04:36:00Z');
  for (const g of ['gemini', 'argon', 'thirdparty']) assert.equal(quotaCheck(policy, g, u, now).ok, true, g);
  // Un "/usage" tratado como prompt (gasta tokens) no se acepta como dato de cuota.
  const spent = { ...REAL_USAGE, command: undefined, usage: { total_tokens: 23000 } };
  assert.equal(queryUsage({ agyCmd: [process.execPath, '-e', `process.stdout.write(${JSON.stringify(JSON.stringify(spent))})`, '--'], env: process.env, cwd: process.cwd(), model: 'x' }).ok, false);
  // Todos los IDs reales de `agy models` (1.5.14) quedan clasificados.
  const ids = ['gemini-4-neon-xhigh', 'gemini-4-argon-low', 'gemini-4-hydrogen-low', 'gemini-3.8-flash-medium', 'claude-opus-5-5-low', 'claude-sonnet-5-5-high', 'gpt-oss-120b-medium'];
  const groups = ids.map((m) => { try { return selectModel(policy, { model: m }).group; } catch (e) { return e.code; } });
  assert.deepEqual(groups, ['gemini', 'argon', 'gemini', 'gemini', 'model_not_allowed', 'model_not_allowed', 'model_not_allowed']);
  assert.equal(labelFamily(policy, 'Gemini 4 Argon (Low)').group, 'argon');
  assert.equal(labelFamily(policy, 'Gemini 3.8 Flash (Medium)').group, 'gemini');
  for (const t of Object.values(policy.tiers)) assert.ok(selectModel(policy, { model: t.model }));
});

test('parseStream con la salida real de agy 1.5.14 (evento anidado, comando denegado)', async () => {
  const fs = await import('node:fs');
  const s = parseStream(fs.readFileSync(new URL('./fixtures/real-stream-denied-1.5.14.jsonl', import.meta.url), 'utf8'));
  assert.equal(s.parseErrors, 0);
  assert.equal(s.result.status, 'SUCCESS');
  assert.equal(s.result.response, '');
  assert.equal(s.result.conversation_id, '22222222-2222-4222-8222-222222222222');
  assert.deepEqual(s.result.denied_actions, [{ action: 'command', display_name: 'Bash' }]);
  assert.equal(s.result.usage.total_tokens, 19952);
  assert.deepEqual(s.toolCalls.map((c) => `${c.name}:${c.status}`), ['run_command:ERROR', 'read_file:DONE', 'read_file:DONE', 'read_file:DONE']);
  assert.match(s.toolCalls[0].error, /user denied permission/);
});

test('salida real exitosa (Auto, Neon): structured_output, herramientas y uso', async () => {
  const fs = await import('node:fs');
  const s = parseStream(fs.readFileSync(new URL('./fixtures/real-stream-auto-ok-1.5.14.jsonl', import.meta.url), 'utf8'));
  assert.equal(s.parseErrors, 0);
  assert.ok(s.result.structured_output && typeof s.result.structured_output === 'object', 'agy entrega el JSON en result.structured_output');
  const { report, issues } = extractReport(s.result);
  assert.deepEqual(issues, []);
  assert.equal(report.findings.length, 3);
  assert.equal(s.toolCalls.length, 9);
  assert.ok(s.toolCalls.every((c) => c.status === 'DONE'));
  assert.ok(s.toolCalls.some((c) => c.name === 'run_command' && /node --test/.test(c.params.CommandLine)));
  assert.equal(s.result.usage.total_tokens, 28226);
});

test('fingerprint detecta cambios de contenido con igual tamaño y mtime', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agyb-fp-'));
  // Fechas fijas en segundos enteros: con objetos Date, utimes pierde la fracción de ms en Windows.
  const T = 1_700_000_000;
  try {
    // Repo propio para aislar de .git/info/exclude del workspace padre (que ignora .agy-delegate/).
    git(dir, ['init', '-q']);
    const file = path.join(dir, 'app.js');
    fs.writeFileSync(file, 'export const f = (a, b) => a - b;\n');
    const big = path.join(dir, 'big.bin');
    const rawBig = Buffer.alloc(150 * 1024, 0x41);
    fs.writeFileSync(big, rawBig);
    fs.utimesSync(file, T, T);
    fs.utimesSync(big, T, T);

    const fp1 = fingerprint(dir);
    assert.match(fp1.entries['app.js'] ?? '', /^\d+:[0-9a-f]{64}$/);
    assert.match(fp1.entries['big.bin'] ?? '', /^\d+:[0-9a-f]{64}$/);
    const fp1Again = fingerprint(dir);
    assert.equal(fp1.hash, fp1Again.hash);
    assert.deepEqual(diffFingerprints(fp1, fp1Again).changed, []);

    // Cambiar contenido conservando tamaño y mtime exactos.
    const st = fs.statSync(file);
    fs.writeFileSync(file, 'export const f = (a, b) => a + b;\n');
    fs.utimesSync(file, T, T);
    const stAfter = fs.statSync(file);
    assert.equal(stAfter.size, st.size);
    assert.equal(Math.trunc(stAfter.mtimeMs), Math.trunc(st.mtimeMs));

    const fp2 = fingerprint(dir);
    assert.notEqual(fp2.hash, fp1.hash);
    assert.deepEqual(diffFingerprints(fp1, fp2).changed, ['app.js']);

    // Cambio en bloque posterior (> 64 KB) conservando tamaño y mtime.
    rawBig[120 * 1024] = 0x42;
    fs.writeFileSync(big, rawBig);
    fs.utimesSync(big, T, T);

    const fp3 = fingerprint(dir);
    assert.notEqual(fp3.hash, fp2.hash);
    assert.deepEqual(diffFingerprints(fp2, fp3).changed, ['big.bin']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseStream extrae exitCode real de run_command antes de recortar el output', () => {
  const realOk = parseStream(fs.readFileSync(new URL('./fixtures/real-stream-auto-ok-1.5.14.jsonl', import.meta.url), 'utf8'));
  const runs = realOk.toolCalls.filter((c) => c.name === 'run_command');
  assert.equal(runs.length, 2);
  assert.equal(runs[0].exitCode, 0);
  assert.equal(runs[1].exitCode, 1);
  assert.ok(realOk.toolCalls.filter((c) => c.name === 'read_file').every((c) => c.exitCode === null));

  const realDenied = parseStream(fs.readFileSync(new URL('./fixtures/real-stream-denied-1.5.14.jsonl', import.meta.url), 'utf8'));
  assert.equal(realDenied.toolCalls[0].exitCode, null);

  // El marcador puede quedar más allá del recorte de 600 caracteres y aun así debe extraerse;
  // una herramienta distinta de run_command no extrae exitCode.
  const longOutput = `${'x'.repeat(700)}\nCommand exited with code 2.\n`;
  const synthetic = parseStream([
    JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', tool_info: { name: 'run_command', parameters: { CommandLine: 'cmd' }, output: longOutput } } }),
    JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', tool_info: { name: 'read_file', parameters: { Path: 'a.txt' }, output: 'Command exited with code 0.' } } }),
  ].join('\n'));
  assert.equal(synthetic.toolCalls[0].exitCode, 2);
  assert.equal(synthetic.toolCalls[0].output.length, 601);
  assert.equal(synthetic.toolCalls[1].exitCode, null);
});

test('verifyReport distingue observed, exit_mismatch, started_only, failed_in_agy, not_observed, unknown y n/a', () => {
  const ws = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const baseReport = {
    summary: 'resumen',
    status: 'completed',
    findings: [{ claim: 'c', confidence: 'high', evidence: [{ path: 'src/agy.mjs', line: 1, quote: 'Ejecución de agy' }] }],
    changes: [],
    commands_run: [
      { command: 'cmd-ok', exit_code: 0 },
      { command: 'cmd-legacy', exit_code: 0 },
      { command: 'cmd-retry', exit_code: 0 },
      { command: 'cmd-mismatch', exit_code: 0 },
      { command: 'cmd-active', exit_code: 0 },
      { command: 'cmd-error', exit_code: 0 },
      { command: 'cmd-missing', exit_code: 0 },
    ],
    tests: [
      { command: 'test-pass-ok', result: 'passed' },
      { command: 'test-fail-ok', result: 'failed' },
      { command: 'test-pass-lie', result: 'passed' },
      { command: 'test-fail-lie', result: 'failed' },
      { command: 'test-active', result: 'passed' },
      { command: 'test-error', result: 'passed' },
      { command: 'test-not-run', result: 'not_run' },
    ],
    uncertainties: [],
    next_steps: [],
  };
  const toolCalls = [
    { name: 'run_command', params: { CommandLine: 'cmd-ok' }, status: 'DONE', exitCode: 0 },
    { name: 'run_command', params: { CommandLine: 'cmd-legacy' }, status: null, exitCode: null },
    { name: 'run_command', params: { CommandLine: 'cmd-retry' }, status: 'DONE', exitCode: 1 },
    { name: 'run_command', params: { CommandLine: 'cmd-retry' }, status: 'DONE', exitCode: 0 },
    { name: 'run_command', params: { CommandLine: 'cmd-retry' }, status: 'ACTIVE', exitCode: null },
    { name: 'run_command', params: { CommandLine: 'cmd-mismatch' }, status: 'DONE', exitCode: 1 },
    { name: 'run_command', params: { CommandLine: 'cmd-active' }, status: 'ACTIVE', exitCode: null },
    { name: 'run_command', params: { CommandLine: 'cmd-error' }, status: 'ERROR', exitCode: null },
    { name: 'run_command', params: { CommandLine: 'test-pass-ok' }, status: 'DONE', exitCode: 0 },
    { name: 'run_command', params: { CommandLine: 'test-fail-ok' }, status: 'DONE', exitCode: 1 },
    { name: 'run_command', params: { CommandLine: 'test-pass-lie' }, status: 'DONE', exitCode: 1 },
    { name: 'run_command', params: { CommandLine: 'test-fail-lie' }, status: 'DONE', exitCode: 0 },
    { name: 'run_command', params: { CommandLine: 'test-active' }, status: 'ACTIVE', exitCode: null },
    { name: 'run_command', params: { CommandLine: 'test-error' }, status: 'ERROR', exitCode: null },
  ];

  const v = verifyReport({ report: baseReport, ws, mode: 'read', actualChanges: { files: [], stat: '' }, toolCalls, verifyCmd: null });
  assert.deepEqual(v.commands.map((c) => c.check), [
    'observed', 'observed', 'observed', 'exit_mismatch', 'started_only', 'failed_in_agy', 'not_observed',
  ]);
  assert.deepEqual(v.tests.map((t) => t.check), [
    'observed', 'observed', 'exit_mismatch', 'exit_mismatch', 'started_only', 'failed_in_agy', 'n/a',
  ]);
  assert.equal(v.verdict, 'partial');
  assert.equal(v.problems.length, 1);
  assert.match(v.problems[0], /8 claimed command\(s\)\/test\(s\)/);
  assert.match(v.problems[0], /3 exit_mismatch/);
  assert.match(v.problems[0], /2 started_only/);
  assert.match(v.problems[0], /2 failed_in_agy/);
  assert.match(v.problems[0], /1 not_observed/);

  // renderCompact expone los nuevos checks en la línea "claimed commands/tests".
  const compact = renderCompact({
    runId: 'r1', session: 's', conversationId: 'c', newConversation: true, turn: 1, status: 'completed',
    wallMs: 1000, model: { requested: 'm', verified: true, labels: ['Gemini 4 Neon (Medium)'], group: 'gemini' },
    toolCalls, toolCallCount: toolCalls.length, report: baseReport, verification: v, detailsCmd: 'show r1',
  });
  const cmdLine = compact.split('\n').find((l) => l.startsWith('claimed commands/tests:'));
  assert.ok(cmdLine);
  assert.match(cmdLine, /cmd-mismatch \[exit 0; exit_mismatch \(exit 1\)\]/);
  assert.match(cmdLine, /cmd-active \[exit 0; started_only\]/);
  assert.match(cmdLine, /cmd-error \[exit 0; failed_in_agy\]/);
  assert.match(cmdLine, /cmd-missing \[exit 0; not_observed\]/);
  assert.match(cmdLine, /test-pass-lie \[passed; exit_mismatch \(exit 1\)\]/);

  // Sin toolCalls: unknown y n/a no generan problemas ni rebajan el veredicto.
  const vUnknown = verifyReport({
    report: { ...baseReport, commands_run: [{ command: 'ls', exit_code: 0 }], tests: [{ command: 'npm test', result: 'not_run' }] },
    ws, mode: 'read', actualChanges: { files: [], stat: '' }, toolCalls: [], verifyCmd: null,
  });
  assert.equal(vUnknown.commands[0].check, 'unknown');
  assert.equal(vUnknown.tests[0].check, 'n/a');
  assert.deepEqual(vUnknown.problems, []);
  assert.equal(vUnknown.verdict, 'corroborated');
});

test('árboles con índice temporal: repo sin commits, HEAD separado, merge en conflicto y nombres con espacios', () => {
  const r = tmpRepo();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agyb-idx-'));
  try {
    // Repo sin commits: funciona y no crea índice ni HEAD.
    r.w('a.txt', 'a\n');
    const t0 = treeSnapshot(r.dir, tmp);
    assert.match(t0, /^[0-9a-f]{40}$/);
    assert.ok(!fs.existsSync(path.join(r.dir, '.git', 'index')), 'no se crea el índice del usuario');
    assert.equal(gitState(r.dir).head, null);
    r.g('add', '-A'); r.g('commit', '-qm', 'base');
    // Merge con conflicto en curso: el índice real (con etapas sin resolver) y MERGE_HEAD no cambian.
    r.g('checkout', '-qb', 'otra'); r.w('a.txt', 'otra\n'); r.g('commit', '-qam', 'otra');
    r.g('checkout', '-q', '-'); r.w('a.txt', 'main\n'); r.g('commit', '-qam', 'main');
    try { r.g('merge', 'otra'); } catch { /* conflicto esperado */ }
    assert.ok(fs.existsSync(path.join(r.dir, '.git', 'MERGE_HEAD')));
    const before = r.state();
    const t1 = treeSnapshot(r.dir, tmp);
    r.w('dir con espacios/ñandú.txt', 'nuevo\n');
    const t2 = treeSnapshot(r.dir, tmp);
    assert.deepEqual(r.state().map((x, i) => (i === 0 ? x.replace(/\?\? .*\n/g, '') : x)), before.map((x, i) => (i === 0 ? x.replace(/\?\? .*\n/g, '') : x)), 'índice real intacto (salvo el archivo nuevo sin seguimiento)');
    assert.ok(fs.existsSync(path.join(r.dir, '.git', 'MERGE_HEAD')), 'el merge sigue en curso');
    assert.deepEqual(treeDiffEntries(r.dir, t1, t2).map((e) => `${e.status} ${e.path}`), ['A dir con espacios/ñandú.txt']);
    // HEAD separado
    r.g('merge', '--abort'); r.g('checkout', '-q', '--detach');
    const st = gitState(r.dir);
    assert.equal(st.ref, null);
    assert.match(st.head, /^[0-9a-f]{40}$/);
    assert.equal(repoRoot(path.join(r.dir, 'dir con espacios')).toLowerCase(), fs.realpathSync.native(r.dir).toLowerCase().replace(/\\/g, '/').replace(/\//g, path.sep));
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('revertTurn: todo o nada; restaura modificados y borrados y quita los creados', () => {
  const r = tmpRepo();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agyb-idx-'));
  try {
    r.w('m.txt', 'original\n'); r.w('d.txt', 'borrar\n'); r.g('add', '-A'); r.g('commit', '-qm', 'base');
    r.w('m.txt', 'cambio previo del usuario\n'); // sin commit
    const pre = treeSnapshot(r.dir, tmp);
    r.w('m.txt', 'cambio de Gemini\n'); fs.rmSync(path.join(r.dir, 'd.txt')); r.w('n.txt', 'nuevo\n');
    const post = treeSnapshot(r.dir, tmp);
    // Conflicto: alguien tocó n.txt después del turno → no se toca nada.
    r.w('n.txt', 'nuevo retocado\n');
    const c = revertTurn(r.dir, pre, post);
    assert.equal(c.ok, false);
    assert.deepEqual(c.conflicts, ['n.txt: changed after the turn']);
    assert.equal(fs.readFileSync(path.join(r.dir, 'm.txt'), 'utf8'), 'cambio de Gemini\n');
    r.w('n.txt', 'nuevo\n');
    const ok = revertTurn(r.dir, pre, post);
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(fs.readFileSync(path.join(r.dir, 'm.txt'), 'utf8').replace(/\r\n/g, '\n'), 'cambio previo del usuario\n', 'vuelve al estado del usuario, no al commit');
    assert.ok(fs.existsSync(path.join(r.dir, 'd.txt')));
    assert.ok(!fs.existsSync(path.join(r.dir, 'n.txt')));
    assert.equal(treeSnapshot(r.dir, tmp), pre);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('revert sobrevive a git gc --prune=now: usa los bytes guardados por el puente', () => {
  const r = tmpRepo();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agyb-idx-'));
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agyb-run-'));
  try {
    r.w('a.txt', 'commit\n'); r.g('add', '-A'); r.g('commit', '-qm', 'i');
    r.w('a.txt', 'cambio del usuario sin commit\n'); r.w('u.txt', 'no seguido\n');
    const before = r.state();
    const pre = treeSnapshot(r.dir, tmp);
    r.w('a.txt', 'gemini\n'); fs.rmSync(path.join(r.dir, 'u.txt')); r.w('n.txt', 'nuevo\n');
    const post = treeSnapshot(r.dir, tmp);
    const entries = saveRevertData(r.dir, pre, post, runDir);
    r.g('gc', '--prune=now', '--quiet');
    assert.throws(() => r.g('cat-file', '-t', pre), 'git gc eliminó el árbol previo (sin referencias)');
    const res = revertTurn(r.dir, pre, post, { entries, runDir });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(fs.readFileSync(path.join(r.dir, 'a.txt'), 'utf8'), 'cambio del usuario sin commit\n');
    assert.equal(fs.readFileSync(path.join(r.dir, 'u.txt'), 'utf8').replace(/\r\n/g, '\n'), 'no seguido\n');
    assert.ok(!fs.existsSync(path.join(r.dir, 'n.txt')));
    assert.deepEqual(r.state(), before, 'estado del usuario intacto');
  } finally {
    for (const d of [r.dir, tmp, runDir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('auditoría: cuota sin datos del grupo falla cerrado; mediana con número par; pruebas sin exit confirmado', () => {
  const policy = JSON.parse(fs.readFileSync(new URL('../config/models.json', import.meta.url), 'utf8'));
  const q = quotaCheck(policy, 'gemini', { ok: true, groups: { 'Gemini 4 Argon': { weekly: { remaining: 1, reset: '2030-01-01T00:00:00Z' } } } });
  assert.equal(q.ok, false);
  assert.equal(q.unknown, true);
  assert.equal(quotaCheck(policy, 'gemini', { ok: true, groups: { 'Gemini Models': {} } }).ok, false, 'grupo sin ventanas tampoco cuenta');
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([]), undefined);
  const rep = { status: 'completed', findings: [], changes: [], commands_run: [], tests: [{ command: 'npm test', result: 'passed' }] };
  const call = (extra) => [{ name: 'run_command', params: { CommandLine: 'npm test' }, status: 'DONE', ...extra }];
  const noExit = verifyReport({ report: rep, ws: os.tmpdir(), mode: 'read', actualChanges: { files: [] }, toolCalls: call({ exitCode: null }) });
  assert.equal(noExit.tests[0].check, 'no_exit');
  assert.match(noExit.problems.join(' '), /1 no_exit/);
  const confirmed = verifyReport({ report: rep, ws: os.tmpdir(), mode: 'read', actualChanges: { files: [] }, toolCalls: call({ exitCode: 0 }) });
  assert.equal(confirmed.tests[0].check, 'observed');
});

test('redact oculta valores de credenciales sin tocar el resto', () => {
  const s = 'PAYMENT_API_KEY=sk_test_FAKE_should_never_reach_agent\nDB_PASSWORD: "hunter22"\nPORT=3000\n"apiKey": "abcd1234efgh"\ntoken ghp_abcdefghijklmnopqrstuvwxyz0123456789\nAPI_TOKEN=123456';
  const out = redact(s);
  assert.doesNotMatch(out, /sk_test_FAKE|hunter22|abcd1234efgh|ghp_abcdef|123456/);
  assert.match(out, /PAYMENT_API_KEY=\[oculto\]/);
  assert.match(out, /API_TOKEN=\[oculto\]/);
  assert.match(out, /PORT=3000/);

  // Contadores *_tokens y booleanos/null en JSON no se corrompen: stream.jsonl sigue siendo JSON válido.
  const jsonLine = JSON.stringify({ usage: { input_tokens: 18981, output_tokens: 704, cache_read_tokens: 36358, total_tokens: 19685 }, has_secret: true, token: null });
  assert.deepEqual(JSON.parse(redact(jsonLine)), JSON.parse(jsonLine));
});

test('parseStream suma turnUsage por paso para no inflar tokens en conversaciones reanudadas', () => {
  const realOk = parseStream(fs.readFileSync(new URL('./fixtures/real-stream-auto-ok-1.5.14.jsonl', import.meta.url), 'utf8'));
  assert.deepEqual(realOk.turnUsage, realOk.result.usage);

  // Conversación reanudada: result.usage trae millones acumulados; turnUsage refleja solo los pasos de este turno.
  const resumed = parseStream([
    JSON.stringify({ event: 'step_update', step_update: { step_index: 500, state: 'DONE', usage: { input_tokens: 800, output_tokens: 200, thinking_tokens: 50, cache_read_tokens: 1000, total_tokens: 1000 } } }),
    JSON.stringify({ event: 'step_update', step_update: { step_index: 502, state: 'DONE', usage: { input_tokens: 400, output_tokens: 100, thinking_tokens: 20, cache_read_tokens: 500, total_tokens: 500 } } }),
    JSON.stringify({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: '{}', usage: { input_tokens: 4900000, output_tokens: 100000, total_tokens: 5000000 } } }),
  ].join('\n'));
  assert.equal(resumed.turnUsage.total_tokens, 1500);
  assert.equal(resumed.turnUsage.input_tokens, 1200);
  const compact = renderCompact({
    runId: 'r1', session: 's', conversationId: 'c1', newConversation: false, turn: 1, status: 'completed',
    wallMs: 2000, model: { requested: 'm', verified: true, labels: ['Gemini 4 Neon (Medium)'], group: 'gemini' },
    agyReported: { usage: resumed.result.usage, turnUsage: resumed.turnUsage },
    toolCalls: [], toolCallCount: 0, report: null, verification: null, detailsCmd: 'show r1',
  });
  assert.match(compact, /1500 agy tokens \(turn\)/);
  assert.doesNotMatch(compact, /5000000/);
});

test('checkEvidence verifica citas en otra rama/commit mediante ref opcional', () => {
  const r = tmpRepo();
  try {
    r.w('a.js', 'export const x = 1;\n');
    r.g('add', '-A'); r.g('commit', '-qm', 'main');
    r.g('checkout', '-qb', 'feat/rama-pr');
    r.w('a.js', 'export const x = 2;\nexport const bug = true;\n');
    r.w('solo-rama.js', 'export function nueva() {\n  return 42;\n}\n');
    r.g('add', '-A'); r.g('commit', '-qm', 'pr');
    r.g('checkout', '-q', '-');

    // En el árbol de trabajo (main) no existen esos cambios, pero con ref sí se verifican.
    assert.equal(checkEvidence(r.dir, { path: 'a.js', line: 2, quote: 'export const bug = true;' }), 'quote_not_found');
    assert.equal(checkEvidence(r.dir, { path: 'a.js', ref: 'feat/rama-pr', line: 2, quote: 'export const bug = true;' }), 'verified');
    assert.equal(checkEvidence(r.dir, { path: 'solo-rama.js', ref: 'feat/rama-pr', line: 2, quote: 'return 42;' }), 'verified');
    assert.equal(checkEvidence(r.dir, { path: 'no-existe.js', ref: 'feat/rama-pr', line: 1, quote: 'abc' }), 'missing_file');
    assert.equal(checkEvidence(r.dir, { path: 'a.js', ref: 'rama-inexistente', line: 1, quote: 'export' }), 'bad_ref');
    assert.equal(checkEvidence(r.dir, { path: 'a.js', ref: '--textconv', line: 1, quote: 'export' }), 'bad_ref');
    assert.equal(checkEvidence(r.dir, { path: 'a.js', ref: 'HEAD..feat/rama-pr', line: 1, quote: 'export' }), 'bad_ref');
    assert.equal(checkEvidence(r.dir, { path: '../../etc/passwd', ref: 'feat/rama-pr', line: 1, quote: 'root' }), 'outside_workspace');

    const rep = {
      status: 'completed', summary: 'ok', changes: [], commands_run: [], tests: [], uncertainties: [], next_steps: [],
      findings: [{ claim: 'bug en PR', severity: 'critical', confidence: 'high', evidence: [{ path: 'solo-rama.js', ref: 'feat/rama-pr', line: 2, quote: 'return 42;' }] }],
    };
    const v = verifyReport({ report: rep, ws: r.dir, mode: 'read', actualChanges: { files: [] }, toolCalls: [], verifyCmd: null });
    assert.equal(v.verdict, 'corroborated');
    assert.equal(v.findings[0].severity, 'critical');
    assert.equal(v.findings[0].evidence[0].ref, 'feat/rama-pr');
    const compact = renderCompact({
      runId: 'r1', session: 's', conversationId: 'c', newConversation: true, turn: 1, status: 'completed',
      wallMs: 1000, model: { requested: 'm', verified: true, labels: ['Gemini 4 Neon (Medium)'], group: 'gemini' },
      toolCalls: [], toolCallCount: 0, report: rep, verification: v, detailsCmd: 'show r1',
    });
    assert.match(compact, /F1 \(critical\/high\)/);
    assert.match(compact, /feat\/rama-pr:solo-rama\.js:2/);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('verifyReport tolera separadores omitidos y elipsis fieles sin aceptar comandos inventados', () => {
  const ws = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const toolCalls = [
    { name: 'run_command', params: { CommandLine: 'git show origin/main:a.sql; echo "=== SEP ==="; git show origin/main:b.ts' }, status: 'DONE', exitCode: 0 },
    { name: 'run_command', params: { CommandLine: '.venv/Scripts/python.exe -c "\nfrom normape import _heading_number\nprint(_heading_number())\n"' }, status: 'DONE', exitCode: 0 },
    { name: 'run_command', params: { CommandLine: '.venv/Scripts/python.exe -m pytest -q tests/test_a.py tests/test_b.py' }, status: 'DONE', exitCode: 0 },
    { name: 'run_command', params: { CommandLine: 'git diff origin/main...origin/feat/real' }, status: 'DONE', exitCode: 0 },
  ];
  const rep = {
    status: 'completed', summary: 'ok', changes: [], tests: [], uncertainties: [], next_steps: [],
    findings: [{ claim: 'c', confidence: 'high', evidence: [{ path: 'src/agy.mjs', line: 1, quote: 'Ejecución de agy' }] }],
    commands_run: [
      { command: 'git show origin/main:a.sql; git show origin/main:b.ts', exit_code: 0 },
      { command: '.venv/Scripts/python.exe -c "... _heading_number ..."', exit_code: 0 },
      { command: '.venv/Scripts/python.exe -m pytest -q ...', exit_code: 0 },
      { command: 'git diff origin/main...origin/feat/real', exit_code: 0 },
      // Inventados / manipulados: deben seguir saliendo not_observed.
      { command: 'git show origin/main:a.sql; git show origin/main:inventado.ts', exit_code: 0 },
      { command: 'git diff origin/main...origin/feat/falsa', exit_code: 0 },
      { command: '.venv ... pytest', exit_code: 0 },
      { command: 'npm test', exit_code: 0 },
    ],
  };
  const v = verifyReport({ report: rep, ws, mode: 'read', actualChanges: { files: [] }, toolCalls, verifyCmd: null });
  assert.deepEqual(v.commands.map((c) => c.check), [
    'observed', 'observed', 'observed', 'observed',
    'not_observed', 'not_observed', 'not_observed', 'not_observed',
  ]);
});

test('outsideWorkspacePaths ignora salidas generadas de la propia conversación y señala otras rutas', () => {
  const repo = 'D:\\mi-repo';
  const convOut = 'C:\\Users\\user\\.gemini\\antigravity-cli\\brain\\conv-1\\.system_generated';
  const calls = [
    { name: 'read_file', params: { Path: `${convOut}\\steps\\12\\output.txt` } },
    { name: 'read_file', params: { Path: 'C:\\Users\\user\\.gemini\\antigravity-cli\\brain\\conv-2\\.system_generated\\steps\\1\\output.txt' } },
    { name: 'read_file', params: { Path: 'D:\\otro-repo\\README.md' } },
  ];
  const out = outsideWorkspacePaths(calls, [repo, convOut]);
  assert.equal(out.length, 2);
  assert.ok(out.some((p) => p.includes('conv-2')));
  assert.ok(out.some((p) => p.includes('otro-repo')));
  assert.ok(!out.some((p) => p.includes('conv-1')));
});

test('quotaPace: sobra, al ritmo y por debajo según la cuota que queda y el tiempo hasta cada renovación', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  const policy = { quota: { paceSlack: 0.15 } };
  const at = (h) => new Date(now + h * 3600e3).toISOString();
  // Quedan 2 días de 7 (29 %) con el 80 % semanal: se perdería al renovarse.
  const surplus = quotaPace(policy, { weekly: { remaining: 0.8, reset: at(48) }, '5h': { remaining: 0.9, reset: at(4) } }, now);
  assert.equal(surplus.overall, 'surplus');
  assert.match(surplus.text, /^surplus \(weekly 80% left, 29% of window ahead; 5h 90% left, 80% of window ahead\)$/);
  // Semanal al ritmo; ventana de 5 h sin usar (renovación en el pasado): toda por delante.
  assert.equal(quotaPace(policy, { weekly: { remaining: 0.7, reset: at(120) }, '5h': { remaining: 1, reset: '1970-01-01T00:00:00Z' } }, now).overall, 'on-pace');
  // Semanal con sobra pero la ventana de 5 h agotándose: manda la que va por debajo.
  const behind = quotaPace(policy, { weekly: { remaining: 0.9, reset: at(24) }, '5h': { remaining: 0.2, reset: at(4) } }, now);
  assert.equal(behind.overall, 'behind');
  assert.deepEqual(behind.windows.map((w) => w.status), ['surplus', 'behind']);
  assert.equal(quotaPace(policy, {}, now), null);
});
