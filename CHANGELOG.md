# Changelog

All notable changes to this fork, `dsh-modulator` (the DSH plugin and its
vendored upstream components), will be documented in this file. Upstream
`@pathguided/pi-modulator` history is preserved below.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
The fork version is `plugin/package.json`'s `version`; the root `package.json`
continues to describe the upstream Pi package.

## [0.3.3] - 2026-12-28

### Upstream
- Synced the vendored upstream paths (`src/`, `profiles/`, `schema/`,
  `skills/`, and `packs/`) from `PathGuided/pi-modulator` `e15a9f05` to
  `2218a512` (300 commits). The snapshot adds shared config/user-settings
  resolution, cross-host workflow/spec commands, installable host plugins,
  more reference adapters (Claude Code, Codex, Cursor, agy, Cline, Hermes,
  OMP, OpenCode v2, Strix), built-in guard and detector coverage, wider
  second-look/witness and compaction behavior, and harness/CLI features.
  The fork's `plugin/` still uses the v1 engine and required no adapter
  changes; v1 core fixes included in this snapshot affect DSH behavior and
  are listed under Fixed below.
- Engine tests extended with `test/shannon-syndrome-compact.test.mjs`
  (299 engine tests pass). Upstream adapter, CLI/harness, workflow/config,
  script-bound, and scenario tests remain upstream-only reference coverage.
- Synced the vendored upstream paths (`src/`, `profiles/`, `schema/`,
  `skills/`, and `packs/`) from `PathGuided/pi-modulator` `450cfe3` to
  `e15a9f05` (307 commits). The snapshot adds reference adapters (Claude Code,
  Codex, Cursor, Cline, Kilo, Agy, OMP, Strix, Hermes), opinion packs,
  framework/stack diagnostics, witness and second-look review flows, harness
  improvements, model-family/workload policies, and paired-run statistics via
  `@pathguided/agent-eval`, plus reference research trials. The fork's
  `plugin/` behavior is unchanged; it still uses the v1 engine and required
  no adapter changes.
- Engine tests extended with `test/opinions.test.mjs`,
  `test/language-diagnostics.test.mjs`, `test/remedy-scenarios.test.mjs`,
  `test/retry-scenarios.test.mjs`, and `test/session-scenarios.test.mjs`
  (276 engine tests pass). Upstream adapter, CLI/harness, script-bound, and
  scenario tests remain upstream-only reference coverage.

### Changed
- Added the upstream `@pathguided/agent-eval` GitHub tarball dependency to the
  root reference manifest so the synced v2 paired-run engine tests can run.
  This is test-only and does not affect the DSH plugin.

### Fixed
- Vendored v1 `edit-target` now falls back to token/4-gram shingle matching and
  disambiguates repeated matches with enclosing-scope windows. Vendored v1
  `habit-guards` recognizes case-sensitive test directory/file conventions,
  uses the shared missing-path candidate resolver, and passes the repository
  git environment when listing files. Vendored v1 `spec-parser` treats
  duplicate requirement IDs inside acceptance sections as references. These
  changes affect the DSH plugin's edit-target notes, ambient test-path guards,
  and spec parsing.

## [0.3.2] - 2026-12-25

### Fixed
- Vendored v1 core now holds a finish for every command that regressed after a
  passing check, keeps passing-check history through long builds, and
  suppresses messages that hold only missing facts. This affects the DSH
  plugin's finish and check obligations.

### Upstream
- Synced the vendored upstream paths (`src/`, `profiles/`, `schema/`,
  `skills/`, and `packs/`) from `PathGuided/pi-modulator` `1c3a497` to
  `450cfe3` (42 commits). The snapshot adds verify-after-edit and
  check-after-edit rule packs, Rust/Go/Python stack packs, start-facts check
  listings, finish/check obligation fixes, review and adapter improvements
  for Pi/DSH/OpenCode, session-habit distillation, and the `edit-target` and
  `source-end` helpers. Upstream remains Apache-2.0; `LICENSE-APACHE` and
  `NOTICE` are unchanged.
- Engine tests extended with `test/edit-target.test.mjs` and
  `test/source-end.test.mjs` (248 engine tests pass). Upstream
  Pi/DSH/OpenCode adapter and CLI-harness tests remain upstream-only
  reference coverage; `plugin/` still uses the v1 engine and required no
  changes.

