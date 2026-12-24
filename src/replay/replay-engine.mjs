// Offline Deterministic Replay Engine for Pi Modulator v2.
// Guarantee 3: replays ordered recorded events + captured observations through ANY
// EngineInterface-compatible instance. Never reruns tools, never infers agent responses,
// never reads live files, never consults wall clock, and marks incomplete/gap/redacted traces explicitly.

import { createHash } from 'node:crypto';
import {
  assertImplementsEngine,
  INCOMPLETE_TRACE_REASONS,
  SCHEMA_VERSIONS,
  validateEvent,
  validateRecord,
} from '../contracts/index.mjs';

const INTERRUPTED_REASONS = new Set(['cancelled', 'timeout', 'missing_observations']);
const REASON_ORDER = new Map(INCOMPLETE_TRACE_REASONS.map((r, i) => [r, i]));

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys
    .filter((k) => value[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
    .join(',')}}`;
}

function sha256Canonical(value) {
  return `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`;
}

function sortIncompleteReasons(reasonSet) {
  return [...reasonSet].sort((a, b) => {
    const ai = REASON_ORDER.get(a) ?? 999;
    const bi = REASON_ORDER.get(b) ?? 999;
    if (ai !== bi) return ai - bi;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

function collectEventTraceFlags(event) {
  const reasons = new Set();
  if (event.cancelled === true || event.finish_status === 'cancelled') {
    reasons.add('cancelled');
  }
  if (event.timed_out === true || event.finish_status === 'timeout') {
    reasons.add('timeout');
  }
  if (event.truncated === true) {
    reasons.add('truncated_output');
  }
  if (Array.isArray(event.observations?.missing_observations) && event.observations.missing_observations.length > 0) {
    reasons.add('missing_observations');
  }
  if (event.redacted === true) {
    reasons.add('redacted');
  }
  if (typeof event.incomplete_reason === 'string' && event.incomplete_reason.trim().length > 0) {
    if (reasons.size === 0) {
      reasons.add('replay_gap');
    }
  }
  return {
    reasons,
    redacted: event.redacted === true,
    hasIncompleteReasonText: typeof event.incomplete_reason === 'string' && event.incomplete_reason.trim().length > 0,
  };
}

function analyzeEventStream(events) {
  const sessions = new Map();
  const replayGaps = [];
  const eventFlagsByKey = new Map();

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    let sess = sessions.get(ev.session_id);
    if (!sess) {
      sess = {
        session_id: ev.session_id,
        event_count: 0,
        max_turn: 0,
        last_seq: null,
        saw_start: false,
        terminal_finish_status: null,
        open_calls: new Map(),
        incomplete_reasons: new Set(),
        redacted: false,
        has_tool_activity: false,
        saw_finish_attempt: false,
      };
      sessions.set(ev.session_id, sess);
    }

    if (sess.last_seq !== null && ev.seq <= sess.last_seq) {
      throw new Error(
        `Replay requires strictly monotonic seq within session "${ev.session_id}": saw seq ${ev.seq} after ${sess.last_seq} (index ${i})`,
      );
    }
    if (sess.last_seq !== null && ev.seq > sess.last_seq + 1) {
      sess.incomplete_reasons.add('replay_gap');
      replayGaps.push({
        session_id: ev.session_id,
        seq: ev.seq,
        turn: ev.turn,
        reason: 'seq_gap',
        detail: `Sequence jumped from ${sess.last_seq} to ${ev.seq}`,
      });
    }
    if (sess.event_count === 0 && ev.type !== 'start') {
      sess.incomplete_reasons.add('replay_gap');
      replayGaps.push({
        session_id: ev.session_id,
        seq: ev.seq,
        turn: ev.turn,
        reason: 'missing_start_event',
        detail: `Session "${ev.session_id}" began with "${ev.type}" instead of "start"`,
      });
    }

    sess.event_count += 1;
    sess.last_seq = ev.seq;
    if (ev.turn > sess.max_turn) sess.max_turn = ev.turn;
    if (ev.type === 'start') sess.saw_start = true;

    const flags = collectEventTraceFlags(ev);
    if (flags.redacted) sess.redacted = true;
    for (const r of flags.reasons) sess.incomplete_reasons.add(r);
    if (flags.hasIncompleteReasonText) {
      replayGaps.push({
        session_id: ev.session_id,
        seq: ev.seq,
        turn: ev.turn,
        reason: 'event_incomplete_reason',
        detail: ev.incomplete_reason,
      });
    }

    if (ev.type === 'tool_call') {
      sess.has_tool_activity = true;
      sess.open_calls.set(ev.call_id, {
        session_id: ev.session_id,
        call_id: ev.call_id,
        tool: ev.tool,
        turn: ev.turn,
        seq: ev.seq,
      });
    } else if (ev.type === 'tool_result') {
      sess.has_tool_activity = true;
      if (sess.open_calls.has(ev.call_id)) {
        sess.open_calls.delete(ev.call_id);
      } else {
        flags.reasons.add('replay_gap');
        sess.incomplete_reasons.add('replay_gap');
        replayGaps.push({
          session_id: ev.session_id,
          seq: ev.seq,
          turn: ev.turn,
          reason: 'missing_tool_call',
          detail: `tool_result for call_id "${ev.call_id}" (${ev.tool}) has no preceding tool_call event`,
        });
      }
    } else if (ev.type === 'finish') {
      if (ev.finish_status === 'attempt') {
        sess.saw_finish_attempt = true;
      } else {
        sess.terminal_finish_status = ev.finish_status;
      }
    }

    eventFlagsByKey.set(`${ev.session_id}#${ev.seq}`, flags);
  }

  const unclosedToolCalls = [];
  const sessionSummaries = {};
  const globalReasons = new Set();
  let globalRedacted = false;

  for (const [sessionId, sess] of sessions.entries()) {
    for (const call of sess.open_calls.values()) {
      unclosedToolCalls.push(call);
      sess.incomplete_reasons.add('unclosed_tool_call');
      replayGaps.push({
        session_id: sessionId,
        seq: call.seq,
        turn: call.turn,
        reason: 'unclosed_tool_call',
        detail: `tool_call "${call.call_id}" (${call.tool}) never received a tool_result`,
      });
    }

    if ((sess.has_tool_activity || sess.saw_finish_attempt) && sess.terminal_finish_status === null) {
      sess.incomplete_reasons.add('replay_gap');
      replayGaps.push({
        session_id: sessionId,
        seq: sess.last_seq,
        turn: sess.max_turn,
        reason: 'missing_terminal_finish',
        detail: `Session "${sessionId}" ended without an accepted, cancelled, or timeout finish event`,
      });
    }

    const reasons = sortIncompleteReasons(sess.incomplete_reasons);
    for (const r of reasons) globalReasons.add(r);
    if (sess.redacted) globalRedacted = true;

    sessionSummaries[sessionId] = {
      session_id: sessionId,
      event_count: sess.event_count,
      turns: sess.max_turn,
      finish_status: sess.terminal_finish_status,
      incomplete: reasons.length > 0,
      incomplete_reasons: reasons,
      redacted: sess.redacted,
      replayable: !sess.redacted && !reasons.includes('missing_observations'),
    };
  }

  const sortedGlobalReasons = sortIncompleteReasons(globalReasons);
  return {
    sessions: sessionSummaries,
    session_ids: [...sessions.keys()],
    eventFlagsByKey,
    trace: {
      incomplete: sortedGlobalReasons.length > 0,
      incomplete_reasons: sortedGlobalReasons,
      redacted: globalRedacted,
      replayable: !globalRedacted && !sortedGlobalReasons.includes('missing_observations'),
      replay_gaps: replayGaps,
      unclosed_tool_calls: unclosedToolCalls,
      sessions: sessionSummaries,
    },
  };
}

