import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { MATCHING_MODEL, allNotes, initGitRepo, runTurn, startPlugin } from './helpers.mjs';

function bundledProfile() {
  return JSON.parse(readFileSync(new URL('../../profiles/deepseek-official-v2.profile.json', import.meta.url), 'utf8'));
}

function addRule(profile, id, primitive, params) {
  const rule = JSON.parse(JSON.stringify(profile.rules.find(item => item.id === 'fix_edit_anchor')));
  rule.id = id;
  rule.primitive = primitive;
  rule.params = params;
  rule.templates = {};
  rule.max_doses = 2;
  rule.cooldown_turns = 0;
  profile.rules.push(rule);
}

function writeProfile(env, profile, filename = 'extended.profile.json') {
  writeFileSync(join(env.cwd, filename), JSON.stringify(profile));
  return filename;
}

test('serial lookup nudge fires after three DSH lookup turns and treats glob as find', async () => {
  const env = await startPlugin();
  try {
    writeFileSync(join(env.cwd, 'a.txt'), 'a\n');
    const agent = await env.host.createAndFireAgent({ cwd: env.cwd, ...MATCHING_MODEL });

    assert.equal(allNotes(await runTurn(env, agent, [{ name: 'glob', arguments: { pattern: '*.txt', path: '.' } }], { turn: 1 })).length, 0);
    assert.equal(allNotes(await runTurn(env, agent, [{ name: 'grep', arguments: { pattern: 'a', path: '.' } }], { turn: 2 })).length, 0);
    assert.equal(allNotes(await runTurn(env, agent, [{ name: 'read', arguments: { file_path: 'a.txt' } }], { turn: 3 })).length, 0);

    const notes = allNotes(await runTurn(env, agent, [{ name: 'glob', arguments: { pattern: '*.txt', path: '.' } }], { turn: 4 }));
    assert.ok(notes.some(note => note.includes('[batching notice]') && note.includes('3 serial 1-call lookups')), notes.join('\n'));
  } finally {
    await env.close();
  }
});

test('parallelize nudge fires after four single-call turns using DSH bash calls', async () => {
  const env = await startPlugin();
  try {
    const agent = await env.host.createAndFireAgent({ cwd: env.cwd, ...MATCHING_MODEL });
    const action = { name: 'bash', arguments: { command: 'node -e "console.log(1)"' } };
    for (let turn = 1; turn <= 4; turn += 1) {
      const notes = allNotes(await runTurn(env, agent, [action], { turn }));
      assert.ok(!notes.some(note => note.includes('[batching tip]')));
    }
    const notes = allNotes(await runTurn(env, agent, [action], { turn: 5 }));
    assert.ok(notes.some(note => note.includes('[batching tip]') && note.includes('4 mid-run turns')), notes.join('\n'));
  } finally {
    await env.close();
  }
});

test('missing path and edit anchor nudges understand DSH error wording without rewriting arguments', async () => {
  const env = await startPlugin();
  try {
    mkdirSync(join(env.cwd, 'src'), { recursive: true });
    const source = Array.from({ length: 30 }, (_, i) => `export const v${i + 1} = ${i + 1};`).join('\n');
    writeFileSync(join(env.cwd, 'src/app.mjs'), `${source}\n`);
    const agent = await env.host.createAndFireAgent({ cwd: env.cwd, ...MATCHING_MODEL });

    const missingArgs = { file_path: 'src/missing.mjs' };
    const missingSnapshot = JSON.stringify(missingArgs);
    const missing = await runTurn(env, agent, [{
      name: 'read',
      arguments: missingArgs,
      content: [{ type: 'text', text: 'Error: cannot read "src/missing.mjs": not found' }],
      isError: true,
    }], { turn: 1 });
    assert.equal(JSON.stringify(missingArgs), missingSnapshot);
    const missingNotes = allNotes(missing);
    assert.ok(missingNotes.some(note => note.includes('[path inventory]') && note.includes('src/missing.mjs')), missingNotes.join('\n'));
    assert.ok(missingNotes.some(note => note.includes('glob/grep') && !note.includes('ls/find')));

    const editArgs = { file_path: 'src/app.mjs', old_string: 'export const v999 = 999;', new_string: 'export const v999 = 0;' };
    const editSnapshot = JSON.stringify(editArgs);
    const first = await runTurn(env, agent, [{
      name: 'edit',
      arguments: editArgs,
      content: [{ type: 'text', text: 'Error: old_string was not found in "src/app.mjs"' }],
      isError: true,
    }], { turn: 2 });
    assert.equal(JSON.stringify(editArgs), editSnapshot);
    const firstNotes = allNotes(first);
    assert.ok(firstNotes.some(note => note.includes('[edit-anchor]') && note.includes('old_string')), firstNotes.join('\n'));
    assert.ok(!firstNotes.some(note => /\boldText\b|\bnewText\b/.test(note)));

    const second = await runTurn(env, agent, [{
      name: 'edit',
      arguments: editArgs,
      content: [{ type: 'text', text: 'Error: old_string matched 2 times in "src/app.mjs"; provide a more specific old_string or set replace_all to true' }],
      isError: true,
    }], { turn: 3 });
    const secondNotes = allNotes(second);
    assert.ok(secondNotes.some(note => note.includes('[edit anchor]') && note.includes('current file excerpt around line')), secondNotes.join('\n'));
  } finally {
    await env.close();
  }
});

