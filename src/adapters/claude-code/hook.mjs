#!/usr/bin/env node
// Claude Code hook command for Modulator. Claude Code starts it once per lifecycle event, with the event
// as JSON on stdin, and reads the answer as JSON from stdout. It always exits 0: an answer of `{}`
// changes nothing, and is also the answer to a malformed event or an internal error.
// Codex sends almost the same events, so its adapter (`../codex/`) runs this code with its own `host`.
// Pure Node >=22.19 ESM, zero external dependencies.

import { loadModelProfiles } from '../../config/model-profiles.mjs';
import { resolveSessionConfig } from '../../config/resolve-config.mjs';
import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computePackDigest, RUN_MODE_SET, SCHEMA_VERSIONS, validateEvent } from '../../contracts/index.mjs';
import { createEngine } from '../../core/index.mjs';
import { createDefaultRegistry } from '../../detectors/index.mjs';
import {
  createTrustStore, defaultStateDir, discoverPacks, enginePackOptions, resolvePacks,
} from '../../packs/index.mjs';
import { redactText } from '../../packs/record-store.mjs';
import { parseWorkflowCommand } from '../../workflow/commands.mjs';
import { RE_SOURCE_FILE } from '../../detectors/helpers.mjs';
import { activityLine, describeActivity, describeSkippedChecks, ruleDescriptions } from '../activity-line.mjs';
import { frameworkFacts } from '../framework-context.mjs';
import { stackFileFacts } from '../stack-signals.mjs';
import { formatReviewFindingsForBuilder, withoutFindingDetails } from '../pi/isolated-review.mjs';
import {
  captureObservationsForEvent, checkoutRoot, isGitDiffCommand, isPathOutsideCheckout, resolveInsideCheckout, sha256Prefixed,
} from '../pi/observations.mjs';
import { captureBuildBaseline, captureReviewScope, markHead } from '../pi/session-commits.mjs';
import { createAdapterRecordStore } from '../records.mjs';
import { createStackSession, fileCheckRules, finishStackEvidence, stackDigestRoles } from '../stack-session.mjs';
import { describeUnresolvedChecks } from '../unresolved-checks.mjs';
import {
  buildClaudeCodeAdapterCapabilities,
  claudeCodeDisabledRules,
  createClaudeCodeAdapter,
  createSessionStore,
  isProcessAlive,
  readSessionState,
  toHookOutput,
} from './adapter.mjs';
import {
  HOOK_EVENTS, normalizeClaudeToolName, normalizeSessionId, readClaudeCall, readClaudeModel, readClaudeResult,
  readTranscriptPrompts,
} from './observations.mjs';
import {
  buildReviewTask, isInsideReview, readSpec, reviewerForModel, runClaudeCodeReview,
} from './spawn-review.mjs';
import {
  describeWitness, isBuildModel, MIN_WITNESS_MS, newWitnessDir, pickWitness, pruneWitnessDirs, removeWitnessDir, replayMessage,
  replaySavedWitnesses, resolveWitnessConfig, searchWitnesses, witnessMessage,
} from './witness.mjs';

export const SECOND_LOOK_RULE_ID = 'second-look';
// Claude Code itself ends a turn after 8 refusals in a row.
const MAX_FINISH_REFUSALS = 3;
// The `timeout` of the Stop hook in the documented settings, and the part of it that saving the result needs.
const STOP_TIMEOUT_MS = 600_000;
const STOP_RESERVE_MS = 30_000;
const MAX_PROMPTS = 50;
const MAX_PROMPT_CHARS = 20_000;
const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;

/** What differs between the hosts that run these hooks. */
export const CLAUDE_CODE_HOST = Object.freeze({
  id: 'claude-code',
  name: 'Claude Code',
  modelChecks: true, // Reviews.
  reviewer: 'claude', // The program that runs the models of its provider.
  witnessCheck: true,
  disabledRules: claudeCodeDisabledRules,
  projectDir: (env) => env.CLAUDE_PROJECT_DIR,
  /** Capabilities that depend on the session. */
  sessionCapabilities: () => ({}),
  /** How the user starts a command of the spec workflow, or null where Modulator is not installed as a plugin. */
  workflowCommand: (env) => env.CLAUDE_PLUGIN_ROOT ? (name) => `/modulator:${name}` : null,
  /** Claude Code shows a `systemMessage` to the user and keeps it out of the conversation. */
  activity: 'systemMessage',
  /** The payload as Claude Code events. One Codex patch gives one event for each file. */
  readEvents: (payload) => [payload],
});

/** A setting that the user must correct. The hook then stops the session's work instead of ignoring it. */
class ActivationError extends Error {}

// ---------------- Configuration ----------------

function parseMode(raw, name) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value) return null;
  if (value === 'shadow') return 'silent';
  if (!RUN_MODE_SET.has(value)) throw new ActivationError(`Invalid ${name} "${raw}". Use active, silent or off.`);
  return value;
}

/** The settings of one hook. `activate` adds what needs the checkout: the reviews and the witness check. */
export function resolveHookConfig(env = process.env, host = CLAUDE_CODE_HOST, defaultRole = 'chat') {
  const rawRole = String(env.MODULATOR_ROLE ?? '').trim() || defaultRole.trim() || 'chat';
  const role = rawRole.toLowerCase();
  if (!['chat', 'build', 'ambient'].includes(role)) {
    throw new ActivationError(`Invalid MODULATOR_ROLE "${rawRole}". Use chat or build.${host.modelChecks ? ' Reviews start from the build role.' : ''}`);
  }
  return {
    role: role === 'ambient' ? 'chat' : role,
    mode: parseMode(env.MODULATOR_MODE, 'MODULATOR_MODE'),
    stateDir: resolve(env.MODULATOR_STATE_DIR?.trim() || defaultStateDir()),
    maxFinishRefusals: MAX_FINISH_REFUSALS,
    review: null,
    secondLook: null,
    witness: { models: [], warnings: [] },
  };
}

/** Whether another model checks the work, which needs the user's messages and the commit where the session began. */
const hasExtraChecks = (cfg) => Boolean(cfg.review || cfg.secondLook || cfg.witness.models.length);

/** Take the models of the reviews from the user config. Both are off by default, because each one starts a model. */
function addReviews(cfg, { models }, host) {
  if (cfg.role !== 'build') return;
  for (const check of ['review', 'secondLook']) {
    if (models[check]) cfg[check] = reviewerForModel(models[check], host);
  }
}

function addWitnessCheck(cfg, env, checkout) {
  if (cfg.role === 'build') cfg.witness = resolveWitnessConfig(env, { checkout });
}

/**
 * Fit the bundled universal pack to the configured reviews. Naming a reviewer is an explicit choice, so
 * the review also runs for the models that the pack leaves out by default. The files stay as they are.
 */
