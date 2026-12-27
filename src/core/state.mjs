// Pure session state tracking, deterministic IDs, cost snapshots, and trace builders.
// Zero I/O, zero clock reads, zero external dependencies.

import { createHash } from 'node:crypto';
import { canonicalJson, normalizeModelId } from '../contracts/index.mjs';
import { collectTestRuns, recordTestRun } from '../detectors/helpers.mjs';

const RE_VALID_ID_CHARS = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const INTERRUPTING_REASONS = new Set(['cancelled', 'timeout', 'missing_observations']);
const MAX_RECENT_EVENTS = 200;
const TOKEN_FIELDS = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'];

/**
 * Produce a deterministic, schema-valid ID (<= 128 chars matching ^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$).
 */
export function boundedId(prefix, ...parts) {
  const raw = [prefix, ...parts].map((p) => String(p)).join('-');
  if (raw.length <= 128 && RE_VALID_ID_CHARS.test(raw)) {
    return raw;
  }
  const digest = createHash('sha256').update(canonicalJson([prefix, ...parts]), 'utf8').digest('hex');
  return `${prefix}-${digest}`;
}

/**
 * Pure deterministic token estimate for start-text budget enforcement (4 UTF-8 bytes per token, rounded up).
 */
export function estimateTokens(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.ceil(bytes / 4);
}

/**
 * Initialize clean per-session state.
 */
export function createSessionState(sessionId) {
  return {
    sessionId,
    model: 'unknown-model',
    normalizedModel: 'unknown-model',
    modeOverride: null,
    taskId: null,
    parentSessionId: null,
    reviewDepth: 0,
    lastTurn: null,
    lastSeq: null,
    phase: null,
    totalCalls: 0,
    lastToolResultTurn: null,
    singleCallStreak: 0,
    turnCallIds: new Map(),
    openToolCalls: new Set(),
    editedPaths: new Set(),
    hasUncommittedChanges: false,
    lastDiffSha256: null,
    lastHeadSha: null,
    lastChangedFiles: null,
    lastReviewDiffSha256: null,
    pendingReview: null,
    chargedReviews: new Set(),
    latestActiveIds: [],
    latestObserverIds: [],
    recentEvents: [],
    // Sessions that work on the same files can share one history.
    testHistory: { checks: new Map(), latestEvent: null },
    startBudgetUsed: {
      bytes: 0,
      tokens: 0,
      messages: 0,
      consumers: [],
    },
    turnBudgets: new Map(),
    ruleState: new Map(),
    compactedReminders: new Set(), // Sequence numbers of events whose reminders left the context.
    retryCounts: {
      toolRefusals: 0,
      finishRefusals: 0,
      reviewPasses: 0,
      unresolvedStateRefusals: new Map(),
    },
    cost: {
      tokens: null,
      hasElapsed: false,
      hasSpend: false,
      missingSpend: false,
      elapsedMs: 0,
      spendUsd: 0,
      reviewSessions: 0,
      retryCount: 0,
    },
    deferredTriggers: new Set(),
    deferredObserverTriggers: new Set(),
    obligations: new Map(),
    supersededRevisions: new Map(),
    observerObligations: new Map(),
    observerSupersededRevisions: new Map(),
    observerRuleState: new Map(),
  };
}

export function getOrCreateTurnBudget(session, turn) {
  let tb = session.turnBudgets.get(turn);
  if (!tb) {
    tb = { messages: 0, bytes: 0, consumers: [] };
    session.turnBudgets.set(turn, tb);
  }
  return tb;
}

export function getOrCreateRuleState(ruleStateMap, ruleId) {
  let rs = ruleStateMap.get(ruleId);
  if (!rs) {
    rs = {
      sessionCount: 0,
      lastSelectedTurn: null,
      lastDeliveredTurn: null,
    };
    ruleStateMap.set(ruleId, rs);
  }
  return rs;
}

function accumulateUsage(cost, usage, addElapsedDirectly) {
  if (!usage || typeof usage !== 'object') return;
  if (TOKEN_FIELDS.some((field) => Object.hasOwn(usage, field))) {
    cost.tokens ??= {};
    for (const field of TOKEN_FIELDS) {
      // A missing counter in any token report leaves that session total unknown.
      const previous = cost.tokens[field];
      cost.tokens[field] = previous === null || usage[field] == null ? null : (previous ?? 0) + usage[field];
    }
  }
  if (typeof usage.spend_usd === 'number') {
    cost.hasSpend = true;
    cost.spendUsd += usage.spend_usd;
  } else if (usage.spend_usd === null) {
    // Keep charging measured amounts against the budget even when a turn
    // explicitly reports unknown spend and the total cannot be published.
    cost.missingSpend = true;
  }
  if (typeof usage.elapsed_ms === 'number') {
    cost.hasElapsed = true;
    if (addElapsedDirectly) {
      cost.elapsedMs += usage.elapsed_ms;
    } else {
      cost.elapsedMs = Math.max(cost.elapsedMs, usage.elapsed_ms);
    }
  }
}

