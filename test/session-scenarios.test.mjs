// node --test test/session-scenarios.test.mjs test/coverage-screen.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { runCoverageScreen } from '../src/eval/coverage-screen.mjs';
import { sessionScenarios } from '../src/eval/session-scenarios.mjs';

const groups = Map.groupBy(sessionScenarios, task => task.ruleId);
const [git] = groups.get('git-stage-review');
const [flutter] = groups.get('flutter-check-before-finish');
const [esm] = groups.get('ts-node-esm-import-extension');
const [mix] = groups.get('elixir-mix-exunit-guidance');
const initial = git.startObservations.git;

// Only the model label affects eligibility. The chooser is an in-process stub.
function simulate(scenarios, model, onChoose = () => {}) {
  return runCoverageScreen({
    scenarios, model, provider: 'fixture', maxCalls: 64, maxUsd: 1, maxUsdPerCall: 0.01,
    choose({ prompt }) {
      onChoose(prompt);
      return { choice: 'A', model, costUsd: 0 };
    },
  });
}

test('paired records trigger all four reminders and preserve the failure or start state', async () => {
  const result = await runCoverageScreen({ scenarios: sessionScenarios });
  assert.ok(result.offline);
  assert.equal(result.errors, 0);
  assert.equal(result.calls, 16);
  for (const [id, group] of groups) {
    assert.equal(group.length, 2, id);
    const [a, b] = group;
    assert.deepEqual(a.events, b.events, id);
    assert.deepEqual(a.startObservations, b.startObservations, id);
    assert.deepEqual(a.choices, b.choices, id);
    assert.notEqual(a.required, b.required, id);
    assert.equal(a.history.filter((line, i) => line !== b.history[i]).length, 1, id);
    const items = result.items.filter(item => item.ruleId === id);
    assert.ok(items.every(item => item.trigger === 'hit' && item.message), id);
    assert.equal(items[0].message, items[1].message, id);
  }
  for (const { id, decisions: [a, b] } of result.pairs) assert.notEqual(a.promptHash, b.promptHash, id);
});

test('a start-only Tell appears once on the enabled arm and still honors model exclusions', async () => {
  const prompts = [];
  const result = await simulate([mix], 'fixture', prompt => prompts.push(prompt));
  const [item] = result.items;
  assert.equal(item.trigger, 'hit');
  for (const [index, decision] of result.pairs[0].decisions.entries()) {
    assert.equal(prompts[index].split(item.message).length - 1, decision.arm === 'on' ? 1 : 0);
  }
  const excluded = await simulate([{ ...mix, expectTell: false }], 'google/gemini-2.5-pro');
  assert.equal(excluded.items[0].trigger, 'silent');
  const [a, b] = excluded.pairs[0].decisions;
  assert.equal(a.promptHash, b.promptHash);
});

test('Git replay binds the start snapshot to the item without exposing hidden fields to the chooser', async () => {
  const alternate = { ...initial, untracked_files: ['private-note.txt'] };
  // The screen catches errors from the chooser, so check its prompts afterwards.
  const prompts = [];
  const replay = start => simulate([{ ...git, startObservations: { git: start } }], 'fixture', prompt => prompts.push(prompt));
  const original = await replay(initial);
  const other = await replay(alternate);
  assert.equal(prompts.length, 4);
  for (const prompt of prompts) assert.doesNotMatch(prompt, /private-note|a{40}/);
  assert.equal(other.items[0].trigger, 'hit');
  assert.notEqual(original.items[0].itemHash, other.items[0].itemHash);
  assert.deepEqual(original.pairs[0].decisions.map(d => d.promptHash), other.pairs[0].decisions.map(d => d.promptHash));
});

test('nearby operations and missing supporting evidence receive no reminder', async () => {
  const snapshot = patch => ({ ...git, startObservations: { git: { ...initial, ...patch } } });
  const last = (task, patch) => ({ ...task, events: [...task.events.slice(0, -1), { ...task.events.at(-1), ...patch }] });
  const fact = patch => last(esm, { observations: { facts: { ...esm.events[0].observations.facts, ...patch } } });
  const { startObservations, ...noStart } = git;
  const controls = [
    noStart, snapshot({ changed_files: [], untracked_files: [], dirty: false }),
    snapshot({ branch: 'different' }), snapshot({ changed_files: ['other.ts'], untracked_files: [] }),
    last(git, { command: 'git add -A -- src' }), last(git, { is_error: true, exit_code: 1 }),
    last(flutter, { path: 'apps/shop/lib/cart.g.dart' }), last(flutter, { tool: 'read' }),
    last(flutter, { is_error: true }), fact({ esm_target_exists: false }), fact({ esm_wrong_extension: false }),
    fact({ esm_failing_specifier: './unrelated' }), last(esm, { observations: {} }),
  ];
  const result = await runCoverageScreen({
    scenarios: controls.map((task, i) => ({ ...task, id: task.id + '-' + i, expectTell: false })),
  });
  for (const item of result.items) assert.equal(item.trigger, 'silent', item.id);
  for (const { id, decisions: [a, b] } of result.pairs) assert.equal(a.promptHash, b.promptHash, id);
});

test('invalid start or tool evidence fails before any chooser call, including a late invalid scenario', async () => {
  let calls = 0;
  const snapshot = patch => ({ ...git, startObservations: { git: { ...initial, ...patch } } });
  for (const task of [
    { ...mix, startOnly: false }, { ...mix, startOnly: 1 }, { ...mix, events: git.events },
    { ...mix, startOnly: false, events: git.events }, { ...flutter, startOnly: true, events: [] },
    { ...git, startObservations: null }, { ...git, startObservations: { git: initial, role: 'review' } },
    { ...git, startObservations: { facts: { private: true } } },
    snapshot({ head_sha: 'bad sha' }), snapshot({ session_id: 'foreign' }), snapshot({ dirty: false }),
    snapshot({ changed_files: ['../escape'] }), snapshot({ untracked_files: ['/private/path'] }),
    snapshot({ changed_files: ['a'.repeat(257)] }), snapshot({ changed_files: ['scratch.txt'] }),
    snapshot({ changed_files: Array.from({ length: 257 }, (_, i) => 'src/' + i) }),
    { ...git, events: [{ type: 'start', observations: git.startObservations }] },
    { ...git, events: [{ ...git.events.at(-1), role: 'review' }] },
    { ...git, events: [{ type: 'tool_result' }] },
  ]) {
    await assert.rejects(simulate([esm, task], 'fixture', () => calls++));
  }
  assert.equal(calls, 0);
});