function withReviewRules(loaded, cfg) {
  if (loaded.layer !== 'universal' || !(cfg.review || cfg.secondLook)) return loaded;
  const pack = structuredClone(loaded.pack);
  const review = pack.rules.find((rule) => rule.id === 'fresh-self-review');
  if (!review) return loaded;
  delete review.when.model;
  if (cfg.secondLook) {
    pack.rules.push({
      ...structuredClone(review),
      id: SECOND_LOOK_RULE_ID,
      description: 'Run one isolated review with a second model on build finish, after the first review.',
      when: { event: 'finish', role: 'build', detector: 'always' },
      limit: { per_session: 1 },
    });
  }
  pack.digest = computePackDigest(pack);
  return { ...loaded, pack, digest: pack.digest };
}

// The CLI and the hooks must agree on which reviews the adapter can run.
export function prepareClaudeReviews(cfg, env, repoRoot, settings, packs = [], host = CLAUDE_CODE_HOST) {
  if (settings.role === 'build') cfg.role = 'build'; // Also from the user config, which `resolveHookConfig` does not read.
  if (settings.mode === 'active') {
    if (host.modelChecks) addReviews(cfg, settings, host);
    if (host.witnessCheck) addWitnessCheck(cfg, env, repoRoot);
  }

  const limits = {
    capabilities: { isolated_review: Boolean(cfg.review || cfg.secondLook) },
    budgets: {
      retries: {
        max_finish_refusals_per_session: cfg.maxFinishRefusals,
        max_review_passes_per_session: (cfg.review ? 2 : 0) + (cfg.secondLook ? 1 : 0),
      },
    },
  };
  return { limits, packs: packs.map((loaded) => withReviewRules(loaded, cfg)) };
}

// Each hook gets a new engine. A successful replacement can remove the
// project evidence needed to evaluate that edit. Keep the input local to
// discovery in this process, never in the saved session or replay events.
function currentEdit(payload, root) {
  if (payload.hook_event_name !== 'PostToolUse' || normalizeClaudeToolName(payload.tool_name) !== 'edit') return;
  const call = readClaudeCall(payload, root);
  const file = resolveInsideCheckout(root, call.path);
  if (file.ok && /(?:^|\/)package\.json$/.test(file.relPath)) {
    return { absPath: file.absPath, input: payload.tool_input };
  }
}

/** Load the packs and create the engine, as the other adapters do at the start of a session. */
function activate(cfg, root, env, { host, payload, events, repoRoot, settings }) {
  if (!isPathOutsideCheckout(cfg.stateDir, repoRoot)) {
    throw new ActivationError(`MODULATOR_STATE_DIR must be outside the repository checkout (${repoRoot}): ${cfg.stateDir}`);
  }
  const { mode } = settings;
  if (mode === 'off') return { mode };
  const registry = createDefaultRegistry();
  const discovered = discoverPacks({
    repoPath: repoRoot,
    opinions: settings.opinions,
    detectStacks: true,
    currentEdit: events.map((event) => currentEdit(event, root)).find(Boolean),
    registry,
    includeFailedTeamPacks: true,
  });
  const { limits, packs } = prepareClaudeReviews(cfg, env, repoRoot, settings, discovered.packs, host);
  Object.assign(limits.capabilities, host.sessionCapabilities(payload));
  discovered.packs = packs;
  const adapterRules = Object.keys(host.disabledRules?.(cfg) ?? {});
  const disabledRules = [...new Set([...settings.disabledRules, ...adapterRules])];
  const resolution = resolvePacks(discovered.packs, {
    registry,
    capabilities: buildClaudeCodeAdapterCapabilities({ ...limits, host }),
    trustStore: createTrustStore({ stateDir: cfg.stateDir }),
    repoPath: repoRoot,
    interactive: false,
    disabledRules,
    disabledAutomaticRules: host.disabledAutomaticRules,
    disabledRulesSource: (id) => adapterRules.includes(id) ? `the ${host.name} adapter` : settings.disabledRulesSource(id),
    repoBudgets: discovered.config?.budgets ?? null,
    sessionId: `${host.id}-activation`,
  });
  if (!discovered.ok || !resolution.ok) {
    throw new ActivationError([...new Set([...discovered.errors, ...resolution.errors])].join('; '));
  }

  const adapter = createClaudeCodeAdapter({
    mode, host, capabilities: limits.capabilities, budgets: structuredClone(resolution.effectiveBudgets.effective),
  });
  const recordStore = createAdapterRecordStore({
    stateDir: cfg.stateDir, repoPath: repoRoot, localOnly: Boolean(discovered.config?.local_only), mode,
  });
  return {
    mode, repoRoot, resolution, adapter, recordStore, disabledRules, notices: settings.notices, warnings: settings.warnings,
    describeRule: ruleDescriptions(resolution.activeRules),
    budgets: adapter.getCapabilities().budgets,
    newEngine: (recordSink) => createEngine({
      modelProfiles: loadModelProfiles(host.id, repoRoot, registry, env),
      ...enginePackOptions(discovered, resolution),
      disabledRules: [...disabledRules, ...resolution.builtInRules],
      registry, capabilities: adapter.getCapabilities(), mode, recordSink,
    }),
  };
}

// ---------------- Session ----------------

function newState(sessionId, cfg, root) {
  return {
    version: 1,
    session_id: sessionId,
    activation_id: randomUUID(),
    root,
    role: cfg.role,
    phase: cfg.role === 'build' ? 'build-1' : 'chat',
    model: 'unknown-model',
    started_at: Date.now(),
    started: false,
    start_text: '',
    start_diff: null,
    head_mark: null,
    seq: 0,
    turn: 0,
    call_index: 0,
    calls: {}, // Calls that started and have no result yet.
    turn_has_result: false,
    entries: [], // Every event with the delivery outcomes of its actions.
    compacted_reminders: [], // Events whose reminders a compaction removed. The next event reports them.
    stack: null,
    diff_reads: [],
    prompts: [],
    blocks: 0, // Refused finishes in a row.
    review: null, // The review that runs now: its process and the seq of its finish attempt.
    review_passes: 0,
    failed_review_revision: null,
    witness: null, // Reproduced witnesses that wait for the repair. The probes are in the folder `dir`.
    witness_run: null, // The search or replay that runs now: its process, and the folder of a search.
    witness_used: [], // Models that already searched in this session.
    spent: { ms: 0, usd: 0 },
    told: [], // Notices that the user has seen.
    build: cfg.build ?? null, // Set by the build command: `{ spec }`, the path that the user named, or null.
  };
}

