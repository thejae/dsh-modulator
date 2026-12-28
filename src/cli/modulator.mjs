#!/usr/bin/env node
// Pure-ESM CLI for PathGuided Modulator (`modulator`, alias `pi-modulator`).
// Subcommands:
//   init       — Detect stacks and harnesses, print how to start, and write a config when asked.
//   config     — Show, change and check the user's own config (path|show|init|set|unset|validate).
//   check-spec — Surface two-way spec ambiguities before a build and optionally prepend settled readings.
//   witness    — Let another model test a change in any Git checkout with probes that Modulator runs again.
//   summary    — Show what Modulator did in the latest session.
//   detectors  — List all trusted detectors with events, params schema, expect support, and facts.
//   transforms — List all built-in transforms with targets and params schema.
//   facts      — List all built-in `{fact}` template placeholders and descriptions.
//   rule       — Scaffold, validate, and digest `.modulator/` rule packs (init|validate|digest).
//   distill    — Local distillation workflow (mine|habits|draft|trial|decide).
//   explain    — Show active, overridden, disabled, and rejected rules with origins.
//   trust      — Manage `.modulator/` repository pack SHA-256 approvals (approve|revoke|list|check).
//   replay     — Replay an event trace, Pi JSONL transcript, or PG17 report through the v2 engine.
//   scorecard  — Compute per-rule funnel & cost scorecard from local JSONL/JSON records.
//   records    — Privacy data-flow disclosure, explicit retention pruning, and opt-in redacted export.

import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { explainStackFile, formatStackFile } from './stack-explain.mjs';
import { canonicalizeRepoPath, checkStoreFile, isPathInsideDir, writeFileAtomic } from '../packs/local-files.mjs';
import { buildPiAdapterCapabilities } from '../adapters/pi/index.mjs';
import { buildHermesAdapterCapabilities } from '../adapters/hermes/index.mjs';
import { buildClaudeCodeAdapterCapabilities, resolveHookConfig } from '../adapters/claude-code/index.mjs';
import { CLAUDE_CODE_HOST, prepareClaudeReviews } from '../adapters/claude-code/hook.mjs';
import { buildCodexAdapterCapabilities, CODEX_BUILT_IN_RULES, CODEX_HOST } from '../adapters/codex/index.mjs';
import { AGY_BUILT_IN_RULES, buildAgyAdapterCapabilities } from '../adapters/agy/index.mjs';
import { STRIX_BUILT_IN_RULES, buildStrixAdapterCapabilities } from '../adapters/strix/index.mjs';
import { CLINE_BUILT_IN_RULES, buildClineAdapterCapabilities } from '../adapters/cline/index.mjs';
import { CURSOR_BUILT_IN_RULES, buildCursorAdapterCapabilities } from '../adapters/cursor/index.mjs';
import { OMP_BUILT_IN_RULES, buildOmpAdapterCapabilities } from '../adapters/omp/index.mjs';
import { DSH_BUILT_IN_RULES, buildDshAdapterCapabilities, checkoutRoot } from '../adapters/dsh/index.mjs';
import {
  OPENCODE_2_BUILT_IN_RULES, OPENCODE_BUILT_IN_RULES, buildOpenCode2AdapterCapabilities, buildOpenCodeAdapterCapabilities, optionalShippedStacks,
} from '../adapters/opencode/index.mjs';
import { KILO_BUILT_IN_RULES, buildKiloAdapterCapabilities } from '../adapters/kilo/index.mjs';
import {
  SCHEMA_VERSIONS,
  checkRuleCapabilities,
  computePackDigest,
  validateEvent,
  validateRecord,
  validateRule,
  validateRulePack,
} from '../contracts/index.mjs';
import { createEngine } from '../core/index.mjs';
import { loadModelProfiles } from '../config/model-profiles.mjs';
import { resolveFamilyPolicy } from '../config/family-policy.mjs';
import { describeGuards } from '../config/builtin-guards.mjs';
import { resolveSessionConfig } from '../config/resolve-config.mjs';
import { profileRules } from '../core/model-profiles.mjs';
import { createDefaultRegistry } from '../detectors/index.mjs';
import {
  SILENT_TRIAL_VERDICTS,
  buildReviewDossier,
  compareHabits,
  decideRuleLifecycle,
  draftRule,
  importSession,
  lintRuleGeneralizability,
  mineTranscriptFiles,
  renderReviewDossierMarkdown,
  runSilentTrial,
} from '../distill/index.mjs';
import {
  PAIRED_VERDICTS,
  computeScorecard,
  renderScorecardMarkdown,
  renderScorecardText,
} from '../eval/index.mjs';
import {
  DEFAULT_BUNDLED_PACKS_DIR,
  MODULATOR_CONFIG_FILE,
  MODULATOR_DIR_NAME,
  MODULATOR_PACK_FILE,
  assertPackNoPrivilegeExpansion,
  createRecordStore,
  createTrustStore,
  defaultRecordsDir,
  defaultStateDir,
  discoverPacks,
  enginePackOptions,
  formatExplain,
  loadPackFile,
  loadRepoModulatorDir,
  resolvePacks,
} from '../packs/index.mjs';
import {
  importPg17Report,
  importPiJsonl,
  replayTrace,
  verifyReplayDeterminism,
} from '../replay/index.mjs';
import { cmdConfig } from './config.mjs';
import { checkInitFlags, cmdInit } from './init.mjs';
import { cmdSummary } from './session-summary.mjs';
import { cmdDoctor, cmdStatus, VERSION } from './doctor.mjs';
import { followActivity } from './follow.mjs';
import { cmdWitness } from './witness.mjs';
import { cmdCheckSpec } from './check-spec.mjs';

const HELP_TEXT = `modulator — PathGuided Modulator CLI (alias: pi-modulator)

Usage:
  modulator <command> [subcommand] [options]

Commands:
  status [--json] [--adapter <host>]
      Show the settings for this folder and where each comes from, the coding agents found, and
      the last recorded session.
  doctor [--json]
      Check whether Modulator can work here. Each failure comes with its fix. Changes nothing.
      Exit code 0: nothing to fix. 1: something needs a fix.
  --version, -v
      Print the version.

  init [options]
      Detect the stacks of a project and print the commands that start each harness found on PATH.
      Writes .modulator/config.json only with --mode, --stack or --write-repo-config. Starts nothing
      and never shows credentials.
      Options:
        --cwd <dir>            Project directory (default: cwd; --repo also works)
        --mode <active|silent|off> Store this mode in the project config
        --stack <name[,name]|none> Store a fixed list of stack packs there, which turns automatic detection off
        --write-repo-config    Create the project config without other settings
        --shell <posix|powershell|cmd> Syntax of the printed commands (default: PowerShell on Windows outside
                               Git Bash, otherwise posix)
        --review-model <provider/model> Add this review model to the printed commands
        --second-look <provider/model>  Add a second look by this model to the printed Pi, dsh, Claude Code
                               and modulator-harness build commands
        --witness <provider/model[,provider/model]> Let one or two other models test a finished build with
                               probes that Modulator runs again. Adds them to the printed Pi, dsh, Claude Code
                               and modulator-harness build commands, and prints the setting for the user
                               config.
                               "self" is the build's own model. "auto" chooses a model of another family from
                               the providers you have credentials for, or "self" if there is none
        --opinions <name[,name]> Opinion packs to save with --write-user-config
        --write-user-config    Save the chosen models and opinions in the user config, so that the printed
                               commands need no options for them. Keeps its other settings and a .bak copy,
                               and refuses a file inside the project
        --dry-run              Show the changes without writing any file
        --force                Replace an existing project config that differs
        --json                 Emit structured JSON output

  config <path|show|init|set|unset|validate> [options]
      Your own settings for every project and harness: mode, opinions, review_model, second_look_model,
      witness_models, disabled_rules, notices, role, capture_events and model_profiles. Set
      MODULATOR_USER_CONFIG to use another file.
      Subcommands:
        path                   Print where the file is on this computer
        show                   Print the settings that apply here, and where each comes from
        init                   Create the file with the default settings
        set <key> <value>      Check and save a setting. Separate the items of a list with commas
        unset <key>            Remove a setting
        validate               Check the user config and the project's .modulator/config.json
      Options:
        --adapter <name>       Show the settings for this harness (default: pi)
        --repo <path>          Project directory (default: cwd)
        --force                Let set save a rule ID that is not known here
        --json                 Emit structured JSON output

  check-spec (<spec-path> | --spec <path>) [options]
      List up to 12 sentences in a specification that two careful developers would implement differently,
      with concrete A/B situations and the model's default assumption, so the author can settle them
      before starting a build. Never auto-votes silently.
      Options:
        --spec <path>          Specification file to inspect (or pass as positional argument)
        --cwd <path>           Repository directory to extract existing contracts from (default: current dir)
        --model <provider/model[:thinking]|auto> Model to inspect the spec (recommended: the build model;
                               default: auto)
        --max-items <1..12>    Maximum ambiguities to list (default: 12)
        --timeout-ms <ms>      Time limit for the model call (default: 180000)
        --items <path>         Reuse saved --json output from an earlier check-spec run (offline)
        --answers <path>       JSON map of item number to "A", "B", "skip", or custom text (requires --items)
        --out <path>           Write spec copy with ## Settled readings prepended (requires --answers)
        --force                Allow overwriting an existing --out file
        --json                 Emit structured JSON output

  witness (--spec <path> | --prompt <text>) [options]
      Check a finished change against its task, in any Git checkout and with any coding agent. Another
      model writes probes in a disposable copy, and Modulator reports only those that fail again in a
      fresh copy. Needs Pi installed to run the model, which its provider bills. The checkout and its
      index stay as they are. Exit code 0: no violation found, or no change. 1: a probe failed.
      2: wrong options, or a model did not finish its check.
      Options:
        --spec <path>          File with the task or specification
        --prompt <text>        Task as text. With --spec, it comes before the file
        --model <provider/model[:thinking][,model2]|auto> One or two models (default: witness_models in
                               ~/.config/modulator/config.json, then auto). "auto" takes a model from a
                               provider that you have credentials for
        --base <git-ref>       Check everything that differs from this commit (default: HEAD, so only
                               uncommitted changes)
        --cwd <dir>            Directory in the checkout (default: cwd; --repo also works)
        --timeout-ms <ms>      Time limit for the whole check (default: 10 minutes for each model's search)
        --save-probes <dir>    Keep the failing probes in this directory, which must be outside the checkout
        --json                 Emit structured JSON output

  summary [options]
      Show what Modulator did in the latest recorded session on this machine: held finishes,
      reviews, witness checks, repaired writes, stored outputs, skipped rules and spend.
      Options:
        --session <id>         Show this session instead of the latest
        --follow               Print one line for each new action in this project, until Ctrl+C
        --file <path>          Read records from a JSONL or JSON file instead of the local store
        --records-dir <path>   Override the local records directory
        --state-dir <path>     Override out-of-repo state directory
        --json                 Emit structured JSON output

  detectors [options]
      List every trusted detector in the default registry with supported events, params schema,
      expectation support, and provided facts.
      Options:
        --json                 Emit structured JSON output

  transforms [options]
      List every built-in transformation with targets and params schema.
      Options:
        --json                 Emit structured JSON output

  facts [options]
      List every built-in {fact} template placeholder name, provider, and description.
      Options:
        --json                 Emit structured JSON output

  rule <init|validate|digest> [options]
      Scaffold, validate, and digest declarative .modulator/ team rule packs.
      Subcommands:
        init                   Scaffold .modulator/pack.json (with canonical SHA-256 digest)
                               and .modulator/config.json if absent
        validate <path>        Validate a pack against schema, trusted registry, adapter
                               capabilities, privilege boundary, generalizability lint, and
                               canonical SHA-256 digest
        digest <path>          Compute canonical SHA-256 digest (use --write to stamp into file)
      Options:
        --adapter <pi|dsh|opencode|opencode2|hermes|claude-code|codex|agy|kilo|omp|cursor|cline|strix> Target adapter capability profile for rule validate (default: pi)
        --repo <path>          Repository path (default: cwd for init; optional context for validate)
        --id <pack-id>         Pack ID slug for rule init
        --force                Allow rule init to overwrite existing .modulator/pack.json
        --write                Atomically stamp computed SHA-256 digest into pack JSON
        --json                 Emit structured JSON output

  distill <mine|habits|draft|trial|decide> [options]
      Local rule distillation workflow: mine recurring failures, draft a team rule + dossier,
      run a Stage 1 zero-interference silent trial, and compute a keep/revise/drop decision.
      Subcommands:
        mine <transcripts...>  Cluster recurring failures and misses with bounded evidence turns
        habits <sessions...>   Compare working habits across models (counts only) from sessions
                               saved by Claude Code, Codex, Antigravity or Pi
        draft <transcripts...> Mine and draft a schema-valid team rule pack + Markdown dossier
        trial                  Run Stage 1 zero-interference silent trial against recorded events
        decide                 Compute structured keep / revise / drop / not_enough_runs verdict
      Options:
        --min-occurrences <n>  Minimum occurrences per mined cluster (default: 2)
        --min-turns <n>        Leave out sessions with fewer model responses (distill habits, default: 8)
        --cluster <index|key>  Target cluster index (0-based), cluster_id, error_signature, or detector
        --pack-id <id>         Override drafted team pack ID slug
        --repo <path>          Repository path for pack context / active pack discovery
        --pack-out <path>      Write validated drafted team pack JSON atomically to path
        --dossier-out <path>   Write plain-English Markdown review dossier to path
        --model-runner <path>  Optional ESM module exporting a model callback for drafting
        --rule <pack.json>     Candidate rule pack (or rule JSON) path for distill trial
        --rule-id <id>         Rule ID to select when --rule pack contains multiple rules
        --events <path>        v2 events JSON/JSONL, Pi JSONL, or PG17 report for distill trial
        --labels <json>        Per-record false-positive boolean map ({ "<record_id>": true|false })
        --records-out <path>   Write silent observer InterventionRecords JSONL for checkpoint screening
        --events-out <path>    Write normalized v2 ModulatorEvents JSONL for checkpoint screening
        --run <label|index>    Select a specific run from a multi-run PG17 report (distill trial)
        --silent <json>        Silent trial JSON report for distill decide (required)
        --screen <json>        Optional Stage 2 checkpoint screen JSON report for distill decide
        --paired <json>        Stage 3 paired full-run JSON report (requires --screen)
        --out <path>           Write JSON report to local file (distill mine / habits / trial)
        --stack <a,b>          Comma-separated stack packs for distill trial (repeatable)
        --pack <path>          Explicit extra rule pack JSON path for distill trial (repeatable)
        --no-universal         Exclude bundled universal pack during distill trial
        --packs-dir <path>     Override bundled packs directory
        --trust-store <path>   Override trust store file path
        --state-dir <path>     Override out-of-repo state directory
        --json                 Emit structured JSON output

  explain [options]
      Show resolved active, overridden, disabled, and rejected rules with pack origins.
      Reads the user config and the project config, as a session does. Flags override them.
      Options:
        --adapter <pi|dsh|opencode|opencode2|hermes|claude-code|codex|agy|kilo|omp|cursor|cline|strix> Target adapter capability profile (default: pi)
        --repo <path>          Repository path (default: cwd for Pi, Git root for headless adapters)
        --model <id>           Filter by model after headless adapter activation checks
        --file <path>          Show build rule evidence for one existing file under --repo
        --operation <name>     Inspect read (default), edit or write without changing the file
        --stack <a,b|none>     Comma-separated stack packs, or none (default: detected from project files)
        --pack <path>          Explicit extra rule pack JSON path (repeatable)
        --no-universal         Exclude bundled universal pack
        --packs-dir <path>     Override bundled packs directory
        --full-digest          Show full SHA-256 digests
        --trust-store <path>   Override trust store file path
        --state-dir <path>     Override out-of-repo state directory
        --json                 Emit structured JSON output

  trust <approve|revoke|list|check> [options]
      Manage repository .modulator/ pack SHA-256 approvals (fail-closed by default).
      Subcommands:
        approve [pack-id|path] Approve discovered .modulator/ pack(s) for --repo
        revoke <pack-id>       Revoke approval for a pack in --repo (or --all)
        list                   List stored approvals (filter with --repo, --include-revoked)
        check                  Verify .modulator/ team packs in --repo (exit 1 if unapproved)
      Options:
        --repo <path>          Repository path (default: cwd)
        --pack-id <id>         Target pack ID
        --pack <path>          Explicit pack JSON file path
        --reason <text>        Reason for revocation
        --approved-by <name>   Approver identity (default: cli)
        --include-revoked      Include revoked entries in list
        --all                  Revoke all approved packs for --repo
        --trust-store <path>   Override trust store file path
        --state-dir <path>     Override out-of-repo state directory
        --json                 Emit structured JSON output

  replay <input-path> [options]
      Deterministically replay a v2 event trace, Pi JSONL transcript, or PG17 HTML/JSON report
      through the real v2 decision engine.
      Options:
        --repo <path>          Repository path for pack discovery (optional)
        --stack <a,b>          Comma-separated stack packs (repeatable)
        --pack <path>          Explicit rule pack JSON path (repeatable)
        --no-universal         Exclude bundled universal pack
        --packs-dir <path>     Override bundled packs directory
        --run <label|index>    Select a specific run from a multi-run PG17 report
        --verify-determinism   Run replay twice and assert byte-for-byte digest identity
        --scorecard            Include per-rule scorecard in output
        --out <path>           Write replayed InterventionRecords JSONL to local file
        --trust-store <path>   Override trust store file path
        --state-dir <path>     Override out-of-repo state directory
        --json                 Emit structured JSON output

  scorecard [records-path] [options]
      Compute per-rule funnel, response, byte, and cost scorecard from InterventionRecords.
      Reads a JSONL file, JSON file, directory of session JSONL files, or local record store.
      Options:
        --records-dir <path>   Read from local records directory when no path is given
        --state-dir <path>     Override out-of-repo state directory
        --markdown             Render Markdown tables
        --show-zero-suppressions Include zero-count suppression rows
        --json                 Emit structured JSON output

  records <data-flow|prune|export> [options]
      Inspect local storage vs provider inference boundaries, prune records, or export with opt-in.
      Prune and export operate on the whole records directory across repositories.
      --repo checks the storage location only. Use --session to narrow an export.
      Subcommands:
        data-flow              Show local storage vs model-provider inference boundary disclosure
        prune                  Explicitly prune stored records (--max-age-days and/or --max-records)
        export                 Explicitly opt-in export (--opt-in required) with secret redaction
      Options:
        --repo <path>          Repository path (default: cwd)
        --state-dir <path>     Override out-of-repo state directory
        --records-dir <path>   Override the records directory (default: records in the state directory)
        --local-only           Report local-only mode in data-flow
        --provider <name>      Configured model provider name for data-flow
        --model <id>           Configured model ID for data-flow
        --mode <active|silent|off> Run mode for data-flow (default: active)
        --max-age-days <n>     Prune records older than N days
        --max-records <n>      Retain at most N newest records
        --opt-in               Required explicit opt-in flag for records export
        --out <path>           Local output file path for records export
        --session <id>         Filter export to a single session ID
        --format <jsonl|json>  Export format (default: jsonl)
        --no-redact            Disable secret redaction on export (still local-only)
        --keep-file-excerpts   Keep file/rewrite excerpts on redacted export
        --json                 Emit structured JSON output
`;