## [0.3.1] - 2026-12-24

### Fixed
- Vendored v1 `junior-protocol` now drops the markdown table header row above
  the separator regardless of its column labels when validating a
  Requirements-to-Test Matrix, and the missing-requirement certification error
  names `verified_requirements`. This affects the DSH plugin's build/review
  gates.

### Upstream
- Synced the vendored upstream paths (`src/`, `profiles/`, `schema/`,
  `skills/`, and `packs/`) from `PathGuided/pi-modulator` `e3829ac` to
  `1c3a497` (42 commits). The snapshot adds the experimental headless harness
  and saved-session continuation, stack auto-detection and bounded shell/test
  rules in rule packs, expected-command exit-status checks, review self-review
  and unread-diff handling, Windows/PowerShell and pnpm/npm-exec adapter
  fixes, and the shell-command helper. Upstream remains Apache-2.0; the
  `LICENSE-APACHE` and `NOTICE` files are unchanged.
- Engine tests extended with the pure `test/transforms.test.mjs` suite and
  updated fixtures (228 engine tests pass). Upstream Pi/DSH/OpenCode adapter
  and CLI-harness tests remain upstream-only reference coverage; the fork's
  `plugin/` adapter still uses the v1 engine and required no changes.

## [0.3.0] - 2026-12-24

### Added
- Headless spec attachment for the DSH plugin: `Config.specPath` loads a spec
  markdown file into each active agent's engine (fail-closed until the spec is
  loaded) while `/modulator spec` still overrides it per session.
- Benchmark harness under `bench/`: `ab-dsh.mjs` headless DSH runner with
  isolated worktrees, paired baseline/profiled arms, build → review → repair
  phases, external graders, metrics/cost capture, and report generation;
  Neuralwatt benchmark profiles plus a `bench/profiles/dsh-patch.yml` bench
  profile patch; and unit tests in `bench/test/`.
- Quick synthetic micro-task suite at `bench/quick/tasks.json` (coding
  `wrap-text` and review `review-format-bytes`) with hidden external graders,
  plus the synthetic quick-pilot report in
  `bench/quick/results/quick-2026-12-23T1228/`.
- `docs/workhorses-benchmark-replication.md`: the original Workhorses
  (Spec Gym 2) benchmark design, published result targets, and a four-arm
  Pi/DSH baseline-versus-profiled replication plan, including the current
  automation gaps in the DSH port and the public PostgreSQL 17 task.
- `docs/workhorses-benchmark-plan.md`: execution plan for benchmarking the
  deepseek-v4.1-flash, glm-5.3-flash, and qwen4-35b Neuralwatt routes with the
  DSH plugin (plus optional Pi arms), including profiles, harness work, run
  protocol, table formats against the author's results, and acceptance gates.

### Changed
- `engines.dsh` is now `>=0.3.0-rc.4` instead of `^0.3.0-rc.4`: the minimum
  supported DSH release is unchanged, but there is no longer an upper bound
  that would reject 0.4.0 and later.
- `--review-repair` applies only to the `dsh-profiled` arm: coding tasks in
  the `dsh-baseline` arm run a single build phase with the plugin disabled and
  never run review or repair.
- Report provenance lists each model's benchmark profile path and SHA-256.
- Repository workflow: verified changes are now committed and pushed to
  `origin` as a standing habit; `.agent-teams/` is ignored.
- Upstream syncs now record the upstream tip with a tree-preserving merge
  (`git merge -s ours upstream/main`) so GitHub no longer reports the fork as
  commits behind, while file content still comes only from the vendored paths.
- README now includes an initial-upstream feature-parity table (17 of 21
  capability areas available for DSH, with the four gaps listed), documents
  `Config.specPath`, and reflects the `e3829ac` sync point and test/benchmark
  layout.

### Upstream
- Synced the vendored upstream paths (`src/`, `profiles/`, `schema/`, `skills/`,
  and new `packs/`) from `PathGuided/pi-modulator` `d31263d` to `e3829ac`
  (37 commits). The snapshot adds the v2 rule-pack engine (`src/core/`,
  `src/contracts/`, `src/detectors/`, `src/transforms/`, `src/packs/`), CLI,
  eval/replay/distill modules, upstream reference adapters (Pi, DSH, OpenCode),
  bundled rule packs, the `modulator-rule` skill, namespaced model IDs in
  profile matching, and more specific hygiene syntax-checker failures.