// The stack session keeps Maps and Sets, which JSON turns into `{}`. Convert all of them, so that a
// new one in the shared stack code survives too.
const toJson = (value) => {
  if (value instanceof Map) return { $map: [...value].map(toJson) };
  if (value instanceof Set) return { $set: [...value].map(toJson) };
  if (Array.isArray(value)) return value.map(toJson);
  return value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toJson(item)])) : value;
};
const fromJson = (value) => {
  if (Array.isArray(value)) return value.map(fromJson);
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value.$map)) return new Map(value.$map.map(fromJson));
  if (Array.isArray(value.$set)) return new Set(value.$set.map(fromJson));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fromJson(item)]));
};

function restoreStack(options, saved) {
  const verified = fromJson(saved?.verified ?? {});
  const session = createStackSession(options, verified);
  const { tsContext, elixirContext, fileChecks } = session.contexts();
  if (tsContext && saved?.ts) {
    const { baselineDigest, lastDigest, pendingEsmError, hadInputs } = saved.ts;
    if (hadInputs) tsContext.onTsState({ type: 'untracked', hasInputs: true });
    tsContext.onTsState({ type: 'baseline', digest: baselineDigest });
    tsContext.onTsState({ type: 'digest', digest: lastDigest });
    tsContext.onTsState({ type: 'esm_error', pendingEsmError });
  }
  if (elixirContext && saved?.elixir) Object.assign(elixirContext, saved.elixir);
  for (const check of fileChecks) Object.assign(check, saved?.files?.[check.prefix]);
  return { session, verified };
}

function saveStack({ session, verified }) {
  const { tsContext, elixirContext, fileChecks } = session.contexts();
  const digests = ({ baselineDigest, lastDigest }) => ({ baselineDigest, lastDigest });
  return {
    verified: toJson(verified),
    ts: tsContext && { ...digests(tsContext), pendingEsmError: tsContext.pendingEsmError, hadInputs: tsContext.hadInputs },
    elixir: elixirContext && digests(elixirContext),
    files: Object.fromEntries(fileChecks.map((check) => [check.prefix, digests(check)])),
  };
}

/**
 * Continue a session in this process. The engine keeps its state in memory only and gives the same
 * decisions for the same events, so replaying the saved events rebuilds its limits, cooldowns and open checks.
 * This takes longer as the session grows: about 0.4 s more per hook after 2000 calls. If that becomes too
 * slow, drop old events that have no record, edit or test run.
 */
function openSession(st, { cfg, active, payload, build, store }) {
  // Subagents share the parent's checks, but their inference route is
  // independent. Preserve that distinction when replaying the session.
  const subagent = Boolean(payload.agent_id);
  const { adapter, budgets, mode, recordStore, resolution } = active;
  let replaying = true;
  const engine = active.newEngine({
    readAll: (filter) => recordStore.readAll(filter),
    write(record) {
      if (replaying) return; // The process that first saw the event wrote it.
      const scoped = structuredClone(record);
      scoped.record_id = sha256Prefixed(st.activation_id + scoped.record_id);
      if (scoped.opportunity?.obligation_id) {
        scoped.opportunity.obligation_id = sha256Prefixed(st.activation_id + scoped.opportunity.obligation_id);
      }
      recordStore.write(scoped);
    },
  });

  const startingBuild = build && st.role !== 'build';
  const roles = [st.role, ...(startingBuild ? ['build'] : [])];
  const digestRoles = stackDigestRoles(resolution.activeRules);
  const observed = (set) => roles.some((role) => set.has(role));
  const stack = restoreStack({
    observeTypeScript: observed(digestRoles.typescript),
    observeElixir: observed(digestRoles.elixir),
    fileRules: observed(digestRoles.files) ? fileCheckRules(resolution.activeRules) : [],
  }, startingBuild ? null : st.stack);
  const diffReads = new Map(st.diff_reads);
  const maxElapsedMs = budgets.parent_task_limits?.max_elapsed_ms ?? null;

  let runningReview = null;
  for (const { event, outcomes = [], subagent: wasSubagent } of st.entries) {
    const { actions } = engine.evaluate(event, { skipModelProfiles: wasSubagent });
    const settled = actions.flatMap((action) => {
      const saved = outcomes.find((outcome) => outcome.rule_id === action.rule_id);
      if (!saved && action.action_type === 'review' && st.review?.seq === event.seq) {
        runningReview = { action, event };
        return [];
      }
      return [{
        ...(saved ?? { status: 'failed', injected_bytes: 0, failure_reason: 'The rules changed during the session' }),
        record_id: action.record_id, rule_id: action.rule_id,
      }];
    });
    if (settled.length) engine.reportDelivery(settled);
  }
  replaying = false;

  const elapsedMs = () => Math.max(0, Date.now() - st.started_at);

  function saveOutcomes(entry, outcomes) {
    if (!outcomes.length) return;
    engine.reportDelivery(outcomes);
    entry.outcomes = [...(entry.outcomes ?? []), ...outcomes.map(({ record_id, ...outcome }) => outcome)];
  }

  /** Evaluate a new event, save it with its outcomes and return what the hook should say. */
  function submit(type, fields) {
    const event = {
      schema_version: SCHEMA_VERSIONS.EVENT,
      session_id: st.session_id, phase: st.phase, role: st.role, turn: st.turn, seq: st.seq++,
      type, model: st.model, call_id: null,
      ...(st.compacted_reminders?.length ? { compacted_reminders: st.compacted_reminders } : {}),
      ...fields,
      timestamp: new Date().toISOString(),
    };
    const check = validateEvent(event);
    if (!check.ok) throw new Error(`Invalid ${type} event:\n- ${check.errors.join('\n- ')}`);
    const decision = engine.evaluate(event, { skipModelProfiles: subagent });
    const ctx = adapter.createDeliveryContext();
    const entry = { event, ...(subagent ? { subagent } : {}) };
    const outcomes = adapter.applyDecision(decision, event, ctx);
    saveOutcomes(entry, outcomes);
    st.entries.push(entry);
    st.compacted_reminders = [];
    const activity = describeActivity(decision.actions, outcomes, {
      eventType: type, records: decision.records, describeRule: active.describeRule,
    });
    return { event, decision, ctx, activity };
  }

  const observe = (fields) => captureObservationsForEvent({
    cwd: st.root, role: st.role, elapsedMs: elapsedMs(), maxElapsedMs, ...fields,
  });

  function markBuildStart({ git }) {
    st.start_diff = git?.diff_sha256 ?? null;
    st.start_head = git ? git.head_sha ?? null : undefined;
    st.start_dirty = git?.dirty;
    if (!hasExtraChecks(cfg)) return;
    st.head_mark = markHead(st.root);
    if (mode !== 'active' || !st.build || !git?.dirty || !st.head_mark.head) return;
    try {
      st.build_baseline = captureBuildBaseline(active.repoRoot, st.head_mark.head,
        store.baselineDir(st.session_id, st.activation_id, { create: true }));
    } catch {
      // Keep stack checks on even when the command's review scope could not be captured.
      st.build_baseline = false;
    }
  }

  /** Record the start once. Returns the text for the model, which only the first event can carry. */
  function ensureStarted() {
    if (st.started) return [];
    st.started = true;
    const observations = observe({ eventType: 'start', disabledRules: active.disabledRules, ...stack.session.contexts() });
    markBuildStart(observations);
    const { ctx } = submit('start', {
      turn: 0,
      start: { mode, parent_session_id: null, review_depth: 0, prompt_prefix_sha256: sha256Prefixed('{}') },
      observations,
    });
    st.start_text = ctx.contexts.join('\n\n');
    return ctx.contexts;
  }

  return {
    st, engine, stack, diffReads, mode, budgets, submit, observe, ensureStarted, markBuildStart,
    get runningReview() { return runningReview; },
    settleReview(outcome) {
      st.review = null;
      if (!runningReview) return; // The rules changed, and no longer ask for this review.
      const { action, event } = runningReview;
      runningReview = null;
      if (outcome.status === 'failed') {
        st.failed_review_revision = event.observations.git?.review_sha256;
      }
      saveOutcomes(st.entries.find((entry) => entry.event.seq === event.seq),
        [{ record_id: action.record_id, rule_id: action.rule_id, ...outcome }]);
    },
    save() {
      st.stack = saveStack(stack);
      st.diff_reads = [...diffReads];
      return st;
    },
  };
}

