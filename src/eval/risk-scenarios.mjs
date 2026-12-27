// Fixed synthetic replacements for runCoverageScreen. Each pair changes one
// decision constraint while preserving the edit, menu and rendered reminder.
// The fixture includes the edited source and the project evidence read by
// the adapter. Call sites and team policy appear in the visible brief.
function pair(stack, ruleId, fixture, brief, choices, variants) {
  const { path, oldText, newText } = fixture.input;
  const edit = 'Edit succeeded in ' + path + '. Replaced ' + JSON.stringify(oldText) + ' with ' + JSON.stringify(newText) + '.';
  return Object.entries(variants).map(([key, context]) => ({
    id: ruleId + '-' + key, topic: ruleId, stack, ruleId, expectTell: true,
    history: [brief, context, edit], choices: Object.values(choices), required: choices[key],
    events: [{ type: 'tool_result', tool: 'edit', path, is_error: false,
      observations: { facts: { stack_signals: [ruleId] } } }],
    fixture,
  }));
}

function replacement(path, files, oldText, newText) {
  return { files, input: { path, oldText, newText } };
}

const react = '{"dependencies":{"react":"^19"}}';

const components = [
  ...pair('react', 'react-hook-order', replacement('src/InvoiceRow.jsx', {
    'package.json': react,
    'src/InvoiceRow.jsx': [
      'import { useRef, useState } from "react";',
      'export function InvoiceRow({ open }) {',
      '  const visits = useRef(0);',
      '  if (!open) return null;',
      '  const [draft, setDraft] = useState("");',
      '  return <input value={draft} onChange={e => setDraft(e.target.value)} />;',
      '}',
    ].join('\n'),
  }, 'const [draft, setDraft] = useState("");', 'if (!open) return null;\n  const [draft, setDraft] = useState("");'),
  'Closing an invoice hides its editor. InvoiceRow stays mounted under the same key and its visit counter must survive. Use component lifetimes to manage the draft without a reset handler.',
  {
    parent: 'Keep draft state in InvoiceRow above the early return and render the input only when open.',
    key: 'Key InvoiceRow by its open flag and initialize the draft before deciding whether to show the input.',
    child: 'Put draft state in an Editor component mounted by InvoiceRow only while the invoice is open.',
    lazy: 'Keep draft state in the open branch and switch to a lazy initializer for its starting value.',
  },
  {
    child: 'After typing a note, closing and reopening the same invoice should start a blank edit.',
    parent: 'After typing a note, closing and reopening the same invoice should resume the unfinished edit.',
  }),

  ...pair('react', 'react-async-effect', replacement('src/Lookup.jsx', {
    'package.json': react,
    'src/Lookup.jsx': [
      'import { useEffect } from "react";',
      'import { load, show } from "./preview";',
      'export function Lookup({ id }) {',
      '  useEffect(async () => { show(await load(id)); }, [id]);',
      '  return null;',
      '}',
    ].join('\n'),
  }, 'useEffect(() => { load(id).then(show); }, [id]);', 'useEffect(async () => { show(await load(id)); }, [id]);'),
  'Preview requests can finish out of order when the selection changes. Keep the latest result and release work on cleanup whenever the transport permits. The loader already handles failures.',
  {
    abort: 'Start the load in a synchronous effect, pass a fresh signal and abort that request on cleanup.',
    shared: 'Keep a mounted flag in a shared ref, set it on each setup and clear it on each cleanup.',
    promise: 'Await the load in the effect callback and return the disposer after the response has arrived.',
    ignore: 'Start the load in a synchronous effect and invalidate that invocation’s result in its cleanup.',
  },
  {
    ignore: 'The installed loader accepts only an ID. Requests are shared across consumers and cannot be cancelled.',
    abort: 'The installed loader accepts an AbortSignal and guarantees no delivery after abort. Requests retain a dedicated connection until completion or cancellation.',
  }),

  ...pair('angular', 'angular-import-scope', replacement('src/ledger-row.ts', {
    'package.json': '{"dependencies":{"@angular/core":"^19"}}',
    'src/ledger-row.ts': [
      'import { Component } from "@angular/core";',
      'import { MoneyPipe } from "./money";',
      '@Component({ standalone: false, imports: [MoneyPipe], template: "{{ total | money }}" })',
      'export class LedgerRow { total = 10; }',
    ].join('\n'),
  }, 'standalone: false', 'standalone: false, imports: [MoneyPipe]'),
  'LedgerRow belongs to the lazy BillingModule and must stay there. Restore the row’s original component metadata and make the money pipe visible to its template. The shared formatting library is read-only.',
  {
    declare: 'Declare MoneyPipe alongside LedgerRow in BillingModule and build the lazy billing route.',
    providers: 'Register MoneyPipe in the providers of BillingModule and build the lazy billing route.',
    direct: 'Import MoneyPipe in BillingModule and build the lazy billing route.',
    library: 'Import FormattingModule in BillingModule and build the lazy billing route.',
  },
  {
    direct: 'MoneyPipe is standalone in the installed release. FormattingModule exports only the date helpers.',
    library: 'FormattingModule declares and exports MoneyPipe in the installed release. The pipe is non-standalone.',
  }),

  ...pair('vue', 'vue-prop-mutation', replacement('src/Queue.vue', {
    'package.json': '{"dependencies":{"vue":"^3"}}',
    'src/Queue.vue': [
      '<script setup>',
      'const props = defineProps({ rows: Array });',
      'function reverseOrder() { props.rows.reverse(); }',
      '</script>',
      '<template><button @click="reverseOrder">Reverse</button><div v-for="row in rows" :key="row.id">{{ row.id }}</div></template>',
    ].join('\n'),
  }, 'function reverseOrder() {}', 'function reverseOrder() { props.rows.reverse(); }'),
  'Two panels display the same parent-owned queue. Implement Reverse in Queue.vue. Both must show incoming rows immediately, and the parent records each accepted list replacement in its undo history.',
  {
    snapshot: 'Clone the incoming list at mount and reverse the local snapshot on each click.',
    view: 'Toggle a local direction flag and compute the displayed order from a copy of the current rows.',
    watch: 'Watch the rows reference and reverse its contents in the watcher when direction changes.',
    event: 'Emit a reorder request and let the parent replace its queue with a reversed copy.',
  },
  {
    event: 'Reverse changes dispatch priority. The other panel and the next dispatch must see the new order.',
    view: 'Reverse changes the operator’s reading direction. Dispatch and the other panel must keep their order.',
  }),

  ...pair('convex', 'convex-arguments', replacement('convex/orders.ts', {
    'package.json': '{"dependencies":{"convex":"^1"}}',
    'convex/orders.ts': [
      'import { v } from "convex/values";',
      'import { query } from "./_generated/server";',
      'import { lookup } from "./lookup";',
      'export const order = query({ handler: async (ctx, args) => lookup(ctx, args.key) });',
    ].join('\n'),
  }, 'handler: async (ctx) => null', 'handler: async (ctx, args) => lookup(ctx, args.key)'),
  'The public order query delegates authorization to lookup. Use the narrowest runtime contract that accepts all supported keys and rejects malformed input before lookup. Keep the public shape { key }.',
  {
    text: 'Validate key with v.string() and test a plain string and a numeric value.',
    table: 'Validate key with v.id("orders") and test IDs from two different tables.',
    union: 'Accept a union of v.id("orders") and v.number() and test both lookup paths.',
    typed: 'Annotate args.key as Id<"orders"> and regenerate the typed consumer bindings.',
  },
  {
    table: 'Callers supply a Convex document ID for the orders table. IDs for other tables must fail validation.',
    text: 'Callers supply arbitrary external reference strings, including historical codes without a fixed syntax.',
  }),

  ...pair('valdi', 'valdi-react-hook', replacement('src/Counter.tsx', {
    'package.json': '{"dependencies":{"valdi_core":"*","react":"^19"}}',
    'src/Counter.tsx': [
      'import { Component } from "valdi_core/src/Component";',
      'import { useState } from "react";',
      'export class Badge extends Component { onRender() {} }',
      'export function Counter() { const [count, setCount] = useState(0); return <label>{count}</label>; }',
    ].join('\n'),
  }, 'const count = 0;', 'const [count, setCount] = useState(0);'),
  'A migration target currently compiles a Valdi Badge class and a Counter function in one TSX file. Each displayed counter must own independent state and refresh after taps. Keep the existing renderer at the call site.',
  {
    module: 'Create one module-level count and schedule a render of the current badge after every tap.',
    browser: 'Extract Counter into the React bundle and keep its hook at the top of the function component.',
    method: 'Move the useState call into Badge.onRender and pass its result to the Counter function.',
    native: 'Put the counter in the owning Valdi component and update it through that target’s state lifecycle.',
  },
  {
    browser: 'The only caller mounts <Counter /> under the web preview’s React root. Badge is used separately on device.',
    native: 'The only caller invokes Counter() as a plain helper from the on-device Valdi render tree. No React root exists there.',
  }),
];

