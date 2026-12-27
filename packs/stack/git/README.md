# Git guidance

Enable the Git pack when an agent shares a checkout or publishes changes. From the checkout root, inspect the selected rules with `modulator explain --stack git`. For an actual build, set `MODULATOR_STACK=git` before starting the host. Include any other desired stacks in that list, such as `MODULATOR_STACK=go,git`. Explicit selection replaces automatic discovery. A Git checkout alone leaves this pack off.

Each rule can append **one reminder per build session** to a shell result. Normal delivery limits apply. The pack runs no commands, rewrites no input, and never blocks a command or completion. It adds no paths or shell output to the reminder. Disable an individual rule by ID with `MODULATOR_DISABLE_RULES`, for example `MODULATOR_DISABLE_RULES=git-history,git-stage-review`.

## Decisions after status

A successful short status selects at most one reminder. Unmerged paths take priority over a mixed index, followed by ordinary changes.

| Rule | Evidence and timing | What the agent can still prevent |
| --- | --- | --- |
| `git-unmerged` | A status row has `DD`, `AU`, `UD`, `UA`, `DU`, `AA` or `UU`, or a porcelain v2 unmerged record. | Taking one side wholesale can drop a contributor's changes. Identify the operation, inspect both sides, resolve each path and check again before continuing. In a rebase, “ours” is the rebased history so far and “theirs” is the commit being replayed. |
| `git-mixed-index` | Both staged and unstaged work are visible. An untracked path also counts on the unstaged side. | `MM` can mean someone deliberately staged just part of a file. Compare `git diff --cached` and `git diff` before touching that selection. Check untracked paths separately. A broad add or reset can destroy the staging boundary. |
| `git-history` | Other tracked changes or untracked paths are visible. | Record which changes already exist before editing, staging or cleaning up. A later diff may no longer distinguish those hunks from the agent's own work. Status cannot establish ownership or permission to discard anything. |

Supported forms are standalone `git status` with one of `--short`, `-s`, `-sb`, `-bs`, `--porcelain`, `--porcelain=v1` or `--porcelain=v2`. A clean branch header, ignored paths alone, long prose and unsupported output formats stay quiet. A status after an edit describes the current tree, so earlier evidence may be needed to identify pre-existing work.

## Decisions after other commands

### Review a broad add before committing

`git-stage-review` follows a successful `git add -A` or `git add --all` when the build began with uncommitted paths. An unintended file, deletion or staged hunk can still be caught by reviewing `git diff --cached` before committing. Check the intended selection before altering the index again. The earlier snapshot records file names, so it cannot reconstruct a partially staged file or prove a particular hunk was included.

The build start must be among the last 24 events. The detector compares the initial and latest available Git observations, looking for a common changed or untracked path on the same observed branch and revision. It checks at most 256 entries from each list per snapshot. A session with only the initial observation can still qualify. A role change, an intervening command outside a small set of status and diff inspections, or a missing baseline makes it stay quiet. A path-limited add gets no such reminder.

### Check a cleanup preview before deleting

`git-clean-preview` follows a successful `git clean -nd` or similar dry run listing at least one `Would remove` target. Git may have no recoverable copy of an ignored directory or untracked file. Compare the preview with the authorized scope, preserve uncertain targets, and preview any revised selection. The pack cannot stop a deletion that skipped the preview.

The rule accepts `--dry-run` or `-n` with optional short flags `d`, `f`, `x` or `X`. It skips interactive cleanup, path arguments and empty previews.

### Diagnose a rejected push before retrying

`git-push-rejected` requires a failed push and a ref status marked `[rejected]` with `fetch first` or `non-fast-forward`. A blind force-push could lose remote work. Verify the destination and any refs that did succeed. If authorized, fetch and compare both histories. The project decides how to integrate them and whether rewriting is ever permitted.

The detector recognizes plain pushes, simple remote and ref names, `-u`, `--set-upstream` and `--porcelain`. Authentication failures, hook rejections, stale leases, dry runs and advice that merely mentions divergence stay quiet.

## Evidence limits

These rules rely on the host's command and bounded result excerpt. They skip chained commands, shell expansions, wrappers, unsupported flags, cancelled or timed-out calls, and results marked truncated or redacted. Color, localization or host-specific formatting can hide a match. Session history omits earlier shell output. The staging rule uses existing Git observations and never reruns status.

The [behavior study](../../../research/behavior/README.md) found conflicting local preferences about branch switching and rewriting history. A common decision point can merit a reminder even when teams disagree on the right command. The tests exercise delivery and nearby cases that should remain silent. Whether these reminders reduce lost work in practice still needs measurement.
