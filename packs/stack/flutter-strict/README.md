# Flutter verification before finishing

Use `flutter-strict` when maintainers expect a local package-wide check after production Dart edits. The rule addresses a specific failure in mixed workspaces. A successful test in a sibling app can leave the edited app completely unchecked. This pack requires a current result from each changed Flutter package before a build can finish.

**Enable only when the project allows these checks.** The pack runs no commands and grants no permission to download an SDK, fetch dependencies or run tests. Projects that reserve verification for CI, require a custom wrapper or allow only targeted tests should leave this pack off.

## Enable the pack

This profile requires a host that supports `refuse_finish`. [OpenCode](../../../docs/adapters/opencode-adapter.md#opencode-2x) has that capability from 2.6.7. On earlier versions, select the [advisory Flutter pack](../../../docs/mobile-signals.md).

From the checkout root, inspect the rule with `modulator explain --stack flutter-strict`. To enable it for a host, set `MODULATOR_STACK=flutter-strict` before starting that host. Explicit stack selection replaces automatic discovery, so include other desired stacks in the comma-separated list. A Flutter dependency alone never enables this finish check.

The build rule `flutter-check-before-finish` can remind once per session. Later changes still invalidate a pass. A missing current check can hold a completion attempt subject to the host's retry limits. The rule applies to all models and can be disabled by ID.

## What requires a check

- A production Dart file under the owning package's `lib/` differs from the build's starting snapshot. Shell edits, renames and deletions count. Staging deletion of the last library source still requires a check while its Flutter package remains. Reverting the production edits removes the requirement.
- The nearest `pubspec.yaml` must declare Flutter directly under `dependencies` with `sdk: flutter`. A plain Dart package or unrecognized manifest stops inheritance from a parent. The parser recognizes common block and inline forms, with no general YAML expansion.
- Tests, examples, build output, generated directories, `*_test.dart` and common generated file suffixes such as `.g.dart` and `.freezed.dart` are excluded. Check the [manifest](pack.json) for the complete path list. Other generated library files can still count.
- Changes confined to support files do not start a requirement. While production changes remain, the check also watches the packages' Dart tests under `test/`, their pubspecs, overrides, lockfiles, analysis options and FVM markers, including ancestor configuration. Changing these inputs during or after a check requires fresh evidence. Partial results from different snapshots cannot be combined.

The adapter uses the existing bounded workspace scan. Git checkouts skip ignored files except for the explicit FVM marker lookup. The scan supports up to 200 pubspecs, 32 path components for each pubspec, 4,000 input files and 16 MiB of watched contents. It does not resolve transitive dependencies, inspect the installed SDK or evaluate analyzer exclusions.

## What counts as evidence

Run **one** permitted full check from each changed package's pubspec folder. A workspace command or a successful sibling check cannot cover another package. Examples from the repository root follow.

```sh
cd apps/store && flutter analyze --no-pub
cd apps/mobile && fvm flutter test --no-pub
```

The first package uses the system Flutter launcher. The second has `.fvmrc` or `.fvm/fvm_config.json` in its folder or an ancestor inside the checkout. A pin requires the FVM launcher. Without a pin the rule recognizes direct `flutter`. The marker establishes the expected invocation, without proving which SDK release ran. Both launchers allow `analyze` or `test`, optionally followed by `--no-pub`.

A passing result needs all of the following.

1. One literal invocation with an optional `cd … &&` and simple timeout. No pipe, chained checks, help switches, test filters or path arguments.
2. Exit zero with no tool error, cancellation or timeout.
3. A final English summary of `No issues found!` for analysis or `All tests passed!` with a positive pass count for tests. Empty, skipped-only or missing results supply no proof.
4. Identical watched inputs before and after the run. If dependency resolution updated a watched lockfile, check the resulting files again.

Either full check can verify a package until one fails. On the same inputs, a failed analysis requires passing analysis and a failed full test requires passing tests. A package with no tests can use analysis. A missing launcher leaves verification unavailable, but a missing child program during a check counts as a failure. Other runnable changed packages still need evidence. Report unverified work explicitly, including any verification reserved for the operator.

## Evidence behind this profile

The [behavior study](../../../research/behavior/README.md) surfaced repeated requests for Flutter analysis and testing. The strict profile makes an explicit policy choice to accept either full check. Maintainers may require both or other test coverage. Passing this rule alone cannot establish release readiness.

The Pi tests drive real file changes and controlled shell results, covering ownership, FVM selection, stale and interrupted checks, missing launchers and replay. They exercise receipt handling without downloading or launching an SDK.
