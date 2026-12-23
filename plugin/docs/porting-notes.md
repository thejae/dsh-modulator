# DSH porting notes

This documents how the fork-owned DSH adapter under `plugin/` maps the
vendored `pi-modulator` engine (`src/`, `profiles/`, `schema/`, `skills/`) onto
DeepSeek Harness mechanisms. No file under the vendored paths was modified;
the engine tests still pass unchanged.

## Native-vs-ported decisions

| Concern | Decision | DSH mechanism |
| --- | --- | --- |
| Thinking level (`compute_bounds.*_thinking`) | **Native** | Left to the DSH agent preset and `ModelSelection.reasoningEffort`. The adapter never calls a thinking-level setter and ignores the engine's `targetThinking()` ceiling. |
| Base tool set activation (`setActiveTools`) | **Native** | The agent preset owns the base tool contract. The adapter does not toggle discovery tools and only registers the task-contract tools it actually needs, on the owning `agent.ctx`. |
| Role selection (`/skill:modulator-build` input hook) | **Ported as native commands** | `/modulator build`, `/modulator review`, `/modulator ambient`, `/modulator off` via `ctx.commands.register`; the command handler receives the invoking `agent`. |
| Spec/build/review skills | **Ported to runtime skills** | The vendored `SKILL.md` files are loaded into DSH `ctx.skills.register(...)` (model-invocation disabled, user-invocable). Pi `/skill:name` wording is rewritten to DSH `/name` wording in memory. |
| Turn-0 rule sections | **Ported via native prompt registry** | Registered as a static scoped `systemPrompt.section` on `agent.ctx` (`modulator:rules`) when the role produces sections. Text is stable per engine instance; it is not edited per turn, preserving provider KV caches. |
| Turn-1 environment facts | **Ported via native runtime context** | `env_fact_sheet` / `review_env_fact_sheet` text is exposed through a scoped `systemPrompt.context` (`modulator:env-facts`). The context provider lazily calls the engine's frozen `turn1Message()` and is disposed after the first step is admitted, so facts appear once. |
| Turn start/end bookkeeping | **Derived from native lifecycle** | `agent/pre-step` carries `turn`/`step`; a turn change calls `engine.startTurn()`. Tool calls are accumulated from `tools/pre-execute`; `engine.endTurn()` runs at `agent/turn-stopping` (or on the next turn boundary). No session event subscription is needed. |
| Model matching | **Derived from native selection** | `agent.model.current()` at `agent/created` and `payload.modelSelection` on every `agent/pre-step`; the engine is created or disposed as the match changes. |
| Environment facts | **Native prompt context** | Same `systemPrompt.context` path above; no duplicate traversal/permission policy. Traversal/permission/protected-path policy stays with DSH sandbox and permission plugins. |
| Compaction / tool-result pruning | **Native** | Not duplicated by this plugin. |
| Approval / asking the user | **Never** | No `ask` decision, no `ctx.userQuestions`, no user prompts. Hard blocks use `{ kind: 'deny', reason }`. |
| Custom session events | **Never** | No new event types are appended. Telemetry and state are in memory per agent. |
| Tool-argument rewriting | **Not available** | `tools/pre-execute` cannot rewrite arguments in DSH. Pi's overlapping multi-hunk merge is dropped (see below); the read-widening rule is converted to a post-result note. |
| Traversal / broad-search refusal | **Ported** | The vendored engine's `broadTraversalRefusal` runs in `tools/pre-execute` and returns `{ kind: 'deny', reason }`. |
| Habit nudges (serial lookup, shell patching, missing path, edit anchor, parallelize) | **Ported** | Engine runs in `tools/post-execute`; notes are appended to the tool-result content only when non-empty. |
| Partial-write recovery, pre-commit hygiene, green checkpoint, stuck repair, cold-diff audit | **Ported** | Engine post-result observations and completion gates; notes appended on activity. |
| Junior protocol (matrix/certification artifacts, pre-edit gate, done-done gate) | **Ported** | Artifacts written by the engine to the per-agent scratch directory outside the checkout. Pre-edit gate blocks production `edit`/`write`/`apply_patch` calls; completion gate runs in `modulator_complete_build`. |
| Review inspection nudges and verdict gates | **Ported** | Engine post-result nudges in review role; verdict gates run in `modulator_complete_review`. |
| Settle nudge (`agent_before_settle`) | **Ported as native steering** | `agent/turn-stopping` calls `engine.beforeSettle()` and, when it returns a nudge, calls `agent.steer(UserMessage)` with source `{ kind: 'modulator', form: 'notice' }`. |
| Contract tools (`modulator_*`) | **Ported as native tools** | `agent.ctx.tools.register(ToolDefinition)` for `modulator_artifact` plus `modulator_complete_build` (build) or `modulator_complete_review` (review). `exec.concludeTurn()` replaces Pi's `terminate: true`; refusals throw so the call becomes an `isError` tool result. |

