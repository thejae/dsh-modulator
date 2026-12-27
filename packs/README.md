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

## Optional styles

[Opinion packs](opinion/README.md) let a user select build preferences such as functional JavaScript or test-first development. They use stack precedence and leave automatic stack detection active.

## Bundled Packs

Use the short name after `pathguided-stack-` to select a pack. [Automatic discovery](../docs/cli-and-configuration.md#automatic-stack-packs) can load several packs in a mixed project. Git and strict Flutter checks require explicit selection. File evidence, command results and outstanding verification then determine which individual rules can act.

For example, a Flutter binding edit can prompt a check of the generator input. A failed analysis that reports context use across an asynchronous gap calls for a different repair. Neither reminder requires analysis to pass before finishing. Choose `flutter-strict` as well if your team requires a local check and your host can enforce one.

| Pack | Layer | Guide & Manifest | Purpose |
| --- | --- | --- | --- |
| `pathguided-universal` | `universal` | **[Guide](universal/README.md)** · [`pack.json`](universal/pack.json) | 23 cross-language rules for `chat`, `build`, and `review`. `inspect-diff` and `verify-after-edit` are [off by default](universal/README.md#rules-that-are-off-by-default). |
| `pathguided-stack-angular` | `stack` | **[Guide](../docs/web-signals.md)** · [`pack.json`](stack/angular/pack.json) | Check component conventions and whether an import belongs to a standalone component or its module. |
| `pathguided-stack-convex` | `stack` | **[Guide](../docs/web-signals.md)** · [`pack.json`](stack/convex/pack.json) | Review local function registration and argument validation at a mutation boundary. |
| `pathguided-stack-django` | `stack` | **[Guide](../docs/schema-guidance.md)** · [`pack.json`](stack/django/pack.json) | Identify who writes migrations, flag destructive operations and handle conflicting leaves. |
| `pathguided-stack-docker-compose` | `stack` | **[Guide](../docs/tooling-guidance.md)** · [`pack.json`](stack/docker-compose/pack.json) | Choose the project and service, check port exposure and distinguish stopped services. |
| `pathguided-stack-elixir` | `stack` | **[Guide](stack/elixir/README.md)** · [`pack.json`](stack/elixir/pack.json) | Choose Mix and ExUnit scope, check compile and test results, and recover from dependency or path errors. |
| `pathguided-stack-expo` | `stack` | **[Guide](../docs/behavior-context.md)** · [`pack.json`](stack/expo/pack.json) | Confirm SDK compatibility, native dependency changes and reported version mismatches. |
| `pathguided-stack-flutter` | `stack` | **[Guide](../docs/mobile-signals.md)** · [`pack.json`](stack/flutter/pack.json) | Check the package SDK, generated bindings and widget context across asynchronous gaps. |
| `pathguided-stack-flutter-strict` | `stack` | **[Guide](stack/flutter-strict/README.md)** · [`pack.json`](stack/flutter-strict/pack.json) | Opt in to a current passing check for every changed Flutter package. |
| `pathguided-stack-git` | `stack` | **[Guide](stack/git/README.md)** · [`pack.json`](stack/git/pack.json) | Opt in to warnings about overlapping edits, staging, conflicts, cleanup, history and rejected pushes. |
| `pathguided-stack-go` | `stack` | **[Guide](stack/go/README.md)** · [`pack.json`](stack/go/pack.json) | Verify the edited module, identify generator ownership and review module drift. |
| `pathguided-stack-gradle` | `stack` | **[Guide](../docs/build-tool-signals.md)** · [`pack.json`](stack/gradle/pack.json) | Check the approved wrapper and task, then verify checksums when changing the archive. |
| `pathguided-stack-jetpack-compose` | `stack` | **[Guide](../docs/mobile-signals.md)** · [`pack.json`](stack/jetpack-compose/pack.json) | Check resolved UI APIs and state that may reset on recomposition. |
| `pathguided-stack-nextjs` | `stack` | **[Guide](../docs/behavior-context.md)** · [`pack.json`](stack/nextjs/pack.json) | Check version-specific APIs and client and server boundaries, including build failures. |
| `pathguided-stack-openapi` | `stack` | **[Guide](../docs/openapi-signals.md)** · [`pack.json`](stack/openapi/pack.json) | Distinguish edits to a generated binding from changes to the client generator input. |
| `pathguided-stack-pnpm` | `stack` | **[Guide](../docs/tooling-guidance.md)** · [`pack.json`](stack/pnpm/pack.json) | Scope dependency changes, catch manager switches and recover from root or frozen-lock errors. |
| `pathguided-stack-prisma` | `stack` | **[Guide](../docs/stack-signals.md)** · [`pack.json`](stack/prisma/pack.json) | Review client generation, direct output edits, partial migrations and shadow database failures. |
| `pathguided-stack-python-mypy` | `stack` | **[Guide](stack/python-mypy/README.md)** · [`pack.json`](stack/python-mypy/pack.json) | Verify the current type check and diagnose imports without usable type information. |
| `pathguided-stack-python-pytest` | `stack` | **[Guide](stack/python-pytest/README.md)** · [`pack.json`](stack/python-pytest/pack.json) | Require a passing pytest run and investigate empty test selection. |
| `pathguided-stack-rails` | `stack` | **[Guide](../docs/schema-guidance.md)** · [`pack.json`](stack/rails/pack.json) | Review migrations, direct snapshot changes, destructive edits, pending tests and irreversible rollback. |
| `pathguided-stack-react` | `stack` | **[Guide](../docs/web-signals.md)** · [`pack.json`](stack/react/pack.json) | Review hook usage, conditional calls and asynchronous effects. |
| `pathguided-stack-ruff` | `stack` | **[Guide](../docs/build-tool-signals.md)** · [`pack.json`](stack/ruff/pack.json) | Check automatic write settings and protect public imports in package initializers. |
| `pathguided-stack-rust` | `stack` | **[Guide](stack/rust/README.md)** · [`pack.json`](stack/rust/pack.json) | Verify the Cargo workspace, review panic paths and resolve lockfile drift. |
| `pathguided-stack-swiftui` | `stack` | **[Guide](../docs/mobile-signals.md)** · [`pack.json`](stack/swiftui/pack.json) | Check API availability and who owns an observed view model. |
| `pathguided-stack-tailwind` | `stack` | **[Guide](stack/tailwind/README.md)** · [`pack.json`](stack/tailwind/pack.json) | Match the active CLI input, utility generation and configuration changes to the installed major version. |
| `pathguided-stack-terraform` | `stack` | **[Guide](../docs/tooling-guidance.md)** · [`pack.json`](stack/terraform/pack.json) | Review plans and resource moves, distinguish stale plans from state locks and preserve approval boundaries. |
| `pathguided-stack-typescript-node` | `stack` | **[Guide](stack/typescript-node/README.md)** · [`pack.json`](stack/typescript-node/pack.json) | Verify the project typecheck, review type escapes and correct Node ESM import extensions. |
| `pathguided-stack-uv` | `stack` | **[Guide](../docs/tooling-guidance.md)** · [`pack.json`](stack/uv/pack.json) | Choose the owning environment, review lockfile edits and diagnose stale locks. |
| `pathguided-stack-valdi` | `stack` | **[Guide](../docs/web-signals.md)** · [`pack.json`](stack/valdi/pack.json) | Follow the local render lifecycle and catch React hook calls introduced in Valdi components. |
| `pathguided-stack-vue` | `stack` | **[Guide](../docs/web-signals.md)** · [`pack.json`](stack/vue/pack.json) | Preserve reactive props and review new mutations of parent-owned values. |

Follow a rule from the [file operation](../docs/stack-explain.md) to the [failed command](../docs/stack-diagnostics.md) or [language diagnostic](../docs/language-diagnostics.md). For checks that can block completion, see [project boundaries and current evidence](../docs/project-checks.md).

### Optional Git guidance

Select [`git`](stack/git/pack.json) explicitly, for example with `MODULATOR_STACK=go,git`. Include the other stacks you want because an explicit selection replaces automatic detection. Simply working in a Git checkout leaves this pack off.

The [Git guide](stack/git/README.md) covers unresolved conflicts, mixed staged and unstaged work, changes present at build start, cleanup previews and rejected pushes. Each reminder uses evidence from a particular command result. The pack runs no commands and leaves decisions about ownership, integration and authorization to the user and project.

## Role Gating (`chat` vs. `build` / `review`)

- **`chat`** receives only low-cost recovery and output-hygiene rules (`edit-mismatch`, `missing-path`, `recover-truncated-write`, `offload-large-output`, `shell-output-compact`, and workspace-root traversal safety). It never incurs start prompt bloat, heavy finish gates, `if_ignored` finish refusals, or isolated `Review` sessions.
- **`build`** adds workspace facts, time limits for shell commands, regression and diff-hygiene obligations, workhorse coding habits, stack verification checks, and gated isolated `Review` on finish.
- **`review`** runs in an isolated snapshot or worktree with review-focused start facts, caller tracing, live-probe nudges, and verdict consistency checks.

## Path Conditions

Write the patterns in `when.path` relative to the folder where the agent session runs, normally the repository root: `src/billing/**`. They also match when the agent names a file in that folder by its absolute path.

- A pattern that contains the absolute path of that folder does not match its files. Remove that part of the pattern.
- A file behind a link has two paths in the project: with `src/linked` pointing to `shared`, both `src/linked/**` and `shared/**` match `src/linked/a.js`. If the link points outside the folder, only its name matches.
- `src/billing/**` never matches a file outside the folder. A pattern that starts with `**/` can.

## Unresolved Checks and Self-Review

A rule with `if_ignored.refuse` holds a finish open. When the refusal limit is reached, the finish is accepted with the check still unresolved. By default an unresolved check also skips the automatic self-review, because the code may be broken or unverified. Set `"blocks_review": false` beside `refuse` when the check does not say that. Of the bundled rules, only `inspect-diff` (off by default) does this: an unread diff is a reason to review.

In Pi, a finish that ends this way warns the user once with "Incomplete verification", the open checks and the limit that stopped the refusals: the refusal limit, the spending limit or the time limit. Without a UI, as in `--print` and JSON modes, the warning goes to stderr. There is no warning when every open check sets `"blocks_review": false`. Pi's exit code does not change. DSH gives the same warning [on stderr](../docs/adapters/dsh-adapter.md#unresolved-checks).

Tag a rule `verification` when it holds the finish until a check passes. `verify-after-edit` then adds no second request to run one.

A rule's own `limit` also ends its refusals, without a warning, because its author chose that number. [Unresolved checks in Pi](../docs/cli-and-configuration.md#unresolved-checks-in-pi) describes how scripts can read the open checks.

## Require a Command After Editing Files

A team pack can hold a finish until a command has passed on the current content of the files it names. Use `files_edited` as `when.detector` and `command_passed_for_head` as `expect.detector`. No bundled pack requires the `test` script of a Node project, because such a script can be slow, need services or already fail. This complete pack asks for it after a change to the code or its tests:

```json
{
  "schema_version": "pathguided-modulator-rule-pack/v2",
  "pack_id": "my-team-checks",
  "layer": "team",
  "version": "0.1.0",
  "owner": "my-team",
  "description": "Checks that must pass before a build finishes.",
  "rules": [
    {
      "id": "test-before-finish",
      "pack": "team",
      "description": "Require the test suite to pass on the current code.",
      "when": {
        "event": "tool_result",
        "role": "build",
        "detector": "files_edited",
        "params": {
          "globs": ["src/**", "test/**", "package.json"],
          "exclude_globs": ["**/*.md"]
        }
      },
      "do": {
        "tell": "When your edits are done, run `npm test` and fix what fails."
      },
      "expect": {
        "detector": "command_passed_for_head",
        "params": { "command_patterns": ["npm test", "npm run test"] },
        "within_turns": 10
      },
      "if_ignored": {
        "refuse": "The code changed after the last passing `npm test`. Run it by itself, without a pipe, and fix what fails."
      },
      "limit": { "per_session": 1 },
      "tags": ["team", "verification"]
    }
  ]
}
```

Save it as `.modulator/pack.json`, then stamp, validate and approve it:

```sh
modulator rule digest .modulator/pack.json --write
modulator rule validate .modulator/pack.json
modulator trust approve --pack-id my-team-checks
```

**Files.** `globs` and `exclude_globs` are relative to the repository root. `*` matches within one folder and `**` across folders. Braces, `?`, `!` and absolute paths are errors.

- Modulator compares file content, so changes made by a shell command, deletions and renames count too. A commit changes nothing, and undoing the edits closes the check.
- Files that Git ignores are not seen. Neither is anything inside `node_modules`.
- Each rule may cover at most 4,000 files and 16 MiB. Above that its check is off. Modulator reads all of the files after each edit and shell command, so name only those that the command checks. In a repository with 20,000 files, a rule for 2,000 of them added about 0.2 seconds each time.

**Commands.** The latest run of a command in `command_patterns` on the current content decides, except after a failure of tests on that content. Then a known build or lint, and a `go test` or `cargo test` run for a selection of tests, no longer count. Modulator does not recognise selections of other test runners, so leave them out of the patterns. A later edit of a matching file, a failed rerun, or a check that was still running during an edit leaves the check open.

- A pattern matches the whole command. `npm test` does not accept `npm test -- one.test.js`, but `npm test*` does. A slash at the end of an argument is ignored, so `pytest tests` also accepts `pytest tests/`. Use `exclude_command_patterns` for options that check nothing, such as `* --collect-only*`. `--help` and `--version` never count.
- `cd <folder> &&`, `timeout`, `env` and variables before the command are ignored. Name wrappers such as `make test` as patterns of their own. Pytest needs no such patterns: `pytest` also accepts `python -m pytest`, a path such as `.venv/bin/pytest`, and `uv run`, `poetry run`, `pdm run` or `pipenv run`, unless an option selects another project, such as `uv run --directory api pytest`. An exclude pattern for `pytest` applies to all of these too. A pattern that names a launcher, such as `uv run pytest`, accepts only that launcher. If pytest is not on `PATH`, also name the program that the project uses, such as `uv run pytest` or `.venv/bin/pytest`. Otherwise the check stays off until one of the commands has worked.
- Exit code 0 must come from the command. `npm test || true`, `npm test; echo done`, a background job and a command inside `$(...)` do not count. A pipe such as `npm test | tail` counts only with `set -o pipefail`, or when Modulator can read the test runner's own totals.
- In a monorepo, give each package its own rule with its own `globs`, and set `directory` (such as `"services/api"`) if the command must run in that folder. Set `project_files` (such as `["go.mod"]`) if it must run in any folder that holds one of these files.
- One passing command is enough. If two commands must both pass, write two rules.

**When the check is off.** The check does not hold the finish or skip the self-review when the files exceed the limit, when none of the commands is installed, or when the command could not start or found no tests. It is recorded as unknown and never as passed. In Pi, `/modulator status` gives the reason.

**Where it works.** Pi, DSH, OpenCode from 2.6.7 and the headless harness. In DSH, an agent and its subagents in the same folder share the result, and a check that a subagent leaves open moves to its parent. Earlier OpenCode versions cannot refuse a finish, so they reject a team pack with such a rule.

## Model Exclusions

Rules tuned specifically for affordable workhorse habits (such as serial-call batching, shell-edit reminders, review inspection nudges, and default isolated self-review) exclude high-cost frontier models via `"model": { "exclude_group": "frontier" }` in `when`, after router/provider prefix normalization. Universal ergonomics, safety, regression guards, and compiler/typecheck obligations apply across all models. Teams can override any rule's `when.model` condition at the `team` layer.

`frontier` is the only model group. The [universal guide](universal/README.md#workhorse-habit-rules-frontier-models-excluded-by-default) lists its models. The list is part of Modulator, not of the pack, so a team rule that uses the group follows the installed Modulator version without a new digest or approval. To fix the list in your pack instead, write the patterns in `when.model.exclude`. You can use both fields in one rule. Earlier Modulator versions reject a pack that contains `exclude_group`.

## Zero-Hint Policy

Bundled packs are authored from scratch as general software engineering standards:
- **No task or scenario checklists** tied to specific repositories or private evaluation suites.
- **No database-engine or domain-specific workarounds** leaked into universal or language-stack packs.
- **Data only:** packs contain no executable code, shell scripts, or custom regexes; every condition and rewrite executes through the audited detector and transform registry.
- **Verified digests:** every bundled `pack.json` carries its exact canonical `sha256:` digest, verified automatically by `test/pack-catalog.test.mjs`.
