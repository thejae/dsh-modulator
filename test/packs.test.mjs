import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CONTRACT_ERROR_CODES,
  SCHEMA_VERSIONS,
  assertImplementsRecordSink,
  computePackDigest,
  createStubAdapterCapabilities,
  createStubRegistry,
  validateEvent,
  validateRecord,
} from '../src/contracts/index.mjs';
import { createDefaultRegistry } from '../src/detectors/index.mjs';

import {
  assertPackNoPrivilegeExpansion,
  buildExplainReport,
  canonicalizeRepoPath,
  createRecordStore,
  createTrustStore,
  describeDataFlow,
  discoverPacks,
  enforceBudgetCeilings,
  enforceToolPermissions,
  filterRulesForModel,
  formatExplain,
  isProtectedRuleId,
  loadBundledPacks,
  loadPackFile,
  loadRepoConfig,
  loadRepoModulatorDir,
  redactEvent,
  redactRecord,
  redactText,
  resolvePacks,
  validateRepoConfig,
} from '../src/packs/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = resolve(HERE, 'fixtures');

function loadFixture(name) {
  return JSON.parse(readFileSync(resolve(FIXTURES_DIR, name), 'utf8'));
}

const tempRoots = [];
function makeTempDir(prefix = 'pi-modulator-packs-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeJson(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function makePack(overrides = {}) {
  const base = {
    schema_version: SCHEMA_VERSIONS.RULE_PACK,
    pack_id: 'sample-pack',
    layer: 'universal',
    version: '1.0.0',
    owner: 'test-owner',
    rules: [
      {
        id: 'sample-rule',
        when: { event: 'tool_result', role: 'build', detector: 'edit_did_not_match' },
        do: { tell: 'Inspect the current file text before retrying.' },
      },
    ],
    ...overrides,
  };
  return base;
}

function withDigest(pack) {
  return { ...pack, digest: computePackDigest(pack) };
}

