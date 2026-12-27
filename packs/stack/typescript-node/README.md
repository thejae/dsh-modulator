# TypeScript-on-Node Stack Pack (`pathguided-stack-typescript-node`)

Stack-layer rule pack for TypeScript projects targeting Node.js (`packs/stack/typescript-node/pack.json`).

## Rules

1. **`ts-typecheck-before-finish`** (`tool_result`, `role: "build"`)
   - The gate applies when `edit`, `write`, or `bash` changes TypeScript sources, tsconfig files, extended configurations, or package settings. Pi and `dsh` compare file contents and paths after shell commands.
   - **Expectation:** `ts_typecheck_passed_for_head` within 10 turns — requires a trusted compiler check covering the current revision digest (passing tests that strip types do not satisfy this obligation). A typecheck piped to another command does not count, because the pipe hides its result. In `npm run typecheck && npm test | tail`, only the tests are piped, so exit code 0 shows that the typecheck passed.
   - **Escalation:** Refuses build finish if TypeScript sources or `tsconfig` files changed after the last passing typecheck. The rule is off in a project [too large to track or without a TypeScript compiler](../../../docs/cli-and-configuration.md#automatic-stack-packs).

2. **`ts-node-esm-import-extension`** (`tool_result`, `role: "build"`)
   - **Trigger:** Failed `bash` command verified by `node_esm_ts_import_error` (correlating Node ESM resolution / `TS2834` / `TS2835` / `ERR_MODULE_NOT_FOUND` with an existing local target).
   - **Guidance:** Fix the relative import using the emitted extension (`.js` / `.mjs`) while preserving module and typecheck settings.
   - **Expectation:** `esm_import_fixed_cleanly` within 4 turns.

3. **`typescript-safety`**
   - A [native edit](../../../docs/stack-signals.md) that adds a suppression or unsafe assertion can prompt a review of narrowing and validation. This reminder leaves the typecheck obligation unchanged.
