# Rust Stack Pack (`pathguided-stack-rust`)

Conservative stack pack for Rust projects that use Cargo (`packs/stack/rust/pack.json`). It has one rule and applies to `build`.

## `rust-check-before-finish`

After a change to a `.rs` file or a `Cargo.toml`, the finish is held until one of these commands has passed on the current files:

- `cargo test`, `cargo nextest run`, `cargo check`, `cargo clippy` or `cargo build`, for the whole workspace
- `make test`

- **Where:** in the folder that holds `Cargo.lock`. Inside one member of a workspace, Cargo checks only that member.
- **Does not count:** a run for one package or target, such as `-p`, `--lib`, `--bin` or `--test <name>`.
- **Projects without tests** are not held for missing tests: `cargo test` passes there, and so does `cargo check`.
- **A selection of tests**, such as `cargo test parser`, and `cargo test --no-run` count like `cargo build`, because they compile everything.
- **After tests failed on the same files**, only a run of all tests counts. `cargo build`, `check` and `clippy` do not replace it. Neither does a test run with `--no-run`, a test name (before or after `--`), `--skip`, `--ignored` or a nextest filter. `--exact` matters only together with a name.
- **If Cargo is not installed**, the check is off.

Limits: a test name directly after an option that Modulator does not know is read as the value of that option, so the run counts as complete. `cargo test --all-targets` leaves out documentation tests, but also counts. `cargo check` and `cargo build` do not compile the tests, so an error in a test file can remain. With several separate workspaces in one repository, a pass in any of them counts.

A command counts only if it exits with 0 while the files stay the same. [Require a command after editing files](../../README.md#require-a-command-after-editing-files) describes pipes, undone edits and large projects. To turn the rule off, use `none` or your own list of [stacks](../../../docs/cli-and-configuration.md#automatic-stack-packs), or add its ID to `disabled_rules` in `.modulator/config.json`.