function normalizeReplayRecord(record, streamAnalysis) {
  const next = structuredClone(record);
  next.schema_version = SCHEMA_VERSIONS.RECORD;
  next.mode = 'replay';

  // Offline replay NEVER delivers actions or injects bytes.
  if (next.decision?.status === 'suppressed') {
    next.delivery.status = 'not_attempted';
  } else {
    next.delivery.status = 'proposed';
  }
  next.delivery.injected_bytes = 0;
  if (Object.hasOwn(next.delivery, 'failure_reason')) {
    delete next.delivery.failure_reason;
  }
  if (next.cost?.direct) {
    next.cost.direct.injected_bytes = 0;
  }

  const sessSummary = streamAnalysis.sessions[next.session_id];
  const evKey = `${next.session_id}#${next.opportunity?.seq}`;
  const evFlags = streamAnalysis.eventFlagsByKey.get(evKey);

  const mergedReasons = new Set(Array.isArray(next.trace?.incomplete_reasons) ? next.trace.incomplete_reasons : []);
  if (evFlags) {
    for (const r of evFlags.reasons) mergedReasons.add(r);
  }
  if (sessSummary) {
    for (const r of sessSummary.incomplete_reasons) {
      // Propagate session-level interruption / unclosed / gap / redaction flags so evaluators never overstate confidence.
      if (INTERRUPTED_REASONS.has(r) || r === 'unclosed_tool_call' || r === 'replay_gap' || r === 'redacted') {
        mergedReasons.add(r);
      }
    }
  }

  const redacted = Boolean(next.trace?.redacted || mergedReasons.has('redacted'));
  const sortedReasons = sortIncompleteReasons(mergedReasons);
  const incomplete = sortedReasons.length > 0;
  const replayable =
    !redacted && !sortedReasons.includes('missing_observations') && next.trace?.replayable !== false;

  next.trace = {
    incomplete,
    ...(incomplete ? { incomplete_reasons: sortedReasons } : {}),
    redacted,
    replayable,
    ...(next.trace?.timestamp ? { timestamp: next.trace.timestamp } : {}),
  };

  // Enforce schema invariant: interrupted traces cannot claim within_window/late_pass/miss or cleared_finish_gate=true.
  const interrupted = sortedReasons.some((r) => INTERRUPTED_REASONS.has(r));
  if (interrupted && next.response) {
    const armed = next.opportunity?.obligation_armed === true;
    const allowed = armed ? ['unknown', 'incomplete'] : ['unknown', 'incomplete', 'none', 'unmeasured'];
    if (!allowed.includes(next.response.status)) {
      next.response.status = 'unknown';
    }
    if (next.response.cleared_finish_gate === true) {
      next.response.cleared_finish_gate = false;
    }
  }

  const check = validateRecord(next);
  if (!check.ok) {
    throw new Error(`Replay produced invalid record "${next.record_id}":\n- ${check.errors.join('\n- ')}`);
  }
  return next;
}

