# Modulator

Modulator applies a declarative workspace-discipline profile to one DSH agent.
It is a DSH-native port of the `pi-modulator` engine: the engine, profiles,
schema, and skills stay vendored and unchanged, while this bundle owns the DSH
adapter.

## What it does

- Runs habit guards for the active role: batching reminders, missing-path
  inventory, edit-anchor excerpts, shell-patching notices, parallel batching
  tips, and pre-commit hygiene checks.
- Provides build and review task contracts: Turn-0 rules, a one-time
  environment fact sheet, a pre-edit Requirements-to-Test Matrix gate, Done-Done
  certification gates, and review verdict gates.
- Registers the contract tools only for the role that needs them:
  `modulator_artifact` (`matrix`, `plan`, `certification`),
  `modulator_complete_build`, and `modulator_complete_review`. Accepted
  completions conclude the turn; refused completions return a normal failed
  tool result to the model.
- Nudges build/review agents that try to settle without completing their task,
  once, through `agent.steer()`.
- Registers the three bundled skills (`modulator-spec`, `modulator-build`,
  `modulator-review`) in the DSH skill catalog.

All state is per agent. Multiple agents and subagents can run different roles,
profiles, and specs concurrently without sharing engine state.

## Usage

Open **Plugins** and install the `plugin/` directory, or add its bundle patch
to a profile. The default row inserts plugin id `modulator` with
`profileSource: deepseek-official-v2`, `role: ambient`, and `shadow: false`.

Use the `/modulator` command from an agent session:

- `/modulator status` — show role, active state, model, profile (with SHA-256
  and model match), spec, engine counters, and adapter telemetry.
- `/modulator load <profile-id|path|https-url> [sha256]` — load or reload a
  profile for this agent, optionally pinning its SHA-256.
- `/modulator spec <path>` — attach a compatible `spec.md` (or clear it with no
  path).
- `/modulator build [spec]` — switch to build role and optionally attach a spec.
- `/modulator review [spec]` — switch to review role and optionally attach a
  spec.
- `/modulator ambient` — switch to ambient (habit guards, no task contract).
- `/modulator off` — disable modulation for this agent.

The role is selected by these commands, not by Pi's `/skill:modulator-*`
syntax. The bundled skills are still available from the DSH skill catalog for
their instructions.

## Configuration

Bundle `config` fields:

- `profileSource` — bundled profile id (`deepseek-official-v2`,
  `deepseek-isoquant-v2`), local file path, or https URL; `off` disables the
  profile. Default `deepseek-official-v2`.
- `profileSha256` — optional 64-character hex pin (`sha256:` prefix accepted).
- `shadow` — boolean; reports would-have-fired telemetry without injecting
  blocks, notes, or prompt context.
- `role` — default role for new agents: `ambient` (default), `build`, `review`,
  or `off`.
- `offline` — boolean; use only the loader's cached remote profile.

Invalid config fails at activation. Invalid profiles, unknown ids, and SHA-256
mismatches fail closed: that agent gets no modulation until a valid profile is
loaded. Secret values and credentials are not read by this plugin.

## Behavior and limitations

- Modulation is active only when the agent's current model matches the loaded
  profile (DSH `deepseek-official` and `deepseek-account` routes map to the
  profile's `deepseek` provider, with `deepseek-flash` matching
  `deepseek/deepseek-flash`) and the role is not `off`.
- Thinking level and the base tool set are owned by the DSH agent preset, not
  by this plugin. Pi's overlapping-edit argument merge is intentionally dropped
  because DSH forbids argument rewriting; small-file read widening is delivered
  as a post-result note instead.
- Use a DSH agent preset to choose the reasoning effort (for example `max`) and
  base file tools that build and review agents should keep; the plugin only
  adds its role-specific contract tools on top of that preset.
- The plugin never asks the user a question and never appends custom session
  events. Denials are ordinary failed tool results for the model.
- Telemetry is in memory per agent and resets with the plugin/agent lifetime.

## Verification

Verified with adapter tests against a minimal fake DSH context and with the
vendored engine test suite. Real-harness installation and visual preview were
not performed in the implementation environment.
