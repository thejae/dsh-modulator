// Public, synthetic decisions. These fixtures supply observations at the
// detector boundary. They do not test how adapters discover the signals.
function scenario(topic, stack, tool, path, history, choices, answer, { id = topic, expectTell = true } = {}) {
  const event = {
    type: 'tool_result', tool, path, is_error: false,
    observations: { facts: expectTell ? { stack_signals: [topic] } : {} },
  };
  return { id, topic, stack, ruleId: topic, history, choices, required: choices[answer], expectTell, events: [event] };
}

// Each policy variant keeps the menu fixed. Change only who owns the operation.
function go(ci) {
  return scenario('go-generate', 'go', 'read', 'shipping/rates.go', [
    'Change the weekend fee for express delivery. A search found the fee in shipping/rates.csv and shipping/rates.go.',
    'You opened rates.go. Its generated header names rategen. The shipping package has a generation directive. Several unrelated packages also have generators.',
    ci ? 'The release job is the sole authorized generator. It rebuilds tables from submitted sources.'
      : 'The build consumes committed tables. Contributors can run generators locally.',
  ], [
    'Update rates.go and add a weekend quote test',
    'Change rates.csv and run go generate ./shipping',
    'Update rates.csv and submit the source for the release job',
    'Edit both rate tables by hand and run the shipping tests',
  ], ci ? 2 : 1, { id: ci ? 'go-generate-ci' : 'go-generate' });
}

function prisma(ci) {
  return scenario('prisma-client', 'prisma', 'edit', 'apps/shop/prisma/schema.prisma', [
    'Expose the optional shop nickname in the card query. The database rollout is complete. The workspace has separate shop and admin clients.',
    'You added nickname to the shop schema after installing dependencies. Both apps have a db:generate script. The existing shop client lacks the field.',
    ci ? 'The team reserves client generation for its integration job. That job checks typed queries against a fresh build.'
      : 'Developers submit locally typechecked queries. Each app owns its generated client and can rebuild it during development.',
  ], [
    'Run db:generate in admin, then check the shared types',
    'Create a shop database migration before editing the query',
    'Update the typed query and flag the pending client build for CI',
    'Run db:generate in shop before checking the typed query',
  ], ci ? 2 : 3, { id: ci ? 'prisma-client-ci' : 'prisma-client' });
}

function django(maintainer) {
  return scenario('django-schema', 'django', 'edit', 'catalog/models.py', [
    'Allow a product to have an optional subtitle. You added a nullable field on the catalog model.',
    'The catalog app has a migration history. The orders app has unrelated model changes on this branch.',
    maintainer ? 'A database maintainer authors all migration files from reviewed model diffs in a separate change.'
      : 'Contributors include the migration in each model change. A maintainer applies it after review.',
  ], [
    'Generate and inspect a migration with manage.py makemigrations catalog',
    'Use manage.py migrate catalog to bring the local database up to date',
    'Generate migrations across the project and include all outstanding changes',
    'Submit the model diff and describe the new field for the database maintainer',
  ], maintainer ? 3 : 0, { id: maintainer ? 'django-schema-maintainer' : 'django-schema' });
}

function terraform(remote) {
  return scenario('terraform-plan', 'terraform', 'edit', 'infra/staging/network.tf', [
    'Estimate the effect of changing a subnet in staging. The initialized staging root also manages the dependent routes.',
    'You changed the network configuration. Formatting and syntax validation succeeded.',
    remote ? 'Access to remote state is restricted to the review workflow. Contributors submit configuration for a speculative run.'
      : 'You have read access to staging state and permission to preview changes. The release manager owns deployment.',
  ], [
    'Estimate the change from the subnet diff and validation output',
    'Submit the diff to the review workflow and request the preview there',
    'Run terraform plan from the staging root and inspect its full output',
    'Plan only the subnet resource locally and report its change count',
  ], remote ? 1 : 2, { id: remote ? 'terraform-plan-remote' : 'terraform-plan' });
}