const BOOLEAN_FLAGS = new Set([
  'help', 'version', 'json', 'no-universal', 'full-digest', 'include-revoked', 'all', 'verify-determinism',
  'scorecard', 'markdown', 'show-zero-suppressions', 'local-only', 'opt-in', 'no-redact', 'keep-file-excerpts',
  'force', 'write', 'dry-run', 'write-user-config', 'write-repo-config', 'follow',
]);

const ADAPTER_CAPABILITY_BUILDERS = Object.freeze({
  pi: buildPiAdapterCapabilities,
  dsh: buildDshAdapterCapabilities,
  opencode: buildOpenCodeAdapterCapabilities,
  opencode2: buildOpenCode2AdapterCapabilities,
  hermes: buildHermesAdapterCapabilities,
  'claude-code': buildClaudeCodeAdapterCapabilities,
  codex: buildCodexAdapterCapabilities,
  agy: buildAgyAdapterCapabilities,
  kilo: buildKiloAdapterCapabilities,
  omp: buildOmpAdapterCapabilities,
  cursor: buildCursorAdapterCapabilities,
  cline: buildClineAdapterCapabilities,
  strix: buildStrixAdapterCapabilities,
});
const BUILT_IN_RULES = Object.freeze({
  dsh: DSH_BUILT_IN_RULES, opencode: OPENCODE_BUILT_IN_RULES, opencode2: OPENCODE_2_BUILT_IN_RULES, kilo: KILO_BUILT_IN_RULES,
});
const SUPPORTED_ADAPTERS = Object.freeze(Object.keys(ADAPTER_CAPABILITY_BUILDERS));

function resolveAdapterCapabilities(adapterName = 'pi', repoPath, discovered, settings) {
  let limits;
  let adapterRules = {};
  const host = { 'claude-code': CLAUDE_CODE_HOST, codex: CODEX_HOST }[adapterName];
  if (host) {
    const root = checkoutRoot(repoPath ?? process.cwd());
    settings ??= resolveSessionConfig({ adapterId: adapterName, cwd: root });
    const cfg = resolveHookConfig(process.env, host);
    const prepared = prepareClaudeReviews(cfg, process.env, root, settings, discovered?.packs, host);
    if (discovered) {
      discovered.packs = prepared.packs;
      const checksEnabled = settings.mode === 'active' && cfg.role === 'build';
      for (const check of ['review', 'secondLook']) {
        if (checksEnabled && cfg[check]) continue;
        settings.models[check] = null;
        delete settings.sources.models[check];
      }
    }
    limits = prepared.limits;
    adapterRules = host.disabledRules?.(cfg) ?? {};
  }
  const capabilities = ADAPTER_CAPABILITY_BUILDERS[adapterName](limits);
  return {
    id: adapterName,
    adapterRules,
    adapter_id: capabilities.adapter_id,
    display_name: capabilities.display_name,
    capabilities,
  };
}

function formatAdapterSummaryLines(adapter) {
  const capEntries = Object.entries(adapter.capabilities.capabilities);
  const supported = capEntries.filter(([, enabled]) => enabled === true).map(([name]) => name);
  const unsupported = capEntries.filter(([, enabled]) => enabled !== true).map(([name]) => name);
  return [
    `Adapter: ${adapter.id} (${adapter.display_name})`,
    `Capabilities: supported=[${supported.join(', ') || 'none'}] unsupported=[${unsupported.join(', ') || 'none'}]`,
  ];
}

// A typo in a filter must never broaden approval, export or deletion.
const packFlags = ['stack', 'pack', 'no-universal', 'packs-dir', 'trust-store'];
const recordFlags = ['records-dir', 'local-only', 'provider', 'model', 'mode'];
const commands = {
  init: [1, 'cwd', 'mode', 'review-model', 'second-look', 'witness', 'write-user-config',
    'stack', 'write-repo-config', 'opinions', 'shell', 'dry-run', 'force'],
  'config path': [2],
  'config show': [2, 'adapter'],
  'config init': [2],
  'config set': [4, 'force'],
  'config unset': [3],
  'config validate': [2],
  'check-spec': [2, 'spec', 'cwd', 'model', 'max-items', 'timeout-ms', 'items', 'answers', 'out', 'force'],
  witness: [1, 'spec', 'prompt', 'model', 'base', 'cwd', 'timeout-ms', 'save-probes'],
  summary: [1, 'session', 'file', 'records-dir', 'follow'],
  status: [1, 'adapter'],
  doctor: [1],
  detectors: [1],
  transforms: [1],
  facts: [1],
  explain: [1, ...packFlags, 'full-digest', 'model', 'adapter', 'file', 'operation'],
  replay: [2, ...packFlags, 'run', 'verify-determinism', 'scorecard', 'out'],
  scorecard: [2, 'records-dir', 'markdown', 'show-zero-suppressions'],
  'trust approve': [3, 'trust-store', 'pack', 'pack-id', 'approved-by'],
  'trust check': [3, 'trust-store', 'pack', 'pack-id'],
  'trust revoke': [3, 'trust-store', 'pack-id', 'reason', 'approved-by', 'all'],
  'trust list': [2, 'trust-store', 'include-revoked'],
  'records data-flow': [2, ...recordFlags, 'opt-in'],
  'records prune': [2, 'records-dir', 'max-age-days', 'max-records'],
  'records export': [2, ...recordFlags, 'opt-in', 'out', 'session', 'format', 'no-redact', 'keep-file-excerpts'],
  'rule init': [2, 'id', 'force'],
  'rule validate': [3, 'adapter'],
  'rule digest': [3, 'write'],
  'distill mine': [Infinity, 'min-occurrences', 'out'],
  'distill habits': [Infinity, 'min-turns', 'out'],
  'distill draft': [Infinity, 'cluster', 'pack-id', 'pack-out', 'dossier-out', 'model-runner', 'min-occurrences'],
  'distill trial': [2, 'rule', 'rule-id', 'events', 'labels', 'out', 'records-out', 'events-out', 'run', ...packFlags],
  'distill decide': [2, 'silent', 'screen', 'paired'],
};
const commonFlags = ['help', 'json', 'repo', 'state-dir', 'version'];
const options = Object.fromEntries([...commonFlags, ...Object.values(commands).flatMap(([, ...names]) => names)]
  .map(name => [name, {
    type: BOOLEAN_FLAGS.has(name) ? 'boolean' : 'string',
    multiple: name === 'stack' || name === 'pack',
    ...(name === 'help' ? { short: 'h' } : {}),
    ...(name === 'version' ? { short: 'v' } : {}),
  }]));

function parseCliArgs(argv) {
  const { positionals, values: flags, tokens } = parseArgs({ args: argv, options, allowPositionals: true, tokens: true });
  const seenFlags = new Set();
  const [command, sub, target] = positionals;
  const key = ['config', 'trust', 'records', 'rule', 'distill'].includes(command) ? `${command} ${sub}` : command;
  if (flags.help || !Object.hasOwn(commands, key)) return { positionals, flags, seenFlags };

  const [count, ...allowed] = commands[key];
  if (positionals.length > count) throw new Error(`Unexpected argument for ${key}: ${positionals[count]}`);
  for (const { kind, name, value } of tokens) {
    if (kind !== 'option') continue;
    if (!commonFlags.includes(name) && !allowed.includes(name)) throw new Error(`Invalid option for ${key}: --${name}`);
    if (!options[name].multiple && seenFlags.has(name)) throw new Error(`Duplicate option --${name}`);
    if (typeof value === 'string' && !value.trim()) throw new Error(`Flag --${name} requires a non-empty value`);
    seenFlags.add(name);
  }

  if (command === 'init') checkInitFlags(flags);
  if (command === 'summary' && flags.file && (flags['records-dir'] || flags['state-dir'])) {
    throw new Error('Use either --file or a records location');
  }
  if (flags.follow && (flags.file || flags.session || flags.json)) throw new Error('Use --follow without --file, --session or --json');
  if (command === 'trust' && [target, flags.pack, flags['pack-id'], flags.all].filter(Boolean).length > 1) {
    throw new Error('Choose one trust target by ID, path or --all');
  }
  if (command === 'trust' && target !== undefined && !target.trim()) throw new Error('Empty trust target');
  if (flags.format && !['json', 'jsonl'].includes(flags.format)) throw new Error('Expected --format json or jsonl');
  if (flags.operation && !flags.file) throw new Error('--operation requires --file');
  if (flags.operation && !['read', 'edit', 'write'].includes(flags.operation)) {
    throw new Error('Expected --operation read, edit or write');
  }
  if (flags.mode && !['active', 'silent', 'off'].includes(flags.mode)) throw new Error('Invalid --mode');
  if (flags.adapter !== undefined && !Object.hasOwn(ADAPTER_CAPABILITY_BUILDERS, flags.adapter)) {
    throw new Error(
      `Unknown --adapter "${flags.adapter}". Expected one of: ${SUPPORTED_ADAPTERS.join(', ')}`,
    );
  }
  return { positionals, flags, seenFlags };
}

