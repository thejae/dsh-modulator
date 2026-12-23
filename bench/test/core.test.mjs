import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  buildSummary,
  classifyPhase,
  computeCost,
  detectInfraError,
  extractMetrics,
  extractMetricsFromJsonl,
  parseJsonl,
  planAttempts,
  planCodingPhases,
  priceForModel,
  renderSummaryMarkdown,
  shouldRunRepair,
  taskWeightedPassRate,
} from '../lib/core.mjs';
import { parseArgs, runAbDsh } from '../lib/runner.mjs';

const jsonl = events => events.map(event => JSON.stringify(event)).join('\n') + '\n';

test('parses headless JSONL events into metrics and review payload', () => {
  const text = [
    JSON.stringify({ type: 'status', phase: 'turn_start', turn: 1 }),
    JSON.stringify({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, cacheReadTokens: 40 } }),
    JSON.stringify({ type: 'tool_call', callId: 'c1', tool: 'read', input: { file_path: 'a' } }),
    JSON.stringify({ type: 'tool_call', callId: 'c2', tool: 'modulator_complete_review', input: '{"verdict":"needs-fix","findings":[{"file":"src/format.mjs","summary":"1000 vs 1024"}],"summary":"one defect"}' }),
    JSON.stringify({ type: 'tool_result', callId: 'c1', status: 'error' }),
    JSON.stringify({ type: 'status', phase: 'step_end', turn: 1, step: 2 }),
    JSON.stringify({ type: 'status', phase: 'turn_end', turn: 1 }),
    JSON.stringify({ type: 'final', reason: { kind: 'completed' } }),
    'not-json',
  ].join('\n');

  const parsed = parseJsonl(text);
  assert.equal(parsed.events.length, 8);
  assert.equal(parsed.parseErrors, 1);

  const metrics = extractMetrics(parsed.events);
  assert.equal(metrics.turns, 1);
  assert.equal(metrics.steps, 2);
  assert.equal(metrics.usageEvents, 1);
  assert.equal(metrics.missingUsageEvents, 1);
  assert.equal(metrics.toolCalls, 2);
  assert.equal(metrics.toolErrors, 1);
  assert.equal(metrics.inputTokens, 100);
  assert.equal(metrics.outputTokens, 20);
  assert.equal(metrics.cacheReadTokens, 40);
  assert.equal(metrics.completed, true);
  assert.equal(metrics.pluginActivated, true);
  assert.equal(metrics.pluginToolCalls, 1);
  assert.equal(metrics.completeReviewCalls, 1);
  assert.equal(metrics.reviewVerdict, 'needs-fix');
  assert.equal(metrics.reviewFindings.length, 1);
  assert.equal(metrics.reviewSummary, 'one defect');
  assert.equal(metrics.reviewSubmitted, true);
});

test('classifies phase completion and timeouts', () => {
  const completed = extractMetricsFromJsonl(jsonl([{ type: 'final', reason: { kind: 'completed' } }]));
  const incomplete = extractMetricsFromJsonl(jsonl([{ type: 'final', reason: { kind: 'max-steps' } }]));
  assert.deepEqual(classifyPhase({ exitCode: 0, metrics: completed }), { completed: true, failureKind: null });
  assert.deepEqual(classifyPhase({ exitCode: 0, metrics: incomplete }), { completed: false, failureKind: 'incomplete' });
  assert.deepEqual(classifyPhase({ exitCode: 1, metrics: completed }), { completed: false, failureKind: 'exit' });
  assert.deepEqual(classifyPhase({ exitCode: null, metrics: incomplete, timedOut: true }), { completed: false, failureKind: 'timeout' });
  assert.deepEqual(classifyPhase({ exitCode: null, metrics: completed, signal: 'SIGKILL' }), { completed: false, failureKind: 'signal' });
});

