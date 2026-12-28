// DeepSeek Harness (`dsh` 0.4.0-rc.1) Cordis plugin entrypoint for Modulator.
// Reviews a finished `build` in a separate `dsh` process (see `spawn-review.mjs`), and can let other
// models prove defects with probes (see `witness.mjs`).
// Loadable via `dsh plugin add` or `dsh --patch <overlay.yml>` pointing at this module, or attached
// directly to a Cordis context via `attachDshModulator(ctx, options)`.
// Pure Node >=22.19 ESM, zero external dependencies.

import { loadModelProfiles } from '../../config/model-profiles.mjs';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  ISOLATED_REVIEW_PHASE,
  ROLE_SET,
  RUN_MODE_SET,
  SCHEMA_VERSIONS,
  validateEvent,
} from '../../contracts/index.mjs';
import { activityLine, ruleDescriptions } from '../activity-line.mjs';
import { parseStackChoice } from '../env.mjs';
import { createAdapterRecordStore } from '../records.mjs';
import { createActivityLog } from '../pi/activity-log.mjs';
import {
  describeFinding,
  findingsToAnswer,
  formatReviewFindingsForBuilder,
  runIsolatedReview,
  withoutFindingDetails,
} from '../pi/isolated-review.mjs';
import { isChangedInGit, runGit } from '../pi/observations.mjs';
import { captureBuildBaseline, captureReviewScope, markHead } from '../pi/session-commits.mjs';
import { reviewFinishFields, splitThinking } from '../pi/spawn-review.mjs';
import {
  findWitnesses, formatReplayMessage, formatWitnessMessage, oneLine, replayWitnesses, searchWithPiProgram,
} from '../pi/witness.mjs';
import { stackFileFacts } from '../stack-signals.mjs';
import { frameworkFacts } from '../framework-context.mjs';
import { createStackSession, fileCheckRules, finishStackEvidence, stackDigestRoles } from '../stack-session.mjs';
import { PARENT_LIMIT_REASONS, describeUnresolvedChecks } from '../unresolved-checks.mjs';
import { resolveSessionConfig } from '../../config/resolve-config.mjs';
import { parseWitnessModels, resolveWitnessModel } from '../../config/user-config.mjs';
import { createEngine } from '../../core/index.mjs';
import { EDIT_TOOLS, RE_SOURCE_FILE } from '../../detectors/helpers.mjs';
import { createDefaultRegistry } from '../../detectors/index.mjs';
import {
  createTrustStore,
  defaultRecordsDir,
  defaultStateDir,
  discoverPacks,
  enginePackOptions,
  formatUnsupportedRules,
  resolvePacks,
} from '../../packs/index.mjs';
import { parseWorkflowCommand } from '../../workflow/commands.mjs';
import {
  DSH_BUILT_IN_RULES,
  DSH_COMPATIBLE_DISABLED_RULES,
  DSH_MESSAGE_SOURCE_KIND,
  buildDshAdapterCapabilities,
  createDshAdapter,
  createDshUserMessage,
} from './adapter.mjs';
import { dshCommand, registerCommands, skillMessage } from './commands.mjs';
import { readSettings } from './config.mjs';
import { createNotices } from './notices.mjs';
import {
  annotateDshErrorExcerpt,
  canonicalPath,
  captureObservationsForEvent,
  captureOutputSummary,
  checkoutRoot,
  extractDshErrorCode,
  extractDshExitCode,
  isPathOutsideCheckout,
  normalizeDshToolName,
  appliedPatchPaths,
  readDshCalls,
  readDshCommand,
  readDshFinalMessage,
  readDshResult,
  sha256Prefixed,
} from './observations.mjs';
import {
  DSH_REVIEW_TIMEOUT_MS,
  DSH_SECOND_LOOK_TIMEOUT_MS,
  describeTask,
  parseDshModel,
  readSpec,
  runDshReview,
  runDshSecondLook,
  runningDsh,
} from './spawn-review.mjs';
import { routeSessions } from './sessions.mjs';
import { DSH_WITNESS_TIMEOUT_MS, findDshWitnesses } from './witness.mjs';

export const name = 'modulator';
export const inject = ['systemPrompt', 'tools'];

export { Config } from './config.mjs';
export { DSH_COMPATIBLE_DISABLED_RULES };

// dsh cuts shell output at this size before the hook runs, and reports it only in the text.
const DSH_BASH_CAPTURE_BYTES = 64 * 1024;

// The rows of dsh that hold providers of the user. Both are in every profile.
const PROVIDER_ROWS = new Set(['llm-pi-ai', 'llm-deepseek']);

const RE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RE_PHASE = /^[a-z0-9][a-z0-9._:-]{0,63}$/;

function parseRole(raw, fallback = 'chat') {
  const value = String(raw ?? '').trim().toLowerCase();
  if (value === 'ambient') return 'chat';
  if (raw == null) return fallback;
  if (!ROLE_SET.has(value)) throw new Error(`Invalid role "${raw}" in the plugin options or MODULATOR_ROLE`);
  return value;
}

function parseMode(raw, fallback = null) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (value === 'shadow') return 'silent';
  if (raw == null) return fallback;
  if (!RUN_MODE_SET.has(value)) throw new Error(`Invalid mode "${raw}" in the plugin options or MODULATOR_MODE`);
  return value;
}

function parseCsvList(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((s) => String(s).trim()).filter(Boolean))];
  }
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))];
}

function sanitizeSessionId(raw, fallback = 'dsh-session') {
  const cleaned = String(raw ?? '').replace(/[^A-Za-z0-9._:-]/g, '-').replace(/^[^A-Za-z0-9]+/, '');
  const out = cleaned.slice(0, 128);
  return RE_SESSION_ID.test(out) ? out : fallback;
}

function sanitizePhase(raw, fallback = 'chat') {
  const cleaned = String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9._:-]/g, '-')
    .replace(/^[^a-z0-9]+/, '');
  const out = cleaned.slice(0, 64);
  return RE_PHASE.test(out) ? out : fallback;
}

function boundedCallId(id) {
  const value = String(id ?? 'call');
  return value.length > 128 ? sha256Prefixed(value) : value;
}

function defaultPhaseForRole(role, reviewDepth = 0) {
  if (role === 'build') return 'build-1';
  if (role === 'review') return reviewDepth > 0 ? ISOLATED_REVIEW_PHASE : 'review-1';
  return 'chat';
}

