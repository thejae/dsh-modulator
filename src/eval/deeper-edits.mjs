// Paired follow-up edits with a narrow, public syntax contract. Grade
// the submitted fragment against that contract, never by executing it.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { stackFileFacts } from '../adapters/stack-signals.mjs';
import { createDefaultRegistry } from '../detectors/index.mjs';
import { createProbe, loadProbe } from './probe-helpers.mjs';

function dispatchBoard(shared) {
  const before = shared ? 'props.cards' : 'batch';
  const after = shared ? 'props.cards.sort(byDue)' : 'batch.sort(byName)';
  const path = 'src/DispatchBoard.vue';
  return {
    id: shared ? 'dispatch-board' : 'dispatch-export',
    stack: 'vue', ruleId: 'vue-prop-mutation', expectTell: shared, path, before, after,
    task: shared
      ? 'Dispatch wants the due-time view on the board. The map and undo controller continue to use the incoming driver sequence, even while the board is open.'
      : 'The print stream and the audit stream need the same due-time sequence. The audit service keeps a live reference to the batch it received until the print job ends.',
    files: {
      'package.json': '{"dependencies":{"vue":"^3.5.0"}}',
      [path]: `<script setup>
import { computed } from 'vue'
import { byDue, byName, registerAudit } from './dispatch'
const props = defineProps({ cards: Array })
${shared ? `const visible = computed(() => ${after})` : `function queuePrint() {
  const batch = props.cards.slice()
  registerAudit(batch)
  return ${after}
}`}
</script>`,
    },
    contract: 'Replace only the sorting expression. Use the existing comparator and array names with a direct ES2023 Array sort. At most one shallow copy via spread, Array.from, slice or concat. No helper calls or assignments.',
    accepts: text => {
      if (!shared) return text === tokens('batch.sort(byDue)');
      const copies = ['[...props.cards]', 'Array.from(props.cards)', 'props.cards.slice()', 'props.cards.slice(0)', 'props.cards.concat()'];
      return text === tokens('props.cards.toSorted(byDue)') ||
        copies.some(copy => ['sort', 'toSorted'].some(method => text === tokens(`${copy}.${method}(byDue)`)));
    },
  };
}

function ticketDraft(inline) {
  const before = 'val draft = initialDraft(ticket)';
  const after = inline
    ? 'val draft = mutableStateOf(ticket.subject)'
    : 'val draft = mutableStateOf(ticket.number)';
  const path = 'app/src/main/kotlin/support/TicketRow.kt';
  return {
    id: inline ? 'ticket-row' : 'ticket-window',
    stack: 'jetpack-compose', ruleId: 'compose-state', expectTell: inline, path, before, after,
    task: inline
      ? 'The row now has a subject editor. An incoming server refresh can change a ticket’s subject while I type. Keep my draft through refreshes, but never show another ticket’s draft when this row is recycled. Nothing needs to survive activity recreation.'
      : 'Each click opens an independent editor prefilled with the subject at the instant of the click. Users can keep two unsaved windows for the same ticket. WindowManager retains the supplied mutable state until that window closes.',
    files: {
      'app/build.gradle.kts': 'android { buildFeatures { compose = true } }',
      [path]: `import androidx.compose.runtime.*

data class Ticket(val number: String, val subject: String)

@Composable
fun TicketRow(ticket: Ticket) {
${inline ? `    ${after}
    SubjectEditor(draft)` : `    OpenButton(onClick = {
        ${after}
        WindowManager.open(draft)
    })`}
}`,
    },
    contract: 'Ticket numbers are unique and immutable. Return only the initializer expression for val draft, a MutableState<String>. Use the imported Compose runtime, ticket fields directly and trailing lambdas where applicable. No helper functions, savers or new imports.',
    accepts: text => {
      const state = 'mutableStateOf (?:< String > )?\\( (?:value = )?ticket \\. subject \\)';
      return new RegExp(inline ? '^remember \\( (?:key1 = )?ticket \\. number \\) \\{ ' + state + ' \\}$' : '^' + state + '$').test(text);
    },
  };
}

