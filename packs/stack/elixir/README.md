# Elixir Stack Pack (`pathguided-stack-elixir`)

Conservative starter stack pack for Elixir projects using Mix and ExUnit (`packs/stack/elixir/pack.json`).

## Multiple projects

Run a check in each edited Mix project, for example `cd services/api && mix test`. With the standard `apps_path: "apps"` umbrella layout, check the whole umbrella at its root. See [project coverage](../../../docs/project-checks.md).

## Rules

1. **`elixir-mix-exunit-guidance`** (`start`, `role: "build"`, frontier models excluded)
   - Recommends targeted `mix test <file_test.exs>` runs during development. Leave `_build/` and `deps/` untouched and verify the final changes with a Mix compile or the relevant ExUnit tests.

2. **`elixir-compile-and-test-before-finish`** (`tool_result`, `role: "build"`)
   - The gate applies when `edit`, `write`, or `bash` changes Elixir sources or configuration files (`*.ex` and `*.exs`, including `mix.exs`). Pi and `dsh` compare file contents and paths after shell commands.
   - **Expectation:** `elixir_compile_or_test_passed_for_head` within 10 turns — requires a passing Mix compile or ExUnit test run verified against the current revision. The command can set `MIX_ENV`, `MIX_OFFLINE`, `HEX_OFFLINE`, `MIX_BUILD_PATH`, `MIX_BUILD_ROOT` and `MIX_DEPS_PATH`, and can join checks with `&&`. A pipe or `;` can hide a failure, so those runs do not count. In PowerShell, only `mix.bat` can satisfy it, for example `mix.bat test`. PowerShell runs plain `mix` as Elixir's `mix.ps1`, which reports success when Mix fails.
   - **Escalation:** Refuses build finish if Elixir files changed after the last passing Mix compile or ExUnit check. The rule is off in a project [too large to track](../../../docs/cli-and-configuration.md#automatic-stack-packs).
