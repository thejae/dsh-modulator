# dsh-modulator

`dsh-modulator` is a host-only plugin for [DeepSeek Harness](https://deepseek-harness.github.io/deepseek-harness/) (DSH). It applies declarative, model-matched workspace-discipline profiles to individual DSH agents: it watches tool calls and results for known low-cost-model habits and either appends a short corrective note or denies the call, and it adds build and review task contracts with completion tools and gates. Three bundled skills provide specification writing, spec-driven implementation, and read-only code review. Everything is per agent, and the plugin never asks the user a question.

## Credits and provenance

This repository is a fork of [`PathGuided/pi-modulator`](https://github.com/PathGuided/pi-modulator), created by **Ryan Mahoney** at **PathGuided AI Research Institute**. The rule engine (v1 and v2), rule packs, profiles, schema, and skills come from that project, which implements the approach described in the [PathGuided Workhorses paper](https://pathguided.com/papers/workhorses-guiding-low-cost-coding-agents-DRAFT.pdf). Upstream relicensed its code from GPL-3.0-only to Apache-2.0 in December 2026 (upstream commit `cb55835`); the vendored upstream files are included under Apache-2.0 with upstream's attribution preserved in [`NOTICE`](NOTICE) and [`LICENSE-APACHE`](LICENSE-APACHE), while the fork's DSH adapter remains GPL-3.0-only.

The DSH port keeps the upstream engine and data vendored and replaces the Pi adapter with a fork-owned adapter under `plugin/`:

| Path | Owner | Role |
| --- | --- | --- |
| `src/`, `profiles/`, `schema/`, `skills/`, `packs/` | Upstream (vendored) | v1 and v2 rule engine, rule packs, profiles, schemas, and skills. Synced from upstream; never edited for DSH behavior. |
| `test/engine-*.test.mjs`, `test/profile-loader.test.mjs`, `test/spec-parser.test.mjs`, `test/hygiene-syntax.test.mjs`, and the v2 engine suites (`contracts`, `core-engine`, `detectors-transforms`, `packs`, `replay-eval`, `transforms`, `edit-target`, `source-end`, `opinions`, `language-diagnostics`, `remedy-scenarios`, `retry-scenarios`, `session-scenarios`, `shannon-syndrome-compact`) plus `test/fixtures/` | Upstream (vendored tests) | Engine-level tests for the vendored code. `test/pack-catalog.test.mjs` stays upstream-only because it asserts the upstream root package manifest. |
| `plugin/` | Fork (DSH) | The DSH host-only bundle: manifest, Cordis patch, adapter, contract tools, skill loader, locale files, detail document, and tests. |
| `extensions/`, `demo/`, `scripts/`, `examples/`, root `package.json`, and Pi-only tests under `test/` | Upstream Pi package | Reference only. The DSH plugin does not import or use these files. |
| `docs/` | Mixed | Upstream Pi site pages plus the fork-owned `docs/workhorses-*.md` benchmark notes; the fork notes are not synced from upstream. |
| `AGENTS.md`, `README.md`, `CHANGELOG.md` | Fork | Fork workflow, documentation, and release history. `CHANGELOG.md` keeps the upstream 0.1.0 entry and tracks fork releases. |

Upstream now also ships its own v2 engine, rule packs, CLI, and reference adapters (Pi, DSH, OpenCode) under `src/`. Those are vendored for reference only; the fork's active DSH integration is still `plugin/`.

The root `package.json` still describes the upstream Pi package (`@pathguided/pi-modulator`) and is not the DSH plugin manifest. The DSH bundle manifest is [`plugin/package.json`](plugin/package.json) (`@local/dsh-modulator`, private, not published); its `version` is the fork version and its release history is in [`CHANGELOG.md`](CHANGELOG.md). Do not install the repository root as a DSH plugin.

## What it does

With the bundled profiles and the default `ambient` role, an agent whose model matches the profile gets:

- A one-time environment fact sheet (working directory, toolchain, and Git state) delivered as prompt context.
- Habit guards that stay silent unless a known pattern appears: edit-anchor excerpts after failed edits, a missing-path inventory, shell file-patching notices, partial-write recovery, serial lookup and batching reminders, pre-commit hygiene checks, and green-test checkpoint protection.

In the `build` role the agent additionally gets the profile's Turn-0 build contract, a pre-edit Requirements-to-Test Matrix gate and a Done-Done completion gate on medium/hard specs, and the build contract tools. In the `review` role it gets review-specific environment facts, inspection and parallel-read nudges, review verdict gates, and the review contract tools. A build or review agent that tries to finish without completing its contract is steered once to call the completion tool.

The bundled skills (`modulator-spec`, `modulator-build`, `modulator-review`) are instruction workflows that live in the DSH skill catalog. See [Skills](#skills) for how they interact with roles.

## Upstream feature parity

This table tracks the capability set from the author's initial `v0.1.0` release (the `d31263d` snapshot this fork started from) against the DSH integration after the `2218a512` sync.

**17 of 21** initial capability areas are available for DSH today: 14 ported into `plugin/`, 1 adapted to DSH limits, 1 provided natively by DSH, and 1 rebuilt as the DSH benchmark harness. Four are not converted.

| # | Initial upstream capability | DSH status | Implementation / caveat |
| --- | --- | --- | --- |
| 1 | Declarative profile engine and schema safety (rule primitives, SHA-256 pin, no arbitrary code or regex) | Ported | Vendored `src/` engine runs per agent through `plugin/lib/adapter.js`; profiles validate against `schema/profile.schema.json`. |
| 2 | Bundled `deepseek-official-v2` profile | Ported | Ships unchanged in `profiles/`; DSH `deepseek-official` and `deepseek-account` routes map to the profile's `deepseek` provider at match time. |
| 3 | Bundled `deepseek-isoquant-v2` profile | Ported | Ships unchanged in `profiles/`; matches DSH selections under the `isoquant` provider. |
| 4 | External profiles (local path / HTTPS, SHA-256 pin, offline cache) | Ported | `profileSource`, `profileSha256`, and `offline` config plus `/modulator load`; cache lives under `<DSH_HOME>/modulator-cache`. |
| 5 | Ambient habit guards (edit anchor, missing path, shell patching, serial lookups, parallelize, partial write) | Ported | Engine runs in `tools/pre-execute` and `tools/post-execute`; notes are appended only when non-empty and hard blocks use `{ kind: 'deny' }`. |
| 6 | Pre-commit hygiene, green checkpoint, stuck-repair pivot, cold-diff audit | Ported | Engine rules and completion gates. Stuck-repair and cold-diff are not enabled by the bundled profiles; external profiles can use them. |
| 7 | Overlapping multi-hunk edit merge | Not converted | Requires rewriting pending `edit` arguments, which DSH forbids; the anchor/excerpt part of `edit_ergonomics` still runs. |
| 8 | Read widening (`runtime_plumbing`) | Ported, adapted | Emits a post-result note instead of widening the pending `read` call; engine primitive not used by the bundled profiles. |
| 9 | Turn-0 rule prompts and Turn-1 environment facts | Ported | Static `systemPrompt.section` (`modulator:rules`) and one-shot `systemPrompt.context` (`modulator:env-facts`). |
| 10 | Thinking-level cap and discovery tool activation | DSH-native | Left to the DSH agent preset (reasoning effort and base tools); the plugin does not set thinking or toggle `grep`/`find`/`ls`. |
| 11 | Spec, build, and review skills | Ported | Three skills registered with `ctx.skills.register`; Pi `/skill:` wording is rewritten to DSH syntax in memory. |
| 12 | Build contract (matrix, Done-Done gates, `modulator_artifact`, `modulator_complete_build`) | Ported | Pre-edit gate blocks production edits; refusals are normal failed tool results and acceptance calls `concludeTurn()`. |
| 13 | Review contract (env facts, inspection/verdict gates, `modulator_complete_review`) | Ported | Review env facts, inspection/parallel nudges, and verdict gates run in the `review` role. |
| 14 | Settle nudge (`agent_before_settle`) | Ported | `agent/turn-stopping` calls the engine and delivers the nudge via `agent.steer()`. |
| 15 | `/modulator` command set | Ported | `status`, `load`, `spec`, `build`, `review`, `ambient`, and `off` via `ctx.commands.register`. |
| 16 | Pi CLI flags and environment variables | Ported | Mechanism changed: `Config` fields (`profileSource`, `profileSha256`, `role`, `shadow`, `offline`, `specPath`) and per-session `/modulator` arguments replace Pi flags and env vars. |
| 17 | Shadow mode and telemetry | Ported | `shadow` config records would-have-fired events; per-agent in-memory counters are shown by `/modulator status`. |
| 18 | Baseline-versus-profiled A/B comparison runner | Rebuilt for DSH | `bench/ab-dsh.mjs` runs isolated-worktree baseline/profiled arms, review-repair, graders, and cost/metrics capture; `bench/report.mjs` writes `summary.json` and `summary.md`. |
| 19 | Offline HTML report and proof-bundle generator | Not converted | The DSH harness currently produces JSON/Markdown summaries, not `report.html` or a `proof-bundle.zip`. |
| 20 | PostgreSQL 17 demonstration and replay tools | Not converted | `examples/pg17-sysver/` and its grader remain upstream Pi reference artifacts. |
| 21 | Quick Pi demo and smoke test | Not converted | `demo/`, `scripts/`, and root `npm run` scripts are Pi-only references; DSH adapter and rule behavior is tested with `plugin/test/`. |

Counts treat related sub-features as one capability area. The v2 engine, rule packs, CLI/harness, and reference adapters added in the `e3829ac` sync and extended through `1c3a497`, `450cfe3`, `e15a9f05`, and `2218a512` (including the `modulator-rule` skill) are vendored reference material, not part of this initial-feature count.

## Install

The bundle targets DSH's host bundle API (a package with `dsh.bundle.patch`). It is not published to npm; install it from a checkout of this repository.

1. Clone this repository and keep the whole checkout in place. The bundle imports the vendored engine, profiles, and skills from the repository root (`../src`, `../profiles`, `../skills`), so `plugin/` cannot be moved or installed on its own.
2. Install the `plugin/` directory into DSH. In DSH, open **Plugins** > **Add plugin** and select the absolute path to `plugin/`. If `plugin_manager` is available, use action `install_bundle` with `target` set to the same absolute `plugin/` path. A local directory install links the checkout rather than copying it.
3. In any agent session, run `/modulator status`. On a matching model the profile line should say `matched` and `active` should be `yes`; see [Configuration](#configuration) and [Profiles](#profiles) for model matching.

The bundle's [`plugin/cordis.patch.yml`](plugin/cordis.patch.yml) inserts one plugin row:

```yaml
- insert:
    - id: modulator
      name: '@local/dsh-modulator'
      config:
        profileSource: deepseek-official-v2
        shadow: false
        role: ambient
```

Config fields omitted from the row use the defaults listed under [Configuration](#configuration).

The bundle declares `engines.dsh: >=0.3.0-rc.4` in [`plugin/package.json`](plugin/package.json), the minimum verified DSH release. DSH refuses to install or activate the bundle on older versions; newer versions are accepted.

If the model does not match the loaded profile, no modulation is applied to that agent. Thinking level and the base tool set are owned by your DSH agent preset, not by this plugin; see [Limitations](#limitations).

For DSH itself, see the [DeepSeek Harness documentation](https://deepseek-harness.github.io/deepseek-harness/) and the [DSH repository](https://github.com/deepseek-ai/deepseek-harness).

## Configuration

Set the row's `config` either in [`plugin/cordis.patch.yml`](plugin/cordis.patch.yml) before installing, or by overriding the installed `modulator` row in your DSH profile. A row override replaces `config` wholesale, so restate every field you need; omitted fields use the defaults below. The fields are validated when the bundle activates.

Because a local directory install links the checkout, a profile recomposition picks up edits to the linked bundle. For how plugin rows and overrides are written in DSH, see the [DeepSeek Harness documentation](https://deepseek-harness.github.io/deepseek-harness/).

| Config field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `profileSource` | string | `deepseek-official-v2` | Bundled profile id (`deepseek-official-v2`, `deepseek-isoquant-v2`), a local JSON file path, or an `https://` URL. `off` explicitly disables the profile. |
| `profileSha256` | string or null | `null` | Optional 64-character hex SHA-256 pin for the profile; a `sha256:` prefix is accepted. A mismatch fails the load. |
| `shadow` | boolean | `false` | Record would-have-fired telemetry without injecting prompt sections, context, notes, denies, or steering. Contract tools remain registered so the session can still exercise them. |
| `role` | string | `ambient` | Initial role for new agents: `ambient`, `build`, `review`, or `off`. Change an existing agent's role with `/modulator`. |
| `offline` | boolean | `false` | For remote `https://` profiles, use only the local verified cache and do not fetch. |
| `specPath` | string or null | `null` | Optional `spec.md` file loaded into each active agent; relative paths resolve from the agent's working directory. `/modulator spec` overrides it for that agent, and a configured spec that fails to load fails closed. |

Unknown keys and invalid values fail config validation at activation. Invalid profile JSON, schema errors, unknown bundled ids, and SHA-256 mismatches fail closed: the affected agent gets no engine, prompt section, context, contract tools, denies, or notes until a valid profile is loaded. `/modulator status` reports the profile error.

The plugin reads `DSH_HOME` (default `~/.dsh`) to choose these locations:

- Profile cache: `<DSH_HOME>/modulator-cache`.
- Build/review artifacts: `<DSH_HOME>/modulator-scratch/<agent-id>/junior-protocol/` (outside the repository).

All runtime state, including telemetry, is kept in memory per agent. No custom session events are written. The session log remains the only source of truth.

## Roles, commands, and tools

Roles are selected per agent with the `/modulator` command. They are not selected by invoking the bundled skills.

| Role | What is active for the agent |
| --- | --- |
| `off` | No modulation and no contract tools. |
| `ambient` | The profile's ambient-mode rules: the environment fact sheet and habit guards. No build/review task-contract section and no contract tools. |
| `build` | Build rules, including the Turn-0 build contract, environment facts, habit guards, the pre-edit matrix and Done-Done gates on medium/hard specs, and the build contract tools. |
| `review` | Review rules, including review environment facts, inspection and parallel-read nudges, verdict gates, and the review contract tools. |

Modulation is active only when the role is not `off`, the profile loaded without error, and the agent's current model matches the profile selector. In `ambient` and `build`, the profile's ambient-mode build rules (including the environment fact sheet and habit guards) also apply.

### `/modulator` command

| Command | Effect |
| --- | --- |
| `/modulator` or `/modulator status` | Show role, active state, current model, profile (with SHA-256 and model match), attached spec, turn counters, `acted` and `wouldHaveFired`, and adapter telemetry. |
| `/modulator load <profile-id\|path\|https-url> [sha256]` | Load, verify, and activate a profile for the invoking agent without restarting DSH. Optional SHA-256 pin. Relative paths resolve from the agent's working directory. |
| `/modulator spec <path>` | Parse and attach a `spec.md` file (relative to the agent's working directory). Omit the path to clear the spec. |
| `/modulator build [spec]` | Switch to the `build` role and optionally attach a spec. |
| `/modulator review [spec]` | Switch to the `review` role and optionally attach a spec. |
| `/modulator ambient` | Switch to the `ambient` role and remove contract tools. |
| `/modulator off` | Disable modulation and remove contract tools for this agent. |

### Contract tools

The plugin registers these DSH tools on the owning agent's scoped context only while that agent is in the matching role. They are not visible to `ambient` or `off` agents.

| Tool | Available in | Effect |
| --- | --- | --- |
| `modulator_artifact` | `build`, `review` | Record a structured artifact (`kind`: `matrix`, `plan`, or `certification`) as a JSON string in the agent's scratch directory. Invalid payloads return a failed tool result. |
| `modulator_complete_build` | `build` | Submit a Done-Done summary and the verification commands run. Evaluates the build completion gates (pre-commit hygiene, green checkpoint, junior protocol, and any other configured gates). Acceptance concludes the turn; a refusal is a normal failed tool result for the model. |
| `modulator_complete_review` | `review` | Submit structured findings, limitations, and a `pass` or `needs-fix` verdict. Evaluates the review verdict gates. Acceptance concludes the turn; a refusal is a normal failed tool result for the model. |

The profile sets `composition.shared_completion_refusals` to `1`, so the shared completion gates refuse at most once per active engine instance (a role, profile, or spec change creates a new one); a later submission is accepted. Refusals never open a user prompt.

## Skills

The plugin registers three skills from the vendored `skills/` directory through `ctx.skills.register`. They are user-invocable and hidden from automatic model invocation (the source frontmatter sets `disable-model-invocation: true`). In the DSH composer, invoke a skill by typing `/modulator-spec`, `/modulator-build`, or `/modulator-review`; Pi's `/skill:modulator-*` wording is rewritten in memory.

| Skill | Purpose |
| --- | --- |
| `/modulator-spec <goal> [--out path/to/spec.md]` | Ground in the repository in parallel batches and write a `spec.md` (default `.modulator/specs/<slug>/spec.md`) with `## Overview & Scope`, `## Shared Contracts`, numbered `### REQ-*` requirements, and `## Acceptance & Verification`. Does not change application or test files. |
| `/modulator-build [path/to/spec.md]` | Implement a feature or fix against a spec or inline task: batched discovery, a pre-edit Requirements-to-Test Matrix on complex specs (4,000+ characters and 5+ requirements, or multi-file medium/hard specs), native edits, verification, certification, and `modulator_complete_build`. |
| `/modulator-review [path/to/spec.md] [git-range]` | Read-only audit of the changes: read full changed files, check callers and producers outside the diff, run read-only probes, and submit findings with a verdict through `modulator_complete_review`. |

A skill supplies instructions; it does not register its contract tools. Set the role first so the tools exist. For example:

```text
/modulator-spec "Add rate-limit headers to /api/search"
/modulator build .modulator/specs/add-rate-limit-headers/spec.md
/modulator-build .modulator/specs/add-rate-limit-headers/spec.md
```

and for review:

```text
/modulator review .modulator/specs/add-rate-limit-headers/spec.md
/modulator-review .modulator/specs/add-rate-limit-headers/spec.md HEAD~1..HEAD
```

For the build workflow without the skill, `/modulator build [spec]` still activates the build contract tools and gates; the skill adds the discovery and test-planning instructions.

## Profiles

Two upstream profiles ship in `profiles/`, each with 18 language-neutral rules (11 build, 7 review), validated against `pathguided-modulator-profile/v1`:

| Profile id | Profile selector | DSH model selection | Rules | SHA-256 |
| --- | --- | --- | --- | --- |
| `deepseek-official-v2` *(default)* | `deepseek/deepseek-flash` | `deepseek-official/deepseek-flash` or `deepseek-account/deepseek-flash` | 11 build, 7 review | `e6cfa2b67b4c8e88ee6c5b8d37cdbc97e82631df2e3607909d3fa1fbfd109031` |
| `deepseek-isoquant-v2` | `isoquant/deepseek-v4.1-flash` | `isoquant/deepseek-v4.1-flash` | 11 build, 7 review | `4e571cc7f94a982382435bff10a384b428eb13c2983fecda3504d25954125e12` |

The adapter maps DSH's `deepseek-official` and `deepseek-account` provider routes to the profiles' `deepseek` provider before matching. Other provider names pass through unchanged, so the Isoquant profile matches when the DSH selection is `isoquant/deepseek-v4.1-flash`, and the official profile also matches a selection that already uses provider `deepseek`. Thinking suffixes such as `:thinking` are stripped by the upstream matcher. The profile JSON is not rewritten.

Profiles are plain JSON validated against [`schema/profile.schema.json`](schema/profile.schema.json). They cannot contain JavaScript, shell commands, or user-supplied regular expressions. Remote `https://` profiles (1 MiB limit) are verified against the SHA-256 pin when one is given before being cached under `<DSH_HOME>/modulator-cache`.

Select a profile with the `profileSource` config field or `/modulator load <id|path|url> [sha256]`:

```text
/modulator load deepseek-isoquant-v2
/modulator load https://example.com/profiles/my-model.profile.json <64-hex-sha256>
```

### Rule compatibility

The adapter keeps rules whose primitives the vendored engine and DSH adapter can deliver and drops the rest after the profile validates. Every upstream primitive except `fresh_context_subsession` is supported; the bundled profiles do not use it. Primitives present in the engine but absent from the bundled profiles (`stuck_repair_pivot`, `cold_diff_audit`, `runtime_plumbing`, `verification_gate`) are kept by the filter and apply when an external profile includes them.

Two Pi-specific behaviors are adapted rather than ported as-is:

- **Overlapping-edit merge dropped.** The upstream `edit_ergonomics` rule can merge overlapping multi-hunk edits, which requires rewriting tool arguments. DSH forbids argument rewriting, so the adapter sets `normalize_overlapping_edits` to `false` in memory and keeps the rule's anchor and excerpt behavior. DSH's single-replacement `edit` and `apply_patch` remain the editing tools.
- **Read widening is a note.** When an external profile includes a `runtime_plumbing` rule, repeated narrow reads of a small file produce a post-result note instead of widening the pending `read` call's arguments.

Model-facing text is translated at the boundary: Pi's `edit({ path, edits: [{ oldText, newText }] })` wording becomes `edit({ file_path, old_string, new_string }) or apply_patch({ input })`, `write({ path, content })` becomes `write({ file_path, content })`, `ls/find` becomes `glob/grep`, and backticked `find` tool names become `glob`. Profile templates are reworded once when a profile loads; engine-built notes and skill text are reworded before being shown.

## How it maps onto DSH

The fork uses DSH mechanisms instead of porting Pi ones. Details and per-rule decisions are in [`plugin/docs/porting-notes.md`](plugin/docs/porting-notes.md).

| Concern | DSH mechanism used |
| --- | --- |
| Per-agent isolation | One global `agent/created` listener and one `agent/disposed` listener. All hooks are registered on each agent's own `agent.ctx`: `agent/pre-step`, `tools/pre-execute`, `tools/post-execute`, and `agent/turn-stopping`. Per-agent state (role, profile selection, spec, engine, turn calls, pending notes, telemetry) lives in a `WeakMap` keyed by agent, so concurrent agents and subagents are isolated. Registrations are disposed on agent disposal and on plugin unload. On activation the plugin also attaches to agents already live in `ctx.agents.list()` (enable/reload mid-session); attachment is idempotent and does not double-register hooks when `agent/created` fires later for the same agent. |
| Model matching | `agent.model.current()` at agent creation and `payload.modelSelection` on every `agent/pre-step`; the engine is created or disposed as the match or role changes. |
| Turn-0 rules | A static scoped `systemPrompt.section` named `modulator:rules`, registered once per active engine and never churned per turn, so provider prompt caches stay stable. |
| Environment facts | A scoped `systemPrompt.context` named `modulator:env-facts` that lazily builds the fact sheet once; the context is dropped after the first step is admitted so the facts are not repeated later. |
| Habit guards | `tools/pre-execute` for hard denies (`{ kind: 'deny', reason }`) and `tools/post-execute` for notes. Notes are appended to the tool-result content only when non-empty; when silent, the downstream decision is returned untouched. DSH tool names and arguments are normalized for the engine at the boundary (`glob` as `find`, `exec_command` as `bash`, `edit` `old_string`/`new_string`), and DSH filesystem error wording is tagged for engine classification without changing the model-visible result. |
| Turn and settle handling | `agent/pre-step` supplies `turn`/`step` for turn bookkeeping. At `agent/turn-stopping` the engine's settle guard uses `agent.steer()` to deliver one nudge. |
| Contract tools | `agent.ctx.tools.register` for `modulator_artifact` and the matching completion tool. Acceptance calls `exec.concludeTurn()`; refusals throw so the call is a normal failed tool result. |
| Commands and skills | `ctx.commands.register` for `/modulator`; `ctx.skills.register` for the three bundled skills. |
| Native-first boundaries | Reasoning effort and the base tool set come from the DSH agent preset. The plugin does not set a thinking level, toggle discovery tools, or duplicate DSH sandbox, permission policy, compaction, or tool-result pruning. It never uses `ask` or a user-question API, and never appends custom session events. |
| Performance | Profiles are loaded once per source and SHA-256 in a plugin-level cache shared by agents; templates are reworded once. Listeners are scoped per agent, so each event reaches only the owning agent. No timer, polling, or session-event subscription is used, and no synchronous disk or Git work runs on the tool hot path beyond what a triggered rule performs. When the engine returns no notes, the post-execute hook returns the downstream decision untouched and creates no new content blocks. |

Telemetry is in memory per agent (`denies`, `notesInjected`, `turnsStarted`, `activations`, `steers`, `profileLoads`, plus the engine's `acted` and `wouldHaveFired` counters) and is shown by `/modulator status`. It resets with the agent or plugin lifetime.

## Limitations

- **Not visually previewed in the DSH Plugin Manager.** Adapter and rule tests run against a minimal fake DSH context (`plugin/test/fake-dsh.mjs`), the contract tools' schemas were checked against the DSH checkout's JSON Schema validators, and the benchmark harness runs the bundle in headless DSH sessions. The Plugin Manager entry and detail page were not visually previewed during development; verify after installing.
- **Argument rewriting is unavailable.** Rules that require rewriting the pending tool call are dropped or converted to notes, as described under [Rule compatibility](#rule-compatibility).
- **Thinking level and base tools are not controlled here.** Use a DSH agent preset to choose reasoning effort (for example `max`) and the base file tools (`read`, `edit`, `write`, `apply_patch`, `bash`, `glob`, `grep`) that build and review agents should have. The plugin only adds its contract tools on top of that preset.
- **Skills are instructions, not role switches.** Invoke `/modulator build` or `/modulator review` for the contract tools and gates, and the matching skill for the workflow instructions.
- **Role, profile, and spec choices are per agent and in memory.** They do not write back to the plugin config. New agents start from the configured `role` and `profileSource`; `off` agents and agents whose model does not match receive nothing. Telemetry resets with the agent.
- **The bundle depends on the checkout layout.** It is designed to be installed from a local checkout of this repository; `plugin/` alone does not contain the vendored engine, profiles, or skills it imports.
- **External profiles are capability-filtered, not rewritten.** Rules with unsupported primitives are silently dropped after schema validation. Check `/modulator status` and the profile source when a rule seems missing.

## Testing

Run these from the repository root. They require Node.js 22.19.0 or newer (the root `engines` field):

```sh
# One-time: fetch the optional v2 paired-run test dependency
npm install --omit=peer --no-package-lock

# Adapter, config, and per-rule tests (32 tests)
node --test plugin/test/*.test.mjs

# Vendored engine tests (299 tests)
node --test test/engine-ambient.test.mjs test/engine-build-review.test.mjs \
  test/profile-loader.test.mjs test/spec-parser.test.mjs \
  test/hygiene-syntax.test.mjs test/contracts.test.mjs \
  test/core-engine.test.mjs test/detectors-transforms.test.mjs \
  test/packs.test.mjs test/replay-eval.test.mjs test/transforms.test.mjs \
  test/edit-target.test.mjs test/source-end.test.mjs test/opinions.test.mjs \
  test/language-diagnostics.test.mjs test/remedy-scenarios.test.mjs \
  test/retry-scenarios.test.mjs test/session-scenarios.test.mjs \
  test/shannon-syndrome-compact.test.mjs

# DSH benchmark harness tests (10 tests)
node --test bench/test/*.test.mjs
```

At the time of writing, all 32 adapter/config/rule tests, 299 engine tests, and 10 benchmark tests pass. The plugin tests use a fake DSH context in [`plugin/test/fake-dsh.mjs`](plugin/test/fake-dsh.mjs) and cover model-route mapping, per-agent isolation, attach-to-existing-agent lifecycle, command behavior, config validation, shadow mode, plugin unload cleanup, skill registration, DSH tool normalization, DSH error-wording adaptation, and each adapted runtime rule.

Do not use the root `npm test` as a DSH check: it also runs `test/pi-integration.test.mjs`, `test/ab.test.mjs`, and `test/visualize-ab.test.mjs`, which exercise the upstream Pi package and scripts. `pi-integration` needs a global Pi install and can fail without one; that is not a DSH regression.

The DSH detail page for the plugin is [`plugin/docs/DETAIL.md`](plugin/docs/DETAIL.md); porting decisions and mapping tables are in [`plugin/docs/porting-notes.md`](plugin/docs/porting-notes.md).

The author's Spec Gym 2 benchmark design, published results, and a four-arm
(Pi/DSH baseline and profiled) replication plan are in
[`docs/workhorses-benchmark-replication.md`](docs/workhorses-benchmark-replication.md).
The execution plan for the three shortlisted Neuralwatt models is in
[`docs/workhorses-benchmark-plan.md`](docs/workhorses-benchmark-plan.md).
The DSH headless harness is in [`bench/`](bench/README.md): `bench/ab-dsh.mjs`
runs paired baseline/profiled arms and `bench/report.mjs` aggregates results.

## Upstream sync

This fork keeps upstream file content read-only and syncs only the vendored paths. Never take upstream's tree, use its default merge, or rebase `upstream/main` into this fork's `main`. After the vendor commit, record upstream ancestry with a tree-preserving `git merge -s ours upstream/main`. Never push to upstream.

- **Upstream sync point:** `PathGuided/pi-modulator` @ `2218a512fce55eacfc298d67f7c7f5fd101f38f3` (2026-12-28). Update this line after every sync.
- **Vendored paths:** `src/`, `profiles/`, `schema/`, `skills/`, and `packs/`, plus the engine-level tests (`test/engine-ambient.test.mjs`, `test/engine-build-review.test.mjs`, `test/profile-loader.test.mjs`, `test/spec-parser.test.mjs`, `test/hygiene-syntax.test.mjs`, `test/contracts.test.mjs`, `test/core-engine.test.mjs`, `test/detectors-transforms.test.mjs`, `test/packs.test.mjs`, `test/replay-eval.test.mjs`, `test/transforms.test.mjs`, `test/edit-target.test.mjs`, `test/source-end.test.mjs`, `test/opinions.test.mjs`, `test/language-diagnostics.test.mjs`, `test/remedy-scenarios.test.mjs`, `test/retry-scenarios.test.mjs`, `test/session-scenarios.test.mjs`, `test/shannon-syndrome-compact.test.mjs`) and `test/fixtures/`. `test/pack-catalog.test.mjs`, `test/cli-adapters.test.mjs`, and `test/cli-distill.test.mjs` assert the upstream root manifest and stay upstream-only; `test/coverage-screen.test.mjs` needs upstream's `scripts/coverage-screen.mjs`; adapter/CLI-harness tests (`test/test-runs.test.mjs`, `test/session-commits.test.mjs`, `test/hangup.test.mjs`, `test/harness.test.mjs`) are also upstream-only. Newer reference-adapter/CLI/distill/workflow/config/scenario suites (`check-commands`, `file-checks`, `review-brief`, `session-habits`, `checkpoint-runner`, `skill-rule-author`, `v2-e2e`, `pg17-replay`, `resolve-config`, `spec-workflow`, `missing-path-resolver`, and the adapter/scenario suites) stay upstream-only too.
- **Root manifest exception:** the root `package.json` is the old Pi reference manifest and is not synced wholesale. Its one fork-only addition is the upstream `@pathguided/agent-eval` GitHub tarball dependency, required by the synced v2 paired-run tests.
- **Local patches to vendored paths:** none. DSH differences belong in `plugin/`: tool-name and argument normalization, DSH wording of templates and errors, model-selector mapping, and the capability filter.
- **After a sync:** update the sync point above, run the engine tests, and commit the vendored update on its own. Then record upstream ancestry with `git merge -s ours upstream/main` as a separate commit. Check `plugin/` compatibility whenever the engine API or profile schema changes.

The full sync procedure, commands, and workflow rules are in [`AGENTS.md`](AGENTS.md). Pi-only tests and upstream package files remain upstream references; their failures are not DSH regressions.

## License

GPL-3.0-only for the fork's DSH plugin. See [LICENSE](LICENSE). The vendored upstream engine, rule packs, profiles, schema, skills, tests, and documentation are Apache-2.0 (see [LICENSE-APACHE](LICENSE-APACHE) and [NOTICE](NOTICE)); the combined work is distributed under GPL-3.0-only. The original `pi-modulator` work is by Ryan Mahoney at PathGuided AI Research Institute.