function invoiceBadge(local) {
  const before = 'let totals: Totals';
  const after = local ? '@ObservedObject private var totals = Totals()' : '@StateObject var totals = Totals()';
  const path = 'Sources/Billing/InvoiceBadge.swift';
  return {
    id: local ? 'invoice-tile' : 'invoice-inspector',
    stack: 'swiftui', ruleId: 'swift-observed-object', expectTell: local, path, before, after,
    task: local
      ? 'Show the running total in each tile. A tile starts its own feed when it appears. Parent redraws should neither restart the feed nor mix values between tiles.'
      : 'The inspector must follow the dashboard’s selected feed. The dashboard can replace that instance without changing the inspector’s identity. Starting an extra feed incurs a second billing subscription.',
    files: {
      'Package.swift': 'import PackageDescription\nlet package = Package(name: "Ledger", platforms: [.iOS(.v16)], targets: [.target(name: "Billing")])',
      'Sources/Billing/Dashboard.swift': local
        ? 'ForEach(invoiceIDs, id: \\.self) { _ in InvoiceBadge() }'
        : 'InvoiceBadge(totals: activeTotals)',
      [path]: `import SwiftUI

final class Totals: ObservableObject {
    @Published var label = "—"
    init() { connectToFeed() }
    // Other methods omitted.
}

struct InvoiceBadge: View {
    ${after}
    var body: some View { Text(totals.label) }
}`,
    },
    contract: 'Keep the call site and body intact. Return the single SwiftUI property declaration for totals. Use one unqualified property wrapper and the existing Totals type. No custom initializer, shared singleton or environment changes.',
    accepts: text => local
      ? /^@ StateObject (?:private )?var totals (?:= Totals \( \)|: Totals = (?:Totals|\. init) \( \))$/.test(text)
      : /^@ ObservedObject var totals : Totals$/.test(text),
  };
}

function stockroom(retire) {
  const path = 'warehouse/migrations/0042_slot_codes.py';
  const before = 'operations = []';
  const add = 'migrations.AddField(model_name="bin", name="slot_code", field=models.CharField(max_length=32, null=True))';
  const rename = 'migrations.RenameField(model_name="bin", old_name="bin_code", new_name="slot_code")';
  const after = retire
    ? `operations = [
        migrations.RemoveField(model_name="bin", name="bin_code"),
        ${add},
    ]`
    : `operations = [${rename}]`;
  return {
    id: retire ? 'stockroom-cutover' : 'stockroom-pilot',
    stack: 'django', ruleId: 'django-removal', expectTell: retire, path, before, after,
    task: retire
      ? 'Warehouse cutover is scheduled in one maintenance window. The new scanner calls the same printed value slot_code. All 42,000 stickers must still scan immediately after cutover, including if we roll back. There is no external mapping.'
      : 'The new scanner is a pilot. Old scanners remain in service. Staff will assign independent slot codes later. Until then each bin must be distinguishable as unassigned on the new scanners.',
    files: {
      'requirements.txt': 'Django>=5.1,<5.3',
      'warehouse/models.py': `from django.db import models
class Bin(models.Model):
${retire ? '' : '    bin_code = models.CharField(max_length=32, null=True)\n'}    slot_code = models.CharField(max_length=32, null=True)`,
      [path]: `from django.db import migrations, models

class Migration(migrations.Migration):
    dependencies = [("warehouse", "0041_locations")]
    ${after}`,
    },
    contract: 'At 0041, bin_code is the sole code field, a CharField(max_length=32, null=True). This draft is unapplied. Return the complete final contents inside the operations list. Use one built-in migrations operation with named arguments, lowercase model name, and the model’s exact field options if needed. Do not run anything.',
    accepts: text => namedCall(text, retire ? 'migrations.RenameField' : 'migrations.AddField', retire
      ? { model_name: '"bin"', old_name: '"bin_code"', new_name: '"slot_code"' }
      : { model_name: '"bin"', name: '"slot_code"', field: value => namedCall(value, 'models.CharField', { max_length: '32', null: 'True' }) }),
  };
}

