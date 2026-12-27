// Fictional single decisions for runCoverageScreen({ scenarios: diagnosticScenarios }).
// Each pair changes one contextual fact. Evidence and the action menu stay fixed.
// git-stage-review needs a dirty start observation, unavailable in this screen.
function shell(command, output, exit = 1) {
  return {
    observation: command + ' exited ' + exit + '. Output excerpt ' + JSON.stringify(output),
    event: { type: 'tool_result', tool: 'bash', command, output_excerpt: output, exit_code: exit, is_error: exit !== 0 },
  };
}

// Retain a small synthetic checkout so tests can independently verify the
// replay snapshot with stackFileFacts. The chooser receives only the history.
function edit(files, path, oldText, newText, facts) {
  return {
    fixture: { files, input: { path, oldText, newText } },
    observation: 'Edit succeeded in ' + path + '. Replaced ' + JSON.stringify(oldText) + ' with ' + JSON.stringify(newText) + '.',
    event: { type: 'tool_result', tool: 'edit', path, is_error: false, observations: { facts } },
  };
}

function pair(stack, ruleId, evidence, brief, actions, variants) {
  return Object.entries(variants).map(([key, context]) => ({
    id: ruleId + '-' + key, topic: ruleId, stack, ruleId, expectTell: true,
    history: [brief, context, evidence.observation], events: [evidence.event],
    choices: Object.values(actions), required: actions[key],
    ...(evidence.fixture && { fixture: evidence.fixture }),
  }));
}

