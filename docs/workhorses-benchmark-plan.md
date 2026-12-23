# Neuralwatt benchmark execution plan

This is the execution plan for running our own coding/review benchmark on three
Neuralwatt models and presenting the results in tables alongside the author's
published Workhorses results. The methodology and source notes are in
[`workhorses-benchmark-replication.md`](workhorses-benchmark-replication.md).

Status: ready to execute, subject to the task-set gate in §3. The executor must
read [`AGENTS.md`](../AGENTS.md) first and follow its vendoring, versioning,
testing, and commit/push rules.

## 1. Objective and non-goals

Produce, from actual runs:

1. A DSH baseline vs DSH profiled comparison for three Neuralwatt routes.
2. Optionally, the same comparison for the upstream Pi extension on the same
   routes and profile rule set.
3. Machine-generated result tables (coding, review, cost/time) with the
   author's published numbers in clearly separate reference columns.
4. Enough run metadata and artifacts for another person to reproduce the table.

Non-goals:

- Claiming an exact replication of Spec Gym 2 (its tasks and graders are
  private) or treating the author's numbers as numbers for our task set.
- Fitting or editing profiles against these results.
- Editing vendored upstream paths (`src/`, `profiles/`, `schema/`, `skills/`).
- Calling any model other than the selected route's model in a scored run.
- Adding `ask` decisions or user prompts from the plugin.

## 2. Models, routes, and the author mapping

| Requested model | DSH route | Reasoning (coding / review) | Author's published row | Notes for comparison |
| --- | --- | --- | --- | --- |
| DeepSeek V4.1 Flash | `neuralwatt/deepseek-v4.1-flash` | `max` / `max` | DeepSeek V4.1 Flash 1214 (official): coding 77.4% → 97.6%; review 50.0% → 89.3% | Different serving provider and possibly different snapshot; record the live model version. Also distinct from the author's Isoquant row. |
| GLM-5.3 Flash | `neuralwatt/glm-5.3-flash` | `max` / `max` (chosen; not an author setting) | Not in the study | The paper mentions GLM-5.3 Flash only as the author of three review patches, not as a tested route. Author columns are `—`. |
| Qwen4 35B | `neuralwatt/qwen4-35b` | `high` / `high` | Qwen4 35B A3B (Morph): coding 38.1% → 56.0%; review 50.0% → 46.4% | Different provider/route. The author's Qwen-specific profile was not released; our profiled arm uses the shared rule set below. |

Verify the live Neuralwatt catalogue before the run: the expected reasoning
efforts available in `dsh-neuralwatt` are DeepSeek `max/xhigh/high/low/none`,
GLM `max/high/low`, and Qwen4 `xhigh/high/low/none`. If a target effort is
unavailable, use the nearest supported value and record it. Record the exact
model ids and the date/time for every run.

Provider setup for DSH: install `dsh-neuralwatt` (0.5.0 verified with DSH
0.3.0-rc.4) into the benchmark DSH profile. Headless disables the managed
credential store, so configure an account whose credential reference is
`NEURALWATT_API_KEY` and provide that key through the launch environment,
`<cwd>/.env`, or `$DSH_HOME/.env`. Example overlay for the provider account:

```yaml
# bench/overlays/neuralwatt.patch.yml
- id: neuralwatt
  config:
    enabled: true
    accounts:
      - id: benchmark
        name: Benchmark
        apiKeyEnv: NEURALWATT_API_KEY
        enabled: true
```

Do not modify the user's Web profile for this; create or choose a dedicated
benchmark profile that composes the headless app, `dsh-neuralwatt`, and this
plugin. Keep any profile/overlay files under `bench/overlays/`.

## 3. Task-set gate (blocking for the headline run)

The original Spec Gym 2 package is not public. The executor must not invent a
headline suite silently and must not present our numbers as the author's task
set.

At execution time:

- If the user provides a task manifest and graders, use it. Store the manifest
  (and any private grader paths) outside the agent-visible worktrees. The
  manifest must use the same schema as [`scripts/ab.mjs`](../scripts/ab.mjs):
  coding tasks have `name`, `repo`, `spec`, `prompt`, `check`; review tasks
  additionally have `role: "review"`, an optional `patch`, and either a custom
  `check` or `expected_verdict` (clean controls only).
- If no task suite is provided, run only the **PG17 smoke test** (§7.1) and
  stop before the headline table. Ask the user for the suite.
- If the user asks the executor to construct a suite, confirm its size,
  source repositories, and hidden-grader design first. For a comparable
  structure, the target is 28 coding tasks (four language environments, four
  difficulty tiers) and 14 review patches (10 with a target defect, 4 clean
  controls), with graders external to the workspace. A smaller pilot is
  acceptable; label any resulting table as pilot/descriptive, not as a
  replication.

Task quality requirements:

- Coding: behavioral spec, repository snapshot at a fixed commit, an external
  grader that runs the existing regression suite plus hidden acceptance checks,
  and a full-task pass rule (no partial credit, no best-of-k).
- Review: each defective patch has exactly one target defect and a recorded
  description; a review passes on a defective patch only if the verdict is
  `needs-fix` and findings identify the target defect. Clean controls pass only
  on approval. Use a custom `check` grader for this; `expected_verdict` alone
  cannot verify target-defect identification.
- Keep task identities, prompts, graders, and reference fixes out of the agent's
  workspace.

## 4. Profiles: shared rule set on the three Neuralwatt routes

The only public upstream profiles are `deepseek-official-v2` and
`deepseek-isoquant-v2`. The author's per-route profiles for the other models
were not released. For a controlled plugin comparison across the three
Neuralwatt models, use one **shared rule set** (the rules from
`profiles/deepseek-official-v2.profile.json`) and rematch only the route:

1. Create fork-owned copies under `bench/profiles/`:
   `neuralwatt-deepseek-v4.1-flash.profile.json`,
   `neuralwatt-glm-5.3-flash.profile.json`, and
   `neuralwatt-qwen4-35b.profile.json`.
2. For each copy keep every rule, template, composition, and setting unchanged;
   change only `profile_id`, `match` (`selector`, `provider: neuralwatt`,
   `model_id`, `aliases`), and add a `provenance` note stating it is a
   benchmark adaptation, not an author-validated route profile. Never edit the
   vendored `profiles/` files.
3. Validate each copy with the vendored loader/schema validator, record its
   SHA-256, and pin that hash in the DSH plugin config / Pi `--modulator-profile`
   arguments where possible.
4. Label the profiled condition **"shared rule set (deepseek-official-v2 rules
   rematched to neuralwatt/&lt;model&gt;)"** in every report. The DeepSeek arm
   is the closest match to the author's released profile; the Qwen and GLM arms
   are not the author's model-specific profiles.

The upstream Pi extension's `matchesModel` and the DSH plugin's
`selectionMatchesProfile` both compare normalized provider/model targets, so
these rematched copies activate on the Neuralwatt routes without adapter code
changes. Verify with one smoke run per model.

## 5. Arms and run matrix

| Arm | Harness | Condition | Required? |
| --- | --- | --- | --- |
| `dsh-baseline` | DSH headless or Web, no modulator plugin active | No profile | Yes |
| `dsh-profiled` | DSH with this plugin and the rematched shared profile | Role `build` or `review`, spec attached; build → review → bounded repair for coding, matching the paper's profiled pipeline | Yes |
| `pi-baseline` | Pi 1.10.0, no extension/profile | Same as paper baseline | Only if Pi can route the same Neuralwatt models |
| `pi-profiled` | Pi 1.10.0 + upstream `extensions/modulator.ts` + the same rematched profile; `--review-repair` for coding | Same as paper profiled condition | Only if Pi can route the same Neuralwatt models |

The author's rows are reference constants, not runs.

Verification before the main matrix:

- Confirm both harnesses can reach `neuralwatt/<model>` with the intended model
  ids. Pi may need a custom Neuralwatt provider configuration; if Pi cannot
  route these models, mark the Pi columns **not run (Pi route unavailable)** and
  do not substitute a different provider or model. Do not claim a Pi-vs-DSH
  comparison from different routes.