## Model selector mapping

Upstream profiles declare `match.provider: "deepseek"` and
`match.model_id: "deepseek-flash"` (selector `deepseek/deepseek-flash`).
DSH's DeepSeek routes are `deepseek-official` (API key) and `deepseek-account`
(account login), both serving model id `deepseek-flash`. The adapter maps:

- `deepseek-official` → `deepseek`
- `deepseek-account` → `deepseek`

before calling the vendored `matchesModel()`. All other providers pass through
unchanged (for example the Isoquant profile's `isoquant/deepseek-v4.1-flash`).
The engine's selector normalization still strips thinking suffixes
(`:thinking`, `:high`, ...) and honours `match.aliases`. The mapping is applied
only at match time; the bundled profile JSON is not rewritten.

## Tool name and argument mapping

The engine speaks Pi tool names and argument shapes. Normalization happens in
`plugin/lib/normalize.js` at the boundary:

| DSH tool | Engine tool | Argument translation |
| --- | --- | --- |
| `read` | `read` | `file_path` → `path`/`file_path`; keeps `offset`, `limit` |
| `edit` | `edit` | `file_path` → `path`/`file_path`; `old_string` → `oldText`, `new_string` → `newText`; keeps `replace_all` |
| `write` | `write` | `file_path` → `path`/`file_path`; keeps `content` |
| `apply_patch` | `apply_patch` | Extracts the first production-like target path from the patch body (excluding test paths) into `path`/`file_path` so the pre-edit matrix gate can evaluate it; `input` stays intact |
| `bash` | `bash` | keeps `command` |
| `glob` | `find` | Treated as the DSH lookup equivalent of Pi's `find` for batching/broad-search guards; `path` already matches |
| `grep` | `grep` | unchanged (`path` already matches) |
| other | same | passed through to engine checks that do not inspect arguments |

`modulator_artifact`, `modulator_complete_build`, and
`modulator_complete_review` are recognized as meta-tools and skipped by the
reactive hooks (pre-execute, post-execute, post-result habit checks), exactly as
the Pi adapter skipped them.

### DSH tool-result wording adaptation

The engine classifies failed calls from model-visible error text and Pi-era
filesystem wording. DSH emits different stable messages:

- missing read/edit target: `Error: cannot read "<path>": not found` (or
  `cannot edit ...`, `cannot patch ...`) rather than `ENOENT` /
  `No such file or directory`;
- edit mismatch: `old_string was not found in "<path>"` or
  `old_string matched N times in "<path>"` rather than Pi's
  `Could not find` / `Found N occurrences`.

In `tools/post-execute`, the adapter extracts text from DSH `ContentBlock[]`
and passes an engine-classification copy through
`plugin/lib/normalize.js#adaptResultTextForEngine`: missing-target messages get
an `ENOENT` marker, edit mismatches get `Could not find` / `Found N
occurrences` markers, and `apply_patch` hunk mismatches get the anchor marker.
The actual tool result shown to the model is never modified by this
classification step. This is in-memory string matching only; no disk I/O is
added.

## Dropped or reworked Ported rules

- **Pi `edit_ergonomics` overlapping multi-hunk merge — dropped.** It targets
  Pi's `edit({ path, edits: [{ oldText, newText }] })` shape and requires
  rewriting tool arguments, which DSH forbids. DSH has single-replacement
  `edit` plus `apply_patch`. The engine's edit-anchor excerpt still works from
  the translated `oldText`/`path` fields.
- **Pi `runtime_plumbing` read widening — reworked.** The engine still detects
  repeated narrow reads of a small file; because DSH cannot widen the pending
  call's arguments, the adapter records the engine event and appends a
  post-result note instead (`[read scope] ...`).
- **Pi thinking ceiling and tool-set activation — dropped.** Replaced by DSH
  agent presets (see above).
- **Pi `/skill:modulator-*` input interception — replaced.** Users select roles
  with `/modulator ...`; the three skills are registered in the DSH skill
  catalog and can be invoked with DSH's `/modulator-build`,
  `/modulator-review`, and `/modulator-spec` references. Skill bodies and
  descriptions have only their Pi invocation and edit-anchor wording rewritten
  in memory.
- **Pi default edit-anchor / shell-patch fallback wording — reworded.**
  `plugin/lib/normalize.js#rewriteModelFacingText` converts
  `edit({ path, edits: [...] })` to
  `edit({ file_path, old_string, new_string }) or apply_patch({ input })`,
  `write({ path, content })` to `write({ file_path, content })`, and
  `oldText`/`newText` to `old_string`/`new_string`; the missing-path inventory
  fallback's `ls/find` becomes `glob/grep`. Loaded profile templates are
  normalized once in the cross-agent profile cache. Backticked `` `find` ``
  tool names (for example in the vendored spec skill) become `` `glob` ``.
- **Unsupported rule primitives / parameters — capability-filtered.** The
  profile cache drops rules whose primitive the engine/adapter cannot deliver
  (`fresh_context_subsession`) and sets
  `edit_ergonomics.params.normalize_overlapping_edits = false` in memory, so the
  vendored profile JSON stays untouched. Rules that only exist in the engine
  and are absent from the bundled profiles (`stuck_repair_pivot`,
  `cold_diff_audit`, `runtime_plumbing`) work when an upstream profile adds
  them; tests load extended profiles to exercise them.

## Configuration and fail-closed behavior

`plugin/lib/config.js` exports a dependency-free Standard Schema `Config` (the
Cordis Loader validates it through `~standard.validate`):

- `profileSource` (default `deepseek-official-v2`): bundled profile id, local
  file path, or https URL (`off` explicitly disables the profile).
- `profileSha256` (optional): 64-hex SHA-256 pin (`sha256:` prefix accepted);
  a mismatch is a load error.
- `shadow`: boolean; when true the engine reports would-have-fired events and
  injects no rules, notes, blocks, or env facts.
- `role` (default `ambient`): initial role (`ambient`, `build`, `review`,
  `off`).
- `offline`: boolean passed to the vendored loader's cache-only mode.

Invalid config fails validation at activation. Invalid profile JSON, schema
errors, unknown bundled ids, and SHA-256 mismatches are stored as per-agent
profile errors; the agent fails closed (no engine, no section, no context, no
contract tools, no denies/notes) and `/modulator status` reports the error.
`/modulator load <source> [sha256]` re-reads the source and updates only the
invoking agent; a failed load deactivates that agent's modulation.

The `Config` export implements the Standard Schema protocol directly rather
than importing `@deepseek-ai/schemastery`, which keeps the bundle
dependency-free and loadable straight from a linked checkout. The Cordis Loader
validates row config through `~standard.validate`; DSH's `Config.listConfigs`
projection can report `unsupported` for such a non-Schemastery schema, which
does not affect runtime validation.

`plugin/package.json` declares `engines.dsh: ^0.3.0-rc.4` (the verified running
DSH release with its prerelease suffix) so DSH install/activation rejects
unverified DSH versions instead of loading an untested bundle.

## Per-agent state and lifecycle

- Exactly one global `agent/created` listener and one global `agent/disposed`
  listener are registered in `apply`.
- After those listeners are installed, `apply` iterates `ctx.agents.list()` and
  attaches any agents already live (plugin enabled/reloaded mid-session).
  Attachment uses the same idempotent `agentCreated`/`ensureState` path, so a
  later `agent/created` for the same agent does not double-register hooks.
- On creation, all runtime hooks are registered on the agent's own `agent.ctx`
  inside one `agent.ctx.effect(...)`: `agent/pre-step`,
  `tools/pre-execute`, `tools/post-execute`, and `agent/turn-stopping`.
  Scoped system-prompt section/context and contract tools are also registered
  on `agent.ctx`.
- Engine and adapter state live in a `WeakMap` keyed by `Agent`; nothing about
  an agent (role, profile, spec, engine, turn calls, pending notes, telemetry)
  is stored in a module-level singleton. Concurrent agents and subagents are
  isolated.
- The plugin keeps the disposer for each agent's effect in a strong map only
  while the agent is live, and tears it down on `agent/disposed` or plugin
  unload (`disposeEngineResources` also disposes section/context/tool
  registrations).
- Telemetry (`denies`, `notesInjected`, `turnsStarted`, `activations`,
  `steers`, `profileLoads` plus the engine's `summary()` acted / wouldHaveFired
  counters) is in memory per agent and printed by `/modulator status`.

## Performance notes

- Profiles are loaded once per source + SHA-256 pin in a plugin-level cache and
  reused across agents; templates are normalized once. `/modulator load`
  force-reloads only that entry.
- Per-agent hooks are installed on `agent.ctx`, so tool events are dispatched
  only to the owning agent's listeners.
- The pre-execute hook normalizes and calls the engine for every non-meta tool
  call while active (required for habit guards and review counters). The
  post-execute hook returns the downstream decision object untouched when the
  engine returns no notes; no content blocks or extra bytes are created when
  silent.
- Env fact generation (`turn1Message()`) is lazy: it runs in the prompt context
  provider on the first assembly of an active agent, not on agent creation or
  every step, and the result is frozen by the engine.
- No timer, polling, or session-event subscription is used. No synchronous
  disk/git work runs on the tool hot path beyond what a triggered engine rule
  itself performs.

## Verification

- `node --test plugin/test/config.test.mjs plugin/test/adapter.test.mjs`
  (minimal fake DSH context: scoped events/effects, systemPrompt
  sections/contexts, tools, commands, skills).
- `node --test plugin/test/rules.test.mjs` covers each adapted runtime rule on
  DSH tool shapes: serial lookups (including `glob` → `find`), parallelize,
  missing path inventory and edit anchor with DSH error wording, partial-write
  recovery, green-checkpoint guard, stuck-repair pivot, cold-diff audit,
  pre-commit hygiene, read widening as a post-result note without argument
  rewriting, review env facts, review inspection/parallel nudges, and review
  verdict gates with the shared refusal cap. `adapter.test.mjs` also covers the
  junior-protocol pre-edit and done-done gates.
- `node --test test/engine-ambient.test.mjs test/engine-build-review.test.mjs
  test/profile-loader.test.mjs test/spec-parser.test.mjs`.
- Contract-tool parameter and output schemas were checked against the running
  DSH checkout's `assertSupportedJsonSchema` / `validateJsonSchemaValue`.
- Real-harness installation/preview was not performed by this task; the bundle
  is ready for **Plugins > Add plugin** with the `plugin/` directory.