/**
 * Deterministically replay ordered v2 events and adapter-captured observations
 * through any EngineInterface-compatible instance without executing tools,
 * consulting live files/clocks, or inferring hypothetical agent responses.
 * Use a fresh engine per replay so earlier records cannot affect the result.
 *
 * @param {object} params
 * @param {import('../contracts/types.mjs').ModulatorEvent[]} params.events
 * @param {import('../contracts/types.mjs').EngineInterface} params.engine
 * @param {object} [params.config]
 */
export function replayTrace({ events, engine, config = {} } = {}) {
  assertImplementsEngine(engine);
  if (!Array.isArray(events)) {
    throw new TypeError('replayTrace: expected "events" to be an array of ModulatorEvent objects');
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('replayTrace: expected "config" to be a plain object');
  }

  const validateInputEvents = config.validateEvents !== false;
  const clonedEvents = events.map((ev, index) => {
    if (validateInputEvents) {
      const res = validateEvent(ev);
      if (!res.ok) {
        throw new Error(`replayTrace: invalid event at index ${index}:\n- ${res.errors.join('\n- ')}`);
      }
    }
    return structuredClone(ev);
  });

  const streamAnalysis = analyzeEventStream(clonedEvents);
  if (engine.getRecords().length > 0) {
    throw new Error('replayTrace: expected a fresh engine with no previous records');
  }
  const decisions = [];
  const decisionRecordFallback = [];

  for (const ev of clonedEvents) {
    const decision = engine.evaluate(structuredClone(ev));
    const snapshot = {
      session_id: decision?.session_id ?? ev.session_id,
      turn: decision?.turn ?? ev.turn,
      seq: decision?.seq ?? ev.seq,
      mode: 'replay',
      engine_mode: decision?.mode ?? 'replay',
      actions: structuredClone(decision?.actions ?? []),
      record_ids: (decision?.records ?? []).map((r) => r.record_id),
    };
    decisions.push(snapshot);
    if (Array.isArray(decision?.records)) {
      for (const r of decision.records) {
        decisionRecordFallback.push(structuredClone(r));
      }
    }
  }

  const rawRecords = engine.getRecords();
  const sourceRecords =
    Array.isArray(rawRecords) && rawRecords.length > 0 ? rawRecords : decisionRecordFallback;

  const records = sourceRecords.map((rec) => normalizeReplayRecord(rec, streamAnalysis));
  const explain = structuredClone(engine.explain());
  const normalizedConfig = structuredClone(config);

  const payloadForDigest = {
    engine_version: engine.version,
    event_count: clonedEvents.length,
    session_ids: streamAnalysis.session_ids,
    decisions,
    records,
    explain,
    trace: streamAnalysis.trace,
  };

  return {
    engine_version: engine.version,
    config: normalizedConfig,
    event_count: clonedEvents.length,
    session_ids: streamAnalysis.session_ids,
    decisions,
    records,
    explain,
    trace: streamAnalysis.trace,
    digest: sha256Canonical(payloadForDigest),
  };
}

/**
 * Re-run offline replay multiple times using fresh Engine instances from `createEngine`
 * and verify exact byte-for-byte determinism across runs.
 *
 * @param {object} params
 * @param {import('../contracts/types.mjs').ModulatorEvent[]} params.events
 * @param {() => import('../contracts/types.mjs').EngineInterface} params.createEngine
 * @param {object} [params.config]
 * @param {number} [params.runs]
 */
export function verifyReplayDeterminism({ events, createEngine, config = {}, runs = 2 } = {}) {
  if (typeof createEngine !== 'function') {
    throw new TypeError('verifyReplayDeterminism: expected "createEngine" factory function');
  }
  if (!Number.isSafeInteger(runs) || runs < 2) {
    throw new RangeError('verifyReplayDeterminism: "runs" must be an integer >= 2');
  }

  const baseline = replayTrace({ events, engine: createEngine(), config });
  const baselineCanonical = canonicalJson(baseline);
  const digests = [baseline.digest];

  for (let i = 1; i < runs; i += 1) {
    const current = replayTrace({ events, engine: createEngine(), config });
    digests.push(current.digest);
    if (current.digest !== baseline.digest || canonicalJson(current) !== baselineCanonical) {
      return {
        deterministic: false,
        runs_completed: i + 1,
        digests,
        mismatch_run: i + 1,
        baseline,
        divergent: current,
      };
    }
  }

  return {
    deterministic: true,
    runs_completed: runs,
    digests,
    digest: baseline.digest,
    result: baseline,
  };
}
