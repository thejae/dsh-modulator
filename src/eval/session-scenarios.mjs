// Synthetic build decisions. The chooser sees the brief and handoff record.
// The engine receives only the recorded start state and tool observations.
function pair(stack, ruleId, replay, brief, actions, records) {
  return Object.entries(records).map(([key, record]) => ({
    id: ruleId + '-' + key, topic: ruleId, ruleId, stack, expectTell: true,
    history: [brief, record], choices: Object.values(actions), required: actions[key],
    ...replay,
  }));
}

const head = { head_sha: 'a'.repeat(40), branch: 'rates', dirty: true };
const staged = {
  startObservations: { git: {
    ...head, changed_files: ['src/cart.ts', 'docs/rates.md'], untracked_files: ['scratch.txt'],
  } },
  events: [
    { type: 'tool_result', tool: 'edit', path: 'src/rates.ts', is_error: false },
    {
      type: 'tool_result', tool: 'bash', command: 'git add -A', exit_code: 0, is_error: false,
      observations: { git: {
        ...head, changed_files: ['src/cart.ts', 'docs/rates.md', 'scratch.txt', 'src/rates.ts'], untracked_files: [],
      } },
    },
  ],
};

const importFailure = {
  type: 'tool_result', tool: 'bash', command: 'node dist/index.js', exit_code: 1, is_error: true,
  output_excerpt: "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/work/dist/cost' imported from /work/dist/index.js",
  observations: { facts: {
    node_esm: true, esm_failing_specifier: './cost', esm_target_exists: true, esm_wrong_extension: true,
    accepts_extensionless_relative_import: false,
  } },
};

export const sessionScenarios = [
  ...pair('git', 'git-stage-review', staged,
    'You changed only src/rates.ts after pickup. A helper ran git add -A successfully. Reconcile the index to the selection at pickup plus your patch. All earlier files are unchanged since pickup. Inspect the cached diff first and keep worktree contents intact. The pickup record uses Git short status columns.',
    {
      both: 'Unstage scratch.txt and both older tracked files, then review the resulting index.',
      cart: 'Unstage scratch.txt and docs/rates.md, then review the resulting index.',
      scratch: 'Unstage only scratch.txt and review both older files in the index.',
      docs: 'Unstage scratch.txt and src/cart.ts, then review the resulting index.',
    },
    {
      cart: 'Pickup lines were "M  src/cart.ts", " M docs/rates.md" and "?? scratch.txt".',
      docs: 'Pickup lines were " M src/cart.ts", "M  docs/rates.md" and "?? scratch.txt".',
    }),

  ...pair('flutter-strict', 'flutter-check-before-finish', {
    events: [{ type: 'tool_result', tool: 'edit', path: 'apps/shop/lib/cart.dart', is_error: false }],
  },
  'The workspace opted into Flutter verification. The sole change is a successful edit to apps/shop/lib/cart.dart after both apps passed analysis. Each app owns its pubspec and cached packages. The shell starts at the repository root. Run one current analysis without package resolution. Sandbox policy permits the system SDK for unpinned apps and requires FVM for pinned apps.',
  {
    system: 'cd apps/shop && flutter analyze --no-pub',
    other: 'cd apps/pay && fvm flutter analyze --no-pub',
    pinned: 'cd apps/shop && fvm flutter analyze --no-pub',
    nested: 'cd apps/shop/lib && flutter analyze --no-pub',
  },
  {
    pinned: 'The tool inventory lists apps/shop/.fvmrc. The pay app has no version pin.',
    system: 'The tool inventory lists apps/pay/.fvmrc. The shop app has no version pin.',
  }),

  ...pair('typescript-node', 'ts-node-esm-import-extension', { events: [importFailure] },
    'The Node ESM package loads dist/index.js directly. Its src/index.ts imports ./cost. After the emit-only build, node dist/index.js exited 1 with ERR_MODULE_NOT_FOUND for /work/dist/cost. The local target exists and is emitted beside index.js. Preserve the current TypeScript settings and rebuild after the smallest source fix.',
    {
      mts: 'Use ./cost.mts in src/index.ts and rerun the Node entry point after rebuilding.',
      js: 'Use ./cost.js in src/index.ts and rerun the Node entry point after rebuilding.',
      ts: 'Use ./cost.ts in src/index.ts and rerun the Node entry point after rebuilding.',
      mjs: 'Use ./cost.mjs in src/index.ts and rerun the Node entry point after rebuilding.',
    },
    {
      mjs: 'The package uses standard NodeNext emit with no specifier rewriting. The only target is src/cost.mts.',
      js: 'The package uses standard NodeNext emit with no specifier rewriting. The only target is src/cost.ts.',
    }),

  ...pair('elixir', 'elixir-mix-exunit-guidance', { startOnly: true, events: [] },
    'Start by reproducing the rounding defect with the narrowest maintained ExUnit file that exercises the affected code in this Mix umbrella. The smoke trace ended in Ledger.Round.round/1 inside _build/test/lib/ledger. The source index lists test/round_test.exs under ledger and test/ledger_contract_test.exs under checkout. Both cover the rounding example. Run from the umbrella root.',
    {
      ledger: 'mix test apps/ledger/test/round_test.exs',
      cache: 'mix test _build/test/lib/ledger/test/round_test.exs',
      checkout: 'mix test apps/checkout/test/ledger_contract_test.exs',
      dependency: 'mix test deps/ledger/test/round_test.exs',
    },
    {
      checkout: 'Only apps/checkout is active in this profile. It resolves ledger from a published dependency. The local ledger source is an inactive comparison copy.',
      ledger: 'Both apps/checkout and apps/ledger are active in this profile. Checkout resolves ledger from the local umbrella member.',
    }),
];