// ---------------- Hook events ----------------

/** Tell the user something once per session. */
function noticeOnce(st, key, text) {
  return text && isFirst(st, key) ? `modulator: ${text}` : null;
}

function isFirst(st, key) {
  if (st.told.includes(key)) return false;
  st.told.push(key);
  return true;
}

/**
 * Compaction drops everything that hooks added to the conversation. Send the start text again, and let
 * the rules repeat the other reminders at their next trigger. The hook does not get the messages that
 * remain, and the transcript can lag behind them, so every earlier reminder counts as lost.
 */
function onCompacted({ st, engine }) {
  st.compacted_reminders = [...new Set(engine.getRecords()
    .filter(({ opportunity, delivery }) => opportunity.action_type === 'tell' && opportunity.event_type !== 'start' &&
      ['proposed', 'delivered'].includes(delivery.status))
    .map(({ opportunity }) => opportunity.seq))];
  return { contexts: [st.start_text] };
}

function onSessionStart(session, payload, { cfg, active, host, env }) {
  const { st } = session;
  // A resumed conversation still has the start text and the reminders.
  if (st.started) return payload.source === 'compact' ? onCompacted(session) : { contexts: [] };
  for (const record of active.resolution.auditRecords ?? []) {
    try { active.recordStore.write({ ...record, mode: session.mode, role: st.role }); } catch { /* The rules still apply. */ }
  }
  const contexts = session.ensureStarted();
  const command = host.workflowCommand?.(env);
  const activity = ['resume', 'fork'].includes(payload.source) ? null
    : activityLine(command ? `on. Start with ${command('spec')} <goal>` : 'on');
  const { unsupportedRules, warnings } = active.resolution;
  const own = new Set([...active.warnings, ...cfg.witness.warnings]);
  const notices = [...warnings, ...[...own].map((warning) => `${warning}.`)].map((warning) => `modulator: ${warning}`);
  if (unsupportedRules.length) {
    notices.push(`modulator: ${host.name} hooks cannot run these rules, so they are off: ${unsupportedRules.join(', ')}.`);
  }
  return { contexts, notice: notices.join('\n') || null, activity };
}

/**
 * The build command turns the finish checks on for the rest of the session. What the session did before
 * the command is not part of the build, so the checks start from the files as they are now.
 */
function startBuild({ st, observe, stack, markBuildStart }, build) {
  st.build = build;
  if (st.role === 'build') return;
  st.role = 'build';
  st.phase = 'build-1';
  if (!st.started) return; // The start of the session observes the files.
  markBuildStart(observe({ eventType: 'start', ...stack.session.contexts() }));
}

function onUserPromptSubmit(session, payload, context) {
  const { cfg, build, active, host, earlierStart = '' } = context;
  const { st } = session;
  if (build) startBuild(session, build);
  const activity = build && activityLine('checks are on. A finish is held until they pass');
  const contexts = session.ensureStarted().filter((text) => !earlierStart.includes(text));
  const workflowContext = active.mode === 'active' ? host.workflowPromptContext?.(payload.prompt) : null;
  if (workflowContext) contexts.unshift(workflowContext);
  st.turn += 1;
  st.call_index = 0;
  st.calls = {}; // A call that the user interrupted gets no result.
  // The prompt is saved only for a check by another model, which needs to know what the user asked.
  if (hasExtraChecks(cfg) && typeof payload.prompt === 'string' && payload.prompt.trim()) {
    st.prompts = [...st.prompts, payload.prompt.slice(0, MAX_PROMPT_CHARS)].slice(-MAX_PROMPTS);
  }
  return { contexts, activity };
}

/** The folder of a shell command. Claude Code keeps a `cd` into a subfolder for the next command. */
function shellFolder(st, payload, active) {
  const cwd = typeof payload.cwd === 'string' && isAbsolute(payload.cwd) ? payload.cwd : st.root;
  return isPathOutsideCheckout(cwd, active.repoRoot) ? null : cwd;
}

function onPreToolUse(session, payload, { active }) {
  const { st } = session;
  const contexts = session.ensureStarted();
  const call = readClaudeCall(payload, st.root);
  // Hooks do not show turns. A call that starts after a result begins the next one. Open calls alone
  // cannot tell, because a call that the user's permissions deny never gets a result.
  if (st.turn_has_result || Object.keys(st.calls).length === 0) {
    st.turn += 1;
    st.call_index = 0;
    st.turn_has_result = false;
  }
  const cwd = call.tool === 'bash' ? shellFolder(st, payload, active) : st.root;
  const command = cwd && call.command; // A command in another project proves nothing about this one.
  const position = { call_index: st.call_index, turn_call_count: st.call_index + 1 };
  st.call_index += 1;
  const { ctx, activity } = session.submit('tool_call', {
    call_id: call.callId,
    tool: call.tool,
    input: call.input,
    ...(call.redacted ? { redacted: true } : {}),
    ...(call.path ? { path: call.path } : {}),
    ...(call.command ? { command: call.command } : {}),
    ...position,
    observations: session.observe({ eventType: 'tool_call', cwd: cwd ?? st.root, tool: call.tool, path: call.path, command }),
  });
  if (!ctx.block) {
    st.calls[call.callId] = {
      cwd, turn: st.turn, position,
      digests: toJson(session.stack.session.beforeCall(cwd, call.tool, command)),
    };
  }
  return { contexts: [...contexts, ...ctx.contexts], block: ctx.block, activity };
}