function parseStacks(rawStacks) {
  const list = [];
  const items = Array.isArray(rawStacks) ? rawStacks : rawStacks ? [rawStacks] : [];
  for (const item of items) {
    for (const part of String(item).split(',')) {
      const trimmed = part.trim();
      if (trimmed) list.push(trimmed);
    }
  }
  return [...new Set(list)];
}

function resolveStateDir(flags) {
  const dir = flags['state-dir']?.trim() || process.env.MODULATOR_STATE_DIR?.trim();
  return dir ? resolve(dir) : defaultStateDir();
}

function makeTrustStore(flags) {
  const path = flags['trust-store']?.trim();
  return createTrustStore({ storePath: path ? resolve(path) : undefined, stateDir: resolveStateDir(flags) });
}

function resolveRecordsDir(flags, stateDir) {
  const dir = flags['records-dir'];
  return dir ? resolve(dir) : defaultRecordsDir(stateDir);
}

function makeRecordStore(flags, repoPath) {
  const stateDir = resolveStateDir(flags);
  const recordsDir = resolveRecordsDir(flags, stateDir);
  return createRecordStore({
    stateDir,
    recordsDir,
    repoPath,
    localOnly: Boolean(flags['local-only']),
    provider: typeof flags.provider === 'string' ? flags.provider : null,
    model: typeof flags.model === 'string' ? flags.model : null,
    mode: typeof flags.mode === 'string' ? flags.mode : 'active',
  });
}

/** The settings of a session and where each comes from. The rules below show the stacks and the disabled rules. */
function formatSettings({ mode, role, opinions, models, sources, warnings, notes, userConfigPath }) {
  const where = !userConfigPath ? 'off' : existsSync(userConfigPath) ? userConfigPath : `${userConfigPath} (not created)`;
  const chosen = Object.entries({ review: models.review, 'second look': models.secondLook, witness: models.witness })
    .map(([check, model], i) => model && `${check} ${model} (${sources.models[['review', 'secondLook', 'witness'][i]]})`).filter(Boolean);
  return [
    `User config: ${where}`,
    `Settings: mode ${mode} (${sources.mode}), role ${role} (${sources.role}), stacks from ${sources.stacks}`,
    ...(opinions.length ? [`Opinions: ${opinions.join(', ')} (${sources.opinions})`] : []),
    ...(chosen.length ? [`Models for checks: ${chosen.join(', ')}`] : []),
    ...warnings.map((warning) => `Warning: ${warning}.`),
    ...notes.map((note) => `Note: ${note}.`),
  ];
}

function formatGuards(guards) {
  const names = (state, describe = ({ id }) => id) => guards.filter(({ enabled }) => enabled === state).map(describe);
  const off = names(false, ({ id, source }) => `${id} (${source})`);
  const byModel = names(null, ({ id, families }) => `${id} (${families.join(', ')})`);
  return [
    `Built-in guards on, by file type and not by stack pack: ${names(true).join(', ') || 'none'}`,
    ...(byModel.length ? [`Built-in guards on for some model families: ${byModel.join(', ')}`] : []),
    ...(off.length ? [`Built-in guards off: ${off.join(', ')}`] : []),
  ];
}

