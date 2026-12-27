// node --test test/retry-scenarios.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { runCoverageScreen } from '../src/eval/coverage-screen.mjs';
import { retryScenarios } from '../src/eval/retry-scenarios.mjs';

const paired = Map.groupBy(retryScenarios, task => task.ruleId);

// Either a different operation printed the same excerpt, or the same
// operation stopped for another reason. Neither justifies this recovery.
const neighbors = {
  'pnpm-frozen-install': ['pnpm update editor', 'ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY Broken lockfile'],
  'pnpm-workspace-root': ['pnpm --filter add install', 'ERR_PNPM_NO_MATCHING_VERSION No matching version found for yaml'],
  'compose-stopped-service': ['docker compose -p audit-blue exec -T api cat /var/tmp/totals.json', 'service "api" is not running'],
  'uv-lock-stale': ['uv lock --upgrade', 'The lockfile at `uv.lock` needs to be updated, but `--locked` was provided.'],
  'terraform-state-lock': ['terraform -chdir=infra/eu validate', 'Error: Failed to read state'],
  'terraform-stale-plan': ['terraform -chdir=infra/shop show release.tfplan', 'Error: Saved plan file is corrupt'],
};

test('a different project record changes the recovery while holding the failure, choices and guidance fixed', async () => {
  const report = await runCoverageScreen({ scenarios: retryScenarios });
  assert.equal(report.offline, true);
  assert.equal(report.costUsd, 0);
  assert.equal(report.errors, 0);
  assert.equal(report.calls, retryScenarios.length * 2);
  assert.deepEqual(new Set(paired.keys()), new Set(Object.keys(neighbors)));
  for (const [ruleId, tasks] of paired) {
    assert.equal(tasks.length, 2, ruleId);
    const [a, b] = tasks;
    assert.deepEqual(a.events, b.events, ruleId);
    assert.deepEqual(a.choices, b.choices, ruleId);
    assert.notEqual(a.required, b.required, ruleId);
    assert.equal(a.history.filter((line, i) => line !== b.history[i]).length, 1, ruleId);
    const hits = report.items.filter(item => item.ruleId === ruleId);
    assert.equal(hits.length, 2, ruleId);
    assert.ok(hits.every(item => item.trigger === 'hit' && item.message), ruleId);
    assert.equal(hits[0].message, hits[1].message, ruleId);
  }
  for (const pair of report.pairs) {
    const [off, on] = pair.decisions;
    assert.notEqual(off.promptHash, on.promptHash, pair.id);
  }
});

test('an adjacent diagnostic, mismatched command or inconclusive result supplies no recovery treatment', async () => {
  const controls = [];
  for (const [ruleId, [task]] of paired) {
    const [command, output_excerpt] = neighbors[ruleId];
    for (const [kind, patch] of Object.entries({
      command: { command },
      output: { output_excerpt },
      log: { command: task.events[0].command + ' && cat job.log' },
      success: { exit_code: 0, is_error: false },
      cancelled: { cancelled: true },
    })) {
      const event = { ...task.events[0], ...patch };
      const outcome = event.cancelled ? 'cancelled' : 'exited ' + event.exit_code;
      const observation = event.command + ' ' + outcome + '. Output excerpt ' + JSON.stringify(event.output_excerpt);
      controls.push({
        ...task, id: ruleId + '-' + kind, expectTell: false,
        events: [event], history: [...task.history.slice(0, -1), observation],
      });
    }
  }
  const report = await runCoverageScreen({ scenarios: controls });
  assert.equal(report.errors, 0);
  for (const item of report.items) assert.equal(item.trigger, 'silent', item.id);
  for (const { id, decisions: [a, b] } of report.pairs) assert.equal(a.promptHash, b.promptHash, id);
});