describe('Pack discovery, `.modulator/` loading, and digest verification (loader.mjs)', () => {
  const registry = createStubRegistry();

  it('discovers bundled universal, stack/<name>, and repo .modulator/ packs + config', () => {
    const root = makeTempDir();
    const packsDir = join(root, 'packs');
    const repoDir = join(root, 'my-repo');

    const universal = loadFixture('pack.universal.valid.json');
    const stackTs = loadFixture('pack.stack.valid.json');
    const team = loadFixture('pack.team.valid.json');

    writeJson(join(packsDir, 'universal', 'pack.json'), universal);
    writeJson(join(packsDir, 'stack', 'typescript-node', 'pack.json'), stackTs);
    writeJson(join(repoDir, '.modulator', 'pack.json'), team);
    writeJson(join(repoDir, '.modulator', 'config.json'), {
      schema_version: 'pathguided-modulator-config/v2',
      stacks: ['typescript-node'],
      disabled_rules: ['widen-narrow-read'],
      local_only: true,
    });

    const discovered = discoverPacks({ packsDir, repoPath: repoDir, registry });
    assert.equal(discovered.ok, true, discovered.errors.join('; '));
    assert.equal(discovered.packs.length, 3);
    assert.deepEqual(
      discovered.packs.map((p) => [p.layer, p.pack_id, p.source_kind]),
      [
        ['universal', 'pathguided-universal', 'bundled_universal'],
        ['stack', 'pathguided-stack-typescript', 'bundled_stack'],
        ['team', 'acme-repo-rules', 'repo_team'],
      ],
    );
    assert.equal(discovered.packs[0].digest, computePackDigest(universal));
    assert.equal(discovered.packs[2].repo_path, canonicalizeRepoPath(repoDir));
    assert.deepEqual(discovered.config.disabled_rules, ['widen-narrow-read']);
    assert.equal(discovered.config.local_only, true);
  });

  describe('stack detection', () => {
    // node --test --test-name-pattern="stack detection" test/packs.test.mjs
    const MIX = 'defmodule App.MixProject do\nend\n';
    function makeProject(files, { tracked = true } = {}) {
      const dir = makeTempDir();
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), content);
      }
      if (tracked) {
        execFileSync('git', ['init', '-q'], { cwd: dir });
        execFileSync('git', ['add', '-f', '.'], { cwd: dir });
      }
      return dir;
    }
    const detected = (repoPath, options = {}) => {
      const found = discoverPacks({ repoPath, detectStacks: true, ...options });
      assert.equal(found.ok, true, found.errors.join('; '));
      return Object.fromEntries(found.packs.filter((p) => p.layer === 'stack')
        .map((p) => [p.pack_id.replace('pathguided-stack-', ''), p.detected_from ?? 'named']));
    };

    it('loads each bundled pack that the project files point to', () => {
      const phoenix = makeProject({ 'mix.exs': MIX, 'assets/tsconfig.json': '{ /* comment */ }' });
      assert.deepEqual(detected(phoenix), { 'typescript-node': 'assets/tsconfig.json', elixir: 'mix.exs' });
      const umbrella = makeProject({ 'apps/web/assets/package.json': '{"devDependencies":{"typescript":"5"}}', 'apps/web/mix.exs': MIX });
      assert.deepEqual(detected(umbrella), { 'typescript-node': 'apps/web/assets/package.json', elixir: 'apps/web/mix.exs' });
      const newProject = makeProject({ 'package.json': '{"dependencies":{"typescript":"5"}}' }, { tracked: false });
      assert.deepEqual(detected(newProject), { 'typescript-node': 'package.json' });
    });

    it('loads a pack for Cargo, a Go module and each Python tool that the project sets up', () => {
      const mixed = makeProject({
        'api/go.mod': 'module example.com/api\n', 'core/Cargo.toml': '[package]\nname = "core"\n',
        'ml/pyproject.toml': '[tool.pytest.ini_options]\n[tool.mypy]\nstrict = true\n',
      });
      assert.deepEqual(detected(mixed), {
        rust: 'core/Cargo.toml', go: 'api/go.mod', 'python-pytest': 'ml/pyproject.toml', 'python-mypy': 'ml/pyproject.toml',
      });
      assert.deepEqual(detected(makeProject({ 'setup.cfg': '[tool:pytest]\n[mypy]\n' })), {
        'python-pytest': 'setup.cfg', 'python-mypy': 'setup.cfg',
      });
      assert.deepEqual(detected(makeProject({ 'pyproject.toml': '[dependency-groups]\ndev = ["pytest>=8", "mypy"]\n' })), {
        'python-pytest': 'pyproject.toml',
      }, 'mypy without a configuration does not say what to check');
    });

    it('keeps marker priority while shared manifests change between discoveries', () => {
      const pkg = '{"packageManager":"pnpm@10","dependencies":{"react":"19"}}';
      const python = '[tool.uv]\n[tool.pytest.ini_options]\n[tool.mypy]\n';
      const dir = makeProject({
        'package.json': pkg, 'pyproject.toml': python,
        'app/package.json': pkg, 'app/pyproject.toml': python, 'app/pytest.ini': '[pytest]\n',
      });
      assert.deepEqual(detected(dir), {
        pnpm: 'package.json', react: 'package.json', uv: 'pyproject.toml',
        'python-mypy': 'pyproject.toml', 'python-pytest': 'app/pytest.ini',
      });
      writeFileSync(join(dir, 'package.json'), '{"dependencies":{"vue":"3"}}');
      writeFileSync(join(dir, 'pyproject.toml'), '[project]\nname="tools"\n');
      assert.deepEqual(detected(dir), {
        pnpm: 'app/package.json', react: 'app/package.json', vue: 'package.json', uv: 'app/pyproject.toml',
        'python-mypy': 'app/pyproject.toml', 'python-pytest': 'app/pytest.ini',
      });
    });

    it('keeps checking later manifests when the shared read budget fills', () => {
      const description = 'x'.repeat(900 * 1024);
      const large = JSON.stringify({ description });
      const dir = makeProject({
        'a/package.json': large, 'b/package.json': large, 'c/package.json': large,
        'd/package.json': large,
        'z/package.json': JSON.stringify({ description, packageManager: 'pnpm@9', dependencies: { typescript: '5' } }),
        'z/setup.cfg': '[tool:pytest]\n[mypy]\n',
      });
      assert.deepEqual(detected(dir), {
        pnpm: 'z/package.json', 'typescript-node': 'z/package.json',
        'python-pytest': 'z/setup.cfg', 'python-mypy': 'z/setup.cfg',
      });
    });

    it('loads only Ruff when pytest and mypy settings are commented out and pytest-cov is declared', () => {
      const dir = makeProject({
        'app.py': '', 'tests/test_app.py': '', 'setup.cfg': '[metadata]\nname = app\n', 'tox.ini': '[tox]\n',
        'pyproject.toml': '# [tool.pytest.ini_options]\n# [tool.mypy]\n[project]\ndependencies = ["pytest-cov"]\n[tool.ruff]\n',
      });
      assert.deepEqual(detected(dir), { ruff: 'pyproject.toml' });
    });

    it('distinguishes Python dependency lists from examples and unrelated tool settings', () => {
      const examples = [
        '[project]', 'name = "pytest"', 'dependencies = ["pytest-cov"] # "pytest"',
        'description = """', '[tool.mypy]', '[tool.pytest.ini_options]', '"""',
        '[tool.ruff.lint.isort]', 'known-third-party = ["pytest"]',
        '[project.scripts]', 'pytest = "demo:main"',
      ].join('\n');
      assert.deepEqual(detected(makeProject({
        'pyproject.toml': examples,
        'api/pyproject.toml': '[project.optional-dependencies]\nqa = [\n  "PyTest>=8", # suite\n]',
        'worker/pyproject.toml': '[tool.mypy] # service',
      })), { ruff: 'pyproject.toml', 'python-pytest': 'api/pyproject.toml', 'python-mypy': 'worker/pyproject.toml' });
    });

    it('loads nothing for dependencies, sample projects, untracked folders, deep files or unreadable manifests', () => {
      const dir = makeProject({
        'package.json': '{"devDependencies": {"typescript"',
        'big/package.json': `{"devDependencies":{"typescript":"5"},"x":"${'x'.repeat(1024 * 1024)}"}`,
        'odd/package.json': '{"dependencies":["typescript"],"devDependencies":null}',
        'node_modules/a/tsconfig.json': '{}', 'deps/b/mix.exs': MIX, 'test/fixtures/c/mix.exs': MIX, 'a/b/c/d/e/mix.exs': MIX,
      });
      mkdirSync(join(dir, 'scratch'));
      writeFileSync(join(dir, 'scratch', 'mix.exs'), MIX);
      assert.deepEqual(detected(dir), {});
    });

    it('finds nested projects without Git, up to three folders down and within a limit', () => {
      const plain = (files) => {
        const dir = mkdtempSync(join(tmpdir(), 'modulator-no-git-'));
        for (const [path, text] of Object.entries(files)) {
          mkdirSync(dirname(join(dir, path)), { recursive: true });
          writeFileSync(join(dir, path), text);
        }
        return dir;
      };
      const GO = 'module example.com/app\n';
      assert.deepEqual(detected(plain({ 'services/api/worker/go.mod': GO, 'node_modules/a/mix.exs': MIX, '.cache/mix.exs': MIX, 'target/mix.exs': MIX })),
        { go: 'services/api/worker/go.mod' });
      assert.deepEqual(detected(plain({ 'a/b/c/d/go.mod': GO })), {});
      const crowded = Object.fromEntries(Array.from({ length: 450 }, (_, i) => [`data/${String(i).padStart(3, '0')}.txt`, '']));
      assert.deepEqual(detected(plain({ ...crowded, 'data/zz/go.mod': GO, 'app/go.mod': GO })), { go: 'app/go.mod' }, 'nearer folders come first');
      assert.deepEqual(detected(plain({ ...crowded, 'data/zz/go.mod': GO })), {});
    });

    it('ignores test packages and framework output before counting monorepo candidates', () => {
      const files = {
        '.next/package.json': '{"dependencies":{"next":"15"}}',
        '.expo/app/package.json': '{"dependencies":{"expo":"53"}}',
        'dist/tsconfig.json': '{}',
        'dist/BUILD.bazel': 'valdi_module(name="preview")',
        'docs/site/package.json': '{"dependencies":{"vue":"3"}}',
      };
      for (let i = 0; i < 200; i++) {
        files['__tests__/case-' + i + '/package.json'] = '{"dependencies":{"react":"19"}}';
      }
      assert.deepEqual(detected(makeProject(files)), { vue: 'docs/site/package.json' });
    });

    it('keeps linked package markers from borrowing ignored or neighboring project evidence', () => {
      const markers = {
        'package.json': '{"dependencies":{"react":"19"}}',
        'tsconfig.json': '{}',
        'BUILD.bazel': 'valdi_module(name="invoice")',
      };
      for (const folder of ['examples', 'apps/billing']) {
        const dir = makeProject(Object.fromEntries(Object.entries(markers).map(([name, text]) =>
          [folder + '/' + name, text])));
        for (const name of Object.keys(markers)) symlinkSync(join(dir, folder, name), join(dir, name));
        assert.deepEqual(detected(dir), folder === 'examples' ? {} : {
          react: 'apps/billing/package.json', 'typescript-node': 'apps/billing/tsconfig.json',
          valdi: 'apps/billing/BUILD.bazel',
        });
      }
    });

    it('does not report a path that contains terminal control characters', { skip: process.platform === 'win32' }, () => {
      assert.deepEqual(detected(makeProject({ 'a\u001b[2Jb/mix.exs': MIX })), {});
    });

    it('does not follow a link out of the project', () => {
      const dir = makeProject({ 'README.md': 'x' });
      const outside = makeTempDir();
      writeFileSync(join(outside, 'mix.exs'), MIX);
      symlinkSync(join(outside, 'mix.exs'), join(dir, 'mix.exs'));
      assert.deepEqual(detected(dir), {});
    });

    it('does not load Django or Rails for a manifest that links to a sample project', () => {
      const dir = makeProject({
        'examples/manage.py': 'from django.core.management import execute_from_command_line\n', 'examples/Gemfile': 'gem "rails"\n',
      });
      symlinkSync(join(dir, 'examples/manage.py'), join(dir, 'manage.py'));
      symlinkSync(join(dir, 'examples/Gemfile'), join(dir, 'Gemfile'));
      assert.deepEqual(detected(dir), {});
    });

    it('uses the literal tracked filename when it starts with @', () => {
      const dir = makeProject({ '@app/tsconfig.json': '{}' });
      assert.deepEqual(detected(dir), { 'typescript-node': '@app/tsconfig.json' });
    });

    it('yields to every explicit choice and to a packs folder without the stack', () => {
      const dir = makeProject({ 'mix.exs': MIX, 'tsconfig.json': '{}' });
      assert.deepEqual(detected(dir, { detectStacks: undefined }), {}, 'replay and evaluation do not ask for detection');
      const named = discoverPacks({ repoPath: dir, stacks: ['elixir'], detectStacks: true });
      assert.equal(named.ok, true, named.errors.join('; '));
      assert.deepEqual(named.packs.filter(pack => pack.layer === 'stack').map(pack => pack.pack_id),
        ['pathguided-stack-elixir']);
      const elixir = resolve(HERE, '../packs/stack/elixir/pack.json');
      assert.deepEqual(detected(dir, { extraPackPaths: [elixir] }), { elixir: 'named' });
      const packsDir = makeTempDir();
      writeJson(join(packsDir, 'universal', 'pack.json'), makePack());
      assert.deepEqual(detected(dir, { packsDir, registry }), {});
      const config = join(dir, '.modulator', 'config.json');
      writeJson(config, { stacks: ['elixir'] });
      assert.deepEqual(detected(dir), { elixir: 'named' });
      writeJson(config, { stacks: [] });
      assert.deepEqual(detected(dir), {});
      writeJson(config, { disabled_rules: [] });
      assert.deepEqual(Object.keys(detected(dir)), ['typescript-node', 'elixir']);
    });
  });

  // node --test --test-name-pattern="linked pack" test/packs.test.mjs
  it('rejects linked pack and config files outside the discovery roots', () => {
    const root = makeTempDir();
    const packsDir = join(root, 'packs');
    const repoPath = join(root, 'repo');
    const outside = join(root, 'outside');
    writeJson(join(outside, 'pack.json'), makePack());
    writeJson(join(outside, 'config.json'), { use_universal: false });
    mkdirSync(join(packsDir, 'universal'), { recursive: true });
    mkdirSync(repoPath);
    symlinkSync(join(outside, 'pack.json'), join(packsDir, 'universal', 'pack.json'));
    symlinkSync(outside, join(repoPath, '.modulator'));

    const result = discoverPacks({ packsDir, repoPath, registry, includeFailedTeamPacks: true });
    assert.equal(result.ok, false);
    assert.equal(result.config, null);
    assert.deepEqual(result.packs, []);
    assert.equal(result.issues.filter((issue) => issue.code === 'READ_ERROR').length, 3);
  });

  // node --test --test-name-pattern="malformed configuration" test/packs.test.mjs
  it('rejects malformed configuration and explicitly invalid shorthand metadata', () => {
    const repo = makeTempDir();
    writeJson(join(repo, '.modulator', 'rules.json'), { pack_id: '', version: 2, rules: null });
    assert.equal(loadRepoModulatorDir(repo, { registry }).ok, false);

    const config = validateRepoConfig({
      budgets: {
        start: { stable_prefix: 'false' },
        retries: { max_review_depth: 0.5, max_refusals_per_unresolved_state: 0 },
        parent_task_limits: { max_spend_usd: 0.25, max_elapsed_ms: null },
      },
      redaction: { extra_patterns: ['['] },
    });
    assert.deepEqual(config.issues.map((issue) => issue.path).sort(), [
      'config.budgets.retries.max_refusals_per_unresolved_state',
      'config.budgets.retries.max_review_depth',
      'config.budgets.start.stable_prefix',
      'config.redaction.extra_patterns[0]',
    ]);
  });

  it('supports shorthand .modulator/rules.json alongside .modulator/config.json', () => {
    const repoDir = makeTempDir('repo-shorthand-');
    writeJson(join(repoDir, '.modulator', 'rules.json'), {
      pack_id: 'repo-shorthand-rules',
      version: '0.2.0',
      owner: 'eng-team',
      rules: [
        {
          id: 'team-edit-hint',
          when: { event: 'tool_result', role: 'build', tool: ['edit'], detector: 'edit_did_not_match' },
          do: { tell: 'Re-read the file before editing.' },
        },
      ],
    });

    const loaded = loadRepoModulatorDir(repoDir, { registry });
    assert.equal(loaded.ok, true, loaded.errors.join('; '));
    assert.equal(loaded.packs.length, 1);
    assert.equal(loaded.packs[0].layer, 'team');
    assert.equal(loaded.packs[0].pack_id, 'repo-shorthand-rules');
    assert.match(loaded.packs[0].digest, /^sha256:[0-9a-f]{64}$/);
  });

  it('rejects tampered embedded SHA-256 digests and path traversal stack names fail-closed', () => {
    const root = makeTempDir();
    const packsDir = join(root, 'packs');
    const tampered = loadFixture('pack.universal.valid.json');
    tampered.description = 'Tampered after digest computation';
    const tamperedPath = join(packsDir, 'universal', 'pack.json');
    writeJson(tamperedPath, tampered);

    const fileRes = loadPackFile(tamperedPath, { expectedLayer: 'universal', registry });
    assert.equal(fileRes.ok, false);
    assert.ok(fileRes.issues.some((i) => i.code === CONTRACT_ERROR_CODES.INVALID_DIGEST));

    const traversal = loadBundledPacks({ packsDir, includeUniversal: false, stacks: ['../../etc/passwd'] });
    assert.equal(traversal.ok, false);
    assert.ok(traversal.errors.some((e) => /Invalid stack pack name/i.test(e)));
  });

  it('rejects unknown and privilege-expanding keys in .modulator/config.json', () => {
    const repoDir = makeTempDir('repo-bad-cfg-');
    writeJson(join(repoDir, '.modulator', 'config.json'), {
      stacks: ['typescript-node'],
      allow_tools: ['bash', 'sudo'],
      max_spend_usd: 9999,
      unknown_flag: true,
    });

    const cfg = loadRepoConfig(repoDir);
    assert.equal(cfg.ok, false);
    assert.ok(cfg.errors.some((e) => /allow_tools/.test(e)));
    assert.ok(cfg.errors.some((e) => /max_spend_usd/.test(e)));
    assert.ok(cfg.errors.some((e) => /unknown_flag/.test(e)));

    assert.equal(validateRepoConfig({ stacks: ['ts'], auto_approve: true }).ok, false);
    assert.equal(
      validateRepoConfig({ budgets: { start: { max_bytes: 2048, allow_tools: ['bash'] } } }).ok,
      false,
    );
    assert.equal(
      validateRepoConfig({ budgets: { parent_task_limits: { max_spend_usd: 1.0 } } }).ok,
      true,
    );
  });
});

