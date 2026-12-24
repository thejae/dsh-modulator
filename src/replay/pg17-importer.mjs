// PG17 & Pi JSONL Trace Importer for Pi Modulator v2.
// Converts BOTH:
//   1. Embedded `ab-report-data` JSON from `docs/pg17-sysver/index.html` (or raw JSON)
//   2. Full Pi `--mode json` JSONL transcripts (`events.jsonl`)
// into schema-valid v2 Event streams with explicit `incomplete_reason`, `truncated`,
// and `observations.missing_observations` markers where historical logs lack v2 facts.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { SCHEMA_VERSIONS, validateEvent } from '../contracts/index.mjs';

const MAX_OUTPUT_EXCERPT_CHARS = 65536;
const MAX_COMMAND_CHARS = 32768;
const MAX_PATH_CHARS = 4096;
const RE_TRUNCATED_PREVIEW = /\.\.\.\s*\[truncated \d+ chars\]/;
const RE_PATH_OFFSET_SUFFIX = /\s+\((?:offset|limit)=[^)]*\)$/;
const RE_RFC3339 = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$/;

const PG17_REPORT_MISSING_OBS = Object.freeze([
  'file_excerpts',
  'directory_listings',
  'git_state',
  'test_runs',
]);

const PI_JSONL_MISSING_OBS = Object.freeze([
  'file_excerpts',
  'directory_listings',
  'git_state',
  'test_runs',
]);

const USAGE_COUNTER_KEYS = Object.freeze([
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'spend_usd',
]);

function makeUsageAccumulator() {
  return {
    seen: false,
    values: {
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      spend_usd: null,
    },
  };
}

function addUsageDelta(acc, delta) {
  if (!delta || typeof delta !== 'object') return;
  for (const key of USAGE_COUNTER_KEYS) {
    const previous = acc.seen ? acc.values[key] : 0;
    acc.values[key] = previous == null || delta[key] == null ? null : previous + delta[key];
  }
  acc.seen = true;
}

function sanitizeSessionId(raw, fallback = 'imported-session') {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._:-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '');
  const base = cleaned || fallback;
  return base.slice(0, 128);
}

function sanitizeCallId(raw, fallback) {
  const s = typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : fallback;
  return s.length <= 128 ? s : `call-${createHash('sha256').update(s).digest('hex')}`;
}

function boundString(raw, maxLen) {
  const s = String(raw ?? '');
  if (s.length <= maxLen) return { text: s, truncated: false };
  return { text: s.slice(0, maxLen), truncated: true };
}

function countLines(text) {
  if (!text) return 0;
  return text.split('\n').length;
}

function toNonNegativeInt(val) {
  return Number.isSafeInteger(val) && val >= 0 ? val : null;
}

function toNonNegativeNumber(val) {
  return Number.isFinite(val) && val >= 0 ? val : null;
}

function pg17Usage(run) {
  const reported = {
    input_tokens: toNonNegativeInt(run.inputTokens),
    output_tokens: toNonNegativeInt(run.outputTokens),
    cache_read_tokens: toNonNegativeInt(run.cacheReadTokens),
    cache_write_tokens: toNonNegativeInt(run.cacheWriteTokens),
    spend_usd: toNonNegativeNumber(run.costUsd),
  };
  const turns = run.timeline.turns.map(({ usage }) => ({
    input_tokens: toNonNegativeInt(usage?.input),
    output_tokens: toNonNegativeInt(usage?.output),
    cache_read_tokens: toNonNegativeInt(usage?.cacheRead),
    cache_write_tokens: toNonNegativeInt(usage?.cacheWrite),
    spend_usd: toNonNegativeNumber(usage?.costUsd),
  }));

  // Keep per-turn deltas unless an aggregate is needed to fill a gap. The engine
  // treats a missing token counter as unknown for the rest of the session, so
  // mixed reports must emit one reconciled total instead of a partial series.
  const needsFallback = turns.some((turn) =>
    USAGE_COUNTER_KEYS.some((key) => turn[key] === null && reported[key] !== null));
  if (turns.length && !needsFallback) return { turns, total: null };

  const sum = makeUsageAccumulator();
  for (const turn of turns) addUsageDelta(sum, turn);
  for (const key of USAGE_COUNTER_KEYS) sum.values[key] ??= reported[key];
  return { turns: [], total: sum.values };
}

function extractPathFromPreview(toolName, argsPreview) {
  if (!['read', 'edit', 'write'].includes(toolName)) return undefined;
  const raw = String(argsPreview ?? '').trim();
  if (!raw) return undefined;
  const stripped = raw.replace(RE_PATH_OFFSET_SUFFIX, '').trim();
  return stripped ? stripped.slice(0, MAX_PATH_CHARS) : undefined;
}