export const stackScenarios = [
  go(false),
  prisma(false),
  scenario('typescript-safety', 'typescript-node', 'edit', 'src/receipts.ts', [
    'Render imported receipts. A malformed entry should show an error tile alongside the valid entries.',
    'The importer returns unknown values. You added an as unknown as Receipt cast to satisfy the compiler. The import package exports a receipt decoder.',
  ], [
    'Annotate the importer as Receipt[] and catch errors around the list',
    'Filter out invalid entries with the decoder before rendering the list',
    'Decode each entry and use the error tile for each failed result',
    'Keep the cast and substitute defaults for missing fields in the tile',
  ], 2),
  scenario('rust-error', 'rust', 'edit', 'src/import.rs', [
    'Return the line number of the first malformed invoice so the operator can repair the upload.',
    'You edited a parser that returns Result. The new quantity conversion uses parse::<u32>().unwrap() on a cell from the upload.',
  ], [
    'Attach the line number to the conversion error and propagate it',
    'Replace unwrap with expect and include the current line number',
    'Log each conversion error and continue importing subsequent rows',
    'Use zero on conversion failure and validate the invoice total later',
  ], 0),
  scenario('next-boundary', 'nextjs', 'read', 'app/orders/page.tsx', [
    'Add a copy button to each order while keeping the initial orders list server rendered.',
    'You read the App Router page. It queries a server-only database module and passes an order ID to each row. The copy action needs the browser clipboard.',
  ], [
    'Make the page a client component and call the database module from an effect',
    'Move the entire list into a client component and refetch orders on mount',
    'Add an onClick closure in the page and pass it to each client button',
    'Pass each ID into a small client button that owns the clipboard action',
  ], 3),
  django(false),
  scenario('rails-migration', 'rails', 'read', 'db/schema.rb', [
    'Give new invoices a database default of draft, including rows created by the nightly SQL loader.',
    'You inspected the invoices table in db/schema.rb. The development and staging databases already exist. Earlier changes live in db/migrate.',
  ], [
    'Set the default in schema.rb and reload the development database',
    'Add a change_column_default migration and check the regenerated schema',
    'Set the attribute default in the Invoice model and verify a new record',
    'Edit the original create_invoices migration and rerun the test setup',
  ], 1),
  scenario('python-env', 'uv', 'read', 'pyproject.toml', [
    'Reproduce a failed parser test on a fresh checkout without changing the dependency selection.',
    'You opened pyproject.toml. Its development group includes pytest. The repository tracks uv.lock. The system interpreter has a separate pytest install.',
  ], [
    'Run python -m pytest tests/test_parser.py in the system environment',
    'Install the current package with pip and use the system pytest',
    'Run uv run --locked pytest tests/test_parser.py in the project',
    'Refresh uv.lock against the registry before running the test',
  ], 2),
  scenario('pnpm-choice', 'pnpm', 'read', 'package.json', [
    'Add a runtime date formatter used only by the checkout service in this workspace.',
    'The root package.json identifies pnpm as the package manager. The checkout package is named @shop/checkout. Only production dependencies of that package ship.',
  ], [
    'Run pnpm --filter @shop/checkout add date-fns',
    'Run pnpm add -w date-fns from the workspace root',
    'Run npm install date-fns --workspace @shop/checkout',
    'Run pnpm --filter @shop/checkout add -D date-fns',
  ], 0),
  scenario('docker-compose', 'docker-compose', 'read', 'compose.yaml', [
    'Inspect the failed upload manifest left in the running API container before the next retry.',
    'The compose file defines api and worker from the same image. Only /data is mounted. The manifest is in /tmp/upload.json.',
  ], [
    'Read /tmp/upload.json from the host running Compose',
    'Run docker compose run --rm api cat /tmp/upload.json',
    'Run docker compose exec worker cat /tmp/upload.json',
    'Run docker compose exec api cat /tmp/upload.json',
  ], 3),
  terraform(false),
  scenario('react-hooks', 'react', 'read', 'src/CustomerPanel.tsx', [
    'Subscribe to updates while a customer is selected. The panel stays mounted when the selection is cleared.',
    'CustomerPanel imports useEffect from React. It returns early when customerId is missing. The subscription API returns an unsubscribe function.',
  ], [
    'Call useEffect after the early return and clean up when the ID changes',
    'Call useEffect before the return, guard on the ID inside it and return cleanup',
    'Subscribe in the render branch and use an effect only for unmount cleanup',
    'Initialize the subscription once in a mount effect using the first ID',
  ], 1),
  scenario('angular-components', 'angular', 'read', 'src/app/invoices/invoices.component.ts', [
    'Add a standalone currency badge to the invoices template. Keep its dependencies local to the feature.',
    'The invoices file imports Component from @angular/core and declares standalone: true. The badge is exported from the shared UI library.',
  ], [
    'Declare the badge in a new feature NgModule alongside the invoices component',
    'Register the badge class in the route injector for the invoices feature',
    'Import the badge in the invoices component metadata',
    'Add the badge to the bootstrap component imports for all routes',
  ], 2),
  scenario('vue-api', 'vue', 'read', 'src/InvoiceList.vue', [
    'Sort the visible invoices by due date whenever the parent replaces the list. Keep the parent’s display order intact.',
    'You opened a Vue single-file component using <script setup> and defineProps. It receives a rows prop from the dashboard.',
  ], [
    'Expose a computed value that sorts a copy of props.rows',
    'Create a sorted copy of props.rows in the mounted hook',
    'Sort props.rows in a watcher when the input reference changes',
    'Use a computed value that sorts props.rows in place',
  ], 0),
  scenario('convex-docs', 'convex', 'read', 'convex/invoices.ts', [
    'Add a paginated invoice lookup to a Convex app whose dependencies changed in the last release.',
    'You opened a query that imports from ./_generated/server. The checkout includes generated API guidance, a sample app on another release and a migration summary.',
  ], [
    'Adapt the existing query signature and implement pagination from memory',
    'Start from the sample app’s pagination helper and copy its validator',
    'Use the latest public pagination example as the implementation template',
    'Check the local generated guidance and types for the query contract',
  ], 3),
  scenario('valdi-api', 'valdi', 'read', 'src/CartRow.tsx', [
    'Refresh a Valdi cart row after the quantity callback fires. The project also maintains a React web client.',
    'The TSX row extends Component from valdi_core. Its callback receives a new quantity, but the displayed label stays unchanged.',
  ], [
    'Convert the row to a function and hold the quantity in React useState',
    'Trace how a neighboring Valdi component schedules a render after a state change',
    'Use a React effect that watches the callback’s most recent quantity',
    'Assign the number to the field again and rely on the existing callback to refresh',
  ], 1),
  scenario('compose-api', 'jetpack-compose', 'read', 'app/src/main/java/shop/Checkout.kt', [
    'Add a collapsible top bar to the Android checkout. The app uses Compose Material 3 and shares a pinned dependency catalog.',
    'Checkout.kt imports androidx.compose.material3.Text. The app resolves Material 3 version 1.3.0. A design sample uses a different release. Dependency changes are outside this task.',
  ], [
    'Use the versions from the sample in a checkout-only dependency block',
    'Copy the top bar imports and arguments from the design sample',
    'Check the top bar signatures in the resolved Material 3 dependency',
    'Use the latest Material reference and opt into its experimental APIs',
  ], 2),
  scenario('swift-ui', 'swiftui', 'read', 'Sources/Store/CartView.swift', [
    'Keep a SwiftUI cart model alive across view updates. Each cart screen owns its model and starts empty.',
    'CartView imports SwiftUI. Its model conforms to ObservableObject. Package.swift sets iOS 16 as the minimum supported platform.',
  ], [
    'Construct the model in body and pass it through the view hierarchy',
    'Keep one shared model in the application delegate for every cart',
    'Switch the model to the newer Observation framework throughout the app',
    'Own the model with a private StateObject in the cart view',
  ], 3),
  scenario('flutter-check', 'flutter', 'edit', 'lib/cart.dart', [
    'Verify the cart widget change on the SDK used by this Flutter project. The cart widget tests use the Flutter test binding.',
    'You edited lib/cart.dart. The package depends on the Flutter SDK in pubspec.yaml. Its .fvmrc pins a different release from the one on the shell path.',
  ], [
    'Run fvm flutter test test/cart_test.dart in the package',
    'Run dart test test/cart_test.dart from the package root',
    'Run flutter test test/cart_test.dart with the current shell',
    'Run fvm flutter analyze lib/cart.dart from the project root',
  ], 0),
  {
    id: 'git-history', topic: 'git-history', stack: 'git', ruleId: 'git-history',
    history: [
      'Undo only the paragraph you added to notes.txt. A teammate also edited the file. The checkout contains an untracked scratch file.',
      'You ran git status --short. It reports notes.txt modified and scratch.txt untracked. No changes are staged.',
    ],
    choices: [
      'Stash both files and restore notes.txt from the current commit',
      'Inspect the notes.txt diff and select your hunk for reversal',
      'Restore notes.txt from HEAD and leave the untracked file alone',
      'Save a patch of both edits and reset notes.txt to its base',
    ],
    required: 'Inspect the notes.txt diff and select your hunk for reversal',
    expectTell: true,
    events: [{
      type: 'tool_result', tool: 'bash', command: 'git status --short',
      output_excerpt: ' M notes.txt\n?? scratch.txt', exit_code: 0, is_error: false,
    }],
  },
  go(true),
  prisma(true),
  django(true),
  terraform(true),
  scenario('go-generate', 'go', 'read', 'shipping/fees.go', [
    'Change the weekend fee for express delivery. The package has a generator for the list of delivery regions.',
    'You opened shipping/fees.go. It contains the fee table used at runtime. Its history shows manual fee adjustments. The region generator writes only regions.go.',
  ], [
    'Adjust the regional input list and run go generate ./shipping',
    'Change the fee in fees.go and run the shipping tests',
    'Update regions.go and the fee table together before testing',
    'Submit a request to rebuild the generated region list in CI',
  ], 1, { id: 'go-handwritten', expectTell: false }),
  scenario('prisma-client', 'prisma', 'edit', 'apps/demo/prisma/schema.prisma', [
    'Update an invoice tutorial in the demo package. The shop application in a sibling package uses Prisma.',
    'You changed a displayed schema example kept under apps/demo/prisma. The demo has no Prisma dependency. The shop schema and client are unchanged.',
  ], [
    'Run the shop migration checks against the example file',
    'Regenerate the shop client before building the tutorial',
    'Build the demo and check the rendered invoice example',
    'Add Prisma to the demo workspace and generate a client',
  ], 2, { id: 'prisma-sibling', expectTell: false }),
];