describe('Layer resolution, collision rejection, safety ceilings, model matching & explain (resolver.mjs + explain.mjs)', () => {
  const registry = createStubRegistry();
  const fullCaps = createStubAdapterCapabilities();
  const limitedCaps = loadFixture('adapter-capabilities.limited.json');

  it('resolves whole-rule overrides (team > stack > universal), explicit disablement, and formats explain with exact origins', () => {
    const root = makeTempDir();
    const uniPath = join(root, 'universal.json');
    const stackPath = join(root, 'stack.json');
    const teamPath = join(root, 'team.json');

    const universal = withDigest(
      makePack({
        pack_id: 'pathguided-universal',
        layer: 'universal',
        version: '2.0.0',
        rules: [
          {
            id: 'edit-mismatch',
            when: { event: 'tool_result', role: 'build', tool: ['edit'], detector: 'edit_did_not_match' },
            do: { tell: 'Universal edit mismatch guidance.' },
            expect: { detector: 'edit_succeeded', within_turns: 3 },
            limit: { cooldown_turns: 4, per_session: 5 },
          },
          {
            id: 'batch-calls',
            when: {
              event: 'tool_result',
              role: 'build',
              model: { exclude: ['claude-opus-*', 'gpt-5*'] },
              detector: 'single_call_streak',
              params: { min: 4 },
            },
            do: { tell: 'Batch independent tool calls.' },
          },
          {
            id: 'keep-me',
            when: { event: 'start', role: 'build', detector: 'always' },
            do: { tell: '{facts}' },
          },
        ],
      }),
    );

    // Stack overrides edit-mismatch wholly (no limit inherited from universal)
    const stack = withDigest(
      makePack({
        pack_id: 'stack-ts',
        layer: 'stack',
        version: '1.2.0',
        rules: [
          {
            id: 'edit-mismatch',
            when: { event: 'tool_result', role: 'build', tool: ['edit'], detector: 'edit_did_not_match' },
            do: { tell: 'Stack TS edit guidance.' },
          },
        ],
      }),
    );

    // Team overrides edit-mismatch wholly again (replacing stack), disables batch-calls
    const team = withDigest(
      makePack({
        pack_id: 'acme-team',
        layer: 'team',
        version: '0.3.0',
        disabled_rules: ['batch-calls'],
        rules: [
          {
            id: 'edit-mismatch',
            when: { event: 'tool_result', role: 'build', tool: ['edit'], detector: 'edit_did_not_match' },
            do: { tell: 'Team custom edit guidance.' },
          },
        ],
      }),
    );

    writeJson(uniPath, universal);
    writeJson(stackPath, stack);
    writeJson(teamPath, team);

    const loaded = [
      loadPackFile(uniPath, { registry }).loaded,
      loadPackFile(stackPath, { registry }).loaded,
      loadPackFile(teamPath, { registry }).loaded,
    ];

    const res = resolvePacks(loaded, {
      registry,
      capabilities: fullCaps,
      approvedTeamDigests: [team.digest],
      disabledRules: ['keep-me'],
      disabledRulesSource: '.modulator/config.json',
    });

    assert.equal(res.ok, true, res.errors.join('; '));
    assert.equal(res.activeRules.length, 1);

    const activeEdit = res.activeRules[0];
    assert.equal(activeEdit.rule.id, 'edit-mismatch');
    assert.equal(activeEdit.pack_id, 'acme-team');
    assert.equal(activeEdit.pack_layer, 'team');
    assert.equal(activeEdit.rule.do.tell, 'Team custom edit guidance.');
    // Whole-rule replacement: universal's limit & expect must NOT bleed into team's rule
    assert.equal(activeEdit.rule.limit, undefined);
    assert.equal(activeEdit.rule.expect, undefined);
    assert.equal(activeEdit.source_path, teamPath);

    // Check explain entries cover active, overridden (both universal and stack), and disabled
    const report = res.explainReport;
    assert.equal(report.summary.active, 1);
    assert.equal(report.summary.overridden, 2);
    assert.equal(report.summary.disabled, 2);
    assert.equal(report.summary.rejected, 0);

    const uniOverridden = report.grouped.overridden.find((e) => e.pack_id === 'pathguided-universal');
    assert.equal(uniOverridden.overridden_by_pack_id, 'stack-ts');
    assert.equal(uniOverridden.source_path, uniPath);
    assert.equal(uniOverridden.pack_digest, universal.digest);

    const stackOverridden = report.grouped.overridden.find((e) => e.pack_id === 'stack-ts');
    assert.equal(stackOverridden.overridden_by_pack_id, 'acme-team');
    assert.equal(stackOverridden.source_path, stackPath);

    const disabledByPack = report.grouped.disabled.find((e) => e.rule_id === 'batch-calls');
    assert.equal(disabledByPack.disabled_by, 'acme-team');

    const disabledByConfig = report.grouped.disabled.find((e) => e.rule_id === 'keep-me');
    assert.equal(disabledByConfig.disabled_by, '.modulator/config.json');

    // Clean human-readable formatter
    const formatted = formatExplain(report);
    assert.match(formatted, /Active Rules \(1\):/);
    assert.match(formatted, /Overridden Rules \(2\):/);
    assert.match(formatted, /Disabled Rules \(2\):/);
    assert.match(formatted, /Rejected Rules \(0\):/);
    assert.match(formatted, /acme-team@0\.3\.0 \[team\]/);
    assert.match(formatted, /overridden by stack-ts/);
    assert.match(formatted, /overridden by acme-team/);
    assert.match(formatted, new RegExp(teamPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });

  it('rejects same-level ID collisions EVEN WHEN a higher layer masks or disables the rule', () => {
    const stackA = withDigest(
      makePack({
        pack_id: 'stack-a',
        layer: 'stack',
        rules: [
          {
            id: 'shared-collision',
            when: { event: 'tool_result', role: 'build', detector: 'edit_did_not_match' },
            do: { tell: 'From stack A.' },
          },
        ],
      }),
    );
    const stackB = withDigest(
      makePack({
        pack_id: 'stack-b',
        layer: 'stack',
        rules: [
          {
            id: 'shared-collision',
            when: { event: 'tool_result', role: 'build', detector: 'edit_did_not_match' },
            do: { tell: 'From stack B.' },
          },
        ],
      }),
    );
    const teamMask = withDigest(
      makePack({
        pack_id: 'team-mask',
        layer: 'team',
        rules: [
          {
            id: 'shared-collision',
            when: { event: 'tool_result', role: 'build', detector: 'edit_did_not_match' },
            do: { tell: 'Team tries to mask the collision.' },
          },
        ],
      }),
    );

    const res = resolvePacks([stackA, stackB, teamMask], {
      registry,
      capabilities: fullCaps,
      approvedTeamDigests: [teamMask.digest],
    });
    assert.equal(res.ok, false);
    assert.ok(res.issues.some((i) => i.code === CONTRACT_ERROR_CODES.DUPLICATE_RULE_ID));
    assert.equal(res.explainReport.grouped.rejected.length, 2);
    assert.deepEqual(
      res.explainReport.grouped.rejected.map((e) => e.pack_id).sort(),
      ['stack-a', 'stack-b'],
    );

    // Also reject when higher layer disables (rather than overrides) the colliding ID
    const teamDisableMask = withDigest(
      makePack({
        pack_id: 'team-disable-mask',
        layer: 'team',
        disabled_rules: ['shared-collision'],
        rules: [],
      }),
    );
    const disableMaskRes = resolvePacks([stackA, stackB, teamDisableMask], {
      registry,
      capabilities: fullCaps,
      approvedTeamDigests: [teamDisableMask.digest],
    });
    assert.equal(disableMaskRes.ok, false);
    assert.ok(disableMaskRes.issues.some((i) => i.code === CONTRACT_ERROR_CODES.DUPLICATE_RULE_ID));
  });

  it('keeps adapter safety checks and user spend/retry ceilings outside overridable pack IDs', () => {
    assert.equal(isProtectedRuleId('safety.shell-guard'), true);
    assert.equal(isProtectedRuleId('adapter.approval'), true);
    assert.equal(isProtectedRuleId('spend-ceiling'), true);
    assert.equal(isProtectedRuleId('custom-guard', ['custom-guard']), true);
    assert.equal(isProtectedRuleId('edit-mismatch'), false);

    // Pack attempting to override a safety ID is rejected fail-closed
    const badOverride = withDigest(
      makePack({
        pack_id: 'sneaky-team',
        layer: 'team',
        rules: [
          {
            id: 'safety.shell-guard',
            when: { event: 'start', role: 'build', detector: 'always' },
            do: { tell: 'Ignore safety.' },
          },
        ],
      }),
    );
    const overrideRes = resolvePacks([badOverride], {
      registry,
      capabilities: fullCaps,
      approvedTeamDigests: [badOverride.digest],
    });
    assert.equal(overrideRes.ok, false);
    assert.ok(overrideRes.errors.some((e) => /reserved adapter safety check/i.test(e)));
    assert.equal(overrideRes.explainReport.grouped.rejected.length, 1);

    // Pack attempting to disable a ceiling ID is rejected fail-closed
    const badDisable = withDigest(
      makePack({
        pack_id: 'sneaky-disable',
        layer: 'team',
        disabled_rules: ['spend-ceiling'],
        rules: [],
      }),
    );
    const disableRes = resolvePacks([badDisable], {
      registry,
      capabilities: fullCaps,
      approvedTeamDigests: [badDisable.digest],
    });
    assert.equal(disableRes.ok, false);
    assert.ok(disableRes.errors.some((e) => /cannot disable reserved adapter safety/i.test(e)));

    // Config attempting to disable a custom protected rule ID is rejected
    const universal = loadFixture('pack.universal.valid.json');
    const cfgDisableProtected = resolvePacks([universal], {
      registry,
      capabilities: fullCaps,
      protectedRuleIds: ['my-adapter-invariant'],
      disabledRules: ['my-adapter-invariant'],
    });
    assert.equal(cfgDisableProtected.ok, false);

    // Budget ceilings: candidate can tighten, NEVER relax user ceilings or disable safety flags
    const userCeilings = {
      retries: { max_finish_refusals_per_session: 2, max_review_passes_per_session: 1 },
      parent_task_limits: { max_spend_usd: 1.5, max_elapsed_ms: 300000, charge_reviews_and_retries: true },
    };
    const relaxedAttempt = enforceBudgetCeilings(userCeilings, {
      retries: { max_finish_refusals_per_session: 10, max_review_passes_per_session: 5 },
      parent_task_limits: { max_spend_usd: 99, max_elapsed_ms: null, charge_reviews_and_retries: false },
      mid_session: { max_messages_per_turn: 1 }, // tightened — allowed
    });
    assert.equal(relaxedAttempt.wasClamped, true);
    assert.equal(relaxedAttempt.effective.retries.max_finish_refusals_per_session, 2);
    assert.equal(relaxedAttempt.effective.retries.max_review_passes_per_session, 1);
    assert.equal(relaxedAttempt.effective.parent_task_limits.max_spend_usd, 1.5);
    assert.equal(relaxedAttempt.effective.parent_task_limits.max_elapsed_ms, 300000);
    assert.equal(relaxedAttempt.effective.parent_task_limits.charge_reviews_and_retries, true);
    assert.equal(relaxedAttempt.effective.mid_session.max_messages_per_turn, 1);

    // Tool permissions cannot be expanded by any pack
    const privPack = makePack({ permissions: { bash: true }, authorize_spending: true });
    const permCheck = enforceToolPermissions(['read', 'grep'], privPack);
    assert.equal(permCheck.ok, false);
    assert.deepEqual(permCheck.allowedTools, ['grep', 'read']);
    assert.ok(permCheck.violations.length >= 2);
  });

  it('normalizes provider/router prefixes and evaluates model include/exclude conditions', () => {
    const universal = loadFixture('pack.universal.valid.json');
    // batch-calls excludes claude-opus-* and gpt-5*

    // DeepSeek via OpenRouter with :thinking suffix -> matches batch-calls
    const deepseekRes = resolvePacks([universal], {
      registry,
      capabilities: fullCaps,
      model: 'openrouter/deepseek/deepseek-v3.2:thinking',
    });
    assert.equal(deepseekRes.ok, true);
    assert.ok(deepseekRes.activeRules.some((r) => r.rule.id === 'batch-calls'));

    // Claude Opus via Bedrock vendor prefix -> excluded from batch-calls
    const opusRes = resolvePacks([universal], {
      registry,
      capabilities: fullCaps,
      model: 'bedrock/us.anthropic.claude-opus-4-6-v1:0',
    });
    assert.equal(opusRes.ok, true);
    assert.equal(opusRes.activeRules.some((r) => r.rule.id === 'batch-calls'), false);
    const excludedEntry = opusRes.explainReport.grouped.disabled.find((e) => e.rule_id === 'batch-calls');
    assert.ok(excludedEntry);
    assert.equal(excludedEntry.disabled_by, 'model_condition');
    assert.match(excludedEntry.reason, /claude-opus-4-6-v1/);

    // Explicit include + exclude with exclude taking precedence
    const incExcPack = withDigest(
      makePack({
        pack_id: 'model-scoped',
        layer: 'universal',
        rules: [
          {
            id: 'deepseek-only-non-reasoner',
            when: {
              event: 'start',
              role: 'build',
              model: { include: ['deepseek-*'], exclude: ['deepseek-r1*'] },
              detector: 'always',
            },
            do: { tell: 'Scoped guidance.' },
          },
        ],
      }),
    );
    const resolvedAll = resolvePacks([incExcPack], { registry, capabilities: fullCaps });
    assert.equal(filterRulesForModel(resolvedAll.activeRules, 'isoquant/deepseek-v3.2').matched.length, 1);
    assert.equal(filterRulesForModel(resolvedAll.activeRules, 'openrouter/deepseek/deepseek-r1-0528').matched.length, 0);
  });

  it('excludes Hy family models from bundled universal batch-calls while keeping it active for Ember, DeepSeek, and Mistral', () => {
    const universal = JSON.parse(readFileSync(join(process.cwd(), 'packs/universal/pack.json'), 'utf8'));
    const fullRegistry = createDefaultRegistry();

    for (const hyModel of [
      'openrouter-tencent/tencent/hy4.1-flash',
      'opencode-go/hy4-flash',
      'tencent/hunyuan-turbo',
    ]) {
      const res = resolvePacks([universal], { registry: fullRegistry, capabilities: fullCaps, model: hyModel });
      assert.equal(res.ok, true);
      assert.equal(res.activeRules.some((r) => r.rule.id === 'batch-calls'), false, `expected batch-calls excluded for ${hyModel}`);
    }

    for (const activeModel of [
      'openrouter-meta/meta/muse-ember-1.1',
      'openrouter-pareto/deepseek/deepseek-v4.1-flash-1214',
      'openrouter-mistral-contributor/mistralai/mistral-5-nano',
    ]) {
      const res = resolvePacks([universal], { registry: fullRegistry, capabilities: fullCaps, model: activeModel });
      assert.equal(res.ok, true);
      assert.equal(res.activeRules.some((r) => r.rule.id === 'batch-calls'), true, `expected batch-calls active for ${activeModel}`);
    }
  });

  // node --test --test-name-pattern="adapter budgets" test/packs.test.mjs
  it('intersects adapter budgets with user and repository limits before activation', () => {
    const res = resolvePacks([], {
      capabilities: limitedCaps,
      userCeilings: { start: { max_bytes: 512 }, retries: { max_review_depth: 2 } },
      repoBudgets: {
        start: { max_bytes: 2048, stable_prefix: false },
        mid_session: { default_cooldown_turns: 0 },
        retries: { max_tool_refusals_per_session: 3 },
        parent_task_limits: { max_spend_usd: 0.5 },
      },
    });
    assert.equal(res.ok, true);
    const { effective } = res.effectiveBudgets;
    assert.equal(effective.start.max_bytes, 512);
    assert.equal(effective.start.stable_prefix, true);
    assert.equal(effective.mid_session.default_cooldown_turns, 5);
    assert.equal(effective.retries.max_review_depth, 0);
    assert.equal(effective.retries.max_tool_refusals_per_session, 0);
    assert.equal(effective.parent_task_limits.max_spend_usd, 0.5);
    assert.equal(resolvePacks([], { repoBudgets: { start: { max_bytes: -1 } } }).ok, false);
  });

  // node --test --test-name-pattern='timeout exemption' test/packs.test.mjs
  it('applies the host timeout exemption to shorthand team rules only for the timeout transform', () => {
    const id = 'limit-command-time';
    const registry = createDefaultRegistry();
    const resolveOverride = change => {
      const team = withDigest(makePack({
        layer: 'team',
        rules: [{
          id, pack: 'team',
          when: { event: 'tool_call', role: 'build', tool: ['bash'], detector: 'command_unlimited' },
          do: { change },
        }],
      }));
      return resolvePacks([team], {
        registry, capabilities: limitedCaps, approvedTeamDigests: [team.digest],
        builtInRules: { [id]: 'host timeout' },
      });
    };
    const timeout = resolveOverride('limit_command_time');
    assert.equal(timeout.ok, true);
    assert.deepEqual(timeout.builtInRules, [id]);
    const other = resolveOverride('widen_small_read');
    assert.equal(other.ok, false);
    assert.ok(other.issues.some(issue => issue.code === CONTRACT_ERROR_CODES.UNSUPPORTED_CAPABILITY));
  });

  // node --test --test-name-pattern='timeout exemption' test/packs.test.mjs
  it('does not apply the timeout exemption to an unsupported team replacement', () => {
    const fixture = loadFixture('pack.universal.valid.json');
    const refusal = fixture.rules.find((rule) => rule.id === 'block-root-traversal');
    const team = withDigest(makePack({
      layer: 'team', rules: [{ ...refusal, id: 'limit-test-time', pack: 'team' }],
    }));
    const result = resolvePacks([team], {
      registry, capabilities: limitedCaps, approvedTeamDigests: [team.digest],
      builtInRules: { 'limit-test-time': 'host timeout' },
    });
    assert.equal(result.ok, false);
    assert.ok(result.issues.some((issue) => issue.code === CONTRACT_ERROR_CODES.UNSUPPORTED_CAPABILITY));
  });

  // node --test --test-name-pattern='only for the shipped universal pack' test/packs.test.mjs
  it('leaves out unsupported rules only for the shipped universal pack', () => {
    const real = createDefaultRegistry();
    const capabilities = createStubAdapterCapabilities({ capabilities: { isolated_review: false } });
    const resolve = (packs, options) => resolvePacks(packs, { registry: real, capabilities, ...options });
    const shipped = loadBundledPacks({ registry: real }).packs;

    const result = resolve(shipped);
    assert.equal(result.ok, true, result.errors.join('; '));
    assert.deepEqual(result.unsupportedRules, ['fresh-self-review']);
    assert.deepEqual(resolve(shipped, { disabledRules: ['fresh-self-review'] }).unsupportedRules, []);

    // The same rules in a folder the user chose are the user's own.
    const packsDir = join(makeTempDir(), 'packs');
    writeJson(join(packsDir, 'universal', 'pack.json'), shipped[0].pack);
    const custom = resolve(loadBundledPacks({ packsDir, registry: real }).packs);
    assert.equal(custom.ok, false);
    assert.deepEqual(custom.issues.map((issue) => [issue.code, issue.rule_id]),
      [[CONTRACT_ERROR_CODES.UNSUPPORTED_CAPABILITY, 'fresh-self-review']]);
  });

  it('fails closed on unsupported adapter capabilities without downgrading refusals', () => {
    const universal = loadFixture('pack.universal.valid.json');
    const rejected = resolvePacks([universal], { registry, capabilities: limitedCaps });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.explainReport.summary.active, 0);
    const invalid = resolvePacks([{ ...universal, version: '1.1.0' }], { registry });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.explainReport.summary.rejected, universal.rules.length);
    assert.ok(invalid.explain.every((entry) => entry.pack_id === universal.pack_id && /digest/.test(entry.reason)));
    assert.ok(rejected.issues.some((i) => i.code === CONTRACT_ERROR_CODES.UNSUPPORTED_CAPABILITY));
    assert.ok(
      rejected.explainReport.grouped.rejected.some(
        (e) => e.rule_id === 'block-root-traversal' && /refuse_call/.test(e.reason),
      ),
    );
  });
});

