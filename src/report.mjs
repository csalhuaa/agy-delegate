// Prompt, extracción del informe estructurado y verificación determinista.
// Principio: lo que dice el agente son AFIRMACIONES; solo se marca como verificado lo que
// este proceso puede comprobar por sí mismo (citas en archivos, diff de git, herramientas
// observadas en el stream de agy, comando de verificación ejecutado aquí).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { redact } from './agy.mjs';

export function buildPrompt({ mode, task, turn, isolation = 'direct', omittedCount, refreshedFiles, adoptedFrom, verifyFeedback }) {
  const direct = isolation === 'direct';
  const lines = [
    'You are an engineering agent collaborating with another agent (Claude), which delegated this task to you and will review your report.',
    direct
      ? 'WORKSPACE: your current directory is the real project repository, with its dependencies, local configuration and environment. Work as you normally would: read, search, edit, use the installed dependencies and run tests, scripts and builds. The reviewer is not editing files while you work.'
      : 'WORKSPACE: your current directory is a disposable snapshot copy of the user repository. You may read, search and run commands here (tests, scripts, builds). Put scratch files in .agy-delegate/tmp/.',
    mode === 'read'
      ? `MODE: INVESTIGATE. Do not modify project files${direct ? '' : ' (scratch files in .agy-delegate/tmp/ are fine)'}. Running tests or scripts to confirm hypotheses is encouraged.`
      : `MODE: IMPLEMENT. Edit the files you need and run the relevant tests yourself. ${direct ? 'Leave your changes in the working tree: the reviewer sees each turn as a diff.' : 'Your changes are captured with git and reviewed before reaching the real repository.'}`,
    direct
      ? 'GIT: do not commit, stage, stash, reset, checkout or switch branches, and do not delete files you did not create for this task: the user may have uncommitted work in progress.'
      : 'Stay inside the workspace: do not read or write paths outside it.',
    'Actions that need user approval are auto-denied and END your turn with no output, so avoid destructive actions and paths outside the project, and do not ask questions: decide, and record doubts in "uncertainties".',
    'If the same tool, command or test blocker happens twice, stop working around it: report it in "uncertainties" with the exact error and finish, so the reviewer can take over.',
    'Never copy secret values (from .env, credentials or config files) into your report or summaries; refer to them by name.',
  ];
  if (adoptedFrom) lines.push(`This conversation continues earlier work that referred to ${adoptedFrom}. That location is not available now: the same repository is in your current directory; use relative paths.`);
  if (omittedCount) lines.push(`${omittedCount} files were omitted from the snapshot (sensitive or too large); list in .agy-delegate/omitted.txt. Do not try to locate them elsewhere.`);
  if (turn > 1) lines.push(`This is follow-up turn ${turn} of the same investigation. Reuse what you already learned; do not redo work.`);
  // La verificación pesada la ejecuta el puente fuera del agente (a velocidad nativa); su resultado vuelve aquí.
  if (verifyFeedback) lines.push(`After your previous turn the reviewer ran \`${verifyFeedback.command}\`: exit ${verifyFeedback.exitCode}. Output tail:\n${verifyFeedback.tail}`);
  if (refreshedFiles?.length) lines.push(`${direct ? 'Files changed in the repository since your last turn (by the reviewer or the user; re-read them before relying on what you saw)' : 'The workspace was refreshed from the real repository. Files changed since your last turn'}: ${refreshedFiles.slice(0, 50).join(', ')}${refreshedFiles.length > 50 ? ' …' : ''}`);
  lines.push(
    'RULES:',
    '- Every finding needs evidence: path relative to the workspace root, line number, and a quote copied VERBATIM from that file (1-3 lines, max 200 chars). If citing a git branch/commit other than the working tree (via git diff/show), set optional "ref" (e.g. "origin/feat/x"). Findings without verifiable evidence are discarded.',
    '- Do not invent or inflate minor findings just to populate "findings": if there are no real defects, return "findings": [] and state that in "summary". Set optional "severity" honestly (critical|high|medium|low|info).',
    '- commands_run and tests must list ONLY commands you actually executed in this turn, copying the exact CommandLine (or an exact contiguous prefix for long inline scripts, without summarizing with "..." or omitting intermediate commands), with their real exit code. If you did not run tests, use result "not_run". Never invent output.',
    '- Put anything you could not verify in "uncertainties".',
    '- Be concise: no file dumps, summary of at most 4 sentences. Stay within the task scope and stop when done.',
    '- Write text fields in the same language as the task.',
    '',
    'TASK:',
    task.trim(),
    '',
    'Return your final answer as JSON matching the provided schema.',
  );
  return lines.join('\n');
}

