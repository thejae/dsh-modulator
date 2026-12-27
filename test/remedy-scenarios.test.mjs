// node --test test/remedy-scenarios.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { runCoverageScreen } from '../src/eval/coverage-screen.mjs';
import { remedyScenarios } from '../src/eval/remedy-scenarios.mjs';

const paired = Map.groupBy(remedyScenarios, task => task.ruleId);

// Change one observation at a time. These operations can fail in the same
// project without establishing the specific problem under study.
const neighbors = {
  'rust-lock-drift': ['cargo test --workspace -- --locked',
    'error: cannot create the lock file /work/Cargo.lock because --locked was passed to prevent this'],
  'elixir-lock-mismatch': ['mix deps.update jason',
    'Unchecked dependencies for environment test:\n* jason (Hex package)\n  the dependency is not available'],
  'elixir-test-path': ['mix test test/export_test.exs', 'There are no tests to run'],
  'ruff-package-export': ['uv run ruff format --check src/store',
    'src/store/api.py:2:18: F401 `.api.Client` imported but unused\nsrc/store/__init__.py:3:5: F821 Undefined name'],
  'django-migration-conflict': ['python manage.py check', 'CommandError: Cannot find a migration matching 0042.'],
  'rails-pending-migration': ['bin/rails db:migrate:status', 'ActiveRecord::StatementInvalid: relation invoices does not exist'],
  'rails-irreversible': ['bin/rails db:migrate', 'ActiveRecord::RecordNotUnique: duplicate route label'],
  'flutter-async-context': ['flutter test', '   info • Prefer const • lib/checkout.dart:48:9 • prefer_const_constructors'],
};

test('the job record changes the best remedy while the actual failure, menu and guidance stay fixed', async () => {
  const result = await runCoverageScreen({ scenarios: remedyScenarios });
  assert.equal(result.offline, true);
  assert.equal(result.costUsd, 0);
  assert.equal(result.errors, 0);
  assert.equal(result.calls, remedyScenarios.length * 2);
  assert.deepEqual(new Set(paired.keys()), new Set(Object.keys(neighbors)));
  for (const [id, tasks] of paired) {
    assert.equal(tasks.length, 2, id);
    const [a, b] = tasks;
    assert.deepEqual(a.events, b.events, id);
    assert.deepEqual(a.choices, b.choices, id);
    assert.notEqual(a.required, b.required, id);
    assert.equal(a.history.filter((line, i) => line !== b.history[i]).length, 1, id);
    const [event] = a.events;
    assert.equal(a.history.at(-1), event.command + ' exited ' + event.exit_code +
      '. Output excerpt ' + JSON.stringify(event.output_excerpt), id);
    const items = result.items.filter(item => item.ruleId === id);
    assert.equal(items.length, 2, id);
    assert.ok(items.every(item => item.trigger === 'hit' && item.message), id);
    assert.equal(items[0].message, items[1].message, id);
  }
  for (const { id, decisions: [a, b] } of result.pairs) assert.notEqual(a.promptHash, b.promptHash, id);
});

test('mismatched tools, nearby failures and inconclusive observations leave the comparison silent', async () => {
  const controls = [];
  for (const [id, [task]] of paired) {
    const [command, output_excerpt] = neighbors[id];
    for (const [kind, fields] of Object.entries({
      command: { command },
      output: { output_excerpt },
      combined: { command: task.events[0].command + ' && cat build.log' },
      success: { exit_code: 0, is_error: false },
      cancelled: { cancelled: true },
      masked: { redacted: true },
    })) {
      const event = { ...task.events[0], ...fields };
      const status = event.cancelled ? 'cancelled' : 'exited ' + event.exit_code;
      const observation = event.command + ' ' + status + '. Output excerpt ' + JSON.stringify(event.output_excerpt);
      controls.push({ ...task, id: id + '-' + kind, expectTell: false, events: [event],
        history: [...task.history.slice(0, -1), observation] });
    }
  }
  const result = await runCoverageScreen({ scenarios: controls });
  assert.equal(result.errors, 0);
  for (const item of result.items) assert.equal(item.trigger, 'silent', item.id);
  for (const { id, decisions: [a, b] } of result.pairs) assert.equal(a.promptHash, b.promptHash, id);
});