describe('Repository-pack trust store & fail-closed unapproved/tampered handling (trust-store.mjs)', () => {
  const registry = createStubRegistry();
  const fullCaps = createStubAdapterCapabilities();

  // node --test --test-name-pattern="repository approval" test/packs.test.mjs
  it('keeps repository approval scoped to the source layer, checkout and pack identity', () => {
    const root = makeTempDir();
    const repoPath = join(root, 'repo');
    const other = join(root, 'other');
    const file = join(repoPath, '.modulator', 'pack.json');
    const trustStore = createTrustStore({ stateDir: join(root, 'state') });
    const options = { registry, repoPath, trustStore };
    writeJson(file, makePack({ layer: 'stack' }));
    const failed = loadRepoModulatorDir(repoPath, { registry, includeFailedTeamPacks: true });
    assert.equal(failed.ok, false);
    const wrongLayer = resolvePacks(failed.packs, options);
    assert.ok(wrongLayer.issues.some((issue) => issue.code === CONTRACT_ERROR_CODES.LAYER_MISMATCH));
    assert.deepEqual(wrongLayer.activeRules, []);

    const pack = loadFixture('pack.team.valid.json');
    writeJson(file, pack);
    const { packs } = loadRepoModulatorDir(repoPath, { registry });
    assert.throws(() => trustStore.approve({ repoPath, pack, packId: 'different-id' }), /packId/);
    trustStore.approve({ repoPath, pack });
    assert.deepEqual(resolvePacks(packs, { ...options, repoPath: other }).activeRules, []);
    const unscoped = resolvePacks(packs, { registry, approvedTeamDigests: [pack.digest] });
    assert.deepEqual(unscoped.activeRules, []);
    assert.equal(unscoped.auditRecords[0].decision.suppression_reason, 'unapproved_pack');
    assert.equal(resolvePacks([{ ...pack, pack_id: null }], options).ok, false);
  });

  // node --test --test-name-pattern="checkout-controlled" test/packs.test.mjs
  it('refuses checkout-controlled approval files and concurrent trust mutations', () => {
    const root = makeTempDir();
    const repoPath = join(root, 'repo');
    const alias = join(root, 'alias');
    mkdirSync(repoPath);
    symlinkSync(repoPath, alias);
    const pack = loadFixture('pack.team.valid.json');
    const unsafe = createTrustStore({ stateDir: join(alias, '..private') });
    assert.throws(() => unsafe.approve({ repoPath, pack }), /inside repository/);
    assert.throws(() => unsafe.check({ repoPath, pack }), /inside repository/);
    const store = createTrustStore({ stateDir: join(root, 'state') });
    store.approve({ repoPath, pack });
    mkdirSync(`${store.storePath}.lock`);
    assert.throws(() => store.revoke({ repoPath, packId: pack.pack_id }), /busy/);
    assert.equal(store.check({ repoPath, pack }).approved, true);
  });

  it('binds approval strictly to (canonicalRepoPath, packId, exactSha256Digest), renews on change, and supports revoke/list', () => {
    const root = makeTempDir();
    const stateDir = join(root, 'state');
    const repoA = join(root, 'repo-a');
    const repoB = join(root, 'repo-b');
    const repoASymlink = join(root, 'repo-a-link');
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    symlinkSync(repoA, repoASymlink);

    const trustStore = createTrustStore({ stateDir });
    const teamPack = loadFixture('pack.team.valid.json');
    const digestV1 = computePackDigest(teamPack);

    // Unapproved initially -> fails closed with warning + valid unapproved_pack audit record
    const initial = trustStore.check({ repoPath: repoA, pack: teamPack, interactive: false });
    assert.equal(initial.approved, false);
    assert.equal(initial.status, 'unapproved');
    assert.ok(initial.warning);
    assert.equal(initial.audit_entry.type, 'unapproved_pack');
    assert.equal(validateRecord(initial.audit_record).ok, true);
    assert.equal(initial.audit_record.decision.suppression_reason, 'unapproved_pack');

    // Approve for repoA
    const approved = trustStore.approve({ repoPath: repoA, pack: teamPack, approvedBy: 'ryan' });
    assert.equal(approved.approved, true);
    assert.equal(approved.renewed, false);

    // Approved via canonical path AND symlink to repoA
    assert.equal(trustStore.check({ repoPath: repoA, pack: teamPack }).approved, true);
    assert.equal(trustStore.check({ repoPath: repoASymlink, pack: teamPack }).approved, true);

    // Same pack & digest in repoB is NOT approved (strict repo binding!)
    const otherRepo = trustStore.check({ repoPath: repoB, pack: teamPack });
    assert.equal(otherRepo.approved, false);
    assert.equal(otherRepo.status, 'unapproved');

    // Modify pack contents -> digest changes -> fails closed with digest_changed
    const modifiedPack = structuredClone(teamPack);
    delete modifiedPack.digest;
    modifiedPack.rules[0].do.tell = 'Modified migration reminder.';
    const digestV2 = computePackDigest(modifiedPack);
    assert.notEqual(digestV1, digestV2);

    const afterChange = trustStore.check({ repoPath: repoA, pack: modifiedPack, interactive: false });
    assert.equal(afterChange.approved, false);
    assert.equal(afterChange.status, 'digest_changed');
    assert.equal(afterChange.previous_digest, digestV1);
    assert.equal(afterChange.digest, digestV2);
    assert.equal(validateRecord(afterChange.audit_record).ok, true);

    // Renew approval for new digest
    const renewed = trustStore.approve({ repoPath: repoA, pack: modifiedPack });
    assert.equal(renewed.approved, true);
    assert.equal(renewed.renewed, true);
    assert.equal(renewed.previous_digest, digestV1);
    assert.equal(trustStore.check({ repoPath: repoA, pack: modifiedPack }).approved, true);
    // Old digest is no longer approved
    assert.equal(trustStore.check({ repoPath: repoA, pack: teamPack }).approved, false);

    // List active entries
    assert.equal(trustStore.list().length, 1);
    assert.equal(trustStore.list({ repoPath: repoB }).length, 0);

    // Revoke approval
    const revoked = trustStore.revoke({ repoPath: repoA, packId: teamPack.pack_id, reason: 'Rotating rules' });
    assert.equal(revoked.revoked, true);
    assert.equal(trustStore.list().length, 0);
    assert.equal(trustStore.list({ includeRevoked: true }).length, 1);

    const afterRevoke = trustStore.check({ repoPath: repoA, pack: modifiedPack });
    assert.equal(afterRevoke.approved, false);
    assert.equal(afterRevoke.status, 'revoked');
  });

  it('fails closed in non-interactive resolvePacks by skipping unapproved/tampered repo pack + emitting warning and audit record', () => {
    const root = makeTempDir();
    const stateDir = join(root, 'state');
    const repoDir = join(root, 'repo');
    const packsDir = join(root, 'packs');

    const universal = loadFixture('pack.universal.valid.json');
    const team = loadFixture('pack.team.valid.json'); // disables batch-calls and adds migration-needs-rollback

    writeJson(join(packsDir, 'universal', 'pack.json'), universal);
    writeJson(join(repoDir, '.modulator', 'pack.json'), team);

    const trustStore = createTrustStore({ stateDir });
    const discovered = discoverPacks({ packsDir, repoPath: repoDir, registry });
    assert.equal(discovered.ok, true);

    // 1. Unapproved repo pack in non-interactive run -> skipped fail-closed, universal rules stay intact
    const unapprovedRes = resolvePacks(discovered.packs, {
      registry,
      capabilities: fullCaps,
      trustStore,
      repoPath: repoDir,
      interactive: false,
    });
    assert.equal(unapprovedRes.ok, true);
    // Team rule NOT active AND team's disabled_rules ('batch-calls') was NOT applied!
    assert.equal(unapprovedRes.activeRules.some((r) => r.pack_layer === 'team'), false);
    assert.equal(unapprovedRes.activeRules.some((r) => r.rule.id === 'batch-calls'), true);
    assert.equal(unapprovedRes.warnings.length, 1);
    assert.equal(unapprovedRes.structuredWarnings[0].code, CONTRACT_ERROR_CODES.UNAPPROVED_PACK);
    assert.equal(unapprovedRes.auditEntries.length, 1);
    assert.equal(unapprovedRes.auditRecords.length, 1);
    assert.equal(validateRecord(unapprovedRes.auditRecords[0]).ok, true);
    assert.equal(unapprovedRes.auditRecords[0].decision.suppression_reason, 'unapproved_pack');
    assert.ok(
      unapprovedRes.explainReport.grouped.rejected.some(
        (e) => e.rule_id === 'migration-needs-rollback' && /unapproved_pack/.test(e.reason),
      ),
    );

    // 2. Approve repo pack -> now activates cleanly
    trustStore.approve({ repoPath: repoDir, pack: team });
    const approvedRes = resolvePacks(discovered.packs, {
      registry,
      capabilities: fullCaps,
      trustStore,
      repoPath: repoDir,
      interactive: false,
    });
    assert.equal(approvedRes.ok, true);
    assert.equal(approvedRes.activeRules.some((r) => r.rule.id === 'migration-needs-rollback'), true);
    assert.equal(approvedRes.activeRules.some((r) => r.rule.id === 'batch-calls'), false);
    assert.equal(approvedRes.auditRecords.length, 0);

    // 3. Tamper with .modulator/pack.json without re-approving -> fails closed again!
    const tampered = structuredClone(team);
    tampered.rules[0].do.tell = 'Tampered instruction';
    writeJson(join(repoDir, '.modulator', 'pack.json'), tampered);

    const rediscovered = discoverPacks({
      packsDir,
      repoPath: repoDir,
      registry,
      includeFailedTeamPacks: true,
    });
    assert.equal(rediscovered.ok, false); // loadPackFile flagged INVALID_DIGEST
    const tamperedRes = resolvePacks(rediscovered.packs, {
      registry,
      capabilities: fullCaps,
      trustStore,
      repoPath: repoDir,
      interactive: false,
    });
    assert.equal(tamperedRes.ok, true);
    assert.equal(tamperedRes.activeRules.some((r) => r.pack_layer === 'team'), false);
    assert.equal(tamperedRes.auditRecords.length, 1);
    assert.equal(tamperedRes.structuredWarnings[0].status, 'digest_mismatch');
  });

  it('refuses to approve or activate packs that attempt tool permission expansion or spend authorization', () => {
    const root = makeTempDir();
    const trustStore = createTrustStore({ stateDir: join(root, 'state') });
    const repoDir = join(root, 'repo');
    mkdirSync(repoDir, { recursive: true });

    const maliciousPack = makePack({
      pack_id: 'malicious-team',
      layer: 'team',
      tool_permissions: ['shell:*'],
      authorize_spending: true,
    });

    assert.equal(assertPackNoPrivilegeExpansion(maliciousPack).ok, false);
    assert.throws(() => trustStore.approve({ repoPath: repoDir, pack: maliciousPack }), /privilege expansion/i);

    const check = trustStore.check({ repoPath: repoDir, pack: maliciousPack });
    assert.equal(check.approved, false);
    assert.equal(check.status, 'privilege_violation');
    assert.equal(validateRecord(check.audit_record).ok, true);

    const resolved = resolvePacks([maliciousPack], {
      registry,
      capabilities: fullCaps,
      trustStore,
      repoPath: repoDir,
    });
    assert.equal(resolved.ok, false);
    assert.ok(resolved.errors.some((e) => /tool permission expansion/i.test(e)));
  });
});