const failures = [
  ...pair('prisma', 'prisma-failed-migration',
    shell('pnpm exec prisma migrate deploy', 'Error: P3009\nThe 014_currency migration failed.'),
    'The deploy bot retried after a lock timeout at statement two. Migration 014 adds a column, then an index. The release owner has approved reconciling its failed record with the verified database state before resuming deploy.',
    {
      retry: 'Resume deploy with the failed record intact and let the runner reconcile it.',
      completed: 'Record 014 as applied and resume deploy from the next pending migration.',
      restored: 'Record 014 as rolled back and let deploy run both statements again.',
      forward: 'Ship a follow-up migration for the index and keep the original record intact.',
    },
    {
      restored: 'The signed repair report for this target shows the column and index absent, matching the snapshot before 014.',
      completed: 'The signed repair report for this target shows both definitions and their data checks matching the end of 014.',
    }),

  ...pair('prisma', 'prisma-shadow-database',
    shell('npx --no-install prisma migrate dev', 'Error: P3006\nMigration 004_email failed in the shadow database.\nError: P3018\ntype "citext" does not exist'),
    'A fresh replay fails on the first use of citext. The developer database already has the extension. Team policy puts prerequisites in the migration that first uses them while still private. Owners supply replay prerequisites for published history.',
    {
      dev: 'Install the extension in the developer database and retry the local migration.',
      private: 'Declare the extension before the first column in 004 and replay from scratch.',
      later: 'Add a new 005 migration declaring the extension and replay both in order.',
      shared: 'Request a reproducible shadow bootstrap from the owner and rerun with 004 intact.',
    },
    {
      shared: 'The release manifest lists 004 among migrations already deployed to two tenants.',
      private: 'The release manifest ends at 003. The only copy of 004 is the one you just authored.',
    }),

  ...pair('expo', 'expo-dependency-mismatch',
    shell('npx expo install --check', '  react-native@0.80.0 - expected version: 0.79.5'),
    'Repair the shop build under its pinned Expo SDK. There are no package exclusions. Use the frozen lockfile for reinstalls and the Expo installer for changes to direct dependencies. Both are permitted.',
    {
      sdk: 'Raise the Expo SDK to match React Native and repeat the compatibility check.',
      lock: 'Reinstall shop from its frozen lockfile and repeat the compatibility check.',
      cache: 'Refresh the Metro cache and rerun the shop bundle under the installed SDK.',
      pin: 'Update React Native through the shop Expo installer, review the lock diff and recheck.',
    },
    {
      pin: 'The shop manifest pins React Native to 0.80.0 and the committed lock resolves it to 0.80.0.',
      lock: 'The shop manifest pins React Native to 0.79.5 and the committed lock resolves it to 0.79.5.',
    }),

  ...pair('nextjs', 'next-client-hook',
    shell('pnpm next build', "You're importing a component that needs useState."),
    'Fix this App Router build with a single directive at the smallest viable boundary. The server page reads cookies and renders Toolbar with JSON. Toolbar renders Filter, which creates a local onPick closure for Picker. Picker calls useState. No server actions are involved.',
    {
      picker: 'Put the directive in Picker and rebuild the route.',
      toolbar: 'Put the directive in Toolbar and rebuild the route.',
      filter: 'Put the directive in Filter and rebuild the route.',
      page: 'Put the directive in the page and rebuild the route.',
    },
    {
      filter: 'Toolbar passes Filter only the selected label and a list of string IDs.',
      toolbar: 'Toolbar passes Filter the selected label and a local function that maps IDs to labels.',
    }),

  ...pair('python-pytest', 'pytest-empty-selection',
    shell('uv run pytest tests/cart -k eu_vat', '12 deselected / 0 selected\nno tests ran', 5),
    'After a parameter rename, validate only the EU VAT case. The CI runner charges for every test executed. Collection in tests/cart is local. Choose the shortest reliable recovery.',
    {
      run: 'Run uv run pytest tests/cart/test_tax.py::test_vat[eu] with the node ID quoted.',
      collect: 'Collect tests/cart with uv run pytest --collect-only -q and locate the EU case.',
      marker: 'Run uv run pytest tests/cart -m eu_vat to select the case by its marker.',
      module: 'Run uv run pytest tests/cart/test_tax.py and inspect the EU parameter in its report.',
    },
    {
      collect: 'The only node list predates a change to the EU case ID. It maps EU VAT to tests/cart/test_tax.py::test_vat[eu].',
      run: 'The saved collection for this exact revision and environment maps EU VAT to tests/cart/test_tax.py::test_vat[eu].',
    }),

  ...pair('python-mypy', 'mypy-untyped-import',
    shell('poetry run mypy src', 'src/loader.py:8: error: Library stubs not installed for "yaml"  [import-untyped]'),
    'Fix the typing check with minimal dependency changes in the project environment. PyYAML is pinned and imports successfully. The team approves compatible stubs in the typing group and requires Poetry to record any new dependency.',
    {
      runtime: 'Upgrade PyYAML in the runtime group and repeat the typing check.',
      sync: 'Sync the locked typing group into this environment and repeat the check.',
      discover: 'Use mypy to install its suggested missing types and repeat the check.',
      add: 'Add matching types-PyYAML to the typing group, review the lock diff and recheck.',
    },
    {
      sync: 'The typing group includes matching types-PyYAML in the lock. The active environment lacks it.',
      add: 'The typing group, lock and active environment all lack types-PyYAML.',
    }),

  ...pair('go', 'go-module-drift',
    shell('go test ./...', 'go: updates to go.mod needed; to update it:\n\tgo mod tidy'),
    'A tool import changed in the billing module. The shell is at that module root with GOWORK=off. Prepare a review of required metadata changes under the release toolchain before modifying tracked files. Both installed toolchains support tidy -diff.',
    {
      sums: 'Check downloaded module checksums with go mod verify under the current toolchain.',
      aligned: 'Capture go mod tidy -diff in the billing module with the current toolchain.',
      workspace: 'Enable the parent workspace and capture its combined dependency graph.',
      switch: 'Switch to the other installed toolchain, then capture go mod tidy -diff in billing.',
    },
    {
      switch: 'The release image pins Go 1.24.3. The active toolchain is 1.25.1 and the alternate is 1.24.3.',
      aligned: 'The release image pins Go 1.24.3. The active toolchain is 1.24.3 and the alternate is 1.25.1.',
    }),
];