function onToolResult(session, payload, { active, host, env }) {
  const { st, engine, diffReads } = session;
  const contexts = session.ensureStarted();
  const call = readClaudeCall(payload, st.root);
  const result = readClaudeResult(payload, call);
  const started = st.calls[call.callId];
  delete st.calls[call.callId];
  st.turn_has_result = true;

  const inProject = call.path && !isPathOutsideCheckout(resolve(st.root, call.path), st.root);

  const cwd = call.tool !== 'bash' ? st.root : started ? started.cwd : shellFolder(st, payload, active);
  const command = cwd && call.command;
  const observations = session.observe({
    eventType: 'tool_result',
    cwd: cwd ?? st.root,
    extraFacts: {
      ...frameworkFacts(engine, st.root, st.role, call.tool, call.path, payload.agent_id ? null : st.model),
      ...stackFileFacts(engine, st.root, st.role, call.tool, call.path, payload.tool_input, payload.agent_id ? null : st.model),
    },
    ...session.stack.session.contexts(fromJson(started?.digests), result.exitCode),
    tool: call.tool,
    path: call.path,
    writtenContent: payload.tool_input?.content,
    command,
    commandUnreadable: Boolean(call.command) && !command,
    isError: result.isError,
    exitCode: result.exitCode,
    cancelled: result.cancelled,
    timedOut: result.timedOut,
    outputExcerpt: result.output_excerpt,
    outputText: result.text,
    toolInput: payload.tool_input,
    diffReads,
    diffOutput: command && isGitDiffCommand(command) ? result.stdout ?? null : null,
    diffTruncated: Boolean(result.cut),
  });
  // Rules read only the parse result of a written file. Its text must not reach the saved session.
  if (!result.isError) for (const excerpt of observations.file_excerpts ?? []) excerpt.content = '';
  const { ctx, activity } = session.submit('tool_result', {
    turn: started?.turn ?? st.turn,
    call_id: call.callId,
    tool: call.tool,
    ...(call.path ? { path: call.path } : {}),
    ...(call.command ? { command: call.command } : {}),
    ...(started?.position ?? {}),
    // Stack and Git diagnostics require unmasked command evidence.
    ...(call.redacted || result.redacted ? { redacted: true } : {}),
    is_error: result.isError,
    exit_code: result.exitCode,
    output_excerpt: result.output_excerpt,
    output_bytes: result.output_bytes,
    output_lines: result.output_lines,
    truncated: result.truncated,
    ...(result.cancelled ? { cancelled: true } : {}),
    ...(result.timedOut ? { timed_out: true } : {}),
    observations,
  });
  const workflow = host.workflowCommand?.(env);
  const unchecked = workflow && st.role === 'chat' && inProject && !result.isError && ['edit', 'write'].includes(call.tool) &&
    RE_SOURCE_FILE.test(call.path) && isFirst(st, 'checks-off');
  return {
    contexts: [...contexts, ...ctx.contexts],
    activity: [activity, unchecked && activityLine(`checks are off. Use ${workflow('build')} to turn them on`)].filter(Boolean).join('\n'),
  };
}

const finishKind = (st) => st.role === 'chat' ? 'reply' : 'stop';

/** Tell the user which probes still fail, and delete the files of the witness check. */
function closeWitnesses({ st }, { cfg }, notices, { current = true } = {}) {
  if (!st.witness) return;
  const { dir, model, failing } = st.witness;
  if (failing.length) {
    notices.push(`modulator: ${current ? `These probes of ${model} still fail on the version checked.`
      : `the turn ended before Modulator could run the probes of ${model} on the latest change. These failed before it.`
    } Check whether the task requires what they expect: ${failing.join(' | ')}`);
  }
  removeWitnessDir(dir, cfg.stateDir);
  st.witness = null;
}

/** End the turn. This retires what was open, so the next request starts without old checks. */
function accept(session, context, attempt = null, notices = []) {
  const { st } = session;
  closeWitnesses(session, context, notices, { current: false });
  session.submit('finish', {
    finish_status: 'accepted',
    finish_kind: finishKind(st),
    observations: { ...session.observe({ eventType: 'finish', finishStatus: 'accepted' }), ...finishStackEvidence(attempt) },
  });
  st.blocks = 0;
  st.calls = {};
  return { notice: notices.filter(Boolean).join('\n') || null };
}

/** Take the snapshot for a finish attempt, with the changes that a review must cover. */
function observeFinish(session, { cfg, store }) {
  const { st } = session;
  const checked = st.role === 'build' && hasExtraChecks(cfg);
  const read = () => {
    const observations = session.observe({
      eventType: 'finish', finishStatus: 'attempt', diffReads: session.diffReads, ...session.stack.session.contexts(),
    });
    const { git } = observations;
    const scope = checked && st.build_baseline !== false && st.head_mark && git?.head_sha &&
      (git.dirty === false || git.diff_sha256)
      ? captureReviewScope(st.root, st.head_mark, git, st.build_baseline?.tree) : null;
    // The dirty baseline belongs to the original history, so it cannot scope a review against another base.
    if (st.build_baseline && scope?.base !== st.head_mark.head) return { observations, scope: null };
    return { observations, scope };
  };
  let { observations, scope } = read();
  // An unreadable reflog leaves HEAD as a fallback base for uncommitted edits.
  const isUnread = () => Boolean(checked && st.head_mark?.head && !scope?.base);
  const incompleteHistory = st.head_mark?.head && scope?.problem && !scope.commits;
  if (isUnread() || incompleteHistory) ({ observations, scope } = read());
  const { git } = observations;
  let problem = null;
  let change = null; // An ID of the content that the session made. A commit alone does not change it.
  if (checked) {
    if (scope?.base) git.review_base_sha = scope.base;
    if (scope?.revision) git.review_sha256 = scope.revision;
    if (scope?.problem) {
      git.unreviewable_commits = true;
      problem = scope.problem;
    }
    // Changes from before the session are not the work of this session.
    const changed = Boolean(scope?.revision) &&
      (git.head_sha !== st.head_mark.head || (git.diff_sha256 ?? null) !== st.start_diff);
    if (changed) change = scope.revision;
    // Re-entering the stop hook after a failed review must leave the next pass for new work.
    if (!change || change === st.failed_review_revision) {
      observations.facts = { ...observations.facts, reviews_disabled: true };
    }
  }
  const baseline = scope && st.build_baseline
    ? { commit: st.build_baseline.commit, repo: store.baselineDir(st.session_id, st.activation_id) } : null;
  return { observations, problem, change, unread: isUnread(), baseline };
}