function parseReviewVerdictFromPreview(argsPreview, resultPreview) {
  const combined = `${argsPreview ?? ''} ${resultPreview ?? ''}`;
  const m = combined.match(/\bverdict\s*[:=]\s*(pass|needs-fix)\b/i);
  if (m) return m[1].toLowerCase();
  return undefined;
}

function parseTimestampMs(ts) {
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    return ts > 1e12 ? ts : ts * 1000;
  }
  if (typeof ts === 'string' && ts.trim()) {
    const parsed = Date.parse(ts);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function toRfc3339(ts) {
  if (typeof ts === 'string' && RE_RFC3339.test(ts)) return ts;
  const ms = parseTimestampMs(ts);
  if (ms === null) return undefined;
  return new Date(ms).toISOString();
}

function extractTextBlocks(content) {
  if (typeof content === 'string') return content ? [content] : [];
  if (!Array.isArray(content)) return content == null ? [] : [String(content)];
  return content
    .filter((b) => b && b.type === 'text')
    .map((b) => String(b.text ?? ''));
}

function assertValidEvents(events, label) {
  for (let i = 0; i < events.length; i += 1) {
    const check = validateEvent(events[i]);
    if (!check.ok) {
      throw new Error(`${label}: generated invalid v2 event at index ${i} (seq=${events[i]?.seq}):\n- ${check.errors.join('\n- ')}`);
    }
  }
}

/**
 * Extract and parse the embedded `ab-report-data` JSON from a PG17 report HTML file
 * (or accept raw JSON text or an already-parsed object).
 *
 * @param {string | object} htmlOrJson
 */
export function extractAbReportData(htmlOrJson) {
  let data;
  if (typeof htmlOrJson === 'string') {
    const trimmed = htmlOrJson.trimStart();
    if (trimmed.startsWith('<')) {
      const match = htmlOrJson.match(
        /<script\s+id=["']ab-report-data["']\s+type=["']application\/json["']>([\s\S]*?)<\/script>/,
      );
      if (!match?.[1]) {
        throw new Error('extractAbReportData: missing <script id="ab-report-data" type="application/json"> block');
      }
      data = JSON.parse(match[1]);
    } else {
      data = JSON.parse(htmlOrJson);
    }
  } else if (htmlOrJson && typeof htmlOrJson === 'object') {
    data = htmlOrJson;
  } else {
    throw new TypeError('extractAbReportData: expected HTML string, JSON string, or parsed report object');
  }

  if (!Array.isArray(data?.runs) || data.runs.length === 0) {
    throw new Error('extractAbReportData: report payload must contain a non-empty "runs" array');
  }
  return data;
}

/**
 * Convert a single run entry from `ab-report-data` into a schema-valid v2 Event stream.
 *
 * @param {object} run
 * @param {object} [options]
 */
export function importPg17Run(run, options = {}) {
  if (!run || typeof run !== 'object' || !Array.isArray(run.timeline?.turns)) {
    throw new TypeError('importPg17Run: expected a run object with timeline.turns array');
  }

  const arm = String(run.arm ?? 'unknown');
  const label = String(run.label ?? arm);
  const model = String(run.model ?? options.defaultModel ?? 'deepseek/deepseek-flash');
  const sessionId = sanitizeSessionId(
    options.sessionId ?? `pg17-${arm}-${run.runId ?? label}`,
    `pg17-${arm}`,
  );
  const taskId = String(run.task ?? options.taskId ?? 'pg17-sysver').slice(0, 128);
  const includeToolCalls = options.includeToolCalls !== false;

  const timelineTurns = run.timeline.turns;
  const completedTurns = Number.isSafeInteger(run.turns) && run.turns >= 0
    ? Math.min(run.turns, timelineTurns.length)
    : timelineTurns.length;
  const isCutoffExit =
    Boolean(run.timedOut) ||
    run.piExitCode === 143 ||
    run.piExitCode === 137 ||
    run.exitReason === 'timeout' ||
    run.exitReason === 'signal_terminated';

  const events = [];
  const warnings = [];
  let seq = 0;
  let role = 'build';
  let phase = 'build-1';
  let reviewCount = 0;
  let repairCount = 0;
  let truncatedCount = 0;
  let unclosedCount = 0;
  const usage = pg17Usage(run);
  const unemittedTurnUsage = makeUsageAccumulator();

  // Turn 0 start event
  events.push({
    schema_version: SCHEMA_VERSIONS.EVENT,
    session_id: sessionId,
    phase,
    role,
    turn: 0,
    seq: seq++,
    type: 'start',
    model,
    call_id: null,
    start: {
      mode: arm === 'vanilla' ? 'off' : arm === 'shadow' ? 'silent' : 'active',
      task_id: taskId,
      parent_session_id: null,
      review_depth: 0,
    },
    observations: {
      elapsed_ms: 0,
      missing_observations: ['start_prompt_prefix', ...PG17_REPORT_MISSING_OBS],
    },
    incomplete_reason: 'Imported from historical PG17 ab-report-data preview (lacks full outputs and v2 adapter observations)',
  });

  for (let i = 0; i < timelineTurns.length; i += 1) {
    const t = timelineTurns[i];
    const turnNum = Number.isSafeInteger(t.turn) && t.turn >= 1 ? t.turn : i + 1;
    const calls = Array.isArray(t.toolCalls) ? t.toolCalls : [];
    const isTrailingUnclosedTurn =
      i >= completedTurns &&
      calls.length > 0 &&
      calls.every((c) => !c.resultPreview);

    let nextRole = null;
    const turnCallCount = Math.max(1, calls.length);
    const rawTurnUsage = usage.turns[i];
    if (!calls.length || isTrailingUnclosedTurn) addUsageDelta(unemittedTurnUsage, rawTurnUsage);

    for (let callIdx = 0; callIdx < calls.length; callIdx += 1) {
      const c = calls[callIdx];
      const toolName = String(c.name || 'tool').slice(0, 128);
      const callId = sanitizeCallId(c.id, `${sessionId}-t${turnNum}-c${callIdx}`);
      const argsPreview = String(c.argsPreview ?? '');
      const resultPreview = String(c.resultPreview ?? '');
      const argsTruncated = RE_TRUNCATED_PREVIEW.test(argsPreview);
      const resultTruncated = RE_TRUNCATED_PREVIEW.test(resultPreview);
      if (argsTruncated || resultTruncated) truncatedCount += 1;

      const path = extractPathFromPreview(toolName, argsPreview);
      const command = toolName === 'bash' ? boundString(argsPreview, MAX_COMMAND_CHARS).text : undefined;

      if (includeToolCalls || isTrailingUnclosedTurn) {
        const callEvent = {
          schema_version: SCHEMA_VERSIONS.EVENT,
          session_id: sessionId,
          phase,
          role,
          turn: turnNum,
          seq: seq++,
          type: 'tool_call',
          model,
          call_id: callId,
          tool: toolName,
          input: { args_preview: argsPreview },
          ...(path !== undefined ? { path } : {}),
          ...(command !== undefined ? { command } : {}),
          call_index: callIdx,
          turn_call_count: turnCallCount,
          observations: {
            missing_observations: [...PG17_REPORT_MISSING_OBS, ...(argsTruncated ? ['full_tool_arguments'] : [])],
          },
          ...(isTrailingUnclosedTurn
            ? { incomplete_reason: 'Unclosed tool call: run terminated mid-command before tool_result arrived' }
            : argsTruncated
              ? { incomplete_reason: 'Historical report preview truncated tool arguments' }
              : {}),
        };
        events.push(callEvent);
      }

      if (isTrailingUnclosedTurn) {
        unclosedCount += 1;
        continue;
      }

      const boundedResult = boundString(resultPreview, MAX_OUTPUT_EXCERPT_CHARS);
      const isTrunc = resultTruncated || boundedResult.truncated;
      const missingObs = [
        ...PG17_REPORT_MISSING_OBS,
        ...(isTrunc ? ['full_tool_output'] : []),
      ];

      const isLastCallInTurn = callIdx === calls.length - 1;
      const turnUsage = isLastCallInTurn ? rawTurnUsage : undefined;

      const resultEvent = {
        schema_version: SCHEMA_VERSIONS.EVENT,
        session_id: sessionId,
        phase,
        role,
        turn: turnNum,
        seq: seq++,
        type: 'tool_result',
        model,
        call_id: callId,
        tool: toolName,
        ...(path !== undefined ? { path } : {}),
        ...(command !== undefined ? { command } : {}),
        call_index: callIdx,
        turn_call_count: turnCallCount,
        is_error: Boolean(c.isError),
        exit_code: null,
        output_excerpt: boundedResult.text,
        output_bytes: Buffer.byteLength(boundedResult.text, 'utf8'),
        output_lines: countLines(boundedResult.text),
        truncated: isTrunc,
        observations: {
          missing_observations: missingObs,
        },
        ...(turnUsage ? { usage: turnUsage } : {}),
        ...(isTrunc ? { incomplete_reason: 'Historical report preview truncated tool output' } : {}),
      };
      events.push(resultEvent);

      if (toolName === 'modulator_complete_build' || toolName === 'modulator_complete_review') {
        const isReviewTool = toolName === 'modulator_complete_review';
        const verdict = isReviewTool ? parseReviewVerdictFromPreview(argsPreview, resultPreview) : undefined;
        events.push({
          schema_version: SCHEMA_VERSIONS.EVENT,
          session_id: sessionId,
          phase,
          role,
          turn: turnNum,
          seq: seq++,
          type: 'finish',
          model,
          call_id: null,
          finish_status: 'attempt',
          finish_kind: isReviewTool ? 'review_verdict' : 'completion_tool',
          ...(verdict ? { verdict } : {}),
          observations: {
            missing_observations: [...PG17_REPORT_MISSING_OBS],
          },
        });

        if (!c.isError && toolName === 'modulator_complete_build') {
          nextRole = 'review';
        } else if (!c.isError && toolName === 'modulator_complete_review') {
          nextRole = 'build';
        }
      }
    }

    if (nextRole && i + 1 < completedTurns) {
      role = nextRole;
      if (role === 'review') {
        reviewCount += 1;
        phase = `review-${reviewCount}`;
      } else {
        repairCount += 1;
        phase = `repair-${repairCount}`;
      }
    }
  }

  const finalTurn = timelineTurns.length > 0
    ? (Number.isSafeInteger(timelineTurns.at(-1).turn) ? timelineTurns.at(-1).turn : timelineTurns.length)
    : 0;
  const elapsedMs = toNonNegativeInt(run.wallMs);

  let terminalStatus = 'accepted';
  let terminalKind = 'completion_tool';
  let terminalReason;
  let terminalIncompleteReason;

  if (isCutoffExit) {
    terminalStatus = 'timeout';
    terminalKind = 'stop';
    terminalReason = `Wall-clock cutoff (exit ${run.piExitCode ?? 'timeout'}) after ${completedTurns} completed turns`;
    terminalIncompleteReason = `Historical PG17 run terminated mid-command (exit ${run.piExitCode ?? 'timeout'}) with ${unclosedCount} unclosed tool call(s)`;
    warnings.push(terminalIncompleteReason);
  } else if (run.piExitCode != null && run.piExitCode !== 0) {
    terminalStatus = 'cancelled';
    terminalKind = 'stop';
    terminalReason = `Process exited with code ${run.piExitCode}`;
    terminalIncompleteReason = `Historical run exited abnormally with code ${run.piExitCode}`;
    warnings.push(terminalIncompleteReason);
  }

  const terminalUsage = usage.total ?? (unemittedTurnUsage.seen ? unemittedTurnUsage.values : {});
  if (elapsedMs !== null) terminalUsage.elapsed_ms = elapsedMs;

  events.push({
    schema_version: SCHEMA_VERSIONS.EVENT,
    session_id: sessionId,
    phase,
    role,
    turn: finalTurn,
    seq: seq++,
    type: 'finish',
    model,
    call_id: null,
    finish_status: terminalStatus,
    finish_kind: terminalKind,
    ...(terminalReason ? { reason: terminalReason } : {}),
    observations: {
      ...(elapsedMs !== null ? { elapsed_ms: elapsedMs } : {}),
      missing_observations: [...PG17_REPORT_MISSING_OBS],
    },
    ...(Object.keys(terminalUsage).length ? { usage: terminalUsage } : {}),
    ...(terminalIncompleteReason ? { incomplete_reason: terminalIncompleteReason } : {}),
  });

  assertValidEvents(events, `importPg17Run(${label})`);

  return {
    session_id: sessionId,
    arm,
    label,
    model,
    task_id: taskId,
    events,
    metadata: {
      source_format: 'pg17-ab-report-data',
      completed_turns: completedTurns,
      timeline_turns: timelineTurns.length,
      excluded_trailing_turns: Math.max(0, timelineTurns.length - completedTurns),
      pi_exit_code: run.piExitCode ?? null,
      wall_ms: elapsedMs,
      cost_usd: toNonNegativeNumber(run.costUsd),
      pass: Boolean(run.pass),
      truncated_preview_count: truncatedCount,
      unclosed_tool_calls: unclosedCount,
      missing_observations: [...PG17_REPORT_MISSING_OBS],
    },
    warnings,
  };
}

/**
 * Import all runs from a PG17 `ab-report-data` HTML string, JSON string, or parsed object.
 *
 * @param {string | object} htmlOrJson
 * @param {object} [options]
 */
export function importPg17Report(htmlOrJson, options = {}) {
  const data = extractAbReportData(htmlOrJson);
  const runs = data.runs.map((run) => importPg17Run(run, options));
  const byArm = Object.create(null);
  let totalEvents = 0;
  for (const r of runs) {
    byArm[r.arm] = r;
    totalEvents += r.events.length;
  }
  return {
    source_format: 'pg17-ab-report-data',
    default_run_id: data.defaultRunId ?? null,
    runs,
    by_arm: byArm,
    total_events: totalEvents,
  };
}

/**
 * Convenience wrapper to read a PG17 report HTML/JSON file from disk and import it.
 */
export function importPg17ReportFile(filePath, options = {}) {
  const raw = readFileSync(filePath, 'utf8');
  return importPg17Report(raw, options);
}

/**
 * Import a full Pi `--mode json` JSONL transcript (`events.jsonl`) into a schema-valid v2 Event stream.
 *
 * @param {string | Iterable<object>} jsonlOrEvents
 * @param {object} [options]
 */
export function importPiJsonl(jsonlOrEvents, options = {}) {
  const rawItems = [];
  let malformedLines = 0;

  if (typeof jsonlOrEvents === 'string') {
    for (const line of jsonlOrEvents.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object') rawItems.push(parsed);
      } catch {
        malformedLines += 1;
      }
    }
  } else if (jsonlOrEvents && typeof jsonlOrEvents[Symbol.iterator] === 'function') {
    for (const item of jsonlOrEvents) {
      if (item && typeof item === 'object') rawItems.push(item);
    }
  } else {
    throw new TypeError('importPiJsonl: expected JSONL string or iterable of Pi event objects');
  }

  // First pass: detect model, start timestamp, and turn-0 custom facts without consulting wall clock.
  // Pi transcripts do not state a role or mode. Headless harness runs do.
  const harnessStart = rawItems.find((item) => item.type === 'harness_start');
  const harnessRun = harnessStart?.run;
  const harnessEnd = rawItems.at(-1)?.type === 'harness_end' ? rawItems.at(-1) : null;
  const harnessOutcome = harnessEnd?.result?.outcome;
  let detectedModel = options.model ?? (typeof harnessRun?.model === 'string' ? harnessRun.model.trim() : null);
  let firstTimestampMs = null;
  const startFacts = [];

  for (const item of rawItems) {
    const ts = parseTimestampMs(item.timestamp ?? item.message?.timestamp);
    if (ts !== null && (firstTimestampMs === null || ts < firstTimestampMs)) {
      firstTimestampMs = ts;
    }
    if (!detectedModel) {
      const m = item.model ?? item.message?.model ?? item.session?.model;
      if (typeof m === 'string' && m.trim()) detectedModel = m.trim();
    }
    const msg = item.type === 'message_end' ? item.message : null;
    const custom = msg?.role === 'custom'
      ? msg
      : item.type === 'entry_appended' && item.entry?.type === 'custom_message'
        ? item.entry
        : null;
    if (custom && ['modulator-env-facts', 'modulator-start-text', 'modulator-turn0'].includes(custom.customType)) {
      const txt = extractTextBlocks(custom.content).join('\n').trim();
      if (txt) startFacts.push(txt);
    }
  }

  const model = (detectedModel ?? 'unknown-model').slice(0, 200);
  const sessionId = sanitizeSessionId(options.sessionId ?? 'pi-jsonl-session', 'pi-jsonl-session');
  const taskId = options.taskId ? String(options.taskId).slice(0, 128) : undefined;
  const startMode = [options.mode, harnessRun?.mode].find((value) => ['active', 'silent', 'off'].includes(value)) ?? 'active';

  let role = [options.role, harnessRun?.role].find((value) => ['chat', 'build', 'review'].includes(value)) ?? 'build';
  let phase = options.phase ?? (role === 'chat' ? 'chat' : `${role}-1`);
  let reviewCount = role === 'review' ? 1 : 0;
  let repairCount = 0;

  const events = [];
  const warnings = [];
  let seq = 0;
  let turn = 1;
  let lastElapsedMs = null;
  let lastActivityTurn = 0;
  let activityMessages = 0;
  let completionKind = null;
  let truncatedCount = 0;
  let lastStopReason = null;
  const pendingCalls = new Map();
  let currentTurnCallCount = 1;
  let currentTurnCallIdx = 0;
  let currentTurnUsage = null;
  const totalUsageAcc = makeUsageAccumulator();
  const unemittedUsageAcc = makeUsageAccumulator();

  function flushPendingTurnUsage() {
    if (currentTurnUsage) {
      addUsageDelta(unemittedUsageAcc, currentTurnUsage);
      currentTurnUsage = null;
    }
  }

  function elapsedFrom(item) {
    const ms = parseTimestampMs(item?.timestamp ?? item?.message?.timestamp);
    if (ms === null || firstTimestampMs === null) return undefined;
    const rel = Math.max(0, Math.round(ms - firstTimestampMs));
    if (lastElapsedMs === null || rel > lastElapsedMs) lastElapsedMs = rel;
    return rel;
  }

  const startObs = {
    elapsed_ms: 0,
    missing_observations: [...PI_JSONL_MISSING_OBS],
    ...(startFacts.length > 0 ? { facts: { facts: startFacts.join('\n\n').slice(0, 16384) } } : {}),
  };

  events.push({
    schema_version: SCHEMA_VERSIONS.EVENT,
    session_id: sessionId,
    phase,
    role,
    turn: 0,
    seq: seq++,
    type: 'start',
    model,
    call_id: null,
    start: {
      mode: startMode,
      ...(taskId ? { task_id: taskId } : {}),
      parent_session_id: null,
      review_depth: 0,
    },
    observations: startObs,
    ...(firstTimestampMs !== null ? { timestamp: new Date(firstTimestampMs).toISOString() } : {}),
    ...(malformedLines > 0
      ? { incomplete_reason: `Pi JSONL transcript contained ${malformedLines} malformed/partial line(s)` }
      : {}),
  });

  let pendingRoleTransition = null;

  for (const item of rawItems) {
    if (item.type === 'turn_end') {
      flushPendingTurnUsage();
      turn += 1;
      currentTurnCallCount = 1;
      currentTurnCallIdx = 0;
      continue;
    }

    if (item.type !== 'message_end' || !item.message) continue;
    const msg = item.message;
    if (msg.role === 'assistant' || msg.role === 'toolResult') activityMessages += 1;
    const relMs = elapsedFrom(item);
    const tsIso = toRfc3339(item.timestamp ?? msg.timestamp);

    if (msg.role === 'assistant') {
      flushPendingTurnUsage();
      // A final turn_end does not establish that the next phase ever ran.
      if (pendingRoleTransition && turn > lastActivityTurn) {
        role = pendingRoleTransition;
        phase = role === 'review' ? `review-${++reviewCount}` : `repair-${++repairCount}`;
        pendingRoleTransition = null;
      }
      lastActivityTurn = turn;
      lastStopReason = msg.stopReason ?? null;
      const u = msg.usage ?? {};
      const usageObj = {
        input_tokens: toNonNegativeInt(u.input),
        output_tokens: toNonNegativeInt(u.output),
        cache_read_tokens: toNonNegativeInt(u.cacheRead),
        cache_write_tokens: toNonNegativeInt(u.cacheWrite),
        ...(relMs !== undefined ? { elapsed_ms: relMs } : {}),
        spend_usd: toNonNegativeNumber(u.cost?.total),
      };
      addUsageDelta(totalUsageAcc, usageObj);
      currentTurnUsage = usageObj;

      const content = Array.isArray(msg.content) ? msg.content : [];
      const calls = content.filter((b) => b && b.type === 'toolCall');
      completionKind = lastStopReason === 'stop' && calls.length === 0 ? 'reply' : null;
      currentTurnCallCount = Math.max(1, calls.length);
      currentTurnCallIdx = 0;

      for (let idx = 0; idx < calls.length; idx += 1) {
        const block = calls[idx];
        const toolName = String(block.name ?? 'tool').slice(0, 128);
        const callId = sanitizeCallId(block.id, `${sessionId}-t${turn}-c${idx}`);
        const args = block.arguments && typeof block.arguments === 'object' && !Array.isArray(block.arguments)
          ? structuredClone(block.arguments)
          : undefined;
        const path = typeof args?.path === 'string' ? args.path.slice(0, MAX_PATH_CHARS) : undefined;
        const command = toolName === 'bash' && typeof args?.command === 'string'
          ? boundString(args.command, MAX_COMMAND_CHARS).text
          : undefined;

        pendingCalls.set(callId, {
          call_id: callId,
          tool: toolName,
          path,
          command,
          call_index: idx,
          turn_call_count: currentTurnCallCount,
        });

        events.push({
          schema_version: SCHEMA_VERSIONS.EVENT,
          session_id: sessionId,
          phase,
          role,
          turn,
          seq: seq++,
          type: 'tool_call',
          model,
          call_id: callId,
          tool: toolName,
          ...(args ? { input: args } : {}),
          ...(path !== undefined ? { path } : {}),
          ...(command !== undefined ? { command } : {}),
          call_index: idx,
          turn_call_count: currentTurnCallCount,
          observations: {
            ...(relMs !== undefined ? { elapsed_ms: relMs } : {}),
            missing_observations: [...PI_JSONL_MISSING_OBS],
          },
          ...(tsIso ? { timestamp: tsIso } : {}),
        });
      }
      continue;
    }

    if (msg.role === 'toolResult') {
      lastActivityTurn = turn;
      const toolName = String(msg.toolName ?? 'tool').slice(0, 128);
      const rawCallId = typeof msg.toolCallId === 'string' && msg.toolCallId.trim()
        ? msg.toolCallId.trim()
        : null;
      let meta;
      if (rawCallId) {
        meta = pendingCalls.get(sanitizeCallId(rawCallId));
      } else {
        const candidates = [...pendingCalls.values()].filter((entry) => entry.tool === toolName);
        if (candidates.length === 1) meta = candidates[0];
      }
      if (meta) pendingCalls.delete(meta.call_id);

      const callId = meta?.call_id ?? sanitizeCallId(rawCallId, `${sessionId}-t${turn}-r${currentTurnCallIdx}`);
      const callIndex = meta?.call_index ?? currentTurnCallIdx;
      currentTurnCallIdx += 1;

      const fullText = extractTextBlocks(msg.content).join('\n\n');
      const bounded = boundString(fullText, MAX_OUTPUT_EXCERPT_CHARS);
      if (bounded.truncated) truncatedCount += 1;

      const missingObs = [
        ...PI_JSONL_MISSING_OBS,
        ...(bounded.truncated ? ['full_tool_output'] : []),
      ];

      const exitCode = Number.isSafeInteger(msg.details?.exitCode) ? msg.details.exitCode : null;

      const attachedTurnUsage = currentTurnUsage && pendingCalls.size === 0 ? currentTurnUsage : undefined;
      if (attachedTurnUsage) {
        currentTurnUsage = null;
      }

      events.push({
        schema_version: SCHEMA_VERSIONS.EVENT,
        session_id: sessionId,
        phase,
        role,
        turn,
        seq: seq++,
        type: 'tool_result',
        model,
        call_id: callId,
        tool: toolName,
        ...(meta?.path !== undefined ? { path: meta.path } : {}),
        ...(meta?.command !== undefined ? { command: meta.command } : {}),
        call_index: callIndex,
        turn_call_count: meta?.turn_call_count ?? currentTurnCallCount,
        is_error: Boolean(msg.isError),
        exit_code: exitCode,
        output_excerpt: bounded.text,
        output_bytes: Buffer.byteLength(fullText, 'utf8'),
        output_lines: countLines(fullText),
        truncated: bounded.truncated,
        observations: {
          ...(relMs !== undefined ? { elapsed_ms: relMs } : {}),
          missing_observations: missingObs,
        },
        ...(attachedTurnUsage ? { usage: attachedTurnUsage } : {}),
        ...(tsIso ? { timestamp: tsIso } : {}),
        ...(bounded.truncated ? { incomplete_reason: 'Tool output exceeded 65536 char excerpt limit and was truncated' } : {}),
      });

      if (toolName === 'modulator_complete_build' || toolName === 'modulator_complete_review') {
        const isReview = toolName === 'modulator_complete_review';
        const rawVerdict = msg.details?.verdict;
        const verdict = rawVerdict === 'pass' || rawVerdict === 'needs-fix' ? rawVerdict : undefined;
        let reviewResult;
        if (isReview && verdict) {
          const findings = Array.isArray(msg.details?.findings)
            ? msg.details.findings.map((f, idx) => ({
                id: typeof f?.id === 'string' && f.id.trim() ? f.id.slice(0, 128) : `F-${idx + 1}`,
                severity: ['blocking', 'minor', 'advisory'].includes(f?.severity) ? f.severity : 'blocking',
                summary: (String(f?.summary ?? f?.description ?? '').trim() || 'Review finding').slice(0, 4000),
                ...(typeof f?.path === 'string' && f.path ? { path: f.path.slice(0, MAX_PATH_CHARS) } : {}),
                ...(Number.isSafeInteger(f?.line) && f.line >= 1 ? { line: f.line } : {}),
              }))
            : [];
          reviewResult = {
            reviewer_session_id: `${sessionId}-review-${Math.max(1, reviewCount)}`.slice(0, 128),
            verdict,
            findings,
          };
        }

        events.push({
          schema_version: SCHEMA_VERSIONS.EVENT,
          session_id: sessionId,
          phase,
          role,
          turn,
          seq: seq++,
          type: 'finish',
          model,
          call_id: null,
          finish_status: 'attempt',
          finish_kind: isReview ? 'review_verdict' : 'completion_tool',
          ...(verdict ? { verdict } : {}),
          ...(reviewResult ? { review_result: reviewResult } : {}),
          observations: {
            ...(relMs !== undefined ? { elapsed_ms: relMs } : {}),
            missing_observations: [...PI_JSONL_MISSING_OBS],
          },
          ...(tsIso ? { timestamp: tsIso } : {}),
        });

        if (!msg.isError && msg.details?.ok === true) {
          completionKind = isReview ? 'review_verdict' : 'completion_tool';
          if (toolName === 'modulator_complete_build') pendingRoleTransition = 'review';
          if (toolName === 'modulator_complete_review') pendingRoleTransition = 'build';
        }
      }
    }
  }

  flushPendingTurnUsage();

  const totalUsage = { ...totalUsageAcc.values };
  const unclosedCount = pendingCalls.size;
  const elapsedMs = options.wallMs != null ? toNonNegativeInt(options.wallMs) : lastElapsedMs;
  const isTimeout = Boolean(options.timedOut) || options.exitCode === 143 || options.exitCode === 137;
  const failedStop = ['aborted', 'error', 'length'].includes(lastStopReason);
  const reviewExit = harnessOutcome === 'needs-fix' && options.exitCode === 1;
  const isCancelled = Boolean(options.cancelled) || failedStop ||
    (options.exitCode != null && options.exitCode !== 0 && !isTimeout && !reviewExit);

  // The headless harness states its outcome. Its last reply alone can be a
  // finish that was refused, so only a completed run counts as accepted.
  const harnessIncomplete = (harnessStart || harnessEnd) && !['finished', 'pass', 'needs-fix'].includes(harnessOutcome);
  let terminalStatus = completionKind && !unclosedCount && !harnessIncomplete ? 'accepted' : null;
  let terminalKind = completionKind;
  let terminalReason;
  const incompleteNotes = [];

  if (isTimeout) {
    terminalStatus = 'timeout';
    terminalKind = 'stop';
    terminalReason = `Session timed out (exit ${options.exitCode ?? 'timeout'})`;
    incompleteNotes.push(terminalReason);
  } else if (isCancelled) {
    terminalStatus = 'cancelled';
    terminalKind = 'stop';
    terminalReason = failedStop ? `Assistant stopped before completion (${lastStopReason})` :
      options.cancelled ? 'Session cancelled' : `Session ended with exit code ${options.exitCode}`;
    incompleteNotes.push(terminalReason);
  }
  if (harnessIncomplete) incompleteNotes.push(harnessOutcome
    ? `Harness run ended as "${harnessOutcome}"` : 'Harness log has no terminal result');
  if (!terminalStatus) incompleteNotes.push('Pi transcript ended without a confirmed finish');
  if (unclosedCount > 0) {
    incompleteNotes.push(`${unclosedCount} unclosed tool call(s) at end of transcript`);
  }
  if (malformedLines > 0) {
    incompleteNotes.push(`${malformedLines} malformed JSONL line(s) skipped`);
  }
  if (incompleteNotes.length > 0) {
    warnings.push(...incompleteNotes);
  }

  if (!terminalStatus) {
    // An interrupted transcript has no finish to carry the remaining deltas.
    // Keep the gap and account for usage on the last observed event instead.
    const last = events.at(-1);
    if (unemittedUsageAcc.seen) {
      addUsageDelta(unemittedUsageAcc, last.usage);
      last.usage = unemittedUsageAcc.values;
    }
    if (elapsedMs !== null) last.usage = { ...last.usage, elapsed_ms: elapsedMs };
    last.incomplete_reason = [last.incomplete_reason, ...incompleteNotes].filter(Boolean).join('; ').slice(0, 500);
  } else {
    const terminalUsage = unemittedUsageAcc.seen
      ? { ...unemittedUsageAcc.values, elapsed_ms: elapsedMs }
      : elapsedMs !== null
        ? { elapsed_ms: elapsedMs }
        : undefined;
    events.push({
      schema_version: SCHEMA_VERSIONS.EVENT,
      session_id: sessionId,
      phase,
      role,
      turn: lastActivityTurn,
      seq: seq++,
      type: 'finish',
      model,
      call_id: null,
      finish_status: terminalStatus,
      finish_kind: terminalKind,
      ...(terminalReason ? { reason: terminalReason } : {}),
      observations: {
        ...(elapsedMs !== null ? { elapsed_ms: elapsedMs } : {}),
        missing_observations: [...PI_JSONL_MISSING_OBS],
      },
      ...(terminalUsage ? { usage: terminalUsage } : {}),
      ...(incompleteNotes.length > 0 ? { incomplete_reason: incompleteNotes.join('; ').slice(0, 500) } : {}),
    });
  }

  assertValidEvents(events, `importPiJsonl(${sessionId})`);

  return {
    session_id: sessionId,
    model,
    events,
    metadata: {
      source_format: 'pi-events-jsonl',
      raw_event_count: rawItems.length,
      activity_messages: activityMessages,
      malformed_lines: malformedLines,
      unclosed_tool_calls: unclosedCount,
      truncated_outputs: truncatedCount,
      last_stop_reason: lastStopReason,
      elapsed_ms: elapsedMs,
      usage: totalUsage,
      missing_observations: [...PI_JSONL_MISSING_OBS],
    },
    warnings,
  };
}

/**
 * Convenience wrapper to read a Pi `events.jsonl` transcript from disk and import it.
 */
export function importPiJsonlFile(filePath, options = {}) {
  const raw = readFileSync(filePath, 'utf8');
  return importPiJsonl(raw, options);
}
