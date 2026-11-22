import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAgyLog, parseStream } from '../src/agy.mjs';
import { extractReport } from '../src/report.mjs';
import { denyReason } from '../src/snapshot.mjs';
import { sanitizedEnv } from '../src/config.mjs';

// Líneas copiadas de un log real de agy 1.5.14 (ejecución -p reanudando una conversación).
const REAL_LOG = String.raw`I1121 21:37:36.351725       1 server.go:315] Creating CLI server backend: product=antigravity workspaceDirs=[C:\Users\LENOVO\AppData\Local\Temp\agy-claude-smoke] appDataDir=C:\Users\LENOVO\.gemini\antigravity-cli languageServer=true codeAssist=true
I1121 21:37:36.391898       1 printmode.go:209] Print mode: starting (promptLength=82, model="gemini-3.8-flash-medium", conversationID="77e66f24-77f6-48c8-9c48-539519347ab3")
I1121 21:37:36.402124       1 cli_setting_manager.go:98] CLI settings initialized: permissions=<nil>, toolPermission=always-proceed
I1121 21:37:40.515982     693 model_config_manager.go:375] Propagating selected model override to backend: label="Gemini 3.8 Flash (Medium)"
I1121 21:37:40.562375       1 session.go:163] Print mode: resuming conversation 77e66f24-77f6-48c8-9c48-539519347ab3
I1121 21:37:40.572591       1 session.go:201] Print mode: conversation=77e66f24-77f6-48c8-9c48-539519347ab3, sending message
I1121 21:37:44.023643    2067 http_helpers.go:760] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse Trace: 0x243caf06a68f1598`;

test('parseAgyLog interpreta el log real de agy 1.5.14', () => {
  const p = parseAgyLog(REAL_LOG);
  assert.equal(p.toolPermission, 'always-proceed');
  assert.deepEqual(p.workspaceDirs, ['C:\\Users\\LENOVO\\AppData\\Local\\Temp\\agy-claude-smoke']);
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
  const { env, removed } = sanitizedEnv({ PATH: 'x', GEMINI_API_KEY: 'k', GITHUB_TOKEN: 't', AWS_SECRET_ACCESS_KEY: 's', USERPROFILE: 'u', AGY_BRIDGE_STATE: 'st' });
  assert.deepEqual(Object.keys(env).sort(), ['AGY_BRIDGE_STATE', 'PATH', 'USERPROFILE']);
  assert.equal(removed.length, 3);
});

// Salida real de `agy -p "/usage" --output-format json` (agy 1.5.14, 2026-11-21), abreviada.
const REAL_USAGE = {"conversation_id":"","status":"SUCCESS","response":"…","duration_seconds":0,"num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0},"command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","window":"weekly","remaining_fraction":0.9983762502670288,"reset_time":"2026-11-29T02:36:01Z"},{"id":"gemini-5h","window":"5h","remaining_fraction":0.9943169355392456,"reset_time":"2026-11-22T07:36:01Z"}]},{"name":"Claude and GPT models","buckets":[{"id":"3p-weekly","window":"weekly","remaining_fraction":0.9995384216308594,"reset_time":"2026-11-25T00:20:16Z"},{"id":"3p-5h","window":"5h","remaining_fraction":1,"reset_time":"2026-11-22T09:36:01Z"}]},{"name":"Gemini 4 Argon","buckets":[{"id":"gemini-argon-wtu-weekly","window":"weekly","remaining_fraction":0.9679787755012512,"reset_time":"2026-11-29T04:33:33Z"}]}]}}};

test('queryUsage/quotaCheck interpretan la salida real de /usage; la política cubre todos los modelos', async () => {
  const { queryUsage, quotaCheck, labelFamily, selectModel } = await import('../src/models.mjs');
  const { loadConfig } = await import('../src/config.mjs');
  const policy = loadConfig().models;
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
  assert.equal(s.result.conversation_id, 'e9ce4883-b50f-4ffd-83ae-59558f2b97ef');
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
