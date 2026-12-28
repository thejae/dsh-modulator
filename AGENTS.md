# AGENTS.md — dsh-modulator

This repository is a fork of [`PathGuided/pi-modulator`](https://github.com/PathGuided/pi-modulator) being turned into a DeepSeek Harness (DSH) plugin. The Pi extension is the upstream reference. The DSH plugin is new, fork-owned code.

Read this file before changing the repository. For any DSH-specific work, also load the `dsh-doc` skill and read its references (`plugin-development.md`, `host-plugin.md`, `practices.md`, `tool-design.md`) before using a DSH API. Do not guess API shapes; inspect the live runtime with `cordis_inspect` or read the installed DSH source. The DSH checkout path is environment-specific (currently `/home/ubuntu/dev/deepseek-harness`).

## Current state

- Upstream sync point: `PathGuided/pi-modulator` @ `2218a512fce55eacfc298d67f7c7f5fd101f38f3` (2026-12-28). **Update this line after every sync.**
- The vendored snapshot includes upstream's v2 engine, rule packs, CLI/harness, and reference adapters (`src/core/`, `src/packs/`, `src/cli/`, `src/harness/`, `src/adapters/`). `plugin/` remains the fork-owned DSH adapter and does not use them.
- DSH plugin: implemented as a host-only bundle under `plugin/` (entry `plugin/index.js`, adapter `plugin/lib/`, Config, `/modulator` command, skills registration, locale/icon, docs, tests; `engines.dsh: >=0.3.0-rc.4`). Verify with:
  `node --test test/engine-ambient.test.mjs test/engine-build-review.test.mjs test/profile-loader.test.mjs test/spec-parser.test.mjs test/hygiene-syntax.test.mjs test/contracts.test.mjs test/core-engine.test.mjs test/detectors-transforms.test.mjs test/packs.test.mjs test/replay-eval.test.mjs test/transforms.test.mjs test/edit-target.test.mjs test/source-end.test.mjs test/opinions.test.mjs test/language-diagnostics.test.mjs test/remedy-scenarios.test.mjs test/retry-scenarios.test.mjs test/session-scenarios.test.mjs test/shannon-syndrome-compact.test.mjs` and `node --test plugin/test/*.test.mjs`.
- Locked decisions (2026-12-23, user-approved):
  1. Maintain as a layered fork: vendored upstream engine/data + a fork-owned DSH adapter. Do not evolve a Pi compatibility shim.
  2. DSH-native first; port a rule only when no DSH-native mechanism covers it.
  3. Minimize user prompting: the plugin must never use `ask` / user questions. `deny`, `guard`, `block`, and result notes do not prompt the user; only `ask` does.
  4. Performance is the primary constraint (token/cache and runtime overhead).

## Layout

| Path | Owner | Rule |
| --- | --- | --- |
| `src/`, `profiles/`, `schema/`, `skills/`, `packs/` | Upstream (vendored) | Sync-only. Never change these to add DSH behavior. |
| `test/` | Upstream (engine tests) | Keep engine-level tests and their fixtures in sync. Do not bring Pi-only tests into DSH CI. |
| `extensions/`, `demo/`, `scripts/`, `examples/`, `README.md`, `package.json` | Upstream Pi package | Reference only. Never import or copy the Pi adapter into the DSH plugin. The root manifest still describes the Pi package. |
| `docs/` | Mixed | Upstream Pi site pages plus the fork-owned `docs/workhorses-*.md` benchmark notes. Do not sync or overwrite the fork notes; keep upstream site pages read-only. |
| `plugin/` | Fork (DSH) | New host-only DSH bundle: `package.json` (with `dsh.bundle.patch`), `cordis.patch.yml`, entry module exporting `apply(ctx, config)` + optional `inject` / `Config`, `locale/`, icon, docs, tests. |
| `AGENTS.md`, `README.md`, `CHANGELOG.md` | Fork | Workflow, documentation, and release history. `CHANGELOG.md` keeps the upstream 0.1.0 entry and tracks fork releases; update it with every change. |

## Non-negotiables

- Never edit `src/`, `profiles/`, `schema/`, `skills/`, or `packs/` to implement DSH behavior. Put DSH differences in `plugin/`: tool-name/arg normalization, rule filtering, DSH wording of templates, model-selector mapping.
- Never import `@earendil-works/pi-*` / `typebox` or copy `extensions/modulator.ts` into the DSH plugin.
- Never use `tools/pre-execute` decision `ask`, and never call `ctx.userQuestions` for modulator decisions. A denial must be a normal tool error result for the model, not a user prompt.
- The session log is the only source of truth. Do not append custom session event types (DSH refuses to reopen such sessions). Keep plugin state in memory (per agent) or in supported projection/storage services; expose telemetry through `/modulator status`.
- Keep the fork's GPL-3.0-only licensing/attribution intact. Vendored upstream
  code is Apache-2.0 (upstream relicensed at `cb55835`); keep `LICENSE-APACHE`
  and `NOTICE` with it and never drop upstream attribution.

## Versioning and changelog

The fork's version is `plugin/package.json`'s `version` (SemVer); the root
`package.json` remains the upstream Pi manifest. `CHANGELOG.md` is the fork's
release log and follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

- Every change that affects behavior, configuration, install, docs, or the
  vendored upstream snapshot adds an entry under `## [Unreleased]` (use Added /
  Changed / Fixed / Removed / Upstream). Never edit a released section.
- When a version is cut, move the Unreleased entries to
  `## [x.y.z] - YYYY-MM-DD` and bump `plugin/package.json` in the same commit.
  While on 0.x, new features bump the minor version and fixes bump the patch
  version; a breaking change gets at least a minor bump and a clear note.
- An upstream sync updates the `Upstream` line with the old and new upstream
  SHA and the `Upstream sync point` above. A pure sync does not bump the fork
  version unless the fork's behavior changes.
- The definition of done includes the changelog entry and, for a cut release,
  the version bump.

## Git workflow

- After a task is complete and verified (tests pass and the diff is reviewed),
  commit the change and push the current branch to `origin` (normally `main`)
  without waiting to be asked. Report the commit hash and push result in the
  final response.
- Use focused commits with a clear prefix: `feat(dsh): ...`, `fix(dsh): ...`,
  `docs: ...`, `chore: ...`, or `vendor: sync upstream <short-sha>`.
- Keep a vendored upstream sync in its own commit. Never rewrite published
  history or force-push a shared branch, and never push to `upstream`.
- Never commit `.agent-teams/`, caches, secrets, or scratch artifacts. The
  session cache and build/review artifacts live outside the repository.

## Upstream sync workflow

Upstream is read-only. Never push to upstream, and never rebase or force-push the fork's published `main`. Upstream and fork architectures diverge, so sync file content **only** by copying the vendored paths, never by taking upstream's tree. To keep the fork's ancestry current (so GitHub does not report `main` as commits behind), each sync also records the upstream tip with a history-only merge that keeps the fork tree:

```sh
git merge -s ours upstream/main
```

That merge must not change any files; it exists only to record ancestry. Never merge upstream with its default strategy or `-X ours`: that would pull upstream's root manifest, docs, and Pi-reference tree into the fork.

One-time setup:

```sh
git remote add upstream https://github.com/PathGuided/pi-modulator.git
```

Every sync:

```sh
git fetch upstream
SYNCED=<SHA from "Upstream sync point" above>
git log --oneline "$SYNCED"..upstream/main -- src profiles schema skills packs
git diff --stat "$SYNCED"..upstream/main -- src profiles schema skills packs
git diff "$SYNCED"..upstream/main -- src profiles schema skills packs
```

Review the diff for engine API changes (session object methods, rule primitives, template placeholders, schema version) and rule-id/profile changes. If the engine API changed, check `plugin/` compatibility before copying.

Copy the vendored paths and bring over only the engine-level upstream tests:

```sh
git checkout upstream/main -- src profiles schema skills packs
git ls-tree --name-only upstream/main test/        # pick engine tests only
git checkout upstream/main -- test/engine-ambient.test.mjs test/engine-build-review.test.mjs \
  test/profile-loader.test.mjs test/spec-parser.test.mjs test/hygiene-syntax.test.mjs \
  test/contracts.test.mjs test/core-engine.test.mjs test/detectors-transforms.test.mjs \
  test/packs.test.mjs test/replay-eval.test.mjs test/transforms.test.mjs \
  test/edit-target.test.mjs test/source-end.test.mjs test/opinions.test.mjs \
  test/language-diagnostics.test.mjs test/remedy-scenarios.test.mjs \
  test/retry-scenarios.test.mjs test/session-scenarios.test.mjs \
  test/shannon-syndrome-compact.test.mjs test/fixtures
git show upstream/main:LICENSE > LICENSE-APACHE
git show upstream/main:NOTICE > NOTICE
```

Then:

1. Update the "Upstream sync point" SHA and date in this file.
2. Run the engine tests:

   ```sh
   node --test test/engine-ambient.test.mjs test/engine-build-review.test.mjs \
     test/profile-loader.test.mjs test/spec-parser.test.mjs test/hygiene-syntax.test.mjs \
     test/contracts.test.mjs test/core-engine.test.mjs test/detectors-transforms.test.mjs \
     test/packs.test.mjs test/replay-eval.test.mjs test/transforms.test.mjs \
     test/edit-target.test.mjs test/source-end.test.mjs test/opinions.test.mjs \
     test/language-diagnostics.test.mjs test/remedy-scenarios.test.mjs \
     test/retry-scenarios.test.mjs test/session-scenarios.test.mjs \
     test/shannon-syndrome-compact.test.mjs
   ```

3. Commit the vendored update alone, e.g. `vendor: sync upstream <short-sha>`. Keep adapter changes in separate commits.
4. Record the upstream tip with a tree-preserving merge, commit it separately, and push:

   ```sh
   git merge -s ours upstream/main -m "chore: merge upstream <short-sha> history"
   ```

Notes:

- Pi-only tests (`test/pi-integration.test.mjs`, `test/ab.test.mjs`, `test/visualize-ab.test.mjs`) exercise the Pi adapter/scripts. Do not treat their failure as a DSH regression; `pi-integration` needs a global Pi install.
- `test/pack-catalog.test.mjs`, `test/cli-adapters.test.mjs`, and `test/cli-distill.test.mjs` are not synced: they assert the upstream root package manifest/exports (renamed to `@pathguided/modulator`), which the fork intentionally leaves as the old Pi reference manifest. `test/coverage-screen.test.mjs` is also upstream-only: it shells out to upstream's `scripts/coverage-screen.mjs`, which the fork does not vendor.
- Pure suites `test/transforms.test.mjs`, `test/edit-target.test.mjs`, `test/source-end.test.mjs`, `test/opinions.test.mjs`, `test/language-diagnostics.test.mjs`, `test/remedy-scenarios.test.mjs`, `test/retry-scenarios.test.mjs`, `test/session-scenarios.test.mjs`, and `test/shannon-syndrome-compact.test.mjs` are synced. Other upstream tests that exercise reference adapters, CLI/harness, distill, upstream scripts, or root manifests (for example `test/check-commands.test.mjs`, `test/file-checks.test.mjs`, `test/review-brief.test.mjs`, `test/session-habits.test.mjs`, `test/checkpoint-runner.test.mjs`, `test/skill-rule-author.test.mjs`, `test/v2-e2e.test.mjs`, `test/pg17-replay.test.mjs`, `test/resolve-config.test.mjs`, `test/spec-workflow.test.mjs`, `test/missing-path-resolver.test.mjs`, plus the newer adapter/CLI/workflow/scenario suites) stay upstream-only.
- The root `package.json` is the old Pi reference manifest and is not synced wholesale. Its one fork-only addition is the upstream `@pathguided/agent-eval` GitHub tarball dependency, needed by the synced v2 paired-run tests; install it with `npm install --omit=peer --no-package-lock` before running engine tests on a clean checkout. It does not affect the DSH plugin.
- Upstream's host-specific `src/adapters/` code (Pi, DSH, OpenCode), `src/cli/`, and `src/harness/` are vendored reference only. Shared helper modules under `src/adapters/` are imported by the synced engine. The fork's active DSH implementation is `plugin/`.
- Rollback a bad sync with `git checkout <previous-sha> -- src profiles schema skills packs` (and the copied tests/fixtures); remove `packs/` if the previous snapshot predates it.
- Local patches to vendored paths: **none**. If one becomes unavoidable, keep it minimal, in its own commit, list it here, and re-apply after every sync. Prefer fixing it upstream.
- Upstream profiles name Pi tools and Pi model selectors. Do not rewrite the JSON for DSH. Normalize tool names/arguments, map model selectors (provider/model aliases), reword model-facing templates, and skip unsupported rules inside `plugin/`.
- Additive upstream rules/primitives should be picked up through the adapter's capability filter, not by editing profiles.

## DSH implementation workflow

### Before coding

- Load `dsh-doc`; confirm the exact event/service signatures you will use. DSH is the authority; docs and this file can drift.
- Inspect the live Host service/event catalog with `cordis_inspect` when available.
- Check whether DSH already provides the behavior natively before porting a rule.

### Bundle basics

- Host-only bundle in `plugin/`: `package.json` with `"type": "module"`, `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`; patch inserts a row `{ id, name, config }`.
- Entry exports `export function apply(ctx, config) {}` with optional `export const inject = [...]` and `export const Config`. Register resources with `ctx.effect` / `ctx.on`, return cleanups.
- Put tunables (profile source, SHA-256 pin, shadow mode, role default) in `Config`; role/spec are per-session command arguments.
- Display metadata via exported locale (`meta.title`, `meta.description`), icon, and README/detail document; use the DSH display checklist.
- Local directory install links the checkout, so `files` does not filter a linked directory; if the bundle is ever packed, include every file it imports.

### Per-agent state (critical)

The Pi adapter keeps `role`, `loaded`, `session`, `turn1Sent`, and `callEvents` in module-level singletons. That is an anti-pattern in DSH: multiple agents/sessions/subagents can run concurrently.

- Use one global `agent/created` listener; inside it register all per-agent hooks on `agent.ctx` (scoped in the agent's context, cleaned up by `ctx.effect` on disposal).
- Keep per-agent engine state in a `WeakMap<Agent, …>` or equivalent, keyed by the agent/session, never in a shared variable.
- Only enable modulation when the session's model matches the active profile and the role is not `off`.

### Hook mapping

| Pi hook / API | DSH mechanism |
| --- | --- |
| `session_start` | `agent/created`; create per-agent state and register scoped listeners on `agent.ctx` |
| `model_select` | Read `agent.model.current()` / `agent/pre-step` payload `modelSelection`; recompute profile match |
| `input` (`/skill:modulator-*`) | `ctx.commands.register`; handlers receive `agent` and return `{ kind: 'success' \| 'error', text }` |
| `before_agent_start` patching system prompt | `ctx.systemPrompt.section(...)` for stable rule text; `ctx.systemPrompt.context(...)` for durable one-time facts (e.g. env facts) placed after history |
| `turn_start` / `turn_end` | `agent/pre-step` (`turn`, `step`) plus `agent/turn-stopping` / `agent/status`; derive a turn change from `turn` |
| `tool_call` (block) | `tools/pre-execute` → `{ kind: 'deny', reason }`; `ctx.tools.guard()` only for monotonic invariants |
| `tool_call` (mutate args) | **Not available.** DSH forbids argument rewriting (arguments are already logged/presented). Drop or rework the rule. |
| `tool_result` (append notes) | `tools/post-execute`: call `next()`; when silent return it untouched; otherwise append text blocks to `content` (or `additionalContexts`) |
| `agent_before_settle` (inject + continue) | `agent/turn-stopping` + `agent.steer(UserMessage)` |
| `agent_settled` | `agent/status` idle / `turn-stopping` |
| `registerTool` (meta tools) | `ctx.tools.register(ToolDefinition)`; `terminate: true` → `exec.concludeTurn()`; refusal is an `isError` tool result |
| `setActiveTools` | `ctx.tools.restrict()` on the agent ctx; prefer a DSH agent preset for the base tool contract |
| `setThinkingLevel` | Prefer the agent preset; `agent.model.select({ provider, model, reasoningEffort })` is durable, not ephemeral |
| `registerFlag` | Bundle `Config` / env vars; role + spec are command args |
| `ctx.ui.notify` / `setStatus` | Command result text, logging, `agent/status`; no plugin toast API |
| `getAgentDir()` | DSH home/config paths |

### Port rules — native first

Use the DSH mechanism instead of porting:

| Concern | DSH-native path |
| --- | --- |
| Role, tool set, thinking level | DSH agent preset + `ctx.tools.restrict` |
| Spec/build/review skills | `ctx.skills` (runtime registration or provider) + commands |
| Environment facts | Existing DSH prompt/context packages; `ctx.systemPrompt.context` if more is needed |
| Traversal / permission / protected-path limits | DSH sandbox, permission policy, `ctx.tools.guard` |
| Compaction, tool-result pruning | DSH native compaction/pruning; do not duplicate |
| Human commands | `ctx.commands` |
| Approval / asking user | Never used by this plugin |

Port only runtime rules with no native equivalent: habit nudges (serial lookups, shell patching, missing path, edit anchor, parallelize), green-checkpoint guard, stuck-repair pivot, cold-diff audit, pre-commit hygiene, junior-protocol artifacts + pre-edit/done-done gates, review inspection nudges/verdict gates, review env facts if not covered natively, and the settle nudge.

### Tool names and arguments

DSH tools differ from Pi. Normalize in the adapter before passing inputs to the engine, and reword all model-facing templates to DSH syntax:

- `read`: `{ file_path, offset?, limit? }`
- `edit`: `{ file_path, old_string, new_string, replace_all? }` (single replacement; no Pi `edits: [{ oldText, newText }]` array)
- `write`: `{ file_path, content }`; `apply_patch`; `bash`; `glob`; `grep`

Consequences:

- Drop the Pi `edit_ergonomics` overlapping-multi-hunk merge: it targets the Pi `edits[]` shape and requires rewriting tool arguments, which DSH forbids. DSH has single-replacement `edit` plus `apply_patch`.
- Convert the read-widening rule (`runtime_plumbing` small-file reads) into a post-result note rather than an argument rewrite, or drop it if DSH models do not exhibit the behavior.
- Fix template wording that teaches `edit({ path, edits: [...] })`; use the DSH tool shape.

### Prompting and denial semantics

- `deny`, `guard` denials, and post-execute `block` produce failed tool results for the model. They show up as failed tool calls in the transcript but never open a user prompt.
- Return `ask` never. If a rule needs the model to act differently, prefer a post-result note (no extra turn, no user prompt); use deny only for hard gates that must prevent the call.
- `ctx.tools.guard` is synchronous and monotonic; use it only for order-independent hard invariants. It cannot rewrite or emit telemetry — use a waterfall when observation is needed.

### Performance rules

- Hot path (every tool call): no synchronous disk/git I/O beyond what a rule actually triggers; prefilter by tool name; avoid allocations when there is nothing to say; return `next()` untouched when silent.
- Parse profiles/specs once; cache them across agents in the plugin instance (keyed by source + SHA), invalidated by profile load/reload.
- Lazily create engine state only when the profile matches the session's model and the role is active.
- Register listeners per agent via `agent.ctx` so each call is dispatched only to the owning agent.
- Keep system prompt sections static; use `ctx.systemPrompt.context` for one-time dynamic facts. Never churn the system prompt per turn — preserve provider KV caches.
- Prefer appending result notes over denying the call (saves a round trip).
- Do not duplicate native DSH features (compaction, pruning, skill catalog, env context, permissions).
- Telemetry: per-agent in-memory counters only; surface via `/modulator status`. No custom session events.

### Verification

- Engine tests (see sync section) must pass.
- Adapter tests live under `plugin/` (e.g. `plugin/test/`); test against a minimal fake DSH context plus one real-harness smoke check when a plugin is installed. Follow the `dsh-doc` verification guidance; do not install bundles or change profiles unless the task asks for it.
- Current known environment gap: `test/pi-integration.test.mjs` fails without a global Pi install; that is not a DSH issue.
- Definition of done: DSH-native mechanism used where one exists; no `ask`; no
  edits to vendored paths; engine tests pass; adapter tests pass; changelog and
  version updated as required; this file updated if workflow/layout changes;
  the verified change is committed and pushed.
