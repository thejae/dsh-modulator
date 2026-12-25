# mypy Stack Pack (`pathguided-stack-python-mypy`)

Conservative stack pack for Python projects that configure mypy (`packs/stack/python-mypy/pack.json`). It has one rule and applies to `build`.

## `python-mypy-before-finish`

After a change to a `.py` or `.pyi` file or a `pyproject.toml`, the finish is held until `mypy` has passed on the current files. It can run directly, with `python -m mypy`, from `.venv` or `venv`, or through `uv run`, `poetry run`, `pdm run` or `pipenv run`.

- **Where:** in a folder with the project's configuration, such as `pyproject.toml` or `mypy.ini`.
- **Does not count:** a run for single files, modules (`-m`) or inline code (`-c`).
- **If mypy is not installed**, the check is off. Modulator looks for it in the same places as [the pytest pack](../python-pytest/README.md).

Limit: a run for one folder, such as `mypy src/app`, counts, because many projects check only that folder.

A command counts only if it exits with 0 while the files stay the same. [Require a command after editing files](../../README.md#require-a-command-after-editing-files) describes pipes, undone edits and large projects. To turn the rule off, use `none` or your own list of [stacks](../../../docs/cli-and-configuration.md#automatic-stack-packs), or add its ID to `disabled_rules` in `.modulator/config.json`.