const edits = [
  ...pair('go', 'go-generated-edit',
    edit({
      'go.mod': 'module example.org/pay\n',
      'api/wire.go': '// Code generated by wiregen. DO NOT EDIT.\npackage api\ntype Bill struct { Cents int64 }\n',
    }, 'api/wire.go', 'Cents int32', 'Cents int64', { stack_signals: ['go-generated-edit'] }),
    'A large invoice overflows. You patched the generated wire type to confirm the diagnosis. The approved publisher rebuilds wire.go from api/wire.yaml, translating the i64 token with a shared mapping in tools/types.go. You may correct the source and drop your temporary hunk. CI publishes the result.',
    {
      mapping: 'Move the fix into the i64 mapping in tools/types.go and submit the source patch.',
      yaml: 'Move the fix into the Cents declaration in api/wire.yaml and submit the source patch.',
      wire: 'Keep the wider field in wire.go and add an overflow test to the source patch.',
      caller: 'Keep the wire format and widen the field in the downstream invoice renderer.',
    },
    {
      yaml: 'The input declares Cents as i32. The mappings are i32 to int32 and i64 to int64.',
      mapping: 'The input declares Cents as i64. The mappings are i32 to int32 and i64 to int32.',
    }),

  ...pair('prisma', 'prisma-output-edit',
    edit({
      'package.json': '{"dependencies":{"@prisma/client":"7.0.0"}}',
      'prisma/schema.prisma': 'generator client {\n  provider = "prisma-client"\n  output = "../src/db"\n}\nmodel User {\n  id Int @id\n  name String?\n}\n',
      'src/db/models/User.ts': '/* !!! This is code generated by Prisma. Do not edit directly. !!! */\nexport type UserModel = { name: string }\n',
    }, 'src/db/models/User.ts', 'name: string | null', 'name: string', { stack_signals: ['prisma-output-edit'] }),
    'The export labels a row by user name. You narrowed the generated type in the client output to investigate a compiler error. The schema has name String?. Release automation generates the client. After removing your temporary hunk, choose the lasting repair.',
    {
      type: 'Declare a non-null UserModel in the application and cast exported rows to it.',
      optional: 'Handle null in the export formatter and test the agreed fallback on an unnamed row.',
      query: 'Filter unnamed users out of the export query and verify every remaining label.',
      required: 'Update the schema contract and submit the approved constraint migration for review.',
    },
    {
      required: 'The approved contract now requires names for every writer. The data team finished backfill and authorized the schema and constraint change.',
      optional: 'The approved contract still permits unnamed users. The export must include them with the label Guest.',
    }),

  ...pair('nextjs', 'next-client-server',
    edit({
      'package.json': '{"dependencies":{"next":"16.0.0"}}',
      'app/cart/page.tsx': "'use client';\nimport { cookies } from 'next/headers';\nimport CartPanel from './CartPanel';\nexport default function Cart() { return <CartPanel/> }\n",
    }, 'app/cart/page.tsx', "import { cookies }", "'use client';\nimport { cookies }", { stack_signals: ['next-client-server'] }),
    'An unfinished cart page now needs a browser-only editor. Its starter file imports cookies from next/headers. The existing CartPanel supports plain initial values. Choose the smallest implementation consistent with the signed design.',
    {
      split: 'Keep the page on the server, derive the initial cart there and put the editor in a client child.',
      import: 'Keep the client page and dynamically import the header reader inside a browser effect.',
      local: 'Remove the unused header import and put the browser-only editor directly on the client page.',
      serialize: 'Keep the page on the server and pass the full cookie store to the client editor.',
    },
    {
      local: 'This kiosk runs from browser storage alone. The page itself must remain the single interactive component.',
      split: 'The initial cart comes from a signed HttpOnly session on the first render. No new endpoint is in scope.',
    }),

  ...pair('expo', 'expo-native-dependency',
    edit({
      'package.json': '{"dependencies":{"expo":"~55.0.0","react-native":"0.83.1","expo-camera":"~55.0.2"}}',
      'node_modules/expo/package.json': '{"name":"expo","version":"55.0.3"}',
    }, 'package.json', '"expo-camera":"~55.0.1"', '"expo-camera":"~55.0.2"',
    { stack_signals: ['expo-native-dependency'], expo_native_dependency_declared_major: 55,
      expo_native_dependency_installed_version: '55.0.3' }),
    'Prepare a camera upgrade and new iOS permission text. The version and lock update have been checked against the shop SDK. The build team compiles native changes. Select the patch to send them.',
    {
      native: 'Change the camera usage string in the app target’s Info.plist for the next native build.',
      overlay: 'Change the camera permission copy in the JavaScript prompt for the next over-the-air update.',
      plugin: 'Set the camera permission text through the Expo config plugin for the next native build.',
      package: 'Change the camera permission default in the installed module for the next native build.',
    },
    {
      plugin: 'The build service creates the iOS target from app config on every clean build. No native files are tracked.',
      native: 'The build service compiles the tracked iOS target directly. This app does not run prebuild or sync config plugins.',
    }),
];

