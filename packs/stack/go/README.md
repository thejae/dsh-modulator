# Go Stack Pack (`pathguided-stack-go`)

Conservative stack pack for Go modules (`packs/stack/go/pack.json`). It has one rule and applies to `build`.

## `go-check-before-finish`

After a change to a `.go` file, `go.mod` or `go.work`, the finish is held until one of these commands has passed on the current files:

- `go test ./...`, `go vet ./...` or `go build ./...`, also with other options
- `make test`

- **Where:** in a folder that holds `go.mod`. In another folder, `./...` leaves out packages.
- **Does not count:** a run for some packages, such as `go test ./store`, and `go build -n`, which only prints commands.
- **Projects without tests** are not held for missing tests: `go test ./...` compiles the packages and passes.
- **A selection of tests**, such as `go test -run TestStore ./...`, counts like `go build`, because it compiles everything.
- **After tests failed on the same files**, only a run of all tests counts. `go build`, `go vet`, and `go test` with `-run`, `-skip`, `-list` or `-c` do not replace it. `go test -short ./...` does, because many projects use it as their normal run.
- **If Go is not installed**, the check is off.

Limits: tests that `-short` leaves out can still fail. `go build` does not compile the tests, so an error in a test file can remain. With several modules in one repository, a pass in any of them counts. Vendored code is not watched.

A command counts only if it exits with 0 while the files stay the same. [Require a command after editing files](../../README.md#require-a-command-after-editing-files) describes pipes, undone edits and large projects. To turn the rule off, use `none` or your own list of [stacks](../../../docs/cli-and-configuration.md#automatic-stack-packs), or add its ID to `disabled_rules` in `.modulator/config.json`.