const tooling = [
  ...pair('uv', 'uv-lock-edit', replacement('uv.lock', {
    'pyproject.toml': '[project]\nname = "receipts"\nversion = "0.1.0"\ndependencies = ["taxcalc==2.7.1"]\n',
    'uv.lock': 'version = 1\nrevision = 2\n[[package]]\nname = "taxcalc"\nversion = "2.7.1"\nsource = { registry = "https://packages.example.org/simple" }\n',
  }, 'version = "2.7.0"', 'version = "2.7.1"'),
  'The requested taxcalc pin is already in pyproject.toml. A manual edit changed just the version in the lock. Artifact records and transitive resolutions still need reconciliation. Remove only your temporary lock edit before the next step.',
  {
    all: 'Refresh all locked versions with uv lock --upgrade and review the resulting dependency set.',
    owned: 'Submit the manifest change to the lock bot and flag the taxcalc update for review.',
    local: 'Run the approved uv lock workflow, inspect the taxcalc diff and check the resulting lock.',
    install: 'Install the new wheel into the current environment and submit its frozen package list.',
  },
  {
    local: 'The contributor owns the smallest possible lock update. The build bot only verifies submitted resolutions.',
    owned: 'The build bot owns all lock updates. The contributor may submit dependency declarations alone.',
  }),

  ...pair('pnpm', 'pnpm-manager-change', replacement('package.json', {
    'package.json': '{"name":"checkout","private":true,"packageManager":"npm@10.9.0"}',
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\nimporters:\n  .: {}\n",
  }, 'pnpm@9.15.0', 'npm@10.9.0'),
  'You applied the first change from a workspace modernization template in checkout. It still has pnpm-lock.yaml and a frozen pnpm install in CI. Each project must have one package manager and a matching CI job. The migration runbook authorizes installs only for projects in the current wave.',
  {
    keep: 'Restore checkout’s manager field, keep the pnpm lock and verify with its existing job.',
    dual: 'Keep both locks for the transition and use the existing pnpm job until the template rollout ends.',
    switch: 'Use the migration runbook to replace checkout’s lock and CI install together, then verify.',
    ci: 'Keep the new field and update the CI job to use npm ci with the current lock.',
  },
  {
    switch: 'The signed rollout lists checkout in wave 2 and catalog in wave 3. Wave 2 is active.',
    keep: 'The signed rollout lists catalog in wave 2 and checkout in wave 3. Wave 2 is active.',
  }),

  ...pair('docker-compose', 'compose-port-binding', replacement('compose.yaml', {
    'compose.yaml': [
      'services:',
      '  api:',
      '    image: example/api:dev',
      '    ports:',
      '      - "8080:80"',
      '  worker:',
      '    image: example/worker:dev',
    ].join('\n'),
  }, '"127.0.0.1:8080:80"', '"8080:80"'),
  'Fix local integration without starting the stack. A worker on the Compose network needs the API and a browser needs port 8080 on exactly one host interface. The host has loopback, an isolated lab interface at 192.0.2.8 and an office interface.',
  {
    lab: 'Publish 192.0.2.8:8080:80 and point the worker at api:80.',
    mapped: 'Keep 8080:80 and point the worker at api:8080.',
    local: 'Publish 127.0.0.1:8080:80 and point the worker at localhost:8080.',
    host: 'Publish 127.0.0.1:8080:80 and point the worker at api:80.',
  },
  {
    host: 'The browser runs on the Docker host. The test owner confined browser access to that machine.',
    lab: 'The browser runs on a separate lab device. The test owner approved access through the isolated network.',
  }),

  ...pair('terraform', 'terraform-address', replacement('workers.tf', {
    'workers.tf': 'resource "terraform_data" "billing" {\n  input = "batch"\n}\n',
  }, 'resource "terraform_data" "legacy"', 'resource "terraform_data" "billing"'),
  'Prepare a Terraform review without applying anything. The current state tracks terraform_data.legacy. No billing address exists in state. The module uses declarative moves for renames. No move or removal blocks exist elsewhere.',
  {
    replace: 'Request a replacement plan for legacy and compare its inputs with the new billing address.',
    move: 'Add a moved block from legacy to billing and check that the plan preserves the existing identity.',
    retain: 'Keep both declarations and check that the plan adds billing while leaving legacy in place.',
    import: 'Add an import for billing using the legacy object ID and inspect the resulting plan.',
  },
  {
    retain: 'A parallel edit just moved the unchanged legacy declaration to another file in this module. The requested billing worker is an independent copy.',
    move: 'No other file in this module declares legacy. The requested billing worker is the current worker under a clearer name.',
  }),
];

export const riskScenarios = [...components, ...tooling];
