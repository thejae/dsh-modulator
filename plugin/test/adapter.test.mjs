import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply } from '../index.js';
import { createFakeHost } from './fake-dsh.mjs';

const MATCHING_MODEL = { provider: 'deepseek-official', model: 'deepseek-flash' };

async function startPlugin(rawConfig = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-mod-home-'));
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-mod-cwd-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const host = createFakeHost();
  await apply(host.ctx, rawConfig);
  return {
    host,
    home,
    cwd,
    async close() {
      host.disposePlugin();
      if (previousHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

function initGitRepo(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'sample' }));
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

function makeComplexSpec() {
  const requirements = Array.from({ length: 5 }, (_, i) => [
    `## REQ-${i + 1}: Requirement ${i + 1}`,
    '',
    `The cache engine must satisfy behavioral requirement ${i + 1} under TTL expiry, capacity eviction, and boundary conditions.`,
    'It must preserve baseline behavior and reject invalid inputs deterministically.',
    '',
  ].join('\n')).join('\n');
  const filler = Array.from({ length: 45 }, (_, i) => `Clause note ${i + 1}: deterministic behavior is required across all documented edge cases.`).join('\n');
  return [
    '# TTL Cache Engine',
    '',
    '## Overview & Scope',
    '',
    'Target files: `src/app.mjs`, `test/app.test.mjs`.',
    '',
    '## Shared Contracts',
    '',
    '`createCache(options)` returns the documented cache facade.',
    '',
    requirements,
    filler,
    '',
    '## Acceptance & Verification',
    '',
    'Run `node --test test/app.test.mjs` and confirm every requirement passes.',
    '',
  ].join('\n');
}

test('bundle startup registers one global listener, command, skills, and runs a per-agent ambient lifecycle', async () => {
  const env = await startPlugin();
  try {
    assert.equal(env.host.agentListenerCount('agent/created'), 1);
    assert.deepEqual(env.host.skills().map(skill => skill.name).sort(), ['modulator-build', 'modulator-review', 'modulator-spec']);
    assert.ok(env.host.commandNames().includes('modulator'));

    const agent = await env.host.createAndFireAgent({ cwd: env.cwd, ...MATCHING_MODEL });
    assert.equal(env.host.agentListenerCount('agent/created'), 1);
    for (const event of ['agent/pre-step', 'tools/pre-execute', 'tools/post-execute', 'agent/turn-stopping']) {
      assert.ok(env.host.listenerCount(event, agent) >= 1, `${event} hook missing`);
    }

    let result = await env.host.command(agent, 'status');
    assert.equal(result.result.kind, 'success');
    assert.match(result.result.text, /role: ambient/);
    assert.match(result.result.text, /deepseek-official-v2/);
    assert.match(result.result.text, /matched/);
    assert.match(result.result.text, /telemetry:/);

    // Ambient has no turn-0 task contract section, but gets the one-time env facts.
    assert.equal(env.host.sectionsFor(agent).length, 0);
    const assembled = env.host.assemblePrompt(agent);
    assert.ok(assembled.contexts.some(item => item.name === 'modulator:env-facts' && item.text.includes('[env-fact-sheet]')));

    await env.host.preStep(agent, { turn: 1, step: 1 });
    const afterFirstStep = env.host.assemblePrompt(agent);
    assert.ok(afterFirstStep.contexts.some(item => item.name === 'modulator:env-facts' && item.text.includes('[env-fact-sheet]')));

    // Second step of the turn drops the one-time context.
    await env.host.preStep(agent, { turn: 1, step: 2 });
    assert.equal(env.host.contextsFor(agent).some(item => item.name === 'modulator:env-facts'), false);
    assert.equal(env.host.assemblePrompt(agent).contexts.some(item => item.name === 'modulator:env-facts'), false);

    result = await env.host.command(agent, 'status');
    assert.match(result.result.text, /turns: 1/);
  } finally {
    await env.close();
  }
});

test('per-agent roles and hooks are isolated; denies never ask; review tool concludes the turn', async () => {
  const env = await startPlugin();
  try {
    const a = await env.host.createAndFireAgent({ id: 'agent-a', cwd: env.cwd, ...MATCHING_MODEL });
    const b = await env.host.createAndFireAgent({ id: 'agent-b', cwd: env.cwd, ...MATCHING_MODEL });

    let result = await env.host.command(a, 'build');
    assert.equal(result.result.kind, 'success');
    result = await env.host.command(b, 'off');
    assert.equal(result.result.kind, 'success');

    assert.deepEqual(env.host.toolNamesFor(a), ['modulator_artifact', 'modulator_complete_build']);
    assert.deepEqual(env.host.toolNamesFor(b), []);
    const sectionsA = env.host.sectionsFor(a);
    assert.equal(sectionsA.length, 1);
    assert.match(sectionsA[0].text, /modulator_complete_build/);
    assert.equal(env.host.sectionsFor(b).length, 0);

    const denied = await env.host.preExecute(a, { name: 'bash', arguments: { command: 'find / -name secret' } });
    assert.equal(denied.decision.kind, 'deny');
    assert.match(denied.decision.reason, /\[safety\]/);
    assert.notEqual(denied.decision.kind, 'ask');

    const allowed = await env.host.preExecute(b, { name: 'bash', arguments: { command: 'find / -name secret' } });
    assert.equal(allowed.decision.kind, 'allow');

    result = await env.host.command(a, 'status');
    assert.match(result.result.text, /"denies":1/);
    result = await env.host.command(b, 'status');
    assert.match(result.result.text, /"denies":0/);

    result = await env.host.command(b, 'review');
    assert.equal(result.result.kind, 'success');
    assert.deepEqual(env.host.toolNamesFor(a), ['modulator_artifact', 'modulator_complete_build']);
    assert.deepEqual(env.host.toolNamesFor(b), ['modulator_artifact', 'modulator_complete_review']);
    assert.equal(env.host.sectionsFor(b).length, 0);

    const completed = await env.host.callTool(b, 'modulator_complete_review', {
      verdict: 'pass',
      findings: [],
      limitations: [],
      summary: 'Reviewed cleanly.',
    });
    assert.equal(completed.error, undefined);
    assert.equal(completed.concluded, true);
    assert.match(completed.final.content[0].text, /Review completion accepted \(verdict: pass, findings: 0\)/);

    result = await env.host.command(a, 'off');
    assert.equal(result.result.kind, 'success');
    assert.deepEqual(env.host.toolNamesFor(a), []);
    assert.equal(env.host.sectionsFor(a).length, 0);
    const allowedAfterOff = await env.host.preExecute(a, { name: 'bash', arguments: { command: 'find / -name secret' } });
    assert.equal(allowedAfterOff.decision.kind, 'allow');
  } finally {
    await env.close();
  }
});

test('build task-contract gate uses DSH edit arguments and scratch artifacts live outside the checkout', async () => {
  const env = await startPlugin();
  try {
    mkdirSync(join(env.cwd, 'src'), { recursive: true });
    mkdirSync(join(env.cwd, 'test'), { recursive: true });
    writeFileSync(join(env.cwd, 'src/app.mjs'), 'export const app = 1;\n');
    writeFileSync(join(env.cwd, 'test/app.test.mjs'), '// test placeholder\n');
    const specPath = join(env.cwd, 'spec.md');
    writeFileSync(specPath, makeComplexSpec());

    const agent = await env.host.createAndFireAgent({ cwd: env.cwd, ...MATCHING_MODEL });
    let result = await env.host.command(agent, 'build');
    assert.equal(result.result.kind, 'success');
    result = await env.host.command(agent, 'spec spec.md');
    assert.equal(result.result.kind, 'success');
    assert.match(result.result.text, /5 reqs/);
    assert.match(result.result.text, /hard/);

    // Production edit before the matrix is denied using DSH `file_path` input.
    let pre = await env.host.preExecute(agent, {
      name: 'edit',
      arguments: { file_path: 'src/app.mjs', old_string: 'app = 1', new_string: 'app = 2' },
    });
    assert.equal(pre.decision.kind, 'deny');
    assert.match(pre.decision.reason, /Requirements-to-Test Matrix/);

    // Test-file edits bypass the production pre-edit gate.
    pre = await env.host.preExecute(agent, {
      name: 'edit',
      arguments: { file_path: 'test/app.test.mjs', old_string: 'placeholder', new_string: 'real' },
    });
    assert.equal(pre.decision.kind, 'allow');

    // Invalid artifact payload fails as an isError tool result.
    let toolResult = await env.host.callTool(agent, 'modulator_artifact', { kind: 'matrix', payload: '{}' });
    assert.ok(toolResult.error);
    assert.equal(toolResult.final.isError, true);
    assert.equal(toolResult.concluded, false);

    const matrix = {
      requirements: Array.from({ length: 5 }, (_, i) => ({
        id: `REQ-${i + 1}`,
        clause: `Behavioral clause ${i + 1} is delivered and tested.`,
        edge_or_fault_cases: ['boundary and fault path'],
        planned_test_file: 'test/app.test.mjs',
        verification_command: 'node --test test/app.test.mjs',
      })),
    };
    toolResult = await env.host.callTool(agent, 'modulator_artifact', {
      kind: 'matrix',
      payload: JSON.stringify(matrix),
    });
    assert.equal(toolResult.error, undefined);
    assert.equal(toolResult.value.ok, true);
    assert.ok(toolResult.value.path.startsWith(join(env.home, 'modulator-scratch')));

    // Once the matrix exists, the production edit is allowed.
    pre = await env.host.preExecute(agent, {
      name: 'edit',
      arguments: { file_path: 'src/app.mjs', old_string: 'app = 1', new_string: 'app = 2' },
    });
    assert.equal(pre.decision.kind, 'allow');

    // Done-done gate refuses the first completion attempt (missing certification/test proof),
    // then the shared refusal cap allows the resubmission to conclude.
    let completion = await env.host.callTool(agent, 'modulator_complete_build', {
      summary: 'Delivered the cache engine.',
      tests_run: [],
    });
    assert.ok(completion.error);
    assert.match(completion.error.message, /done-done|junior-protocol/i);
    assert.equal(completion.concluded, false);
    completion = await env.host.callTool(agent, 'modulator_complete_build', {
      summary: 'Delivered the cache engine.',
      tests_run: [],
    });
    assert.equal(completion.error, undefined);
    assert.equal(completion.concluded, true);
  } finally {
    await env.close();
  }
});

test('configured specPath loads a spec for build and review roles', async () => {
  const buildEnv = await startPlugin({
    role: 'build',
    specPath: 'SPEC.md',
  });
  try {
    mkdirSync(join(buildEnv.cwd, 'src'), { recursive: true });
    writeFileSync(join(buildEnv.cwd, 'src/app.mjs'), 'export const app = 1;\n');
    writeFileSync(join(buildEnv.cwd, 'SPEC.md'), makeComplexSpec());

    const agent = await buildEnv.host.createAndFireAgent({ cwd: buildEnv.cwd, ...MATCHING_MODEL });
    let status = await buildEnv.host.command(agent, 'status');
    assert.match(status.result.text, /role: build/);
    assert.match(status.result.text, /spec: .*SPEC\.md/);
    assert.match(status.result.text, /5 reqs/);
    assert.ok(buildEnv.host.toolNamesFor(agent).includes('modulator_complete_build'));

    // The loaded spec activates the junior-protocol pre-edit gate.
    const pre = await buildEnv.host.preExecute(agent, {
      name: 'edit',
      arguments: { file_path: 'src/app.mjs', old_string: 'app = 1', new_string: 'app = 2' },
    });
    assert.equal(pre.decision.kind, 'deny');
    assert.match(pre.decision.reason, /Requirements-to-Test Matrix/);
  } finally {
    await buildEnv.close();
  }

  const reviewEnv = await startPlugin({
    role: 'review',
    specPath: 'SPEC.md',
  });
  try {
    writeFileSync(join(reviewEnv.cwd, 'SPEC.md'), makeComplexSpec());
    const agent = await reviewEnv.host.createAndFireAgent({ cwd: reviewEnv.cwd, ...MATCHING_MODEL });
    const status = await reviewEnv.host.command(agent, 'status');
    assert.match(status.result.text, /role: review/);
    assert.match(status.result.text, /5 reqs/);
    assert.ok(reviewEnv.host.toolNamesFor(agent).includes('modulator_complete_review'));
  } finally {
    await reviewEnv.close();
  }
});

test('missing configured specPath fails closed without crashing or running unprotected', async () => {
  const env = await startPlugin({
    role: 'build',
    specPath: 'missing-spec.md',
  });
  try {
    writeFileSync(join(env.cwd, 'src.mjs'), 'export const x = 1;\n');
    const agent = await env.host.createAndFireAgent({ cwd: env.cwd, ...MATCHING_MODEL });
    const status = await env.host.command(agent, 'status');
    assert.match(status.result.text, /spec: error/);
    assert.match(status.result.text, /active: no/);
    assert.deepEqual(env.host.toolNamesFor(agent), []);

    const pre = await env.host.preExecute(agent, {
      name: 'edit',
      arguments: { file_path: 'src.mjs', old_string: 'x = 1', new_string: 'x = 2' },
    });
    assert.equal(pre.decision.kind, 'deny');
    assert.match(pre.decision.reason, /could not be loaded/);
    assert.match(pre.decision.reason, /fail closed/);
  } finally {
    await env.close();
  }
});

test('post-execute appends notes on activity and is byte-silent otherwise', async () => {
  const env = await startPlugin();
  try {
    const agent = await env.host.createAndFireAgent({ cwd: env.cwd, ...MATCHING_MODEL });
    await env.host.preStep(agent, { turn: 1, step: 1 });

    // Shell patch attempt produces an appended note (not a deny, no user prompt).
    const shell = await env.host.preExecute(agent, { name: 'bash', arguments: { command: 'sed -i s/a/b/ x.js' } });
    assert.equal(shell.decision.kind, 'allow');
    const noted = await env.host.postExecute(agent, shell.exec, { content: [{ type: 'text', text: 'ok' }] });
    assert.equal(noted.decision.kind, 'accept');
    assert.ok(Array.isArray(noted.decision.content));
    assert.equal(noted.decision.content.length, 2);
    assert.match(noted.decision.content[1].text, /\[edit-tool notice\]/);

    // Clean read result: the hook returns the downstream decision untouched.
    const clean = await env.host.preExecute(agent, { name: 'read', arguments: { file_path: 'missing-no-trigger.txt' } });
    const silent = await env.host.postExecute(agent, clean.exec, { content: [{ type: 'text', text: '{"name":"sample"}' }] });
    assert.deepEqual(silent.decision, { kind: 'accept' });
    assert.equal(Object.hasOwn(silent.decision, 'content'), false);

    const status = await env.host.command(agent, 'status');
    assert.match(status.result.text, /"notesInjected":1/);
  } finally {
    await env.close();
  }
});

test('settle nudge steers the agent once through agent.steer for build role', async () => {
  const env = await startPlugin();
  try {
    const agent = await env.host.createAndFireAgent({ cwd: env.cwd, ...MATCHING_MODEL });
    await env.host.command(agent, 'build');
    await env.host.preStep(agent, { turn: 1, step: 1 });
    await env.host.turnStopping(agent, 1);
    assert.equal(agent.steered.length, 1);
    assert.match(agent.steered[0].content[0].text, /modulator_complete_build/);
    assert.equal(agent.steered[0].source.kind, 'modulator');
    // Fires at most once per session.
    await env.host.preStep(agent, { turn: 2, step: 1 });
    await env.host.turnStopping(agent, 2);
    assert.equal(agent.steered.length, 1);
  } finally {
    await env.close();
  }
});

test('build completion tool accepts and concludes the turn on a clean checkout', async () => {
  const env = await startPlugin();
  try {
    initGitRepo(env.cwd);
    const agent = await env.host.createAndFireAgent({ cwd: env.cwd, ...MATCHING_MODEL });
    await env.host.command(agent, 'build');
    await env.host.preStep(agent, { turn: 1, step: 1 });
    const completed = await env.host.callTool(agent, 'modulator_complete_build', {
      summary: 'Delivered the documented change.',
      tests_run: ['node --test'],
      notes: 'none',
    });
    assert.equal(completed.error, undefined);
    assert.equal(completed.concluded, true);
    assert.match(completed.final.content[0].text, /Build completion accepted/);
    // Once completed, the settle guard stays silent.
    await env.host.turnStopping(agent, 1);
    assert.equal(agent.steered.length, 0);
  } finally {
    await env.close();
  }
});

test('invalid or mismatched profile pins fail closed and can be recovered through /modulator load', async () => {
  const env = await startPlugin({ profileSha256: '0'.repeat(64) });
  try {
    const agent = await env.host.createAndFireAgent({ cwd: env.cwd, ...MATCHING_MODEL });
    let result = await env.host.command(agent, 'status');
    assert.match(result.result.text, /profile: error/);
    assert.match(result.result.text, /SHA-256 mismatch/);
    assert.match(result.result.text, /active: no/);
    assert.deepEqual(env.host.toolNamesFor(agent), []);
    assert.equal(env.host.sectionsFor(agent).length, 0);

    result = await env.host.command(agent, 'build');
    assert.equal(result.result.kind, 'success');
    assert.deepEqual(env.host.toolNamesFor(agent), []);
    const allowed = await env.host.preExecute(agent, { name: 'bash', arguments: { command: 'find / -name secret' } });
    assert.equal(allowed.decision.kind, 'allow');

    result = await env.host.command(agent, 'load deepseek-official-v2');
    assert.equal(result.result.kind, 'success');
    assert.match(result.result.text, /deepseek-official-v2/);
    assert.deepEqual(env.host.toolNamesFor(agent), ['modulator_artifact', 'modulator_complete_build']);
    const denied = await env.host.preExecute(agent, { name: 'bash', arguments: { command: 'find / -name secret' } });
    assert.equal(denied.decision.kind, 'deny');

    result = await env.host.command(agent, 'load deepseek-official-v2 not-a-sha');
    assert.equal(result.result.kind, 'error');
    assert.match(result.result.text, /invalid SHA-256 pin/);

    // Relative file paths resolve against the invoking agent's working directory.
    writeFileSync(join(env.cwd, 'local.profile.json'), readFileSync(new URL('../../profiles/deepseek-official-v2.profile.json', import.meta.url)));
    result = await env.host.command(agent, 'load local.profile.json');
    assert.equal(result.result.kind, 'success');
    result = await env.host.command(agent, 'status');
    assert.match(result.result.text, /matched/);

    // A pin mismatch on reload fails closed and deactivates the agent.
    result = await env.host.command(agent, `load local.profile.json ${'0'.repeat(64)}`);
    assert.equal(result.result.kind, 'error');
    assert.match(result.result.text, /SHA-256 mismatch/);
    result = await env.host.command(agent, 'status');
    assert.match(result.result.text, /active: no/);
    assert.deepEqual(env.host.toolNamesFor(agent), []);
  } finally {
    await env.close();
  }
});

test('unmatched model stays inactive until a pre-step reports a matching selection', async () => {
  const env = await startPlugin();
  try {
    const agent = await env.host.createAndFireAgent({
      cwd: env.cwd,
      provider: 'isoquant',
      model: 'deepseek-v4.1-flash',
    });
    let result = await env.host.command(agent, 'status');
    assert.match(result.result.text, /active: no/);
    assert.match(result.result.text, /unmatched for current model/);
    assert.equal(env.host.contextsFor(agent).some(item => item.name === 'modulator:env-facts'), false);

    env.host.setModel(agent, MATCHING_MODEL);
    await env.host.preStep(agent, { turn: 1, step: 1 });
    result = await env.host.command(agent, 'status');
    assert.match(result.result.text, /active: yes/);
    assert.match(result.result.text, /matched/);

    env.host.setModel(agent, { provider: 'deepseek-official', model: 'deepseek-v4-pro' });
    await env.host.preStep(agent, { turn: 1, step: 2 });
    result = await env.host.command(agent, 'status');
    assert.match(result.result.text, /active: no/);
    assert.match(result.result.text, /unmatched for current model/);
  } finally {
    await env.close();
  }
});

test('shadow mode records would-have-fired telemetry without injecting blocks, notes, or context', async () => {
  const env = await startPlugin({ shadow: true, role: 'build' });
  try {
    const agent = await env.host.createAndFireAgent({ cwd: env.cwd, ...MATCHING_MODEL });
    assert.equal(env.host.sectionsFor(agent).length, 0);
    assert.equal(env.host.contextsFor(agent).some(item => item.name === 'modulator:env-facts'), false);
    // Contract tools are still registered so a shadowed session can exercise them.
    assert.deepEqual(env.host.toolNamesFor(agent), ['modulator_artifact', 'modulator_complete_build']);

    const denied = await env.host.preExecute(agent, { name: 'bash', arguments: { command: 'find / -name secret' } });
    assert.equal(denied.decision.kind, 'allow');
    const shell = await env.host.preExecute(agent, { name: 'bash', arguments: { command: 'sed -i s/a/b/ x.js' } });
    const audit = await env.host.postExecute(agent, shell.exec, { content: [{ type: 'text', text: 'ok' }] });
    assert.deepEqual(audit.decision, { kind: 'accept' });

    await env.host.preStep(agent, { turn: 1, step: 1 });
    await env.host.turnStopping(agent, 1);
    assert.equal(agent.steered.length, 0);

    const status = await env.host.command(agent, 'status');
    assert.match(status.result.text, /shadow mode/);
    assert.match(status.result.text, /wouldHaveFired: \{.*"broad_traversal_guard":1/);
    assert.match(status.result.text, /"env_fact_sheet":1/);
    assert.match(status.result.text, /"notesInjected":0/);
  } finally {
    await env.close();
  }
});

test('plugin unload removes global listeners, command, skills, and per-agent registrations', async () => {
  const env = await startPlugin();
  try {
    const agent = await env.host.createAndFireAgent({ cwd: env.cwd, ...MATCHING_MODEL });
    await env.host.command(agent, 'build');
    assert.ok(env.host.listenerCount('agent/pre-step', agent) >= 1);
    assert.ok(env.host.toolNamesFor(agent).length > 0);

    env.host.disposePlugin();
    assert.equal(env.host.agentListenerCount('agent/created'), 0);
    assert.equal(env.host.listenerCount('agent/pre-step', agent), 0);
    assert.equal(env.host.listenerCount('tools/pre-execute', agent), 0);
    assert.deepEqual(env.host.toolNamesFor(agent), []);
    assert.equal(env.host.sectionsFor(agent).length, 0);
    assert.equal(env.host.skills().length, 0);
    assert.deepEqual(env.host.commandNames(), []);
  } finally {
    await env.close();
  }
});

test('plugin attaches to agents already live at enable/reload without duplicate hooks', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-mod-home-'));
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-mod-cwd-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const host = createFakeHost();
  const agent = host.createAgent({ id: 'live-agent', cwd, ...MATCHING_MODEL });
  try {
    assert.equal(host.listenerCount('agent/pre-step', agent), 0);
    await apply(host.ctx, {});

    const hookEvents = ['agent/pre-step', 'tools/pre-execute', 'tools/post-execute', 'agent/turn-stopping'];
    for (const event of hookEvents) {
      assert.equal(host.listenerCount(event, agent), 1, `${event} should be attached exactly once`);
    }
    let status = await host.command(agent, 'status');
    assert.match(status.result.text, /active: yes/);

    // A later agent/created for the same agent (e.g. resume) must not duplicate hooks.
    await host.fireCreated(agent, 'resume');
    for (const event of hookEvents) {
      assert.equal(host.listenerCount(event, agent), 1, `${event} duplicated after agent/created`);
    }
    assert.equal(host.agentListenerCount('agent/created'), 1);

    status = await host.command(agent, 'build');
    assert.equal(status.result.kind, 'success');
    assert.deepEqual(host.toolNamesFor(agent), ['modulator_artifact', 'modulator_complete_build']);
  } finally {
    host.disposePlugin();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});