/**
 * Choose what the witness check does at a finish whose other checks are resolved: run the frozen probes
 * again after a change, or let the next model search. Returns null when nothing is left to do. A probe holds
 * the build at most twice, and each model searches once per session, so this ends.
 */
function nextWitnessStep(session, context, { change, baseSha, baseline }, notices) {
  const { st } = session;
  const { cfg } = context;
  if (!cfg.witness.models.length) return null;
  const remainingMs = Math.min(
    context.startedAt + STOP_TIMEOUT_MS - STOP_RESERVE_MS - Date.now(),
    (session.budgets.parent_task_limits?.max_elapsed_ms ?? Infinity) - st.spent.ms,
  );
  const step = { change, baseSha, baseline, remainingMs };
  if (st.witness) {
    if (st.witness.change !== change) {
      st.witness_run = { pid: process.pid };
      return { ...step, open: st.witness };
    }
    closeWitnesses(session, context, notices); // Claude read them and kept its code.
  }
  if (change === null) return null;
  let used = st.witness_used ?? []; // A session file from before this check has no such list.
  const pick = () => pickWitness(cfg.witness.models, { used, buildModel: st.model });
  let model = pick();
  if (model?.unknown) {
    notices.push(noticeOnce(st, 'witness-self', 'the witness check by the build\'s own model did not run, because Claude Code did not report that model.'));
    used = [...used, model.label];
    model = pick();
  }
  if (!model) return null;
  const maxSpendUsd = session.budgets.parent_task_limits?.max_spend_usd ?? Infinity;
  const obstacle = st.spent.usd >= maxSpendUsd ? 'the spending limit was reached'
    : remainingMs < MIN_WITNESS_MS ? 'too little of the time limit is left' : null;
  if (obstacle) {
    notices.push(noticeOnce(st, `witness ${model.label}`, `the witness check by ${model.label} did not run: ${obstacle}.`));
    return null;
  }
  if (!model.self && isBuildModel(model, st.model)) {
    notices.push(noticeOnce(st, 'witness-model', `the witness check uses the build's model (${model.label}). Another model finds more.`));
  }
  const dir = newWitnessDir(cfg.stateDir);
  st.witness_used = [...used, model.label];
  st.witness_run = { pid: process.pid, dir };
  return { ...step, model, dir, maxSpendUsd, prompts: reviewPrompts(st, context) };
}

/** Record a search or a replay. Returns the text that holds the finish, or null to continue it. */
function recordWitnesses(session, context, step, result, notices) {
  const { st } = session;
  if (st.witness_run?.pid !== process.pid) { // Another process already gave this run up.
    removeWitnessDir(step.dir, context.cfg.stateDir);
    return null;
  }
  st.witness_run = null;
  st.spent.ms += result.elapsedMs;
  st.spent.usd += result.spendUsd ?? 0;
  const { open, model } = step;
  const { witnesses } = result;
  const skipped = result.skipped ??
    (witnesses.length && !open && st.spent.usd >= step.maxSpendUsd ? 'it reached the spending limit' : null);
  if (skipped) {
    notices.push(`modulator: the witness ${open ? 'replay' : `check by ${model.label}`} was skipped: ${redactText(skipped).text.replace(/\s+/g, ' ').slice(0, 300)}.`);
  }
  const failing = skipped || result.stopped ? [] : witnesses.map(describeWitness);

  if (open) {
    st.witness = { ...open, change: step.change, retried: true, failing };
    if (failing.length && !open.retried) {
      st.blocks += 1;
      return replayMessage(witnesses, open.total);
    }
    closeWitnesses(session, context, notices);
    return null;
  }
  if (!failing.length) {
    removeWitnessDir(step.dir, context.cfg.stateDir);
    return null;
  }
  st.witness = {
    dir: step.dir, digest: result.digest, model: model.label, total: witnesses.length, change: step.change, retried: false, failing,
  };
  st.blocks += 1;
  st.phase = 'witness';
  return witnessMessage(model.label, witnesses);
}

/**
 * Handle one finish attempt. Returns what the hook says, or `{ review }` or `{ witness }` for a check that
 * must run outside the lock before the finish can be decided.
 */
function attemptFinish(session, context, notices) {
  const { st, engine, mode } = session;
  const { cfg } = context;
  // A chat reply ends the turn, unless a rule of a pack that covers chat still holds it.
  if (st.role === 'chat' && engine.getOpenObligations(st.session_id).length === 0) return accept(session, context);

  if (st.blocks >= cfg.maxFinishRefusals && mode === 'active') {
    const open = [...new Set(engine.getOpenObligations(st.session_id).map(({ rule_id }) => rule_id))];
    if (open.length) {
      notices.push(`modulator: the turn ended after ${st.blocks} refused finishes. Still open: ${open.join(', ')}.`);
    }
    return accept(session, context, null, notices);
  }

  const { observations, problem, change, unread, baseline } = observeFinish(session, context);
  const { event, decision, ctx, activity } = session.submit('finish', {
    finish_status: 'attempt', finish_kind: finishKind(st), observations,
  });
  if (mode !== 'active') return accept(session, context, observations);

  if (ctx.finishRefusal) {
    st.blocks += 1;
    return { finishRefusal: ctx.finishRefusal, notice: notices.filter(Boolean).join('\n') || null, activity };
  }
  if (problem && !unread) {
    notices.push(noticeOnce(st, 'commits', `some commits of this session are not part of the review: ${problem}.`));
  }
  if (ctx.review) {
    st.review = { pid: process.pid, seq: event.seq };
    const second = ctx.review.rule_id === SECOND_LOOK_RULE_ID;
    return {
      review: {
        second,
        config: second ? cfg.secondLook : cfg.review ?? cfg.secondLook,
        message: ctx.review.message,
        baseSha: observations.git?.review_base_sha ?? null,
        baseline,
        reviewPasses: st.review_passes,
        maxReviewPasses: session.budgets.retries.max_review_passes_per_session,
        budgetLimits: session.budgets.parent_task_limits,
        spentMs: st.spent.ms,
        spentUsd: st.spent.usd,
        prompts: reviewPrompts(st, context),
      },
    };
  }
  if (st.role === 'build' && !unread && !decision.remaining_gaps?.length) {
    const baseSha = observations.git?.review_base_sha ?? null;
    const witness = nextWitnessStep(session, context, { change, baseSha, baseline }, notices);
    if (witness) return { witness };
  }
  if (unread) notices.push(st.build_baseline === undefined
    ? 'modulator: Git could not read the changes at this finish, so a review or witness check that was still due did not run.'
    : 'modulator: Git could not compare the changes with the build command baseline, so a review or witness check that was still due did not run.');
  const unresolved = describeUnresolvedChecks(decision.remaining_gaps ?? [], observations.git?.diff_sha256);
  if (unresolved) notices.push(noticeOnce(st, unresolved.key, unresolved.message));
  const released = st.blocks > 0 && !unresolved && !unread;
  const answer = accept(session, context, observations, notices);
  const { git } = observations;
  // A clean commit or a newly dirty checkout can lack a diff digest.
  const changed = git && (
    (git.diff_sha256 ?? null) !== st.start_diff ||
    (st.start_head !== undefined && (git.head_sha ?? null) !== st.start_head) ||
    (st.start_dirty === false && git.dirty)
  );
  const skipped = st.role === 'build' && describeSkippedChecks(observations.facts,
    ['ts', 'elixir', ...session.stack.session.fileChecks.map(({ prefix }) => prefix)], {
      changed: Boolean(changed),
      isNew: (reason) => isFirst(st, `skipped-check:${reason}`),
    });
  if (skipped) return { ...answer, activity: skipped };
  return { ...answer, activity: released ? activityLine(answer.notice ? 'finish allowed' : 'checks passed, finish allowed') : null };
}