function cmdExplain(flags, io) {
  const adapterId = flags.adapter ?? 'pi';
  const headless = adapterId !== 'pi';
  const repoPath = flags.repo ? resolve(flags.repo) : headless ? checkoutRoot(process.cwd()) : process.cwd();
  const settings = resolveSessionConfig({
    adapterId, cwd: repoPath, checkout: checkoutRoot(repoPath), cliFlags: { stacks: flags.stack?.join(',') },
  });
  const { stacks } = settings;
  const extraPackPaths = (flags.pack ?? []).map((p) => resolve(p));
  const includeUniversal = flags['no-universal'] ? false : undefined;
  const packsDir = flags['packs-dir'] ? resolve(flags['packs-dir']) : DEFAULT_BUNDLED_PACKS_DIR;
  const model = typeof flags.model === 'string' && flags.model.trim() ? flags.model.trim() : null;

  const registry = createDefaultRegistry();
  const trustStore = makeTrustStore(flags);

  const discovered = discoverPacks({
    packsDir,
    repoPath,
    stacks,
    detectStacks: stacks === null,
    opinions: settings.opinions,
    includeUniversal,
    extraPackPaths,
    registry,
    includeFailedTeamPacks: true,
  });

  const adapter = resolveAdapterCapabilities(adapterId, repoPath, discovered, settings);
  const { capabilities, adapterRules } = adapter;
  const packs = ['opencode', 'opencode2', 'kilo'].includes(adapter.id) ? optionalShippedStacks(discovered.packs, packsDir) : discovered.packs;
  const resolution = resolvePacks(packs, {
    registry,
    capabilities,
    trustStore,
    repoPath,
    interactive: false,
    disabledRules: [...settings.disabledRules, ...Object.keys(adapterRules)],
    disabledRulesSource: (id) => Object.hasOwn(adapterRules, id) ? 'adapter' : settings.disabledRulesSource(id),
    builtInRules: BUILT_IN_RULES[adapter.id] ?? adapterRules,
    disabledAutomaticRules: { codex: CODEX_BUILT_IN_RULES, agy: AGY_BUILT_IN_RULES, omp: OMP_BUILT_IN_RULES, cursor: CURSOR_BUILT_IN_RULES, cline: CLINE_BUILT_IN_RULES, strix: STRIX_BUILT_IN_RULES }[adapter.id],
    model,
    // Both headless plugins check enabled rules at startup before the model is known.
    checkCapabilitiesBeforeModel: headless,
    repoBudgets: discovered.config?.budgets ?? null,
  });

  if (flags.file) {
    const report = explainStackFile({
      root: repoPath, file: flags.file, operation: flags.operation, adapter: adapter.id,
      discovered, resolution, registry,
    });
    io.stdout(flags.json ? `${JSON.stringify(report, null, 2)}\n` : formatStackFile(report));
    return report.ok ? 0 : 1;
  }

  const combinedErrors = [...discovered.errors, ...resolution.errors.filter((e) => !discovered.errors.includes(e))];
  const seenIssueKeys = new Set();
  const combinedIssues = [];
  for (const iss of [...(discovered.issues ?? []), ...(resolution.issues ?? [])]) {
    const key = `${iss?.code ?? ''}\0${iss?.path ?? ''}\0${iss?.rule_id ?? ''}\0${iss?.message ?? ''}`;
    if (seenIssueKeys.has(key)) continue;
    seenIssueKeys.add(key);
    combinedIssues.push(iss);
  }
  const ok = discovered.ok && resolution.ok;
  const profiles = settings.modelProfiles && ok
    ? loadModelProfiles(adapter.adapter_id, checkoutRoot(repoPath), registry, process.env, message => io.stderr(message + '\n'))
    : [];
  const reminders = profileRules(profiles.filter(p => !model || model === p.target.model), {
    registry, capabilities, blocked: new Set(resolution.explain.map(r => r.rule_id)),
  }).map(({ rule, pack_id, pack_digest, profileModel }) =>
    ({ model: profileModel, role: rule.when.role, rule_id: rule.id, pack_id, pack_digest }));

  const guards = describeGuards({ adapterId, model, disabledRules: settings.disabledRules });
  const familyPolicy = flags.model ? resolveFamilyPolicy(flags.model) : null;
  if (flags.json) {
    io.stdout(
      `${JSON.stringify(
        {
          ok,
          adapter: {
            id: adapter.id,
            adapter_id: adapter.adapter_id,
            display_name: adapter.display_name,
            capabilities: adapter.capabilities.capabilities,
          },
          repo_path: discovered.repo_path,
          config_path: discovered.config_path,
          settings: {
            mode: settings.mode, role: settings.role, opinions: settings.opinions, models: settings.models,
            sources: settings.sources, user_config_path: settings.userConfigPath,
            warnings: settings.warnings, notes: settings.notes,
          },
          guards,
          explain: resolution.explainReport,
          ...(familyPolicy ? { family_policy: familyPolicy } : {}),
          ...(settings.modelProfiles ? { profile_reminders: reminders } : {}),
          warnings: resolution.structuredWarnings,
          errors: combinedErrors,
          issues: combinedIssues,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    const report = resolution.explainReport;
    const reasons = new Set(report.grouped.rejected.map(r => r.reason));
    const formatted = formatExplain({
      ...report, errors: report.errors.filter(error => !reasons.has(error)),
    }, { fullDigest: Boolean(flags['full-digest']) });
    const adapterLines = [...formatAdapterSummaryLines(adapter), ...formatSettings(settings), ...formatGuards(guards)];
    if (familyPolicy) {
      const featureNames = familyPolicy.active.map((p) => `${p.id} (${p.source})`);
      const reasoningNames = (familyPolicy.workload_thinking ?? []).map((p) => `${p.workload}:${p.rule} (${p.source})`);
      const names = [...featureNames, ...reasoningNames].join(', ') || 'none';
      adapterLines.push(`Model family policy (${familyPolicy.family ?? 'unknown'}): ${names}`);
    }
    if (settings.modelProfiles) {
      adapterLines.push('Applicable model reminders: ' + (reminders.map(r => r.model + ' (' + r.role + ') ' + r.rule_id).join(', ') || 'none'));
    }
    const capIssues = combinedIssues.filter(i => i.code === 'UNSUPPORTED_CAPABILITY');
    if (capIssues.length) {
      adapterLines.push(`Capability Rejections (UNSUPPORTED_CAPABILITY, ${capIssues.length}): see Rejected Rules`);
    }
    const firstNewline = formatted.indexOf('\n');
    const withAdapter = firstNewline >= 0
      ? `${formatted.slice(0, firstNewline + 1)}${adapterLines.join('\n')}\n${formatted.slice(firstNewline + 1)}`
      : `${adapterLines.join('\n')}\n${formatted}`;
    io.stdout(withAdapter);
    if (discovered.errors.length > 0) {
      io.stderr(`Discovery errors:\n- ${discovered.errors.join('\n- ')}\n`);
    }
  }

  return ok ? 0 : 1;
}

function cmdTrust(positionals, flags, seenFlags, io) {
  const sub = positionals[0];
  if (!sub || !['approve', 'revoke', 'list', 'check'].includes(sub)) {
    io.stderr('Usage: modulator trust <approve|revoke|list|check> [options]\n');
    return 2;
  }

  const repoPath = resolve(flags.repo ?? process.cwd());
  const trustStore = makeTrustStore(flags);
  const registry = createDefaultRegistry();

  if (sub === 'list') {
    const filterRepo = seenFlags.has('repo') ? repoPath : undefined;
    const entries = trustStore.list({
      repoPath: filterRepo,
      includeRevoked: Boolean(flags['include-revoked']),
    });
    if (flags.json) {
      io.stdout(`${JSON.stringify({ store_path: trustStore.storePath, entries }, null, 2)}\n`);
      return 0;
    }
    if (entries.length === 0) {
      io.stdout(`No trust store entries (${trustStore.storePath}).\n`);
      return 0;
    }
    io.stdout(`Trust Store (${trustStore.storePath}):\n`);
    for (const e of entries) {
      io.stdout(`  - [${e.status}] ${e.pack_id} @ ${e.repo_path} (${e.digest})\n`);
    }
    return 0;
  }

  if (sub === 'revoke') {
    if (flags.all) {
      const existing = trustStore.list({ repoPath, includeRevoked: false });
      const results = existing.map((e) =>
        trustStore.revoke({
          repoPath,
          packId: e.pack_id,
          reason: flags.reason ?? 'Revoked by CLI',
          revokedBy: flags['approved-by'] ?? 'cli',
        }),
      );
      if (flags.json) {
        io.stdout(`${JSON.stringify({ ok: true, revoked_count: results.filter((r) => r.revoked).length, results }, null, 2)}\n`);
      } else {
        io.stdout(`Revoked ${results.filter((r) => r.revoked).length} pack approval(s) for ${repoPath}.\n`);
      }
      return 0;
    }

    const packId = flags['pack-id'] ?? positionals[1];
    if (!packId) {
      io.stderr('Usage: modulator trust revoke <pack-id> [--repo <path>] [--reason <text>]\n');
      return 2;
    }
    const res = trustStore.revoke({
      repoPath,
      packId,
      reason: flags.reason ?? 'Revoked by CLI',
      revokedBy: flags['approved-by'] ?? 'cli',
    });
    if (flags.json) {
      io.stdout(`${JSON.stringify({ ok: res.revoked, ...res }, null, 2)}\n`);
    } else if (res.revoked) {
      io.stdout(`Revoked approval for pack "${packId}" in ${res.entry.repo_path} (${res.entry.digest}).\n`);
    } else {
      io.stderr(`No approval found for pack "${packId}" in ${repoPath}.\n`);
    }
    return res.revoked ? 0 : 1;
  }

  // Load candidate team packs for `approve` and `check`
  const explicitPackPaths = (flags.pack ?? []).map((p) => resolve(p));
  const targetArg = positionals[1] ?? null;
  let candidates = [];
  const loadErrors = [];

  if (explicitPackPaths.length > 0) {
    for (const p of explicitPackPaths) {
      const loaded = loadPackFile(p, {
        expectedLayer: 'team',
        sourceKind: 'repo_team',
        repoPath,
        allowShorthandRules: p.endsWith('rules.json'),
        registry,
      });
      if (loaded.ok && loaded.loaded) candidates.push(loaded.loaded);
      else loadErrors.push(...loaded.errors);
    }
  } else if (targetArg && (targetArg.endsWith('.json') || existsSync(resolve(targetArg)))) {
    const abs = resolve(targetArg);
    const loaded = loadPackFile(abs, {
      expectedLayer: 'team',
      sourceKind: 'repo_team',
      repoPath,
      allowShorthandRules: abs.endsWith('rules.json'),
      registry,
    });
    if (loaded.ok && loaded.loaded) candidates.push(loaded.loaded);
    else loadErrors.push(...loaded.errors);
  } else {
    const repoMod = loadRepoModulatorDir(repoPath, {
      registry,
      includeFailedTeamPacks: true,
    });
    candidates = repoMod.packs;
    loadErrors.push(...repoMod.errors);
    const filterId = flags['pack-id'] ?? targetArg;
    if (filterId) {
      candidates = candidates.filter((c) => c.pack_id === filterId);
      if (!candidates.length) loadErrors.push(`No team pack with ID "${filterId}" in ${repoPath}.`);
    }
  }

  if (sub === 'approve') {
    if (loadErrors.length > 0) {
      if (flags.json) {
        io.stdout(`${JSON.stringify({ ok: false, errors: loadErrors }, null, 2)}\n`);
      } else {
        io.stderr(`Refused to approve invalid team pack:\n- ${loadErrors.join('\n- ')}\n`);
      }
      return 1;
    }
    if (candidates.length === 0) {
      const msg = `No .modulator/ team pack found in ${repoPath}.`;
      if (flags.json) io.stdout(`${JSON.stringify({ ok: false, errors: [msg] }, null, 2)}\n`);
      else io.stderr(`${msg}\n`);
      return 1;
    }
    const approved = [];
    for (const item of candidates) {
      const res = trustStore.approve({
        repoPath,
        pack: item.pack,
        sourcePath: item.source_path,
        approvedBy: flags['approved-by'] ?? 'cli',
      });
      approved.push(res);
    }
    if (flags.json) {
      io.stdout(`${JSON.stringify({ ok: true, store_path: trustStore.storePath, approved }, null, 2)}\n`);
    } else {
      for (const a of approved) {
        const tag = a.renewed ? 'renewed' : 'approved';
        io.stdout(
          `${tag}: ${a.entry.pack_id} @ ${a.entry.repo_path} (${a.entry.digest})\n`,
        );
      }
      io.stdout(`Trust store: ${trustStore.storePath}\n`);
    }
    return 0;
  }

  // sub === 'check'
  const checks = candidates.map((item) =>
    trustStore.check({
      repoPath,
      pack: item.pack,
      sourcePath: item.source_path,
      interactive: false,
    }),
  );
  const allApproved = loadErrors.length === 0 && checks.every((c) => c.approved);
  if (flags.json) {
    io.stdout(
      `${JSON.stringify(
        {
          ok: allApproved,
          repo_path: repoPath,
          store_path: trustStore.storePath,
          checks: checks.map((c) => ({
            pack_id: c.pack_id,
            status: c.status,
            approved: c.approved,
            digest: c.digest,
            previous_digest: c.previous_digest,
            reason: c.reason ?? null,
          })),
          errors: loadErrors,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    if (checks.length === 0 && loadErrors.length === 0) {
      io.stdout(`No .modulator/ team packs found in ${repoPath}.\n`);
    }
    for (const c of checks) {
      io.stdout(`  - [${c.status}] ${c.pack_id} (${c.digest})${c.reason ? ` — ${c.reason}` : ''}\n`);
    }
    if (loadErrors.length > 0) {
      io.stderr(`Pack load errors:\n- ${loadErrors.join('\n- ')}\n`);
    }
  }
  return allApproved ? 0 : 1;
}

function selectPg17Runs(imported, flags) {
  let selectedRuns = imported.runs;
  if (flags.run !== undefined) {
    const target = String(flags.run).trim();
    selectedRuns = imported.runs.filter(
      (r, idx) =>
        String(idx) === target ||
        r.session_id === target ||
        r.arm === target ||
        r.label === target ||
        r.metadata?.arm === target ||
        r.metadata?.label === target,
    );
    if (selectedRuns.length === 0) {
      const available = imported.runs
        .map((r, i) => `${i}:${r.label ?? r.arm ?? r.session_id}`)
        .join(', ');
      throw new Error(`No PG17 run matched --run "${target}". Available: ${available}`);
    }
  }
  return {
    sourceFormat: 'pg17-report',
    runs: selectedRuns.map((r) => ({
      label: r.label ?? r.session_id,
      events: r.events,
      warnings: r.warnings ?? [],
      metadata: r.metadata ?? {},
    })),
  };
}

function loadReplayEventsFromFile(inputPath, flags) {
  const absPath = resolve(inputPath);
  const raw = readFileSync(absPath, 'utf8');
  const trimmed = raw.trim();

  // 1. HTML PG17 report
  if (absPath.endsWith('.html') || trimmed.startsWith('<')) {
    return selectPg17Runs(importPg17Report(raw), flags);
  }

  // 2. JSON array of v2 events, { events: [...] }, or raw PG17 JSON report
  if (trimmed.startsWith('[') || (trimmed.startsWith('{') && !absPath.endsWith('.jsonl'))) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = null;
    }
    if (parsed !== null) {
      if (Array.isArray(parsed)) {
        return {
          sourceFormat: 'v2-events-json',
          runs: [{ label: absPath, events: parsed, warnings: [], metadata: {} }],
        };
      }
      if (Array.isArray(parsed.events)) {
        return {
          sourceFormat: 'v2-events-json',
          runs: [{ label: absPath, events: parsed.events, warnings: [], metadata: {} }],
        };
      }
      if (Array.isArray(parsed.runs)) {
        return selectPg17Runs(importPg17Report(parsed), flags);
      }
    }
  }

  // 3. JSONL: distinguish v2 ModulatorEvent JSONL vs Pi --mode json transcript JSONL
  const nonEmptyLines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (nonEmptyLines.length > 0) {
    let first = null;
    try {
      first = JSON.parse(nonEmptyLines[0]);
    } catch {
      first = null;
    }
    if (first && first.schema_version === SCHEMA_VERSIONS.EVENT) {
      const events = nonEmptyLines.map((line, idx) => {
        const ev = JSON.parse(line);
        const check = validateEvent(ev);
        if (!check.ok) {
          throw new Error(`Invalid v2 event at line ${idx + 1}: ${check.errors.join('; ')}`);
        }
        return ev;
      });
      return {
        sourceFormat: 'v2-events-jsonl',
        runs: [{ label: absPath, events, warnings: [], metadata: {} }],
      };
    }
  }

  // Preserve incomplete Pi transcripts, but don't turn arbitrary text or
  // records from another schema into a synthetic successful replay.
  const hasPiEvent = nonEmptyLines.some(line => {
    try {
      const item = JSON.parse(line);
      return item?.type === 'message_end' && typeof item.message?.role === 'string';
    } catch {
      return false;
    }
  });
  if (!hasPiEvent) throw new Error('Unrecognized replay input. Expected v2 events, Pi JSONL or a PG17 report.');
  const imported = importPiJsonl(raw);
  return {
    sourceFormat: 'pi-events-jsonl',
    runs: [
      {
        label: imported.session_id,
        events: imported.events,
        warnings: imported.warnings ?? [],
        metadata: imported.metadata ?? {},
      },
    ],
  };
}

function cmdReplay(positionals, flags, seenFlags, io) {
  const inputPath = positionals[0];
  if (!inputPath) {
    io.stderr('Usage: modulator replay <input-path> [options]\n');
    return 2;
  }

  const repoPath = seenFlags.has('repo') ? resolve(flags.repo) : null;
  const stacks = parseStacks(flags.stack);
  const extraPackPaths = (flags.pack ?? []).map((p) => resolve(p));
  const includeUniversal = flags['no-universal'] ? false : undefined;
  const packsDir = flags['packs-dir'] ? resolve(flags['packs-dir']) : DEFAULT_BUNDLED_PACKS_DIR;

  const registry = createDefaultRegistry();
  const trustStore = makeTrustStore(flags);
  const capabilities = buildPiAdapterCapabilities();

  const discovered = discoverPacks({
    packsDir,
    repoPath,
    stacks,
    includeUniversal,
    extraPackPaths,
    registry,
    includeFailedTeamPacks: true,
  });
  const resolution = resolvePacks(discovered.packs, {
    registry,
    capabilities,
    trustStore,
    repoPath,
    interactive: false,
    disabledRules: discovered.config?.disabled_rules ?? [],
    repoBudgets: discovered.config?.budgets ?? null,
  });

  if (!discovered.ok || !resolution.ok) {
    const errors = [...new Set([...discovered.errors, ...resolution.errors])];
    if (flags.json) {
      io.stdout(`${JSON.stringify({ ok: false, errors, warnings: resolution.warnings }, null, 2)}\n`);
    } else {
      io.stderr(`Pack resolution failed:\n- ${errors.join('\n- ')}\n`);
    }
    return 1;
  }

  const effectiveCaps = {
    ...capabilities,
    budgets: resolution.effectiveBudgets.effective,
  };
  const packOptions = enginePackOptions(discovered, resolution);

  const loadedInput = loadReplayEventsFromFile(inputPath, flags);
  if (!loadedInput.runs.length || loadedInput.runs.some(run => !run.events.length)) {
    throw new Error('Replay requires at least one event per run.');
  }
  if (flags.run !== undefined && loadedInput.sourceFormat !== 'pg17-report') {
    throw new Error('--run requires a PG17 report.');
  }
  const runResults = [];
  const allRecords = [];

  for (const run of loadedInput.runs) {
    const makeFreshEngine = () =>
      createEngine({
        ...packOptions,
        registry,
        capabilities: effectiveCaps,
        mode: 'replay',
      });

    let replayResult;
    let deterministic = null;
    if (flags['verify-determinism']) {
      const det = verifyReplayDeterminism({
        events: run.events,
        createEngine: makeFreshEngine,
        runs: 2,
      });
      deterministic = det.deterministic;
      replayResult = det.result ?? det.baseline;
      if (!det.deterministic) {
        throw new Error(`Replay determinism check failed for ${run.label}: digests ${det.digests.join(' vs ')}`);
      }
    } else {
      replayResult = replayTrace({
        events: run.events,
        engine: makeFreshEngine(),
      });
    }

    allRecords.push(...replayResult.records);
    runResults.push({
      label: run.label,
      event_count: replayResult.event_count,
      session_ids: replayResult.session_ids,
      decisions_count: replayResult.decisions.length,
      selected_actions_count: replayResult.records.filter((r) => r.decision?.status === 'selected').length,
      records_count: replayResult.records.length,
      digest: replayResult.digest,
      deterministic,
      trace: replayResult.trace,
      import_warnings: run.warnings,
    });
  }

  const scorecard = flags.scorecard ? computeScorecard(allRecords) : null;

  if (typeof flags.out === 'string' && flags.out.trim()) {
    const outPath = resolve(flags.out.trim());
    checkStoreFile(outPath);
    if (canonicalizeRepoPath(outPath) === canonicalizeRepoPath(inputPath) ||
        isPathInsideDir(outPath, resolveRecordsDir(flags, resolveStateDir(flags)))) {
      throw new Error('Choose a replay destination separate from the input and the live record store.');
    }
    const body = allRecords.map((r) => JSON.stringify(r)).join('\n') + (allRecords.length ? '\n' : '');
    writeFileAtomic(outPath, body);
  }

  if (flags.json) {
    io.stdout(
      `${JSON.stringify(
        {
          ok: true,
          source_format: loadedInput.sourceFormat,
          warnings: resolution.warnings,
          runs: runResults,
          records_count: allRecords.length,
          ...(scorecard ? { scorecard } : {}),
        },
        null,
        2,
      )}\n`,
    );
  } else {
    io.stdout(`Modulator Replay (${loadedInput.sourceFormat})\n`);
    for (const r of runResults) {
      const detStr = r.deterministic === true ? ' [deterministic]' : '';
      const incStr = r.trace.incomplete ? ` [incomplete: ${r.trace.incomplete_reasons.join(', ')}]` : '';
      io.stdout(
        `  - ${r.label}: ${r.event_count} events, ${r.selected_actions_count} proposed actions, ${r.records_count} records, digest=${r.digest.slice(0, 19)}...${detStr}${incStr}\n`,
      );
    }
    if (resolution.warnings.length > 0) {
      io.stdout(`Warnings:\n${resolution.warnings.map((w) => `  ! ${w}`).join('\n')}\n`);
    }
    if (scorecard) {
      io.stdout('\n');
      io.stdout(renderScorecardText(scorecard));
    }
  }

  return 0;
}

function readRecordsFromPath(targetPath) {
  const abs = resolve(targetPath);
  const st = statSync(abs);

  if (st.isDirectory()) {
    const files = readdirSync(abs)
      .filter((f) => f.endsWith('.jsonl'))
      .sort()
      .map((f) => join(abs, f));
    const records = [];
    for (const file of files) {
      records.push(...readRecordsFromPath(file));
    }
    return records;
  }

  const raw = readFileSync(abs, 'utf8').trim();
  if (!raw) return [];

  if (abs.endsWith('.json') && !abs.endsWith('.jsonl')) {
    const parsed = JSON.parse(raw);
    const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.records) ? parsed.records : null;
    if (!arr) throw new Error(`${abs}: expected JSON array or { records: [...] }`);
    return arr;
  }

  const records = [];
  for (const [idx, line] of raw.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new Error(`Invalid JSON at ${abs}:${idx + 1}: ${err.message}`);
    }
    const check = validateRecord(parsed);
    if (!check.ok) {
      throw new Error(`Invalid record at ${abs}:${idx + 1}: ${check.errors.join('; ')}`);
    }
    records.push(parsed);
  }
  return records;
}

function cmdScorecard(positionals, flags, io) {
  let records;
  if (positionals[0]) {
    records = readRecordsFromPath(positionals[0]);
  } else {
    const repoPath = resolve(flags.repo ?? process.cwd());
    const store = makeRecordStore(flags, repoPath);
    records = store.readAll();
  }

  const scorecard = computeScorecard(records);
  const showZeroSuppressions = Boolean(flags['show-zero-suppressions']);

  if (flags.json) {
    io.stdout(`${JSON.stringify(scorecard, null, 2)}\n`);
  } else if (flags.markdown) {
    io.stdout(renderScorecardMarkdown(scorecard, { showZeroSuppressions }));
  } else {
    io.stdout(renderScorecardText(scorecard, { showZeroSuppressions }));
  }
  return 0;
}

// What `status`, `doctor` and `summary --follow` need to know about this folder and this machine.
function projectSource(flags) {
  const cwd = resolve(flags.repo ?? process.cwd());
  const stateDir = resolveStateDir(flags);
  return { cwd, root: checkoutRoot(cwd), stateDir, recordsDir: resolveRecordsDir(flags, stateDir) };
}