test('--review-repair applies only to profiled coding attempts', () => {
  assert.deepEqual(
    planCodingPhases({ role: 'build', arm: 'dsh-baseline', reviewRepair: true }),
    [{ kind: 'build', plugin: false }],
  );
  assert.deepEqual(
    planCodingPhases({ role: 'build', arm: 'dsh-profiled', reviewRepair: true }),
    [{ kind: 'build', plugin: true }, { kind: 'review', plugin: true }],
  );
  assert.deepEqual(
    planCodingPhases({ role: 'build', arm: 'dsh-profiled', reviewRepair: false }),
    [{ kind: 'build', plugin: true }],
  );
  assert.deepEqual(
    planCodingPhases({ role: 'review', arm: 'dsh-baseline', reviewRepair: true }),
    [{ kind: 'review', plugin: false }],
  );
  assert.deepEqual(
    planCodingPhases({ role: 'review', arm: 'dsh-profiled', reviewRepair: true }),
    [{ kind: 'review', plugin: true }],
  );
  // Baseline must never be repaired, even with a needs-fix verdict.
  assert.equal(
    shouldRunRepair({
      role: 'build',
      arm: 'dsh-baseline',
      reviewRepair: true,
      reviewVerdict: 'needs-fix',
      findings: [{ file: 'src/wrap.mjs', summary: 'bug' }],
      repairsDone: 0,
      maxRepairs: 1,
    }),
    false,
  );
  // Profiled repairs only actionable non-evidence findings, once by default.
  assert.equal(
    shouldRunRepair({
      role: 'build',
      arm: 'dsh-profiled',
      reviewRepair: true,
      reviewVerdict: 'needs-fix',
      findings: [{ file: 'src/format.mjs', summary: '1000 vs 1024' }],
      repairsDone: 0,
      maxRepairs: 1,
    }),
    true,
  );
  assert.equal(
    shouldRunRepair({
      role: 'build',
      arm: 'dsh-profiled',
      reviewRepair: true,
      reviewVerdict: 'needs-fix',
      findings: [{ file: 'test/format.test.mjs', summary: 'test gap only' }],
      repairsDone: 0,
      maxRepairs: 1,
    }),
    false,
  );
  assert.equal(
    shouldRunRepair({
      role: 'build',
      arm: 'dsh-profiled',
      reviewRepair: true,
      reviewVerdict: 'pass',
      findings: [],
      repairsDone: 0,
      maxRepairs: 1,
    }),
    false,
  );
  assert.equal(
    shouldRunRepair({
      role: 'build',
      arm: 'dsh-profiled',
      reviewRepair: true,
      reviewVerdict: 'needs-fix',
      findings: [{ file: 'src/wrap.mjs', summary: 'bug' }],
      repairsDone: 1,
      maxRepairs: 1,
    }),
    false,
  );
});

test('attempts interleave arms per task, not all baselines first', () => {
  const tasks = [{ name: 'coding' }, { name: 'review' }];
  const attempts = planAttempts({ tasks, arms: ['dsh-baseline', 'dsh-profiled'], repeats: 1 });
  assert.deepEqual(
    attempts.map(item => `${item.task.name}:${item.arm}`),
    ['coding:dsh-baseline', 'coding:dsh-profiled', 'review:dsh-profiled', 'review:dsh-baseline'],
  );
  const repeated = planAttempts({ tasks, arms: ['dsh-baseline', 'dsh-profiled'], repeats: 2 });
  assert.equal(repeated.length, 8);
  assert.equal(repeated[0].repeat, 1);
  assert.equal(repeated[4].repeat, 2);
});

test('prices from the Neuralwatt catalog and computes list-price cost', () => {
  const catalog = {
    snapshot: {
      fetchedAt: 1797997828693,
      models: [
        {
          id: 'deepseek-v4.1-flash',
          pricing: { inputPerMillion: 0.15, outputPerMillion: 0.6, cachedInputPerMillion: 0.015, currency: 'USD', pricingTbd: false },
        },
      ],
    },
  };
  const price = priceForModel(catalog, 'neuralwatt/deepseek-v4.1-flash');
  assert.equal(price.modelId, 'deepseek-v4.1-flash');
  assert.equal(price.catalogFetchedAt, 1797997828693);
  const cost = computeCost({ inputTokens: 1_000_000, cacheReadTokens: 1_000_000, outputTokens: 1_000_000 }, price);
  assert.equal(cost, 0.765);
  assert.equal(computeCost({ inputTokens: 10 }, null), null);
  assert.equal(
    computeCost({ inputTokens: 1000 }, { pricingTbd: true, inputPerMillion: 1, cachedInputPerMillion: 0, outputPerMillion: 0 }),
    null,
  );
});

test('detects profiled activation failures and baseline plugin leakage', () => {
  assert.equal(
    detectInfraError({ arm: 'dsh-profiled', phases: [{ pluginToolCalls: 0 }] }).infraError,
    true,
  );
  assert.equal(
    detectInfraError({ arm: 'dsh-profiled', phases: [{ pluginToolCalls: 1 }] }).infraError,
    false,
  );
  assert.equal(
    detectInfraError({ arm: 'dsh-baseline', phases: [{ pluginToolCalls: 1 }] }).infraError,
    true,
  );
  assert.equal(
    detectInfraError({ arm: 'dsh-baseline', phases: [{ pluginToolCalls: 0 }] }).infraError,
    false,
  );
});