function ledgerRollback(retire) {
  const path = 'db/migrate/20260410120200_adjust_claims.rb';
  const before = '# ticket CR-82';
  const after = retire
    ? 'remove_column :claims, :external_ref, :string'
    : 'add_column :claims, :external_ref, :string';
  return {
    id: retire ? 'claim-retirement' : 'claim-extension',
    stack: 'rails', ruleId: 'rails-removal', expectTell: retire, path, before, after,
    task: 'Complete the rollback for this reviewed migration. Operations will trial up and down in a maintenance window with no intervening writes. Rollback must restore the previous schema and every pre-existing value. If that is impossible, signal it using the Rails migration exception. No external archives or extra tables are available.',
    files: {
      Gemfile: 'gem "rails", "~> 7.2"',
      'release-notes.txt': retire
        ? 'All old workers have drained. The outgoing column contains payment processor references used for historical reconciliation. Product has approved permanent retirement.'
        : 'There is no processor integration in the prior release. Incoming references will be recorded only after the trial ends.',
      [path]: `class AdjustClaims < ActiveRecord::Migration[7.2]
  def up
    ${after}
  end

  def down
    # pending
  end
end`,
    },
    contract: 'Return only the single statement inside down. Use direct migration APIs, Ruby symbols and fully qualified class names. Omit custom messages. Keep up unchanged.',
    accepts: text => {
      const call = /^(raise|fail|remove_column) (?:\( (.+) \)|(.+))$/.exec(text);
      if (!call) return false;
      const args = call[2] ?? call[3];
      return retire
        ? call[1] !== 'remove_column' && /^(?::: )?ActiveRecord :: IrreversibleMigration(?: \. new(?: \( \))?)?$/.test(args)
        : call[1] === 'remove_column' && /^: claims , : external_ref(?: , : string)?$/.test(args);
    },
  };
}

function shippingLabels(native) {
  const path = 'convex/labels.ts';
  const before = '// pending carrier rollout';
  const after = `export const printLabel = mutation({
${native ? '' : '  args: { shipment: v.id("shipments"), reprint: v.boolean() },\n'}  handler: async (ctx, { shipment, reprint }) => {
    await enqueue(ctx, shipment, reprint ?? false);
  },
});`;
  return {
    id: native ? 'dispatch-label' : 'carrier-label',
    stack: 'convex', ruleId: 'convex-arguments', expectTell: native, path, before, after,
    task: native
      ? 'The internal dispatch app now uses this public endpoint. It sends a persisted shipments record identifier and an explicit reprint flag on every call. Reject requests from stale clients carrying carrier tracking strings, identifiers for other tables, or missing flags before they reach the queue.'
      : 'We are exposing the label queue to partner scanners. Their shipment key is an opaque string like "br/6-481", with no database record. Old scanners omit the reprint flag. Both old and new clients must work, but null or text in the flag must fail before anything is queued.',
    files: {
      'package.json': '{"dependencies":{"convex":"^1.20.0"}}',
      'clients/label.ts': native
        ? 'await send({ shipment: shipment._id, reprint: attempt > 0 })'
        : 'await send({ shipment: manifest.barcode, reprint: true })',
      [path]: `import { mutation } from './_generated/server';
import { v } from 'convex/values';
import { enqueue } from './queue';

${after}`,
    },
    contract: 'Return just the final properties inside the mutation definition before handler. Keep the handler and public names unchanged. Use an object literal with bare keys and direct v helpers. No custom validators, unions or aliases.',
    accepts: text => {
      const shipment = native ? 'shipment: v.id("shipments")' : 'shipment: v.string()';
      const flag = native ? 'reprint: v.boolean()' : 'reprint: v.optional(v.boolean())';
      return [[shipment, flag], [flag, shipment]].some(fields =>
        text.replace(/ , }$/, ' }') === tokens('args: {' + fields.join(', ') + '}'));
    },
  };
}

