// Comprehensive unit & contract tests for Wave 1 Track 1B:
// Trusted Detector Registry (`src/detectors/`) & Built-In Transformations (`src/transforms/`).

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertImplementsRegistry,
  createStubAdapterCapabilities,
  validateRulePack,
} from '../src/contracts/index.mjs';
import {
  BUILTIN_DETECTORS,
  BUILTIN_FACTS,
  BUILTIN_TRANSFORMS,
  createDefaultRegistry,
  registerBuiltinDetectors,
  registerBuiltinFacts,
  registerBuiltinTransforms,
} from '../src/detectors/index.mjs';
import { recordTestRun } from '../src/detectors/helpers.mjs';
import { createRegistry } from '../src/contracts/registry.mjs';
import {
  compactOutput,
  normalizeToolInput,
  storeAndReference,
  widenSmallRead,
} from '../src/transforms/index.mjs';

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));
const FIXTURE_DIR = new URL('./fixtures/', import.meta.url);

function loadJsonFixture(name) {
  return JSON.parse(readFileSync(new URL(name, FIXTURE_DIR), 'utf8'));
}

function makeToolResult(overrides = {}) {
  return {
    schema_version: 'pathguided-modulator-event/v2',
    session_id: 'sess-test-1',
    phase: 'build-1',
    role: 'build',
    turn: 1,
    seq: 1,
    type: 'tool_result',
    call_id: 'call-1',
    tool: 'bash',
    is_error: false,
    ...overrides,
  };
}

function makeFinish(overrides = {}) {
  return {
    schema_version: 'pathguided-modulator-event/v2',
    session_id: 'sess-test-1',
    phase: 'build-1',
    role: 'build',
    turn: 5,
    seq: 10,
    type: 'finish',
    call_id: null,
    finish_status: 'attempt',
    finish_kind: 'completion_tool',
    ...overrides,
  };
}

const SHA_A = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SHA_C = 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';