test('partial-write recovery reports DSH edit syntax and flags abrupt writes', async () => {
  const env = await startPlugin();
  try {
    mkdirSync(join(env.cwd, 'src'), { recursive: true });
    const content = 'export function add(a, b) {\n  const total = a + b;\n  return total;\n';
    writeFileSync(join(env.cwd, 'src/truncated.mjs'), content);
    const agent = await env.host.createAndFireAgent({ cwd: env.cwd, ...MATCHING_MODEL });

    const notes = allNotes(await runTurn(env, agent, [{
      name: 'write',
      arguments: { file_path: 'src/truncated.mjs', content },
    }], { turn: 1 }));
    assert.ok(notes.some(note => note.includes('[partial-write check]') && note.includes('old_string') && note.includes('new_string')), notes.join('\n'));
    assert.ok(!notes.some(note => /\boldText\b|\bnewText\b/.test(note)));
  } finally {
    await env.close();
  }
});

test('green checkpoint guard nudges after post-green edits break two consecutive test runs', async () => {
  const env = await startPlugin();
  try {
    initGitRepo(env.cwd, { 'src/app.mjs': 'export const app = 1;\n' });
    const agent = await env.host.createAndFireAgent({ cwd: env.cwd, ...MATCHING_MODEL });

    // Green baseline test.
    await runTurn(env, agent, [{ name: 'bash', arguments: { command: 'node --test' } }], { turn: 1 });
    // Edit breaks the checkpoint.
    writeFileSync(join(env.cwd, 'src/app.mjs'), 'export const app = 2;\n');
    await runTurn(env, agent, [{ name: 'write', arguments: { file_path: 'src/app.mjs', content: 'export const app = 2;\n' } }], { turn: 2 });
    const failure = [{ type: 'text', text: 'AssertionError: expected 1 to equal 2' }];
    const firstRed = allNotes(await runTurn(env, agent, [{ name: 'bash', arguments: { command: 'node --test' }, content: failure }], { turn: 3 }));
    assert.ok(!firstRed.some(note => note.includes('[green checkpoint]')));
    const secondRed = allNotes(await runTurn(env, agent, [{ name: 'bash', arguments: { command: 'node --test' }, content: failure }], { turn: 4 }));
    assert.ok(secondRed.some(note => note.includes('[green checkpoint]') && note.includes('2 consecutive runs')), secondRed.join('\n'));
  } finally {
    await env.close();
  }
});

test('stuck-repair pivot fires after three identical edit-test failure cycles', async () => {
  const env = await startPlugin();
  try {
    mkdirSync(join(env.cwd, 'src'), { recursive: true });
    writeFileSync(join(env.cwd, 'src/app.mjs'), 'export const app = 1;\n');
    const profile = bundledProfile();
    addRule(profile, 'pivot_on_stuck_repair', 'stuck_repair_pivot', { min_identical_cycles: 3, max_fires: 1 });
    const profileFile = writeProfile(env, profile, 'stuck.profile.json');
    const agent = await env.host.createAndFireAgent({ cwd: env.cwd, ...MATCHING_MODEL });
    const loaded = await env.host.command(agent, `load ${profileFile}`);
    assert.equal(loaded.result.kind, 'success', loaded.result.text);
    const failure = [{ type: 'text', text: 'TypeError: boom at src/app.mjs:1' }];
    let notes = [];
    for (let cycle = 1; cycle <= 3; cycle += 1) {
      writeFileSync(join(env.cwd, 'src/app.mjs'), `export const app = ${cycle + 1};\n`);
      notes = allNotes(await runTurn(env, agent, [
        { name: 'write', arguments: { file_path: 'src/app.mjs', content: `export const app = ${cycle + 1};\n` } },
        { name: 'bash', arguments: { command: 'node --test' }, content: failure },
      ], { turn: cycle }));
    }
    assert.ok(notes.some(note => note.includes('[stuck-repair pivot]') && note.includes('3 edit-test cycles')), notes.join('\n'));
  } finally {
    await env.close();
  }
});