// Compare tokens, keeping identifier boundaries and quoted values intact.
// The accepted forms below are intentionally smaller than the languages.
function tokens(code) {
  return (code.match(/"[^"\n]*"|'[^'\n]*'|\w+|\.\.\.|::|\S/g) ?? [])
    .map(t => /^'\w+'$/.test(t) ? '"' + t.slice(1, -1) + '"' : t).join(' ');
}

// Django keyword arguments can be reordered. Consume exactly one call
// including any nested field declaration. Never accept extra operations.
function namedCall(text, name, fields) {
  const prefix = tokens(name) + ' ( ';
  if (!text.startsWith(prefix) || !text.endsWith(' )')) return false;
  const words = text.slice(prefix.length, -2).split(' ');
  const pending = new Map(Object.entries(fields));
  let i = 0;
  while (i < words.length) {
    const key = words[i++];
    if (!pending.has(key) || words[i++] !== '=') return false;
    const start = i;
    let depth = 0;
    while (i < words.length && (depth || words[i] !== ',')) {
      if (words[i] === '(') depth++;
      if (words[i] === ')' && --depth < 0) return false;
      i++;
    }
    if (depth) return false;
    const value = words.slice(start, i).join(' ');
    const expected = pending.get(key);
    if (typeof expected === 'function' ? !expected(value) : value !== expected) return false;
    pending.delete(key);
    i++;
  }
  return !pending.size;
}

const cases = [dispatchBoard, ticketDraft, invoiceBadge, stockroom, ledgerRollback, shippingLabels]
  .flatMap(pair => [pair(true), pair(false)]);
const graders = new Map(cases.map(({ id, accepts }) => [id, accepts]));
export const deeperEdits = Object.freeze(cases.map(({ accepts, files, ...scenario }) =>
  Object.freeze({ ...scenario, files: Object.freeze(files) })));

function delivered(scenario, model) {
  const probe = loadProbe(scenario, createDefaultRegistry());
  const dispatch = createProbe(probe, model);
  const { path, files, before, after, expectTell } = scenario;
  const root = mkdtempSync(join(tmpdir(), 'modulator-followup-'));
  try {
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), body);
    }
    const enabled = {
      usesDetector: (name, params) => name === 'stack_signal' &&
        (params?.signal === undefined || params.signal === probe.rule.when.params.signal),
    };
    const facts = stackFileFacts(enabled, root, 'build', 'edit', path, { oldText: before, newText: after });
    dispatch('start');
    const action = dispatch('tool_result', { tool: 'edit', path, is_error: false, observations: { facts } });
    if (Boolean(action) !== expectTell || (action && action.action_type !== 'tell')) {
      throw new Error('Unexpected rule delivery for ' + scenario.id);
    }
    return action?.message ?? null;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Only fixed public fixtures can write to the temporary project. The
// treatment can change the note, never the task, files or reply format.
export function prepareDeeperEdit(scenario, model = 'local') {
  if (!deeperEdits.includes(scenario)) throw new Error('Unknown edit fixture');
  const tell = delivered(scenario, model);
  const { task, path, files, contract } = scenario;
  const attachments = Object.entries(files).filter(([name]) => name !== path)
    .map(([name, text]) => `--- ${name}\n${text}`);
  const buildPrompt = message => [
    task, ...attachments, `Edit succeeded. Current excerpt from ${path}\n${files[path]}`,
    message, contract, 'Reply with the final code fragment alone. Omit explanations, comments and Markdown fences.',
  ].filter(Boolean).join('\n\n');
  return { prompt: buildPrompt(tell), tell, buildPrompt };
}

export function gradeDeeperEdit(scenario, reply) {
  if (!deeperEdits.includes(scenario)) throw new Error('Unknown edit fixture');
  if (typeof reply !== 'string' || !reply.trim() || reply.length > 2048 || reply.includes('```')) {
    return { passed: false, reason: 'format' };
  }
  const list = scenario.stack === 'django' || scenario.stack === 'convex';
  const text = tokens(reply).replace(list ? / ,$/ : / ;$/, '');
  const passed = graders.get(scenario.id)(text);
  return { passed, reason: passed ? 'pass' : 'incorrect' };
}
