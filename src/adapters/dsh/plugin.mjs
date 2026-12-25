// DeepSeek Harness (`dsh` 0.3.0-rc.4) Cordis plugin entrypoint for Modulator.
// Loadable via `dsh --patch <overlay.yml>` pointing at this module, or attached
// directly to a Cordis context via `attachDshModulator(ctx, options)`.
// Pure Node >=22.19 ESM, zero external dependencies.

import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import {
  ROLE_SET,
  RUN_MODE_SET,
  SCHEMA_VERSIONS,
  validateEvent,
} from '../../contracts/index.mjs';
import { parseStackChoice, pickEnv } from '../env.mjs';
import { createAdapterRecordStore } from '../records.mjs';
import { withoutFindingDetails } from '../pi/isolated-review.mjs';
import { reviewFinishFields } from '../pi/spawn-review.mjs';
import { createStackSession, fileCheckRules, finishStackEvidence, stackDigestRoles } from '../stack-session.mjs';
import { describeUnresolvedChecks } from '../unresolved-checks.mjs';
import { createEngine } from '../../core/index.mjs';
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
import {
  DSH_BUILT_IN_RULES,
  DSH_COMPATIBLE_DISABLED_RULES,
  DSH_MESSAGE_SOURCE_KIND,
  buildDshAdapterCapabilities,
  createDshAdapter,
  createDshUserMessage,
} from './adapter.mjs';
import {
  annotateDshErrorExcerpt,
  canonicalPath,
  captureObservationsForEvent,
  captureOutputSummary,
  checkoutRoot,
  extractDshErrorCode,
  extractDshExitCode,
  extractPathFromInput,
  isPathOutsideCheckout,
  normalizeDshToolName,
  readDshCommand,
  readDshFinalMessage,
  readDshResult,
  sha256Prefixed,
} from './observations.mjs';

export const name = 'modulator';
export const inject = ['systemPrompt', 'tools'];

export { DSH_COMPATIBLE_DISABLED_RULES };

// dsh cuts shell output at this size before the hook runs, and reports it only in the text.
const DSH_BASH_CAPTURE_BYTES = 64 * 1024;

const RE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RE_PHASE = /^[a-z0-9][a-z0-9._:-]{0,63}$/;

function parseRole(raw, fallback = 'chat') {
  const value = String(raw ?? '').trim().toLowerCase();
  if (value === 'ambient') return 'chat';
  if (raw == null) return fallback;
  if (!ROLE_SET.has(value)) throw new Error(`Invalid DSH_MODULATOR_ROLE "${raw}"`);
  return value;
}

function parseMode(raw, fallback = null) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (value === 'shadow') return 'silent';
  if (raw == null) return fallback;
  if (!RUN_MODE_SET.has(value)) throw new Error(`Invalid DSH_MODULATOR_MODE "${raw}"`);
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