// Snapshot only detector inputs. Never retain tool payloads or file contents in history.
function freezeSnapshot(value) {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freezeSnapshot(item);
    Object.freeze(value);
  }
  return value;
}

/**
 * Update session state monotonically from a validated event.
 */
export function updateSessionFromEvent(session, event, { chargeReviewsAndRetries = true } = {}) {
  if (session.lastSeq !== null && event.seq <= session.lastSeq) {
    throw new Error(
      `Non-monotonic event seq for session "${session.sessionId}": got ${event.seq} after ${session.lastSeq}`,
    );
  }

  // Test results must outlive the recent events. Add the previous event's runs now, because
  // detectors receive the runs of the current event separately.
  const { testHistory } = session;
  for (const { run } of collectTestRuns(testHistory.latestEvent)) recordTestRun(testHistory.checks, run);

  session.lastSeq = event.seq;
  session.lastTurn = event.turn;
  if (session.phase !== event.phase) {
    session.phase = event.phase;
    session.totalCalls = 0;
    session.singleCallStreak = 0;
    session.lastToolResultTurn = null;
    session.turnCallIds.clear();
  }

  if (event.model) {
    session.model = event.model;
    session.normalizedModel = normalizeModelId(event.model) || event.model;
  }

  if (event.type === 'start') {
    session.taskId = event.start?.task_id ?? null;
    session.parentSessionId = event.start?.parent_session_id ?? null;
    session.reviewDepth = event.start?.review_depth ?? 0;
    if (event.start?.mode) {
      session.modeOverride = event.start.mode;
    }
  }

  if (event.type === 'tool_call') {
    let ids = session.turnCallIds.get(event.turn);
    if (!ids) {
      ids = new Set();
      session.turnCallIds.set(event.turn, ids);
    }
    if (event.call_id) {
      ids.add(event.call_id);
      session.openToolCalls.add(event.call_id);
    }
  }

  if (event.type === 'tool_result') {
    session.totalCalls += 1;
    let ids = session.turnCallIds.get(event.turn);
    if (!ids) {
      ids = new Set();
      session.turnCallIds.set(event.turn, ids);
    }
    if (event.call_id) {
      ids.add(event.call_id);
      session.openToolCalls.delete(event.call_id);
    }

    const effectiveCallCount = Math.max(event.turn_call_count ?? 1, ids.size || 1);
    if (session.lastToolResultTurn !== event.turn) {
      if (effectiveCallCount === 1) {
        session.singleCallStreak += 1;
      } else {
        session.singleCallStreak = 0;
      }
      session.lastToolResultTurn = event.turn;
    } else if (effectiveCallCount >= 2) {
      session.singleCallStreak = 0;
    }

    if (['edit', 'write'].includes(event.tool) && !event.is_error && !event.cancelled && !event.timed_out) {
      if (event.path) {
        session.editedPaths.add(event.path);
      }
      session.hasUncommittedChanges = true;
      session.lastDiffSha256 = null;
      session.lastChangedFiles = null;
    }
  }

  const git = event.observations?.git;
  // Git also sees shell edits and can confirm when the workspace is clean again.
  if (typeof git?.dirty === 'boolean') session.hasUncommittedChanges = git.dirty;
  if (git?.head_sha && git.head_sha !== session.lastHeadSha) {
    if (session.lastHeadSha) {
      session.lastDiffSha256 = null;
      session.lastChangedFiles = null;
    }
    session.lastHeadSha = git.head_sha;
  }
  if (git?.diff_sha256 && session.lastDiffSha256 !== git.diff_sha256) {
    session.lastChangedFiles = null;
    session.lastDiffSha256 = git.diff_sha256;
  }
  if (git?.changed_files) session.lastChangedFiles = [...git.changed_files];

  const review = event.review_result;
  if (review) {
    // The reviewer sees a frozen snapshot, even if the builder has moved on.
    if (review.verdict === 'pass' || review.verdict === 'needs-fix') {
      session.lastReviewDiffSha256 = session.pendingReview?.diffSha256 ?? git?.review_sha256 ?? git?.diff_sha256 ?? session.lastReviewDiffSha256;
    }
    session.pendingReview = null;
  }

  if (typeof event.observations?.elapsed_ms === 'number') {
    session.cost.hasElapsed = true;
    session.cost.elapsedMs = Math.max(session.cost.elapsedMs, event.observations.elapsed_ms);
  }

  if (event.usage) {
    accumulateUsage(session.cost, event.usage, false);
  }

  // The parent finish may repeat the result already received with the verdict.
  if (review?.usage && chargeReviewsAndRetries && !session.chargedReviews.has(review.reviewer_session_id)) {
    session.chargedReviews.add(review.reviewer_session_id);
    const addElapsedDirectly = typeof event.observations?.elapsed_ms !== 'number';
    accumulateUsage(session.cost, review.usage, addElapsedDirectly);
  }

  const observations = {};
  if (git) observations.git = structuredClone(git);
  const missing = event.observations?.missing_observations;
  if (missing?.length) observations.missing_observations = [...missing];
  if (!event.cancelled && !event.timed_out && !event.incomplete_reason && !missing?.length) {
    if (event.observations?.test_runs?.length) {
      observations.test_runs = structuredClone(event.observations.test_runs);
      // Keep verification facts with the run that supplied them.
      if (event.observations.facts) observations.facts = structuredClone(event.observations.facts);
    }
    if (event.observations?.file_excerpts) {
      observations.file_excerpts = event.observations.file_excerpts.map(({ path }) => ({ path }));
    }
  }
  session.recentEvents.push(freezeSnapshot({
    type: event.type,
    phase: event.phase,
    role: event.role,
    turn: event.turn,
    seq: event.seq,
    call_id: event.call_id ?? null,
    tool: event.tool ?? null,
    path: event.path ?? null,
    real_path: event.observations?.facts?.real_path ?? null,
    command: event.command ?? null,
    turn_call_count: event.turn_call_count,
    cancelled: event.cancelled,
    timed_out: event.timed_out,
    is_error: event.is_error ?? null,
    exit_code: event.exit_code ?? null,
    finish_status: event.finish_status ?? null,
    finish_kind: event.finish_kind ?? null,
    verdict: event.verdict ?? null,
    review_result: review && { verdict: review.verdict },
    diff_sha256: event.observations?.git?.diff_sha256 ?? null,
    observations,
  }));
  testHistory.latestEvent = session.recentEvents.at(-1);
  if (session.recentEvents.length > MAX_RECENT_EVENTS) {
    session.recentEvents.shift();
  }
}