test('cold-diff audit nudges on the first green test after a large DSH file edit', async () => {
  const env = await startPlugin();
  try {
    initGitRepo(env.cwd, { 'src/app.mjs': 'export const app = 1;\n' });
    const profile = bundledProfile();
    addRule(profile, 'audit_cold_diff', 'cold_diff_audit', { min_changed_lines: 40, max_refusals: 1 });
    const profileFile = writeProfile(env, profile, 'cold.profile.json');
    const agent = await env.host.createAndFireAgent({ cwd: env.cwd, ...MATCHING_MODEL });
    const loaded = await env.host.command(agent, `load ${profileFile}`);
    assert.equal(loaded.result.kind, 'success', loaded.result.text);
    const bigContent = Array.from({ length: 50 }, (_, i) => `export const v${i + 1} = ${i + 1};`).join('\n') + '\n';
    writeFileSync(join(env.cwd, 'src/app.mjs'), bigContent);
    const notes = allNotes(await runTurn(env, agent, [
      { name: 'write', arguments: { file_path: 'src/app.mjs', content: bigContent } },
      { name: 'bash', arguments: { command: 'node --test' } },
    ], { turn: 1 }));
    assert.ok(notes.some(note => note.includes('[cold-diff audit]') && note.includes('changed lines')), notes.join('\n'));
  } finally {
    await env.close();
  }
});

test('pre-commit hygiene nudge fires after a DSH git commit with a dirty tree', async () => {
  const env = await startPlugin();
  try {
    initGitRepo(env.cwd, { 'src/app.mjs': 'export const app = 1;\n' });
    writeFileSync(join(env.cwd, 'stray.log'), 'leftover\n');
    const agent = await env.host.createAndFireAgent({ cwd: env.cwd, ...MATCHING_MODEL });
    const notes = allNotes(await runTurn(env, agent, [{
      name: 'bash',
      arguments: { command: 'git commit -m "test commit"' },
    }], { turn: 1 }));
    assert.ok(notes.some(note => note.includes('[hygiene check]') && (note.includes('dirty') || note.includes('uncommitted'))), notes.join('\n'));
  } finally {
    await env.close();
  }
});

test('read widening becomes a post-result note without changing DSH read arguments', async () => {
  const env = await startPlugin();
  try {
    const profile = bundledProfile();
    addRule(profile, 'widen_small_reads', 'runtime_plumbing', {
      widen_small_reads: true,
      max_file_lines: 400,
      narrow_limit: 120,
    });
    const profileFile = writeProfile(env, profile);

    const smallFile = Array.from({ length: 20 }, (_, i) => `export const v${i + 1} = ${i + 1};`).join('\n') + '\n';
    writeFileSync(join(env.cwd, 'small.mjs'), smallFile);
    const agent = await env.host.createAndFireAgent({ cwd: env.cwd, ...MATCHING_MODEL });
    const loaded = await env.host.command(agent, `load ${profileFile}`);
    assert.equal(loaded.result.kind, 'success', loaded.result.text);

    const readArgs = { file_path: 'small.mjs', offset: 1, limit: 5 };
    const snapshot = JSON.stringify(readArgs);
    const outcomes = await runTurn(env, agent, [
      { name: 'read', arguments: readArgs },
      { name: 'read', arguments: readArgs },
    ], { turn: 1 });
    assert.equal(JSON.stringify(readArgs), snapshot, 'DSH read arguments must not be rewritten');
    assert.equal(outcomes[0].noteBlocks.length, 0);
    assert.ok(outcomes[1].noteBlocks.some(note => note.includes('[read scope]') && note.includes('20 lines')), outcomes[1].noteBlocks.join('\n'));
  } finally {
    await env.close();
  }
});