test('report selects latest by start time, excludes infra runs, keeps timeouts as failures', () => {
  const base = { model: 'neuralwatt/deepseek-v4.1-flash', task: 'coding', role: 'build', repeat: 1, wallMs: 1000, turns: 1, toolCalls: 1, inputTokens: 100, cacheReadTokens: 10, outputTokens: 20, costUsd: 0.001 };
  const results = [
    { ...base, arm: 'dsh-baseline', pass: true, startedAt: '2026-12-23T01:00:00Z', finishedAt: '2026-12-23T01:02:00Z' },
    { ...base, arm: 'dsh-baseline', pass: false, startedAt: '2026-12-23T02:00:00Z', finishedAt: '2026-12-23T02:02:00Z', status: 'timeout' },
    { ...base, arm: 'dsh-profiled', pass: true, infraError: true, infraErrorMessage: 'plugin never activated', startedAt: '2026-12-23T01:00:00Z' },
    { ...base, arm: 'dsh-profiled', pass: true, startedAt: '2026-12-23T02:00:00Z' },
    { ...base, task: 'review', role: 'review', arm: 'dsh-profiled', pass: false, infraError: true, infraErrorMessage: 'plugin never activated', startedAt: '2026-12-23T02:00:00Z' },
  ];
  const summary = buildSummary(results);
  assert.equal(summary.allRuns, 5);
  assert.equal(summary.selectedRuns, 3);
  assert.equal(summary.validRuns, 2);
  assert.equal(summary.invalidRuns.length, 1);
  assert.equal(summary.invalidRuns[0].arm, 'dsh-profiled');
  assert.equal(summary.invalidRuns[0].task, 'review');
  const baseline = summary.models[0].arms['dsh-baseline'];
  assert.equal(baseline.attempts, 1);
  assert.equal(baseline.passRate, 0);
  const profiled = summary.models[0].arms['dsh-profiled'];
  assert.equal(profiled.attempts, 1);
  assert.equal(profiled.passRate, 1);
  assert.equal(summary.table3.length, 2);
});

test('report provenance keeps one profile path/SHA per model', () => {
  const base = { task: 'coding', role: 'build', arm: 'dsh-profiled', repeat: 1, pass: true, startedAt: '2026-12-23T01:00:00Z' };
  const summary = buildSummary([
    { ...base, model: 'neuralwatt/deepseek-v4.1-flash', modelId: 'deepseek-v4.1-flash', profilePath: '/p/deepseek.json', profileSha256: 'aaa' },
    { ...base, model: 'neuralwatt/glm-5.3-flash', modelId: 'glm-5.3-flash', profilePath: '/p/glm.json', profileSha256: 'bbb' },
  ]);
  assert.deepEqual(summary.provenance.profiles, [
    { modelId: 'deepseek-v4.1-flash', profilePath: '/p/deepseek.json', profileSha256: 'aaa' },
    { modelId: 'glm-5.3-flash', profilePath: '/p/glm.json', profileSha256: 'bbb' },
  ]);
  const markdown = renderSummaryMarkdown(summary);
  assert.match(markdown, /Profile \(deepseek-v4\.1-flash\): \/p\/deepseek\.json \| SHA-256: aaa/);
  assert.match(markdown, /Profile \(glm-5\.3-flash\): \/p\/glm\.json \| SHA-256: bbb/);
});

test('task-weighted pass rate averages per-task attempt fractions', () => {
  const rate = taskWeightedPassRate([
    { task: 'a', pass: true },
    { task: 'a', pass: false },
    { task: 'b', pass: true },
  ]);
  assert.equal(rate.rate, 0.75);
  assert.equal(rate.passed, 2);
  assert.equal(rate.attempts, 3);
});