export function isSuperseded(revision, origin, superseded) {
  return superseded?.has(revision) && revision !== origin.diff_sha256 && revision !== origin.revision_sha256;
}

// Apply the same evidence filter to live events and snapshots read at finish.
export function filterStaleTestRuns(event, origin, superseded) {
  const runs = event.observations?.test_runs;
  if (!superseded?.size || !runs?.length) return event;
  const fresh = runs.filter((run) => !isSuperseded(run.revision_sha256, origin, superseded));
  if (fresh.length === runs.length) return event;
  const observations = Object.freeze({ ...event.observations, test_runs: Object.freeze(fresh) });
  return Object.freeze({ ...event, observations });
}

/**
 * Create a read-only snapshot of session state for pure detector evaluation.
 */
export function createDetectorStateView(session, event, options = {}) {
  const { obligationsMap = session.obligations, superseded, ...extra } = options;
  const open = [...obligationsMap.values()].filter((obl) => !obl.cleared);
  // Expectations can use only evidence recorded after their trigger.
  const recent = extra.origin
    ? session.recentEvents
        .filter((ev) => ev.seq > extra.origin.seq)
        .map((ev) => filterStaleTestRuns(ev, extra.origin, superseded))
    : [...session.recentEvents];
  // The detector receives the current event separately.
  const history = recent.filter((ev) => ev.seq < event.seq);
  return Object.freeze({
    sessionId: session.sessionId,
    phase: event.phase,
    role: event.role,
    turn: event.turn,
    seq: event.seq,
    model: session.model,
    normalizedModel: session.normalizedModel,
    singleCallStreak: session.singleCallStreak,
    totalCalls: session.totalCalls,
    turnCallCount: Math.max(event.turn_call_count ?? 0, session.turnCallIds.get(event.turn)?.size ?? 0),
    editedPaths: Object.freeze([...session.editedPaths]),
    currentDiffSha256: session.lastDiffSha256,
    reviewedDiffSha256: session.lastReviewDiffSha256,
    lastDiffSha256: session.lastDiffSha256,
    lastReviewDiffSha256: session.lastReviewDiffSha256,
    reviewPasses: session.retryCounts.reviewPasses,
    reviewDepth: session.reviewDepth,
    openObligations: Object.freeze(open.map((obl) => obl.ruleId)),
    // A rule tagged `verification` already holds the finish until a check passes.
    openVerification: open.some(({ resolvedRule: { rule } }) =>
      rule.if_ignored && rule.if_ignored.blocks_review !== false && rule.tags?.includes('verification')),
    history: Object.freeze(history),
    recentEvents: Object.freeze(recent),
    // Every check before the current event. Shared with the session, so detectors must not change it.
    testChecks: session.testHistory.checks,
    ...extra,
  });
}