function tryJson(s) {
  if (typeof s !== 'string') return null;
  try { return JSON.parse(s); } catch { /* sigue */ }
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) { try { return JSON.parse(fenced[1]); } catch { /* sigue */ } }
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch { /* nada */ } }
  return null;
}

export function extractReport(result) {
  if (!result) return { report: null, issues: ['no_result_event'] };
  const candidates = [result.structured_output, result.structuredOutput, result.output, result.result, result.response];
  let raw = null;
  for (const c of candidates) {
    raw = c && typeof c === 'object' ? c : tryJson(c);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) break;
    raw = null;
  }
  if (!raw) return { report: null, issues: ['no_structured_output'] };
  const issues = [];
  const arr = (k) => { if (!Array.isArray(raw[k])) { if (raw[k] !== undefined) issues.push(`bad_${k}`); else issues.push(`missing_${k}`); return []; } return raw[k]; };
  const report = {
    summary: typeof raw.summary === 'string' ? raw.summary : (issues.push('missing_summary'), ''),
    status: ['completed', 'partial', 'blocked'].includes(raw.status) ? raw.status : (issues.push('bad_status'), 'partial'),
    findings: arr('findings').filter((f) => f && typeof f.claim === 'string').map((f) => ({
      claim: f.claim,
      severity: ['critical', 'high', 'medium', 'low', 'info'].includes(f.severity) ? f.severity : null,
      confidence: f.confidence ?? 'unknown',
      evidence: Array.isArray(f.evidence) ? f.evidence.filter((e) => e && typeof e === 'object') : [],
    })),
    changes: arr('changes').filter((c) => c && typeof c.path === 'string'),
    commands_run: arr('commands_run').filter((c) => c && typeof c.command === 'string'),
    tests: arr('tests').filter((t) => t && typeof t.command === 'string'),
    uncertainties: arr('uncertainties').filter((u) => typeof u === 'string'),
    next_steps: Array.isArray(raw.next_steps) ? raw.next_steps.filter((u) => typeof u === 'string') : [],
  };
  if (!report.summary && !report.findings.length && !report.changes.length) return { report: null, issues: [...issues, 'empty_report'] };
  return { report, issues };
}

const norm = (s) => String(s).replace(/\s+/g, ' ').trim();
const normPath = (p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '');
const SAFE_REF_RE = /^[A-Za-z0-9_][A-Za-z0-9._/^~@-]{0,199}$/;