function defaultPhaseForRole(role) {
  if (role === 'build') return 'build-1';
  if (role === 'review') return 'review-1';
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
 * Resolve plugin configuration from explicit options and `DSH_MODULATOR_*` / `MODULATOR_*` env vars.
 */
export function resolveDshPluginConfig(options = {}, env = process.env) {
  const cwd = resolve(options.cwd ?? process.cwd());
  const role = parseRole(options.role ?? pickEnv(env, 'DSH_MODULATOR_ROLE', 'MODULATOR_ROLE'), 'chat');
  const explicitMode = parseMode(options.mode ?? pickEnv(env, 'DSH_MODULATOR_MODE', 'MODULATOR_MODE'), null);
  const rawStacks = options.stacks ?? options.stack ?? pickEnv(env, 'DSH_MODULATOR_STACK', 'MODULATOR_STACK');
  const stacks = Array.isArray(rawStacks) ? parseCsvList(rawStacks) : parseStackChoice(rawStacks);
  const disabledRules = parseCsvList(
    options.disabledRules ??
      options.disabled_rules ??
      pickEnv(env, 'DSH_MODULATOR_DISABLE_RULES', 'MODULATOR_DISABLE_RULES'),
  );
  const rawStateEnv = pickEnv(env, 'DSH_MODULATOR_STATE_DIR', 'MODULATOR_STATE_DIR');
  const stateDir = resolve(
    options.stateDir ??
      options.state_dir ??
      (rawStateEnv?.trim() ? rawStateEnv.trim() : defaultStateDir()),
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
  const env = options.env ?? process.env;
  const cfg = resolveDshPluginConfig(options, env);
  const clock = typeof options.clock === 'function' ? options.clock : () => Date.now();
  const strictActivation = options.strictActivation !== false;

  // Visible off switch: register zero mutating hooks and return cleanly.
  if (cfg.explicitMode === 'off') {
    return {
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
    };
  }

  // Enforce out-of-repo scratch directory before activating.
  const repoRoot = checkoutRoot(cfg.cwd);
  const storage = [cfg.stateDir, cfg.scratchDir, cfg.recordsDir, cfg.trustStorePath ?? join(cfg.stateDir, 'trust-store.json')];
  const invalidPath = storage.find(path => !isPathOutsideCheckout(path, repoRoot));
  if (invalidPath) {
    const err = new Error(
      `DSH_MODULATOR_STATE_DIR and storage paths must be strictly outside repository checkout (${repoRoot}): ${invalidPath}`,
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
    detectStacks: cfg.stacks === null &&
      !options.extraPacks?.some?.((item) => (item?.pack ?? item)?.layer === 'stack'),
    ...(options.includeUniversal !== undefined ? { includeUniversal: options.includeUniversal } : {}),
    ...(Array.isArray(options.extraPackPaths) ? { extraPackPaths: options.extraPackPaths } : {}),
    registry,
    includeFailedTeamPacks: true,
  });

  const effectiveMode =
    cfg.explicitMode ??
    parseMode(discovered.config?.mode, null) ??
    'active';

  // If `.modulator/config.json` itself sets mode=off and env/options did not override, honor off.
  if (effectiveMode === 'off') {
    return {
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
    };
  }

  const mergedDisabledRules = [
    ...new Set([
      ...(Array.isArray(discovered.config?.disabled_rules) ? discovered.config.disabled_rules : []),
      ...cfg.disabledRules,
    ]),
  ];
  const disabledRulesSource =
    cfg.disabledRules.length > 0
      ? 'DSH_MODULATOR_DISABLE_RULES'
      : discovered.config_path
        ? '.modulator/config.json'
        : 'config';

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
    disabledRules: mergedDisabledRules,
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
    packs: [...basePackOpts.packs, ...extraLoadedPacks],
    approvedTeamDigests: [...new Set([...basePackOpts.approvedTeamDigests, ...extraApprovedDigests])],
    disabledRules: [...mergedDisabledRules, ...resolution.builtInRules],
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
  const stackOptions = {
    observeTypeScript: digestRoles.typescript.has(cfg.role),
    observeElixir: digestRoles.elixir.has(cfg.role),
    fileRules: digestRoles.files.has(cfg.role) ? fileCheckRules(resolution.activeRules) : [],
  };
  const maxElapsedMs = adapter.getCapabilities().budgets?.parent_task_limits?.max_elapsed_ms ?? null;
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
      st = {
        id,
        cwd: sessionCwd,
        parentId,
        verified,
        ended: false,
        role: cfg.role,
        phase: defaultPhaseForRole(cfg.role),
        model: formatModelLabel(modelSelection ?? agent?.options),
        started: false,
        startedAtMs: clock(),
        turn: 0,
        seq: 0,
        turnCallIndex: 0,
        diffReads: new Map(),
        stackSession: createStackSession(stackOptions, verified),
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
      if (label !== 'unknown-model') st.model = label;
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
    if (outcomes.length > 0) {
      engine.reportDelivery(outcomes);
    }
    return messages;
  }

  function warnUser(message) {
    // A raw stdin means that a terminal UI draws the screen, and stderr would write over it.
    if (process.stderr.isTTY && process.stdin.isRaw) ctx.logger?.warn('%s', message);
    else process.stderr.write(`modulator: ${message}\n`);
  }

  function ensureStarted(st) {
    if (st.started) return;
    st.started = true;
    const observations = captureObservationsForEvent({
      cwd: st.cwd,
      eventType: 'start',
      ...st.stackSession.contexts(),
      role: st.role,
      elapsedMs: elapsedMs(st),
      maxElapsedMs,
    });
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
        review_depth: 0,
        prompt_prefix_sha256: adapter.getPromptPrefixSha256(st.id),
      },
      observations,
      timestamp: makeTimestamp(),
    });
    const deliveryCtx = adapter.createDeliveryContext();
    evaluateAndDeliver(startEvent, deliveryCtx);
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
    const pathVal = extractPathFromInput(inputObj, st.cwd);
    const { command: commandVal, readable, powerShell } = readDshCommand(exec.name, inputObj);
    const callIdx = st.turnCallIndex++;
    const turnCount = Math.max(1, callIdx + 1);

    const observations = captureObservationsForEvent({
      cwd: st.cwd,
      eventType: 'tool_call',
      role: st.role,
      tool: toolName,
      path: pathVal ?? null,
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
      call_id: callId,
      tool: toolName,
      input: structuredClone(inputObj),
      ...(pathVal ? { path: pathVal } : {}),
      ...(commandVal ? { command: commandVal } : {}),
      call_index: callIdx,
      turn_call_count: turnCount,
      observations,
      timestamp: makeTimestamp(),
    });

    const deliveryCtx = adapter.createDeliveryContext();
    evaluateAndDeliver(v2Event, deliveryCtx);

    const tracked = {
      tokenKey,
      sessionId: st.id,
      callId,
      tool: toolName,
      input: structuredClone(inputObj),
      path: pathVal,
      command: commandVal,
      readable,
      startDigests: st.stackSession.beforeCall(st.cwd, toolName, readable, powerShell),
      callIndex: callIdx,
      turnCallCount: turnCount,
      blocked: effectiveMode === 'active' && Boolean(deliveryCtx.block?.block),
      blockReason: deliveryCtx.block?.reason ?? null,
    };
    callByToken.set(tokenKey, tracked);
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
    const dCreated = ctx.on('agent/created', ({ agent } = {}) => {
      if (!agent) return;
      getSession(agent.session?.id ?? agent.id, { agent });
    });
    if (typeof dCreated === 'function') disposers.push(dCreated);

    const dPreStep = ctx.on('agent/pre-step', async (stepCtx, next) => {
      const st = getSession(stepCtx?.agent?.session?.id ?? stepCtx?.agent?.id, {
        agent: stepCtx?.agent,
        modelSelection: stepCtx?.modelSelection,
      });
      ensureStarted(st);
      st.turn += 1;
      st.ended = false;
      st.pendingFinish = null;
      st.pendingFinishObservations = null;
      st.finalMessage = null;
      st.turnCallIndex = 0;
      return next();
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

      // Call did not reach execution (denied by pre-execute, policy, approval, or guard).
      if (!executed) {
        settleSessionTells(st.id, callId, 'Tool call denied before execution');
        if (tracked?.blocked) {
          const deniedSummary = captureOutputSummary(tracked.blockReason ?? 'Tool call denied');
          const deniedEvent = recordEvent({
            schema_version: SCHEMA_VERSIONS.EVENT,
            session_id: st.id,
            phase: st.phase,
            role: st.role,
            turn: st.turn,
            seq: nextSeq(st),
            type: 'tool_result',
            model: st.model,
            call_id: callId,
            tool: toolName,
            ...(tracked.path ? { path: tracked.path } : {}),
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
        return next();
      }

      // Delegate downstream first so `dsh-spill-policy` (prepend) observes our final rewrite.
      const downstream = await next();
      if (downstream?.kind === 'block') {
        settleSessionTells(st.id, callId, 'Tool output blocked by downstream policy');
        return downstream;
      }

      const inputObj = tracked?.input ?? (exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {});
      const pathVal = tracked?.path ?? extractPathFromInput(inputObj, st.cwd);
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

      const observations = captureObservationsForEvent({
        cwd: st.cwd,
        eventType: 'tool_result',
        ...st.stackSession.contexts(tracked?.startDigests, exitCode, checked.exitCode),
        role: st.role,
        tool: toolName,
        path: pathVal ?? null,
        writtenContent: inputObj.content,
        command: checked.command,
        commandUnreadable: Boolean(commandVal) && !checked.command,
        isError,
        exitCode: checked.exitCode,
        errorCode,
        outputExcerpt: annotatedExcerpt,
        outputText: rawText,
        toolInput: inputObj,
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
        call_id: callId,
        tool: toolName,
        ...(pathVal ? { path: pathVal } : {}),
        ...(commandVal ? { command: commandVal } : {}),
        call_index: tracked?.callIndex ?? 0,
        turn_call_count: tracked?.turnCallCount ?? 1,
        is_error: isError,
        exit_code: checked.exitCode,
        output_excerpt: annotatedExcerpt,
        output_bytes: outputSummary.output_bytes,
        output_lines: outputSummary.output_lines,
        truncated: outputSummary.truncated,
        observations,
        timestamp: makeTimestamp(),
      });

      const deliveryCtx = adapter.createDeliveryContext({
        toolResult: {
          text: rawText,
          content: originalContent,
          isError,
        },
      });
      evaluateAndDeliver(v2Event, deliveryCtx);
      shareCheck(st, v2Event);

      // Strict silent-mode zero-mutation guarantee.
      if (effectiveMode === 'silent') {
        return downstream;
      }

      const allowedCallNotes = settleSessionTells(st.id, callId);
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
    const dTurnStopping = ctx.on('agent/turn-stopping', async ({ agent } = {}) => {
      const st = getSession(agent?.session?.id ?? agent?.id, { agent });
      ensureStarted(st);
      if (st.turn === 0) st.turn = 1;

      const finishKind = st.role === 'chat' ? 'reply' : st.role === 'review' ? 'review_verdict' : 'stop';

      // The host can still steer, cancel or truncate after this hook.
      st.pendingFinish = finishKind;
      st.pendingFinishObservations = null;
      st.pendingUnresolved = null;

      // Ordinary `chat` replies settle immediately unless an active obligation is open.
      if (st.role === 'chat' && !detectOpenObligations(engine, st.id)) {
        return;
      }

      const observations = captureObservationsForEvent({
        cwd: st.cwd,
        eventType: 'finish',
        ...st.stackSession.contexts(),
        role: st.role,
        finishStatus: 'attempt',
        elapsedMs: elapsedMs(st),
        maxElapsedMs,
        diffReads: st.diffReads,
      });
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

      if (deliveryCtx.finishRefusal?.refused) {
        st.pendingFinish = null;
        st.pendingFinishObservations = null;
        if (typeof agent?.steer === 'function') {
          agent.steer(
            createDshUserMessage(deliveryCtx.finishRefusal.reason, {
              kind: DSH_MESSAGE_SOURCE_KIND,
              form: 'notice',
              summary: 'Finish refused by Modulator',
            }),
          );
        }
      }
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
        }
        // A cancelled or failed subagent can also leave checks open.
        const handedOver = st?.parentId ? handOverChecks(st, session) : false;
        if (finishKind && event.data?.reason?.kind === 'completed') {
          if (!handedOver) {
            const unresolved = st.pendingUnresolved;
            if (unresolved && unresolved.key !== st.unresolvedTold) warnUser(unresolved.message);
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
      emittedEvents.length = 0;
      callByToken.clear();
      executedTokens.clear();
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
 * Standard Cordis plugin entrypoint invoked by `dsh --patch <overlay.yml>`.
 * Because Cordis isolates synchronous throws inside `apply()` and continues booting,
 * an activation failure installs fail-closed barriers on `agent/created`, `agent/pre-step`,
 * and `ctx.tools.guard()` so Guarantee 2 halts the session before any model call.
 */
export function apply(ctx, config = {}) {
  let result;
  try {
    result = attachDshModulator(ctx, { ...config, strictActivation: false });
  } catch (error) {
    result = { ok: false, active: false, errors: [error instanceof Error ? error.message : String(error)], dispose() {} };
  }
  if (!result.ok) {
    const message = `Modulator dsh activation failed (fail-closed): ${(result.errors ?? []).join('; ')}`;
    if (typeof ctx?.on === 'function') {
      ctx.on('agent/created', () => {
        throw new Error(message);
      });
      ctx.on('agent/pre-step', () => ({ kind: 'reject', reason: message }));
    }
    if (typeof ctx?.tools?.guard === 'function') {
      ctx.tools.guard(() => message);
    }
    process.stderr.write(`${message}\n`);
  } else if (result.active) {
    const notice = formatUnsupportedRules(result.resolution, { host: 'dsh', adapter: 'dsh' });
    if (notice) process.stderr.write(notice);
  }
  return result;
}