/**
 * Build a schema-valid trace block from an event and any additional incomplete reasons.
 */
export function buildTraceForEvent(event, extraReasons = []) {
  const reasons = [];
  const addReason = (r) => {
    if (r && !reasons.includes(r)) reasons.push(r);
  };

  if (event.cancelled === true || event.finish_status === 'cancelled') addReason('cancelled');
  if (event.timed_out === true || event.finish_status === 'timeout') addReason('timeout');
  if (event.truncated === true) addReason('truncated_output');
  if (event.redacted === true) addReason('redacted');
  if (Array.isArray(event.observations?.missing_observations) && event.observations.missing_observations.length > 0) {
    addReason('missing_observations');
  }
  for (const r of extraReasons) {
    addReason(r);
  }
  if (event.incomplete_reason && reasons.length === 0) {
    addReason('replay_gap');
  }

  return mergeTraceIncompleteReasons({
    incomplete: false,
    redacted: false,
    replayable: true,
    ...(event.timestamp ? { timestamp: event.timestamp } : {}),
  }, reasons);
}

/**
 * Merge additional incomplete reasons into an existing trace block cleanly.
 */
export function mergeTraceIncompleteReasons(trace, reasons) {
  const merged = Array.isArray(trace.incomplete_reasons) ? [...trace.incomplete_reasons] : [];
  for (const r of reasons) {
    if (r && !merged.includes(r)) merged.push(r);
  }
  if (merged.length > 0) {
    trace.incomplete = true;
    trace.incomplete_reasons = merged;
    if (merged.includes('redacted')) {
      trace.redacted = true;
    }
    if (merged.includes('missing_observations') || trace.redacted) {
      trace.replayable = false;
    }
  }
  return trace;
}

export function hasInterruptingReason(trace) {
  if (!trace || !Array.isArray(trace.incomplete_reasons)) return false;
  return trace.incomplete_reasons.some((r) => INTERRUPTING_REASONS.has(r));
}

/**
 * Build direct cost block for a record.
 */
export function buildDirectCost(event, injectedBytes) {
  const direct = {
    injected_bytes: injectedBytes,
  };
  if (typeof event.observations?.elapsed_ms === 'number') {
    direct.elapsed_ms = event.observations.elapsed_ms;
  } else if (typeof event.usage?.elapsed_ms === 'number') {
    direct.elapsed_ms = event.usage.elapsed_ms;
  }
  return direct;
}

/**
 * Build cumulative total cost snapshot for a session, or null when no cost metrics exist yet.
 */
export function buildTotalCostSnapshot(session) {
  const c = session.cost;
  if (!c.tokens && !c.hasElapsed && !c.hasSpend && c.reviewSessions === 0 && c.retryCount === 0) {
    return null;
  }
  const total = { ...c.tokens };
  if (c.tokens) {
    const { input_tokens: input, cache_read_tokens: read, cache_write_tokens: write } = c.tokens;
    const denominator = input + read + write;
    total.cache_hit_share = [input, read, write].every(Number.isFinite) && denominator > 0
      ? Math.round((read / denominator) * 1e6) / 1e6
      : null;
  }
  if (c.hasElapsed) {
    total.elapsed_ms = c.elapsedMs;
  }
  if (c.hasSpend && !c.missingSpend) {
    total.spend_usd = Number(c.spendUsd.toFixed(8));
  }
  total.review_sessions = c.reviewSessions;
  total.retry_count = c.retryCount;
  return total;
}

/**
 * Check parent task spend and elapsed-time ceilings.
 * Returns null if within budget, or the suppression reason string if exhausted.
 */
export function checkParentTaskBudget(session, parentTaskLimits) {
  if (!parentTaskLimits || typeof parentTaskLimits !== 'object') return null;
  if (
    typeof parentTaskLimits.max_spend_usd === 'number' &&
    session.cost.spendUsd >= parentTaskLimits.max_spend_usd
  ) {
    return 'cost_budget_exhausted';
  }
  if (
    typeof parentTaskLimits.max_elapsed_ms === 'number' &&
    session.cost.elapsedMs >= parentTaskLimits.max_elapsed_ms
  ) {
    return 'time_budget_exhausted';
  }
  return null;
}