test('runner end-to-end with a fake DSH binary: baseline never reviews, profiled does', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ab-dsh-test-'));
  const repoDir = join(root, 'repo');
  const tasksDir = join(root, 'suite');
  mkdirSync(join(tasksDir, 'repo'), { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(tasksDir, 'repo/spec.md'), '# Spec\nDo the thing.\n');
  writeFileSync(join(tasksDir, 'check.mjs'), `
    import { existsSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const ok = existsSync(join(process.env.AB_TASK_DIR, 'done.txt'));
    const report = { passed: ok ? 1 : 0, total: 1, checks: [{ name: 'done', ok }] };
    writeFileSync(process.env.AB_CHECK_REPORT, JSON.stringify(report));
    process.exit(ok ? 0 : 1);
  `);
  const manifest = {
    suite: 'fake-suite',
    tasks: [
      {
        name: 'demo',
        role: 'build',
        repo: 'repo',
        spec: 'spec.md',
        prompt: 'Do the thing.',
        check: 'check.mjs',
      },
    ],
  };
  writeFileSync(join(tasksDir, 'tasks.json'), JSON.stringify(manifest));
  const profile = join(root, 'profile.json');
  writeFileSync(profile, JSON.stringify({ profile_id: 'fake' }));
  const catalog = join(root, 'catalog.json');
  writeFileSync(catalog, JSON.stringify({ snapshot: { fetchedAt: 1, models: [{ id: 'deepseek-v4.1-flash', reasoning: { supportedEfforts: ['max'], defaultEffort: 'max' }, pricing: { inputPerMillion: 1, outputPerMillion: 1, cachedInputPerMillion: 1, pricingTbd: false } }] } }));
  const fakeDsh = join(root, 'fake-dsh.mjs');
  writeFileSync(fakeDsh, `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { isAbsolute } from 'node:path';
    const args = process.argv.slice(2);
    const overlays = [];
    for (let i = 0; i < args.length; i += 1) if (args[i] === '--patch') overlays.push(args[i + 1]);
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--add-dir' && !(isAbsolute(args[i + 1]) && args[i + 1].endsWith('/.git'))) {
        process.stdout.write(JSON.stringify({ type: 'error', message: '--add-dir requires an absolute directory path in the execution environment' }) + '\\n');
        process.exit(1);
      }
    }
    const overlay = readFileSync(overlays[overlays.length - 1], 'utf8');
    const plugin = overlay.includes('profileSource:');
    const isReview = /^    role: review$/m.test(overlay);
    readFileSync(0, 'utf8');
    writeFileSync('done.txt', 'ok');
    const events = [];
    if (isReview) {
      if (plugin) events.push({ type: 'tool_call', callId: 'r1', tool: 'modulator_complete_review', input: { verdict: 'pass', findings: [] } });
    } else if (plugin) {
      events.push({ type: 'tool_call', callId: 'b1', tool: 'modulator_complete_build', input: { summary: 'done', tests_run: [] } });
    }
    events.push({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheReadTokens: 2 } });
    events.push({ type: 'status', phase: 'turn_end', turn: 1 });
    events.push({ type: 'final', reason: { kind: 'completed' } });
    for (const event of events) process.stdout.write(JSON.stringify(event) + '\\n');
  `);
  chmodSync(fakeDsh, 0o644);
  const out = join(root, 'out');
  const argv = [
    '--tasks', join(tasksDir, 'tasks.json'),
    '--model', 'neuralwatt/deepseek-v4.1-flash',
    '--arm', 'both',
    '--repeat', '1',
    '--review-repair',
    '--max-repairs', '1',
    '--timeout-ms', '10000',
    '--review-timeout-ms', '10000',
    '--wall-clock-ms', '120000',
    '--out', out,
    '--profile', profile,
    '--catalog', catalog,
    '--dsh-bin', fakeDsh,
    '--operator', 'test',
    '--run-id', 'test-run',
  ];
  const opts = parseArgs(argv);
  const summary = await runAbDsh(opts);
  assert.equal(summary.completedAttempts, 2);
  assert.equal(summary.wallClockHit, false);

  const baselineFile = join(out, 'demo', 'dsh-baseline-1', 'result.json');
  const profiledFile = join(out, 'demo', 'dsh-profiled-1', 'result.json');
  const baseline = JSON.parse(readFileSync(baselineFile, 'utf8'));
  const profiled = JSON.parse(readFileSync(profiledFile, 'utf8'));
  assert.equal(baseline.pass, true);
  assert.equal(baseline.status, 'completed');
  assert.deepEqual(baseline.phaseOrder, ['build']);
  assert.equal(baseline.phases.review, undefined);
  assert.equal(baseline.pluginToolCalls, 0);
  assert.equal(profiled.pass, true);
  assert.deepEqual(profiled.phaseOrder, ['build', 'review']);
  assert.equal(profiled.reviewVerdict, 'pass');
  assert.equal(profiled.phases.review.plugin, true);
  assert.equal(profiled.inputTokens, 20);
  assert.equal(profiled.costUsd, 0.000034);
  assert.equal(readFileSync(join(out, 'demo', 'dsh-profiled-1', 'candidate.patch'), 'utf8').includes('done.txt'), true);
  assert.equal(existsSyncSafe(join(out, 'demo', 'dsh-baseline-1', 'overlay-review.yml')), false);
  assert.equal(existsSyncSafe(join(out, 'demo', 'dsh-profiled-1', 'overlay-review.yml')), true);
});

function existsSyncSafe(path) {
  try {
    return readFileSync(path) !== null;
  } catch {
    return false;
  }
}