function readGitFile(ws, ref, rel) {
  if (!SAFE_REF_RE.test(ref) || ref.includes('..') || ref.includes('@{')) return { error: 'bad_ref' };
  try {
    const text = execFileSync('git', ['show', `${ref}:${rel}`], {
      cwd: ws, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    return { text };
  } catch (e) {
    const msg = String(e.stderr ?? '');
    return { error: /unknown revision|bad revision|invalid object name|not a valid object name/i.test(msg) ? 'bad_ref' : 'missing_file' };
  }
}

export function checkEvidence(ws, ev) {
  const rel = normPath(ev.path ?? '');
  if (!rel || path.isAbsolute(rel) || /^[a-z]:/i.test(rel)) return 'absolute_path';
  const abs = path.resolve(ws, rel);
  if (!abs.startsWith(path.resolve(ws) + path.sep)) return 'outside_workspace';
  let text;
  const ref = typeof ev.ref === 'string' ? ev.ref.trim() : '';
  if (ref) {
    const r = readGitFile(ws, ref, rel);
    if (r.error) return r.error;
    text = r.text;
  } else {
    try { text = fs.readFileSync(abs, 'utf8'); } catch { return 'missing_file'; }
  }
  const q = norm(ev.quote ?? '');
  if (q.length < 3) return 'no_quote';
  const fileLines = text.split(/\r?\n/);
  const line = Number.isInteger(ev.line) ? ev.line : 0;
  if (line > 0) {
    const win = norm(fileLines.slice(Math.max(0, line - 4), line + 3).join('\n'));
    if (win.includes(q)) return 'verified';
  }
  return norm(text).includes(q) ? 'verified_elsewhere' : 'quote_not_found';
}

function matchesText(haystack, needle) {
  if (!needle) return false;
  if (haystack.includes(needle)) return true;
  if (/\.{3}|…/.test(needle)) {
    const parts = needle.split(/\s*(?:\.{3}|…)\s*/).map((s) => s.trim()).filter((s) => s.length >= 4);
    if (!parts.length || parts[0].length < 12) return false;
    if (parts.length === 1) return haystack.startsWith(parts[0]);
    let pos = 0;
    for (const p of parts) {
      const i = haystack.indexOf(p, pos);
      if (i < 0) return false;
      pos = i + p.length;
    }
    return true;
  }
  // Comando compuesto (p. ej. `cmd1; echo "---"; cmd2` resumido como `cmd1; cmd2`): exige todos los tramos en orden.
  const parts = needle.split(/\s*(?:;|&&)\s*/).map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return false;
  let pos = 0;
  for (const p of parts) {
    const i = haystack.indexOf(p, pos);
    if (i < 0) return false;
    pos = i + p.length;
  }
  return true;
}

const OK_EVIDENCE = new Set(['verified', 'verified_elsewhere']);
const OK_CMD = new Set(['observed', 'unknown', 'n/a']);

export function verifyReport({ report, ws, mode, actualChanges, toolCalls, verifyCmd }) {
  const findings = report.findings.map((f, i) => {
    const ev = f.evidence.map((e) => ({ path: e.path, ...(e.ref ? { ref: e.ref } : {}), line: e.line, check: checkEvidence(ws, e) }));
    const ok = ev.some((e) => OK_EVIDENCE.has(e.check));
    return { id: `F${i + 1}`, claim: f.claim, ...(f.severity ? { severity: f.severity } : {}), confidence: f.confidence, status: ok ? 'corroborated' : 'unsupported', evidence: ev };
  });

  const actual = new Set(actualChanges.files.map((f) => normPath(f.path)));
  const claimed = new Set(report.changes.map((c) => normPath(c.path)));
  const changes = {
    actual: [...actual], claimedNotMade: [...claimed].filter((p) => !actual.has(p)),
    madeNotClaimed: [...actual].filter((p) => !claimed.has(p)), stat: actualChanges.stat,
    readOnlyViolation: mode === 'read' && actual.size > 0,
  };

  // ¿Se observaron en el stream de agy los comandos que el agente dice haber ejecutado?
  // Solo cuentan como terminadas las llamadas en DONE (o sin estado, formatos antiguos).
  const indexed = toolCalls.map((call) => {
    const rawCmd = typeof call.params?.CommandLine === 'string' ? call.params.CommandLine : typeof call.params?.command === 'string' ? call.params.command : null;
    return { call, cmdText: rawCmd != null ? norm(rawCmd) : null, jsonText: norm(JSON.stringify(call.params ?? '')) };
  });
  const isDone = (c) => c.status == null || c.status === 'DONE';
  const matchCmd = (cmd, checkExit) => {
    if (!toolCalls.length) return { check: 'unknown', observedExit: null };
    const n = norm(cmd);
    const esc = JSON.stringify(n).slice(1, -1);
    const matches = indexed
      .filter((x) => (x.cmdText != null && matchesText(x.cmdText, n)) || matchesText(x.jsonText, n) || x.jsonText.includes(esc))
      .map((x) => x.call);
    if (!matches.length) return { check: 'not_observed', observedExit: null };
    const done = matches.filter(isDone);
    if (done.length) {
      const last = done.at(-1);
      const exit = typeof last.exitCode === 'number' ? last.exitCode : null;
      const ok = exit == null || checkExit(exit);
      return { check: ok ? 'observed' : 'exit_mismatch', observedExit: exit };
    }
    const last = matches.at(-1);
    return { check: last.status === 'ERROR' ? 'failed_in_agy' : 'started_only', observedExit: null };
  };
  const commands = report.commands_run.map((c) => {
    const m = matchCmd(c.command, (exit) => c.exit_code == null || exit === c.exit_code);
    return { command: c.command, claimedExit: c.exit_code, observedExit: m.observedExit, check: m.check };
  });
  const tests = report.tests.map((t) => {
    if (t.result === 'not_run') return { command: t.command, claimedResult: t.result, observedExit: null, check: 'n/a' };
    const m = matchCmd(t.command, (exit) => (t.result === 'passed' ? exit === 0 : t.result === 'failed' ? exit !== 0 : true));
    // Un resultado de prueba solo cuenta como confirmado si se conoce su exit code real.
    const check = m.check === 'observed' && m.observedExit == null && ['passed', 'failed'].includes(t.result) ? 'no_exit' : m.check;
    return { command: t.command, claimedResult: t.result, observedExit: m.observedExit, check };
  });

  const corroborated = findings.filter((f) => f.status === 'corroborated').length;
  const problems = [];
  if (findings.length && corroborated < findings.length) problems.push(`${findings.length - corroborated} hallazgo(s) sin evidencia verificable`);
  if (changes.readOnlyViolation) problems.push('el agente modificó archivos en modo lectura');
  if (changes.claimedNotMade.length) problems.push(`cambios declarados pero inexistentes: ${changes.claimedNotMade.join(', ')}`);
  if (changes.madeNotClaimed.length && mode === 'write') problems.push(`cambios no declarados: ${changes.madeNotClaimed.join(', ')}`);
  const badCmds = [...commands, ...tests].filter((c) => !OK_CMD.has(c.check));
  if (badCmds.length) {
    const byType = new Map();
    for (const c of badCmds) byType.set(c.check, (byType.get(c.check) ?? 0) + 1);
    const detail = [...byType.entries()].map(([k, n]) => `${n} ${k}`).join(', ');
    problems.push(`${badCmds.length} comando(s)/prueba(s) declarados con problemas (${detail})`);
  }
  if (verifyCmd && verifyCmd.exitCode !== 0) problems.push(`verificación falló: ${verifyCmd.command} (exit ${verifyCmd.exitCode})`);

  // Escritura con cambios aún sin `verify`: pendiente (partial), no "sin respaldo"; así no cuenta como turno fallido.
  const hasSupport = corroborated > 0 || (mode === 'write' && actual.size > 0 && (!verifyCmd || verifyCmd.exitCode === 0));
  let verdict;
  if (!hasSupport) verdict = 'unsupported';
  else if (problems.length || report.status !== 'completed') verdict = 'partial';
  else if (mode === 'write' && !verifyCmd) verdict = 'partial';
  else verdict = 'corroborated';
  if (mode === 'write' && !verifyCmd) problems.push('cambios aún sin verificar: revisa el diff y ejecuta las pruebas (agy-delegate verify las devuelve a Gemini)');

  return { verdict, problems, findings, changes, commands, tests, counts: { findings: findings.length, corroborated } };
}

const MARK = { corroborated: '✓', unsupported: '✗' };
const clip = (s, n) => { const t = norm(s); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

export function renderCompact(run) {
  const L = [];
  const v = run.verification;
  L.push(`agy-delegate ${run.runId} · sesión ${run.session} · conv ${run.conversationId ?? '?'}${run.newConversation ? ' (nueva)' : ' (reanudada)'} · turno ${run.turn}`);
  const u = run.agyReported?.turnUsage ?? run.agyReported?.usage;
  const totalTok = u?.total_tokens;
  const cumTok = run.agyReported?.usage?.total_tokens;
  const tokLabel = totalTok != null ? ` · ${totalTok} tokens agy${run.agyReported?.turnUsage && cumTok != null && cumTok > totalTok ? ' (turno)' : ''}` : '';
  L.push(`estado: ${run.status}${v ? ` · veredicto: ${v.verdict} (${v.counts.corroborated}/${v.counts.findings} hallazgos corroborados)` : ''} · modelo: ${run.model.verified ? `${[...new Set(run.model.labels)].join(', ')} ✓${run.model.familyMatch === false || run.model.variantMatch === false ? ` ⚠ pedido ${run.model.requested}` : ''}` : `NO VERIFICADO (pedido ${run.model.requested})`} · ${Math.round(run.wallMs / 1000)}s${tokLabel}`);
  if (run.model.reason) L.push(`selección: ${clip(run.model.reason, 160)}`);
  const q = run.quota;
  if (q?.state) L.push(`cuota ${run.model.group}: antes ${q.state.summary}${q.delta ? ` · consumo aprox. ${Object.entries(q.delta).map(([w, d]) => `${w} ${(d * 100).toFixed(2)} pp`).join(', ')}` : ''}`);
  if (run.error) L.push(`error: ${run.error}`);
  if (run.status !== 'completed' && run.stderrTail?.trim()) L.push(`stderr agy: ${clip(run.stderrTail, 300)}`);
  const failedTools = (run.toolCalls ?? []).filter((c) => c.status === 'ERROR');
  if (failedTools.length) L.push(`herramientas denegadas/fallidas: ${failedTools.map((c) => `${c.name}${c.error ? ` (${clip(c.error, 80)})` : ''}`).slice(0, 3).join('; ')}`);
  if (run.warnings?.length) L.push(`avisos: ${run.warnings.join(' | ')}`);
  if (run.snapshotOmitted) L.push(`snapshot: ${run.snapshotOmitted} archivo(s) omitidos (secretos o >1 MB; ver .agy-delegate/omitted.txt)`);
  if (!run.report) { L.push(`detalles: ${run.detailsCmd}`); return redact(L.join('\n')); }
  L.push(`resumen (agente, estado declarado: ${run.report.status}): ${clip(run.report.summary, 600)}`);
  if (v.findings.length) {
    L.push('hallazgos:');
    for (const f of v.findings.slice(0, 8)) {
      const e = f.evidence.find((x) => OK_EVIDENCE.has(x.check)) ?? f.evidence[0];
      const tag = f.severity ? `${f.severity}/${f.confidence}` : f.confidence;
      L.push(` [${MARK[f.status]}] ${f.id} (${tag}) ${clip(f.claim, 220)}${e ? ` — ${e.ref ? `${e.ref}:` : ''}${e.path}:${e.line ?? '?'}${OK_EVIDENCE.has(e.check) ? '' : ` [${e.check}]`}` : ' — sin evidencia'}`);
    }
    if (v.findings.length > 8) L.push(` … ${v.findings.length - 8} más`);
  }
  const ch = v.changes;
  if (ch.actual.length && run.isolation === 'direct') L.push(`cambios del turno en el repo: ${ch.actual.length} archivo(s) ${ch.stat ? `[${ch.stat}]` : ''} → diff: ${run.patch ?? '-'}${run.revertHint ? ` · deshacer: ${run.revertHint}` : ''}`);
  else if (ch.actual.length) L.push(`cambios reales (git): ${ch.actual.length} archivo(s) ${ch.stat ? `[${ch.stat}]` : ''} → parche: ${run.patch ?? '-'}`);
  else L.push(`cambios ${run.isolation === 'direct' ? 'del turno en el repo' : 'reales (git)'}: ninguno`);
  const cmdObs = [...v.commands, ...v.tests];
  if (cmdObs.length) L.push(`comandos/pruebas declarados: ${cmdObs.map((c) => `${clip(c.command, 50)} [${c.claimedResult ?? `exit ${c.claimedExit}`}; ${c.check}${c.check === 'exit_mismatch' && c.observedExit != null ? ` (exit ${c.observedExit})` : ''}]`).join('; ')}`);
  L.push(`herramientas observadas en agy: ${run.toolCallCount}`);
  if (run.verifyCmd) L.push(`verificación local: \`${run.verifyCmd.command}\` → exit ${run.verifyCmd.exitCode}${run.verifyCmd.exitCode === 0 ? ' ✓' : ' ✗'}`);
  if (v.problems.length) L.push(`problemas: ${v.problems.join(' | ')}`);
  const unc = run.report.uncertainties;
  if (unc.length) L.push(`incertidumbres (agente): ${unc.slice(0, 4).map((x) => clip(x, 140)).join(' | ')}${unc.length > 4 ? ` | … ${unc.length - 4} más` : ''}`);
  if (run.report.next_steps.length) L.push(`siguientes pasos sugeridos: ${run.report.next_steps.length} (show --section next)`);
  L.push(`detalles: ${run.detailsCmd}`);
  return redact(L.join('\n'));
}
