# Modulator Rule Packs

Declarative rule packs bundled with Modulator (`@pathguided/modulator`). Every pack conforms to [`schema/rule-pack.schema.json`](../schema/rule-pack.schema.json), embeds its canonical SHA-256 `digest` computed by `computePackDigest`, and references only trusted detectors, transformations, and facts from the built-in registry.

## Layering and Precedence

Rules resolve across three layers from highest precedence to lowest:

1. **`team`** — repository-local rules (`.modulator/pack.json`) approved by exact repository path and SHA-256 digest.
2. **`stack`** — language, runtime, or framework rules under `packs/stack/<name>/pack.json`, [loaded automatically](../docs/cli-and-configuration.md#automatic-stack-packs) when the project's files match.
3. **`universal`** — default cross-language rules under `packs/universal/pack.json`.

Resolution rules:
- **Whole-rule override:** a higher-precedence rule with the same `id` replaces the lower-precedence rule.
- **No same-layer collisions:** two packs in the same layer cannot define the same rule `id`, even if a higher layer masks it.
- **Explicit disablement:** any higher-precedence pack or team config can disable a rule by ID via `disabled_rules` (for example, disabling `fresh-self-review` to avoid an extra review session).
- **Protected ceilings:** adapter safety checks and user spend/retry ceilings live outside overridable pack IDs.

## Bundled Packs

| Pack | Layer | Guide & Manifest | Purpose |
| --- | --- | --- | --- |
| `pathguided-universal` | `universal` | **[Guide](universal/README.md)** · [`pack.json`](universal/pack.json) | 22 cross-language defaults for `chat`, `build`, and `review`. |
| `pathguided-stack-typescript-node` | `stack` | **[Guide](stack/typescript-node/README.md)** · [`pack.json`](stack/typescript-node/pack.json) | TypeScript on Node.js typecheck enforcement and native ESM relative import recovery. |
| `pathguided-stack-elixir` | `stack` | **[Guide](stack/elixir/README.md)** · [`pack.json`](stack/elixir/pack.json) | Conservative starter pack for Elixir projects using Mix and ExUnit. |

## Role Gating (`chat` vs. `build` / `review`)

- **`chat`** receives only low-cost recovery and output-hygiene rules (`edit-mismatch`, `missing-path`, `recover-truncated-write`, `offload-large-output`, `shell-output-compact`, and workspace-root traversal safety). It never incurs start prompt bloat, heavy finish gates, `if_ignored` finish refusals, or isolated `Review` sessions.
- **`build`** adds workspace facts, time limits for shell commands, regression and diff-hygiene obligations, workhorse coding habits, stack verification checks, and gated isolated `Review` on finish.
- **`review`** runs in an isolated snapshot or worktree with review-focused start facts, caller tracing, live-probe nudges, and verdict consistency checks.

## Unresolved Checks and Self-Review

A rule with `if_ignored.refuse` holds a finish open. When the refusal limit is reached, the finish is accepted with the check still unresolved. By default an unresolved check also skips the automatic self-review, because the code may be broken or unverified. Set `"blocks_review": false` beside `refuse` when the check does not say that. Of the bundled rules, only `inspect-diff` does this: an unread diff is a reason to review.

## Model Exclusions

Rules tuned specifically for affordable workhorse habits (such as serial-call batching, shell-edit reminders, unread-diff prompts, review inspection nudges, and default isolated self-review) exclude high-cost frontier model families via `when.model.exclude` after router/provider prefix normalization. Universal ergonomics, safety, regression guards, and compiler/typecheck obligations apply across all models. Teams can override any rule's `when.model` condition at the `team` layer.

## Zero-Hint Policy

Bundled packs are authored from scratch as general software engineering standards:
- **No task or scenario checklists** tied to specific repositories or private evaluation suites.
- **No database-engine or domain-specific workarounds** leaked into universal or language-stack packs.
- **Data only:** packs contain no executable code, shell scripts, or custom regexes; every condition and rewrite executes through the audited detector and transform registry.
- **Verified digests:** every bundled `pack.json` carries its exact canonical `sha256:` digest, verified automatically by `test/pack-catalog.test.mjs`.