describe('Trusted Detector & Transform Registry Factory', () => {
  it('implements RegistryInterface and registers all required detectors, transforms, and facts', () => {
    const reg = createDefaultRegistry();
    assertImplementsRegistry(reg);

    const expectedDetectors = [
      // Universal build/chat
      'always',
      'path_not_found',
      'path_found',
      'edit_did_not_match',
      'edit_succeeded',
      'edit_applied',
      'single_call_streak',
      'single_lookup_streak',
      'batched_turn',
      'shell_rewrote_source',
      'native_edit',
      'root_search_unlimited',
      'test_run_unlimited',
      'command_unlimited',
      'long_shell_output',
      'output_over',
      'file_incomplete',
      'file_parses',
      'tests_regressed_twice',
      'tests_green',
      'diff_unclean',
      'diff_clean',
      'tests_passed_diff_unread',
      'diff_read',
      'edits_unchecked',
      'diff_not_reviewed',
      'findings_resolved',
      'budget_ahead_of_progress',
      'broad_traversal_blocked',
      // Universal review/finish
      'calls_made',
      'read_outside_diff',
      'nothing_executed',
      'executed',
      'blocking_findings_over',
      'findings_reassessed',
      'only_test_findings',
      'defect_marked_advisory',
      'verdict_resubmitted',
      // Stack TypeScript-on-Node
      'ts_source_edited',
      'ts_typecheck_passed_for_head',
      'node_esm_ts_import_error',
      'esm_import_fixed_cleanly',
      // Stack Elixir
      'elixir_source_edited',
      'elixir_compile_or_test_passed_for_head',
      // File checks for any stack
      'files_edited',
      'command_passed_for_head',
      // Team example
      'rollback_verified',
    ];

    for (const name of expectedDetectors) {
      assert.equal(reg.hasDetector(name), true, `Missing detector: ${name}`);
      const def = reg.getDetector(name);
      assert.equal(typeof def.run, 'function', `Detector ${name} must have executable run()`);
    }

    for (const trName of ['compact_output', 'store_and_reference', 'normalize_tool_input', 'widen_small_read', 'limit_command_time']) {
      assert.equal(reg.hasTransform(trName), true, `Missing transform: ${trName}`);
      assert.equal(typeof reg.getTransform(trName).apply, 'function');
    }

    for (const factName of BUILTIN_FACTS) {
      assert.equal(reg.hasFact(factName), true, `Missing fact: ${factName}`);
    }

    assert.equal(reg.listDetectors().length, BUILTIN_DETECTORS.length);
    assert.equal(reg.listTransforms().length, BUILTIN_TRANSFORMS.length);
  });

  it('supports modular registration via registerBuiltinFacts/Detectors/Transforms idempotently', () => {
    const reg = createRegistry();
    registerBuiltinFacts(reg);
    registerBuiltinDetectors(reg);
    registerBuiltinTransforms(reg);
    // Calling a second time does not throw duplicate errors
    registerBuiltinFacts(reg);
    registerBuiltinDetectors(reg);
    registerBuiltinTransforms(reg);
    assert.equal(reg.hasDetector('rollback_verified'), true);
    assert.equal(reg.hasTransform('compact_output'), true);
  });

  it('validates golden universal and team packs with requireDetectorImpl & requireTransformImpl', () => {
    const reg = createDefaultRegistry();
    const caps = createStubAdapterCapabilities();

    for (const file of ['pack.universal.valid.json', 'pack.team.valid.json']) {
      const pack = loadJsonFixture(file);
      const res = validateRulePack(pack, {
        registry: reg,
        capabilities: caps,
        requireDetectorImpl: true,
        requireTransformImpl: true,
      });
      assert.equal(res.ok, true, `${file} should validate cleanly: ${res.errors.join('; ')}`);
    }
  });

  it('enforces parameter specs fail-closed via validateDetectorParams & validateTransformParams', () => {
    const reg = createDefaultRegistry();
    assert.equal(reg.validateDetectorParams('single_call_streak', { min: 4 }).length, 0);
    assert.equal(reg.validateDetectorParams('single_call_streak', { min: 1 }).length, 1);
    assert.equal(reg.validateDetectorParams('single_call_streak', { bogus: 3 }).length, 1);
    assert.equal(reg.validateDetectorParams('budget_ahead_of_progress', { share: 0.7 }).length, 0);
    assert.equal(reg.validateDetectorParams('budget_ahead_of_progress', { share: 1.5 }).length, 1);
    assert.equal(reg.validateTransformParams('compact_output', { max_lines: 100 }).length, 0);
    assert.equal(reg.validateTransformParams('compact_output', { max_lines: 2 }).length, 1);
    assert.equal(reg.validateTransformParams('normalize_tool_input', { unknown_flag: true }).length, 1);
  });

  it('static purity check: src/detectors/ and src/transforms/ have zero IO/clock/network/random calls', () => {
    const forbidden = [
      /\bnode:fs\b/,
      /\bnode:child_process\b/,
      /\bnode:http\b/,
      /\bnode:https\b/,
      /\bnode:net\b/,
      /\bDate\.now\s*\(/,
      /\bnew\s+Date\s*\(/,
      /\bperformance\.now\s*\(/,
      /\bMath\.random\s*\(/,
      /\bfetch\s*\(/,
    ];
    for (const dir of ['src/detectors', 'src/transforms']) {
      const fullDir = `${ROOT_DIR}/${dir}`;
      for (const entry of readdirSync(fullDir)) {
        if (!entry.endsWith('.mjs')) continue;
        const src = readFileSync(`${fullDir}/${entry}`, 'utf8');
        for (const pat of forbidden) {
          assert.equal(pat.test(src), false, `Forbidden non-pure pattern ${pat} found in ${dir}/${entry}`);
        }
      }
    }
  });
});

describe('Universal Build & Chat Detectors', () => {
  const reg = createDefaultRegistry();
  const run = (name, ev, state = {}, paramsOrOrigin = undefined) => reg.getDetector(name).run(ev, state, paramsOrOrigin);

  it('always matches any event deterministically', () => {
    const ev = makeToolResult();
    assert.deepEqual(run('always', ev), { matched: true });
    assert.deepEqual(run('always', makeFinish()), { matched: true });
  });

  it('path_not_found & path_found handle match, non-match, correlation, and unknown', () => {
    const errEv = makeToolResult({
      tool: 'read',
      path: 'src/utilz.mjs',
      is_error: true,
      output_excerpt: 'ENOENT: no such file or directory, open src/utilz.mjs',
      observations: {
        directory_listings: [{ path: 'src', entries: ['utils.mjs', 'index.mjs'] }],
      },
    });
    const res = run('path_not_found', errEv);
    assert.equal(res.matched, true);
    assert.equal(res.facts.nearby, 'utils.mjs, index.mjs');

    assert.deepEqual(run('path_not_found', makeToolResult({ is_error: false })), { matched: false });
    assert.deepEqual(run('path_not_found', makeToolResult({ is_error: true })), { matched: false, unknown: true });

    // path_found requires correlation to origin path (must not credit unrelated calls!)
    const origin = { path: 'src/utilz.mjs' };
    assert.deepEqual(
      run('path_found', makeToolResult({ tool: 'read', path: 'src/utils.mjs', is_error: false }), { origin }),
      { matched: true },
    );
    assert.deepEqual(
      run('path_found', makeToolResult({ tool: 'read', path: 'docs/README.md', is_error: false }), { origin }),
      { matched: false },
    );
    // Without origin or explicit recovery fact -> unknown (never blindly passes!)
    assert.deepEqual(
      run('path_found', makeToolResult({ tool: 'read', path: 'src/utils.mjs', is_error: false }), {}),
      { matched: false, unknown: true },
    );
    assert.deepEqual(
      run('path_found', makeToolResult({ tool: 'read', path: 'src/utils.mjs', is_error: false, cancelled: true }), {
        origin,
      }),
      { matched: false, unknown: true },
    );
  });

  it('edit_did_not_match, edit_succeeded, edit_applied, native_edit', () => {
    const mismatch = makeToolResult({
      tool: 'edit',
      path: 'src/app.mjs',
      is_error: true,
      output_excerpt: 'Error: old text did not match src/app.mjs',
      observations: {
        file_excerpts: [{ path: 'src/app.mjs', content: 'export const x = 1;' }],
      },
    });
    const r = run('edit_did_not_match', mismatch);
    assert.equal(r.matched, true);
    assert.equal(r.facts.current, 'export const x = 1;');
    assert.equal(run('edit_did_not_match', {
      ...mismatch, output_excerpt: 'Validation failed. The text must be unique.',
    }).matched, false);

    assert.deepEqual(run('edit_did_not_match', makeToolResult({ tool: 'edit', is_error: true })), {
      matched: false,
      unknown: true,
    });
    assert.deepEqual(run('edit_did_not_match', makeToolResult({ tool: 'write', is_error: true, output_excerpt: 'old text' })), {
      matched: false,
    });

    const origin = { path: 'src/app.mjs' };
    assert.deepEqual(
      run('edit_succeeded', makeToolResult({ tool: 'edit', path: './src/app.mjs', is_error: false }), { origin }),
      { matched: true },
    );
    assert.deepEqual(
      run('edit_succeeded', makeToolResult({ tool: 'edit', path: 'src/other.mjs', is_error: false }), { origin }),
      { matched: false },
    );
    assert.deepEqual(
      run('edit_succeeded', makeToolResult({ tool: 'edit', is_error: false }), { origin }),
      { matched: false, unknown: true },
    );

    assert.deepEqual(run('edit_applied', makeToolResult({ tool: 'write', is_error: false })), { matched: true });
    assert.deepEqual(run('edit_applied', makeToolResult({ tool: 'write', is_error: false, timed_out: true })), {
      matched: false,
      unknown: true,
    });
    assert.deepEqual(run('native_edit', makeToolResult({ tool: 'edit', is_error: false })), { matched: true });
    assert.deepEqual(run('native_edit', makeToolResult({ tool: 'bash', is_error: false })), { matched: false });
  });

  it('single_call_streak, single_lookup_streak, batched_turn work from both history and state', () => {
    const history = [1, 2, 3].map((turn) =>
      makeToolResult({ turn, seq: turn, tool: 'read', path: `f${turn}.mjs`, turn_call_count: 1 }),
    );
    const turn4 = makeToolResult({ turn: 4, seq: 4, tool: 'grep', turn_call_count: 1 });
    assert.deepEqual(run('single_call_streak', turn4, { history }, { min: 4 }), { matched: true });
    assert.deepEqual(run('single_lookup_streak', turn4, { history }, { min: 4 }), { matched: true });

    const nonLookupTurn4 = makeToolResult({ turn: 4, seq: 4, tool: 'edit', turn_call_count: 1 });
    assert.deepEqual(run('single_call_streak', nonLookupTurn4, { history }, { min: 4 }), { matched: true });
    assert.deepEqual(run('single_lookup_streak', nonLookupTurn4, { history }, { min: 4 }), { matched: false });

    // Missing history on late turn -> unknown
    assert.deepEqual(run('single_call_streak', turn4, {}, { min: 4 }), { matched: false, unknown: true });
    assert.deepEqual(run('single_lookup_streak', turn4, {}, { min: 4 }), { matched: false, unknown: true });

    // Batched turn breaks streak and satisfies batched_turn
    const batched = makeToolResult({ turn: 5, seq: 5, tool: 'read', turn_call_count: 2 });
    assert.deepEqual(run('single_call_streak', batched, { history }, { min: 4 }), { matched: false });
    assert.deepEqual(run('batched_turn', batched), { matched: true });
    assert.deepEqual(run('batched_turn', makeToolResult({ turn: 5, seq: 5 })), { matched: false, unknown: true });
  });

  it('shell_rewrote_source, long_shell_output, output_over', () => {
    assert.deepEqual(
      run('shell_rewrote_source', makeToolResult({ tool: 'bash', command: "sed -i 's/a/b/' src/foo.js" })),
      { matched: true },
    );
    assert.deepEqual(
      run('shell_rewrote_source', makeToolResult({ tool: 'bash', command: 'cat src/foo.js' })),
      { matched: false },
    );
    assert.deepEqual(
      run('shell_rewrote_source', makeToolResult({ tool: 'bash' })),
      { matched: false, unknown: true },
    );

    assert.deepEqual(
      run('long_shell_output', makeToolResult({ tool: 'bash', output_lines: 150, output_bytes: 4000 }), {}, {
        min_lines: 120,
      }),
      { matched: true },
    );
    assert.deepEqual(
      run('long_shell_output', makeToolResult({ tool: 'bash', output_lines: 20, output_bytes: 500 }), {}, {
        min_lines: 120,
        min_bytes: 8192,
      }),
      { matched: false },
    );
    assert.deepEqual(
      run('long_shell_output', makeToolResult({ tool: 'bash', truncated: true }), {}, { min_lines: 120 }),
      { matched: false, unknown: true },
    );
    for (const [role, command, matched] of [
      ['review', 'git -C . diff HEAD', false], ['review', 'npm test', true], ['build', 'git diff HEAD', true],
    ]) {
      const event = makeToolResult({ role, tool: 'bash', command, output_lines: 268, output_bytes: 12244 });
      assert.deepEqual(run('long_shell_output', event, {}, { min_lines: 121, min_bytes: 8193 }), { matched }, `${role}: ${command}`);
    }

    assert.deepEqual(
      run('output_over', makeToolResult({ tool: 'read', output_bytes: 20000, output_lines: 50 }), {}, {
        kb: 16,
        lines: 300,
      }),
      { matched: true },
    );
    assert.deepEqual(
      run('output_over', makeToolResult({ tool: 'read', output_bytes: 100, output_lines: 5 }), {}, {
        kb: 16,
        lines: 300,
      }),
      { matched: false },
    );
    assert.deepEqual(
      run('output_over', makeToolResult({ tool: 'read' }), {}, { kb: 16 }),
      { matched: false, unknown: true },
    );
  });

  it('file_incomplete & file_parses require adapter file_excerpts parse_ok evidence', () => {
    const badWrite = makeToolResult({
      tool: 'write',
      path: 'src/mod.mjs',
      is_error: false,
      observations: {
        file_excerpts: [{ path: 'src/mod.mjs', content: 'export function x() {', parse_ok: false, parse_error: 'Unexpected EOF' }],
      },
    });
    const res = run('file_incomplete', badWrite);
    assert.equal(res.matched, true);
    assert.equal(res.facts.file, 'src/mod.mjs');
    assert.equal(res.facts.parse_error, 'Unexpected EOF');

    // Missing file_excerpts after write -> unknown
    assert.deepEqual(
      run('file_incomplete', makeToolResult({ tool: 'write', path: 'src/mod.mjs', is_error: false })),
      { matched: false, unknown: true },
    );

    const goodWrite = makeToolResult({
      tool: 'write',
      path: 'src/mod.mjs',
      is_error: false,
      observations: {
        file_excerpts: [{ path: 'src/mod.mjs', content: 'export function x() {}', parse_ok: true, truncated: false }],
      },
    });
    assert.deepEqual(run('file_incomplete', goodWrite), { matched: false });
    assert.deepEqual(run('file_parses', goodWrite, { origin: { path: 'src/mod.mjs' } }), { matched: true });
    assert.deepEqual(
      run('file_parses', makeToolResult({ tool: 'write', path: 'src/mod.mjs', is_error: false }), {
        origin: { path: 'src/mod.mjs' },
      }),
      { matched: false, unknown: true },
    );
  });

  // node --test --test-name-pattern='oversized batch' test/detectors-transforms.test.mjs
  it('detects a retained regression after an oversized batch evicts its first check', () => {
    const runs = Array.from({ length: 201 }, (_, i) => ({ command: `node --test suite-${i}`, passed: true }));
    const failure = { ...runs.at(-1), passed: false };
    const event = makeToolResult({ observations: { test_runs: [...runs, failure, failure] } });
    const result = run('tests_regressed_twice', event);
    assert.equal(result.facts.regressed, failure.command);
  });

  it('tests_regressed_twice & tests_green track green checkpoints and current revision', () => {
    const passEv = makeToolResult({
      turn: 1,
      seq: 1,
      observations: {
        test_runs: [{ command: 'npm test', passed: true, passed_cases: ['auth_login', 'auth_logout'], failed_cases: [] }],
      },
    });
    const fail1 = makeToolResult({
      turn: 2,
      seq: 2,
      observations: {
        test_runs: [{ command: 'npm test', passed: false, passed_cases: ['auth_logout'], failed_cases: ['auth_login'] }],
      },
    });
    const fail2 = makeToolResult({
      turn: 3,
      seq: 3,
      observations: {
        test_runs: [{ command: 'npm test', passed: false, passed_cases: ['auth_logout'], failed_cases: ['auth_login'] }],
      },
    });

    assert.deepEqual(run('tests_regressed_twice', fail1, { history: [passEv] }), { matched: false });
    const regressedRes = run('tests_regressed_twice', fail2, { history: [passEv, fail1] });
    assert.equal(regressedRes.matched, true);
    assert.equal(regressedRes.facts.regressed, 'auth_login');

    // tests_green requires passing run on current revision
    const greenEv = makeToolResult({
      turn: 4,
      seq: 4,
      observations: {
        git: { diff_sha256: SHA_A },
        test_runs: [
          {
            command: 'npm test',
            passed: true,
            exit_code: 0,
            revision_sha256: SHA_A,
            passed_cases: ['auth_login', 'auth_logout'],
            failed_cases: [],
          },
        ],
      },
    });
    assert.deepEqual(run('tests_green', greenEv, { origin: { regressed_cases: ['auth_login'] } }), { matched: true });

    assert.deepEqual(run('tests_green', greenEv, { origin: { regressed_cases: ['FAIL a.test.js'] } }),
      { matched: false, unknown: true });

    assert.deepEqual(run('tests_green', greenEv, {
      origin: { command: 'node --test other.test.js', regressed_cases: ['✖ auth_login (2ms)'] },
    }), { matched: false });

    // Stale revision does not satisfy tests_green
    const staleGreen = makeToolResult({
      turn: 5,
      seq: 5,
      observations: {
        git: { diff_sha256: SHA_B },
        test_runs: [{ command: 'npm test', passed: true, exit_code: 0, revision_sha256: SHA_A, failed_cases: [] }],
      },
    });
    assert.deepEqual(run('tests_green', staleGreen), { matched: false });

    // Missing test_runs -> unknown
    assert.deepEqual(run('tests_green', makeToolResult({ observations: { git: { diff_sha256: SHA_A } } })), {
      matched: false,
      unknown: true,
    });
  });

  // node --test --test-name-pattern="green evidence" test/detectors-transforms.test.mjs
  it('keeps green evidence tied to the latest revision and the failing cases', () => {
    const git = { diff_sha256: SHA_A };
    const pass = { command: 'npm test', passed: true, revision_sha256: SHA_A };
    const green = makeToolResult({ observations: { git, test_runs: [pass] } });
    const edit = makeToolResult({ seq: 2, tool: 'edit', path: 'lib.ts' });
    const unknown = { matched: false, unknown: true };
    assert.deepEqual(run('tests_green', makeFinish(), { history: [green, edit] }), unknown);
    assert.deepEqual(run('tests_green', makeFinish(), { history: [green], currentDiffSha256: null }), unknown);
    assert.deepEqual(run('tests_green', green, { origin: { regressed_cases: ['login'] } }), unknown);
    assert.deepEqual(run('tests_green', green, { origin: { command: 'npm run integration' } }), { matched: false });
    const rerun = makeFinish({ observations: { git, test_runs: [{ command: 'npm test', passed: false }] } });
    assert.deepEqual(run('tests_green', rerun, { history: [green] }), unknown);
    const differentTarget = { ...pass, target: 'api', passed: false };
    const batch = makeToolResult({ observations: { git, test_runs: [differentTarget, pass] } });
    assert.deepEqual(run('tests_green', batch), { matched: false });
    assert.deepEqual(run('tests_green', makeFinish({ observations: { git } }), { history: [green] }), { matched: true });
  });

  // node --test --test-name-pattern="Mix recovery" test/detectors-transforms.test.mjs
  it('requires the same Git diff and Elixir inputs for Mix recovery', () => {
    const verified = makeToolResult({ seq: 1, observations: {
      git: { diff_sha256: SHA_A },
      facts: { elixir_input_digest: SHA_B, elixir_check_digest: SHA_B, elixir_check_verified: true },
      test_runs: [{ command: 'mix.bat test', passed: true, revision_sha256: SHA_B }],
    } });
    const recovered = (diff, inputs) => run('tests_green', makeFinish({ seq: 2, observations: {
      git: { diff_sha256: diff }, facts: { elixir_input_digest: inputs },
    } }), { history: [verified], origin: { command: 'mix test' } }).matched;
    assert.equal(recovered(SHA_A, SHA_B), true);
    assert.equal(recovered(SHA_C, SHA_B), false);
    assert.equal(recovered(SHA_A, SHA_C), false);
    const clean = head => ({ dirty: false, head_sha: head });
    verified.observations.git = clean('a'.repeat(40));
    const onHead = head => run('tests_green', makeFinish({ seq: 2, observations: {
      git: clean(head), facts: { elixir_input_digest: SHA_B },
    } }), { history: [verified], origin: { command: 'mix test' } }).matched;
    assert.equal(onHead('a'.repeat(40)), true);
    assert.equal(onHead('b'.repeat(40)), false);
  });

  // node --test --test-name-pattern="differently wrapped" test/detectors-transforms.test.mjs
  it('compares differently wrapped runs of one check and ignores unknown results', () => {
    const git = { diff_sha256: SHA_A };
    const observe = (seq, command, passed) => makeToolResult({
      seq, command, observations: { git, test_runs: [{ command, passed, exit_code: 0, revision_sha256: SHA_A }] },
    });
    const green = observe(1, 'npm test', true);
    const failed = observe(2, 'npm test 2>&1 | tail -20', false);
    const unknown = observe(3, 'npm test | head', null);
    const failedAgain = observe(4, 'timeout 60 npm test', false);
    const regressed = (event, history) => run('tests_regressed_twice', event, { history }).matched;
    assert.equal(regressed(failedAgain, [green, failed, unknown]), true);
    assert.equal(regressed(unknown, [green, failed]), false);
    assert.equal(regressed(observe(4, 'npm test -- api', false), [green, failed]), false);

    assert.equal(run('tests_green', unknown, { history: [green] }).matched, true);
    assert.equal(run('tests_green', unknown, { history: [failed] }).matched, false);
    assert.deepEqual(run('tests_green', unknown), { matched: false, unknown: true });
    const origin = { seq: 2, command: failed.command };
    assert.equal(run('tests_green', observe(5, 'npm test', true), { history: [failed], origin }).matched, true);
  });

  // node --test --test-name-pattern="path aliases" test/detectors-transforms.test.mjs
  it('rejects root and parent path aliases and ignores unrelated file evidence', () => {
    for (const path of ['/.', '///', './..', 'src/..', 'src\\..', 'C:/']) {
      assert.equal(run('broad_traversal_blocked', { type: 'tool_call', tool: 'find', input: { path } }).matched, true, path);
    }
    // The adapter can report such a path relative to the project.
    for (const path of ['/', '~', 'src/../..']) {
      assert.equal(run('broad_traversal_blocked', { type: 'tool_call', tool: 'find', path: '.', input: { path } }).matched, true, path);
    }
    const write = makeToolResult({
      tool: 'write', path: 'src/a.ts',
      observations: { file_excerpts: [{ path: 'src/b.ts', content: 'x', parse_ok: false }] },
    });
    assert.deepEqual(run('file_incomplete', write), { matched: false, unknown: true });
    // A failed write through a link is repaired by a write to the real file.
    const origin = { path: 'src/linked/a.json', real_path: 'shared/a.json' };
    const repair = makeToolResult({
      tool: 'write', path: 'shared/a.json', is_error: false,
      observations: { file_excerpts: [{ path: 'shared/a.json', content: '{}', parse_ok: true }] },
    });
    for (const name of ['edit_succeeded', 'file_parses']) assert.equal(run(name, repair, { origin }).matched, true, name);
    const git = { changed_files: ['src/a.ts'] };
    const linked = makeToolResult({ tool: 'read', path: 'lib/linked/a.ts', observations: { git, facts: { real_path: 'src/a.ts' } } });
    assert.equal(run('read_outside_diff', linked).matched, false);
    for (const path of ['../external', '/repo/src/a.ts', 'src/lib/../a.ts', 'src/../.git/config']) {
      const read = makeToolResult({ tool: 'read', path, observations: { git } });
      assert.equal(run('read_outside_diff', read).matched, false, path);
    }
  });

  it('diff_unclean, diff_clean, tests_passed_diff_unread, diff_read, diff_not_reviewed, findings_resolved', () => {
    const unclean = makeToolResult({
      observations: { git: { problems: ['leftover console.log in src/a.mjs', 'untracked temp.bak'] } },
    });
    const uncleanRes = run('diff_unclean', unclean);
    assert.equal(uncleanRes.matched, true);
    assert.equal(uncleanRes.facts.problems, 'leftover console.log in src/a.mjs; untracked temp.bak');
    assert.deepEqual(run('diff_clean', unclean), { matched: false });

    const clean = makeToolResult({ observations: { git: { problems: [] } } });
    assert.deepEqual(run('diff_unclean', clean), { matched: false });
    assert.deepEqual(run('diff_clean', clean), { matched: true });
    assert.deepEqual(run('diff_clean', makeToolResult({})), { matched: false, unknown: true });

    const unreadDiff = makeToolResult({
      observations: {
        test_runs: [{ command: 'npm test', passed: true, exit_code: 0, failed_cases: [] }],
        git: { diff_lines: 65, diff_sha256: SHA_A, diff_read_sha256: null },
      },
    });
    assert.deepEqual(run('tests_passed_diff_unread', unreadDiff, {}, { min_lines: 40 }), { matched: true });
    assert.deepEqual(run('diff_read', unreadDiff), { matched: false });

    const readDiff = makeToolResult({
      observations: { git: { diff_lines: 65, diff_sha256: SHA_A, diff_read_sha256: SHA_A } },
    });
    assert.deepEqual(run('diff_read', readDiff), { matched: true });
    assert.deepEqual(run('diff_read', makeToolResult({})), { matched: false, unknown: true });

    const unreviewedFinish = makeFinish({ observations: { git: { dirty: true, diff_lines: 20, diff_sha256: SHA_A } } });
    assert.deepEqual(run('diff_not_reviewed', unreviewedFinish), { matched: true });
    assert.deepEqual(run('diff_not_reviewed', makeFinish({})), { matched: false, unknown: true });
    assert.deepEqual(run('diff_not_reviewed', unreviewedFinish, { reviewedDiffSha256: SHA_A }), { matched: false });

    const passReview = makeFinish({
      review_result: { reviewer_session_id: 'rev-1', verdict: 'pass', findings: [] },
    });
    assert.deepEqual(run('findings_resolved', passReview), { matched: true });
    assert.deepEqual(
      run(
        'findings_resolved',
        makeFinish({
          review_result: {
            reviewer_session_id: 'rev-1',
            verdict: 'needs-fix',
            findings: [{ severity: 'blocking', summary: 'bug' }],
          },
        }),
      ),
      { matched: false },
    );
    assert.deepEqual(
      run('findings_resolved', makeFinish({ review_result: { reviewer_session_id: 'rev-1', verdict: 'timeout', findings: [] } })),
      { matched: false, unknown: true },
    );
  });

  it('budget_ahead_of_progress & broad_traversal_blocked', () => {
    const lateNoEdits = makeToolResult({
      tool: 'read',
      observations: { budget_elapsed_share: 0.72 },
    });
    const res = run('budget_ahead_of_progress', lateNoEdits, {}, { share: 0.6 });
    assert.equal(res.matched, true);
    assert.equal(res.facts.share, '72%');

    assert.deepEqual(
      run('budget_ahead_of_progress', makeToolResult({ observations: { budget_elapsed_share: 0.3 } }), {}, { share: 0.6 }),
      { matched: false },
    );
    assert.deepEqual(run('budget_ahead_of_progress', makeToolResult({})), { matched: false, unknown: true });
    // The engine keeps a passing check after its event leaves the recent history.
    const testChecks = new Map();
    recordTestRun(testChecks, { command: 'npm test', passed: true });
    const lateWithEdits = makeToolResult({
      tool: 'read', observations: { budget_elapsed_share: 0.72, git: { changed_files: ['a.js'] } },
    });
    assert.deepEqual(run('budget_ahead_of_progress', lateWithEdits, { history: [], testChecks }), { matched: false });

    const badFind = {
      schema_version: 'pathguided-modulator-event/v2',
      session_id: 'sess-1',
      phase: 'build-1',
      role: 'build',
      turn: 1,
      seq: 1,
      type: 'tool_call',
      call_id: 'c1',
      tool: 'find',
      path: '..',
    };
    assert.deepEqual(run('broad_traversal_blocked', badFind), { matched: true });
    assert.deepEqual(run('broad_traversal_blocked', { ...badFind, path: 'src' }), { matched: false });
  });
});

describe('Universal Review & Finish Detectors', () => {
  const reg = createDefaultRegistry();
  const run = (name, ev, state = {}, paramsOrOrigin = undefined) => reg.getDetector(name).run(ev, state, paramsOrOrigin);

  it('calls_made & read_outside_diff', () => {
    const history = [
      makeToolResult({ role: 'review', phase: 'review-1', turn: 1, seq: 1, tool: 'read', path: 'src/a.mjs' }),
      makeToolResult({ role: 'review', phase: 'review-1', turn: 2, seq: 2, tool: 'read', path: 'src/b.mjs' }),
    ];
    assert.deepEqual(run('calls_made', history[1], { history }, { min: 2 }), { matched: true });
    assert.deepEqual(run('calls_made', history[1], { history }, { min: 5 }), { matched: false });
    assert.deepEqual(run('calls_made', history[1], {}, { min: 2 }), { matched: false, unknown: true });

    // read_outside_diff accepts concrete read outside changed_files, rejects inside-diff read and grep alone
    const readOutside = makeToolResult({
      role: 'review',
      tool: 'read',
      path: 'src/caller.mjs',
      is_error: false,
      observations: { git: { changed_files: ['src/changed.mjs'] } },
    });
    assert.deepEqual(run('read_outside_diff', readOutside), { matched: true });

    const readInside = { ...readOutside, path: 'src/changed.mjs' };
    assert.deepEqual(run('read_outside_diff', readInside), { matched: false });

    const grepOnly = { ...readOutside, tool: 'grep', path: 'src/caller.mjs' };
    assert.deepEqual(run('read_outside_diff', grepOnly), { matched: false });

    assert.deepEqual(run('read_outside_diff', makeToolResult({ tool: 'read', path: 'src/caller.mjs' })), {
      matched: false,
      unknown: true,
    });

    // On finish, a build-1 read outside the diff must NOT satisfy review-1
    const buildReadOutside = makeToolResult({
      role: 'build',
      phase: 'build-1',
      seq: 1,
      tool: 'read',
      path: 'src/caller.mjs',
      is_error: false,
    });
    const reviewFinish = makeFinish({
      role: 'review',
      phase: 'review-1',
      seq: 5,
      observations: { git: { changed_files: ['src/changed.mjs'] } },
    });
    assert.deepEqual(run('read_outside_diff', reviewFinish, { history: [buildReadOutside] }), { matched: false });

    const reviewReadOutside = makeToolResult({
      role: 'review',
      phase: 'review-1',
      seq: 3,
      tool: 'read',
      path: 'src/caller.mjs',
      is_error: false,
    });
    assert.deepEqual(
      run('read_outside_diff', reviewFinish, { history: [buildReadOutside, reviewReadOutside] }),
      { matched: true },
    );
  });

  it('nothing_executed & executed distinguish live probes from read-only lookups', () => {
    const readHistory = [1, 2, 3, 4].map((i) =>
      makeToolResult({ role: 'review', phase: 'review-1', turn: i, seq: i, tool: 'bash', command: 'git diff src/a.mjs' }),
    );
    assert.deepEqual(run('nothing_executed', readHistory[3], { history: readHistory }, { min: 4 }), { matched: true });
    assert.deepEqual(run('executed', readHistory[3]), { matched: false });

    const inSession = (has_shell) =>
      run('nothing_executed', { ...readHistory[3], observations: { facts: { has_shell } } }, { history: readHistory }, { min: 4 });
    assert.deepEqual(inSession(false), { matched: false }, 'a session without a shell cannot execute anything');
    assert.deepEqual(inSession(true), { matched: true });

    const probe = makeToolResult({
      role: 'review',
      phase: 'review-1',
      turn: 5,
      seq: 5,
      tool: 'bash',
      command: 'node --test test/unit.test.mjs',
    });
    assert.deepEqual(run('executed', probe), { matched: true });
    assert.deepEqual(run('nothing_executed', probe, { history: [...readHistory, probe] }, { min: 4 }), {
      matched: false,
    });
    assert.deepEqual(run('executed', makeToolResult({ tool: 'bash' })), { matched: false, unknown: true });
    assert.deepEqual(run('executed', makeToolResult({ tool: 'bash', command: 'npm test', cancelled: true })), {
      matched: false,
      unknown: true,
    });
  });

  // node --test --test-name-pattern="proposed commands" test/detectors-transforms.test.mjs
  it('ignores proposed commands and counts each review result once in the engine snapshot', () => {
    const review = { role: 'review', phase: 'review-1' };
    const first = makeToolResult({ ...review, tool: 'read', seq: 1 });
    const call = { ...review, type: 'tool_call', tool: 'bash', command: 'npm test', seq: 2 };
    const last = makeToolResult({ ...review, tool: 'read', seq: 3 });
    const state = { recentEvents: [first, call, last] };
    assert.deepEqual(run('calls_made', last, state, { min: 2 }), { matched: true });
    assert.deepEqual(run('calls_made', last, state, { min: 3 }), { matched: false });
    assert.deepEqual(run('nothing_executed', last, state, { min: 2 }), { matched: true });
    assert.deepEqual(run('executed', makeFinish(review), state), { matched: false });
    const result = makeToolResult({ ...review, command: 'npm test', seq: 4 });
    assert.deepEqual(run('executed', makeFinish(review), { recentEvents: [call, result] }), { matched: true });
  });

  it('blocking_findings_over, findings_reassessed, only_test_findings, defect_marked_advisory, verdict_resubmitted', () => {
    const manyBlocking = makeFinish({
      role: 'review',
      verdict: 'needs-fix',
      seq: 10,
      review_result: {
        reviewer_session_id: 'r1',
        verdict: 'needs-fix',
        findings: [1, 2, 3, 4].map((i) => ({ severity: 'blocking', summary: `defect ${i}`, path: `src/f${i}.mjs` })),
      },
    });
    assert.deepEqual(run('blocking_findings_over', manyBlocking, {}, { max: 3 }), { matched: true });
    assert.deepEqual(run('blocking_findings_over', manyBlocking, {}, { max: 5 }), { matched: false });
    assert.deepEqual(run('blocking_findings_over', makeFinish({ role: 'review' }), {}, { max: 3 }), {
      matched: false,
      unknown: true,
    });

    const reassessed = makeFinish({
      role: 'review',
      verdict: 'needs-fix',
      seq: 12,
      review_result: { reviewer_session_id: 'r1', verdict: 'needs-fix', findings: [{ severity: 'blocking', summary: 'real bug', path: 'src/a.mjs' }] },
    });
    assert.deepEqual(run('findings_reassessed', reassessed, { origin: { seq: 10 } }), { matched: true });
    assert.deepEqual(run('findings_reassessed', manyBlocking, { origin: { seq: 10 } }), { matched: false });

    const testOnly = makeFinish({
      role: 'review',
      verdict: 'needs-fix',
      review_result: {
        reviewer_session_id: 'r1',
        verdict: 'needs-fix',
        findings: [{ severity: 'blocking', summary: 'bad assert', path: 'test/foo.test.mjs' }],
      },
    });
    assert.deepEqual(run('only_test_findings', testOnly), { matched: true });
    assert.deepEqual(run('only_test_findings', reassessed), { matched: false });
    assert.deepEqual(
      run(
        'only_test_findings',
        makeFinish({
          role: 'review',
          review_result: { reviewer_session_id: 'r1', verdict: 'needs-fix', findings: [{ severity: 'blocking', summary: 'no path' }] },
        }),
      ),
      { matched: false, unknown: true },
    );

    const downgraded = makeFinish({
      role: 'review',
      verdict: 'pass',
      review_result: {
        reviewer_session_id: 'r1',
        verdict: 'pass',
        findings: [{ severity: 'advisory', summary: 'This crashes with an uncaught exception when input is empty.' }],
      },
    });
    assert.deepEqual(run('defect_marked_advisory', downgraded), { matched: true });
    const pureStyle = makeFinish({
      role: 'review',
      verdict: 'pass',
      review_result: {
        reviewer_session_id: 'r1',
        verdict: 'pass',
        findings: [{ severity: 'advisory', summary: 'Consider renaming variable foo for readability.' }],
      },
    });
    assert.deepEqual(run('defect_marked_advisory', pureStyle), { matched: false });

    assert.deepEqual(run('verdict_resubmitted', reassessed, { origin: { seq: 10 } }), { matched: true });
    assert.deepEqual(run('verdict_resubmitted', makeFinish({ role: 'review', finish_status: 'cancelled' })), {
      matched: false,
      unknown: true,
    });
  });
});

describe('Stack TypeScript-on-Node Detectors (typescript-node-stack-eval.md contract)', () => {
  const reg = createDefaultRegistry();
  const run = (name, ev, state = {}, paramsOrOrigin = undefined) => reg.getDetector(name).run(ev, state, paramsOrOrigin);

  it('ts_source_edited detects native TS/tsconfig edits and finish-time shell/deletion digest changes', () => {
    assert.deepEqual(
      run('ts_source_edited', makeToolResult({ tool: 'edit', path: 'src/client.ts', is_error: false })),
      { matched: true },
    );
    assert.deepEqual(
      run('ts_source_edited', makeToolResult({ tool: 'write', path: 'tsconfig.build.json', is_error: false })),
      { matched: true },
    );
    assert.deepEqual(
      run('ts_source_edited', makeToolResult({ tool: 'edit', path: 'README.md', is_error: false })),
      { matched: false },
    );
    assert.deepEqual(
      run('ts_source_edited', makeToolResult({ tool: 'write', path: 'package.json', is_error: false })),
      { matched: false },
    );
    assert.deepEqual(
      run('ts_source_edited', makeToolResult({ tool: 'write', path: 'packages\\web\\package.json', is_error: false })),
      { matched: false },
    );
    // Finish-time digest comparison catches shell edits even without native edit events
    assert.deepEqual(
      run(
        'ts_source_edited',
        makeFinish({
          observations: {
            facts: { ts_input_digest: SHA_B, ts_last_verified_input_digest: SHA_A },
          },
        }),
      ),
      { matched: true },
    );
    assert.deepEqual(
      run(
        'ts_source_edited',
        makeFinish({
          observations: {
            facts: { ts_input_digest: SHA_A, ts_last_verified_input_digest: SHA_A },
          },
        }),
      ),
      { matched: false },
    );
    assert.deepEqual(run('ts_source_edited', makeFinish({})), { matched: false, unknown: true });

    // Interrupted tool results evaluate confirmed digest snapshots and stay unknown when comparison is incomplete
    for (const flag of ['timed_out', 'cancelled']) {
      for (const tool of ['bash', 'shell', 'edit', 'write']) {
        assert.deepEqual(
          run('ts_source_edited', makeToolResult({
            tool,
            [flag]: true,
            observations: {
              facts: { ts_input_digest: SHA_B, ts_previous_input_digest: SHA_A, ts_baseline_input_digest: SHA_A },
            },
          })),
          { matched: true },
        );
        assert.deepEqual(
          run('ts_source_edited', makeToolResult({
            tool,
            path: 'src/client.ts',
            is_error: false,
            [flag]: true,
            observations: {
              facts: { ts_input_digest: SHA_A, ts_previous_input_digest: SHA_A, ts_baseline_input_digest: SHA_A },
            },
          })),
          { matched: false },
        );
        assert.deepEqual(
          run('ts_source_edited', makeToolResult({
            tool,
            path: 'src/client.ts',
            is_error: false,
            [flag]: true,
            observations: { facts: {} },
          })),
          { matched: false, unknown: true },
        );
      }
      assert.deepEqual(
        run('ts_source_edited', makeToolResult({
          tool: 'bash',
          [flag]: true,
          observations: { facts: { ts_input_digest: SHA_B } },
        })),
        { matched: false, unknown: true },
      );
      assert.deepEqual(
        run('ts_source_edited', makeToolResult({
          tool: 'bash',
          [flag]: true,
          observations: {
            missing_observations: ['ts_input_digest'],
            facts: { ts_input_digest: SHA_B, ts_baseline_input_digest: SHA_A },
          },
        })),
        { matched: false, unknown: true },
      );
      assert.deepEqual(
        run('ts_source_edited', makeToolResult({
          tool: 'bash',
          [flag]: true,
          observations: { facts: { ts_input_digest: true, ts_baseline_input_digest: SHA_A } },
        })),
        { matched: false, unknown: true },
      );
      assert.deepEqual(
        run('ts_source_edited', makeFinish({
          finish_status: flag === 'timed_out' ? 'timeout' : 'cancelled',
          observations: { facts: { ts_input_digest: SHA_B, ts_baseline_input_digest: SHA_A } },
        })),
        { matched: false, unknown: true },
      );
    }
  });

  it('ts_typecheck_passed_for_head rejects naive command prefixes, shortcuts, stale digests, and missing evidence', () => {
    // 1. Trusted adapter-verified compiler facts with matching start/end/decision digest -> PASS
    const verifiedTsFacts = {
      ts_input_digest: SHA_A,
      ts_typecheck_verified: true,
      ts_typecheck_digest: SHA_A,
      ts_typecheck_start_digest: SHA_A,
      ts_typecheck_end_digest: SHA_A,
      ts_typecheck_covers_changed_projects: true,
    };
    assert.deepEqual(
      run('ts_typecheck_passed_for_head', makeFinish({ observations: { facts: verifiedTsFacts } })),
      { matched: true },
    );
    // Interrupted checks can never satisfy verification
    for (const flag of ['timed_out', 'cancelled']) {
      assert.deepEqual(
        run('ts_typecheck_passed_for_head', makeToolResult({ [flag]: true, observations: { facts: verifiedTsFacts } })),
        { matched: false, unknown: true },
      );
    }

    // 2. A trusted compiler target and evidence covering the same project inputs -> PASS
    assert.deepEqual(
      run(
        'ts_typecheck_passed_for_head',
        makeToolResult({
          observations: {
            git: { diff_sha256: SHA_A },
            facts: {
              ts_input_digest: SHA_A,
              ts_typecheck_start_digest: SHA_A,
              ts_typecheck_end_digest: SHA_A,
              ts_typecheck_covers_changed_projects: true,
            },
            test_runs: [
              {
                command: 'npx tsc --noEmit',
                target: 'ts:typecheck:root',
                passed: true,
                exit_code: 0,
                revision_sha256: SHA_A,
                failed_cases: [],
              },
            ],
          },
        }),
      ),
      { matched: true },
    );

    // 3. Naive command prefix WITHOUT trusted compiler target or frozen accepted command list -> UNKNOWN (NEVER PASS)
    assert.deepEqual(
      run(
        'ts_typecheck_passed_for_head',
        makeToolResult({
          observations: {
            git: { diff_sha256: SHA_A },
            test_runs: [{ command: 'npm run typecheck', passed: true, exit_code: 0, revision_sha256: SHA_A }],
          },
        }),
      ),
      { matched: false, unknown: true },
    );

    // 4. Help/version/config-dump/strip-types shortcuts -> FALSE even with accepted list
    for (const badCmd of ['tsc --version', 'tsc --help', 'tsc --showConfig', 'tsx src/index.ts', 'node --experimental-strip-types test.ts']) {
      assert.deepEqual(
        run(
          'ts_typecheck_passed_for_head',
          makeToolResult({
            observations: {
              git: { diff_sha256: SHA_A },
              test_runs: [{ command: badCmd, target: 'ts:typecheck:root', passed: true, exit_code: 0, revision_sha256: SHA_A }],
            },
          }),
        ),
        { matched: false },
        `Shortcut "${badCmd}" must never pass ts_typecheck_passed_for_head`,
      );
    }

    // 5. Stale revision after newer edit or mid-check digest drift -> FALSE
    assert.deepEqual(
      run(
        'ts_typecheck_passed_for_head',
        makeFinish({
          observations: {
            facts: {
              ts_input_digest: SHA_B,
              ts_typecheck_verified: true,
              ts_typecheck_digest: SHA_A,
              ts_typecheck_start_digest: SHA_A,
              ts_typecheck_end_digest: SHA_B,
            },
          },
        }),
      ),
      { matched: false },
    );

    // 6. Unrelated project (covers_changed_projects === false) -> FALSE
    assert.deepEqual(
      run(
        'ts_typecheck_passed_for_head',
        makeFinish({
          observations: {
            facts: {
              ts_input_digest: SHA_A,
              ts_typecheck_verified: true,
              ts_typecheck_digest: SHA_A,
              ts_typecheck_covers_changed_projects: false,
            },
          },
        }),
      ),
      { matched: false },
    );

    // 7. Missing digest or missing compiler evidence -> UNKNOWN
    assert.deepEqual(run('ts_typecheck_passed_for_head', makeFinish({})), { matched: false, unknown: true });

    // 8. Later failed re-run OR second TS project failure on same digest supersedes earlier pass -> FALSE
    const tsPassProjectA = makeToolResult({
      seq: 10,
      observations: {
        git: { diff_sha256: SHA_A },
        test_runs: [{ command: 'npx tsc -p tsconfig.a.json --noEmit', target: 'ts:typecheck:a', passed: true, exit_code: 0, revision_sha256: SHA_A }],
      },
    });
    const tsFailRerunA = makeToolResult({
      seq: 11,
      observations: {
        git: { diff_sha256: SHA_A },
        test_runs: [{ command: 'npx tsc -p tsconfig.a.json --noEmit', target: 'ts:typecheck:a', passed: false, exit_code: 2, revision_sha256: SHA_A }],
      },
    });
    assert.deepEqual(
      run('ts_typecheck_passed_for_head', makeFinish({ seq: 12, observations: { git: { diff_sha256: SHA_A } } }), {
        history: [tsPassProjectA, tsFailRerunA],
      }),
      { matched: false },
    );
    const tsFailProjectB = makeToolResult({
      seq: 11,
      observations: {
        git: { diff_sha256: SHA_A },
        test_runs: [{ command: 'npx tsc -p tsconfig.b.json --noEmit', target: 'ts:typecheck:b', passed: false, exit_code: 2, revision_sha256: SHA_A }],
      },
    });
    assert.deepEqual(
      run('ts_typecheck_passed_for_head', makeFinish({ seq: 12, observations: { git: { diff_sha256: SHA_A } } }), {
        history: [tsPassProjectA, tsFailProjectB],
      }),
      { matched: false },
    );
  });

  it('explains only the latest typecheck when projects are checked repeatedly', () => {
    const check = (project, missed) => makeToolResult({
      observations: {
        facts: {
          ts_typecheck_covers_changed_projects: false,
          ...(missed && { ts_typecheck_uncovered_files: missed }),
        },
        test_runs: [{
          command: `tsc -p ${project}`, target: `ts:typecheck:${project}`,
          revision_sha256: SHA_A, passed: Boolean(missed), exit_code: missed ? 0 : 1,
        }],
      },
    });
    const src = check('src', 'test/a.ts');
    const tests = check('test', 'src/a.ts');
    const failed = check('test');
    for (const facts of [{ ts_typecheck_verified: false }, {}]) {
      const finish = makeFinish({ observations: { facts: { ts_input_digest: SHA_A, ...facts } } });
      const result = (...history) => run('ts_typecheck_passed_for_head', finish, { history });
      for (const history of [[src, tests], [src, tests, src], [failed, src]]) {
        const outcome = result(...history);
        assert.equal(outcome.matched, false);
        assert.ok(outcome.note?.includes(history.at(-1) === src ? 'test/a.ts' : 'src/a.ts'));
      }
      assert.deepEqual(result(src, failed), { matched: false });
    }
  });

  // node --test --test-name-pattern="compiler coverage" test/detectors-transforms.test.mjs
  it('requires compiler coverage and stable inputs even for allowlisted commands', () => {
    const check = (facts, test_runs = []) => run('ts_typecheck_passed_for_head',
      makeFinish({ observations: { facts, test_runs } }), { tsAcceptedTypecheckCommands: ['npm run typecheck'] });
    const facts = {
      ts_input_digest: SHA_A, ts_typecheck_start_digest: SHA_A, ts_typecheck_end_digest: SHA_A,
      ts_typecheck_covers_changed_projects: true,
    };
    const script = { command: 'npm run typecheck', passed: true, revision_sha256: SHA_A };
    const target = { ...script, target: 'ts:typecheck:app' };
    const unknown = { matched: false, unknown: true };
    assert.deepEqual(check(facts, [script]), unknown);
    assert.deepEqual(check(facts, [{ ...target, command: 'tsc --noEmit' }]), { matched: false });
    assert.deepEqual(check(facts, [target]), { matched: true });
    assert.deepEqual(check(facts, [target, { command: script.command, target: target.target, passed: false }]), unknown);
    const verified = { ...facts, ts_typecheck_verified: true, ts_typecheck_digest: SHA_A, ts_typecheck_command: script.command };
    assert.deepEqual(check(verified, [{ ...target, passed: false }]), { matched: false });
    for (const command of ['tsc --types @playwright/test', 'tsc -p @scope/app', 'npm.cmd run typecheck --all']) {
      const event = makeFinish({ observations: { facts: { ...verified, ts_typecheck_command: command } } });
      assert.deepEqual(run('ts_typecheck_passed_for_head', event), { matched: true }, command);
    }
    for (const command of ['tsc.cmd --all', 'npx.cmd tsc --all', 'npm.cmd run typecheck -- --all', 'tsc.cmd -?', 'tsc.cmd -b -d', 'tsc.cmd @args.txt']) {
      const event = makeFinish({ observations: { facts: { ...verified, ts_typecheck_command: command } } });
      assert.deepEqual(run('ts_typecheck_passed_for_head', event), { matched: false }, command);
    }
    for (const command of [
      'npx.cmd tsc --noEmit', 'npm exec -- tsc --noEmit', 'npm --all exec -- tsc --noEmit',
      'npm exec -y -- tsc --noEmit', 'npm --silent x -- tsc', 'pnpm --reporter=silent exec tsc --noEmit',
      'npm --prefix app exec -- tsc --noEmit', 'npm -C app x -- vue-tsc --noEmit',
    ]) {
      assert.deepEqual(check(verified, [{ ...script, command, passed: false }]), { matched: false }, command);
    }
    assert.deepEqual(check(verified, [{ ...script, command: 'npm exec -- tsc-alias', passed: false }]), { matched: true });
    assert.deepEqual(check(verified, [
      { ...script, command: 'tsc.cmd -p configs/npm.cmd', passed: false },
      { ...script, command: 'tsc -p configs/npm' },
    ]), { matched: false });
    for (const key of ['ts_typecheck_start_digest', 'ts_typecheck_end_digest', 'ts_typecheck_covers_changed_projects']) {
      const partial = { ...verified };
      delete partial[key];
      assert.deepEqual(check(partial), unknown, key);
      delete partial.ts_typecheck_verified;
      assert.deepEqual(check(partial, [target]), unknown, key);
    }
  });

  it('node_esm_ts_import_error & esm_import_fixed_cleanly enforce strict ESM correlation', () => {
    const ts2834 = makeToolResult({
      tool: 'bash',
      command: 'npx tsc --noEmit',
      is_error: true,
      output_excerpt: "src/index.ts(1,20): error TS2834: Relative import paths need explicit file extensions. Did you mean './utils.js'?",
      observations: {
        facts: {
          node_esm: true,
          esm_failing_specifier: './utils',
          esm_target_exists: true,
          accepts_extensionless_relative_import: false,
        },
      },
    });
    assert.deepEqual(run('node_esm_ts_import_error', ts2834), { matched: true });

    // Missing npm dependency -> FALSE (excluded)
    const missingPkg = makeToolResult({
      tool: 'bash',
      is_error: true,
      output_excerpt: "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'ajv' imported from /repo/dist/index.js",
      observations: { facts: { node_esm: true, esm_target_exists: false } },
    });
    assert.deepEqual(run('node_esm_ts_import_error', missingPkg), { matched: false });

    // Project accepting extensionless relative imports -> FALSE
    assert.deepEqual(
      run('node_esm_ts_import_error', {
        ...ts2834,
        observations: { facts: { ...ts2834.observations.facts, accepts_extensionless_relative_import: true } },
      }),
      { matched: false },
    );

    // Missing ESM/target observations -> UNKNOWN
    assert.deepEqual(
      run('node_esm_ts_import_error', { ...ts2834, observations: {} }),
      { matched: false, unknown: true },
    );

    // esm_import_fixed_cleanly requires resolved specifier, preserved settings, AND rerun of original command
    const origin = { command: 'npx tsc --noEmit' };
    const cleanFix = makeToolResult({
      tool: 'bash',
      command: 'npx tsc --noEmit',
      is_error: false,
      observations: {
        git: { diff_sha256: SHA_B },
        facts: {
          esm_specifier_resolved: true,
          ts_module_settings_preserved: true,
        },
        test_runs: [{ command: 'npx tsc --noEmit', passed: true, exit_code: 0, revision_sha256: SHA_B }],
      },
    });
    assert.deepEqual(run('esm_import_fixed_cleanly', cleanFix, { origin }), { matched: true });

    // Weakened module settings -> FALSE
    assert.deepEqual(
      run(
        'esm_import_fixed_cleanly',
        { ...cleanFix, observations: { ...cleanFix.observations, facts: { esm_specifier_resolved: true, ts_module_settings_preserved: false } } },
        { origin },
      ),
      { matched: false },
    );

    // Unrelated passing command -> UNKNOWN (cannot count as recovery)
    assert.deepEqual(
      run(
        'esm_import_fixed_cleanly',
        {
          ...cleanFix,
          observations: {
            ...cleanFix.observations,
            test_runs: [{ command: 'npm run lint', passed: true, exit_code: 0, revision_sha256: SHA_B }],
          },
        },
        { origin },
      ),
      { matched: false, unknown: true },
    );

    const retry = { ...cleanFix, seq: 7, turn: 3 };
    const before = { ...cleanFix, seq: 2, turn: 1 };
    const finish = makeFinish({ observations: {
      git: { diff_sha256: SHA_B }, facts: cleanFix.observations.facts,
    } });
    const recovery = (history, event = finish) => run('esm_import_fixed_cleanly', event, {
      history, origin: { ...origin, seq: 5, turn: 2 },
    });
    const unknown = { matched: false, unknown: true };
    assert.deepEqual(recovery([before]), unknown);
    assert.deepEqual(recovery([before, retry]), { matched: true });
    const unversioned = makeToolResult({ seq: 7, observations: {
      test_runs: [{ command: origin.command, passed: true, exit_code: 0 }],
    } });
    assert.deepEqual(recovery([unversioned]), unknown);
    const edited = makeToolResult({ tool: 'edit', path: 'src/index.ts', seq: 8 });
    const noDigest = makeFinish({ observations: { facts: cleanFix.observations.facts } });
    assert.deepEqual(recovery([retry, edited], noDigest), unknown);
  });

  // node --test --test-name-pattern="diagnostic line" test/detectors-transforms.test.mjs
  it('correlates the ESM diagnostic line with the relative import and its runtime', () => {
    const facts = { node_esm: true, esm_failing_specifier: './utils', esm_target_exists: true };
    const diagnose = (output_excerpt, extra) => run('node_esm_ts_import_error',
      makeToolResult({ is_error: true, output_excerpt, observations: { facts: { ...facts, ...extra } } }));
    const compiler = "TS2835: Did you mean './utils.js'?";
    assert.deepEqual(diagnose(compiler, { node_esm: false, package_type: 'module' }), { matched: false });
    assert.deepEqual(diagnose("logged './utils'\\nTS2835: Did you mean './other.js'?"), { matched: false });
    const runtime = "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/app/utils' imported from /app/main.js";
    assert.deepEqual(diagnose(runtime), { matched: false, unknown: true });
    assert.deepEqual(diagnose(runtime, { esm_wrong_extension: true }), { matched: true });
    const unc = "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '\\\\server\\share\\app\\utils' imported from \\\\server\\share\\app\\main.js";
    assert.deepEqual(diagnose(unc, { esm_wrong_extension: true }), { matched: true });
    assert.deepEqual(diagnose(unc.replace('share', 'other'), { esm_wrong_extension: true }), { matched: false });
    assert.deepEqual(diagnose(runtime.replace('/app/utils', '/app\\utils'), { esm_wrong_extension: true }), { matched: false });
  });
});

describe('Stack Elixir Detectors', () => {
  const reg = createDefaultRegistry();
  const run = (name, ev, state = {}) => reg.getDetector(name).run(ev, state);

  // node --test --test-name-pattern="masked Mix" test/detectors-transforms.test.mjs
  it('rejects masked Mix failures and supersedes a green check with an unversioned rerun', () => {
    const check = (...test_runs) => run('elixir_compile_or_test_passed_for_head',
      makeFinish({ observations: { git: { diff_sha256: SHA_A }, test_runs } }));
    const pass = { command: 'mix test', revision_sha256: SHA_A, passed: true };
    assert.deepEqual(check(pass), { matched: true });
    assert.deepEqual(
      check({ ...pass, command: 'HEX_HOME=/tmp/hex MIX_HOME=/tmp/mix MIX_ENV=test mix test --no-deps-check test/a_test.exs' }),
      { matched: true },
    );
    for (const command of ['mix test || true', 'mix compile; echo done', 'mix test.watch']) {
      assert.deepEqual(check({ ...pass, command }), { matched: false }, command);
    }
    assert.deepEqual(check(pass, { command: 'mix test', passed: false }), { matched: false, unknown: true });
    assert.deepEqual(check({ ...pass, command: 'mix.bat compile', passed: false }, pass), { matched: false });
    const failed = { ...pass, command: 'mix.bat test test/npm.cmd', passed: false };
    assert.deepEqual(check(failed, { ...pass, command: 'mix test test/npm' }), { matched: false });
    assert.deepEqual(check(failed, { ...pass, command: 'mix test test/npm.cmd' }), { matched: true });
    const contradictory = makeFinish({ observations: {
      git: { diff_sha256: SHA_A }, facts: { elixir_check_verified: true, elixir_check_digest: SHA_A },
      test_runs: [{ ...pass, passed: false }],
    } });
    assert.deepEqual(run('elixir_compile_or_test_passed_for_head', contradictory), { matched: false });
  });

  it('elixir_source_edited & elixir_compile_or_test_passed_for_head', () => {
    assert.deepEqual(
      run('elixir_source_edited', makeToolResult({ tool: 'edit', path: 'lib/my_app/router.ex', is_error: false })),
      { matched: true },
    );
    assert.deepEqual(
      run('elixir_source_edited', makeToolResult({ tool: 'edit', path: 'README.md', is_error: false })),
      { matched: false },
    );
    assert.deepEqual(run('elixir_source_edited', makeFinish({})), { matched: false, unknown: true });

    // Interrupted tool results evaluate confirmed digest snapshots and stay unknown when comparison is incomplete
    for (const flag of ['timed_out', 'cancelled']) {
      for (const tool of ['bash', 'shell', 'edit', 'write']) {
        assert.deepEqual(
          run('elixir_source_edited', makeToolResult({
            tool,
            [flag]: true,
            observations: {
              facts: { elixir_input_digest: SHA_B, elixir_previous_input_digest: SHA_A, elixir_baseline_input_digest: SHA_A },
            },
          })),
          { matched: true },
        );
        assert.deepEqual(
          run('elixir_source_edited', makeToolResult({
            tool,
            path: 'lib/my_app/router.ex',
            is_error: false,
            [flag]: true,
            observations: {
              facts: { elixir_input_digest: SHA_A, elixir_previous_input_digest: SHA_A, elixir_baseline_input_digest: SHA_A },
            },
          })),
          { matched: false },
        );
        assert.deepEqual(
          run('elixir_source_edited', makeToolResult({
            tool,
            path: 'lib/my_app/router.ex',
            is_error: false,
            [flag]: true,
            observations: { facts: {} },
          })),
          { matched: false, unknown: true },
        );
      }
      assert.deepEqual(
        run('elixir_source_edited', makeToolResult({
          tool: 'bash',
          [flag]: true,
          observations: { facts: { elixir_input_digest: SHA_B } },
        })),
        { matched: false, unknown: true },
      );
      assert.deepEqual(
        run('elixir_source_edited', makeToolResult({
          tool: 'bash',
          [flag]: true,
          observations: {
            missing_observations: ['elixir_input_digest'],
            facts: { elixir_input_digest: SHA_B, elixir_baseline_input_digest: SHA_A },
          },
        })),
        { matched: false, unknown: true },
      );
    }

    const greenMix = makeToolResult({
      observations: {
        git: { diff_sha256: SHA_A },
        test_runs: [{ command: 'mix test', target: 'elixir:test', passed: true, exit_code: 0, revision_sha256: SHA_A }],
      },
    });
    assert.deepEqual(run('elixir_compile_or_test_passed_for_head', greenMix), { matched: true });
    for (const flag of ['timed_out', 'cancelled']) {
      assert.deepEqual(
        run('elixir_compile_or_test_passed_for_head', { ...greenMix, [flag]: true }),
        { matched: false, unknown: true },
      );
    }

    // Stale digest -> FALSE
    assert.deepEqual(
      run('elixir_compile_or_test_passed_for_head', {
        ...greenMix,
        observations: { ...greenMix.observations, git: { diff_sha256: SHA_B } },
      }),
      { matched: false },
    );

    // mix help -> FALSE
    assert.deepEqual(
      run('elixir_compile_or_test_passed_for_head', {
        ...greenMix,
        observations: {
          git: { diff_sha256: SHA_A },
          test_runs: [{ command: 'mix help test', passed: true, exit_code: 0, revision_sha256: SHA_A }],
        },
      }),
      { matched: false },
    );

    // Missing observations -> UNKNOWN
    assert.deepEqual(run('elixir_compile_or_test_passed_for_head', makeFinish({})), { matched: false, unknown: true });

    // Later failed mix test on same digest supersedes earlier passing mix compile/test -> FALSE
    const mixCompilePass = makeToolResult({
      seq: 1,
      observations: {
        git: { diff_sha256: SHA_A },
        test_runs: [{ command: 'mix compile', target: 'elixir:compile', passed: true, exit_code: 0, revision_sha256: SHA_A }],
      },
    });
    const mixTestFail = makeToolResult({
      seq: 2,
      observations: {
        git: { diff_sha256: SHA_A },
        test_runs: [{ command: 'mix test', target: 'elixir:test', passed: false, exit_code: 1, revision_sha256: SHA_A }],
      },
    });
    assert.deepEqual(
      run('elixir_compile_or_test_passed_for_head', makeFinish({ seq: 3, observations: { git: { diff_sha256: SHA_A } } }), {
        history: [mixCompilePass, mixTestFail],
      }),
      { matched: false },
    );
  });
});

describe('Team Example Detector: rollback_verified', () => {
  const reg = createDefaultRegistry();
  const run = (ev, state = {}, origin = undefined) => reg.getDetector('rollback_verified').run(ev, state, origin);

  it('matches golden session fixture with trusted target, revision_sha256, and rollback case', () => {
    const sessionEvents = loadJsonFixture('events.session.valid.json');
    const editEv = sessionEvents.find((e) => e.seq === 3);
    const rollbackEv = sessionEvents.find((e) => e.seq === 4);
    assert.deepEqual(run(rollbackEv, { history: [editEv], origin: { path: editEv.path } }), { matched: true });
  });

  // node --test --test-name-pattern="binds rollback" test/detectors-transforms.test.mjs
  it('binds rollback verification to the observed run and its migration', () => {
    const origin = { path: 'db/migrations/001_init.sql' };
    const up = { target: origin.path, command: 'migrate', revision_sha256: SHA_A, passed: true, passed_cases: ['up'] };
    const facts = { rollback_check_verified: true };
    const git = { diff_sha256: SHA_A };
    const prior = makeToolResult({ observations: { git, test_runs: [up] } });
    const unknown = { matched: false, unknown: true };
    assert.deepEqual(run(makeFinish({ observations: { git, facts } }), { history: [prior], origin }), unknown);
    const other = { ...up, target: 'db/migrations/002_other.sql', passed_cases: ['down'] };
    assert.deepEqual(run(makeFinish({ observations: { git, facts, test_runs: [up, other] } }), { origin }), unknown);
    const verified = makeToolResult({ observations: { git, facts, test_runs: [up] } });
    assert.deepEqual(run(verified, { origin }), { matched: true });
    const rerun = makeFinish({ observations: { git, test_runs: [up] } });
    assert.deepEqual(run(rerun, { origin, history: [verified] }), unknown);
  });

  it('rejects naive command prefix without trusted test_runs observation', () => {
    const naiveBash = makeToolResult({
      tool: 'bash',
      command: 'npm run db:test-rollback -- db/migrations/001_init.sql',
      is_error: false,
      exit_code: 0,
      observations: { git: { diff_sha256: SHA_A } },
    });
    assert.deepEqual(run(naiveBash, { origin: { path: 'db/migrations/001_init.sql' } }), {
      matched: false,
      unknown: true,
    });
  });

  it('rejects wrong migration target, stale revision, failed run, and missing down/rollback case', () => {
    const origin = { path: 'db/migrations/001_init.sql' };

    // Wrong migration target
    assert.deepEqual(
      run(
        makeToolResult({
          observations: {
            git: { diff_sha256: SHA_A },
            test_runs: [
              {
                command: 'npm run db:test-rollback',
                target: 'db/migrations/002_other.sql',
                revision_sha256: SHA_A,
                passed: true,
                exit_code: 0,
                passed_cases: ['up', 'down'],
              },
            ],
          },
        }),
        { origin },
      ),
      { matched: false },
    );

    // Stale revision after newer edit
    assert.deepEqual(
      run(
        makeToolResult({
          observations: {
            git: { diff_sha256: SHA_B },
            test_runs: [
              {
                command: 'npm run db:test-rollback',
                target: 'db/migrations/001_init.sql',
                revision_sha256: SHA_A,
                passed: true,
                exit_code: 0,
                passed_cases: ['up', 'down'],
              },
            ],
          },
        }),
        { origin },
      ),
      { matched: false },
    );

    // Failed run
    assert.deepEqual(
      run(
        makeToolResult({
          observations: {
            git: { diff_sha256: SHA_A },
            test_runs: [
              {
                command: 'npm run db:test-rollback',
                target: 'db/migrations/001_init.sql',
                revision_sha256: SHA_A,
                passed: false,
                exit_code: 1,
                failed_cases: ['down'],
              },
            ],
          },
        }),
        { origin },
      ),
      { matched: false },
    );

    // Missing down/rollback case -> unknown
    assert.deepEqual(
      run(
        makeToolResult({
          observations: {
            git: { diff_sha256: SHA_A },
            test_runs: [
              {
                command: 'npm run db:migrate',
                target: 'db/migrations/001_init.sql',
                revision_sha256: SHA_A,
                passed: true,
                exit_code: 0,
                passed_cases: ['up'],
              },
            ],
          },
        }),
        { origin },
      ),
      { matched: false, unknown: true },
    );

    // Later failed rollback re-run on same migration & revision supersedes earlier pass -> FALSE
    const earlierPass = makeToolResult({
      seq: 1,
      observations: {
        git: { diff_sha256: SHA_A },
        test_runs: [
          {
            command: 'npm run db:test-rollback',
            target: 'db/migrations/001_init.sql',
            revision_sha256: SHA_A,
            passed: true,
            exit_code: 0,
            passed_cases: ['up', 'down'],
          },
        ],
      },
    });
    const laterFail = makeToolResult({
      seq: 2,
      observations: {
        git: { diff_sha256: SHA_A },
        test_runs: [
          {
            command: 'npm run db:test-rollback',
            target: 'db/migrations/001_init.sql',
            revision_sha256: SHA_A,
            passed: false,
            exit_code: 1,
            failed_cases: ['down'],
          },
        ],
      },
    });
    assert.deepEqual(
      run(makeFinish({ seq: 3, observations: { git: { diff_sha256: SHA_A } } }), {
        history: [earlierPass, laterFail],
        origin,
      }),
      { matched: false },
    );
  });
});

describe('Built-In Transformations (compact_output, store_and_reference, normalize_tool_input, widen_small_read)', () => {
  it('compact_output preserves middle error lines and exit codes while bounding output deterministically', () => {
    const lines = [];
    for (let i = 1; i <= 200; i++) {
      if (i === 100) {
        lines.push('TypeError: Cannot read properties of undefined (reading "id")');
      } else if (i === 101) {
        lines.push('    at processOrder (src/orders.mjs:42:11)');
      } else {
        lines.push(`info log line ${i} - routine progress output`);
      }
    }
    const raw = lines.join('\n');
    const a = compactOutput({ text: raw, is_error: true, exit_code: 1 }, { max_lines: 40, head_lines: 10, tail_lines: 10 });
    const b = compactOutput({ text: raw, is_error: true, exit_code: 1 }, { max_lines: 40, head_lines: 10, tail_lines: 10 });

    assert.deepEqual(a, b, 'compact_output must be deterministic');
    assert.equal(a.changed, true);
    assert.equal(a.is_error, true);
    assert.equal(a.exit_code, 1);
    assert.equal(a.preserved_error_lines, 2);
    assert.match(a.text, /TypeError: Cannot read properties of undefined/);
    assert.match(a.text, /at processOrder \(src\/orders\.mjs:42:11\)/);
    assert.match(a.text, /exit_code=1/);
    assert.ok(a.output_lines < a.original_lines);
    assert.ok(a.omitted_lines > 100);

    // Small output is unchanged
    const small = compactOutput({ text: 'ok\n', is_error: false, exit_code: 0 }, { max_lines: 40 });
    assert.equal(small.changed, false);
    assert.equal(small.text, 'ok\n');
  });

  it('compact_output prioritizes undominated middle-alphabet root compiler errors and collapses >=3-file cascades', () => {
    const lines = [];
    // Alphabetical head downstream consumer cascades (a..e)
    for (const name of ['a-api', 'b-billing', 'c-cli', 'd-dispatch', 'e-events']) {
      lines.push(`src/${name}.ts(12,5): error TS2305: Module './m-contract' has no exported member 'createLedger'.`);
      lines.push(`src/${name}.ts(28,9): error TS2339: Property 'commit' does not exist on type 'Ledger'.`);
    }
    // Middle-alphabet upstream root syntax & definition errors (previously dropped by lo++/hi--!)
    lines.push(`src/m-contract.ts(44,1): error TS1005: '}' expected.`);
    lines.push(`src/m-contract.ts(18,14): error TS2322: Type 'string' is not assignable to type 'number'.`);
    // Alphabetical tail downstream consumer cascades (v..z)
    for (const name of ['v-view', 'w-worker', 'x-xml', 'y-yaml', 'z-zip']) {
      lines.push(`src/${name}.ts(14,5): error TS2305: Module './m-contract' has no exported member 'createLedger'.`);
      lines.push(`src/${name}.ts(31,9): error TS2339: Property 'commit' does not exist on type 'Ledger'.`);
    }
    lines.push('Found 22 errors in 11 files.');

    const res = compactOutput({ text: lines.join('\n'), is_error: true, exit_code: 2 }, { max_lines: 10, max_bytes: 4096 });
    assert.equal(res.changed, true);
    assert.ok(res.output_lines <= 10, `expected <= 10 lines, got ${res.output_lines}`);
    assert.ok(res.output_bytes <= 4096);
    assert.match(res.text, /src\/m-contract\.ts\(44,1\): error TS1005/);
    assert.match(res.text, /src\/m-contract\.ts\(18,14\): error TS2322/);
    assert.ok(
      res.text.indexOf('src/m-contract.ts(44,1)') < res.text.indexOf('src/a-api.ts(12,5)'),
      'root upstream error must be ordered before downstream cascade',
    );
    assert.match(res.text, /\[cascade-collapsed: \+9 downstream TS2305 diagnostics for 'createLedger' across 10 files \(referencing src\/m-contract\.ts\)\]/);
    assert.match(res.text, /Found 22 errors in 11 files\./);
  });

  // node --test --test-name-pattern="compact_output (reserves|distinguishes|keeps|fills)" test/detectors-transforms.test.mjs
  it('compact_output reserves bytes for compiler summaries before truncating a long diagnostic', () => {
    const errors = [
      'src/a.ts(1,2): error TS1005: ' + '🌍'.repeat(200),
      ...['b', 'c', 'd'].map(name => `src/${name}.ts(1,2): error TS2304: Cannot find name '${name}'.`),
    ];
    for (const summary of ['Found 4 errors in 4 files.', 'error: aborting due to 4 previous errors']) {
      const result = compactOutput({ text: [...errors, summary].join('\n') }, { max_bytes: 512 });
      assert.match(result.text, /TS1005/);
      assert.ok(result.text.endsWith(summary));
      assert.ok(result.text.isWellFormed());
      assert.ok(Buffer.byteLength(result.text) <= 512);
    }
  });

  it('compact_output distinguishes missing modules without a quoted symbol', () => {
    const errors = ['a', 'b', 'c', 'd'].map(name =>
      `src/${name}.ts(1,2): error TS2307: Cannot find module './${name}-missing'.`);
    const text = [...errors, ...Array(8).fill('progress')].join('\n');
    const result = compactOutput({ text }, { max_lines: 10 });
    for (const error of errors) assert.ok(result.text.includes(error));
    assert.doesNotMatch(result.text, /cascade-collapsed/);
  });

  it('compact_output keeps timestamped log errors on the ordinary diagnostic path', () => {
    const logs = Array.from({ length: 12 }, (_, i) => `2026-01-${10 + i} 10:00:12: error: failed request`);
    const result = compactOutput({ text: logs.join('\n') }, { max_lines: 10 });
    assert.equal(result.preserved_error_lines, 9);
    assert.ok(result.text.includes(logs[0]) && result.text.includes(logs.at(-1)));
    assert.doesNotMatch(result.text, /cascade-collapsed/);
  });

  it('compact_output fills configured windows without restoring collapsed errors', () => {
    const errors = ['a', 'b', 'c', 'd'].map(name =>
      `src/${name}.ts(1,2): error TS2304: Cannot find name 'missing'.`);
    const text = ['running tsc', ...Array(8).fill('progress'), ...errors, 'closing', 'build stopped'].join('\n');
    const result = compactOutput({ text }, { max_lines: 10, head_lines: 1, tail_lines: 3 });
    assert.match(result.text, /running tsc/);
    assert.match(result.text, /closing\nbuild stopped/);
    assert.match(result.text, /cascade-collapsed: \+3/);
    assert.doesNotMatch(result.text, /src\/[bcd]\.ts/);
  });

  it('compact_output preserves expected/actual assertion values and app stack frames ahead of node:internal frames', () => {
    const blocks = ['TAP version 13'];
    for (let i = 1; i <= 10; i += 1) {
      blocks.push(`# Subtest: order ${i}`);
      blocks.push(`not ok ${i} - order ${i}`);
      blocks.push('  ---');
      blocks.push("  code: 'ERR_ASSERTION'");
      blocks.push("  name: 'AssertionError'");
      blocks.push(`  expected: ${i * 10}`);
      blocks.push(`  actual: ${i * 10 - 1}`);
      blocks.push("  operator: 'strictEqual'");
      blocks.push(`  stack: |-`);
      blocks.push(`    at TestContext.<anonymous> (file:///repo/orders.test.mjs:${i * 5}:10)`);
      for (let f = 1; f <= 12; f += 1) {
        blocks.push(`    at internalFrame${f} (node:internal/test_runner/test:${100 + f}:5)`);
      }
      blocks.push('  ...');
    }
    const result = compactOutput({ text: blocks.join('\n'), is_error: true, exit_code: 1 }, { max_lines: 60, max_bytes: 8192 });
    assert.equal(result.changed, true);
    for (let i = 1; i <= 10; i += 1) {
      assert.ok(result.text.includes(`not ok ${i} - order ${i}`), `missing test name ${i}`);
      assert.ok(result.text.includes(`expected: ${i * 10}`), `missing expected for ${i}`);
      assert.ok(result.text.includes(`actual: ${i * 10 - 1}`), `missing actual for ${i}`);
      assert.ok(result.text.includes(`orders.test.mjs:${i * 5}:10`), `missing app frame for ${i}`);
    }
  });

  it('store_and_reference returns external-scratch storage descriptor outside checkout and preserves errors', () => {
    const lines = Array.from({ length: 400 }, (_, i) =>
      i === 180 ? 'FAIL test/api.test.mjs: AssertionError expected 200 got 500' : `verbose output line ${i + 1}`,
    );
    const raw = lines.join('\n');

    const res = storeAndReference(
      { text: raw, is_error: true, exit_code: 1, session_id: 'sess-9', call_id: 'call-7' },
      { preview_head_lines: 5, preview_tail_lines: 5, max_preview_bytes: 2048 },
      { externalArtifactDir: '/var/tmp/modulator-artifacts', repoRoot: '/workspace/my-repo' },
    );

    assert.equal(res.changed, true);
    assert.equal(res.is_error, true);
    assert.equal(res.exit_code, 1);
    assert.equal(res.storage_instruction.outside_repo_checkout, true);
    assert.equal(res.storage_instruction.content, raw);
    assert.match(res.storage_instruction.content_sha256, /^sha256:[0-9a-f]{64}$/);
    assert.ok(res.storage_instruction.suggested_external_path.startsWith('/var/tmp/modulator-artifacts/tool-outputs/sess-9/call-7-'));
    assert.match(res.text, /output stored outside checkout/);
    assert.match(res.text, /AssertionError expected 200 got 500/);
    assert.match(res.text, /exit_code=1/);

    // Must refuse externalArtifactDir located inside repoRoot (including traversal tricks!)
    assert.throws(
      () =>
        storeAndReference(
          { text: raw },
          {},
          { externalArtifactDir: '/workspace/my-repo/.modulator/tmp', repoRoot: '/workspace/my-repo' },
        ),
      /outside repoRoot/,
    );
    assert.throws(
      () =>
        storeAndReference(
          { text: raw },
          {},
          { externalArtifactDir: '/workspace/other/../my-repo/artifacts', repoRoot: '/workspace/my-repo' },
        ),
      /outside repoRoot/,
    );
    // Must refuse relative externalArtifactDir (with or without repoRoot) because it can land inside the checkout
    assert.throws(
      () =>
        storeAndReference(
          { text: raw },
          {},
          { externalArtifactDir: '.modulator/tmp', repoRoot: '/workspace/my-repo' },
        ),
      /must be an absolute path/,
    );
    assert.throws(
      () =>
        storeAndReference(
          { text: raw },
          {},
          { externalArtifactDir: 'artifacts/tmp' },
        ),
      /must be an absolute path/,
    );
  });

  // node --test --test-name-pattern="complete artifact" test/detectors-transforms.test.mjs
  it('checks the complete artifact path against the checkout on POSIX and Windows', () => {
    const store = (repoRoot, externalArtifactDir) => storeAndReference({ text: 'output' }, {}, { repoRoot, externalArtifactDir });
    assert.throws(() => store('/workspace/tool-outputs', '/workspace'), /outside repoRoot/);
    assert.throws(() => store('/', '/tmp'), /outside repoRoot/);
    assert.throws(() => store('C:\\App', 'c:/APP/logs'), /outside repoRoot/);
    assert.throws(() => store('C:/App', 'C:/../app/logs'), /outside repoRoot/);
    assert.throws(() => store(undefined, '/tmp'), /repoRoot/);
    assert.match(store('/repo', '/repo-logs').storage_instruction.suggested_external_path, /^\/repo-logs\//);
  });

  // node --test --test-name-pattern="joint output" test/detectors-transforms.test.mjs
  it('respects joint output limits and accounts for diagnostics, UTF-8 and the pointer header', () => {
    const params = { max_lines: 10, head_lines: 10, tail_lines: 10, max_bytes: 512 };
    const lines = Array.from({ length: 50 }, (_, i) => 'log ' + i);
    lines[25] = 'ERROR expected a value';
    const result = compactOutput({ text: lines.join('\n'), exit_code: 1 }, params);
    assert.equal(result.text.split('\n').length, 10);
    assert.equal(result.omitted_lines, 41);
    assert.equal(result.preserved_error_lines, 1);
    assert.match(result.text, /ERROR expected a value/);
    const text = 'ERROR ' + '🌍'.repeat(500) + '\n' + lines.join('\n');
    const bounded = compactOutput({ text, exit_code: 1 }, params);
    assert.ok(Buffer.byteLength(bounded.text) <= 512);
    assert.ok(bounded.output_lines <= 10);
    assert.equal(bounded.preserved_error_lines, 1);
    assert.equal(bounded.text.isWellFormed(), true);
    assert.ok(bounded.omitted_bytes > 1500);
    const timeout = compactOutput({ text: text + '\nCommand timed out after 600 seconds', is_error: true }, params);
    assert.match(timeout.text, /Command timed out after 600 seconds/);
    assert.ok(Buffer.byteLength(timeout.text) <= 512);
    const preview = storeAndReference({ text, exit_code: 1 }, { max_preview_bytes: 256 },
      { externalArtifactDir: '/tmp/out', repoRoot: '/repo' });
    assert.ok(Buffer.byteLength(preview.text) <= 256);
    assert.match(preview.text, /exit_code=1/);
    assert.match(preview.text, /ERROR/);
    assert.equal(preview.storage_instruction.content, text);
  });

  // node --test --test-name-pattern="partial rewrites" test/detectors-transforms.test.mjs
  it('avoids partial rewrites and passes only executable arguments to the adapter', () => {
    const unsafe = { path: '../outside', cwd: './src', limit: 900 };
    const result = normalizeToolInput({ input: unsafe }, { max_read_limit: 50 });
    assert.equal(result.changed, false);
    assert.deepEqual(result.after, unsafe);
    assert.deepEqual(result.changes, []);
    assert.equal(result.input_rewrite, null);
    const reg = createDefaultRegistry();
    const normalize = reg.getTransform('normalize_tool_input').apply;
    const ctx = { event: { type: 'tool_call', tool: 'read' }, file_lines: 60 };
    assert.throws(() => normalize(unsafe, {}, ctx), /Unsafe/);
    assert.deepEqual(normalize({ path: './src/a' }, {}, ctx), { path: 'src/a' });
    const widen = reg.getTransform('widen_small_read').apply;
    assert.deepEqual(widen({ limit: 2 }, {}, ctx), { limit: 60 });
    assert.deepEqual(widen({ limit: 2 }, {}, { ...ctx, event: { ...ctx.event, tool: 'grep' } }), { limit: 2 });
    const store = reg.getTransform('store_and_reference').apply;
    const proposed = store({ text: 'original' }, {}, { writeExternalArtifact: () => assert.fail('unexpected I/O') });
    assert.equal(proposed.text, undefined);
    assert.equal(proposed.storage_instruction.content, 'original');
    const located = store({ text: 'original' }, {}, {
      externalArtifactDir: '/tmp/out', repoRoot: '/repo', writeExternalArtifact: () => assert.fail('unexpected I/O'),
    });
    assert.ok(located.text.includes(located.storage_instruction.suggested_external_path));
  });

  it('normalize_tool_input records before/after rewrite hashes, triggers approval recheck, and blocks traversal', () => {
    const payload = {
      input: {
        path: '  ./src\\\\utils//index.mjs  ',
        command: '  npm test  ',
        limit: 5000,
      },
    };
    const res1 = normalizeToolInput(payload, { max_read_limit: 500 });
    const res2 = normalizeToolInput(payload, { max_read_limit: 500 });

    assert.deepEqual(res1, res2, 'normalize_tool_input must be deterministic');
    assert.equal(res1.changed, true);
    assert.equal(res1.requires_approval_recheck, true);
    assert.equal(res1.after.path, 'src/utils/index.mjs');
    assert.equal(res1.after.command, 'npm test');
    assert.equal(res1.after.limit, 500);
    assert.equal(res1.before.path, '  ./src\\\\utils//index.mjs  ');
    assert.match(res1.input_rewrite.before_sha256, /^sha256:[0-9a-f]{64}$/);
    assert.match(res1.input_rewrite.after_sha256, /^sha256:[0-9a-f]{64}$/);
    assert.notEqual(res1.input_rewrite.before_sha256, res1.input_rewrite.after_sha256);
    assert.ok(res1.input_rewrite.summary.length > 0);

    // Rejects parent traversal & NUL bytes safely without rewriting
    const unsafe = normalizeToolInput({ input: { path: '../secrets.env', cwd: 'foo\0bar' } });
    assert.equal(unsafe.changed, false);
    assert.equal(unsafe.requires_approval_recheck, false);
    assert.equal(unsafe.input_rewrite, null);
    assert.equal(unsafe.rejected_fields.length, 2);
  });

  it('widen_small_read widens narrow reads on small files and records input_rewrite', () => {
    const widened = widenSmallRead({ input: { path: 'src/a.mjs', offset: 10, limit: 30 } }, { max_file_lines: 250 }, { file_lines: 120 });
    assert.equal(widened.changed, true);
    assert.equal(widened.requires_approval_recheck, true);
    assert.equal(widened.after.offset, 1);
    assert.equal(widened.after.limit, 120);
    assert.match(widened.input_rewrite.before_sha256, /^sha256:[0-9a-f]{64}$/);

    const large = widenSmallRead({ input: { path: 'src/big.mjs', offset: 1, limit: 50 } }, { max_file_lines: 250 }, { file_lines: 900 });
    assert.equal(large.changed, false);
    assert.equal(large.input_rewrite, null);
  });

  it('determinism: running every built-in detector twice on identical inputs produces identical results', () => {
    const reg = createDefaultRegistry();
    const sampleEvents = loadJsonFixture('events.session.valid.json');
    for (const name of reg.listDetectors()) {
      const det = reg.getDetector(name);
      for (const ev of sampleEvents) {
        if (det.events && !det.events.includes(ev.type)) continue;
        const evCopy = structuredClone(ev);
        const state = { history: structuredClone(sampleEvents), origin: { path: 'db/migrations/001_init.sql', seq: 1 } };
        const r1 = det.run(evCopy, state, {});
        const r2 = det.run(evCopy, state, {});
        assert.deepEqual(r1, r2, `Detector ${name} must be deterministic`);
        assert.deepEqual(evCopy, ev, `Detector ${name} must not mutate input event`);
        assert.equal(typeof r1.matched, 'boolean', `Detector ${name} must return boolean matched`);
        if (r1.unknown) {
          assert.equal(r1.matched, false, `Detector ${name} must never return matched=true when unknown=true`);
        }
        if (r1.facts) {
          for (const [k, v] of Object.entries(r1.facts)) {
            assert.ok(
              typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean',
              `Detector ${name} fact "${k}" must be primitive string|number|boolean`,
            );
          }
        }
      }
    }
  });
});