- Engine tests extended with the v2 suites (`contracts`, `core-engine`,
  `detectors-transforms`, `packs`, `replay-eval`) and `test/fixtures/`; the
  v1 engine tests were updated in place. The fork's `plugin/` adapter required
  no changes and continues to register only the three v1 workflow skills; the
  new v2 `modulator-rule` skill and upstream adapters are vendored reference
  material.
- Upstream relicensed from GPL-3.0-only to Apache-2.0 at `cb55835`. Added
  upstream `LICENSE-APACHE` and `NOTICE` for the vendored code; the fork's DSH
  plugin remains GPL-3.0-only.

## [0.2.0] - 2026-12-23

### Added
- Host-only DSH bundle (`plugin/`) for DeepSeek Harness: `apply(ctx, config)`
  entry, Cordis patch, locale metadata, icon, and bundle detail document.
- Fail-closed Standard-Schema `Config` (profile source, SHA-256 pin, shadow
  mode, role, offline) and a plugin-wide profile cache shared across agents.
- Per-agent DSH adapter: `agent/created` lifecycle attachment (including
  already-live agents on enable/reload), `/modulator` command
  (`status|load|spec|build|review|ambient|off`), scoped prompt section and
  one-time environment-facts prompt context, `tools/pre-execute` deny-only
  gates, `tools/post-execute` notes, and `agent/turn-stopping` settle steering.
- DSH contract tools for build and review roles (`modulator_artifact`,
  `modulator_complete_build`, `modulator_complete_review`) that finish with
  `exec.concludeTurn()`.
- Bundled skills (`modulator-spec`, `modulator-build`, `modulator-review`)
  registered through `ctx.skills`.
- Ported runtime rules with DSH tool-shape normalization and model-facing
  wording: habit guards, checkpoints, hygiene, junior protocol, review verdict
  gates, and related nudges.
- Plugin test suite (`plugin/test/`, 30 tests) using a fake DSH host context;
  DSH usage verified against 0.3.0-rc.4 and `engines.dsh` pinned to
  `^0.3.0-rc.4`.
- `AGENTS.md` documenting upstream sync and DSH implementation workflow.

### Changed
- `README.md` rewritten for the DSH plugin while crediting the original
  `PathGuided/pi-modulator` work by Ryan Mahoney / PathGuided AI Research
  Institute.
- Repository repositioned as a layered fork: upstream engine/profile/schema/
  skills data is vendored unchanged; the Pi adapter and package metadata remain
  upstream references.

### Fixed
- DSH-visible skill and template text no longer references nonexistent Pi tools
  (`find`, `ls/find`, `oldText`/`newText`, `/skill:` invocation); adaptations
  happen in memory in `plugin/lib/`.

### Upstream
- Vendored from `PathGuided/pi-modulator` at
  `d31263d7a660e54ec23bf531061bad9edbed71a3` (2026-12-23). Original 0.1.0
  history follows.

## [0.1.0] - 2026-12-20

### Added
- JSON profile schema (`schema/profile.schema.json`, `pathguided-modulator-profile/v1`) with `additionalProperties: false` and an 18-primitive allowlist (no executable code, shell commands, or user-supplied regular expressions).
- Bundled DeepSeek V4.1 Flash profiles (`profiles/deepseek-official-v2.profile.json` and `profiles/deepseek-isoquant-v2.profile.json`), each with 18 rules (11 build, 7 review).
- Schema validator (`src/schema-validator.mjs`), profile loader with SHA-256 verification and offline cache (`src/profile-loader.mjs`), and `spec.md` parser (`src/spec-parser.mjs`).
- Modulation engine (`src/engine.mjs`) covering ambient tool guards, edit anchor recovery, partial-write checks, pre-commit hygiene, passing-test checkpoint tracking, pre-edit requirement-to-test matrix gates, and review completion checks.
- Pi 1.9+ extension (`extensions/modulator.ts`) and three standalone skills (`/skill:modulator-spec`, `/skill:modulator-build`, `/skill:modulator-review`).
- Scripted Pi demo (`npm run demo`), A/B runner and HTML report generator (`npm run ab`, `npm run visualize`), package smoke test (`npm run smoke`), and PostgreSQL 17 temporal tables example (`examples/pg17-sysver/`).