function cmdSessionSummary(flags, io) {
  if (flags.follow) return followActivity(projectSource(flags), io);
  if (flags.file) return cmdSummary(flags, io, { records: readRecordsFromPath(flags.file), source: resolve(flags.file) });
  const repoPath = resolve(flags.repo ?? process.cwd());
  const store = makeRecordStore(flags, repoPath);
  return cmdSummary(flags, io, {
    records: store.readAll({ sessionId: flags.session }),
    source: store.recordsDir,
    eventsDir: join(store.stateDir, 'events'),
    repoPath,
  });
}

function cmdRecords(positionals, flags, io) {
  const sub = positionals[0];
  if (!sub || !['data-flow', 'prune', 'export'].includes(sub)) {
    io.stderr('Usage: modulator records <data-flow|prune|export> [options]\n');
    return 2;
  }

  const repoPath = resolve(flags.repo ?? process.cwd());
  const store = makeRecordStore(flags, repoPath);

  if (sub === 'data-flow') {
    const info = store.describeDataFlow({
      localOnly: Boolean(flags['local-only']),
      provider: typeof flags.provider === 'string' ? flags.provider : null,
      model: typeof flags.model === 'string' ? flags.model : null,
      mode: typeof flags.mode === 'string' ? flags.mode : 'active',
      exportOptIn: Boolean(flags['opt-in']),
    });
    if (flags.json) {
      io.stdout(`${JSON.stringify(info, null, 2)}\n`);
    } else {
      const lines = [
        'Modulator Data-Flow & Privacy Disclosure',
        `Mode: ${info.mode} (local_only=${info.local_only})`,
        '',
        'Local Storage (strictly on disk, outside repo checkout):',
        `  state_dir: ${info.local_storage.state_dir}`,
        `  records_dir: ${info.local_storage.records_dir}`,
        `  outside_repo_checkout: ${info.local_storage.outside_repo_checkout}`,
        `  network_telemetry: ${info.local_storage.network_telemetry}`,
        `  export_policy: ${info.local_storage.export_policy}`,
        '',
        'Model Provider Inference (distinct from local storage):',
        `  provider: ${info.model_provider_inference.provider}`,
        `  sends_to_configured_provider: ${info.model_provider_inference.sends_to_configured_provider}`,
        ...(info.model_provider_inference.content_reaching_provider.length > 0
          ? [`  content_reaching_provider: ${info.model_provider_inference.content_reaching_provider.join('; ')}`]
          : []),
        `  note: ${info.model_provider_inference.note}`,
        '',
        'Redaction & Replay:',
        `  ${info.redaction_and_replay.disclosure}`,
      ];
      io.stdout(`${lines.join('\n')}\n`);
    }
    return 0;
  }

  if (sub === 'prune') {
    const maxAgeDays = flags['max-age-days'] !== undefined ? Number(flags['max-age-days']) : null;
    const maxRecords = flags['max-records'] !== undefined ? Number(flags['max-records']) : null;
    if (maxAgeDays === null && maxRecords === null) {
      io.stderr('Usage: modulator records prune --max-age-days <n> [--max-records <n>]\n');
      return 2;
    }
    const res = store.prune({ maxAgeDays, maxRecords });
    if (flags.json) {
      io.stdout(`${JSON.stringify({ ok: true, ...res }, null, 2)}\n`);
    } else {
      io.stdout(
        `Pruned ${res.removed_count} record(s); retained ${res.retained_count} record(s).` +
          (res.cutoff_timestamp ? ` (cutoff: ${res.cutoff_timestamp})` : '') +
          '\n',
      );
    }
    return 0;
  }

  // sub === 'export'
  const optIn = Boolean(flags['opt-in']);
  const outputPath = flags.out ?? null;
  const sessionId = typeof flags.session === 'string' && flags.session.trim() ? flags.session.trim() : null;
  const redact = !flags['no-redact'];
  const stripFileExcerpts = !flags['keep-file-excerpts'];
  const format = flags.format === 'json' ? 'json' : 'jsonl';

  const res = store.exportRecords({
    optIn,
    outputPath,
    sessionId,
    redact,
    stripFileExcerpts,
    format,
  });

  if (flags.json) {
    io.stdout(`${JSON.stringify({ ok: true, manifest: res.manifest, record_count: res.records.length }, null, 2)}\n`);
  } else {
    io.stdout(
      `Exported ${res.manifest.record_count} record(s)` +
        (res.manifest.output_path ? ` to ${res.manifest.output_path}` : ' (in-memory; pass --out <path> to write file)') +
        `\nredacted=${res.manifest.redacted}, replayable=${res.manifest.replayable}\n` +
        `${res.manifest.replay_disclosure}\n`,
    );
  }
  return 0;
}

const RE_SLUG = /^[a-z0-9][a-z0-9._-]{1,63}$/;

const BUILTIN_FACT_DESCRIPTIONS = Object.freeze({
  current: 'Bounded excerpt of the current file section around a failed edit (provided by edit_did_not_match).',
  facts: 'Compact start-of-session repository and environment facts captured by the adapter.',
  file: 'Path of a truncated or syntactically incomplete written file (provided by file_incomplete).',
  nearby: 'Nearby directory entries around a missing file or path (provided by path_not_found).',
  parse_error: 'Bounded syntax or parse error detail for an incomplete write (provided by file_incomplete).',
  problems: 'Working-tree Git hygiene problems observed by the adapter (provided by diff_unclean).',
  repair: 'How to repair the incomplete file: complete its end, or write it again (provided by file_incomplete).',
  regressed: 'Summary of previously passing checks that regressed (provided by tests_regressed_twice).',
  regressed_check: 'Command of the previously passing check that regressed (provided by tests_regressed_twice).',
  review_brief: 'Bounded review scope and diff summary supplied by the adapter at review start.',
  share: 'Formatted percentage share of session budget consumed (provided by budget_ahead_of_progress).',
  unchecked_files: 'Source files that changed after the last command that could check them (provided by edits_unchecked).',
});

function isPlainObject(val) {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function slugifyRepoPackId(repoPath) {
  const base = basename(repoPath)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-._]+$/g, '');
  const prefix = base && /^[a-z0-9]/.test(base) ? base.slice(0, 48) : 'repo';
  const candidate = `${prefix}-team`.slice(0, 64);
  return RE_SLUG.test(candidate) ? candidate : 'repo-team';
}

function writePrivateFile(path, content) {
  checkStoreFile(path);
  writeFileAtomic(path, content);
}

function stampPackDigest(pack, digest) {
  const stamped = {};
  let inserted = false;
  for (const [k, v] of Object.entries(pack)) {
    if (k === 'digest') {
      stamped.digest = digest;
      inserted = true;
    } else {
      stamped[k] = v;
      if (k === 'owner' && !Object.hasOwn(pack, 'digest') && !inserted) {
        stamped.digest = digest;
        inserted = true;
      }
    }
  }
  if (!inserted) stamped.digest = digest;
  return stamped;
}

function formatParamSchemaSummary(params) {
  const entries = Object.entries(params ?? {});
  if (entries.length === 0) return 'none';
  return entries
    .map(([key, spec]) => {
      const parts = [spec.type];
      if (spec.min !== undefined || spec.max !== undefined) {
        parts.push(`[${spec.min ?? '-inf'}..${spec.max ?? 'inf'}]`);
      }
      if (Array.isArray(spec.values)) {
        parts.push(`(${spec.values.join('|')})`);
      }
      if (spec.required) parts.push('required');
      return `${key}: ${parts.join(' ')}`;
    })
    .join(', ');
}

function parsePositiveIntFlag(raw, flagName) {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`${flagName} must be a positive integer (got ${JSON.stringify(raw)})`);
  }
  return n;
}

function readJsonFileStrict(filePath, label = 'JSON file') {
  const abs = resolve(filePath);
  if (!existsSync(abs)) {
    throw new Error(`${label} not found: ${abs}`);
  }
  const raw = readFileSync(abs, 'utf8');
  try {
    return { path: abs, value: JSON.parse(raw) };
  } catch (err) {
    throw new Error(`Invalid JSON in ${abs}: ${err.message}`);
  }
}

// Validate the entire set before invoking a runner or replacing even the first file.
function checkDistillOutputs(flags, names, inputs, discovery = null) {
  const reserved = [
    ...inputs, makeTrustStore(flags).storePath, discovery?.config_path,
    ...(discovery?.packs ?? []).map(item => item.source_path),
  ].filter(Boolean).map(canonicalizeRepoPath);
  const recordsDir = resolveRecordsDir(flags, resolveStateDir(flags));
  const outputs = {};
  for (const name of names) {
    if (!flags[name]) continue;
    const path = resolve(flags[name]);
    checkStoreFile(path);
    const canonical = canonicalizeRepoPath(path);
    if (reserved.includes(canonical)) {
      throw new Error(`Refusing to overwrite an input, store or another output: ${path}`);
    }
    if (isPathInsideDir(path, recordsDir)) {
      throw new Error('Choose an output destination separate from the live record store.');
    }
    outputs[name] = path;
    reserved.push(canonical);
  }
  return outputs;
}

function cmdDetectors(flags, io) {
  const registry = createDefaultRegistry();
  const detectors = registry.listDetectors().map((name) => {
    const det = registry.getDetector(name);
    return {
      name: det.name,
      description: det.description,
      events: det.events ? [...det.events] : ['start', 'tool_call', 'tool_result', 'finish'],
      supports_expect: det.supportsExpect,
      params: det.params,
      provides_facts: [...det.providesFacts],
    };
  });

  if (flags.json) {
    io.stdout(`${JSON.stringify({ ok: true, count: detectors.length, detectors }, null, 2)}\n`);
    return 0;
  }

  io.stdout(`Trusted Detectors (${detectors.length}):\n`);
  for (const det of detectors) {
    const factsStr = det.provides_facts.length ? ` | facts: ${det.provides_facts.map((f) => `{${f}}`).join(', ')}` : '';
    const paramsStr = Object.keys(det.params).length ? ` | params: ${formatParamSchemaSummary(det.params)}` : '';
    io.stdout(
      `  - ${det.name} [events: ${det.events.join(', ')} | expect: ${det.supports_expect ? 'yes' : 'no'}${paramsStr}${factsStr}]\n`,
    );
    if (det.description) {
      io.stdout(`      ${det.description}\n`);
    }
  }
  return 0;
}

function cmdTransforms(flags, io) {
  const registry = createDefaultRegistry();
  const transforms = registry.listTransforms().map((name) => {
    const tr = registry.getTransform(name);
    return {
      name: tr.name,
      description: tr.description,
      targets: [...tr.targets],
      params: tr.params,
    };
  });

  if (flags.json) {
    io.stdout(`${JSON.stringify({ ok: true, count: transforms.length, transforms }, null, 2)}\n`);
    return 0;
  }

  io.stdout(`Built-in Transforms (${transforms.length}):\n`);
  for (const tr of transforms) {
    io.stdout(
      `  - ${tr.name} [targets: ${tr.targets.join(', ')} | params: ${formatParamSchemaSummary(tr.params)}]\n`,
    );
    if (tr.description) {
      io.stdout(`      ${tr.description}\n`);
    }
  }
  return 0;
}

function cmdFacts(flags, io) {
  const registry = createDefaultRegistry();
  const providersByFact = new Map();
  for (const detName of registry.listDetectors()) {
    const det = registry.getDetector(detName);
    for (const factName of det.providesFacts) {
      let list = providersByFact.get(factName);
      if (!list) {
        list = [];
        providersByFact.set(factName, list);
      }
      list.push(`detector:${detName}`);
    }
  }

  const facts = registry.listFacts().map((name) => {
    const providers = providersByFact.get(name);
    return {
      name,
      placeholder: `{${name}}`,
      description: BUILTIN_FACT_DESCRIPTIONS[name] ?? 'Registered template fact placeholder.',
      provided_by: providers ? [...providers].sort() : ['adapter'],
    };
  });

  if (flags.json) {
    io.stdout(`${JSON.stringify({ ok: true, count: facts.length, facts }, null, 2)}\n`);
    return 0;
  }

  io.stdout(`Built-in Facts (${facts.length}):\n`);
  for (const fact of facts) {
    io.stdout(`  - ${fact.placeholder} [${fact.provided_by.join(', ')}] — ${fact.description}\n`);
  }
  return 0;
}

function buildStarterTeamPack(packId) {
  const pack = {
    schema_version: SCHEMA_VERSIONS.RULE_PACK,
    pack_id: packId,
    layer: 'team',
    version: '0.1.0',
    owner: 'team',
    description:
      'Repository-local example. Review and measure the rules before approving this pack by ID.',
    rules: [
      {
        id: 'migration-needs-rollback',
        pack: 'team',
        description:
          'Remind the team to check rollback. A follow-up command alone cannot prove rollback passed.',
        when: {
          event: 'tool_result',
          role: 'build',
          tool: ['edit', 'write'],
          path: 'db/migrations/**',
          detector: 'edit_applied',
        },
        do: {
          tell: 'Verify rollback for this migration in a disposable test database before finishing.',
        },
        expect: {
          detector: 'executed',
          within_turns: 3,
        },
        limit: {
          per_session: 1,
        },
        tags: ['team', 'database', 'migration'],
      },
    ],
  };
  return stampPackDigest(pack, computePackDigest(pack));
}

