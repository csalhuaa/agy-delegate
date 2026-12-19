// Descubrimiento del plan: parseo de `agy models`, patrones de versión, grupos de cuota y tiers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseModelList, resolvePattern, assignGroups, buildPolicy } from '../src/discover.mjs';
import { labelFamily } from '../src/models.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'config', 'models.json'), 'utf8'));

const PRO_LIST = [
  'Fetching available models...',
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
  'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
  'gemini-4-argon-medium\tGemini 4 Argon (Medium)',
  'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
  'gemini-pro-orchestrator\tOrchestrator (Carbon)',
  'gemini-3.8-flash-high\tGemini 3.8 Flash (High)',
  'gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
  'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
].join('\r\n');
const PRO_GROUPS = ['Gemini Models', 'Gemini 4 Argon', 'Claude and GPT models'];

test('parseModelList: id, esfuerzo, familia; ignora cabeceras', () => {
  const ms = parseModelList(PRO_LIST);
  assert.equal(ms.length, 10);
  assert.deepEqual(ms[0], { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)', effort: 'high', base: 'gemini-4-neon', familyLabel: 'Gemini 4 Neon' });
  assert.equal(ms.find((m) => m.id === 'gemini-pro-orchestrator').effort, null);
});

test('resolvePattern: "*" es la versión y gana la más alta', () => {
  const ids = ['gemini-3.8-flash-high', 'gemini-4.1-flash-high', 'gemini-4-flash-high', 'gemini-4-neon-medium'];
  assert.equal(resolvePattern('gemini-*-flash-high', ids), 'gemini-4.1-flash-high');
  assert.equal(resolvePattern('gemini-*-neon-medium', ids), 'gemini-4-neon-medium');
  assert.equal(resolvePattern('gemini-*-pro-high', ids), null);
  assert.equal(resolvePattern('gemini-4-neon-medium', ids), 'gemini-4-neon-medium');
  assert.equal(resolvePattern('gemini-*-flash-high', ['gemini-x-flash-high']), null, 'la versión debe ser numérica');
});

test('assignGroups: cuota propia, grupo Gemini general, terceros deshabilitados, sin Orchestrator', () => {
  const { groups, unassigned } = assignGroups(parseModelList(PRO_LIST), PRO_GROUPS);
  assert.deepEqual(unassigned, []);
  assert.equal(groups.gemini.usageGroup, 'Gemini Models');
  assert.deepEqual(groups.gemini.families.map((f) => f.label).sort(), ['Gemini 3.8 Flash', 'Gemini 4 Carbon', 'Gemini 4 Hydrogen', 'Gemini 4 Neon']);
  assert.equal(groups.argon.usageGroup, 'Gemini 4 Argon');
  assert.equal(groups.thirdparty.allowed, false);
  assert.ok(!JSON.stringify(groups).includes('orchestrator'));
});

test('buildPolicy (plan Pro): reproduce los tiers actuales y conserva el ritmo de Argon', () => {
  const { policy, notes, ok } = buildPolicy(BASE, parseModelList(PRO_LIST), PRO_GROUPS);
  assert.ok(ok);
  assert.deepEqual(Object.fromEntries(Object.entries(policy.tiers).map(([k, t]) => [k, t.model])),
    { light: 'gemini-3.8-flash-high', standard: 'gemini-4-neon-medium', strong: 'gemini-4-neon-medium', deep: 'gemini-4-neon-high', argon: 'gemini-4-argon-medium' });
  assert.deepEqual(policy.fallback, { gemini: 'argon' });
  assert.deepEqual(policy.groups.argon.pace, BASE.groups.argon.pace);
  assert.deepEqual(notes, []);
});

test('buildPolicy (free plan: Hydrogen + Flash): Hydrogen for standard and deep, Flash for light', () => {
  const list = ['gemini-4-hydrogen-high	Gemini 4 Hydrogen (High)', 'gemini-4-hydrogen-medium	Gemini 4 Hydrogen (Medium)',
    'gemini-4-hydrogen-low	Gemini 4 Hydrogen (Low)', 'gemini-3.8-flash-high	Gemini 3.8 Flash (High)',
    'gemini-3.8-flash-medium	Gemini 3.8 Flash (Medium)'].join('\n');
  const { policy, ok } = buildPolicy(BASE, parseModelList(list), ['Gemini Models']);
  assert.ok(ok);
  assert.deepEqual(Object.fromEntries(Object.entries(policy.tiers).map(([k, t]) => [k, t.model])),
    { light: 'gemini-3.8-flash-high', standard: 'gemini-4-hydrogen-medium', strong: 'gemini-4-hydrogen-high', deep: 'gemini-4-hydrogen-high' });
  assert.deepEqual(policy.fallback, {});
});

test('buildPolicy (agy 1.5.21: Neon + Carbon + Hydrogen, sin Flash): Hydrogen para light, nunca Carbon', () => {
  const list = ['neon', 'carbon', 'hydrogen'].flatMap((f) => ['high', 'medium', 'low']
    .map((v) => `gemini-4-${f}-${v}\tGemini 4 ${f[0].toUpperCase()}${f.slice(1)} (${v[0].toUpperCase()}${v.slice(1)})`)).join('\n');
  const { policy, ok, notes } = buildPolicy(BASE, parseModelList(list), ['Gemini Models']);
  assert.ok(ok);
  assert.deepEqual(Object.fromEntries(Object.entries(policy.tiers).map(([k, t]) => [k, t.model])),
    { light: 'gemini-4-hydrogen-medium', standard: 'gemini-4-neon-medium', strong: 'gemini-4-neon-medium', deep: 'gemini-4-neon-high' });
  assert.ok(!notes.some((n) => /no candidate available; uses/.test(n)), 'light no se presta de standard');
});

test('buildPolicy (agy 1.6.1: Helium sin versión en el id): Helium para light y standard, Neon para strong y deep', () => {
  const list = [['gemini-4-neon', 'Gemini Neon'], ['gemini-4-carbon', 'Gemini Carbon'], ['gemini-helium', 'Gemini Helium'], ['gemini-4-hydrogen', 'Gemini Hydrogen']]
    .flatMap(([id, label]) => ['xhigh', 'high', 'medium', 'low'].map((v) => `${id}-${v}\t${label} (${v[0].toUpperCase()}${v.slice(1)})`)).join('\n');
  const { policy, ok } = buildPolicy(BASE, parseModelList(list), ['Gemini Models']);
  assert.ok(ok);
  assert.deepEqual(Object.fromEntries(Object.entries(policy.tiers).map(([k, t]) => [k, t.model])),
    { light: 'gemini-helium-medium', standard: 'gemini-helium-high', strong: 'gemini-4-neon-medium', deep: 'gemini-4-neon-high' });
  // Las etiquetas del log de agy 1.6 no llevan versión: deben caer igual en el grupo Gemini.
  for (const l of ['Gemini Neon (Medium)', 'Gemini 4 Neon (Medium)', 'Gemini Helium (High)', 'Gemini Hydrogen (Low)']) assert.equal(labelFamily(policy, l)?.group, 'gemini', l);
});

test('buildPolicy (plan solo Flash): tiers prestados, sin Argon ni fallback', () => {
  const list = 'gemini-3.8-flash-high\tGemini 3.8 Flash (High)\ngemini-3.8-flash-low\tGemini 3.8 Flash (Low)';
  const { policy, notes, ok } = buildPolicy(BASE, parseModelList(list), ['Gemini Models']);
  assert.ok(ok);
  assert.equal(policy.tiers.light.model, 'gemini-3.8-flash-high');
  assert.equal(policy.tiers.standard.model, 'gemini-3.8-flash-high', 'standard cae al candidato flash');
  assert.equal(policy.tiers.deep.model, 'gemini-3.8-flash-high');
  assert.equal(policy.tiers.deep.borrowedFrom, 'standard');
  assert.equal(policy.tiers.argon, undefined);
  assert.deepEqual(policy.fallback, {});
  assert.ok(notes.some((n) => n.startsWith('tier argon')));
});

test('buildPolicy: a separate group that /usage no longer reports is merged into the general one', () => {
  const { policy, notes } = buildPolicy(BASE, parseModelList(PRO_LIST), ['Gemini Models', 'Claude and GPT models']);
  assert.equal(policy.groups.argon, undefined);
  assert.ok(policy.groups.gemini.families.some((f) => f.label === 'Gemini 4 Argon'));
  assert.equal(policy.tiers.argon.model, 'gemini-4-argon-medium', 'still selectable explicitly');
  assert.ok(policy.tiers.argon.fallbackOnly);
  assert.deepEqual(policy.fallback, {}, 'no fallback to the same quota group');
  assert.ok(notes.some((n) => n.includes('Gemini 4 Argon → Gemini Models')));
});

test('buildPolicy: without a general Gemini group, an unreported separate group stays separate (fails closed)', () => {
  const { policy, notes } = buildPolicy(BASE, parseModelList(PRO_LIST), ['Claude and GPT models']);
  assert.equal(policy.groups.argon.usageGroup, 'Gemini 4 Argon');
  assert.ok(notes.some((n) => n.includes('"Gemini 4 Argon"')));
});

test('buildPolicy sin modelos Gemini: no ok', () => {
  const { ok } = buildPolicy(BASE, parseModelList('claude-opus-5-5-high\tClaude Opus 5.5 (High)'), ['Claude and GPT models']);
  assert.equal(ok, false);
});
