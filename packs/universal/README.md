# Universal Pack (`pathguided-universal`)

Default cross-language rule pack for Modulator ([`packs/universal/pack.json`](pack.json)).

## Rule Overview

Each rule lists the roles it runs in. Sessions start in `chat`, so rules marked only `build` or `review` stay off until you [select that role](../../README.md#roles-and-model-billing).

On Windows, rules treat Pi's `powershell` tool and DeepSeek Harness's `pwsh` tool as `bash`, so a team rule names only `bash` to match them. Use `/` in command patterns for PowerShell paths. Both adapters record readable PowerShell commands with that separator. A check run through PowerShell counts as passed only when PowerShell and `bash` read the command the same way. Otherwise Modulator records no result and sets no time limit. This applies to commands with variables, script blocks, backticks, the call operator `&`, or cmdlets such as `Set-Location` and `Start-Process`. For example, run `npx tsc --noEmit` alone instead of `npx tsc --noEmit; exit $LASTEXITCODE`. For Mix, run `mix.bat`: PowerShell runs plain `mix` as Elixir's `mix.ps1`, which reports success when Mix fails, so its success does not count.

### Chat-Safe Ergonomics & Safety
- `block-root-traversal` (`tool_call`, `chat`/`build`/`review`) — refuses broad `find`, `ls`, and `grep` lookups such as `/`, `~`, or `..`. It does not apply to `bash`. Pi does not enable its `find`, `ls` and `grep` tools by default, so the rule has nothing to refuse there unless you turn them on. The adapter enforces checkout boundaries independently.
- `edit-mismatch` (`tool_result`, `chat`/`build`) — when an `edit` fails to match, supplies the current numbered lines around the place it was aimed at (`{current}`, up to 2 KiB). A file that fits is shown whole. If the target text has no clear match, or matches several places equally, the message says so and suggests a search or read instead.
- `missing-path` (`tool_result`, `chat`/`build`/`review`) — supplies nearby directory entries (`{nearby}`) when a path is missing.
- `recover-truncated-write` (`tool_result`, `chat`/`build`) — flags a written file that is cut off (`{file}`, `{parse_error}`, `{repair}`).
  - `.json`: the file does not parse. A file that is complete apart from comments, trailing commas or a byte order mark is not flagged.
  - JavaScript (`.js`, `.mjs`, `.cjs`), TypeScript (`.ts`, `.mts`, `.cts`), Python, Go, Rust and Elixir: the file ends inside a bracket, block, string or comment, or a Python file ends in a statement such as `def run():`. Modulator reads the text without running it and names the line where the open part starts. It says nothing when the cut falls between complete statements, when it cannot read the text with confidence (for example JSX in a `.js` file), when the file is over 256 KiB, or when the file no longer matches what was written. Other syntax errors are not reported. `.jsx`, `.tsx`, CSS, YAML and TOML files are not checked.
  - A later `write` or `edit` that completes the same source file counts as following the message. For `.json`, only a `write` does.
- `offload-large-output` (`tool_result`, `chat`/`build`/`review`, `bash`/`grep`/`find`/`ls`) — requests external storage via `store_and_reference` when shell or search output reaches 16 KiB or 300 lines. Explicit `read` calls are excluded so source files are returned intact up to the host's own read limit. The adapter must save the full output before replacing it with a reference. In Pi, `read` can open the files stored for the current session although they are outside the checkout, and what it returns from them is not stored again.
- `shell-output-compact` (`tool_result`, `chat`/`build`/`review`) — compacts `bash` output over 8 KiB or 120 lines via `compact_output`, prioritizing diagnostics and the exit code. If both output rules match, offload takes precedence. In a review, `git diff` and `git show` output is not compacted, because the reviewer needs the whole change; offload still applies to it.

### Build & Review Context and Verification
- `environment-facts` (`start`, `build`/`review`) — injects adapter-captured `{facts}` into the static start prefix: the Node.js version when available, the Git branch and whether it has uncommitted changes and, in Pi, `dsh` and OpenCode, the [checks that the project's files show](../../docs/cli-and-configuration.md#project-checks-at-start). In Pi, after a [role switch](../../docs/cli-and-configuration.md#start-rules-after-a-role-switch), it sends them in a message instead.
- `review-brief` (`start`, `review`) — tells the reviewer which files changed, how to see the full diff, and whether a spec is attached. Pi sends this [review brief](../../docs/cli-and-configuration.md#review-brief) in a message when you start a review. The rule sends nothing in the isolated reviewer of a `build`, or on `dsh` and OpenCode, which do not supply `{review_brief}`.
- `limit-root-search-time` (`tool_call`, `build`) — stops a search of the whole disk (`find /`) after 2 minutes when the command has no time limit.
- `limit-test-time` (`tool_call`, `build`) — stops tests, lint, type checks and inline scripts after 10 minutes when the command has no time limit. See [Time limits for commands](#time-limits-for-commands).
- `limit-command-time` (`tool_call`, `build`) — stops other commands after 30 minutes when they have no time limit.
- `green-checkpoint` (`tool_result`, `build`) — guards against finishing with unresolved regressions (`{regressed}`) in checks that passed earlier. It warns the model at the second failure. It holds the finish for each regressed command (`{regressed_check}`) until that command recovers, within the refusal limits. `timeout`, `time`, `env` and output pipes do not make a run a different check. `pytest`, `python -m pytest`, and pytest through `uv run`, `poetry run`, `pdm run` or `pipenv run` are one check when pytest gets the same arguments and the launcher selects the same project folder. Modulator does not read results from `tox`, `python -m unittest`, `uvx pytest` or `coverage run -m pytest`.
  - One failure does not interrupt the model, but it holds the finish if it was the command's latest run.
  - A single failure does not hold the finish when the output shows that only new tests failed, when the command also passed on the current code, or when a later run of another command passed and names every test known from this one. Modulator cannot read the names of passing tests from `pytest`, `go test`, `cargo test` or `mix test`, so there only the second applies.
- `diff-hygiene` (`tool_result`, `build`) — guards against finishing with one of these problems in uncommitted changes (`{problems}`):
  - An added line with a merge conflict marker (`<<<<<<<` or `>>>>>>>`).
  - An added line that starts a focused JavaScript or TypeScript test, such as `it.only(` or `fdescribe(`, in a test file.
  - An untracked `.orig`, `.rej` or `.bak` file beside the file it belongs to.

  Modulator reports the last two only in files changed since the session started. Lines that were already committed never count. Skipped tests, `todo!()`, `NotImplementedError`, lint suppressions and file names such as `debug.js` are often intended and are not reported.
- `verify-after-edit` (`finish`, `build`) — **off by default;** see [Turn on `verify-after-edit`](#turn-on-verify-after-edit). Refuses one finish when source files (`{unchecked_files}`) changed after the last command that could check them.
- `escalate-advisory` (`finish`, `review`, `pass`) — refuses a passing verdict when a substantive defect is marked advisory.

### Workhorse Habit Rules (Frontier Models Excluded by Default)
The `frontier` [model group](../README.md#model-exclusions) excludes these rules on `claude-opus-*`, `claude-sonnet-*`, `claude-fable-*`, `claude-mythos-*`, `gpt-5*`, `gpt-6*`, `gpt-*-latest`, `o3*`, `o4*`, `gemini-2.5-pro*`, `gemini-3*-pro*`, `gemini-pro-latest`, `gemini-*argon*`, `gemini-*carbon*`, and `gemini-*neon*`. GPT-5 mini, GPT-5 nano and GPT-6 Luna are not in the group, so they get these rules, including the billed self-review. This covers only those three models, with their dated, batch and fast versions, not other small models such as `gpt-5.4-mini`. The rules:
- `use-edit-tools` (`tool_result`, `build`) — reminds to use native `edit`/`write` instead of shell rewrites.
- `batch-calls` (`tool_result`, `build`/`review`) — reminds to batch independent calls after a 4-turn single-call streak.
- `inspect-diff` (`tool_result`, `build`) — **off by default;** see [Turn on `inspect-diff`](#turn-on-inspect-diff). Reminds to read diffs of 40+ lines after passing tests, and refuses the first finish if the diff is still unread. A run piped into `tail`, `tee` or `cat` counts as passing only when the test runner's totals are visible; other filters, such as `grep` and `head`, leave a pass unknown. Any `git diff` command that prints patches counts, alone or combined with others, once every changed tracked file has been shown at its current content; `--stat` and `--name-only` do not. Git leaves untracked files out, so a diff read also covers the new files present at that moment. A later edit to any changed file needs another read. Ignoring the reminder does not prevent the self-review.
- `trace-callers` (`tool_result`, `review`) — prompts reviewers to inspect callers and producers outside the diff.
- `review-live-probe` (`tool_result`, `review`) — prompts reviewers to run a live command or boundary probe. In Pi, it does not run in a session without a shell tool, such as the isolated `fresh-self-review` session.
- `triage-findings` (`finish`, `review`, `needs-fix`) — asks reviewers to deduplicate large sets of blocking findings.
- `trace-test-flaw` (`finish`, `review`, `needs-fix`) — requires tracing production code when findings cite only test files.
- `fresh-self-review` (`finish`, `build`) — launches an isolated review of unreviewed changes in Pi, [`dsh`](../../docs/adapters/dsh-adapter.md#self-review-of-a-build) and [Hermes](../../docs/adapters/hermes-adapter.md#review-of-a-build), using the build model by default. In Pi, this includes commits made since the session started or switched to `build`; committing reviewed changes does not make them due again. If HEAD also moved to other history after those commits, for example by a merge or rebase, their diff would include other work. Pi then reviews only uncommitted changes and tells you that the commits were not reviewed. Resuming a session or reloading its stacks starts this tracking again. In Pi, the reviewer receives the attached spec, the user's messages, and the builder's report marked as not verified. An unresolved `green-checkpoint`, `diff-hygiene` or stack check prevents it. Pi tells you when a due review was skipped and why, unless you turned reviews off. After a `needs-fix` verdict the builder must fix or reject each blocking finding. It rejects one by quoting a conflicting requirement or citing source code that disproves the finding. Pi shows the user each rejection and marks factual conclusions as unverified. If a finding is neither fixed nor rejected, the build is refused once more and then stops without being accepted. A build allows up to two automatic review passes per session. A repair or a later edit after a pass can trigger the second review. When one finding is open, any change to the code counts as its fix. When several are open, the builder must list the ones it fixed, and Pi records them as reported, not verified. Committing the code unchanged fixes nothing.

## Rules that are off by default

`verify-after-edit` and `inspect-diff` can add a step before a finish. To turn one on for a repository, add it to `.modulator/pack.json`, then [stamp, approve and check the pack](#stamp-and-approve-a-pack). Both work in Pi, `dsh` and OpenCode from 2.6.7. In earlier OpenCode versions they stop activation, because those versions cannot refuse a finish.

### Turn on `verify-after-edit`

`green-checkpoint` needs a check that ran. This rule covers a build that edits source files and then finishes without running anything. It is off by default because its cost and benefit have not been measured.

The rule refuses one finish per session. The model answers by running a check or by saying why none applies, so a project without tests or build commands is not blocked. Afterwards the self-review runs as usual.

- **Checks.** Tests, type checks, lint, builds and the program itself count, whatever their result. So does any shell command that Modulator does not know, such as a build tool. Lookups, Git and file commands such as `cat`, `git diff` and `mkdir` do not count.
- **Edits.** Uncommitted changes to source files count, and in Pi also changes that the build committed. Documentation, JSON, YAML, styles, lock files, ignored files and files outside the checkout do not. A shell edit counts when the command, such as `sed -i`, names the changed file. The rule cannot tell that an edit changed only comments. It needs Git.
- **Other rules.** It stays silent while another rule tagged `verification`, such as `green-checkpoint` or a stack check, already holds the finish, and in a Pi session without a shell tool. An open `diff-hygiene` problem is listed in the same refusal.

```json
{
  "schema_version": "pathguided-modulator-rule-pack/v2",
  "pack_id": "my-team",
  "layer": "team",
  "version": "1.0.0",
  "owner": "my-team",
  "rules": [
    {
      "id": "verify-after-edit",
      "pack": "team",
      "when": { "event": "finish", "role": "build", "detector": "edits_unchecked" },
      "do": { "refuse": "You changed source files and then ran nothing that checks them: {unchecked_files}. Run `npm test`. If it does not apply, say why when you finish." },
      "expect": { "detector": "executed" },
      "limit": { "per_session": 1 },
      "tags": ["verification"]
    }
  ]
}
```

Name your repository's own command in the message, as above.

### Turn on `inspect-diff`

`inspect-diff` is off by default. In a build with automatic review, it makes the builder read its own diff just before `fresh-self-review` gives the same diff to a separate reviewer.

**A build without automatic review therefore has neither check by default.** No rule asks the model to read its diff, and no separate reviewer reads it. This applies to OpenCode and to frontier models in Pi and `dsh`. It also applies when you disable `fresh-self-review` in `disabled_rules`, or use `--modulator-no-review` or `/modulator review-off` in Pi.

To turn it on, add this rule:

```json
{
  "schema_version": "pathguided-modulator-rule-pack/v2",
  "pack_id": "my-team",
  "layer": "team",
  "version": "1.0.0",
  "owner": "my-team",
  "rules": [
    {
      "id": "inspect-diff",
      "pack": "team",
      "when": {
        "event": "tool_result",
        "role": "build",
        "detector": "tests_passed_diff_unread",
        "params": { "min_lines": 40 }
      },
      "do": { "tell": "Tests passed, but your current diff has not been inspected. Review your diff against the task requirements before finishing." },
      "expect": { "detector": "diff_read" },
      "if_ignored": {
        "refuse": "Inspect your current diff against the task requirements before finishing.",
        "blocks_review": false
      },
      "limit": { "per_session": 1 }
    }
  ]
}
```

This version runs on every model. To keep the frontier exclusions, add `"model": { "exclude_group": "frontier" }` to `when`. Then [stamp, approve and check the pack](#stamp-and-approve-a-pack).

If `disabled_rules` names `inspect-diff`, remove it there first, because that setting also turns off a team rule. Otherwise you can leave it in the list; it has no effect while the rule is off.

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

Then [stamp and approve the pack](#stamp-and-approve-a-pack).

To turn a limit off, add its ID, for example `"limit-test-time"`, to `disabled_rules` in `.modulator/config.json` or your own config.

## Stamp and approve a pack

After each edit to `.modulator/pack.json`, stamp the digest, approve the pack, and check that `explain` lists your pack as the source of the rule:

```sh
modulator rule digest .modulator/pack.json --write
modulator rule validate .modulator/pack.json
modulator trust approve --pack-id my-team --repo .
modulator explain --repo .
```
