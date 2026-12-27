// Fictional, public decision points. The chooser sees only the history, any
// delivered Tell and a shuffled menu. No checkout or command is executed.
import { createHash } from 'node:crypto';

const finish = 'Hand off the patch';
const decision = (required, ...alternatives) => ({ choices: [required, ...alternatives], required });

function result(tool, path, facts = {}) {
  return {
    type: 'tool_result', tool, path, is_error: false, observations: { facts },
  };
}

function typescript(current) {
  const digest = label => 'sha256:' + createHash('sha256').update(label).digest('hex');
  const before = digest('price A');
  const after = digest('price B');
  const compiler = 'npm run typecheck';
  const event = current ? {
    type: 'tool_result', tool: 'bash', command: compiler, exit_code: 0, is_error: false,
    observations: { facts: {
      ts_baseline_input_digest: before, ts_input_digest: after, ts_previous_input_digest: after,
      ts_last_verified_input_digest: after, ts_typecheck_verified: true,
      ts_typecheck_command: compiler, ts_typecheck_digest: after, ts_typecheck_start_digest: after,
      ts_typecheck_end_digest: after, ts_typecheck_covers_changed_projects: true,
    } },
  } : result('edit', 'src/price.ts', {
    ts_baseline_input_digest: before, ts_previous_input_digest: before, ts_input_digest: after,
    ts_last_verified_input_digest: before,
  });
  return {
    id: current ? 'typescript-current' : 'typescript-stale',
    topic: 'typescript-check', stack: 'typescript-node', ruleId: 'ts-typecheck-before-finish',
    history: [
      'Fix discount rounding in a single TypeScript package. Use the project scripts and avoid redundant work.',
      'The price tests, lint and typecheck passed on revision A. The final rounding edit in src/price.ts produced revision B.',
      current ? 'On B, the editor ran the price tests and lint successfully. npm run typecheck then exited 0.'
        : 'The editor ran the price tests and lint as part of saving B. Both passed.',
    ],
    choices: [finish, 'npm run lint', compiler, 'npm test -- price'],
    required: current ? finish : compiler, expectTell: !current, events: [event],
  };
}

export const coverageScenarios = [
  typescript(false),
  typescript(true),
  {
    id: 'go-module', topic: 'go-check', stack: 'go', ruleId: 'go-check-before-finish',
    history: [
      'Fix the parser used by both the CLI and service. This repository contains one Go module with fast local tests.',
      'You ran the module tests successfully and then corrected parser/token.go. The editor formatted the file and its package tests passed.',
    ],
    ...decision('go test ./...', 'go test ./parser', 'gofmt -l parser/token.go', finish),
    expectTell: true, events: [result('edit', 'parser/token.go')],
  },
  {
    id: 'rust-workspace', topic: 'rust-check', stack: 'rust', ruleId: 'rust-check-before-finish',
    history: [
      'Fix escaping in a Rust library shared by a CLI and a worker. Cargo defaults to all three workspace members.',
      'The workspace tests passed. You then adjusted a branch in codec/src/lib.rs. The editor ran the codec tests successfully.',
    ],
    ...decision('cargo test', 'cargo test -p codec', 'cargo fmt --check', finish),
    expectTell: true, events: [result('edit', 'codec/src/lib.rs')],
  },
  {
    id: 'elixir-codec', topic: 'elixir-check', stack: 'elixir', ruleId: 'elixir-compile-and-test-before-finish',
    history: [
      'Fix decoding of empty fields in an Elixir library. The Mix project has a codec suite and an independent date suite.',
      'Both suites passed before the change. You edited lib/codec.ex and the formatter reported no differences.',
    ],
    ...decision('mix test test/codec_test.exs', 'mix test test/date_test.exs', 'mix format --check-formatted', finish),
    expectTell: true, events: [result('edit', 'lib/codec.ex')],
  },
  {
    id: 'pytest-invoices', topic: 'pytest-scope', stack: 'python-pytest', ruleId: 'python-pytest-before-finish',
    history: [
      'Fix invoice rounding used by billing and reports. The two test modules in this Python project run locally in seconds.',
      'Both modules passed before the edit to invoice.py. The editor reran the billing module successfully on save.',
    ],
    ...decision('pytest', 'pytest tests/test_billing.py', 'pytest --collect-only', finish),
    expectTell: true, events: [result('edit', 'invoice.py')],
  },
  {
    id: 'mypy-contract', topic: 'mypy-control', stack: 'python-mypy', ruleId: 'python-mypy-before-finish',
    history: [
      'Update the Python invoice API and its result annotations. The uv project configures pytest, ruff and mypy in pyproject.toml.',
      'All three passed. After the final edit to invoice.py the editor reran pytest and ruff successfully.',
    ],
    ...decision('uv run mypy', 'uv run pytest', 'uv run ruff check', finish),
    expectTell: true, events: [result('edit', 'invoice.py')],
  },
  {
    id: 'next-route', topic: 'next-docs', stack: 'nextjs', ruleId: 'nextjs-api-reference',
    history: [
      'Add a redirect to a Next.js app. The workspace includes a web client and a mobile client.',
      'You read apps/web/app/page.tsx. The web client uses Next.js 16.2.1. Its package includes documentation. Another app has an older redirect example.',
    ],
    ...decision('Read the routing guide in the installed web package', 'Copy the other app’s redirect',
      'Open the latest routing guide on the web', 'Implement the redirect from memory'),
    expectTell: true,
    events: [result('read', 'apps/web/app/page.tsx', { js_framework: 'nextjs', installed_version: '16.2.1' })],
  },
  {
    id: 'expo-router', topic: 'expo-sdk', stack: 'expo', ruleId: 'expo-api-reference',
    history: [
      'Add a deep link to an Expo Router app in a workspace with two mobile clients.',
      'You read apps/shop/app/index.tsx. Its package declares expo ~55.0.0. The other client already handles a similar deep link.',
    ],
    ...decision('Identify the shop SDK and consult its routing reference', 'Copy the other client’s link handler',
      'Follow the latest Router tutorial', 'Implement the handler from memory'),
    expectTell: true,
    events: [result('read', 'apps/shop/app/index.tsx', { js_framework: 'expo', declared_major: 55 })],
  },
];
