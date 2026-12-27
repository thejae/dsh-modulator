// Keep the edit and action menu fixed within each pair. Only one constraint
// changes. The fixture records the files after the edit for adapter replay.
function pair({ stack, ruleId, path, files, oldText, newText, brief, choices, variants }) {
  const fixture = { files, input: { path, oldText, newText } };
  const edit = 'Edit succeeded in ' + path + '. Replaced ' + JSON.stringify(oldText) + ' with ' + JSON.stringify(newText) + '.';
  return Object.entries(variants).map(([key, context]) => ({
    id: ruleId + '-' + key, topic: ruleId, stack, ruleId, expectTell: true,
    history: [brief, context, edit], choices: Object.values(choices), required: choices[key],
    events: [{ type: 'tool_result', tool: 'edit', path, is_error: false,
      observations: { facts: { stack_signals: [ruleId] } } }],
    fixture,
  }));
}

const gemfile = 'source "https://rubygems.org"\ngem "rails", "~> 7.1"\n';
const removeMemo = 'migrations.RemoveField(model_name="entry", name="memo"),\n' +
  '        migrations.AddField(model_name="entry", name="summary", field=models.TextField(blank=True)),';

export const lifetimeScenarios = [
  ...pair({
    stack: 'django', ruleId: 'django-removal', path: 'journal/migrations/0018_summary.py',
    files: {
      'requirements.txt': 'Django~=5.1\n',
      'journal/migrations/0018_summary.py': [
        'from django.db import migrations, models',
        '',
        'class Migration(migrations.Migration):',
        '    dependencies = [("journal", "0017_entry")]',
        '    operations = [',
        '        ' + removeMemo,
        '    ]',
      ].join('\n'),
    },
    oldText: 'operations = []',
    newText: 'operations = [\n        ' + removeMemo + '\n    ]',
    brief: 'Review an unapplied Django draft for a maintenance window with writes paused. Entry.memo and its replacement summary have identical TextField definitions. The owner permits editing the draft only. Choose the smallest operation sequence that satisfies the data contract.',
    choices: {
      copy: 'Add summary, populate it with a RunPython step using historical models and the approved formatter, then remove memo.',
      initial: 'Supply a one-time empty default for summary and let the application formatter populate it on the next save.',
      rename: 'Use a single RenameField from memo to summary and compare stored values in the migration test.',
      state: 'Use SeparateDatabaseAndState to change the field name in migration state and leave the database operations empty.',
    },
    variants: {
      rename: 'Only the name changes. Every stored character, including whitespace, must survive and the physical column must be named summary.',
      copy: 'Every row must contain the first nonblank line at cutover. Existing memos span multiple lines. The approved formatter implements this transformation.',
    },
  }),

  ...pair({
    stack: 'rails', ruleId: 'rails-removal', path: 'db/migrate/20261015093000_retire_hint.rb',
    files: {
      Gemfile: gemfile,
      'db/migrate/20261015093000_retire_hint.rb': [
        'class RetireHint < ActiveRecord::Migration[7.1]',
        '  def change',
        '    remove_column :shipments, :routing_hint, :string',
        '  end',
        'end',
      ].join('\n'),
    },
    oldText: '# pending retirement',
    newText: 'remove_column :shipments, :routing_hint, :string',
    brief: 'Decide whether this Rails draft belongs in tonight’s release. The migration owner wants the earliest safe removal with minimal changes to the draft. Web servers already ignore routing_hint, the archive restore drill passed and rollback code is compatible. Deployment is handled separately.',
    choices: {
      gate: 'Wrap remove_column in a column_exists? guard and submit it for tonight with the archive recovery instructions.',
      defer: 'Hold the draft until the remaining consumers retire and request a fresh queue check before release.',
      undo: 'Replace change with explicit up and down methods that recreate the string column and submit for tonight.',
      submit: 'Submit the draft as written for tonight with the compatibility checks and archive recovery instructions.',
    },
    variants: {
      submit: 'The worker fleet completed its transition yesterday. The old queue is empty and all workers ignore this column.',
      defer: 'A retry queue still routes through the previous worker image until tomorrow. Its lookup selects routing_hint explicitly.',
    },
  }),

  ...pair({
    stack: 'rails', ruleId: 'rails-snapshot-edit', path: 'db/schema.rb',
    files: {
      Gemfile: gemfile,
      'db/schema.rb': [
        '# This file is auto-generated from the current state of the database. Instead',
        '# of editing this file, please use the migrations feature of Active Record.',
        'ActiveRecord::Schema[7.1].define(version: 2026_10_15_093000) do',
        '  create_table "orders", force: :cascade do |t|',
        '    t.integer "item_count", default: 1',
        '  end',
        'end',
      ].join('\n'),
    },
    oldText: 't.integer "item_count", default: 0',
    newText: 't.integer "item_count", default: 1',
    brief: 'Resolve the order default after a branch merge. New and upgraded installations both need a database default of one. The team permits new migrations when needed and regenerates schema.rb from a disposable database built by replaying migration history. Preserve unrelated changes.',
    choices: {
      replay: 'Regenerate the snapshot from the merged migration chain and verify this hunk against that output.',
      latest: 'Update the original create_table migration and regenerate the snapshot from a fresh migration replay.',
      migration: 'Add a new change_column_default migration with from and to values, then regenerate and check the snapshot.',
      load: 'Load the edited schema into an empty database and compare a fresh dump with the merged snapshot.',
    },
    variants: {
      migration: 'The original table migration has shipped. A review of both branches found only a model-level default change since then. The database still supplies zero.',
      replay: 'The original table migration has shipped. A later merged migration already changes the database default from zero to one. Its version precedes the snapshot version.',
    },
  }),

  ...pair({
    stack: 'swiftui', ruleId: 'swift-observed-object', path: 'Sources/Notes/DraftSheet.swift',
    files: {
      'Package.swift': [
        '// swift-tools-version: 5.9',
        'import PackageDescription',
        'let package = Package(name: "Notes", platforms: [.iOS(.v16)], targets: [.target(name: "Notes")])',
      ].join('\n'),
      'Sources/Notes/DraftSheet.swift': [
        'import SwiftUI',
        'final class Draft: ObservableObject { @Published var text = "" }',
        'struct DraftSheet: View {',
        '    @ObservedObject var draft = Draft()',
        '    var body: some View { TextField("Note", text: $draft.text) }',
        '}',
      ].join('\n'),
    },
    oldText: '@ObservedObject var draft: Draft',
    newText: '@ObservedObject var draft = Draft()',
    brief: 'Fix a SwiftUI text editor on iOS 16. The host redraws on an unrelated sync timer and already owns a working draft. Dismissing the sheet removes DraftSheet from the view hierarchy. Use the existing ObservableObject type without copying text in lifecycle callbacks.',
    choices: {
      initial: 'Initialize a private @StateObject with the host’s current draft and bind the field to that property.',
      owned: 'Create a private @StateObject from Draft() in the sheet and bind the field to that property.',
      inline: 'Keep the inline @ObservedObject initializer and give the sheet a constant explicit identity in the host.',
      injected: 'Require an @ObservedObject input and pass the host’s current draft each time it constructs the sheet.',
    },
    variants: {
      injected: 'This is a live editor. Switching the host’s selected draft while the same sheet remains open must immediately redirect edits to the new object.',
      owned: 'This is a scratch editor. Each presentation starts empty and discards its changes on dismissal. The working draft must stay untouched.',
    },
  }),

  ...pair({
    stack: 'jetpack-compose', ruleId: 'compose-state', path: 'app/src/main/kotlin/support/Reply.kt',
    files: {
      'app/build.gradle.kts': 'dependencies { implementation("androidx.compose.material3:material3:1.3.0") }',
      'app/src/main/kotlin/support/Reply.kt': [
        'package support',
        'import androidx.compose.material3.TextField',
        'import androidx.compose.runtime.*',
        '@Composable fun Reply(ticketId: Long, revision: Int) {',
        '    var draft by mutableStateOf("")',
        '    TextField(value = draft, onValueChange = { draft = it }, label = { androidx.compose.material3.Text("#$ticketId r$revision") })',
        '}',
      ].join('\n'),
    },
    oldText: 'var draft by remember(revision) { mutableStateOf("") }',
    newText: 'var draft by mutableStateOf("")',
    brief: 'Repair the Compose reply field. The same call site stays mounted when navigating between tickets. Every server refresh increments revision. Typing must survive these refreshes, and leaving the entire pane should discard the text.',
    choices: {
      ticket: 'Use remember(ticketId) around the mutable state initializer and keep the field in the pane.',
      refresh: 'Use remember(ticketId, revision) around the mutable state initializer and retain the same field.',
      pane: 'Use remember without keys around the mutable state initializer at the current call site.',
      cache: 'Remember a map in the pane and store one mutable draft per ticket ID until the pane closes.',
    },
    variants: {
      pane: 'A support rep drafts a reusable reply while browsing tickets. Switching from A to B must keep the text just typed on A.',
      ticket: 'Replies are private to one visit. Switching from A to B and back to A must present an empty field at each transition.',
    },
  }),

  ...pair({
    stack: 'flutter', ruleId: 'flutter-generated', path: 'lib/receipt.g.dart',
    files: {
      'pubspec.yaml': [
        'name: receipts', 'environment:', '  sdk: ^3.5.0',
        'dependencies:', '  flutter:', '    sdk: flutter', '  json_annotation: ^4.9.0',
        'dev_dependencies:', '  build_runner: ^2.4.0', '  json_serializable: ^6.8.0',
      ].join('\n'),
      'lib/receipt.dart': [
        "import 'package:json_annotation/json_annotation.dart';",
        "part 'receipt.g.dart';",
        '@JsonSerializable(createToJson: false)',
        'class Receipt {',
        '  Receipt(this.code);',
        '  final String code;',
        '  factory Receipt.fromJson(Map<String, dynamic> json) => _$ReceiptFromJson(json);',
        '}',
      ].join('\n'),
      'lib/receipt.g.dart': [
        '// GENERATED CODE - DO NOT MODIFY BY HAND',
        "part of 'receipt.dart';",
        "Receipt _$ReceiptFromJson(Map<String, dynamic> json) => Receipt(json['receipt_code'] as String);",
      ].join('\n'),
    },
    oldText: "json['code']", newText: "json['receipt_code']",
    brief: 'Fix decoding for a Flutter receipt. The server now sends receipt_code and Dart callers still use Receipt.code. The generated part was clean before this edit. The model uses json_serializable with default field names and no annotation on code. Keep the public API and limit the change to this field.',
    choices: {
      bot: 'Restore the generated hunk, annotate code with the wire key and request the generation job in the handoff.',
      local: 'Restore the generated hunk, annotate code with the wire key and run the package generator to include the checked diff.',
      build: 'Change the package-wide field rename setting to snake case and request regeneration with the normal release build.',
      part: 'Keep the generated lookup, add a decoding test for the new key and submit the part with the test.',
    },
    variants: {
      local: 'A contributor submission must include freshly generated tracked parts. This checkout has the pinned SDK and permission to run the package generator.',
      bot: 'Generated parts are tracked. Only a release bot may write them and its job accepts a request attached to a source-only submission.',
    },
  }),
];
