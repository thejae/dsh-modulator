# Universal Pack (`pathguided-universal`)

Default cross-language rule pack for Modulator ([`packs/universal/pack.json`](pack.json)).

## Rule Overview

Each rule lists the roles it runs in. Sessions start in `chat`, so rules marked only `build` or `review` stay off until you [select that role](../../README.md#roles-and-model-billing).

On Windows, rules treat Pi's `powershell` tool and DeepSeek Harness's `pwsh` tool as `bash`, so a team rule names only `bash` to match them. Use `/` in command patterns for PowerShell paths. Both adapters record readable PowerShell commands with that separator. A check run through PowerShell counts as passed only when PowerShell and `bash` read the command the same way. Otherwise Modulator records no result and sets no time limit. This applies to commands with variables, script blocks, backticks, the call operator `&`, or cmdlets such as `Set-Location` and `Start-Process`. For example, run `npx tsc --noEmit` alone instead of `npx tsc --noEmit; exit $LASTEXITCODE`. For Mix, run `mix.bat`: PowerShell runs plain `mix` as Elixir's `mix.ps1`, which reports success when Mix fails, so its success does not count.

### Chat-Safe Ergonomics & Safety
- `block-root-traversal` (`tool_call`, `chat`/`build`/`review`) — refuses broad `find`, `ls`, and `grep` lookups such as `/`, `~`, or `..`. The adapter enforces checkout boundaries independently.
- `edit-mismatch` (`tool_result`, `chat`/`build`) — supplies a bounded current file excerpt (`{current}`) when an `edit` fails to match.
- `missing-path` (`tool_result`, `chat`/`build`/`review`) — supplies nearby directory entries (`{nearby}`) when a path is missing.
- `recover-truncated-write` (`tool_result`, `chat`/`build`) — flags a written `.json` file that is cut off or does not parse (`{file}`, `{parse_error}`). A file that is complete apart from comments, trailing commas or a byte order mark is not flagged.
- `offload-large-output` (`tool_result`, `chat`/`build`/`review`) — requests external storage via `store_and_reference` when output reaches 16 KiB or 300 lines. The adapter must save the full output before replacing it with a reference. In Pi, `read` can open the files stored for the current session although they are outside the checkout, and what it returns from them is not stored again.
- `shell-output-compact` (`tool_result`, `chat`/`build`/`review`) — compacts `bash` output over 8 KiB or 120 lines via `compact_output`, prioritizing diagnostics and the exit code. If both output rules match, offload takes precedence.

### Build & Review Context and Verification
- `environment-facts` (`start`, `build`/`review`) — injects adapter-captured `{facts}` into the static start prefix.
- `review-brief` (`start`, `review`) — injects `{review_brief}` into the static start prefix of isolated review sessions.
- `limit-root-search-time` (`tool_call`, `build`) — stops a search of the whole disk (`find /`) after 2 minutes when the command has no time limit.
- `limit-test-time` (`tool_call`, `build`) — stops tests, lint, type checks and inline scripts after 10 minutes when the command has no time limit. See [Time limits for commands](#time-limits-for-commands).
- `limit-command-time` (`tool_call`, `build`) — stops other commands after 30 minutes when they have no time limit.
- `green-checkpoint` (`tool_result`, `build`) — guards against finishing with unresolved regressions (`{regressed}`) in checks that passed earlier. `timeout`, `time`, `env` and output pipes do not make a run a different check.
- `diff-hygiene` (`tool_result`, `build`) — guards against finishing with unresolved working-tree hygiene issues (`{problems}`).
- `escalate-advisory` (`finish`, `review`, `pass`) — refuses a passing verdict when a substantive defect is marked advisory.

### Workhorse Habit Rules (Frontier Models Excluded by Default)
Excluded by default on `claude-opus-*`, `claude-sonnet-*`, `claude-fable-*`, `claude-mythos-*`, `gpt-5*`, `gpt-6*`, `gpt-*-latest`, `o3*`, `o4*`, `gemini-2.5-pro*`, `gemini-3*-pro*`, `gemini-pro-latest`, `gemini-*argon*`, `gemini-*carbon*`, and `gemini-*neon*`:
- `use-edit-tools` (`tool_result`, `build`) — reminds to use native `edit`/`write` instead of shell rewrites.
- `batch-calls` (`tool_result`, `build`/`review`) — reminds to batch independent calls after a 4-turn single-call streak.
- `inspect-diff` (`tool_result`, `build`) — reminds to read diffs of 40+ lines after passing tests. A run piped into `tail`, `tee` or `cat` counts as passing only when the test runner's totals are visible; other filters, such as `grep` and `head`, leave a pass unknown. Any `git diff` command that prints patches counts, alone or combined with others, once every changed tracked file has been shown at its current content; `--stat` and `--name-only` do not. Git leaves untracked files out, so a diff read also covers the new files present at that moment. A later edit to any changed file needs another read. Ignoring the reminder does not prevent the self-review.
- `trace-callers` (`tool_result`, `review`) — prompts reviewers to inspect callers and producers outside the diff.
- `review-live-probe` (`tool_result`, `review`) — prompts reviewers to run a live command or boundary probe. In Pi, it does not run in a session without a shell tool, such as the isolated `fresh-self-review` session.
- `triage-findings` (`finish`, `review`, `needs-fix`) — asks reviewers to deduplicate large sets of blocking findings.
- `trace-test-flaw` (`finish`, `review`, `needs-fix`) — requires tracing production code when findings cite only test files.
- `fresh-self-review` (`finish`, `build`) — launches an isolated same-model `Review` pass when the current changes have not been reviewed. In Pi, this includes commits made since the session started or switched to `build`; committing reviewed changes does not make them due again. If HEAD also moved to other history after those commits, for example by a merge or rebase, their diff would include other work. Pi then reviews only uncommitted changes and tells you that the commits were not reviewed. Resuming a session or reloading its stacks starts this tracking again. In Pi, the reviewer receives the attached spec, the user's messages, and the builder's report marked as not verified. An unresolved `green-checkpoint`, `diff-hygiene` or stack check prevents it. Pi tells you when a due review was skipped and why, unless you turned reviews off. After a `needs-fix` verdict the builder must change the code or reject each remaining blocking finding by quoting a conflicting requirement or citing source code that disproves the finding. Pi shows the user each rejection and marks factual conclusions as unverified. If a finding is neither fixed nor rejected, the build is refused once more and then stops without being accepted. Pi does not review the repair, so any change to the code counts as a fix; committing it unchanged does not.

## Time limits for commands

Pi's `bash` tool has no default time limit, so one command that never ends can block a session. In `build`, three rules set the tool's `timeout` when the model did not:

| Rule | Commands | Limit |
| --- | --- | --- |
| `limit-root-search-time` | `find` with `/` as a starting folder, also in a pipeline, after other quick commands, or in `$(...)` | 120 seconds |
| `limit-test-time` | Tests, lint, type checks, and inline scripts: `node -e`, `python -c`, or code sent to an interpreter through a heredoc or pipe | 600 seconds |
| `limit-command-time` | Everything else, such as installs, builds and servers in the foreground | 1800 seconds |

At the limit, Pi stops the command and gives the model the output so far, followed by `Command timed out after 600 seconds`. A stopped test run counts as neither a pass nor a regression.

A stopped search can lose matches. `find`, `head` and `grep` hold back short output until they have more or finish, and Pi cannot show what they had not written yet. After `find / -name tsc | head -10`, the model may therefore see only that the command timed out.

These commands get no limit:

- **Commands with their own limit.** The rules keep any `timeout` that the model passes, and commands that already use `timeout`. A test runner option such as `--test-timeout` does not count, because it does not stop a hanging process.
- **Commands with a background process** (`npm run dev &`). At a limit, Pi stops the whole process group, including a server that should keep running. A command such as `npm run dev & npm test` can therefore still hang.
- **Database migrations and rollbacks,** because stopping one part-way can leave the database half changed. They are recognized by name in the command and in the package scripts it runs, for example `migrate`, `rollback`, `migration:run` or `alembic`. Pi cannot detect database changes inside arbitrary programs.
- **Package scripts Pi cannot inspect,** because these could hide a migration or a longer limit. These include workspace selections, scripts outside the checkout, package commands inside `$(...)` or parentheses, nested scripts with unsupported shell syntax or too many levels of indirection, and commands started through `cmd /c` or PowerShell (`pwsh -Command`). `cd app; npm test`, or `cd app` on its own line before `npm test`, gets no limit either, because `npm` runs in a different folder if `cd` fails; `cd app && npm test` gets one.

A limit covers the whole command: `npm run build && npm test` gets 10 minutes in total. A test command that the rules cannot read, for example one that writes its output to a file, gets 30 minutes. A command with `find /` gets 2 minutes only if the rest is known to be quick, such as `cd`, `head`, `grep` or `node --version`. In `find / -name tsc; npm test`, the tests keep their 10 minutes, and a build or an unknown program keeps its 30 minutes. Searches in other folders, such as `find /usr` or `find ~`, also get 30 minutes.

These rules are off in `dsh`, OpenCode and `modulator-harness`, which stop commands after 2 minutes by default.

If your suite needs longer, replace the rule in `.modulator/pack.json`. For `limit-command-time`, use the same rule with that ID and the detector `command_unlimited`; for `limit-root-search-time`, the detector is `root_search_unlimited`.

```json
{
  "schema_version": "pathguided-modulator-rule-pack/v2",
  "pack_id": "my-team",
  "layer": "team",
  "version": "1.0.0",
  "owner": "my-team",
  "rules": [
    {
      "id": "limit-test-time",
      "pack": "team",
      "when": { "event": "tool_call", "role": "build", "tool": ["bash"], "detector": "test_run_unlimited" },
      "do": { "change": { "transform": "limit_command_time", "params": { "seconds": 3600 } } }
    }
  ]
}
```

Then stamp the digest, approve the pack, and check that `explain` lists your pack as the source of the rule:

```sh
modulator rule digest .modulator/pack.json --write
modulator rule validate .modulator/pack.json
modulator trust approve --pack-id my-team --repo .
modulator explain --repo .
```

To turn a limit off, add its ID, for example `"limit-test-time"`, to `disabled_rules` in `.modulator/config.json`, or set `MODULATOR_DISABLE_RULES`.
