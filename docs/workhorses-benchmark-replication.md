# Replicating the Workhorses benchmark (Spec Gym 2)

These notes record the benchmark the original author ran in the
[Workhorses paper](https://pathguided.com/papers/workhorses-guiding-low-cost-coding-agents-DRAFT.pdf)
and describe how to run a like-for-like comparison between the upstream Pi
extension and this fork's DSH plugin. They were compiled on 2026-12-23 from the
paper, the [PathGuided Workhorses report](https://pathguided.com/reports/workhorses),
and the artifacts in this repository.

The execution plan for running the three shortlisted Neuralwatt models
(DeepSeek V4.1 Flash, GLM-5.3 Flash, Qwen4 35B) and producing the
author-comparison tables is in
[`workhorses-benchmark-plan.md`](workhorses-benchmark-plan.md).

> **Important reproducibility limit.** The 28 coding tasks, 14 review patches,
> prompts, target-defect descriptions, and graders are private and were **not
> released** (paper §4.1 and *Artifact Availability*). The author says this
> prevents independent replication on the same tasks. You cannot reproduce the
> published numbers exactly without access to the task package. What you can
> reproduce is the **design**: the same arms, attempts, scoring, statistics,
> and isolation on your own repositories, plus the single public PostgreSQL 17
> task described in [§2](#2-public-reproducible-task-postgresql-17).

## 1. What the author ran

### 1.1 Conditions (three arms)

| Arm | Harness | Model | Notes |
| --- | --- | --- | --- |
| Baseline | Pi 1.10.0, no runtime and no profile | Each workhorse route | One session, default tools, task package introduced by a short prompt |
| Profiled | Same Pi + the modulator runtime and the route/role profile | Same route | Can run additional same-model sessions (self-review, second opinion); review role uses the runtime's review stage |
| Reference | Unprofiled Pi, baseline condition | Claude Opus 5.5, reasoning `high` | Context only; no profiled reference was run |

The comparison is **baseline vs profiled within a route**, plus the reference
as context. It is not a comparison of Pi against DSH; see
[§4](#4-comparing-dsh-plugin-vs-pi-extension).

### 1.2 Task set: Spec Gym 2

**Coding (28 tasks):**

- Language environments: Elixir 9, JavaScript on Node.js 9, TypeScript 8, Rust 2.
- Origins: 26 start from recorded revisions in seven private repositories
  (15 merged pull requests, 2 single commits, 9 recorded development
  histories); 2 ask for user interfaces from design artifacts.
- Workspaces expose 6–497 files (median 81). Recorded reference changes span
  236–2,829 lines (median 1,077).
- Primary layers: backend 8, systems 6, frontend 6, database 4, full-stack 4.
- Difficulty tiers: Tier 1 = 4, Tier 2 = 8, Tier 3 = 12, Tier 4 = 4. Tier 4
  admission required at least one success by the reference model.
- Tasks build and test offline. Each task supplies a behavioral specification
  and a repository snapshot.

**Code review (14 patches):**

- Drawn from 13 of the coding tasks: 10 contain exactly one target defect
  (each failed exactly one hidden acceptance check while passing all others)
  and 4 are clean controls.
- All patches were written by low-cost models in the unmodified agent.
- A review passes on a defective patch **only** if it returns `needs-fix` and
  its findings identify the target defect; an unrelated objection earns no
  credit. A review passes on a clean patch only if it approves. A deterministic
  grader compares the verdict and findings against a recorded description of
  the target defect.
- The review set has four patches each in Elixir, Node.js, and TypeScript and
  two in Rust, with one clean control per environment.

### 1.3 Models, routes, and reasoning settings

Seven low-cost routes passed the price screen (`$0.30/M` uncached input and
`< $35/1B` standardized cost on the fixed agent mix). Only the two DeepSeek
V4.1 Flash profiles are public; the other five routes' profiles are not
released.

| Route | Provider / identifier | Coding reasoning | Review reasoning |
| --- | --- | --- | --- |
| DeepSeek V4.1 Flash 1214 (official) | DeepSeek / `deepseek-flash` | max | max |
| DeepSeek V4.1 Flash 1214 (Isoquant, US) | Isoquant / `deepseek-v4.1-flash` | max | max |
| Muse Ember 1.1 | Meta / `muse-ember-1.1` | max | max |
| Mistral 5 Flash | Mistral AI / `mistral-5-flash` | max | max baseline, medium profiled |
| GPT-6 Luna | OpenAI / `gpt-6-luna` | max | medium |
| Qwen4 35B A3B | Morph / `qwen4-35b-a3b` | high | high |
| HY4 Flash | Tencent / `hy4-flash` | high | high |
| Claude Opus 5.5 (reference) | Anthropic / `claude-opus-5-5` | high | high |

List prices per million tokens used for cost (Table 3):

| Model | Input | Cache read | Output |
| --- | ---: | ---: | ---: |
| HY4 Flash | $0.070 | $0.003 | $0.281 |
| Muse Ember 1.1 | $0.070 | $0.002 | $0.350 |
| Qwen4 35B A3B | $0.060 | $0.003 | $0.360 |
| GPT-6 Luna | $0.100 | $0.010 | $0.500 |
| DeepSeek V4.1 Flash 1214 (peak) | $0.300 | $0.006 | $1.200 |
| Mistral 5 Flash | $0.210 | $0.025 | $0.600 |
| Claude Opus 5.5 | $4.000 | $0.200 | $20.000 |

Mistral 5 Flash exceeded the screen at its standard cache-read rate and was
retained as a disclosed boundary case. Reasoning settings were normally the
same for baseline and profiled; the profile could lower them (Mistral review
used medium when profiled, and the Qwen4 coding profile lowered the first
session's setting in 33/84 attempts).

### 1.4 Attempts and scoring

- **Attempts:** three per coding task/route/condition and two per review
  patch/route/condition. The paper reports **1,677 scored attempts**:
  1,258 coding and 419 code review, plus the reference attempts.
- **Selection:** reports the most recent attempts per task/route/condition by
  start time (three coding, two review). Selection never used the outcome.
- **Exclusions:** attempts were excluded if incomplete, failed for
  infrastructure/authentication reasons, or called any model other than the
  route's own. Timeouts and exits without a final result that followed real
  model calls were kept and scored as failures.
- **Pass criterion:** full task only. A coding attempt passes only if **every**
  acceptance check passes, including hidden requirement checks and the existing
  regression suite. No partial credit and no best-of-k.
- **Primary outcome:** task-weighted full-task pass rate: the mean over tasks
  of the fraction of that task's attempts that passed. Gains are differences
  of these means, in percentage points.
- **Review outcomes:** also reported separately as target defects located
  (needs-fix identifying the target defect) and clean patches accepted.
- **Secondary outcomes:** list-price cost per attempt, elapsed minutes, tokens.
  Cost = recorded fresh-input, cache-read, cache-write, and output tokens
  multiplied by publisher list prices (Table 3). Missing usage records are not
  priced (under 2% of calls). For the two leading coding routes, cost/time came
  from a separate 28-attempt pass, not the scored attempt set.
- **Pipeline structure observed:** 474/586 profiled coding attempts (80.9%)
  included at least one same-model self-review session; 99 included an extra
  implementation session; profiled coding made 1.5–3.3× as many model calls as
  baseline. In review, 47/196 profiled attempts included a second-opinion
  session; no baseline attempt had more than one session.

### 1.5 Statistical analysis

- Unit of analysis is the **task**, not the attempt. Attempts on one task are
  repeated measurements.
- Per-task difference = fraction of that task's attempts passed in condition A
  minus condition B; estimate = mean over 28 coding or 14 review tasks.
- **Intervals:** two-level paired cluster bootstrap (resample tasks, then each
  condition's attempts within sampled tasks), 20,000 draws, fixed seed
  `20261221`, percentile limits.
- **Tests:** exact two-sided sign-flip permutation test over all 2^n sign
  assignments of per-task differences; exact sign test as sensitivity check.
- **Multiplicity:** Holm step-down within each family of seven route
  comparisons per role, and across all 14 own-baseline comparisons.
- **Reference comparison:** 95% intervals (90% in Appendix B); no equivalence
  margin was specified, and non-significance was not treated as equivalence.
- **Robustness:** leave-one-task-out and leave-one-source-out, tier breakdown,
  drop attempts with no graded result, best-of-three selection comparison, and
  one profiled attempt versus three baseline attempts.

### 1.6 Profile swap test (RQ4)

A separate, pre-specified run after the scored attempts: five routes each
reviewed the 14 patches twice under three profiles — own, swapped (another
route's profile), and generic (one rule, environment facts). All three run the
same review stage. That is 5 × 14 × 2 × 3 = 420 reviews, none of which are
among the 1,677 scored attempts. Isoquant was left out (same model as official
DeepSeek under the same review rules); Qwen4 was planned and dropped before
launch. The outcome, primary comparisons, analysis, and interpretation were
written down before the first scored review.

Result: own 99/140, swapped 105/140, generic 103/140, baseline 57/140. Own was
4.3 pp below swapped (95% CI [−10.0, 2.1]) and 2.9 pp below generic
([−10.7, 5.7]); neither significant. The generic profile alone gained 32.9 pp
over the unmodified agent ([17.1, 48.6]). The review gain traveled with the
shared runtime/review stage, not with route-specific review rules. Coding
profile exchange (40 attempts) was too small to test.

The published swap design also matters for replication: to test model
specificity, keep software, reasoning setting, and session limit fixed within
a route and **interleave** the three profile conditions.

### 1.7 Published results (targets)

Coding pass rates on 28 tasks (Table 5):

| Route | Baseline | Profiled | Gain (pp) |
| --- | ---: | ---: | ---: |
| DeepSeek V4.1 Flash 1214 (official) | 77.4% (65/84) | 97.6% (82/84) | +20.2 |
| Muse Ember 1.1 | 67.9% (57/84) | 94.0% (79/84) | +26.2 |
| Mistral 5 Flash | 79.8% (67/84) | 94.0% (78/82) | +14.3 |
| DeepSeek V4.1 Flash 1214 (Isoquant) | 70.2% (59/84) | 92.9% (78/84) | +22.6 |
| GPT-6 Luna | 46.4% (39/84) | 57.1% (48/84) | +10.7 |
| Qwen4 35B A3B | 38.1% (32/84) | 56.0% (47/84) | +17.9 |
| HY4 Flash | 36.9% (31/84) | 54.8% (46/84) | +17.9 |
| Claude Opus 5.5 (reference) | 92.9% (78/84) | — | — |

Macro-average over seven routes: 59.5% → 78.1%, **+18.5 pp** (95% CI
[12.4, 25.0]). Five of seven gains remained significant after Holm correction.

Review accuracy on 14 patches (Table 7):

| Route | Baseline | Profiled | Gain (pp) | Target defect located (of 20) | Clean accepted (of 8) |
| --- | ---: | ---: | ---: | ---: | ---: |
| DeepSeek V4.1 Flash (official) | 50.0% (14/28) | 89.3% (25/28) | +39.3 | 8 → 19 | 6 → 6 |
| Muse Ember 1.1 | 57.1% (16/28) | 85.7% (24/28) | +28.6 | 8 → 18 | 8 → 6 |
| HY4 Flash | 50.0% (14/28) | 78.6% (22/28) | +28.6 | 6 → 14 | 8 → 8 |
| DeepSeek V4.1 Flash (Isoquant) | 50.0% (14/28) | 67.9% (19/28) | +17.9 | 7 → 16 | 7 → 3 |
| Mistral 5 Flash | 25.0% (7/28) | 50.0% (14/28) | +25.0 | 7 → 13 | 0 → 1 |
| GPT-6 Luna | 21.4% (6/28) | 46.4% (13/28) | +25.0 | 2 → 8 | 4 → 5 |
| Qwen4 35B A3B | 50.0% (14/28) | 46.4% (13/28) | −3.6 | 6 → 6 | 8 → 7 |
| Claude Opus 5.5 (reference) | 75.0% (20/27) | — | — | 12/19 | 8/8 |

Macro-average over seven routes: 43.4% → 66.3%, **+23.0 pp** (95% CI
[7.1, 39.8]). Across routes, target defects located rose from 44 to 94 of 140;
clean patches accepted fell from 41 to 36 of 56. No single route's review gain
was significant after correcting for seven routes.

Cost and time (Table 9): a profiled coding attempt cost **$0.146–$0.728**
(deepseek-official: $0.264 baseline → $0.621 profiled) versus **$3.772** for
the reference; 1.27–2.70× the route's baseline and 5–26× cheaper than the
reference. Median wall-clock for profiled coding attempts was 17–60 minutes,
versus 12.1 for the reference. Review attempts cost $0.010–$0.331 versus
$1.043 for the reference. These are list-price estimates, not invoices.

RQ6 audit (99 profiled-pass/baseline-fail pairs): 51 substantive behavioral
fixes, 35 narrow requirement fixes, 13 uncertain; in 48/51 substantive cases
the baseline had passed the existing regression suite. There were 14
reversals (baseline passed, profiled failed).

## 2. Public reproducible task: PostgreSQL 17

The only public end-to-end task is the PostgreSQL 17.12 SQL:2011
system-versioned temporal tables example:

- Specification: [`examples/pg17-sysver/spec.md`](../examples/pg17-sysver/spec.md)
  (~15 KB).
- External 28-check grader:
  [`examples/pg17-sysver/grader/check.mjs`](../examples/pg17-sysver/grader/check.mjs)
  and `hidden.sql`, built with `--enable-cassert`.
- Published arms: vanilla Pi 26/28 checks, `$1.82`, 367 turns; profiled Pi
  28/28, `$2.67`, 527 turns, 95 native edit calls and 3 write calls, 34
  deliveries across 12 rules. Details and artifacts:
  [`examples/pg17-sysver/README.md`](../examples/pg17-sysver/README.md).
- Reproduce the grader locally with the three commands in that README. This is
  **n = 1** and supports no statistical claim; it is a smoke/parity test for
  the DSH port, not a replacement for the multi-task benchmark.

## 3. Replication requirements

To reproduce a result comparable to the paper, keep:

1. **Task package:** behavioral specification, repository snapshot, hidden
   acceptance checks + existing regression suite, grader **outside** the
   agent workspace, and no task identifiers or expected outputs visible to the
   agent.
2. **Arms:** baseline and profiled for each route/role. For this fork, add a
   DSH baseline and a DSH profiled arm (below).
3. **Model and reasoning:** same provider route, same model version, same
   reasoning-effort setting in baseline and profiled. Record model versions and
   dates (hosted models change behind stable names). Only the two public
   DeepSeek profiles are available; the other route profiles are not released.
4. **Attempts:** at least three coding and two review attempts per
   task/arm/route. Score full tasks only; no partial credit or best-of-k.
5. **Selection:** most recent attempts by start time; exclude invalid runs
   (infrastructure/auth failure or another model called), keep model failures
   and timeouts as failures.
6. **Isolation:** one fresh worktree/export per attempt; strip credentials;
   block outbound network except the model API; keep graders and sibling arms
   unreachable; interleave arms and repeats so provider drift affects both.
7. **Statistics:** task as the unit; task-weighted pass rates; paired cluster
   bootstrap over tasks/attempts (20,000 draws, fixed seed), exact sign-flip
   permutation test, Holm correction within the predeclared family. Report
   intervals and all comparisons in the family, including non-significant ones.
8. **Cost:** record fresh-input, cache-read, cache-write, and output tokens and
   apply list prices; report missing usage separately. Cost is a normalized
   estimate, not an invoice.

Pitfalls the paper calls out: selecting by outcome, overfitting profiles to the
benchmark, best-of-k scoring, cherry-picking task subsets, and comparing raw
rates across different model routes or serving conditions.

## 4. Comparing DSH plugin vs Pi extension

### 4.1 Four-arm design

| Arm | Harness | Plugin/profile | Purpose |
| --- | --- | --- | --- |
| `pi-vanilla` | Pi 1.10.0 | none | Upstream baseline condition |
| `pi-profiled` | Pi 1.10.0 | `extensions/modulator.ts` + profile | Upstream profiled condition |
| `dsh-baseline` | DSH headless (or Web) | none | DSH baseline condition |
| `dsh-profiled` | DSH headless (or Web) | `plugin/` + same profile | DSH profiled condition |

Run the same task snapshot, spec, model route/model/version, reasoning setting,
timeout, and external grader in all four arms. The cleanest comparison is
**within-harness deltas** (`profiled − baseline` for Pi, and the same for DSH),
with the two harness baselines reported separately. Absolute pass rates also
depend on the harness's base prompt, tool set, and safety policy, which are not
identical between Pi and DSH and are part of what you are comparing.

For the paper's **profiled** coding condition, the upstream A/B runner uses
`--review-repair`: after the build session it starts a fresh-context review
session and, if the verdict is `needs-fix` with a non-test finding, a bounded
repair session — all with the same route/model. To match that condition for
DSH, a runner must orchestrate the same build → review → repair phases; the
plugin alone does not launch new agent sessions. For review tasks, both arms
need a fresh session with the review role and the paper's target-defect
grader (not merely `expected_verdict`).

### 4.2 Current automation gaps in this fork (as of plugin 0.2.0)

These are the things to close before an unattended DSH benchmark run:

1. **Spec attachment is command-only.** The plugin's `role` is settable through
   `Config` and the profile row, but the spec is attached with the interactive
   `/modulator spec <path>` command (or `build <spec>` / `review <spec>`).
   Headless `dsh` submits a user message and does not execute slash commands.
   Without an attached spec, `structured_junior_protocol` does not activate
   (`shouldActivateJuniorProtocol` requires ≥4,000 chars and ≥5 requirements),
   so the pre-edit matrix and Done-Done gates are absent. To replicate the
   paper's profiled build condition headlessly, add a spec path (or a task
   spec) to plugin `Config` / an agent preset, or issue commands through an
   interactive Web session. Until then, a headless build arm is only a partial
   profiled condition.
2. **No built-in self-review/repair orchestration.** The plugin exposes build
   and review roles, tools, gates, and skills, but does not start the
   second-opinion/review/repair sessions itself. Add phase orchestration to the
   benchmark runner to match Pi's `--review-repair`.
3. **No DSH A/B runner yet.** [scripts/ab.mjs](../scripts/ab.mjs) is Pi-only
   (`pi --mode json`, Pi event parsing, Pi flags). A DSH sibling runner is
   needed to: create an isolated worktree, run `dsh` headless with the right
   profile/patch/permission mode, capture `--json` NDJSON, classify completion
   from the exit code and `final.reason`, collect the candidate diff, run the
   external grader, and apply the same recency/exclusion rules. It should reuse
   the task manifest schema and result layout so the existing
   `scripts/visualize-ab.mjs` report can render both harnesses.
4. **Role and model must be set per phase.** DSH's headless profile reads the
   default route from `agent-default-model`; use a `--patch` overlay per arm
   and per phase (or a dedicated profile) so build/review phases get the right
   role and model. The role is `modulator` row `config.role`.
5. **Cost/token accounting.** The headless `--json` stream carries run events
   (`session`, `text`, `thinking`, `tool_call`, `tool_result`, `final`) but no
   cost/token fields of its own; derive token usage from the persisted Session
   records/provider billing if you want the paper's list-price cost metric.
   Pi's `events.jsonl` already carries usage/cost and is parsed by
   [`src/run-metrics.mjs`](../src/run-metrics.mjs).
6. **Review grading fidelity.** Pi's `ab.mjs` evaluates review tasks with
   either a `check` command or `expected_verdict`. `expected_verdict` checks
   only the verdict, not whether findings identify the target defect. Use a
   custom `check` script for defective patches (it can read the run's event
   log/result output) to match the paper's review pass rule.

### 4.3 Pi arm commands (upstream runner)

`scripts/ab.mjs` already implements the Pi baseline/profiled (and shadow) arms.
It exports a clean worktree per attempt, strips `GH_TOKEN`/`GITHUB_TOKEN`,
grades outside the checkout, and supports `--review-repair`. Minimum manifest:

```json
{
  "tasks": [
    {
      "name": "my-feature",
      "repo": "/path/to/target-repo",
      "spec": "/path/to/spec.md",
      "prompt": "Implement every requirement in spec.md and run the verification suite.",
      "check": "node /path/to/external-grader/check.mjs",
      "role": "build"
    }
  ]
}
```

```sh
# Pi arms: 3 attempts per task/arm, same model route, review+repair pipeline.
node scripts/ab.mjs run \
  --tasks ./tasks.json \
  --model deepseek/deepseek-flash \
  --profile deepseek-official-v2 \
  --arms vanilla,profiled \
  --review-repair \
  --repeats 3 \
  --thinking max \
  --timeout-min 0 \
  --out ./ab-pi

node scripts/ab.mjs summary ./ab-pi
node scripts/ab.mjs visualize ./ab-pi   # renders report.html
```

For review tasks use `role: "review"`, optionally a `patch` to apply to the
fresh checkout, and either a `check` grader or `expected_verdict` (clean
controls only). For the DSH runner, generate the same `tasks.json` and use the
same grader commands.

### 4.4 DSH arm commands (headless, baseline and profiled)

Install this repository's `plugin/` directory into a dedicated DSH profile
(Plugins UI, `plugin_manager install_bundle`, or your profile's plugin manager)
and keep the whole checkout in place: the bundle imports `../../src`,
`../../profiles`, and `../../skills`. For the baseline arm use a profile
without the plugin, or an overlay that disables the `modulator` row.

Set the model route and, for coding, the build role with an overlay (the
default headless route is DeepSeek official `deepseek-flash`):

```yaml
# bench-model.patch.yml
- id: agent-default-model
  config:
    provider: deepseek-official
    model: deepseek-flash
    reasoningEffort: max
```

```yaml
# bench-build.patch.yml (profiled arm, build phase)
- id: modulator
  config:
    profileSource: deepseek-official-v2
    shadow: false
    role: build
    offline: false
```

`profileSource` must match the route (`deepseek-official` and
`deepseek-account` map to profile provider `deepseek`; the bundled profiles
match `deepseek-flash`). The two public profiles are
`deepseek-official-v2` and `deepseek-isoquant-v2`.

Run one task from a prepared worktree, with permissions that let the agent edit
and commit while keeping the grader outside the workspace:

```sh
git_dir=$(git rev-parse --path-format=absolute --git-common-dir)
dsh --profile headless \
  --patch ./bench-model.patch.yml \
  --patch ./bench-build.patch.yml \
  --permission-mode workspace-write --add-dir "$git_dir" \
  --approval-policy never \
  --json - < task.txt > run.jsonl
```

`--approval-policy never` prevents the harness from waiting on human approval;
the modulator plugin itself never returns `ask`. Headless uses environment,
`<cwd>/.env`, and `$DSH_HOME/.env` API keys rather than the GUI credential
store. A successful run requires exit code 0 and `final.reason.kind ===
"completed"`; a `final` event can otherwise describe a failed turn. Capture
`git diff`/`git status` after the run as `candidate.patch` and run the same
external grader used for the Pi arms.

**Role/spec caveat:** the build/review role above comes from config, but the
spec does not. For now either run the benchmark interactively and issue
`/modulator spec <spec.md>` + `/modulator build` (not headless), or treat a
headless build as the "rules and contract without junior-protocol gating"
condition. To make the headless run equivalent to the paper, add spec support
to the plugin config/preset first (gap 1 above).

### 4.5 DSH vs Pi differences to record in the results

- DSH's base prompt, tool inventory, and permission policy are not Pi's. Tool
  names differ (`glob`/`grep` instead of `find`/`ls`; `read`/`edit` with
  `file_path`, `old_string`/`new_string`, `apply_patch`, `bash`). The DSH
  adapter drops Pi's multi-hunk edit merge (DSH forbids rewriting tool
  arguments) and converts read widening into a post-result note. These
  differences are intentional and should be reported, not hidden.
- The DSH plugin leaves reasoning effort and base tool restriction to the DSH
  agent preset; the Pi profiles can set a thinking ceiling and enable discovery
  tools. For a fair comparison, document the preset and reasoning setting for
  every arm.
- Environment facts: the DSH plugin uses `systemPrompt.context` (one durable
  snapshot after history) and then disposes it after the first step; Pi sends
  a one-time custom message. Both are cache-conscious, not byte-identical.
- Profile capability filtering drops unsupported primitives (for example
  `fresh_context_subsession`), and only the two DeepSeek profiles are bundled.
- DSH's review role does not include the paper's harness-provided review stage
  unless your task prompt/skill supplies the equivalent orientation material.

## 5. Suggested next steps

1. Decide the benchmark scope: the public PG17 smoke test (`n = 1`), a new
   Spec Gym-style task set on your repositories, or asking the author for
   access to the withheld Spec Gym 2 package. Only the last can reproduce the
   exact published rows.
2. Close automation gaps 1–3 above (spec in config/preset, phase orchestration,
   DSH runner) and add token/cost extraction if cost is an endpoint.
3. Freeze the task set, model routes, reasoning settings, profiles, and runtime
   commit before running. Run at least three coding attempts (two review) per
   task/arm/route, interleaved; keep failures; score full tasks.
4. Report task-weighted rates with task-level paired intervals and exact tests
   following §1.5; compare within-harness deltas (DSH profiled − DSH baseline,
   Pi profiled − Pi baseline) and include the reference only as context.

## Source map

- Paper: [Workhorses: The Harness Fights Back for Low-Cost Coding Agents](https://pathguided.com/papers/workhorses-guiding-low-cost-coding-agents-DRAFT.pdf) — §3 method, §4 experimental setup, §5 results, Appendix B statistics, Appendix C rules, Appendix E public PG17 run.
- Report page: <https://pathguided.com/reports/workhorses>
- Upstream repository: <https://github.com/PathGuided/pi-modulator>
- Upstream Pi A/B runner and public PG17 example: [`scripts/ab.mjs`](../scripts/ab.mjs), [`examples/pg17-sysver/README.md`](../examples/pg17-sysver/README.md)
- DSH headless docs: installed DSH `packages/bundle/headless/README.md` (0.3.0-rc.4); CLI help in the DSH checkout's `docs/cli-help.md`.
- Plugin porting notes: [`plugin/docs/porting-notes.md`](../plugin/docs/porting-notes.md).