function formatModelLabel(selection) {
  if (!selection) return 'unknown-model';
  if (typeof selection === 'string') return selection.trim() || 'unknown-model';
  if (typeof selection === 'object') {
    const provider = typeof selection.provider === 'string' ? selection.provider.trim() : '';
    const model = typeof selection.model === 'string'
      ? selection.model.trim()
      : typeof selection.id === 'string'
        ? selection.id.trim()
        : '';
    if (provider && model) return `${provider}/${model}`;
    if (model) return model;
  }
  return 'unknown-model';
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

// The project must not choose where the user's own configuration is, which holds the models that receive the
// code, or that a build counts as a review, which nothing checks.
const USER_ONLY_SETTINGS = [
  'MODULATOR_REVIEW_DEPTH', 'MODULATOR_USER_CONFIG', 'XDG_CONFIG_HOME', 'HOME', 'USERPROFILE', 'APPDATA',
];

/**
 * `dsh` copies the project's `.env` into its own environment. It refuses `DSH_*` names there, but not the
 * shared names. Settings that only the user may choose are taken from their other sources.
 */
function withoutProjectSettings(ctx, env, keys) {
  const launch = ctx?.get?.('launchEnvironment');
  if (typeof launch?.getFrom !== 'function') return env;
  const trusted = { ...env };
  for (const key of keys) {
    const found = launch.getFrom(key, ['process', 'user-env']);
    if (found) trusted[key] = found.value;
    else delete trusted[key];
  }
  return trusted;
}

function detectOpenObligations(engine, sessionId) {
  if (typeof engine?.hasOpenObligations === 'function') {
    return Boolean(engine.hasOpenObligations(sessionId));
  }
  if (typeof engine?.getOpenObligations === 'function') {
    return engine.getOpenObligations(sessionId).length > 0;
  }
  if (typeof engine?.getRecords !== 'function') return false;
  const records = engine.getRecords();
  const latestByObligation = new Map();
  for (const rec of records) {
    if (rec.session_id !== sessionId) continue;
    if (!rec.opportunity?.obligation_armed) continue;
    const key = rec.opportunity.obligation_id || `${rec.opportunity.rule_id}:${rec.opportunity.seq}`;
    latestByObligation.set(key, rec);
  }
  for (const rec of latestByObligation.values()) {
    const status = rec.response?.status;
    const cleared = rec.response?.cleared_finish_gate === true;
    if (!cleared && status !== 'within_window' && status !== 'late_pass' && status !== 'none') {
      return true;
    }
  }
  return false;
}

/**
 * Resolve plugin configuration from explicit options, and from the variables in `../env.mjs`.
 */
export function resolveDshPluginConfig(options = {}, env = process.env) {
  const cwd = resolve(options.cwd ?? process.cwd());
  // Set only by a running review. The child loads the same overlay as the build, and there the
  // overlay's role and mode must not turn the review into another build that is reviewed again.
  const rawDepth = env.MODULATOR_REVIEW_DEPTH;
  const reviewDepth = rawDepth ? Math.max(0, Math.floor(Number(rawDepth) >= 0 ? Number(rawDepth) : 1)) : 0;
  const role = reviewDepth > 0 ? 'review' : parseRole(options.role ?? env.MODULATOR_ROLE, 'chat');
  const envMode = env.MODULATOR_MODE;
  const explicitMode = parseMode(reviewDepth > 0 ? envMode ?? options.mode : options.mode ?? envMode, null);
  const setting = (value) => String(value ?? '').trim() || null;
  // Null leaves the choice to the user's own configuration. An empty value turns the check off.
  const rawWitness = options.witness;
  const rawStacks = options.stacks ?? options.stack;
  const stacks = Array.isArray(rawStacks) ? parseCsvList(rawStacks) : parseStackChoice(rawStacks);
  const disabledRules = parseCsvList(options.disabledRules ?? options.disabled_rules);
  const stateDir = resolve(
    options.stateDir ?? options.state_dir ?? (env.MODULATOR_STATE_DIR?.trim() || defaultStateDir()),
  );
  const recordsDir = resolve(options.recordsDir ?? defaultRecordsDir(stateDir));
  const scratchDir = resolve(options.scratchDir ?? join(stateDir, 'scratch'));
  const trustStorePath = options.trustStorePath ? resolve(options.trustStorePath) : undefined;

  return {
    cwd,
    role,
    explicitMode,
    stacks,
    disabledRules,
    stateDir,
    recordsDir,
    scratchDir,
    trustStorePath,
    reviewDepth,
    bin: setting(options.bin),
    reviewModel: setting(options.reviewModel ?? options.review_model),
    secondLook: setting(options.secondLook ?? options.second_look),
    specPath: setting(options.specPath ?? options.spec),
    witness: rawWitness == null ? null : String(rawWitness).trim(),
    witnessHost: setting(options.witnessHost ?? options.witness_host) ?? 'dsh',
  };
}

/**
 * Attach Pi Modulator v2 to a DeepSeek Harness Cordis context.
 * Wires pack discovery, `.modulator/` SHA-256 trust enforcement, local JSONL record
 * storage outside the repo checkout, the deterministic engine, and the `dsh` adapter.
 *
 * Leaves out rules of the shipped universal pack and of detected stack packs that need an unsupported
 * capability (`resolution.unsupportedRules`). Fails closed under Guarantee 2 if any other enabled rule needs one.
 */
export function attachDshModulator(ctx, options = {}) {
  const env = withoutProjectSettings(ctx, options.env ?? process.env, USER_ONLY_SETTINGS);
  const cfg = resolveDshPluginConfig(options, env);
  const clock = typeof options.clock === 'function' ? options.clock : () => Date.now();
  const strictActivation = options.strictActivation !== false;
  const notices = options.notices ?? createNotices(ctx);

  const inactive = () => ({
    ok: true,
    active: false,
    mode: 'off',
    role: cfg.role,
    config: cfg,
    capabilities: buildDshAdapterCapabilities(),
    adapter: null,
    engine: null,
    recordStore: null,
    resolution: null,
    warnings: [],
    errors: [],
    issues: [],
    dispose() {},
  });
  if (cfg.explicitMode === 'off') return inactive();

  const repoRoot = checkoutRoot(cfg.cwd);
  // A stand-in for the host, as in `npm run rehearse`, must not act on the user's own configuration.
  const inDsh = Boolean(cfg.bin || ctx.get?.('profileContext'));
  const settings = resolveSessionConfig({
    // A review reads only the config that its build wrote for it.
    adapterId: 'dsh', cwd: repoRoot, env, useUserConfig: inDsh && (cfg.reviewDepth === 0 || Boolean(env.MODULATOR_USER_CONFIG)),
    cliFlags: {
      mode: cfg.explicitMode, disabledRules: parseCsvList(options.disabledRules ?? options.disabled_rules),
      review: options.reviewModel ?? options.review_model, secondLook: options.secondLook ?? options.second_look,
      witness: options.witness, role: options.role,
    },
    flagSource: 'plugin options',
  });
  cfg.reviewModel = settings.models.review;
  cfg.secondLook = settings.models.secondLook;
  cfg.witness = settings.models.witness;
  if (cfg.reviewDepth === 0 && settings.role === 'build') cfg.role = 'build'; // Also from the user config.

  const effectiveMode = settings.mode;
  if (effectiveMode === 'off') return inactive();

  // Enforce out-of-repo scratch directory before activating.
  const storage = [cfg.stateDir, cfg.scratchDir, cfg.recordsDir, cfg.trustStorePath ?? join(cfg.stateDir, 'trust-store.json')];
  const invalidPath = storage.find(path => !isPathOutsideCheckout(path, repoRoot));
  if (invalidPath) {
    const err = new Error(
      `MODULATOR_STATE_DIR, the plugin option "stateDir" and storage paths must be strictly outside repository checkout (${repoRoot}): ${invalidPath}`,
    );
    if (strictActivation) throw err;
    return { ok: false, active: false, errors: [err.message], issues: [], dispose() {} };
  }

  const registry = options.registry ?? createDefaultRegistry();
  const trustStore =
    options.trustStore ?? createTrustStore({ storePath: cfg.trustStorePath, stateDir: cfg.stateDir });

  const discovered = discoverPacks({
    ...(options.packsDir ? { packsDir: options.packsDir } : {}),
    repoPath: repoRoot,
    stacks: cfg.stacks,
    opinions: settings.opinions,
    detectStacks: cfg.stacks === null &&
      !options.extraPacks?.some?.((item) => (item?.pack ?? item)?.layer === 'stack'),
    ...(options.includeUniversal !== undefined ? { includeUniversal: options.includeUniversal } : {}),
    ...(Array.isArray(options.extraPackPaths) ? { extraPackPaths: options.extraPackPaths } : {}),
    registry,
    includeFailedTeamPacks: true,
  });

  const { disabledRules, disabledRulesSource } = settings;

  const probeCaps = buildDshAdapterCapabilities(options.capabilities ? { capabilities: options.capabilities } : {});
  const packInputs = [
    ...discovered.packs,
    ...(Array.isArray(options.extraPacks) ? options.extraPacks : []),
  ];

  const resolution = resolvePacks(packInputs, {
    registry,
    capabilities: probeCaps,
    trustStore,
    repoPath: repoRoot,
    interactive: false,
    disabledRules,
    disabledRulesSource,
    builtInRules: DSH_BUILT_IN_RULES,
    repoBudgets: discovered.config?.budgets ?? null,
    sessionId: 'dsh-activation',
  });

  const recordStore =
    options.recordStore ??
    createAdapterRecordStore({
      stateDir: cfg.stateDir,
      recordsDir: cfg.recordsDir,
      repoPath: repoRoot,
      localOnly: Boolean(discovered.config?.local_only),
      mode: effectiveMode,
    });

  // Persist fail-closed trust audit records (e.g. skipped unapproved `.modulator/` team packs).
  if (recordStore && Array.isArray(resolution.auditRecords)) {
    for (const auditRec of resolution.auditRecords) {
      try {
        recordStore.write({ ...auditRec, mode: effectiveMode, role: cfg.role });
      } catch {
        // best-effort audit write
      }
    }
  }

  if (!discovered.ok || !resolution.ok) {
    const allErrors = [...new Set([...discovered.errors, ...resolution.errors])];
    const message = `Modulator dsh activation failed (fail-closed): ${allErrors.join('; ')}`;
    options.onActivationError?.({ errors: allErrors, issues: resolution.issues, explain: resolution.explain });
    if (strictActivation) {
      const err = new Error(message);
      err.issues = resolution.issues;
      err.explain = resolution.explain;
      throw err;
    }
    return {
      ok: false,
      active: false,
      mode: effectiveMode,
      role: cfg.role,
      config: cfg,
      capabilities: probeCaps,
      adapter: null,
      engine: null,
      recordStore,
      resolution,
      warnings: resolution.warnings,
      errors: allErrors,
      issues: resolution.issues,
      explain: resolution.explain,
      dispose() {},
    };
  }

  const budgets = structuredClone(resolution.effectiveBudgets.effective);
  const adapter = createDshAdapter({
    cwd: cfg.cwd,
    scratchDir: cfg.scratchDir,
    registry,
    mode: effectiveMode,
    budgets,
    ...(options.capabilities ? { capabilities: options.capabilities } : {}),
  });

  const activationId = randomUUID();
  const loadedDigests = new Set(
    resolution.packs.filter((p) => p.status === 'loaded').map((p) => p.digest),
  );
  const basePackOpts = enginePackOptions(discovered, resolution);
  const extraLoadedPacks = (Array.isArray(options.extraPacks) ? options.extraPacks : [])
    .map((item) => (item && typeof item === 'object' && item.pack ? item.pack : item))
    .filter((p) => p && !basePackOpts.packs.includes(p))
    .filter((p) => {
      const summary = resolution.packs.find(
        (s) => s.status === 'loaded' && s.pack_id === p.pack_id && s.layer === p.layer,
      );
      return Boolean(summary && loadedDigests.has(summary.digest));
    });
  const extraApprovedDigests = resolution.packs
    .filter((p) => p.status === 'loaded' && p.layer === 'team')
    .map((p) => p.digest);

  const engine = createEngine({
    modelProfiles: settings.modelProfiles ? loadModelProfiles('dsh', repoRoot, registry, env) : [],
    packs: [...basePackOpts.packs, ...extraLoadedPacks],
    approvedTeamDigests: [...new Set([...basePackOpts.approvedTeamDigests, ...extraApprovedDigests])],
    disabledRules: [...disabledRules, ...resolution.builtInRules],
    registry,
    capabilities: adapter.getCapabilities(),
    mode: effectiveMode,
    recordSink: {
      readAll: (filter) => recordStore.readAll(filter),
      write(record) {
        const scoped = structuredClone(record);
        scoped.record_id = sha256Prefixed(activationId + scoped.record_id);
        if (scoped.opportunity?.obligation_id) {
          scoped.opportunity.obligation_id = sha256Prefixed(activationId + scoped.opportunity.obligation_id);
        }
        recordStore.write(scoped);
      },
    },
  });

  const digestRoles = stackDigestRoles(resolution.activeRules);
  const stackOptionsFor = (role) => ({
    observeTypeScript: digestRoles.typescript.has(role),
    observeElixir: digestRoles.elixir.has(role),
    fileRules: digestRoles.files.has(role) ? fileCheckRules(resolution.activeRules) : [],
  });
  const describeRule = ruleDescriptions(resolution.activeRules);
  const maxElapsedMs = adapter.getCapabilities().budgets?.parent_task_limits?.max_elapsed_ms ?? null;
  const canReview = cfg.reviewDepth === 0 && effectiveMode === 'active';
  // Only the agent of the user is reviewed. Its subagents return their work to it.
  const reviewsBuild = (st) => canReview && st.role === 'build' && !st.parentId;
  const configuredSpec = canReview && cfg.role === 'build' ? loadSpec(cfg.cwd, cfg.specPath) : null;
  for (const warning of settings.warnings) warnUser(`${warning}.`);
  let witnessModels = null; // Read by `getWitnessModels`.
  if (canReview && cfg.role === 'build' && cfg.witness) getWitnessModels(); // Report an unusable setting before the work starts.
  const stopReviews = new AbortController();
  const sessionStates = new Map();
  const callByToken = new Map();
  const executedTokens = new Set();
  const disposers = [];
  const emittedEvents = [];

  function resolveSessionCwd(agentOrSession) {
    try {
      const session = agentOrSession?.session ?? agentOrSession;
      const fromService = ctx.get?.('workingDirectory')?.get(session);
      if (typeof fromService === 'string' && fromService) return resolve(fromService);
      if (typeof session?.header?.cwd === 'string' && session.header.cwd) {
        return resolve(session.header.cwd);
      }
    } catch {
      // fall through to configured cwd
    }
    return cfg.cwd;
  }

  // The host stores the real path for a subagent, but its parent can have started through a link.
  function sameDirectory(a, b) {
    return canonicalPath(a) === canonicalPath(b);
  }

  function getSession(rawId, { agent = null, modelSelection = null } = {}) {
    const id = sanitizeSessionId(rawId ?? agent?.session?.id ?? agent?.id ?? 'dsh-session');
    let st = sessionStates.get(id);
    if (!st) {
      const sessionCwd = resolveSessionCwd(agent);
      const header = agent?.session?.header;
      const parentId = header?.origin === 'subagent' ? sanitizeSessionId(header.parentSession) : null;
      const parent = sessionStates.get(parentId);
      // An agent and its subagents in one directory share what their checks found.
      const sharesFiles = Boolean(parent) && sameDirectory(parent.cwd, sessionCwd);
      const verified = sharesFiles ? parent.verified : {};
      if (sharesFiles) engine.shareTestHistory(id, parentId);
      const role = parent?.role ?? cfg.role;
      st = {
        id,
        cwd: sessionCwd,
        parentId,
        verified,
        ended: false,
        role,
        phase: defaultPhaseForRole(role, cfg.reviewDepth),
        model: formatModelLabel(modelSelection ?? agent?.options),
        selection: modelSelection ?? agent?.options ?? null,
        buildStart: role === 'build' && !parentId ? markHead(sessionCwd) : null,
        baseline: null, // The uncommitted files at the build command, or false when Git could not save them.
        spec: configuredSpec,
        commands: new Map(), // The workflow commands of the user, by message ID.
        activity: createActivityLog({ show: (line) => tellUser(st, line), describeRule }),
        warned: false, // Whether the last finish came with a warning.
        told: new Set(), // The lines that a session shows only once.
        requests: new Map(),
        reviewPasses: 0,
        openReview: null,
        failedReviewRevision: undefined,
        secondLookUsed: false,
        nextWitnessModel: 0,
        witnessed: new Set(), // Each model searches once per session.
        openWitnesses: null, // All frozen probes for the replay, and those that failed last.
        reviewSkipTold: false,
        started: false,
        startedAtMs: clock(),
        turn: 0,
        seq: 0,
        turnCallIndex: 0,
        diffReads: new Map(),
        stackSession: createStackSession(stackOptionsFor(role), verified),
        pendingFinish: null,
        pendingFinishObservations: null,
        pendingUnresolved: null,
        unresolvedTold: null,
        finalMessage: null,
        startSettled: false,
      };
      sessionStates.set(id, st);
      adapter.resetSession(id, sessionCwd);
    } else if (modelSelection) {
      const label = formatModelLabel(modelSelection);
      if (label !== 'unknown-model') {
        st.model = label;
        st.selection = modelSelection;
      }
    }
    return st;
  }

  function nextSeq(st) {
    return st.seq++;
  }

  function elapsedMs(st) {
    return Math.max(0, Math.floor(clock() - st.startedAtMs));
  }

  function makeTimestamp() {
    return new Date(clock()).toISOString();
  }

  function recordEvent(event) {
    if (event.review_result) event.review_result = withoutFindingDetails(event.review_result);
    const check = validateEvent(event);
    if (!check.ok) {
      throw new Error(`dsh adapter built invalid v2 event (${event?.type}):\n- ${check.errors.join('\n- ')}`);
    }
    if (options.captureEvents === true) emittedEvents.push(structuredClone(event));
    options.onEvent?.(event);
    return event;
  }

  function evaluateAndDeliver(event, deliveryCtx) {
    const decision = engine.evaluate(event);
    const outcomes = adapter.applyDecision(decision, event, deliveryCtx);
    const activity = sessionStates.get(event.session_id)?.activity;
    activity?.decide(event, decision);
    activity?.report(outcomes);
    if (outcomes.length > 0) {
      engine.reportDelivery(outcomes);
      options.onDelivery?.(event, decision.actions, outcomes);
    }
    return { decision, outcomes };
  }

  /** Let a passing check also resolve what is open in other sessions on the same files. */
  function shareCheck(st, event) {
    const { test_runs: runs, missing_observations: missing } = event.observations;
    if (missing || !runs?.some((run) => run.passed)) return;
    for (const other of sessionStates.values()) {
      if (other === st || other.verified !== st.verified) continue;
      engine.applySharedCheck({ ...event, session_id: other.id, turn: other.turn, seq: nextSeq(other) });
    }
  }

  /**
   * Move the open checks of a subagent to the agent above it. An agent in between may have ended
   * before its own subagent. Returns false if no agent can still act on these files.
   */
  function handOverChecks(st, session) {
    let parent = sessionStates.get(st.parentId);
    while (parent?.parentId && parent.ended) parent = sessionStates.get(parent.parentId);
    // After its accepted attempt, an agent does not look at its checks again in this turn.
    if (!parent || parent.pendingFinish || !sameDirectory(parent.cwd, resolveSessionCwd(session))) return false;
    ensureStarted(parent); // Someone can continue a subagent before its resumed parent.
    engine.adoptOpenChecks(st.id, { session_id: parent.id, turn: parent.turn, seq: nextSeq(parent) });
    return true;
  }

  function settleSessionTells(sessionId, callId, reason = null) {
    const { messages, outcomes } = adapter.settleTells(sessionId, callId, reason);
    sessionStates.get(sessionId)?.activity.report(outcomes);
    if (outcomes.length > 0) {
      engine.reportDelivery(outcomes);
    }
    return messages;
  }

  function warnUser(message, st = null) {
    if (st) st.warned = true;
    notices.warn(message, st ? userSession(st).id : options.sessionId);
  }

  /** The session that the user sees. The lines of a subagent belong to it. */
  function userSession(st) {
    let top = st;
    while (top.parentId && sessionStates.has(top.parentId)) top = sessionStates.get(top.parentId);
    return top;
  }

  /** Show one line to the user. With `once`, a session shows the line of that name only once. */
  function tellUser(st, line, once = null) {
    if (!canReview || settings.notices === 'off') return; // Not in silent mode or in a review, whose output a program reads.
    const top = userSession(st);
    if (once && top.told.has(once)) return;
    if (once) top.told.add(once);
    notices.show(top.id, line);
  }

  function loadSpec(cwd, path, st = null) {
    const { spec, error } = readSpec(cwd, path);
    if (error) warnUser(`Reviews work without the spec ${path}: ${error}.`, st);
    return spec;
  }

  /** How the user can skip the review that a build starts, or null when a build starts none. */
  function reviewCost() {
    const rules = resolution.activeRules.filter(({ rule }) => rule.do.review).map(({ rule }) => rule.id);
    if (!rules.length || (!cfg.reviewModel && getWitnessModels().length)) return null;
    const names = rules.join(',');
    return `Your model provider bills each review. To skip reviews, turn off ${names} in ${
      notices.hasWeb ? 'the settings of this plugin' : '"disabled_rules" of your user config'}`;
  }

  /** Save the uncommitted files from before the build command, because they are not part of the build. */
  function saveBaseline({ cwd, buildStart }) {
    if (!canReview || !buildStart.head) return null;
    const repo = join(cfg.scratchDir, `baseline-${randomUUID()}`);
    try {
      if (!runGit(cwd, ['status', '--porcelain']).trim()) return null;
      mkdirSync(cfg.scratchDir, { recursive: true });
      return { repo, ...captureBuildBaseline(checkoutRoot(cwd), buildStart.head, repo) };
    } catch {
      return false;
    }
  }

  /**
   * Read the workflow command in a message of the user. `build` turns on the build checks of this session
   * and gives the spec to its reviewers. A session that is already in `build` stays there.
   */
  function takeCommand(st, message) {
    if (effectiveMode !== 'active') return;
    const isUser = message?.source?.kind === 'user' && !st.parentId;
    const command = isUser ? parseWorkflowCommand(extractTextFromContent(message.content)) : null;
    if (!command || st.commands.has(message.id)) return;
    st.commands.set(message.id, command.command);
    st.told.add('on'); // The user already knows the commands.
    if (command.command !== 'build' || cfg.reviewDepth > 0) return;
    if (st.role !== 'build') {
      st.role = 'build';
      st.phase = defaultPhaseForRole('build');
      st.buildStart = markHead(st.cwd);
      st.baseline = saveBaseline(st);
      st.stackSession = createStackSession(stackOptionsFor('build'), st.verified);
      // The checks compare later changes with the files as they are now. Before the first step, `ensureStarted` does it.
      if (st.started) observeStart(st);
    }
    const specPath = command.specPath ?? cfg.specPath;
    if (specPath) st.spec = loadSpec(st.cwd, specPath, st);
    const cost = reviewCost();
    tellUser(st, activityLine(`build checks are on for this session${cost ? `. A build can start up to two reviews per session. ${cost}` : ''}`));
    if (cost) st.told.add('review-cost');
  }

  /** Say that Modulator is there, in a new session only. */
  function tellStart(st) {
    if (!st.parentId) tellUser(st, activityLine(`on. Start with ${dshCommand('spec')} <goal>`), 'on');
  }

  /** Say once that nothing checks the source that the agent edits. */
  function tellChecksOff(st, tool, path) {
    if (st.role !== 'chat' || !EDIT_TOOLS.has(tool) || !path || !RE_SOURCE_FILE.test(path)) return;
    if (userSession(st).told.has('checks-off') || !isChangedInGit(st.cwd, path)) return;
    tellUser(st, activityLine(`checks are off. Use ${dshCommand('build')} <spec.md> to turn them on`), 'checks-off');
  }

  /** The files and the project at the start. It also sets what the stack checks compare with. */
  function observeStart(st) {
    return captureObservationsForEvent({
      cwd: st.cwd,
      eventType: 'start',
      disabledRules,
      ...st.stackSession.contexts(),
      role: st.role,
      elapsedMs: elapsedMs(st),
      maxElapsedMs,
    });
  }

  function ensureStarted(st) {
    if (st.started) return;
    st.started = true;
    const observations = observeStart(st);
    const startEvent = recordEvent({
      schema_version: SCHEMA_VERSIONS.EVENT,
      session_id: st.id,
      phase: st.phase,
      role: st.role,
      turn: 0,
      seq: nextSeq(st),
      type: 'start',
      model: st.model,
      call_id: null,
      start: {
        mode: effectiveMode,
        parent_session_id: null,
        review_depth: cfg.reviewDepth,
        prompt_prefix_sha256: adapter.getPromptPrefixSha256(st.id),
      },
      observations,
      timestamp: makeTimestamp(),
    });
    const deliveryCtx = adapter.createDeliveryContext();
    evaluateAndDeliver(startEvent, deliveryCtx);
  }

  /**
   * Add what a self-review must cover, including commits made during the build, to the Git
   * observation. Returns why some of those commits cannot be reviewed, or null.
   */
  function addReviewScope(st, git) {
    // Without a complete diff the engine already reports the review as undetermined.
    if (!st.buildStart || !git || !(git.dirty === false || git.diff_sha256)) return null;
    const { baseline, buildStart } = st;
    const scope = baseline === false ? null : captureReviewScope(st.cwd, buildStart, git, baseline?.tree);
    // The files from before the command belong to the commit of that moment.
    if (baseline === false || (baseline && scope?.base !== buildStart.head)) {
      // A known base without a revision: nothing can be reviewed, and the user is told.
      git.review_base_sha = buildStart.head;
      git.unreviewable_commits = true;
      return null;
    }
    if (scope?.base) git.review_base_sha = scope.base;
    if (scope?.revision) git.review_sha256 = scope.revision;
    if (scope?.problem) git.unreviewable_commits = true;
    return scope?.problem ?? null;
  }

  /** Tell the user once per session why a build finished without a review of all its changes. */
  function warnReviewSkipped(st, decision, commitProblem, action) {
    if (st.reviewSkipTold) return;
    const limit = decision.records?.find((rec) => rec.mode === 'active' && rec.opportunity.action_type === 'review' &&
      PARENT_LIMIT_REASONS[rec.decision.suppression_reason]);
    const reason = commitProblem && (action || decision.review_undetermined)
      ? `Commits made during this build did not get a self-review: ${commitProblem}.`
      : decision.review_undetermined
        ? 'The current changes did not get a self-review: Git could not provide a complete diff of the changes.'
        : limit && `The current changes did not get a self-review: ${PARENT_LIMIT_REASONS[limit.decision.suppression_reason]}.`;
    if (!reason) return;
    st.reviewSkipTold = true;
    warnUser(reason, st);
  }

  /** The model providers of this profile. The review runs in the headless profile, which does not have those of the web page. */
  function providerRows() {
    return [...(ctx.get?.('loader')?.entries?.() ?? [])]
      .filter(({ options: row }) => PROVIDER_ROWS.has(row?.id) && row.config)
      .map(({ options: { id, config } }) => ({ id, config }));
  }

  function reviewHost() {
    const profile = ctx.get?.('profileContext');
    // A stand-in for the host, as in tests and `npm run rehearse`, must not start a paid review.
    if (!cfg.bin && !profile) throw new Error('the plugin does not run in dsh, and its option "bin" is not set');
    return {
      ...(cfg.bin ? { bin: cfg.bin } : runningDsh() ?? { bin: 'dsh' }), env, disabledRules,
      overlays: profile?.overlayPaths ?? [], providers: providerRows(), stateDir: cfg.stateDir, dshHome: profile?.home,
    };
  }

  /**
   * Review the finished change in an isolated copy, and record the result.
   * Resolves to `{ message }` when the builder must continue, and to `{ passed }` otherwise.
   */
  async function reviewBuild(st, action, observations, signal) {
    st.activity.reviewStarted();
    const cost = st.told.has('review-cost') ? null : reviewCost();
    if (cost) tellUser(st, activityLine(cost), 'review-cost');
    const { git } = observations;
    const builder = st.selection?.provider && st.selection.model ? st.selection : null;
    // The builder's reasoning effort may not exist on another model.
    const selection = cfg.reviewModel ? parseDshModel(cfg.reviewModel, builder) : builder &&
      { provider: builder.provider, model: builder.model, ...(builder.reasoningEffort ? { reasoningEffort: builder.reasoningEffort } : {}) };
    const { retries, parent_task_limits: budgetLimits } = adapter.getCapabilities().budgets;
    const outcome = await runIsolatedReview({
      cwd: st.cwd,
      scratchDir: cfg.scratchDir,
      parentSessionId: st.id,
      model: formatModelLabel(selection),
      reviewDepth: cfg.reviewDepth,
      maxReviewDepth: retries.max_review_depth,
      currentReviewPasses: st.reviewPasses,
      maxReviewPasses: retries.max_review_passes_per_session,
      prompt: action.message?.replace('[unavailable]', '').trim() ?? '', // The shipped rule has no text here.
      baseSha: git?.review_base_sha ?? null,
      baseline: st.baseline,
      budgetLimits,
      spentMs: elapsedMs(st),
      reviewTimeoutMs: options.reviewTimeoutMs ?? DSH_REVIEW_TIMEOUT_MS,
      signal,
      reviewRunner: (params) => {
        if (!selection) throw new Error('the review model must have the form provider/model');
        return runDshReview({
          ...params, host: reviewHost(), selection, task: describeTask({ spec: st.spec, requests: [...st.requests.values()] }),
        });
      },
    });
    const result = outcome.review_result;
    const findings = result?.verdict === 'needs-fix' ? formatReviewFindingsForBuilder(result) : '';
    const delivery = [{
      record_id: action.record_id,
      rule_id: action.rule_id,
      ...(outcome.delivered
        ? { status: 'delivered', injected_bytes: Buffer.byteLength(findings, 'utf8') }
        : { status: 'failed', injected_bytes: 0, failure_reason: String(outcome.failure_reason ?? 'Review failed').slice(0, 1000) }),
    }];
    engine.reportDelivery(delivery);

    let refusal = null;
    if (result) {
      st.reviewPasses += 1;
      const { verdict } = result;
      const complete = verdict === 'pass' || verdict === 'needs-fix';
      const reviewEvent = recordEvent({
        schema_version: SCHEMA_VERSIONS.EVENT,
        session_id: st.id,
        phase: `review-${st.reviewPasses}`,
        role: 'review',
        turn: st.turn,
        seq: nextSeq(st),
        type: 'finish',
        call_id: null,
        finish_status: ['cancelled', 'timeout'].includes(verdict) ? verdict : 'attempt',
        finish_kind: 'review_verdict',
        ...(complete ? { verdict } : { incomplete_reason: `Isolated review ended with verdict "${verdict}"` }),
        review_result: result,
        ...(result.error ? { reason: result.error.slice(0, 4000) } : {}),
        observations: { elapsed_ms: elapsedMs(st), ...(git ? { git } : {}), ...finishStackEvidence(observations) },
        timestamp: makeTimestamp(),
      });
      options.onDelivery?.(reviewEvent, [action], delivery);
      const verdictCtx = adapter.createDeliveryContext();
      evaluateAndDeliver(reviewEvent, verdictCtx);
      if (complete) refusal = verdictCtx.finishRefusal?.reason ?? null;
    }
    if (signal.aborted) return { passed: false };
    if (!outcome.ok) {
      // A review that could not run must not stop the build or re-run on the same unchanged revision.
      st.failedReviewRevision = buildRevision(git);
      warnUser(`The current changes did not get a self-review: ${String(outcome.failure_reason).replace(/\s+/g, ' ').slice(0, 500)}.`, st);
      return { passed: false };
    }
    st.failedReviewRevision = undefined;
    st.openReview = null;
    if (findings) {
      st.openReview = { result, revision: buildRevision(git), reminded: false };
      st.phase = `repair-${st.reviewPasses}`;
    }
    const message = [
      refusal, findings, findings && 'If a finding is wrong, leave that code as it is and say why in your final answer.',
    ].filter(Boolean).join('\n');
    return message ? { message } : { passed: true };
  }

  /** Identify the work of the build. Committing it unchanged is not a repair. Undefined if Git cannot tell. */
  function buildRevision(git) {
    if (git?.review_sha256) return git.review_sha256;
    if (git?.review_base_sha || git?.dirty === false) return null;
    return git?.diff_sha256;
  }

  /**
   * When no further review runs, a change clears the findings.
   * A builder that changes nothing is asked once, and then the user decides.
   */
  function checkRepair(st, git) {
    const { result, revision, reminded } = st.openReview;
    const current = buildRevision(git);
    if (current !== undefined && current !== revision) {
      st.openReview = null;
      return { passed: true };
    }
    const open = findingsToAnswer(result).map((number) => describeFinding(result, number)).join('\n');
    if (!reminded) {
      st.openReview.reminded = true;
      return { message: `Your changes are the same as when the review reported these findings:\n${open}\nFix each correct finding. If a finding is wrong, leave that code as it is and say why in your final answer.` };
    }
    st.openReview = null;
    warnUser(`The build finished without a change for these review findings. Check the reasons it gave:\n${open}`, st);
    return { passed: false };
  }

  /** Ask the second model once per session. Resolves to its message for the builder, or null. */
  async function takeSecondLook(st, git, signal) {
    if (!cfg.secondLook || st.secondLookUsed) return null;
    st.secondLookUsed = true;
    const { message, skipped } = await runDshSecondLook({
      host: reviewHost(),
      selection: parseDshModel(cfg.secondLook, st.selection),
      spec: st.spec,
      requests: [...st.requests.values()],
      cwd: st.cwd,
      scratchDir: cfg.scratchDir,
      sessionId: st.id,
      baseSha: git?.review_base_sha ?? null,
      baseline: st.baseline,
      timeoutMs: Math.min(options.secondLookTimeoutMs ?? DSH_SECOND_LOOK_TIMEOUT_MS, (maxElapsedMs ?? Infinity) - elapsedMs(st)),
      signal,
    });
    if (signal.aborted) return null;
    if (skipped) warnUser(`The second look was skipped: ${skipped.replace(/\s+/g, ' ').slice(0, 500)}.`, st);
    return message ?? null;
  }

  /** The models that look for counterexamples to a finished build, or an empty list. */
  function getWitnessModels() {
    if (witnessModels) return witnessModels;
    const models = cfg.witness ? parseWitnessModels(cfg.witness) : [];
    if (!models) warnUser('The witness check is off, because its setting is not one or two provider/model[:thinking] or self names separated by a comma.');
    const validHost = ['dsh', 'pi'].includes(cfg.witnessHost);
    if (models?.length && !validHost) warnUser(`The witness check is off, because its host must be dsh or pi, not "${oneLine(cfg.witnessHost, 100)}".`);
    const names = (models ?? []).map(model => splitThinking(model).model);
    witnessModels = validHost && models ? models.filter((_, i) => names.indexOf(names[i]) === i) : [];
    return witnessModels;
  }

  /** Delete the probes that the session still holds. */
  function dropWitnesses(st) {
    st.openWitnesses?.found.dispose();
    st.openWitnesses = null;
  }

  /** Let one other model search, in `dsh` or in Pi. Resolves as `findWitnesses` does and never rejects. */
  async function searchWitnesses(st, model, project) {
    const params = {
      ...project, model, scratchDir: cfg.scratchDir, task: describeTask({ spec: st.spec, requests: [...st.requests.values()] }),
    };
    const timeoutMs = options.witnessTimeoutMs ?? DSH_WITNESS_TIMEOUT_MS;
    try {
      const host = reviewHost(); // Refuses to start a real host from a stand-in.
      return cfg.witnessHost === 'pi'
        ? await findWitnesses({ // `pi` comes from the PATH.
          ...params, reviewDepth: cfg.reviewDepth, runSearch: searchWithPiProgram,
          // Pi and its providers read their own settings, including PI_CODING_AGENT_DIR and endpoint URLs.
          env: withoutProjectSettings(ctx, env, Object.keys(env)), timeoutMs,
        })
        : await findDshWitnesses({ ...params, host, timeoutMs });
    } catch (error) {
      return { skipped: String(error?.message ?? error) };
    }
  }

  /**
   * Give the builder the counterexamples that other models found and Modulator confirmed. After its
   * repair, run the same probes again: one that still fails holds the build once more, and only once.
   * Then the next model looks at the result. Resolves to a message for the builder, or to null when the
   * build can end. A search that fails or finds nothing never holds a build.
   */
  async function takeWitnesses(st, git, signal) {
    const change = buildRevision(git);
    const project = () => ({
      root: checkoutRoot(st.cwd), baseSha: git?.review_base_sha ?? null, baseline: st.baseline, env, signal,
      remainingMs: (maxElapsedMs ?? Infinity) - elapsedMs(st),
    });
    const tellSkipped = (check, reason) => warnUser(`The ${check} was skipped: ${reason.replace(/\s+/g, ' ').slice(0, 500)}.`, st);

    if (st.openWitnesses) {
      const open = st.openWitnesses;
      // Without a change since the last message, the result is known and the builder made its decision.
      if (change === undefined || change !== open.change) {
        const replay = await replayWitnesses(open.found, project());
        if (signal.aborted) return null;
        if (replay.skipped) tellSkipped('witness replay', replay.skipped);
        open.failing = replay.witnesses ?? [];
        if (open.failing.length && !open.retried) {
          open.retried = true;
          open.change = change;
          return formatReplayMessage({ witnesses: open.failing }, open.found.witnesses.length);
        }
      }
      if (open.failing.length) {
        warnUser(`These probes of ${open.found.model} still fail on the version checked. Check whether the task requires what they expect: ${
          open.failing.map(({ summary, runCmd }) => oneLine(summary || runCmd, 300)).join(' | ')}`, st);
      }
      dropWitnesses(st);
    }

    const models = getWitnessModels();
    while (change !== null && st.nextWitnessModel < models.length) {
      const reference = models[st.nextWitnessModel++];
      // `self` keeps the builder's reasoning effort, except a level that witness checks lower: the model may not have the lower one.
      const effort = st.selection?.reasoningEffort;
      const model = resolveWitnessModel(reference, st.model, /^(?:minimal|low|medium|high)$/.test(effort) ? effort : null);
      if (!model) {
        tellSkipped(`witness check by ${reference}`, 'dsh did not report the provider and model of the build');
        continue;
      }
      const { model: name } = splitThinking(model);
      if (st.witnessed.has(name)) continue;
      st.witnessed.add(name);
      const found = await searchWitnesses(st, model, project());
      if (signal.aborted) {
        found.dispose?.();
        return null;
      }
      if (found.skipped) tellSkipped(`witness check by ${model}`, found.skipped);
      if (!found.witnesses?.length) continue;
      st.openWitnesses = { found, failing: found.witnesses, change, retried: false };
      st.phase = 'witness';
      return formatWitnessMessage(found);
    }
    return null;
  }

  /** The instructions of the workflow command in a message, for the model. */
  function loadSkill(st, message) {
    const command = st.commands.get(message?.id);
    if (!command) return [];
    try {
      return [skillMessage(command)];
    } catch (error) {
      warnUser(`The instructions of ${dshCommand(command)} could not be loaded: ${oneLine(String(error?.message ?? error), 300)}.`, st);
      return [];
    }
  }

  /** What a call does, each with its own ID: one item, or one for each file of a patch. */
  function readCalls(nativeToolName, input, callId, cwd) {
    return readDshCalls(nativeToolName, input, cwd)
      .map((call, index) => ({ ...call, callId: index === 0 ? callId : boundedCallId(`${callId}:${index}`) }));
  }

  function evaluateToolCallOnce(exec) {
    const tokenKey = exec.token ?? `${exec.agent?.session?.id ?? 'default'}:${exec.callId ?? 'call'}`;
    if (callByToken.has(tokenKey)) {
      return callByToken.get(tokenKey);
    }

    const st = getSession(exec.agent?.session?.id ?? exec.agent?.id, { agent: exec.agent });
    ensureStarted(st);
    if (st.turn === 0) st.turn = 1;

    const callId = boundedCallId(exec.callId ?? `call-${st.seq + 1}`);
    const toolName = normalizeDshToolName(exec.name);
    const inputObj =
      exec.arguments && typeof exec.arguments === 'object' && !Array.isArray(exec.arguments)
        ? exec.arguments
        : {};
    const calls = readCalls(exec.name, structuredClone(inputObj), callId, st.cwd);
    const { command: commandVal, readable, powerShell } = readDshCommand(exec.name, inputObj);
    const callIdx = st.turnCallIndex++;
    const turnCount = Math.max(1, callIdx + 1);

    const deliveryCtx = adapter.createDeliveryContext();
    for (const call of calls) {
      const observations = captureObservationsForEvent({
        cwd: st.cwd,
        eventType: 'tool_call',
        role: st.role,
        tool: toolName,
        path: call.path ?? null,
        command: readable,
        elapsedMs: elapsedMs(st),
        maxElapsedMs,
      });

      const v2Event = recordEvent({
        schema_version: SCHEMA_VERSIONS.EVENT,
        session_id: st.id,
        phase: st.phase,
        role: st.role,
        turn: st.turn,
        seq: nextSeq(st),
        type: 'tool_call',
        model: st.model,
        call_id: call.callId,
        tool: toolName,
        input: structuredClone(call.input),
        ...(call.path ? { path: call.path } : {}),
        ...(commandVal ? { command: commandVal } : {}),
        call_index: callIdx,
        turn_call_count: turnCount,
        observations,
        timestamp: makeTimestamp(),
      });

      evaluateAndDeliver(v2Event, deliveryCtx);
    }

    const tracked = {
      tokenKey,
      sessionId: st.id,
      callId,
      tool: toolName,
      calls,
      command: commandVal,
      readable,
      startDigests: st.stackSession.beforeCall(st.cwd, toolName, readable, powerShell),
      callIndex: callIdx,
      turnCallCount: turnCount,
      blocked: effectiveMode === 'active' && Boolean(deliveryCtx.block?.block),
      blockReason: deliveryCtx.block?.reason ?? null,
    };
    callByToken.set(tokenKey, tracked);
    if (tracked.blocked) st.activity.flush();
    return tracked;
  }

  // ---------------- Cordis Hook Registration ----------------

  // 1. Stable start prefix via ctx.systemPrompt.section() — registered ONLY in active mode
  //    so silent mode guarantees byte-for-byte identical prompts.
  if (effectiveMode === 'active' && typeof ctx?.systemPrompt?.section === 'function') {
    const disposeSection = ctx.systemPrompt.section({
      name: 'modulator:start',
      order: 9999,
      interpolate: false,
      text: (assembleCtx = {}) => {
        const st = getSession(assembleCtx.session?.id ?? assembleCtx.scope?.id, {
          agent: assembleCtx.scope,
          modelSelection: assembleCtx.modelSelection,
        });
        ensureStarted(st);
        const startText = adapter.getStartPrefixText(st.id);
        if (!st.startSettled && startText.length > 0) {
          st.startSettled = true;
          settleSessionTells(st.id, null);
        }
        return startText;
      },
    });
    if (typeof disposeSection === 'function') disposers.push(disposeSection);
  }

  // 2. Agent lifecycle tracking (`agent/created` + `agent/pre-step`).
  if (typeof ctx?.on === 'function') {
    const dCreated = ctx.on('agent/created', ({ agent, source } = {}) => {
      if (!agent) return;
      const st = getSession(agent.session?.id ?? agent.id, { agent });
      if (source === 'resume' || source === 'compact') st.told.add('on');
      if (notices.hasWeb) tellStart(st); // Before the first message, while the page is still empty.
    });
    if (typeof dCreated === 'function') disposers.push(dCreated);

    // A command counts before the host builds the prompt, so its session starts as a build.
    const dInserted = ctx.on('agent/inbox/inserted', ({ agent, message } = {}) => {
      if (agent) takeCommand(getSession(agent.session?.id ?? agent.id, { agent }), message);
    });
    if (typeof dInserted === 'function') disposers.push(dInserted);

    const dPreStep = ctx.on('agent/pre-step', async (stepCtx, next) => {
      const st = getSession(stepCtx?.agent?.session?.id ?? stepCtx?.agent?.id, {
        agent: stepCtx?.agent,
        modelSelection: stepCtx?.modelSelection,
      });
      const messages = stepCtx?.messages ?? [];
      for (const message of messages) takeCommand(st, message);
      tellStart(st);
      ensureStarted(st);
      st.turn += 1;
      st.ended = false;
      st.pendingFinish = null;
      st.pendingFinishObservations = null;
      st.finalMessage = null;
      st.turnCallIndex = 0;
      if (reviewsBuild(st)) {
        // What the user asked for. Reviews judge the change by it.
        for (const message of messages) {
          const text = message?.source?.kind === 'user' ? extractTextFromContent(message.content).trim() : '';
          if (text) st.requests.set(message.id ?? text, text);
        }
      }
      const skills = messages.flatMap((message) => loadSkill(st, message));
      const decision = await next();
      if (!skills.length || decision?.kind === 'reject') return decision;
      return { ...decision, messages: [...(decision?.messages ?? messages), ...skills] };
    });
    if (typeof dPreStep === 'function') disposers.push(dPreStep);

    // 3. Call refusal via `tools/pre-execute`.
    const dPreExec = ctx.on('tools/pre-execute', async (exec, next) => {
      const tracked = evaluateToolCallOnce(exec);
      if (effectiveMode === 'active' && tracked.blocked) {
        return { kind: 'deny', reason: tracked.blockReason };
      }
      return next();
    });
    if (typeof dPreExec === 'function') disposers.push(dPreExec);

    // 4. Execution confirmation via `tools/execute` (correlates allowed calls before post-execute).
    const dExec = ctx.on('tools/execute', async (exec, next) => {
      const tokenKey = exec.token ?? `${exec.agent?.session?.id ?? 'default'}:${exec.callId ?? 'call'}`;
      executedTokens.add(tokenKey);
      return next();
    });
    if (typeof dExec === 'function') disposers.push(dExec);

    // 5. Turn-tail `tell` (including allowed-call reminders and error path) + `change_output`.
    const dPostExec = ctx.on('tools/post-execute', async (exec, result, next) => {
      const tokenKey = exec.token ?? `${exec.agent?.session?.id ?? 'default'}:${exec.callId ?? 'call'}`;
      const tracked = callByToken.get(tokenKey) ?? null;
      callByToken.delete(tokenKey);
      const executed = executedTokens.has(tokenKey);
      executedTokens.delete(tokenKey);

      const st = getSession(tracked?.sessionId ?? exec.agent?.session?.id ?? exec.agent?.id, {
        agent: exec.agent,
      });
      ensureStarted(st);
      if (st.turn === 0) st.turn = 1;

      const callId = tracked?.callId ?? boundedCallId(exec.callId ?? `call-${st.seq + 1}`);
      const toolName = tracked?.tool ?? normalizeDshToolName(exec.name);
      const settleCalls = (reason) => (tracked?.calls ?? [{ callId }]).flatMap((call) => settleSessionTells(st.id, call.callId, reason));

      // Call did not reach execution (denied by pre-execute, policy, approval, or guard).
      if (!executed) {
        settleCalls('Tool call denied before execution');
        if (tracked?.blocked) {
          const deniedSummary = captureOutputSummary(tracked.blockReason ?? 'Tool call denied');
          for (const call of tracked.calls) {
            const deniedEvent = recordEvent({
              schema_version: SCHEMA_VERSIONS.EVENT,
              session_id: st.id,
              phase: st.phase,
              role: st.role,
              turn: st.turn,
              seq: nextSeq(st),
              type: 'tool_result',
              model: st.model,
              call_id: call.callId,
              tool: toolName,
              ...(call.path ? { path: call.path } : {}),
              ...(tracked.command ? { command: tracked.command } : {}),
              call_index: tracked.callIndex,
              turn_call_count: tracked.turnCallCount,
              is_error: true,
              exit_code: null,
              ...deniedSummary,
              observations: { elapsed_ms: elapsedMs(st), facts: { tool_blocked: true } },
              timestamp: makeTimestamp(),
            });
            const decision = engine.evaluate(deniedEvent);
            if (decision.mode === 'active' && decision.actions.length > 0) {
              engine.reportDelivery(
                decision.actions.map(({ record_id, rule_id }) => ({
                  record_id,
                  rule_id,
                  status: 'failed',
                  injected_bytes: 0,
                  failure_reason: 'Blocked calls have no executable tool result',
                })),
              );
            }
          }
        }
        return next();
      }

      // Delegate downstream first so `dsh-spill-policy` (prepend) observes our final rewrite.
      const downstream = await next();
      if (downstream?.kind === 'block') {
        settleCalls('Tool output blocked by downstream policy');
        return downstream;
      }

      const inputObj = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
      const { command: commandVal, readable } = tracked ?? readDshCommand(exec.name, inputObj);
      const originalContent = Array.isArray(downstream?.content)
        ? downstream.content.map((b) => structuredClone(b))
        : Array.isArray(result?.content)
          ? result.content.map((b) => structuredClone(b))
          : [{ type: 'text', text: extractTextFromContent(result?.content) }];
      const rawText = extractTextFromContent(originalContent);
      const isError = Boolean(result?.isError);
      const errorCode = extractDshErrorCode(result);
      const exitCode = extractDshExitCode(result);
      const checked = readDshResult(exec.name, readable, exitCode, rawText, isError);
      const outputSummary = captureOutputSummary(rawText);
      const annotatedExcerpt = annotateDshErrorExcerpt(outputSummary.output_excerpt, {
        tool: toolName,
        isError,
        errorCode,
      });

      const deliveryCtx = adapter.createDeliveryContext({
        toolResult: {
          text: rawText,
          content: originalContent,
          isError,
        },
      });
      const applied = exec.name === 'apply_patch' ? appliedPatchPaths(result?.value, st.cwd) : null;
      for (const call of tracked?.calls ?? readCalls(exec.name, inputObj, callId, st.cwd)) {
        const fileError = applied && call.path ? !applied.has(call.path) : isError;
        const observations = captureObservationsForEvent({
          cwd: st.cwd,
          eventType: 'tool_result',
          extraFacts: {
            ...frameworkFacts(engine, st.cwd, st.role, toolName, call.path, st.model),
            ...stackFileFacts(engine, st.cwd, st.role, toolName, call.path, call.input, st.model),
          },
          ...st.stackSession.contexts(tracked?.startDigests, exitCode, checked.exitCode),
          role: st.role,
          tool: toolName,
          path: call.path ?? null,
          writtenContent: call.input.content,
          command: checked.command,
          commandUnreadable: Boolean(commandVal) && !checked.command,
          isError: fileError,
          exitCode: checked.exitCode,
          errorCode,
          outputExcerpt: annotatedExcerpt,
          outputText: rawText,
          toolInput: call.input,
          elapsedMs: elapsedMs(st),
          maxElapsedMs,
          diffReads: st.diffReads,
          diffOutput: rawText,
          diffTruncated: outputSummary.output_bytes >= DSH_BASH_CAPTURE_BYTES,
        });

        const v2Event = recordEvent({
          schema_version: SCHEMA_VERSIONS.EVENT,
          session_id: st.id,
          phase: st.phase,
          role: st.role,
          turn: st.turn,
          seq: nextSeq(st),
          type: 'tool_result',
          model: st.model,
          call_id: call.callId,
          tool: toolName,
          ...(call.path ? { path: call.path } : {}),
          ...(commandVal ? { command: commandVal } : {}),
          call_index: tracked?.callIndex ?? 0,
          turn_call_count: tracked?.turnCallCount ?? 1,
          is_error: fileError,
          exit_code: checked.exitCode,
          output_excerpt: annotatedExcerpt,
          output_bytes: outputSummary.output_bytes,
          output_lines: outputSummary.output_lines,
          truncated: outputSummary.truncated,
          observations,
          timestamp: makeTimestamp(),
        });

        evaluateAndDeliver(v2Event, deliveryCtx);
        shareCheck(st, v2Event);
        if (!fileError) tellChecksOff(st, toolName, call.path);
      }

      // Strict silent-mode zero-mutation guarantee.
      if (effectiveMode === 'silent') {
        return downstream;
      }

      const allowedCallNotes = settleCalls();
      st.activity.flush();
      const allNoteTexts = [...allowedCallNotes, ...deliveryCtx.additionalContexts].filter(
        (t) => typeof t === 'string' && t.length > 0,
      );
      const additionalMessages = allNoteTexts.map((text) =>
        createDshUserMessage(text, {
          kind: DSH_MESSAGE_SOURCE_KIND,
          form: 'notice',
          summary: text,
        }),
      );
      const wasTransformed = Boolean(deliveryCtx.toolResult?.transformed);

      if (!wasTransformed && additionalMessages.length === 0) {
        return downstream;
      }

      const baseDecision = downstream && typeof downstream === 'object' ? { ...downstream } : { kind: 'accept' };
      if (wasTransformed && baseDecision.kind !== 'block') {
        baseDecision.kind = 'accept';
        baseDecision.content = deliveryCtx.toolResult.content;
      }
      if (additionalMessages.length > 0) {
        baseDecision.additionalContexts = [
          ...(Array.isArray(baseDecision.additionalContexts) ? baseDecision.additionalContexts : []),
          ...additionalMessages,
        ];
      }
      return baseDecision;
    });
    if (typeof dPostExec === 'function') disposers.push(dPostExec);

    // 6. Synchronous finish gate via awaited serial `agent/turn-stopping` + `agent.steer()`.
    const dTurnStopping = ctx.on('agent/turn-stopping', async ({ agent, signal } = {}) => {
      const st = getSession(agent?.session?.id ?? agent?.id, { agent });
      ensureStarted(st);
      if (st.turn === 0) st.turn = 1;

      const finishKind = st.role === 'chat' ? 'reply' : st.role === 'review' ? 'review_verdict' : 'stop';

      // The host can still steer, cancel or truncate after this hook.
      st.pendingFinish = finishKind;
      st.pendingFinishObservations = null;
      st.pendingUnresolved = null;
      st.warned = false;

      // Ordinary `chat` replies settle immediately unless an active obligation is open.
      if (st.role === 'chat' && !detectOpenObligations(engine, st.id)) {
        return;
      }

      // Witnesses come from another model and from running code, so a review by the build's own model adds little.
      const replacesReview = reviewsBuild(st) && !cfg.reviewModel && getWitnessModels().length > 0;
      const observations = captureObservationsForEvent({
        cwd: st.cwd,
        eventType: 'finish',
        ...st.stackSession.contexts(),
        role: st.role,
        finishStatus: 'attempt',
        elapsedMs: elapsedMs(st),
        maxElapsedMs,
        diffReads: st.diffReads,
        ...(replacesReview || (st.role === 'build' && st.parentId) ? { extraFacts: { reviews_disabled: true } } : {}),
      });
      const commitProblem = addReviewScope(st, observations.git);
      if (st.failedReviewRevision !== undefined && buildRevision(observations.git) === st.failedReviewRevision) {
        observations.facts = { ...(observations.facts ?? {}), reviews_disabled: true };
      }
      st.pendingFinishObservations = observations;

      // Without a valid verdict the review checks do not run: prose is neither a pass nor a finding.
      const review = st.finalMessage && reviewFinishFields(st.finalMessage, st.id);
      st.finalMessage = null;

      const attemptEvent = recordEvent({
        schema_version: SCHEMA_VERSIONS.EVENT,
        session_id: st.id,
        phase: st.phase,
        role: st.role,
        turn: st.turn,
        seq: nextSeq(st),
        type: 'finish',
        model: st.model,
        call_id: null,
        finish_status: 'attempt',
        finish_kind: finishKind,
        ...review,
        observations,
        timestamp: makeTimestamp(),
      });

      const deliveryCtx = adapter.createDeliveryContext();
      const { decision } = evaluateAndDeliver(attemptEvent, deliveryCtx);

      // Silent mode never steers or blocks completion.
      if (effectiveMode === 'silent') {
        return;
      }

      st.pendingUnresolved = describeUnresolvedChecks(decision.remaining_gaps ?? [], observations.git?.diff_sha256);

      const continueWith = (message, summary, hold) => {
        st.activity.finish({ refused: true, ...hold });
        st.pendingFinish = null;
        st.pendingFinishObservations = null;
        if (typeof agent?.steer === 'function') {
          agent.steer(createDshUserMessage(message, { kind: DSH_MESSAGE_SOURCE_KIND, form: 'notice', summary }));
        }
      };
      if (deliveryCtx.finishRefusal?.refused) {
        continueWith(deliveryCtx.finishRefusal.reason, 'Finish refused by Modulator',
          { ruleIds: decision.actions.map(({ rule_id: id }) => id) });
        return;
      }
      if (!reviewsBuild(st)) return;

      const { git } = observations;
      const stop = signal ? AbortSignal.any([signal, stopReviews.signal]) : stopReviews.signal;
      warnReviewSkipped(st, decision, commitProblem, deliveryCtx.review);
      const checked = deliveryCtx.review ? await reviewBuild(st, deliveryCtx.review, observations, stop)
        : st.openReview ? checkRepair(st, git) : null;
      if (checked?.message) {
        continueWith(checked.message, 'Review findings from Modulator',
          deliveryCtx.review ? { enteredRepairPhase: true, reviewResult: { verdict: 'needs-fix' } } : { hold: 'findings' });
        return;
      }
      if (checked?.passed || (replacesReview && buildRevision(git) !== null)) {
        const message = await takeSecondLook(st, git, stop);
        if (message) {
          continueWith(message, 'Second look from Modulator', { secondLook: message });
          return;
        }
      }
      // Finish checks that are still open mean that the build is known to be incomplete.
      if (stop.aborted || decision.remaining_gaps?.length) return;
      const message = await takeWitnesses(st, git, stop);
      if (message) continueWith(message, 'Witness check from Modulator', { witness: message });
    });
    if (typeof dTurnStopping === 'function') disposers.push(dTurnStopping);

    // 7. Keep a review's last answer for the finish gate, because `agent/turn-stopping` does not
    //    carry it. Fail any abandoned pending tells when a session turn ends.
    const dSessionEvent = ctx.on('session/event', (session, event) => {
      if (event?.type === 'assistant/message' && cfg.role === 'review' && session?.id) {
        const st = sessionStates.get(sanitizeSessionId(session.id));
        if (st) st.finalMessage = readDshFinalMessage(event.data);
      }
      if (event?.type === 'turn/end' && session?.id) {
        const sid = sanitizeSessionId(session.id);
        for (const [token, call] of callByToken) {
          if (call.sessionId !== sid) continue;
          callByToken.delete(token);
          executedTokens.delete(token);
        }
        const st = sessionStates.get(sid);
        const finishKind = st?.pendingFinish;
        const finishAttemptObs = st?.pendingFinishObservations ?? null;
        if (st) {
          st.pendingFinish = null;
          st.pendingFinishObservations = null;
          st.ended = true;
          dropWitnesses(st);
        }
        // A cancelled or failed subagent can also leave checks open.
        const handedOver = st?.parentId ? handOverChecks(st, session) : false;
        if (finishKind && event.data?.reason?.kind === 'completed') {
          if (!handedOver) {
            const unresolved = st.pendingUnresolved;
            if (unresolved && unresolved.key !== st.unresolvedTold) warnUser(unresolved.message, st);
            st.activity.finish({ incompleteVerification: Boolean(unresolved), reviewSkipReason: st.warned });
            st.unresolvedTold = unresolved?.key ?? null;
          }
          engine.evaluate(recordEvent({
            schema_version: SCHEMA_VERSIONS.EVENT,
            session_id: sid,
            phase: st.phase,
            role: st.role,
            turn: st.turn,
            seq: nextSeq(st),
            type: 'finish',
            model: st.model,
            call_id: null,
            finish_status: 'accepted',
            finish_kind: finishKind,
            observations: {
              ...captureObservationsForEvent({
                cwd: st.cwd, eventType: 'finish', role: st.role, finishStatus: 'accepted',
                elapsedMs: elapsedMs(st), maxElapsedMs,
              }),
              ...finishStackEvidence(finishAttemptObs),
            },
            timestamp: makeTimestamp(),
          }));
        }
        const outcomes = adapter.failPendingTells(sid, 'Turn ended before pending tell delivery');
        if (outcomes.length > 0) engine.reportDelivery(outcomes);
      }
    });
    if (typeof dSessionEvent === 'function') disposers.push(dSessionEvent);
  }

  // 8. Monotonic post-policy/approval guard via `ctx.tools.guard()` across parent & subagents.
  if (typeof ctx?.tools?.guard === 'function') {
    const dGuard = ctx.tools.guard((exec) => {
      if (effectiveMode !== 'active') return undefined;
      const tracked = evaluateToolCallOnce(exec);
      return tracked.blocked ? tracked.blockReason : undefined;
    });
    if (typeof dGuard === 'function') disposers.push(dGuard);
  }

  return {
    ok: true,
    active: true,
    mode: effectiveMode,
    role: cfg.role,
    config: cfg,
    capabilities: adapter.getCapabilities(),
    adapter,
    engine,
    recordStore,
    trustStore,
    resolution,
    warnings: resolution.warnings,
    errors: [],
    issues: [],
    explain: resolution.explain,
    getEmittedEvents() {
      return structuredClone(emittedEvents);
    },
    dispose() {
      stopReviews.abort();
      emittedEvents.length = 0;
      callByToken.clear();
      executedTokens.clear();
      for (const st of sessionStates.values()) {
        dropWitnesses(st);
        if (st.baseline) rmSync(st.baseline.repo, { recursive: true, force: true });
      }
      sessionStates.clear();
      for (const fn of disposers.splice(0)) {
        try {
          fn();
        } catch {
          // best-effort teardown
        }
      }
    },
  };
}

/**
 * Standard Cordis plugin entrypoint, for `dsh plugin add` and `dsh --patch <overlay.yml>`.
 * A setting or a pack that cannot work is reported, and the session continues without Modulator.
 */
export function apply(ctx, config = {}) {
  const notices = createNotices(ctx);
  const sessions = routeSessions(ctx, {
    settingsKey: () => JSON.stringify(readSettings(config)),
    onProblem: (problem, session) => notices.warn(problem, session),
    attach(hostCtx, cwd, sessionId) {
      const result = attachDshModulator(hostCtx, { cwd, ...readSettings(config), notices, sessionId, strictActivation: false });
      const notice = result.active ? formatUnsupportedRules(result.resolution, { host: 'dsh', adapter: 'dsh' }) : '';
      if (notice) process.stderr.write(notice);
      return result;
    },
  });

  // Headless mode runs one session in the folder of the process. A web profile gets its folders from the sessions.
  const servesFolders = ['web', 'desktop'].includes(ctx?.get?.('profileContext')?.name);
  const first = servesFolders ? null : sessions.start(config?.cwd ?? process.cwd());
  if (first?.mode === 'off') return first;

  sessions.register();
  try {
    registerCommands(ctx, (agent, command) => {
      const { result } = sessions.runOf(agent?.session);
      if (result.active && result.mode === 'active') return null;
      if (result.active && result.mode === 'silent') {
        return `${dshCommand(command)} is unavailable while Modulator is in record-only mode.`;
      }
      const reason = `${dshCommand(command)} did not start, because Modulator ${result.ok ? 'is off' : 'could not start'} in this session.`;
      notices.warn(reason, agent?.session?.id); // The page does not show the error of a command in an empty session.
      return reason;
    });
  } catch (error) {
    notices.warn(`The commands are not available: ${String(error?.message ?? error)}`);
  }
  ctx?.effect?.(() => () => sessions.dispose());
  return { ...(first ?? { ok: true, active: true }), dispose: sessions.dispose };
}
