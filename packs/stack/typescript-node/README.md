# TypeScript-on-Node Stack Pack (`pathguided-stack-typescript-node`)

Stack-layer rule pack for TypeScript projects targeting Node.js (`packs/stack/typescript-node/pack.json`).

## Rules

1. **`ts-typecheck-before-finish`** (`tool_result`, `role: "build"`)
   - **Trigger:** `edit` or `write` matching `**/*.ts`, `**/*.mts`, `**/*.cts`, or `**/tsconfig*.json` verified by `ts_source_edited`.
   - **Expectation:** `ts_typecheck_passed_for_head` within 10 turns — requires a trusted compiler check covering the current revision digest (passing tests that strip types do not satisfy this obligation).
   - **Escalation:** Refuses build finish if TypeScript sources or `tsconfig` files changed after the last passing typecheck.

2. **`ts-node-esm-import-extension`** (`tool_result`, `role: "build"`)
   - **Trigger:** Failed `bash` command verified by `node_esm_ts_import_error` (correlating Node ESM resolution / `TS2834` / `TS2835` / `ERR_MODULE_NOT_FOUND` with an existing local target).
   - **Guidance:** Fix the relative import using the emitted extension (`.js` / `.mjs`) while preserving module and typecheck settings.
   - **Expectation:** `esm_import_fixed_cleanly` within 4 turns.