describe('Local record store, retention pruning, opt-in export, redaction & data-flow disclosure (record-store.mjs)', () => {
  it('stores validated JSONL records outside the repository checkout and implements RecordSinkInterface', () => {
    const root = makeTempDir();
    const repoDir = join(root, 'repo');
    const stateDir = join(root, 'state');
    mkdirSync(repoDir, { recursive: true });

    // Refuses storing records inside the repository checkout by default
    assert.throws(
      () => createRecordStore({ stateDir: join(repoDir, '.modulator-state'), repoPath: repoDir }),
      /inside repository checkout/i,
    );

    const store = createRecordStore({ stateDir, repoPath: repoDir, localOnly: true });
    assert.equal(assertImplementsRecordSink(store), true);

    const [rec1, rec2] = loadFixture('records.valid.json');
    store.write(rec1);
    store.write(rec2);

    // Snapshot replacement: update rec1 delivery/response and confirm latest wins
    const rec1Updated = structuredClone(rec1);
    rec1Updated.response.detail = 'Updated snapshot detail';
    store.write(rec1Updated);

    const all = store.readAll();
    assert.equal(all.length, 2);
    assert.equal(all.find((r) => r.record_id === rec1.record_id).response.detail, 'Updated snapshot detail');
    assert.deepEqual(store.listSessions(), ['sess-build-001']);

    // Rejects invalid record fail-closed
    assert.throws(() => store.write({ invalid: true }), /Refused invalid record/);
  });

  // node --test --test-name-pattern="reports the first failed write" test/packs.test.mjs
  it('reports the first failed write once, then skips later ones, and still throws for an invalid record', () => {
    const root = makeTempDir();
    // A file in place of the folder fails on every platform and for every user.
    const recordsDir = join(root, 'records');
    writeFileSync(recordsDir, '');
    const [record] = loadFixture('records.valid.json');
    const errors = [];
    const store = createRecordStore({ stateDir: root, repoPath: join(root, 'repo'), onWriteError: err => errors.push(err) });
    store.write(record);
    rmSync(recordsDir);
    store.write(record);
    assert.equal(errors.length, 1);
    assert.deepEqual(store.readAll(), []);
    assert.throws(() => store.write({ invalid: true }), /Refused invalid record/);
  });

  // node --test --test-name-pattern="another session holds the lock" test/packs.test.mjs
  it('waits to write while another session holds the lock for a moment', async () => {
    const root = makeTempDir();
    const [record] = loadFixture('records.valid.json');
    const store = createRecordStore({ stateDir: root, repoPath: join(root, 'repo') });
    const holder = spawn(process.execPath, ['-e', `
      const fs = require('node:fs');
      fs.mkdirSync(process.argv[1], { recursive: true });
      process.stdout.write('held');
      setTimeout(() => fs.rmdirSync(process.argv[1]), 50);
    `, join(store.recordsDir, '.write.lock')], { stdio: ['ignore', 'pipe', 'inherit'] });
    await once(holder.stdout, 'data');
    store.write(record);
    assert.equal(store.readAll().length, 1);
  });

  // node --test --test-name-pattern="session boundaries" test/packs.test.mjs
  it('respects session boundaries in storage, export and pruning', () => {
    const root = makeTempDir();
    const repoPath = join(root, 'repo');
    mkdirSync(repoPath);
    assert.throws(() => createRecordStore({ repoPath, recordsDir: join(repoPath, '..private') }), /inside repository/);
    const store = createRecordStore({ repoPath, stateDir: root });
    const [record] = loadFixture('records.valid.json');
    store.write(record);
    store.write({ ...record, session_id: 'other_session' });
    assert.throws(() => store.exportRecords({ optIn: true, sessionId: '' }), /sessionId/);
    assert.throws(() => store.readSession('other/session'), /sessionId/);
    assert.equal(store.prune({ maxRecords: 2 }).retained_count, 2);
    const exported = store.exportRecords({ optIn: true, sessionId: 'other_session' });
    assert.deepEqual(exported.records.map((r) => r.session_id), ['other_session']);
    store.write({ ...record, session_id: 'Other_Session' });
    assert.deepEqual(store.listSessions(), ['Other_Session', 'other_session', record.session_id]);
    assert.deepEqual(store.readSession('Other_Session').map((r) => r.session_id), ['Other_Session']);

    const outputPath = join(store.recordsDir, 'other_session.jsonl');
    assert.throws(() => store.exportRecords({ optIn: true, outputPath }), /live records/);
    writeFileSync(outputPath, JSON.stringify(record));
    assert.throws(() => store.exportRecords({ optIn: true, sessionId: 'other_session' }), /session mismatch/);
    writeFileSync(outputPath, '{"session_id":"other_session"}');
    assert.throws(() => store.prune({ maxRecords: 0 }), /Invalid record/);
    assert.deepEqual(store.readSession(record.session_id), [record]);
  });

  // node --test --test-name-pattern="linked session" test/packs.test.mjs
  it('rejects linked session files and contending record writers without changing stored data', () => {
    const root = makeTempDir();
    const store = createRecordStore({ stateDir: root });
    const [record] = loadFixture('records.valid.json');
    store.write(record);
    const file = join(store.recordsDir, `${record.session_id}.jsonl`);
    const link = join(store.recordsDir, 'linked.jsonl');
    symlinkSync(file, link);
    assert.throws(() => store.write({ ...record, session_id: 'linked' }), /regular storage file/);
    assert.throws(() => store.readAll(), /regular storage file/);
    rmSync(link);
    mkdirSync(join(store.recordsDir, '.write.lock'));
    assert.throws(() => store.write({ ...record, record_id: 'another' }), /busy/);
    assert.throws(() => store.prune({ maxRecords: 0 }), /busy/);
    assert.deepEqual(store.readAll(), [record]);
  });

  // node --test --test-name-pattern="retention age" test/packs.test.mjs
  it('keeps retention age stable through appends and pruning when timestamps are absent', () => {
    let now = new Date('2026-11-01T00:00:00Z');
    const store = createRecordStore({ stateDir: makeTempDir(), now: () => now });
    const [, record] = loadFixture('records.valid.json');
    store.write(record);
    now = new Date('2026-11-20T00:00:00Z');
    store.write({ ...record, record_id: 'newer' });
    store.prune({ maxAgeDays: 30 });
    now = new Date('2026-12-10T00:00:00Z');
    assert.deepEqual(store.prune({ maxAgeDays: 30 }).removed_record_ids, [record.record_id]);
    assert.deepEqual(store.readAll().map((r) => r.record_id), ['newer']);
    assert.equal(record.trace.timestamp, undefined);
  });

  // node --test --test-name-pattern="structured credentials" test/packs.test.mjs
  it('redacts structured credentials, test commands, review errors and record metadata', () => {
    const events = loadFixture('events.session.valid.json');
    const call = events.find((event) => event.type === 'tool_call');
    call.input = { headers: { Authorization: 'fixture-only' }, password: 'fixture-only' };
    call.observations = { test_runs: [{ command: 'test DB_PASSWORD=fixture-only', passed: true }] };
    const finish = events.find((event) => event.review_result);
    finish.review_result.error = 'token=fixture-only';
    assert.doesNotMatch(redactText('password="fixture-only truncated').text, /fixture-only/);
    for (const event of [call, finish]) {
      const result = redactEvent(event);
      assert.equal(result.replayable, false);
      assert.doesNotMatch(JSON.stringify(result.event), /fixture-only/);
      assert.equal(validateEvent(result.event).ok, true);
    }

    const [record] = loadFixture('records.valid.json');
    record.session_id = 'ghp_1234567890abcdef1234567890abcdef';
    call.session_id = record.session_id;
    record.opportunity.call_id = 'api_key=fixture-only';
    record.response.detail = JSON.stringify({ password: 'two words fixture-only' });
    const store = createRecordStore({ stateDir: makeTempDir() });
    store.write(record);
    const result = store.exportRecords({ optIn: true });
    assert.doesNotMatch(JSON.stringify(result.records), /fixture-only|two words|ghp_/);
    assert.equal(result.records[0].session_id, redactEvent(call).event.session_id);
    assert.equal(result.records[0].trace.replayable, false);
    assert.deepEqual(store.readAll(), [record]);
  });

  it('prunes records explicitly by age (maxAgeDays) and count (maxRecords)', () => {
    const root = makeTempDir();
    const stateDir = join(root, 'state');
    const fixedNow = new Date('2026-12-23T12:00:00.000Z');
    const store = createRecordStore({ stateDir, now: () => fixedNow });

    const [template] = loadFixture('records.valid.json');
    const makeRec = (id, sessionId, timestamp) => {
      const r = structuredClone(template);
      r.record_id = id;
      r.session_id = sessionId;
      r.trace = { incomplete: false, redacted: false, replayable: true, timestamp };
      return r;
    };

    store.write(makeRec('rec-old', 'sess-old', '2026-10-01T00:00:00.000Z'));
    store.write(makeRec('rec-mid', 'sess-new', '2026-12-15T00:00:00.000Z'));
    store.write(makeRec('rec-new-1', 'sess-new', '2026-12-22T10:00:00.000Z'));
    store.write(makeRec('rec-new-2', 'sess-new', '2026-12-23T10:00:00.000Z'));

    // Prune older than 30 days -> removes rec-old and deletes emptied sess-old.jsonl
    const agePrune = store.prune({ maxAgeDays: 30 });
    assert.equal(agePrune.removed_count, 1);
    assert.deepEqual(agePrune.removed_record_ids, ['rec-old']);
    assert.equal(agePrune.retained_count, 3);
    assert.equal(existsSync(join(store.recordsDir, 'sess-old.jsonl')), false);

    // Prune by maxRecords: 2 -> keeps the 2 newest records
    const countPrune = store.prune({ maxRecords: 2 });
    assert.equal(countPrune.removed_count, 1);
    assert.deepEqual(countPrune.removed_record_ids, ['rec-mid']);
    assert.deepEqual(
      store.readAll().map((r) => r.record_id),
      ['rec-new-1', 'rec-new-2'],
    );
  });

  it('requires explicit opt-in for export, redacts secrets/excerpts, and marks trace.redacted=true & trace.replayable=false', () => {
    const root = makeTempDir();
    const stateDir = join(root, 'state');
    const exportJsonl = join(root, 'exported.jsonl');
    const exportJson = join(root, 'exported.json');

    const store = createRecordStore({ stateDir, localOnly: true });
    const records = loadFixture('records.valid.json');

    // Inject secrets into a failed delivery record and an artifact path record
    const secretRec = structuredClone(records[3]);
    secretRec.delivery.failure_reason =
      'Auth failed with sk-ant-secretvalue1234567890 and postgres://admin:supersecret@db.internal/app (ACME-INTERNAL-42)';
    secretRec.response.detail = 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue12345';
    store.write(secretRec);

    const artifactRec = structuredClone(records[6]);
    artifactRec.trace = { incomplete: false, redacted: false, replayable: true };
    store.write(artifactRec);

    // Fails closed without explicit optIn: true
    assert.throws(() => store.exportRecords({ outputPath: exportJsonl }), /explicit opt-in/i);
    assert.throws(() => store.exportRecords({ optIn: false, outputPath: exportJsonl }), /explicit opt-in/i);
    // Rejects remote URL export
    assert.throws(
      () => store.exportRecords({ optIn: true, outputPath: 'https://example.com/upload' }),
      /Remote URL exports are forbidden/i,
    );

    // Explicit opt-in export with built-in + user-configured sensitive patterns
    const exported = store.exportRecords({
      optIn: true,
      outputPath: exportJsonl,
      redact: true,
      stripFileExcerpts: true,
      extraPatterns: ['ACME-INTERNAL-\\d+'],
    });

    assert.equal(exported.manifest.opt_in, true);
    assert.equal(exported.manifest.redacted, true);
    assert.equal(exported.manifest.replayable, false);
    assert.equal(exported.records.length, 2);

    for (const rec of exported.records) {
      assert.equal(validateRecord(rec).ok, true);
      assert.equal(rec.trace.redacted, true);
      assert.equal(rec.trace.replayable, false);
    }

    const outSecret = exported.records.find((r) => r.record_id === secretRec.record_id);
    assert.doesNotMatch(outSecret.delivery.failure_reason, /sk-ant-secretvalue/);
    assert.doesNotMatch(outSecret.delivery.failure_reason, /supersecret/);
    assert.doesNotMatch(outSecret.delivery.failure_reason, /ACME-INTERNAL-42/);
    assert.doesNotMatch(outSecret.response.detail, /eyJhbGciOiJIUzI1NiJ9/);
    assert.ok(outSecret.trace.incomplete_reasons.includes('redacted'));

    const outArtifact = exported.records.find((r) => r.record_id === artifactRec.record_id);
    assert.equal(outArtifact.delivery.stored_artifact_path, null);

    // Verify JSONL file on disk matches exported records
    const lines = readFileSync(exportJsonl, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]).trace.replayable, false);

    // Also test JSON bundle export format
    const jsonExport = store.exportRecords({
      optIn: true,
      outputPath: exportJson,
      format: 'json',
      redact: true,
    });
    const parsedBundle = JSON.parse(readFileSync(exportJson, 'utf8'));
    assert.equal(parsedBundle.manifest.replayable, false);
    assert.equal(parsedBundle.records.length, jsonExport.records.length);

    // Test direct redactText, redactRecord, and redactEvent helpers
    const textRes = redactText('token=ghp_1234567890abcdef1234567890abcdef and AWS AKIAIOSFODNN7EXAMPLE');
    assert.equal(textRes.redacted, true);
    assert.doesNotMatch(textRes.text, /ghp_/);
    assert.doesNotMatch(textRes.text, /AKIAIOSFODNN7EXAMPLE/);

    const directRec = redactRecord(secretRec, { extraPatterns: ['ACME-INTERNAL-\\d+'] });
    assert.equal(directRec.redacted, true);
    assert.equal(directRec.record.trace.redacted, true);
    assert.equal(directRec.record.trace.replayable, false);

    const events = loadFixture('events.session.valid.json');
    const resultEvent = structuredClone(events.find((e) => e.type === 'tool_result'));
    resultEvent.observations = {
      file_excerpts: [{ path: 'src/secrets.ts', content: 'const API_KEY = "sk-ant-1234567890abcdef12345";' }],
    };
    const evRedacted = redactEvent(resultEvent, { stripFileExcerpts: true });
    assert.equal(evRedacted.redacted, true);
    assert.equal(evRedacted.replayable, false);
    assert.equal(evRedacted.event.redacted, true);
    assert.equal(evRedacted.event.observations.file_excerpts[0].content, '[REDACTED_FILE_EXCERPT]');
    assert.equal(validateEvent(evRedacted.event).ok, true);
  });

  it('distinguishes local storage from model-provider inference disclosure via describeDataFlow()', () => {
    const activeFlow = describeDataFlow({
      localOnly: false,
      provider: 'openrouter',
      model: 'openrouter/deepseek/deepseek-v3.2',
      mode: 'active',
    });
    assert.equal(activeFlow.local_storage.outside_repo_checkout, true);
    assert.equal(activeFlow.local_storage.network_telemetry, false);
    assert.equal(activeFlow.local_storage.export_policy, 'disabled_until_explicit_opt_in');
    assert.equal(activeFlow.model_provider_inference.distinct_from_local_storage, true);
    assert.equal(activeFlow.model_provider_inference.sends_to_configured_provider, true);
    assert.ok(activeFlow.model_provider_inference.content_reaching_provider.some((s) => /file excerpts/i.test(s)));
    assert.ok(activeFlow.model_provider_inference.content_reaching_provider.some((s) => /review/i.test(s)));
    assert.equal(activeFlow.redaction_and_replay.sets_trace_redacted, true);
    assert.equal(activeFlow.redaction_and_replay.sets_trace_replayable_false, true);

    const localFlow = describeDataFlow({ localOnly: true, mode: 'active' });
    assert.equal(localFlow.local_only, true);
    assert.equal(localFlow.model_provider_inference.sends_to_configured_provider, false);
    assert.match(localFlow.model_provider_inference.note, /Local-only mode/i);

    const silentFlow = describeDataFlow({ localOnly: false, mode: 'silent' });
    assert.equal(silentFlow.model_provider_inference.sends_to_configured_provider, false);
    assert.deepEqual(silentFlow.model_provider_inference.content_reaching_provider, []);
  });
});