- Confirm the DSH plugin reports the profile as matched and active for each
  model. In headless there is no `/modulator status`; verify through the
  plugin's tool availability/events and one task run (for example, the build
  contract tools are offered and a build run completes its contract). Add a
  runner check that fails the run if the profiled arm never activates the
  plugin.

Run matrix (predeclare before collection):

- Models: the three routes above.
- Arms: `dsh-baseline`, `dsh-profiled`; add `pi-baseline`, `pi-profiled` if
  route support is verified.
- Attempts: 3 per coding task/arm/model; 2 per review patch/arm/model, matching
  the paper.
- Reasoning effort fixed per model/role as in §2, identical across arms.
- Interleave arms within each repeat; do not run all baselines first. Use a
  fixed task order or a seeded shuffle and record it.
- Timeouts: fixed per task; a timeout that follows real model calls is a
  failure, not an invalid run. Exclude only infrastructure/auth failures,
  incomplete runs, or runs that called another model.
- Selection: score the most recent attempts per task/arm/model by start time,
  never by outcome. No best-of-k.
- Scoring: full task only; task-weighted mean pass rate (mean over tasks of
  each task's attempt pass fraction).

## 6. Required implementation work

The executor implements these in the fork and tests them before the benchmark.

### 6.1 Plugin: headless role + spec support

The plugin already has a `role` config field. Add an optional `specPath` config
field so a headless run can attach the task spec without an interactive
`/modulator spec` command:

- `plugin/lib/config.js`: accept/normalize `specPath` (empty/null allowed;
  checkout-relative or absolute; fail closed on non-string values).
- `plugin/lib/adapter.js`: when creating/reconciling an agent's engine, load and
  parse the spec at `specPath` with `parseSpecMarkdown` and pass it as the
  engine's `spec`; report parse/read failures in logs and status. The per-agent
  role remains `config.role`.
- Add plugin tests: build role + spec activates the junior-protocol gates;
  review role works with a spec; invalid/missing spec does not crash the plugin
  or fall back to an unprotected build; no `ask` decision is introduced.
- Update `plugin/docs/DETAIL.md`, `plugin/docs/porting-notes.md`, and
  `README.md` if the public config surface changes; follow the `dsh-doc` skill
  for any new DSH API use.

This is the only plugin code change required for automation. Do not change
vendored engine/profile/skill files or the DSH adapter's no-argument-rewriting
and no-`ask` guarantees.

### 6.2 DSH A/B runner

Create a fork-owned runner (suggested: `bench/ab-dsh.mjs`) because
`scripts/ab.mjs` is Pi-only. It should:

- Read the same `tasks.json` manifest schema as `scripts/ab.mjs` and accept a
  task package plus grader paths, an output directory, model list, task set
  name, and attempts.
- For every attempt, create a fresh isolated worktree or export from the task
  repo (`git archive HEAD` or equivalent) in a temp directory outside the results
  tree; apply the review `patch` for review tasks; capture the base SHA and a
  candidate diff after the run; strip `GH_TOKEN`/`GITHUB_TOKEN`; keep graders
  outside the agent-visible tree.
- Run DSH headless with generated overlays: model route/reasoning, plugin
  profile/role/spec, and baseline plugin disabled. Use one fresh session per
  phase and the same worktree for the build → review → repair phases. Command
  shape (verify against the installed DSH version):

  ```sh
  git_dir=$(git rev-parse --path-format=absolute --git-common-dir)
  dsh --profile <bench-profile> \
    --patch bench/overlays/model-<model>.patch.yml \
    --patch bench/overlays/modulator-<role>.patch.yml \
    --permission-mode workspace-write --add-dir "$git_dir" \
    --approval-policy never \
    --json - < task.txt > events.jsonl
  ```

  Baseline runs use the plugin disabled (profile without the row, or an overlay
  that disables the `modulator` row). Record `session`, `text`, `thinking`,
  `tool_call`, `tool_result`, and `final` events; classify a run as completed
  only when the process exits 0 and `final.reason.kind === "completed"`.
- Implement the profiled coding pipeline: build, then a fresh-context review
  session with the same route/model, then a bounded repair session if the
  review verdict is `needs-fix` and has a non-test finding. This matches the
  upstream `scripts/ab.mjs --review-repair` behavior. Do not let the plugin
  start sessions itself.
- Extract model-call metrics (turns, tool calls, tokens, wall time) and
  calculate list-price cost per attempt. DSH headless `--json` does not carry
  cost; derive token usage from the persisted Session records and/or the
  `dsh-neuralwatt` usage ledger (`$DSH_HOME/cache/dsh-neuralwatt/usage.json`),
  and state the price source and missing-usage count. Never guess missing cost.
- Run the external grader with `AB_TASK_DIR`, `AB_RESULT_FILE`, `AB_RUN_DIR`,
  `AB_CHECK_REPORT` compatible with the upstream grader contract; accept
  `check-report.json` with `passed`/`total`/`checks`; exit 0 and all checks true
  for a pass. For review tasks use the target-defect `check` grader; record
  `expected_verdict` only for clean controls.
- Write per-run `events.jsonl`, `result.json`, `check-report.json`,
  `check.log`, and `candidate.patch`; keep the results layout compatible with
  `scripts/visualize-ab.mjs` where practical.
- Implement unit tests for event parsing, completion classification, attempt
  selection, invalid-run exclusion, metrics/cost extraction, review/repair
  phase logic, and output writing. No live model call in unit tests.

Do not modify upstream `scripts/ab.mjs` for DSH. Keep the DSH runner, overlays,
profile adaptations, and report generator under fork-owned `bench/`.

### 6.3 Pi arm support (conditional)

Use the upstream `scripts/ab.mjs` for Pi arms:

```sh
node scripts/ab.mjs run --tasks <manifest> \
  --model neuralwatt/<model> \
  --profile bench/profiles/neuralwatt-<model>.profile.json \
  --arms vanilla,profiled --review-repair \
  --repeats 3 --thinking <effort> --out bench/runs/<run-id>/pi/<model>
```

Install/configure Pi 1.10.0 and a Neuralwatt provider for it before relying on
these arms. The workspace currently has no global Pi install. Keep Pi and DSH
model/route/reasoning settings identical. If the Pi route is unavailable, omit
the Pi arms with an explicit "not run" reason in the report.

### 6.4 Results/report generator

Add a generator (suggested: `bench/report.mjs`) that reads `result.json` files
from both harnesses and emits `summary.json` plus a Markdown `summary.md`. The
report must be computed from results, not hand-transcribed. Include a metadata
header:

- run id, UTC date/time, operator, task-set name and hash/number of tasks,
  attempts per task, plugin version + commit, profile path + SHA-256, DSH
  version, `dsh-neuralwatt` version, Pi version (if used), model ids/versions,
  and reasoning effort.

Include author reference constants with a source note (paper Table 5/7/9) and a
footnote that they come from a different private task set and, for Neuralwatt,
a different provider route; do not merge them into our task-weighted values.
The required table shapes are in §8.

### 6.5 Staging gate

Before a full matrix, run the smoke and pilot stages in §7. Report elapsed time
and estimated cost; ask the user before launching the full run if the task-set
size × 3 models × arms × attempts would exceed the agreed budget. No run may
add models outside the three above without user approval.

## 7. Run protocol

### 7.1 Smoke (PG17, public task)

Use the public PostgreSQL 17 task in
[`examples/pg17-sysver/`](../examples/pg17-sysver/README.md) with its existing
28-check `--enable-cassert` grader. This validates the harness, the plugin
activation, the neuralwatt provider, and the result table without claiming
statistical results.

- Run `dsh-baseline` and `dsh-profiled` on `neuralwatt/deepseek-v4.1-flash`
  (one attempt each), then a one-attempt activation check for the GLM and Qwen
  routes in both DSH arms.
- The profiled arm must have the plugin active, role `build`, the PG17
  `spec.md` attached via `specPath`, and must reach the completion tool; report
  the 28-check pass count, turns, cost, and wall time.
- Compare with the author's published PG17 row only in a clearly labelled
  reference column: vanilla Pi 26/28, `$1.82`, 367 turns; profiled Pi 28/28,
  `$2.67`, 527 turns. This is n = 1 and not a Spec Gym comparison.
- Add Pi PG17 arms only if the conditional Pi route in §6.3 is available.

### 7.2 Headline benchmark

After the task-set gate is resolved and the implementation work passes tests:

1. Freeze inputs: task manifest, hidden graders, profiles and their SHA-256s,
   plugin commit/version, harness versions, model ids, reasoning efforts, and
   run configuration. Record them in the report metadata.
2. Set up the benchmark DSH profile(s) and overlays; verify all three models can
   make a request and that the plugin activates for each rematched profile.
3. Execute the predeclared matrix with interleaving and fixed timeouts. Use a
   fresh worktree per attempt, graders outside the workspace, and network
   isolation for agent subprocesses except the model API (or record the
   limitation and choose tasks with no public upstream fix).
4. Grade every attempt; record candidate patches, check reports, check logs, and
   all run events. Keep failures and timeouts as failures; exclude only invalid
   runs permitted by the paper's rule.
5. Select the latest attempts by start time, compute task-weighted pass rates
   and deltas, and generate the tables from the result JSON. Do not hand-edit
   table values.
6. Commit `summary.md`, `summary.json`, the generator, profiles, runner, and
   docs. Keep large raw event logs/patches outside git or in the documented
   artifact location, with a manifest of what was kept. Follow the versioning
   and changelog rules; bump the plugin version when a release is cut. Commit
   and push per `AGENTS.md`.

### 7.3 Statistics

Follow the paper's design where the task count supports it:

- Unit = task; estimate = mean over tasks of per-task pass-fraction differences.
- 95% intervals: two-level paired cluster bootstrap (tasks, then attempts within
  a task), 20,000 draws, fixed seed `20261221`, percentile limits.
- Tests: exact two-sided sign-flip permutation on per-task differences; report
  the exact sign test as a sensitivity check.
- Multiplicity: Holm step-down across the predeclared primary family. The
  primary family is `dsh-profiled − dsh-baseline` for 3 models × 2 roles (6
  comparisons); Pi-vs-baseline comparisons are secondary, and DSH-vs-Pi and
  DSH-vs-author comparisons are exploratory (report intervals, mark not
  pre-specified). Do not import the author's seven-route Holm family.
- If the suite is a small pilot, report descriptive rates, counts, and
  intervals where meaningful; label the table "pilot; not powered for
  significance" instead of overstating p-values.

## 8. Required result tables

Generate these tables in `bench/results/<run-id>/summary.md` (and the same data
in `summary.json`). Cells are task-weighted full-task pass rates with
`% (passed/attempts)`; deltas are in percentage points with 95% intervals when
the suite supports them. `—` means not run or not reported. Author numbers are
reference constants, not our measurements.

### Table 1 — Coding pass rate, ours vs the author

| Model (neuralwatt) | Our DSH baseline | Our DSH profiled | Δ DSH | Our Pi baseline | Our Pi profiled | Δ Pi | Author baseline | Author profiled | Δ author | Author row / caveat |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| DeepSeek V4.1 Flash | … | … | … | … | … | … | 77.4% (65/84) | 97.6% (82/84) | +20.2 | DeepSeek official, 1214; different provider route |
| GLM-5.3 Flash | … | … | … | … | … | … | — | — | — | Not a study route; only authored review patches |
| Qwen4 35B | … | … | … | … | … | … | 38.1% (32/84) | 56.0% (47/84) | +17.9 | Qwen4 35B A3B via Morph; author's Qwen profile not released |
| Author 7-route macro (reference only) | — | — | — | — | — | — | 59.5% | 78.1% | +18.5 | Not comparable to our 3-model macro |

### Table 2 — Review accuracy, ours vs the author

| Model (neuralwatt) | Our DSH baseline | Our DSH profiled | Δ DSH | Our Pi baseline | Our Pi profiled | Δ Pi | Author baseline | Author profiled | Δ author | Author row / caveat |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| DeepSeek V4.1 Flash | … | … | … | … | … | … | 50.0% (14/28) | 89.3% (25/28) | +39.3 | DeepSeek official; different provider route |
| GLM-5.3 Flash | … | … | … | … | … | … | — | — | — | Not a study route |
| Qwen4 35B | … | … | … | … | … | … | 50.0% (14/28) | 46.4% (13/28) | −3.6 | Qwen4 35B A3B via Morph; author's Qwen profile not released |

Also include the review components for any arm where the task set supports
target-defect scoring:

| Model | Arm | Target defects located | Clean patches accepted | Other reasons / failures |
| --- | --- | ---: | ---: | ---: |

Author component references (Table 7): DeepSeek official located 8 → 19 of 20,
clean accepted 6 → 6 of 8; Qwen4 located 6 → 6 of 20, clean accepted 8 → 7 of 8;
GLM not reported.

### Table 3 — Cost, time, and resource use (our runs)

| Model | Arm | Attempts (n) | Mean list-price cost/attempt | Median min | P90 min | Mean turns | Mean tool calls | Mean input / cache-read / output tokens | Notes |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| … | DSH baseline | … | … | … | … | … | … | … | … |
| … | DSH profiled | … | … | … | … | … | … | … | … |
| … | Pi baseline | … | … | … | … | … | … | … | … |
| … | Pi profiled | … | … | … | … | … | … | … | … |

Use the same token-price formula and list prices as the paper for the author
reference columns, but price our Neuralwatt runs from the live Neuralwatt
catalogue and state the price date. Do not put our cost and the author's cost
in the same comparison cell; author costs use different routes and prices.
Author coding references: DeepSeek official $0.264 → $0.621 (median 22.0 min);
Qwen4 $0.129 → $0.302 (median 50.1 min); reference Claude Opus $3.772 (median
12.1 min). Author's cost figures are list-price estimates, not invoices.

Include a "Data provenance" block under the tables: task-set name/hash, task
counts, attempts per task, run dates, operator, model versions, profile
SHAs, harness versions/commits, and the exact commands used.

## 9. Acceptance checklist

- [ ] `specPath` (or equivalent headless spec attachment) implemented, tested,
  documented, and committed without touching vendored paths.
- [ ] `bench/profiles/neuralwatt-*.profile.json` validate and match their
  `neuralwatt/<model>` routes in both DSH and (if run) Pi.
- [ ] `bench/ab-dsh.mjs` passes unit tests; it isolates worktrees, classifies
  completion correctly, implements build → review → repair, runs external
  graders, and records metrics/cost without silently dropping failures.
- [ ] Smoke run on PG17 for all three models succeeds in DSH baseline and
  profiled arms; activation/gates are evidenced in artifacts.
- [ ] Task-set gate satisfied or the run stops after smoke with a clear report.
- [ ] Headline results are generated from `result.json` files by the report
  generator, with the exact tables in §8, author reference columns clearly
  separated, and provenance metadata present.
- [ ] No `ask`/`userQuestions` in the plugin; no Pi imports; no custom session
  events; no changes to vendored paths.
- [ ] Tests pass (engine and plugin/bench), changelog/version updated, and the
  verified changes are committed and pushed to `origin` per `AGENTS.md`.

## 10. Stop points / open inputs

1. **Task suite:** required for the headline table; absent → PG17 smoke only.
2. **Pi/Neuralwatt route:** if Pi cannot use the same Neuralwatt models, skip
   the Pi arms and mark them not run; do not substitute a route.
3. **Provider model availability:** confirm each model id and reasoning effort
   from the live catalogue; record any substitutions.
4. **Budget:** after the pilot, confirm the full matrix cost/time with the user
   before launching all arms/repeats.
5. **Review grader:** if defective patches lack a target-defect checker, do not
   report the paper's review pass rule; report only verdict accuracy and label
   it as such.