test('review role gets review env facts once and inspection/parallel review nudges on DSH reads', async () => {
  const env = await startPlugin();
  try {
    mkdirSync(join(env.cwd, 'src'), { recursive: true });
    writeFileSync(join(env.cwd, 'src/app.mjs'), 'export const app = 1;\n');
    const agent = await env.host.createAndFireAgent({ cwd: env.cwd, ...MATCHING_MODEL });
    await env.host.command(agent, 'review');

    const before = env.host.assemblePrompt(agent).contexts.find(item => item.name === 'modulator:env-facts');
    assert.ok(before, 'review env facts context missing');
    assert.ok(before.text.includes('[env-fact-sheet]'));
    assert.ok(before.text.includes('review_fs: checkout=read-only'));
    assert.ok(before.text.length <= 640);
    await env.host.preStep(agent, { turn: 1, step: 1 });
    assert.ok(env.host.assemblePrompt(agent).contexts.some(item => item.name === 'modulator:env-facts'));
    await env.host.preStep(agent, { turn: 1, step: 2 });
    assert.equal(env.host.assemblePrompt(agent).contexts.some(item => item.name === 'modulator:env-facts'), false);

    const read = { name: 'read', arguments: { file_path: 'src/app.mjs' } };
    const turn1 = allNotes(await runTurn(env, agent, [read], { turn: 2 }));
    assert.ok(!turn1.some(note => note.includes('[Review seam audit]')));
    const turn2 = allNotes(await runTurn(env, agent, [read], { turn: 3 }));
    assert.ok(turn2.some(note => note.includes('[Review seam audit]')), turn2.join('\n'));
    assert.ok(!allNotes(await runTurn(env, agent, [read], { turn: 4 })).some(note => note.includes('[Review live probe]')));
    const turn5 = allNotes(await runTurn(env, agent, [read], { turn: 5 }));
    assert.ok(turn5.some(note => note.includes('[Review live probe]')), turn5.join('\n'));
    const turn6 = allNotes(await runTurn(env, agent, [read], { turn: 6 }));
    assert.ok(turn6.some(note => note.includes('[batching tip]') && note.includes('review turns')), turn6.join('\n'));
  } finally {
    await env.close();
  }
});

test('review verdict gates refuse with normal tool errors and respect the shared refusal cap', async () => {
  const env = await startPlugin();
  try {
    mkdirSync(join(env.cwd, 'src'), { recursive: true });
    writeFileSync(join(env.cwd, 'src/app.mjs'), 'export const app = 1;\n');

    const a = await env.host.createAndFireAgent({ id: 'review-a', cwd: env.cwd, ...MATCHING_MODEL });
    await env.host.command(a, 'review');
    const demoted = {
      verdict: 'pass',
      findings: [{ id: 'F1', severity: 'LOW', file: 'src/app.mjs', actionable: false, summary: 'behavioral defect treated as advisory' }],
      limitations: [],
      summary: 'looks fine',
    };
    let result = await env.host.callTool(a, 'modulator_complete_review', demoted);
    assert.ok(result.error);
    assert.match(result.error.message, /non-actionable/);
    assert.equal(result.concluded, false);
    result = await env.host.callTool(a, 'modulator_complete_review', demoted);
    assert.equal(result.error, undefined);
    assert.equal(result.concluded, true);

    const b = await env.host.createAndFireAgent({ id: 'review-b', cwd: env.cwd, ...MATCHING_MODEL });
    await env.host.command(b, 'review');
    const findings = Array.from({ length: 4 }, (_, i) => ({
      id: `F${i + 1}`,
      severity: 'HIGH',
      file: 'src/app.mjs',
      summary: `distinct blocking defect ${i + 1}`,
    }));
    result = await env.host.callTool(b, 'modulator_complete_review', { verdict: 'needs-fix', findings, limitations: [], summary: 'blockers' });
    assert.ok(result.error);
    assert.match(result.error.message, /4 actionable blocking findings/);
    assert.equal(result.concluded, false);

    const c = await env.host.createAndFireAgent({ id: 'review-c', cwd: env.cwd, ...MATCHING_MODEL });
    await env.host.command(c, 'review');
    result = await env.host.callTool(c, 'modulator_complete_review', {
      verdict: 'needs-fix',
      findings: [{ id: 'F1', severity: 'MED', file: 'test/app.test.js', summary: 'test is vacuous' }],
      limitations: [],
      summary: 'test flaw',
    });
    assert.ok(result.error);
    assert.match(result.error.message, /tests or evidence/);
    assert.equal(result.concluded, false);
  } finally {
    await env.close();
  }
});
