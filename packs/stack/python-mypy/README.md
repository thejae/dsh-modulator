# mypy Stack Pack (`pathguided-stack-python-mypy`)

Conservative stack pack for Python projects that configure mypy (`packs/stack/python-mypy/pack.json`). It applies to `build`.

## `mypy-untyped-import`

Check the affected dependency’s typing support before relaxing any project-wide settings. See the [diagnostic evidence and limits](../../../docs/stack-diagnostics.md).

## `python-mypy-before-finish`

After a change to a `.py` or `.pyi` file or a `pyproject.toml`, the finish is held until `mypy` has passed on the current files. It can run directly, with `python -m mypy`, from `.venv` or `venv`, or through `uv run`, `poetry run`, `pdm run` or `pipenv run`.

- **Where:** in a folder with the project's configuration, such as `pyproject.toml` or `mypy.ini`.
- **Does not count:** a single file, module (`-m app` or `-mapp`) or inline program (`-c` or `--command`). Argument files, `--shadow-file` substitutions and `--install-types` without a target also leave the check open.
- **If mypy is not installed**, the check is off. Modulator looks for it in the same places as [the pytest pack](../python-pytest/README.md).

Limit: a run for one folder or package, such as `mypy src/app` or `mypy -p app`, counts, because many projects check only that folder.

**Multiple projects.** Run the check in each edited project that configures this tool, for example `cd services/api && mypy .`. Another project's configuration alone cannot require this tool in a nested Python project with its own manifest. See [project coverage](../../../docs/project-checks.md).

A command counts only if it exits with 0 while the files stay the same. [Require a command after editing files](../../README.md#require-a-command-after-editing-files) describes pipes, undone edits and large projects. To turn the rule off, use `none` or your own list of [stacks](../../../docs/cli-and-configuration.md#automatic-stack-packs), or add its ID to `disabled_rules` in `.modulator/config.json`.