const reviewPrompts = (st, { payload }) => st.prompts.length ? st.prompts : promptsFromTranscript(payload.transcript_path);

function promptsFromTranscript(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return [];
  let fd;
  try {
    fd = openSync(path, 'r');
    const { size } = fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(size, MAX_TRANSCRIPT_BYTES));
    const length = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return readTranscriptPrompts(buffer.toString('utf8', 0, length))
      .slice(-MAX_PROMPTS).map((text) => text.slice(0, MAX_PROMPT_CHARS));
  } catch {
    return []; // The review then judges the change without the request.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Record the result of a review. Returns the finish refusal for findings, or null to continue the finish. */
function recordReview(session, { second, config }, result, notices) {
  const { st } = session;
  const label = `${second ? 'second look' : 'review'} (${[config.program, config.model].filter(Boolean).join(', ')})`;
  const verdict = result.review_result;
  if (!session.runningReview) return null; // Another process already gave this review up.
  session.settleReview(result.delivered
    ? { status: 'delivered', injected_bytes: 0 }
    : { status: 'failed', injected_bytes: 0, failure_reason: String(result.failure_reason ?? 'The review failed').slice(0, 1000) });
  st.spent.ms += result.elapsed_ms ?? 0;
  st.spent.usd += result.spend_usd ?? 0;
  if (verdict) {
    st.review_passes += 1;
    const decided = ['pass', 'needs-fix'].includes(verdict.verdict);
    const attempt = st.entries.findLast(({ event }) => event.type === 'finish' && event.finish_status === 'attempt').event;
    session.submit('finish', {
      phase: `review-${st.review_passes}`,
      role: 'review',
      finish_status: ['cancelled', 'timeout'].includes(verdict.verdict) ? verdict.verdict : 'attempt',
      finish_kind: 'review_verdict',
      ...(decided ? { verdict: verdict.verdict } : { incomplete_reason: `The review ended with "${verdict.verdict}"` }),
      review_result: withoutFindingDetails(verdict),
      observations: {
        elapsed_ms: attempt.observations.elapsed_ms,
        ...(attempt.observations.git ? { git: attempt.observations.git } : {}),
        ...finishStackEvidence(attempt.observations),
      },
    });
  }
  if (verdict?.verdict === 'needs-fix') {
    st.blocks += 1;
    st.phase = `repair-${st.review_passes}`;
    return { reason: `${second ? 'A second model reviewed this change. ' : ''}${formatReviewFindingsForBuilder(verdict)}` };
  }
  notices.push(result.ok ? `modulator: the ${label} passed.`
    : `modulator: the ${label} did not finish, so this change is not reviewed: ${String(result.failure_reason).replace(/\s+/g, ' ').slice(0, 300)}`);
  return null;
}

/** The spec and the user's messages, as another model gets them. */
function describeTask({ root, cfg }, prompts, notices) {
  const path = cfg.build?.spec;
  const spec = readSpec(root, path);
  const problem = spec.problem && `modulator: the review ran without the spec, which ${spec.problem}: ${path}`;
  if (problem && !notices.includes(problem)) notices.push(problem);
  return buildReviewTask({ spec: spec.text, prompts });
}

/** Run one step of the witness check outside the lock, and return what the hook says next. */
async function runWitnessStep(context, step, notices) {
  const { cfg, env, active } = context;
  const shared = { repoRoot: active.repoRoot, baseSha: step.baseSha, baseline: step.baseline, remainingMs: step.remainingMs, env };
  const result = step.open ? await replaySavedWitnesses({ ...shared, open: step.open }) : await searchWitnesses({
    ...shared, dir: step.dir, stateDir: cfg.stateDir, model: step.model, task: describeTask(context, step.prompts, notices),
  });
  return context.inSession((session) => {
    const reason = recordWitnesses(session, context, step, result, notices);
    if (reason) {
      return {
        finishRefusal: { reason }, notice: notices.filter(Boolean).join('\n') || null,
        activity: activityLine('finish held: another model found a case that fails'),
      };
    }
    // Nobody reads the answer of a stopped hook, so start nothing else.
    return result.stopped ? accept(session, context, null, notices) : attemptFinish(session, context, notices);
  });
}

async function onStop(context) {
  const { cfg, payload, env, inSession } = context;
  const notices = [];
  let step = inSession((session) => {
    // After a refusal the state must exist. Without it nothing counts the refusals, so allow the finish.
    if (!session.st.started && payload.stop_hook_active === true) return {};
    if (session.st.review) {
      if (isProcessAlive(session.st.review.pid)) return {}; // Its own hook decides.
      session.settleReview({ status: 'failed', injected_bytes: 0, failure_reason: 'The hook ended during the review' });
    }
    if (session.st.witness_run) {
      const { pid, dir } = session.st.witness_run;
      if (isProcessAlive(pid)) return {};
      session.st.witness_run = null; // A replay simply runs again.
      if (dir) {
        removeWitnessDir(dir, cfg.stateDir);
        notices.push('modulator: the last witness check did not finish, because its hook ended. Its model does not search again in this session.');
      }
    }
    session.ensureStarted();
    if (payload.stop_hook_active !== true) session.st.blocks = 0;
    return attemptFinish(session, context, notices);
  });
  // The pass limit of the engine ends this loop: each review is one pass. Each witness model searches once.
  while (step.review || step.witness) {
    if (step.witness) {
      step = await runWitnessStep(context, step.witness, notices);
      continue;
    }
    const { review } = step;
    const result = await runClaudeCodeReview({
      ...review,
      cwd: context.root,
      scratchDir: join(cfg.stateDir, 'scratch'),
      sessionId: context.sessionId,
      task: describeTask(context, review.prompts, notices),
      env,
    });
    step = inSession((session) => {
      const finishRefusal = recordReview(session, review, result, notices);
      if (finishRefusal) {
        return { finishRefusal, notice: notices.filter(Boolean).join('\n') || null, activity: activityLine('finish held: the review found problems') };
      }
      return attemptFinish(session, context, notices);
    });
  }
  return step;
}

const HANDLERS = {
  SessionStart: onSessionStart,
  UserPromptSubmit: onUserPromptSubmit,
  PreToolUse: onPreToolUse,
  PostToolUse: onToolResult,
  PostToolUseFailure: onToolResult,
};

/** What to do when a setting is wrong: say so, and let no work happen under rules that are not in force. */
function refuseActivation(eventName, message) {
  const reason = `Modulator could not start, so its checks are not in force: ${message}\n` +
    'Correct the setting, or set MODULATOR_MODE=off to work without Modulator.';
  if (eventName === 'SessionStart') return toHookOutput(eventName, { notice: reason });
  if (!['UserPromptSubmit', 'PreToolUse'].includes(eventName)) return {};
  return toHookOutput(eventName, { block: { reason } });
}

/** Combine what the events of one hook say. A refusal of one file refuses the whole patch. */
function mergeAnswers(answers) {
  const texts = (pick) => [...new Set(answers.map(pick).filter(Boolean))].join('\n');
  const reason = texts(({ block }) => block?.reason);
  return {
    contexts: [...new Set(answers.flatMap(({ contexts = [] }) => contexts))],
    block: reason ? { reason } : null,
    notice: texts(({ notice }) => notice) || null,
    activity: texts(({ activity }) => activity) || null,
  };
}

/** Read the build command from a prompt: `{ spec }` with the path that the user named, or null for another prompt. */
function readBuildCommand({ hook_event_name: name, prompt }) {
  const command = name === 'UserPromptSubmit' ? parseWorkflowCommand(prompt) : null;
  return command?.command === 'build' ? { spec: command.specPath } : null;
}

/** Add the line about what Modulator did. `host.activity` names the field that the host shows to the user only. */
function withActivity(output, activity, host, notices) {
  if (!activity || !host.activity || notices !== 'on') return output;
  return { ...output, [host.activity]: [output[host.activity], activity].filter(Boolean).join('\n') };
}

/** Answer one hook event. Returns the JSON for the host. */
export async function handleHook(payload, env = process.env, host = CLAUDE_CODE_HOST, defaultRole) {
  const eventName = payload?.hook_event_name;
  if (isInsideReview(env) || !HOOK_EVENTS.includes(eventName)) return {};
  // Cursor also runs the hooks in `.claude/settings.json`. Its own adapter acts there, and does not pass this field.
  if (payload.cursor_version) return {};
  if (typeof payload.session_id !== 'string' || !payload.session_id) return {};
  const events = host.readEvents(payload)
    .filter((event) => !eventName.includes('Tool') || normalizeClaudeToolName(event.tool_name));
  if (!events.length) return {};

  const startedAt = Date.now();
  let mode, root;
  try {
    // Invalid reviewer settings must never block a prompt when the hook is off or silent.
    mode = parseMode(env.MODULATOR_MODE, 'MODULATOR_MODE');
    if (mode === 'off') return {};
    const candidate = host.projectDir(env)?.trim() || payload.cwd;
    if (typeof candidate !== 'string' || !isAbsolute(candidate)) return {};
    root = realpathSync.native(candidate);
    const repoRoot = checkoutRoot(root);
    const settings = resolveSessionConfig({ adapterId: host.id, cwd: repoRoot, env });
    const cfg = resolveHookConfig(env, host, settings.sources.role === 'default' && defaultRole ? defaultRole : settings.role);
    const sessionId = normalizeSessionId(payload.session_id);
    const build = readBuildCommand(payload);
    const running = build ?? readSessionState({ stateDir: cfg.stateDir, host, sessionId })?.build;
    if (running) {
      cfg.role = 'build';
      cfg.build = running; // A session that starts again in another project is still a build.
    }
    const active = activate(cfg, root, env, { host, payload, events, repoRoot, settings });
    if (active.mode === 'off') return {};

    const store = createSessionStore({ stateDir: cfg.stateDir, repoRoot: active.repoRoot, host });
    const context = { cfg, host, active, payload, env, root, sessionId, startedAt, build, store };
    /** Run `work` with the session under its lock. What it returns is used only after the state is saved. */
    context.inSession = (work) => store.update(sessionId, (saved) => {
      let session;
      try {
        // A session that moved to another project starts again there.
        // One whose first prompt is the build command also starts again, so that it gets the start text of a build.
        const startsWithBuild = build && saved?.turn === 0 && saved.role !== 'build';
        if (startsWithBuild) context.earlierStart = saved.start_text;
        else if (saved?.root === root) session = openSession(saved, context);
      } catch (error) {
        process.stderr.write(`modulator: the saved session cannot be continued and starts again (${error.message})\n`);
      }
      session ??= openSession(newState(sessionId, cfg, root), context);
      const model = readClaudeModel(payload);
      if (model && !payload.agent_id) session.st.model = model; // A subagent can use another model.
      const value = work(session);
      context.role = session.st.role;
      return { state: session.save(), value };
    });

    const said = eventName === 'Stop' ? await onStop(context)
      : context.inSession((session) => mergeAnswers(events.map((event) => {
        const answer = HANDLERS[event.hook_event_name](session, event, context);
        return event.problem ? { ...answer, notice: noticeOnce(session.st, 'event-problem', event.problem) } : answer;
      })));
    if (eventName === 'SessionStart') {
      store.prune();
      pruneWitnessDirs(cfg.stateDir);
    }
    if (active.mode !== 'active') return {};
    const output = withActivity(toHookOutput(eventName, said), said.activity, host, active.notices);
    return host.roleField ? { ...output, [host.roleField]: context.role } : output;
  } catch (error) {
    if (error instanceof ActivationError) {
      if (root && !mode) mode = resolveSessionConfig({ adapterId: host.id, cwd: checkoutRoot(root), env }).mode;
      if (mode === 'off' || mode === 'silent') return {};
      return refuseActivation(eventName, error.message);
    }
    process.stderr.write(`modulator: the ${eventName} hook failed and changed nothing (${error?.stack ?? error})\n`);
    return {};
  }
}

/** Run as a hook program: read one event from stdin and write the answer to stdout. */
export async function main(host = CLAUDE_CODE_HOST) {
  let output = {};
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    output = await handleHook(JSON.parse(Buffer.concat(chunks).toString('utf8')), process.env, host);
  } catch (error) {
    process.stderr.write(`modulator: ignored a hook event that is not valid JSON (${error.message})\n`);
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

function isEntryPoint() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) await main();