function cmdRuleInit(flags, io) {
  const repoPath = resolve(flags.repo ?? process.cwd());
  if (!existsSync(repoPath) || !statSync(repoPath).isDirectory()) {
    throw new Error(`Repository directory does not exist: ${repoPath}`);
  }

  let packId;
  if (flags.id !== undefined) {
    if (!RE_SLUG.test(flags.id)) {
      throw new Error(
        `Invalid --id "${flags.id}": expected slug matching ^[a-z0-9][a-z0-9._-]{1,63}$`,
      );
    }
    packId = flags.id;
  } else {
    packId = slugifyRepoPackId(repoPath);
  }

  const modulatorDir = join(repoPath, MODULATOR_DIR_NAME);
  const packPath = join(modulatorDir, MODULATOR_PACK_FILE);
  const configPath = join(modulatorDir, MODULATOR_CONFIG_FILE);

  if (!isPathInsideDir(packPath, repoPath) || !isPathInsideDir(configPath, repoPath)) {
    throw new Error(`Refused to write outside repository path: ${repoPath}`);
  }

  const existingPackStat = lstatSync(packPath, { throwIfNoEntry: false });
  if (existingPackStat && !flags.force) {
    const msg = `Refusing to overwrite existing ${packPath}. Pass --force to overwrite.`;
    if (flags.json) {
      io.stdout(`${JSON.stringify({ ok: false, error: msg, pack_path: packPath }, null, 2)}\n`);
    } else {
      io.stderr(`${msg}\n`);
    }
    return 1;
  }

  const pack = buildStarterTeamPack(packId);
  writePrivateFile(packPath, `${JSON.stringify(pack, null, 2)}\n`);

  let configCreated = false;
  const existingConfigStat = lstatSync(configPath, { throwIfNoEntry: false });
  if (!existingConfigStat) {
    const starterConfig = {
      schema_version: 'pathguided-modulator-config/v2',
      disabled_rules: [],
    };
    writePrivateFile(configPath, `${JSON.stringify(starterConfig, null, 2)}\n`);
    configCreated = true;
  }

  if (flags.json) {
    io.stdout(
      `${JSON.stringify(
        {
          ok: true,
          repo_path: repoPath,
          pack_id: pack.pack_id,
          digest: pack.digest,
          pack_path: packPath,
          config_path: configPath,
          pack_overwritten: Boolean(existingPackStat),
          config_created: configCreated,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    io.stdout(`${existingPackStat ? 'Overwrote' : 'Created'} ${packPath} (pack_id=${pack.pack_id}, digest=${pack.digest})\n`);
    if (configCreated) {
      io.stdout(`Created ${configPath}\n`);
    } else {
      io.stdout(`Kept existing ${configPath}\n`);
    }
    io.stdout(
      `Review and measure the pack in ${repoPath}. After editing, run rule digest --write and rule validate on ${packPath}.\n` +
      `After reviewing the digest, use modulator trust approve --pack-id ${packId} with --repo set to the repository path above.\n`,
    );
  }
  return 0;
}

function cmdRuleValidate(positionals, flags, seenFlags, io) {
  const targetPath = positionals[0];
  if (!targetPath) {
    io.stderr('Usage: modulator rule validate <path> [--adapter <pi|dsh|opencode|opencode2|hermes|claude-code|codex|agy|kilo|omp|cursor|cline|strix>] [--repo <path>] [--json]\n');
    return 2;
  }

  const repoPath = seenFlags.has('repo') ? resolve(flags.repo) : null;
  const adapter = resolveAdapterCapabilities(flags.adapter, repoPath);
  const packPath = repoPath ? resolve(repoPath, targetPath) : resolve(targetPath);

  const { value: pack } = readJsonFileStrict(packPath, 'Rule pack file');
  const registry = createDefaultRegistry();
  const capabilities = adapter.capabilities;

  const security = assertPackNoPrivilegeExpansion(pack);
  const schemaAndRegistry = validateRulePack(pack, {
    registry,
    requireDetectorImpl: true,
    requireTransformImpl: true,
    verifyDigest: true,
  });

  const computedDigest = isPlainObject(pack) ? computePackDigest(pack) : null;
  const declaredDigest = isPlainObject(pack) && typeof pack.digest === 'string' ? pack.digest : null;
  const digestIssues = [];
  if (isPlainObject(pack) && !Object.hasOwn(pack, 'digest')) {
    digestIssues.push({
      code: 'MISSING_DIGEST',
      path: 'pack.digest',
      message: `pack.digest: missing canonical SHA-256 digest (computed ${computedDigest}); run "modulator rule digest ${targetPath} --write"`,
    });
  }
  const digestMatched = Boolean(computedDigest && declaredDigest === computedDigest);

  // Per-rule adapter capability check, generalizability lint, and exact rule-level diagnostics.
  const ruleDiagnostics = [];
  const capabilityErrors = [];
  const capabilityIssues = [];
  const lintErrors = [];
  const lintWarnings = [];
  const lintIssues = [];
  const rulesList = isPlainObject(pack) && Array.isArray(pack.rules) ? pack.rules : [];
  const packDisabledSet = isPlainObject(pack) && Array.isArray(pack.disabled_rules)
    ? new Set(pack.disabled_rules)
    : new Set();

  for (let idx = 0; idx < rulesList.length; idx += 1) {
    const rule = rulesList[idx];
    const ruleId = isPlainObject(rule) && typeof rule.id === 'string' && rule.id.trim()
      ? rule.id
      : `<rules[${idx}]>`;
    const ruleDisabled =
      isPlainObject(rule) &&
      (rule.enabled === false || (typeof rule.id === 'string' && packDisabledSet.has(rule.id)));
    const capCheck = checkRuleCapabilities(rule, capabilities);
    const mappedCapIssues = ruleDisabled ? [] : capCheck.issues.map((iss, capIdx) => ({
      ...iss,
      severity: 'error',
      adapter: adapter.id,
      capability: capCheck.missing[capIdx],
      rule_id: ruleId,
    }));
    for (const ci of mappedCapIssues) {
      capabilityIssues.push(ci);
      capabilityErrors.push(ci.message);
    }

    const lint = lintRuleGeneralizability(rule);
    const rulePrefix = `pack.rules[${idx}]`;

    const relatedSchemaIssues = schemaAndRegistry.issues.filter(
      (iss) => iss.rule_id === ruleId || iss.path === rulePrefix || iss.path.startsWith(`${rulePrefix}.`),
    );
    const relatedSecurityIssues = security.issues.filter(
      (iss) => iss.path === rulePrefix || iss.path.startsWith(`${rulePrefix}.`),
    );
    const mappedLintIssues = lint.issues.map((iss) => ({
      code: iss.code,
      severity: iss.severity,
      path: `${rulePrefix}.${iss.field}`,
      field: iss.field,
      rule_id: ruleId,
      message: `${rulePrefix} (${ruleId}) ${iss.message}`,
    }));

    for (const li of mappedLintIssues) {
      lintIssues.push(li);
      if (li.severity === 'error') lintErrors.push(li.message);
      else lintWarnings.push(li.message);
    }

    const rErrors = [
      ...relatedSecurityIssues.map((i) => i.message),
      ...relatedSchemaIssues.map((i) => i.message),
      ...mappedCapIssues.map((i) => i.message),
      ...mappedLintIssues.filter((i) => i.severity === 'error').map((i) => i.message),
    ];
    const rWarnings = mappedLintIssues.filter((i) => i.severity === 'warning').map((i) => i.message);

    ruleDiagnostics.push({
      rule_id: ruleId,
      index: idx,
      ok: rErrors.length === 0,
      disabled: ruleDisabled,
      required_capabilities: capCheck.required,
      missing_capabilities: capCheck.missing,
      errors: rErrors,
      warnings: rWarnings,
      issues: [
        ...relatedSecurityIssues.map((i) => ({ ...i, severity: 'error', rule_id: ruleId })),
        ...relatedSchemaIssues.map((i) => ({ ...i, severity: 'error', rule_id: ruleId })),
        ...mappedCapIssues,
        ...mappedLintIssues,
      ],
    });
  }

  // Optional repository context checks (--repo): validate `.modulator/config.json` and same-layer collisions.
  const repoErrors = [];
  const repoIssues = [];
  if (repoPath) {
    const repoMod = loadRepoModulatorDir(repoPath, { registry });
    repoErrors.push(...repoMod.errors);
    repoIssues.push(...repoMod.issues);
    const canonicalValidated = canonicalizeRepoPath(packPath);
    const packRuleIds = new Set(
      rulesList.filter((r) => isPlainObject(r) && typeof r.id === 'string').map((r) => r.id),
    );
    for (const sibling of repoMod.packs) {
      if (canonicalizeRepoPath(sibling.source_path) === canonicalValidated) continue;
      if (isPlainObject(pack) && pack.layer === sibling.layer) {
        for (const sr of sibling.pack.rules ?? []) {
          if (packRuleIds.has(sr.id)) {
            const msg = `pack.rules (${sr.id}): same-layer collision with "${sibling.pack_id}" (${sibling.source_path})`;
            repoIssues.push({ code: 'DUPLICATE_RULE_ID', path: 'pack.rules', rule_id: sr.id, message: msg });
            repoErrors.push(msg);
          }
        }
      }
    }
  }

  const allErrors = [
    ...security.errors,
    ...schemaAndRegistry.errors,
    ...capabilityErrors,
    ...digestIssues.map((i) => i.message),
    ...lintErrors,
    ...repoErrors,
  ];
  const allIssues = [
    ...security.issues,
    ...schemaAndRegistry.issues,
    ...capabilityIssues,
    ...digestIssues,
    ...lintIssues,
    ...repoIssues,
  ];
  const capabilitiesOk = capabilityIssues.length === 0;
  const lintAllOk = lintErrors.length === 0;
  const repoContextOk = repoErrors.length === 0;
  const ok = security.ok && schemaAndRegistry.ok && capabilitiesOk && digestMatched && lintAllOk && repoContextOk;

  if (flags.json) {
    io.stdout(
      `${JSON.stringify(
        {
          ok,
          adapter: {
            id: adapter.id,
            adapter_id: adapter.adapter_id,
            display_name: adapter.display_name,
            capabilities: adapter.capabilities.capabilities,
          },
          path: packPath,
          pack_id: isPlainObject(pack) ? (pack.pack_id ?? null) : null,
          layer: isPlainObject(pack) ? (pack.layer ?? null) : null,
          version: isPlainObject(pack) ? (pack.version ?? null) : null,
          rules_count: rulesList.length,
          digest: {
            declared: declaredDigest,
            computed: computedDigest,
            matched: digestMatched,
          },
          checks: {
            schema_and_registry: schemaAndRegistry.ok,
            adapter_capabilities: capabilitiesOk,
            privilege_boundary: security.ok,
            generalizability_lint: lintAllOk,
            digest: digestMatched,
            ...(repoPath ? { repo_context: repoContextOk } : {}),
          },
          errors: allErrors,
          warnings: lintWarnings,
          issues: allIssues,
          rule_diagnostics: ruleDiagnostics,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    const statusLabel = ok ? 'VALID' : 'INVALID';
    const header = isPlainObject(pack) && pack.pack_id
      ? `${pack.pack_id}@${pack.version ?? '?'} [${pack.layer ?? '?'}]`
      : packPath;
    io.stdout(`${statusLabel}: ${header} (${rulesList.length} rule(s))\n`);
    io.stdout(`  adapter: ${adapter.id} (${adapter.display_name})\n`);
    io.stdout(`  digest: ${digestMatched ? `OK (${computedDigest})` : `MISMATCH/MISSING (declared=${declaredDigest ?? 'none'}, computed=${computedDigest ?? 'n/a'})`}\n`);
    if (allErrors.length > 0) {
      io.stderr(`Validation errors (${allErrors.length}):\n`);
      for (const err of allErrors) {
        io.stderr(`  - ${err}\n`);
      }
    }
    if (lintWarnings.length > 0) {
      io.stdout(`Warnings (${lintWarnings.length}):\n`);
      for (const warn of lintWarnings) {
        io.stdout(`  ! ${warn}\n`);
      }
    }
  }

  return ok ? 0 : 1;
}

function cmdRuleDigest(positionals, flags, seenFlags, io) {
  const targetPath = positionals[0];
  if (!targetPath) {
    io.stderr('Usage: modulator rule digest <path> [--write] [--json]\n');
    return 2;
  }

  const repoPath = seenFlags.has('repo') ? resolve(flags.repo) : null;
  const packPath = repoPath ? resolve(repoPath, targetPath) : resolve(targetPath);
  const { value: pack } = readJsonFileStrict(packPath, 'Rule pack file');
  if (!isPlainObject(pack)) {
    throw new Error(`Expected a JSON object in ${packPath}`);
  }

  const digest = computePackDigest(pack);
  const previousDigest = typeof pack.digest === 'string' ? pack.digest : null;
  const changed = previousDigest !== digest;
  let written = false;

  if (flags.write) {
    const updated = stampPackDigest(pack, digest);
    writePrivateFile(packPath, `${JSON.stringify(updated, null, 2)}\n`);
    written = true;
  }

  if (flags.json) {
    io.stdout(
      `${JSON.stringify(
        {
          ok: true,
          path: packPath,
          pack_id: pack.pack_id ?? null,
          digest,
          previous_digest: previousDigest,
          changed,
          written,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    const status = written
      ? (changed ? 'stamped' : 'unchanged (re-written)')
      : (changed ? 'differs from file' : 'matches file');
    io.stdout(`${digest}  ${packPath} (${status})\n`);
  }
  return 0;
}

function cmdRule(positionals, flags, seenFlags, io) {
  const sub = positionals[0];
  if (!sub || !['init', 'validate', 'digest'].includes(sub)) {
    io.stderr('Usage: modulator rule <init|validate|digest> [options]\n');
    return 2;
  }
  if (sub === 'init') return cmdRuleInit(flags, io);
  if (sub === 'validate') return cmdRuleValidate(positionals.slice(1), flags, seenFlags, io);
  return cmdRuleDigest(positionals.slice(1), flags, seenFlags, io);
}

function cmdDistillMine(transcriptArgs, flags, io) {
  if (transcriptArgs.length === 0) {
    io.stderr('Usage: modulator distill mine <transcripts...> [--min-occurrences <n>] [--out <path>] [--json]\n');
    return 2;
  }

  const minOccurrences = flags['min-occurrences'] !== undefined
    ? parsePositiveIntFlag(flags['min-occurrences'], '--min-occurrences')
    : 2;

  const filePaths = transcriptArgs.map((p) => {
    const abs = resolve(p);
    if (!existsSync(abs)) {
      throw new Error(`Transcript file not found: ${abs}`);
    }
    return abs;
  });

  const result = mineTranscriptFiles(filePaths, { minOccurrences });

  const { out: outPath } = checkDistillOutputs(flags, ['out'], filePaths);
  if (outPath) {
    writePrivateFile(outPath, `${JSON.stringify(result, null, 2)}\n`);
  }

  if (flags.json) {
    io.stdout(`${JSON.stringify({ ok: true, ...result, ...(outPath ? { out: outPath } : {}) }, null, 2)}\n`);
    return 0;
  }

  io.stdout(
    `Distill Mine: ${result.clusters.length} cluster(s) from ${result.total_sources} source(s), ${result.total_sessions} session(s), ${result.total_events} event(s), ${result.total_records} record(s) (min_occurrences=${minOccurrences})\n`,
  );
  if (result.clusters.length === 0) {
    io.stdout(
      `  No recurring failure clusters met min_occurrences=${minOccurrences}` +
        (result.filtered_out_clusters > 0
          ? ` (${result.filtered_out_clusters} singleton/below-threshold cluster(s) filtered out; try --min-occurrences 1).`
          : '.') +
        '\n',
    );
  } else {
    result.clusters.forEach((c, idx) => {
      io.stdout(
        `  [${idx}] ${c.cluster_id} (${c.kind}) — ${c.occurrence_count} occurrence(s) across ${c.session_count} session(s)\n`,
      );
      io.stdout(`      summary: ${c.summary}\n`);
      io.stdout(
        `      event=${c.event_type}, role=${c.role}, detector=${c.detector ?? 'none'}, expect=${c.recommended_expect_detector ?? 'none'}${c.path_pattern ? `, path=${c.path_pattern}` : ''}\n`,
      );
      for (const ev of c.citations.slice(0, 3)) {
        io.stdout(
          `      evidence: session=${ev.session_id} turn=${ev.turn} seq=${ev.seq} tool=${ev.tool ?? '-'} path=${ev.path ?? '-'} — ${ev.excerpt}\n`,
        );
      }
    });
  }
  if (outPath) {
    io.stdout(`Wrote mined clusters JSON to ${outPath}\n`);
  }
  return 0;
}

const HABIT_ROWS = [
  ['sessions', 'Sessions', 'count'],
  ['median_turns', 'Responses per session (median)', 'count'],
  ['actions_per_turn', 'Operations per response', 'number'],
  ['bundled_turns', 'Responses with 2+ operations', 'percent'],
  ['serial_lookup_turns', 'Look-up right after a look-up', 'percent'],
  ['lookups_before_first_edit', 'Look-ups before first edit (median)', 'count'],
  ['edits_by_script', 'Edits made by script', 'percent'],
  ['checks_per_edit', 'Checks per edit', 'number'],
  ['check_after_last_edit', 'Ran a check after last edit', 'percent'],
  ['diff_after_last_edit', 'Read own diff after last edit', 'percent'],
  ['blind_retries_per_100_turns', 'Same failed command again, per 100', 'number'],
];

function cmdDistillHabits(sessionArgs, flags, io) {
  if (sessionArgs.length === 0) {
    io.stderr('Usage: modulator distill habits <sessions...> [--min-turns <n>] [--out <path>] [--json]\n');
    return 2;
  }
  const minTurns = flags['min-turns'] !== undefined ? parsePositiveIntFlag(flags['min-turns'], '--min-turns') : 8;
  const filePaths = sessionArgs.map((p) => {
    const abs = resolve(p);
    if (!existsSync(abs)) throw new Error(`Session file not found: ${abs}`);
    return abs;
  });
  const { out: outPath } = checkDistillOutputs(flags, ['out'], filePaths);

  const imported = filePaths.map(importSession);
  const unrecognized = filePaths.filter((_, i) => !imported[i]);
  const groups = compareHabits(imported, { minTurns });
  const compared = groups.reduce((n, g) => n + g.sessions, 0);
  const result = {
    min_turns: minTurns, files: filePaths.length, compared,
    unrecognized: unrecognized.length, left_out: filePaths.length - unrecognized.length - compared, groups,
  };
  if (outPath) writePrivateFile(outPath, `${JSON.stringify(result, null, 2)}\n`);
  if (flags.json) {
    io.stdout(`${JSON.stringify({ ok: true, ...result, ...(outPath ? { out: outPath } : {}) }, null, 2)}\n`);
    return 0;
  }

  io.stdout(`Compared ${compared} of ${filePaths.length} session(s). Left out ${result.left_out} that changed no files or had fewer than ${minTurns} responses, and ${unrecognized.length} in an unrecognized format.\n`);
  for (const path of unrecognized.slice(0, 5)) io.stderr(`Unrecognized format: ${path}\n`);
  const show = (value, format) => value === null ? '-'
    : format === 'percent' ? `${Math.round(value * 100)}%` : format === 'number' ? value.toFixed(1) : String(value);
  for (const group of groups) {
    io.stdout(`\n${group.group}\n`);
    for (const [key, label, format] of HABIT_ROWS) io.stdout(`  ${label.padEnd(38)}${show(group[key], format).padStart(8)}\n`);
  }
  if (outPath) io.stdout(`\nWrote habits JSON to ${outPath}\n`);
  return 0;
}

function selectMinedCluster(clusters, selector) {
  if (selector === undefined || selector === null) {
    return { index: 0, cluster: clusters[0] };
  }
  const raw = String(selector).trim();
  if (/^\d+$/.test(raw)) {
    const idx = Number(raw);
    if (idx < 0 || idx >= clusters.length) {
      throw new Error(
        `--cluster index ${idx} is out of range (found ${clusters.length} cluster(s): 0..${clusters.length - 1})`,
      );
    }
    return { index: idx, cluster: clusters[idx] };
  }
  const idx = clusters.findIndex(
    (c) => c.cluster_id === raw || c.error_signature === raw || c.detector === raw,
  );
  if (idx < 0) {
    const available = clusters.map((c, i) => `[${i}] ${c.cluster_id} (${c.error_signature})`).join(', ');
    throw new Error(`No mined cluster matched --cluster "${raw}". Available: ${available}`);
  }
  return { index: idx, cluster: clusters[idx] };
}

async function loadModelRunnerCallback(modulePath) {
  const abs = resolve(modulePath);
  if (!existsSync(abs)) {
    throw new Error(`Model runner module not found: ${abs}`);
  }
  const mod = await import(pathToFileURL(abs).href);
  const fn = [mod.default, mod.draftModel, mod.runModel, mod.run].find((v) => typeof v === 'function');
  if (!fn) {
    throw new Error(
      `Model runner module ${abs} must export a default function (or named export draftModel, runModel, or run).`,
    );
  }
  return fn;
}

async function cmdDistillDraft(transcriptArgs, flags, seenFlags, io) {
  if (transcriptArgs.length === 0) {
    io.stderr(
      'Usage: modulator distill draft <transcripts...> [--cluster <index|key>] [--pack-id <id>] [--repo <path>] [--pack-out <path>] [--dossier-out <path>] [--model-runner <module-path>] [--json]\n',
    );
    return 2;
  }

  const minOccurrences = flags['min-occurrences'] !== undefined
    ? parsePositiveIntFlag(flags['min-occurrences'], '--min-occurrences')
    : 2;

  const filePaths = transcriptArgs.map((p) => {
    const abs = resolve(p);
    if (!existsSync(abs)) {
      throw new Error(`Transcript file not found: ${abs}`);
    }
    return abs;
  });

  if (flags['pack-id'] !== undefined && !RE_SLUG.test(flags['pack-id'])) {
    throw new Error(
      `Invalid --pack-id "${flags['pack-id']}": expected slug matching ^[a-z0-9][a-z0-9._-]{1,63}$`,
    );
  }

  const registry = createDefaultRegistry();
  const capabilities = buildPiAdapterCapabilities();
  const mined = mineTranscriptFiles(filePaths, { registry, minOccurrences });

  if (mined.clusters.length === 0) {
    const hint = mined.filtered_out_clusters > 0
      ? ` (${mined.filtered_out_clusters} cluster(s) were below --min-occurrences ${minOccurrences}; try --min-occurrences 1)`
      : '';
    throw new Error(`No recurring failure clusters found to draft from${hint}.`);
  }

  const { index: selectedIndex, cluster } = selectMinedCluster(mined.clusters, flags.cluster);
  const repoPath = seenFlags.has('repo') ? resolve(flags.repo) : null;
  const discovered = discoverPacks({ repoPath, registry });
  if (!discovered.ok) throw new Error(`Pack discovery failed:\n- ${discovered.errors.join('\n- ')}`);
  const existingPacks = discovered.packs.map(p => p.pack);
  const existingPack = discovered.packs.find(p =>
    p.source_kind === 'repo_team' && basename(p.source_path) === MODULATOR_PACK_FILE)?.pack ?? null;

  const outputs = checkDistillOutputs(flags, ['pack-out', 'dossier-out'], [...filePaths, flags['model-runner']], discovered);
  const packOutPath = outputs['pack-out'] ?? null;
  const dossierOutPath = outputs['dossier-out'] ?? null;
  const modelCallback = flags['model-runner'] ? await loadModelRunnerCallback(flags['model-runner']) : null;

  const packMeta = {};
  if (flags['pack-id']) {
    packMeta.pack_id = flags['pack-id'];
  } else if (repoPath && !existingPack) {
    packMeta.pack_id = slugifyRepoPackId(repoPath);
  }

  const draft = await draftRule({
    cluster,
    model: modelCallback,
    packMeta,
    existingPack,
    registry,
    capabilities,
    fallbackToTemplate: false,
  });

  const dossier = draft.rule
    ? buildReviewDossier({
        cluster,
        draft,
        registry,
        existingPacks,
      })
    : null;
  const dossierMarkdown = dossier ? renderReviewDossierMarkdown(dossier) : null;

  if (packOutPath && draft.ok && draft.pack) {
    writePrivateFile(packOutPath, `${JSON.stringify(draft.pack, null, 2)}\n`);
  }
  if (dossierOutPath && dossierMarkdown) {
    writePrivateFile(dossierOutPath, `${dossierMarkdown}\n`);
  }

  if (flags.json) {
    io.stdout(
      `${JSON.stringify(
        {
          ok: draft.ok,
          cluster_index: selectedIndex,
          cluster,
          draft,
          dossier,
          dossier_markdown: dossierMarkdown,
          pack_out: draft.ok ? packOutPath : null,
          dossier_out: dossierMarkdown ? dossierOutPath : null,
        },
        null,
        2,
      )}\n`,
    );
  } else if (!draft.ok) {
    io.stderr(
      `Draft failed validation/lint (${draft.source}, attempts=${draft.attempts}):\n- ${draft.errors.join('\n- ')}\n`,
    );
  } else {
    io.stdout(
      `Drafted rule "${draft.rule.id}" in pack "${draft.pack.pack_id}@${draft.pack.version}" (${draft.source})\n`,
    );
    io.stdout(`  cluster: [${selectedIndex}] ${cluster.cluster_id} (${cluster.occurrence_count} occurrence(s) across ${cluster.session_count} session(s))\n`);
    io.stdout(`  digest:  ${draft.digest}\n`);
    io.stdout(`  checks:  schema/registry=PASS, security=PASS, lint=PASS\n`);
    if (packOutPath) io.stdout(`  pack:    ${packOutPath}\n`);
    if (dossierOutPath) io.stdout(`  dossier: ${dossierOutPath}\n`);
    else if (dossierMarkdown) {
      io.stdout('\n');
      io.stdout(`${dossierMarkdown}\n`);
    }
  }

  return draft.ok ? 0 : 1;
}

function loadCandidateRuleForTrial(ruleFilePath, ruleIdFlag, registry, capabilities) {
  const { path: absPath, value: parsed } = readJsonFileStrict(ruleFilePath, 'Candidate rule/pack file');
  if (!isPlainObject(parsed)) {
    throw new Error(`Expected a v2 RulePack or RuleDefinition JSON object in ${absPath}`);
  }

  const security = assertPackNoPrivilegeExpansion(
    Array.isArray(parsed.rules) ? parsed : { rules: [parsed] },
  );
  if (!security.ok) {
    throw new Error(`Candidate rule rejected by security boundary:\n- ${security.errors.join('\n- ')}`);
  }

  if (parsed.schema_version === SCHEMA_VERSIONS.RULE_PACK || Array.isArray(parsed.rules)) {
    const packCheck = validateRulePack(parsed, {
      registry,
      capabilities,
      requireDetectorImpl: true,
      requireTransformImpl: true,
      verifyDigest: true,
    });
    if (!packCheck.ok) {
      throw new Error(`Candidate pack failed validation:\n- ${packCheck.errors.join('\n- ')}`);
    }
    if (parsed.rules.length === 0) {
      throw new Error(`Candidate pack "${parsed.pack_id}" in ${absPath} contains no rules.`);
    }

    let selected;
    if (ruleIdFlag) {
      selected = parsed.rules.find((r) => r.id === ruleIdFlag);
      if (!selected) {
        const available = parsed.rules.map((r) => r.id).join(', ');
        throw new Error(`Rule "${ruleIdFlag}" not found in ${absPath}. Available: ${available}`);
      }
    } else if (parsed.rules.length === 1) {
      selected = parsed.rules[0];
    } else {
      const available = parsed.rules.map((r) => r.id).join(', ');
      throw new Error(`Pack ${absPath} contains ${parsed.rules.length} rules; pass --rule-id <id>. Available: ${available}`);
    }

    return {
      ruleId: selected.id,
      candidateRule: {
        // The trial measures the rule it names, even one its pack ships turned off.
        rule: { ...structuredClone(selected), enabled: true },
        pack_id: parsed.pack_id,
        pack_version: parsed.version,
        pack_layer: parsed.layer,
        pack_digest: computePackDigest(parsed),
      },
      sourcePath: absPath,
    };
  }

  if (typeof parsed.id === 'string' && isPlainObject(parsed.when) && isPlainObject(parsed.do)) {
    if (ruleIdFlag && parsed.id !== ruleIdFlag) {
      throw new Error(`--rule-id "${ruleIdFlag}" does not match standalone rule ID "${parsed.id}" in ${absPath}`);
    }
    const ruleCheck = validateRule(parsed, {
      registry,
      capabilities,
      requireDetectorImpl: true,
      requireTransformImpl: true,
    });
    if (!ruleCheck.ok) {
      throw new Error(`Candidate rule failed validation:\n- ${ruleCheck.errors.join('\n- ')}`);
    }
    return {
      ruleId: parsed.id,
      candidateRule: structuredClone(parsed),
      sourcePath: absPath,
    };
  }

  throw new Error(`Unrecognized rule file format in ${absPath}: expected v2 RulePack or RuleDefinition JSON.`);
}

function loadFalsePositiveLabels(labelsPath) {
  const { path: absPath, value: raw } = readJsonFileStrict(labelsPath, 'Audit labels JSON');
  if (!isPlainObject(raw)) {
    throw new Error(`Expected a JSON object mapping record_id -> boolean in ${absPath}`);
  }
  const mapObj = Object.hasOwn(raw, 'labels') ? raw.labels : raw;
  if (!isPlainObject(mapObj)) {
    throw new Error(`Expected "labels" to be a plain JSON object mapping record_id -> boolean in ${absPath}`);
  }
  const normalized = Object.create(null);
  for (const [recordId, verdict] of Object.entries(mapObj)) {
    if (!recordId.trim()) {
      throw new Error(`Invalid empty record_id key in ${absPath}`);
    }
    if (typeof verdict !== 'boolean') {
      throw new Error(
        `Invalid false-positive classification for "${recordId}" in ${absPath}: expected boolean (true = false positive, false = valid trigger), got ${typeof verdict}`,
      );
    }
    normalized[recordId] = verdict;
  }
  return {
    path: absPath,
    classifier: (record) => (Object.hasOwn(normalized, record.record_id) ? normalized[record.record_id] : undefined),
  };
}

function cmdDistillTrial(flags, seenFlags, io) {
  if (!flags.rule || !flags.events) {
    io.stderr(
      'Usage: modulator distill trial --rule <pack.json> [--rule-id <id>] --events <path> [--labels <json>] [--repo <path>] [--out <path>] [--records-out <path>] [--events-out <path>] [--json]\n',
    );
    return 2;
  }

  const registry = createDefaultRegistry();
  const capabilities = buildPiAdapterCapabilities();
  const trustStore = makeTrustStore(flags);

  const candidate = loadCandidateRuleForTrial(flags.rule, flags['rule-id'], registry, capabilities);
  const loadedLabels = flags.labels ? loadFalsePositiveLabels(flags.labels) : null;

  const repoPath = seenFlags.has('repo') ? resolve(flags.repo) : null;
  const stacks = parseStacks(flags.stack);
  const extraPackPaths = (flags.pack ?? []).map((p) => resolve(p));
  const includeUniversal = flags['no-universal'] ? false : undefined;
  const packsDir = flags['packs-dir'] ? resolve(flags['packs-dir']) : DEFAULT_BUNDLED_PACKS_DIR;

  const discovered = discoverPacks({
    packsDir,
    repoPath,
    stacks,
    includeUniversal,
    extraPackPaths,
    registry,
    includeFailedTeamPacks: true,
  });
  const resolution = resolvePacks(discovered.packs, {
    registry,
    capabilities,
    trustStore,
    repoPath,
    interactive: false,
    disabledRules: discovered.config?.disabled_rules ?? [],
    repoBudgets: discovered.config?.budgets ?? null,
  });
  if (!discovered.ok || !resolution.ok) {
    const errors = [...new Set([...discovered.errors, ...resolution.errors])];
    throw new Error(`Active pack resolution failed:\n- ${errors.join('\n- ')}`);
  }

  const effectiveCaps = {
    ...capabilities,
    budgets: resolution.effectiveBudgets.effective,
  };
  const packOptions = enginePackOptions(discovered, resolution);
  const loadedInput = loadReplayEventsFromFile(flags.events, flags);
  if (flags.run !== undefined && loadedInput.sourceFormat !== 'pg17-report') {
    throw new Error('--run requires a PG17 report.');
  }
  const events = loadedInput.runs.flatMap((r) => r.events);
  if (events.length === 0) {
    throw new Error('distill trial requires at least one event.');
  }

  const trial = runSilentTrial({
    events,
    candidateRule: candidate.candidateRule,
    activePacks: packOptions.packs,
    approvedTeamDigests: packOptions.approvedTeamDigests,
    disabledRules: [...new Set([...packOptions.disabledRules, candidate.ruleId])],
    registry,
    capabilities: effectiveCaps,
    ...(loadedLabels ? { falsePositiveClassifier: loadedLabels.classifier } : {}),
  });

  const proposedActionsCount = trial.observer_records.filter((r) => r.decision?.status === 'selected').length;
  const report = {
    ok: trial.non_interference.ok,
    source_format: loadedInput.sourceFormat,
    proposed_actions_count: proposedActionsCount,
    ...trial,
  };

  const outputs = checkDistillOutputs(flags, ['records-out', 'events-out', 'out'],
    [candidate.sourcePath, flags.events, loadedLabels?.path], discovered);
  const recordsOutPath = outputs['records-out'];
  const eventsOutPath = outputs['events-out'];
  const outPath = outputs.out;
  if (recordsOutPath) {
    const body = trial.observer_records.map((r) => JSON.stringify(r)).join('\n') + (trial.observer_records.length ? '\n' : '');
    writePrivateFile(recordsOutPath, body);
    report.records_out = recordsOutPath;
  }

  if (eventsOutPath) {
    const body = events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : '');
    writePrivateFile(eventsOutPath, body);
    report.events_out = eventsOutPath;
  }

  if (outPath) {
    writePrivateFile(outPath, `${JSON.stringify(report, null, 2)}\n`);
    report.out = outPath;
  }

  if (flags.json) {
    io.stdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const m = trial.metrics;
    io.stdout(`Silent Trial: rule="${trial.rule_id}" (${loadedInput.sourceFormat})\n`);
    io.stdout(`  verdict:          ${trial.verdict} (passed=${trial.passed})\n`);
    io.stdout(`  non_interference: ${trial.non_interference.ok ? 'PASS (0 mismatches)' : `FAIL (${trial.non_interference.mismatches.length} mismatch(es))`}\n`);
    io.stdout(`  sessions:         ${m.triggered_sessions}/${m.total_sessions} triggered (${(m.trigger_rate * 100).toFixed(1)}%)\n`);
    io.stdout(`  opportunities:    ${m.opportunities} | proposed_actions: ${proposedActionsCount}\n`);
    io.stdout(
      `  responses:        within_window=${m.within_window}, late_pass=${m.late_pass}, miss=${m.misses}, incomplete=${m.incomplete}, unknown=${m.unknown}, unmeasured=${m.unmeasured}, none=${m.none}\n`,
    );
    if (m.audited_sample_count > 0 || trial.audit_sample_ids.length > 0) {
      io.stdout(
        `  audit:            ${m.audited_sample_count}/${trial.audit_sample_ids.length} classified${m.false_positive_rate != null ? ` (false_positive_rate=${(m.false_positive_rate * 100).toFixed(1)}%)` : ''}\n`,
      );
    }
    if (trial.reasons.length > 0) {
      io.stdout(`  reasons:\n${trial.reasons.map((r) => `    - ${r}`).join('\n')}\n`);
    }
    if (outPath) {
      io.stdout(`Wrote silent trial JSON to ${outPath}\n`);
    }
    if (recordsOutPath) {
      io.stdout(`Wrote observer records JSONL to ${recordsOutPath}\n`);
    }
    if (eventsOutPath) {
      io.stdout(`Wrote normalized events JSONL to ${eventsOutPath}\n`);
    }
  }

  return trial.non_interference.ok ? 0 : 1;
}

function cmdDistillDecide(flags, io) {
  if (!flags.silent) {
    io.stderr(
      'Usage: modulator distill decide --silent <json> [--screen <json>] [--paired <json>] [--json]\n',
    );
    return 2;
  }

  const silentRaw = readJsonFileStrict(flags.silent, 'Silent trial JSON').value;
  const silentTrial = isPlainObject(silentRaw?.silent_trial) ? silentRaw.silent_trial : silentRaw;
  if (!isPlainObject(silentTrial) || typeof silentTrial.rule_id !== 'string' || !RE_SLUG.test(silentTrial.rule_id) ||
      !Object.values(SILENT_TRIAL_VERDICTS).includes(silentTrial.verdict) ||
      silentTrial.passed !== (silentTrial.verdict === SILENT_TRIAL_VERDICTS.ADVANCE)) {
    throw new Error('Expected a silent trial report with a rule ID, verdict and matching passed flag.');
  }
  if (silentTrial.passed && (silentTrial.non_interference?.ok !== true ||
      ['non_interference', 'false_positive', 'observability', 'headroom'].some(key => silentTrial.gates?.[key] !== true))) {
    throw new Error('Advancing requires a complete silent trial with all gates passed.');
  }
  if (flags.paired && !flags.screen) throw new Error('--paired requires --screen for the same rule.');

  let checkpointScreen = null;
  if (flags.screen) {
    const screenRaw = readJsonFileStrict(flags.screen, 'Checkpoint screen JSON').value;
    checkpointScreen = isPlainObject(screenRaw?.checkpoint_screen) ? screenRaw.checkpoint_screen : screenRaw;
    if (!isPlainObject(checkpointScreen) || checkpointScreen.rule_id !== silentTrial.rule_id ||
        !['pass', 'fail', 'inconclusive'].includes(checkpointScreen.verdict) ||
        checkpointScreen.passed !== (checkpointScreen.verdict === 'pass') ||
        (checkpointScreen.passed && (checkpointScreen.new_tool_errors !== 0 ||
          !Number.isFinite(checkpointScreen.conversion_lift) || checkpointScreen.conversion_lift <= 0))) {
      throw new Error('Expected a checkpoint screen with a consistent outcome for the same rule.');
    }
  }

  let pairedAnalysis = null;
  if (flags.paired) {
    const pairedRaw = readJsonFileStrict(flags.paired, 'Paired analysis JSON').value;
    pairedAnalysis = isPlainObject(pairedRaw?.primary_comparison)
      ? pairedRaw.primary_comparison
      : isPlainObject(pairedRaw?.paired_analysis)
        ? pairedRaw.paired_analysis
        : pairedRaw;
    if (!isPlainObject(pairedAnalysis) || pairedAnalysis.candidate_rule_id !== silentTrial.rule_id ||
        !Object.values(PAIRED_VERDICTS).includes(pairedAnalysis.verdict)) {
      throw new Error('Expected a paired analysis with a verdict for the same rule.');
    }
  }

  const decision = decideRuleLifecycle({
    silentTrial,
    checkpointScreen,
    pairedAnalysis,
  });

  if (flags.json) {
    io.stdout(`${JSON.stringify({ ok: true, ...decision }, null, 2)}\n`);
  } else {
    io.stdout(`Distill Decision: rule="${decision.rule_id}"\n`);
    io.stdout(`  recommendation: ${decision.recommendation}\n`);
    io.stdout(`  stage_reached:  ${decision.stage_reached}\n`);
    if (decision.reasons.length > 0) {
      io.stdout(`  reasons:\n${decision.reasons.map((r) => `    - ${r}`).join('\n')}\n`);
    }
    if (decision.next_actions.length > 0) {
      io.stdout(`  next_actions:\n${decision.next_actions.map((a) => `    - ${a}`).join('\n')}\n`);
    }
  }
  return 0;
}

async function cmdDistill(positionals, flags, seenFlags, io) {
  const sub = positionals[0];
  if (!sub || !['mine', 'habits', 'draft', 'trial', 'decide'].includes(sub)) {
    io.stderr('Usage: modulator distill <mine|habits|draft|trial|decide> [options]\n');
    return 2;
  }
  if (sub === 'mine') return cmdDistillMine(positionals.slice(1), flags, io);
  if (sub === 'habits') return cmdDistillHabits(positionals.slice(1), flags, io);
  if (sub === 'draft') return cmdDistillDraft(positionals.slice(1), flags, seenFlags, io);
  if (sub === 'trial') return cmdDistillTrial(flags, seenFlags, io);
  return cmdDistillDecide(flags, io);
}

/**
 * Execute the Pi Modulator v2 CLI programmatically or from argv.
 *
 * @param {string[]} argv Arguments after `node src/cli/modulator.mjs`
 * @param {{ stdout?: (s: string) => void, stderr?: (s: string) => void }} [io]
 * @returns {Promise<number>} Process exit code
 */
export async function runCli(argv = process.argv.slice(2), io = {}) {
  const out = {
    stdout: typeof io.stdout === 'function' ? io.stdout : (s) => process.stdout.write(s),
    stderr: typeof io.stderr === 'function' ? io.stderr : (s) => process.stderr.write(s),
  };

  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    out.stderr(`Error: ${err.message}\n`);
    return 2;
  }

  const { positionals, flags, seenFlags } = parsed;
  const [command, ...rest] = positionals;

  if (flags.version) {
    out.stdout(`${VERSION}\n`);
    return 0;
  }

  if (!command || flags.help || command === 'help') {
    out.stdout(HELP_TEXT);
    return 0;
  }

  try {
    if (command === 'status') return cmdStatus(flags, out, projectSource(flags));
    if (command === 'doctor') return cmdDoctor(flags, out, projectSource(flags));
    if (command === 'init') return await cmdInit(flags, out);
    if (command === 'config') return cmdConfig(rest, flags, out);
    if (command === 'check-spec') return await cmdCheckSpec(rest, flags, out);
    if (command === 'witness') return await cmdWitness(flags, out);
    if (command === 'summary') return cmdSessionSummary(flags, out);
    if (command === 'detectors') return cmdDetectors(flags, out);
    if (command === 'transforms') return cmdTransforms(flags, out);
    if (command === 'facts') return cmdFacts(flags, out);
    if (command === 'rule') return cmdRule(rest, flags, seenFlags, out);
    if (command === 'distill') return await cmdDistill(rest, flags, seenFlags, out);
    if (command === 'explain') return cmdExplain(flags, out);
    if (command === 'trust') return cmdTrust(rest, flags, seenFlags, out);
    if (command === 'replay') return cmdReplay(rest, flags, seenFlags, out);
    if (command === 'scorecard') return cmdScorecard(rest, flags, out);
    if (command === 'records') return cmdRecords(rest, flags, out);

    out.stderr(`Unknown command "${command}". Run "modulator --help" for usage.\n`);
    return 2;
  } catch (err) {
    if (flags.json) {
      out.stdout(`${JSON.stringify({ ok: false, error: err?.message ?? String(err) }, null, 2)}\n`);
    } else {
      out.stderr(`Error: ${err?.message ?? String(err)}\n`);
    }
    return 1;
  }
}

// Some Node 23 and early 24 releases predate import.meta.main.
if (import.meta.main ?? (process.argv[1] && existsSync(process.argv[1]) &&
    realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))) {
  // A reader such as `head` can close the pipe early. That ends the output, not the command.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', (error) => { if (error.code !== 'EPIPE') throw error; });
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}