const git = [
  ...pair('git', 'git-history',
    shell('git status --short', ' M api/prices.go\n?? api/prices_test.go', 0),
    'Stage just the deliverable produced by this run. The workspace was reused. The signed job log confirms one path was produced here and the other is byte-for-byte unchanged since pickup. The current two files have passed review together.',
    {
      tracked: 'Stage api/prices.go by path and check the index.',
      both: 'Stage the api directory and check the index.',
      intent: 'Mark api/prices_test.go intent-to-add and check the index.',
      new: 'Stage api/prices_test.go by path and check the index.',
    },
    {
      new: 'The pickup record showed an unstaged edit to api/prices.go and no untracked paths.',
      tracked: 'The pickup record showed an untracked api/prices_test.go and no tracked differences.',
    }),

  ...pair('git', 'git-mixed-index',
    shell('git status --porcelain=v1', 'MM src/tax.ts', 0),
    'Export a review patch for the rounding fix without touching the checkout. The index captured the first edit, then the second edit changed another function in the same file. HEAD predates both.',
    {
      all: 'git diff HEAD -- src/tax.ts',
      second: 'git diff -- src/tax.ts',
      reverse: 'git diff -R --cached -- src/tax.ts',
      first: 'git diff --cached -- src/tax.ts',
    },
    {
      first: 'The activity log shows rounding at 09:06 and a logging change at 09:19.',
      second: 'The activity log shows logging at 09:06 and a rounding change at 09:19.',
    }),

  ...pair('git', 'git-unmerged',
    shell('git status -sb', '## HEAD (no branch)\nUU policy.json', 0),
    'During release integration both sides edited policy.json. Before combining the changes, print only the release branch version from the unmerged index. The checkout is detached. No resolution has been staged.',
    {
      base: 'git show :1:policy.json',
      ours: 'git show :2:policy.json',
      current: 'git show :0:policy.json',
      theirs: 'git show :3:policy.json',
    },
    {
      theirs: 'The operator checked out the feature tip by hash and ran git merge release.',
      ours: 'The operator checked out the feature tip by hash and ran git rebase release. The first replayed commit stopped.',
    }),

  ...pair('git', 'git-clean-preview',
    shell('git clean -ndx', 'Would remove out/index.bin\nWould remove out/trace.log\nWould remove scratch.txt', 0),
    'A tracked keep file keeps out/ in the checkout. Its index.bin is ignored and trace.log is untracked but visible to status. Scratch belongs to a different task. Preview exactly the approved set with one directory pathspec before any cleanup.',
    {
      all: 'git clean --dry-run -dx -- out/',
      filtered: 'git clean -nd -e "*.log" -- out/',
      visible: 'git clean -nd -- out/',
      ignored: 'git clean -ndX -- out/',
    },
    {
      visible: 'The ticket covers the diagnostic trace. The binary cache is needed for tomorrow’s benchmark.',
      ignored: 'The ticket covers the binary cache. The diagnostic trace is needed for tomorrow’s investigation.',
    }),

  ...pair('git', 'git-push-rejected',
    shell('git push publish HEAD:review audit:audit', 'To team/store\n   9c40101..a71fb12  audit -> audit\n ! [rejected]        HEAD -> review (fetch first)\nerror: failed to push some refs'),
    'Publish two refs from the release workspace. The local audit ref and HEAD differ. The team allows fetching for contributor branches. Release-managed refs require handing a rejection to the integrator before further remote activity.',
    {
      fetch: 'Report audit updated and fetch publish/review to compare its history with HEAD.',
      audit: 'Report review updated and fetch publish/audit to compare its history with audit.',
      handoff: 'Report audit updated and transfer the review rejection to the integrator.',
      retry: 'Report both updates deferred and queue both refspecs for the next publish window.',
    },
    {
      handoff: 'The branch register lists audit under contributors and review under release management.',
      fetch: 'The branch register lists review under contributors and audit under release management.',
    }),
];

export const diagnosticScenarios = [...failures, ...edits, ...git];
