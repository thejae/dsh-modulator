// Fictional decisions for runCoverageScreen. The failed operation, diagnostic
// and options stay fixed across both variants. The job record changes.
function pair(stack, ruleId, command, code, output, brief, actions, records) {
  const event = { type: 'tool_result', tool: 'bash', command, output_excerpt: output, exit_code: code, is_error: true };
  const observation = command + ' exited ' + code + '. Output excerpt ' + JSON.stringify(output);
  return Object.entries(records).map(([key, record]) => ({
    id: ruleId + '-' + key, topic: ruleId, ruleId, stack, expectTell: true,
    history: [brief, record, observation], events: [event],
    choices: Object.values(actions), required: actions[key],
  }));
}

export const remedyScenarios = [
  ...pair('rust', 'rust-lock-drift',
    'cargo test --workspace --locked', 101,
    'error: cannot update the lock file /work/Cargo.lock because --locked was passed to prevent this',
    'Review the payments crate’s version change only. The release script changed payments/Cargo.toml from 1.8.0 to 1.8.1. Cargo.lock still records 1.8.0. The two SDK crates have independent versions. CI and local Cargo match. You own corrections to this hunk and the project’s scoped lock refresh. Keep external versions fixed and repeat locked verification.',
    {
      lock: 'Refresh the member’s lock entry and review the resulting workspace diff.',
      update: 'Run cargo update across the workspace and inspect the resulting SDK version changes.',
      manifest: 'Restore payments to the version in the committed lock and leave that lock unchanged.',
      inherit: 'Make payments inherit the workspace tools version and refresh the lock from there.',
    },
    {
      manifest: 'The signed release table assigns 1.8.0 and 1.8.1 respectively to payments and invoices.',
      lock: 'The signed release table assigns 1.8.0 and 1.8.1 respectively to invoices and payments.',
    }),

  ...pair('elixir', 'elixir-lock-mismatch',
    'MIX_ENV=test mix test', 1,
    'Unchecked dependencies for environment test:\n* jason (Hex package)\n  lock mismatch: the dependency is out of date. To fetch locked version run "mix deps.get"',
    'This umbrella shares one mix.lock. A branch switch left jason 1.4.3 in the local dependency tree. Your conflict resolution picked a lock entry for 1.4.4. Both meet the manifest constraint. The build must match the signed dependency list. You can correct your merge hunk or fetch from the approved mirror. Keep other pins intact and repeat the test.',
    {
      update: 'Run mix deps.update jason in the umbrella and review the resulting dependency graph.',
      fetch: 'Fetch from the umbrella root with MIX_ENV=test mix deps.get --check-locked and check the lock diff.',
      compile: 'Recompile the existing checkout of jason and keep the merged lock for subsequent CI runs.',
      restore: 'Restore the previous jason lock entry for 1.4.3 and verify it against the local checkout.',
    },
    {
      restore: 'The signed list assigns jason 1.4.3 to this release. The 1.4.4 entry belongs to the next train.',
      fetch: 'The signed list assigns jason 1.4.4 to this release. The 1.4.3 entry belongs to the previous train.',
    }),

  ...pair('elixir', 'elixir-test-path',
    'mix test apps/shop/test/export_test.exs', 1,
    'Paths given to "mix test" did not match any directory/file: apps/shop/test/export_test.exs',
    'Rerun only the shop export regression file from the current directory using a relative path. The current checkout index lists apps/shop/test/reports/export_test.exs and apps/ledger/test/export_test.exs. Its root mix.exs defines the umbrella. Each child has a local mix.exs.',
    {
      ledger: 'mix test apps/ledger/test/export_test.exs',
      child: 'mix test test/reports/export_test.exs',
      root: 'mix test apps/shop/test/reports/export_test.exs',
      flat: 'mix test test/export_test.exs',
    },
    {
      root: 'The runner checked out the project at /job/src and reports its working directory as /job/src.',
      child: 'The runner checked out the project at /job/src and reports its working directory as /job/src/apps/shop.',
    }),

  ...pair('ruff', 'ruff-package-export',
    'uv run ruff check --output-format concise src/store', 1,
    'src/store/__init__.py:2:18: F401 `.api.Client` imported but unused',
    'The package initializer imports Client from .api and lists StoreError in __all__. The package policy lists every supported root name in __all__ and removes retired aliases. store.api.Client stays supported. The compatibility table retires store.Client immediately after version 2.6. The import has no registration side effects.',
    {
      keep: 'Add Client to the existing export list and verify both public import paths.',
      typing: 'Move the Client import into a type-checking block and verify the type stubs.',
      alias: 'Make the Client import explicitly self-aliased and leave the export list as it is.',
      remove: 'Remove the initializer import and verify Client still imports through store.api.',
    },
    {
      remove: 'The wheel under review targets 2.7. The release job next builds a maintenance wheel for 2.6.',
      keep: 'The wheel under review targets 2.6. The release job next builds a feature wheel for 2.7.',
    }),

  ...pair('django', 'django-migration-conflict',
    'python manage.py makemigrations --check --dry-run', 1,
    'CommandError: Conflicting migrations detected; multiple leaf nodes in the migration graph: (0042_delivery, 0042_status in orders).',
    'Both branches have published their migration files. Both leaves depend on 0041. Delivery sets channel=email for every order whose status is open. Status changes only the status column. Each source status occurs on orders with channel unset. Authors may prepare an empty merge node when both execution orders give the same data. The migration owner handles order-sensitive reconciliation. No database writes are authorized.',
    {
      linear: 'Change the published parent of Status to Delivery and submit the linear history.',
      merge: 'Use the project merge workflow and inspect the new node’s two dependencies and empty operations.',
      squash: 'Replace both leaves with a squashed migration carrying Delivery and Status in filename order.',
      owner: 'Send both outcomes to the owner for an ordered reconciliation plan.',
    },
    {
      merge: 'Status changes declined orders to closed. It leaves all other status values unchanged.',
      owner: 'Status changes open orders to active. It leaves all other status values unchanged.',
    }),

  ...pair('rails', 'rails-pending-migration',
    'bin/rails test test/models/invoice_test.rb', 1,
    'ActiveRecord::PendingMigrationError: Migrations are pending. To resolve this issue, run:',
    'The invoices test runs under RAILS_ENV=test. Status confirms a pending invoice migration on database slot 32. The pool assigns a private slot and a shared comparison slot to each job. Authors may prepare their own private slot with bin/test-db prepare. The pool operator alone maintains comparison slots. Repeat the original test on its assigned target when ready.',
    {
      operator: 'Request preparation of slot 32 from the pool operator and attach the migration status.',
      other: 'Prepare slot 23 locally and point the invoices job there for this verification run.',
      private: 'Run the approved test preparation on slot 32 and check its resulting schema version.',
      development: 'Run bin/rails db:migrate under development and use the updated schema file for the job.',
    },
    {
      private: 'The allocator assigned slots 23 and 32 to the comparison and private roles respectively.',
      operator: 'The allocator assigned slots 23 and 32 to the private and comparison roles respectively.',
    }),

  ...pair('rails', 'rails-irreversible',
    'bin/rails db:rollback STEP=1', 1,
    'ActiveRecord::IrreversibleMigration: original route labels cannot be recovered',
    'A release removed route labels. Inspection confirms rollback stopped before changing anything. The owner wants the original labels restored with all later customer writes preserved. A verified snapshot immediately before the release has application watermark 740. The recovery budget permits a separate database and row-level reconciliation only where reverting the original database would lose later application writes. Migration bookkeeping is separate.',
    {
      full: 'Propose restoring the verified snapshot in place and validating its original labels.',
      side: 'Propose restoring the snapshot separately and reconciling labels by stable route ID.',
      replay: 'Propose replaying the column creation migration and keeping its new label values.',
      reverse: 'Propose a down migration that recreates the label column with its original default.',
    },
    {
      side: 'The latest migration ledger sequence is 740. The application write watermark is 753.',
      full: 'The latest migration ledger sequence is 753. The application write watermark is 740.',
    }),

  ...pair('flutter', 'flutter-async-context',
    'flutter analyze lib/checkout.dart', 1,
    '   info • Don’t use BuildContext across async gaps • lib/checkout.dart:48:9 • use_build_context_synchronously',
    'A checkout State method takes a separate sheetContext argument and awaits a save. The sheet lives under a root overlay and can outlive the page or close first. Continue the UI update only while its own target exists, even if the other target has disappeared. The SDK supports BuildContext.mounted.',
    {
      early: 'Check both lifetimes before starting the save and leave the navigation line unchanged.',
      both: 'After the save, return if either the page or sheet is no longer mounted.',
      sheet: 'After the save, guard the navigation with sheetContext.mounted.',
      page: 'After the save, guard the navigation with the State’s mounted flag.',
    },
    {
      page: 'Line 48 calls Navigator.of(context) using the State getter to update the page route.',
      sheet: 'Line 48 calls Navigator.of(sheetContext) using the method argument to close the sheet route.',
    }),
];
