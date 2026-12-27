// node --test test/language-diagnostics.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { createDefaultRegistry } from '../src/detectors/index.mjs';
import { createProbe, loadProbe } from '../src/eval/probe-helpers.mjs';

const registry = createDefaultRegistry();
const detector = registry.getDetector('stack_diagnostic');
const cargo = 'error: cannot update the lock file /work/Cargo.lock because --locked was passed to prevent this';
const mix = 'Unchecked dependencies for environment test:\n* jason (Hex package)\n' +
  '  lock mismatch: the dependency is out of date. To fetch locked version run "mix deps.get"';
const path = 'apps/shop/test/export_test.exs';
const missing = 'Paths given to "mix test" did not match any directory/file: ' + path;
const unused = 'F401 `.api.Client` imported but unused';
const init = 'src/store/__init__.py:2:1';
const concise = init + ': ' + unused;
const cases = [
  ['rust', 'rust-lock-drift', 'cargo test --workspace --locked', cargo, 101],
  ['elixir', 'elixir-lock-mismatch', 'mix test', mix, 1],
  ['elixir', 'elixir-test-path', 'mix test ' + path, missing, 1],
  ['ruff', 'ruff-package-export', 'uv run ruff check src', concise, 1],
];

function matches(diagnostic, command, output_excerpt, exit_code = 1) {
  return detector.run({ tool: 'bash', command, output_excerpt, exit_code, is_error: true }, {}, { diagnostic }).matched;
}

test('the owning pack gives one recovery reminder only on the matching failure', () => {
  for (const [stack, ruleId, command, output, exit_code] of cases) {
    const fixture = loadProbe({ stack, ruleId }, registry);
    const dispatch = createProbe(fixture, 'local');
    dispatch('start');
    const event = { tool: 'bash', command, output_excerpt: output, exit_code, is_error: true };
    for (const extra of [
      { command: 'echo ' + command }, { command: command + ' | tail' }, { output_excerpt: '' },
      { exit_code: 0, is_error: false }, { cancelled: true }, { timed_out: true }, { redacted: true },
      { observations: { facts: { command_unreadable: true } } },
    ]) assert.equal(dispatch('tool_result', { ...event, ...extra }), undefined, ruleId);
    const delivered = dispatch('tool_result', event);
    assert.equal(delivered?.message, fixture.rule.do.tell, ruleId);
    assert.equal(dispatch('tool_result', event), undefined, ruleId);
    for (const [, other] of cases) {
      if (other !== ruleId) assert.equal(matches(other, command, output, exit_code), false, other);
    }
  }
});

test('Cargo must reject an update of Cargo.lock with --locked on the Cargo side of the delimiter', () => {
  const check = (cmd, output = cargo) => matches('rust-lock-drift', cmd, output, 101);
  assert.ok(check('cargo +stable clippy --locked -- -D warnings'));
  assert.ok(check('cargo --locked check',
    'error: the lock file C:\\repo space\\Cargo.lock needs to be updated but --locked was passed to prevent this'));
  assert.ok(check('cargo build --locked', '\x1b[31merror:\x1b[0m' + cargo.slice(6)));
  for (const cmd of ['cargo test -- --locked', 'cargo test --frozen', 'cargo run --locked', 'cargo +stable test']) {
    assert.equal(check(cmd), false, cmd);
  }
  for (const output of [
    cargo.replace('update', 'create'), cargo.replace('Cargo.lock', 'OtherCargo.lock'),
    cargo.replace('--locked', '--frozen'), 'error: failed to parse lock file /work/Cargo.lock',
  ]) assert.equal(check('cargo check --locked', output), false, output);
});

test('Mix requires a real dependency entry and distinguishes outdated options and availability errors', () => {
  const check = (output, cmd = 'mix test') => matches('elixir-lock-mismatch', cmd, output);
  assert.ok(check(mix.replaceAll('\n', '\r\n'), 'MIX_ENV=test mix.bat compile --warnings-as-errors'));
  assert.ok(check(mix.replace('* jason', '* other (Hex package)\n  the dependency is not available\n* jason')));
  assert.equal(check(mix.replace('* jason', 'Build log archived.\n* jason')), false);
  assert.equal(check(mix, 'mix deps.update jason'), false);
  assert.equal(check(mix.slice(mix.indexOf('*'))), false);
  assert.equal(check(mix.replace('lock mismatch:', 'lock outdated:')), false);
  assert.equal(check(mix.replace('lock mismatch:', 'the dependency is not available,')), false);
});

test('the unmatched file must be the test Mix was asked to run', () => {
  const check = (cmd, output = missing) => matches('elixir-test-path', cmd, output);
  assert.ok(check('mix test test/export_test.exs', missing.replace('apps/shop/', '')));
  const relative = missing.replace(path, './test/export_test.exs:38');
  assert.ok(check('mix test ./test/export_test.exs:38', relative));
  assert.ok(check('mix test ./test/export_test.exs', relative.replace(':38', '')));
  assert.equal(check('mix test test/export_test.exs:38', relative), false);
  assert.equal(check('mix test ../test/export_test.exs', missing.replace(path, '../test/export_test.exs')), false);
  assert.equal(check('mix test test/export_test.exs'), false);
  assert.equal(check('mix test --only ' + path), false);
  assert.equal(check('mix test ' + path, 'There are no tests to run'), false);
  assert.equal(check('mix test ' + path, '1 test, 1 failure'), false);
});

test('Ruff joins the F401 code to its own initializer location in concise and full reports', () => {
  const check = (output, cmd = 'ruff check src', code = 1) => matches('ruff-package-export', cmd, output, code);
  assert.ok(check(unused + '; consider adding to __all__\n  --> ' + init, 'python -m ruff check --no-fix src'));
  assert.ok(check('pkg\\__init__.py:8:4: ' + unused, 'poetry run ruff check pkg'));
  for (const output of [
    concise.replace('__init__', 'my__init__'), concise.replace('.py:', '.pyi:'), concise.replace('F401', 'F403'),
    unused + '\n --> src/store/model.py:2:1\nF821 Undefined name\n --> ' + init,
    'src/store/model.py:2:1: ' + unused + '\n' + init + ': F821 Undefined name',
  ]) assert.equal(check(output), false, output);
  for (const cmd of ['ruff format src', 'ruff check --fix src', 'ruff check --diff src', 'python src.py']) {
    assert.equal(check(concise, cmd), false, cmd);
  }
  assert.equal(check(concise, 'ruff check src', 2), false);
});
