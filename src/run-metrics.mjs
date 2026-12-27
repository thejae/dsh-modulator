// Parses `pi --mode json` JSONL event streams (or in-memory Pi session event arrays)
// into structured run metrics: turns, tool calls, tokens, cache hit share, cost,
// modulator intervention vs artifact counts, injected byte breakdowns, and
// build/review task-contract completion status.

export const INJECTED_BYTES_DEFINITION = Object.freeze({
  summary:
    'UTF-8 byte length of modulator guidance text captured in Pi JSONL events (and/or v2 InterventionRecord streams), split into startInjectedBytes and midSessionInjectedBytes.',
  startInjectedBytes:
    'Staged upfront guidance, session-start custom messages recorded in JSONL (modulator-env-facts, modulator-start-text, modulator-turn0) or v2 start_prefix deliveries. Static systemPromptOptions.sections not emitted into Pi JSONL are not included unless logged in JSONL or v2 InterventionRecords.',
  midSessionInjectedBytes:
    'Mid-session messages delivered during turns: appended tool-result notes, blocked tool_call refusal messages, completion-gate refusal messages, modulator-turn-tail messages, and deduplicated modulator-settle nudges.',
  excludedFromInjectedBytes:
    'Shadow/silent would_have_fired telemetry, zero-byte input rewrites and checkpoints, and artifact records (modulator_artifact / artifact_recorded / artifact_invalid / record_artifact).',
  interventionActionsVsArtifacts:
    'acted / interventionCount counts only behavioral interventions and gates; artifactRecords / artifactRecordCount counts modulator_artifact storage events separately.',
  cacheHitShare:
    'cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens), or null when total prompt tokens are 0.',
});

export function textBlocks(content) {
  if (typeof content === 'string') return content ? [content] : [];
  if (!Array.isArray(content)) return content == null ? [] : [String(content)];
  return content
    .filter(b => b && b.type === 'text')
    .map(b => String(b.text ?? ''));
}

export function isShadowAction(action) {
  return action === 'would_have_fired' || action === 'would have fired';
}

export function isArtifactAction(action, ruleId = null) {
  return (
    action === 'artifact_recorded'
    || action === 'artifact_invalid'
    || action === 'record_artifact'
    || ruleId === 'modulator_artifact'
  );
}

export function isNonNoteAction(action, ruleId = null) {
  return (
    isShadowAction(action)
    || isArtifactAction(action, ruleId)
    || action === 'normalize_overlapping_edits'
    || action === 'widen_small_reads'
    || action === 'fold_edits'
    || action === 'normalize_input'
    || action === 'rewrite_input'
    || action === 'checkpoint'
  );
}

export function inferBlockedRuleId(firstText) {
  if (!firstText) return null;
  if (firstText.startsWith('[safety] Refused broad recursive traversal')) {
    return 'broad_traversal_guard';
  }
  if (
    firstText.startsWith('[junior-protocol pre-edit matrix]')
    || firstText.startsWith('[junior-protocol pre-edit gate]')
  ) {
    return 'structured_junior_protocol';
  }
  return null;
}

export function computeCacheHitShare({
  inputTokens = 0,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
} = {}) {
  const input = Math.max(0, Number(inputTokens) || 0);
  const cacheRead = Math.max(0, Number(cacheReadTokens) || 0);
  const cacheWrite = Math.max(0, Number(cacheWriteTokens) || 0);
  const denom = input + cacheRead + cacheWrite;
  if (denom <= 0) return null;
  return Math.round((cacheRead / denom) * 10000) / 10000;
}

export function sumCounterMap(map) {
  if (!map || typeof map !== 'object') return 0;
  let total = 0;
  for (const val of Object.values(map)) {
    const n = Number(val);
    if (Number.isFinite(n) && n > 0) total += n;
  }
  return total;
}

/**
 * Separate modulator artifact storage records (e.g. `modulator_artifact`) from
 * behavioral intervention actions (`acted`), handling both reconciled and legacy
 * v0.1 `result.json` payloads.
 */
export function splitActedAndArtifacts(rawActed = {}, rawArtifacts = null) {
  const acted = {};
  const artifactRecords = {};

  if (rawArtifacts && typeof rawArtifacts === 'object') {
    for (const [key, val] of Object.entries(rawArtifacts)) {
      const n = Number(val);
      if (Number.isFinite(n) && n > 0) {
        artifactRecords[key] = (artifactRecords[key] ?? 0) + n;
      }
    }
  }

  if (rawActed && typeof rawActed === 'object') {
    for (const [key, val] of Object.entries(rawActed)) {
      const n = Number(val);
      if (!Number.isFinite(n) || n <= 0) continue;
      if (isArtifactAction(key, key)) {
        if (!rawArtifacts || !(key in rawArtifacts)) {
          artifactRecords[key] = (artifactRecords[key] ?? 0) + n;
        }
      } else {
        acted[key] = (acted[key] ?? 0) + n;
      }
    }
  }

  return {
    acted,
    artifactRecords,
    interventionCount: sumCounterMap(acted),
    artifactRecordCount: sumCounterMap(artifactRecords),
  };
}

// The extension appends one trailing text block per nudge. Other blocks belong to
// the tool itself, even when an input rewrite or shadow event was also recorded.
function toolInterventions(msg) {
  const toolName = String(msg.toolName ?? 'tool');
  const events = msg.details?.modulator;
  if (!Array.isArray(events) || !events.length) {
    // v2 completion-tool refusal details: { ok: false, refused: true, ruleIds: [...] }
    if (msg.isError && msg.details?.refused === true && Array.isArray(msg.details?.ruleIds) && msg.details.ruleIds.length > 0) {
      const fullText = textBlocks(msg.content).join('\n\n');
      return msg.details.ruleIds
        .filter(id => typeof id === 'string' && id.trim())
        .map((ruleId, idx) => ({
          ruleId,
          primitive: ruleId,
          action: 'refuse_completion',
          toolName,
          // Attribute refusal text bytes once on the first rule to avoid double-counting combined refusals.
          text: idx === 0 ? fullText : '',
        }));
    }
    if (!msg.isError) return [];
    const text = textBlocks(msg.content)[0] ?? '';
    const ruleId = inferBlockedRuleId(text);
    return ruleId ? [{ ruleId, primitive: ruleId, action: 'block', toolName, text }] : [];
  }
  const blocks = textBlocks(msg.content);
  const refusal = msg.isError && ['modulator_complete_build', 'modulator_complete_review'].includes(toolName);
  const entries = events.filter(e => e?.ruleId || e?.id).map(e => ({
    ruleId: String(e.ruleId ?? e.id),
    primitive: e.primitive ? String(e.primitive) : null,
    action: String(e.action ?? 'nudge'),
    toolName,
    text: '',
  }));
  const notes = entries.filter(e => !isNonNoteAction(e.action, e.ruleId));
  const gate = notes.find(e => e.action === 'refuse_completion') ?? (refusal ? notes[0] : null);
  if (gate) {
    gate.text = blocks.join('\n\n');
  } else {
    const appended = blocks.slice(Math.max(1, blocks.length - notes.length));
    for (const [index, text] of appended.entries()) notes[index].text = text;
  }
  return entries;
}

const START_RULES = new Map([
  ['modulator-env-facts', 'env_fact_sheet'],
  ['modulator-start-text', 'start_text'],
  ['modulator-turn0', 'turn0_rule'],
]);

/**
 * Aggregate metrics from an iterable of parsed Pi JSONL event objects.
 *
 * @param {Iterable<object>} events
 */
export function metricsFromEvents(events, { onEvent, onIntervention } = {}) {
  const m = {
    turns: 0,
    singleCallTurns: 0,
    toolCalls: 0,
    errors: 0,
    lastStopReason: null,
    lastErrorMessage: null,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheHitShare: null,
    costUsd: 0,
    acted: {},
    interventionCount: 0,
    artifactRecords: {},
    artifactRecordCount: 0,
    wouldHaveFired: {},
    injectedBytes: 0,
    startInjectedBytes: 0,
    midSessionInjectedBytes: 0,
    injectedMessages: 0,
    startMessages: 0,
    midSessionMessages: 0,
    reviewVerdict: null,
    reviewFindingsCount: 0,
    buildCompleted: false,
  };

  const add = (map, id) => {
    if (!id) return;
    map[id] = (map[id] ?? 0) + 1;
  };

  function record({ ruleId, primitive = ruleId, action, toolName = null, text }, start = false) {
    const shadow = isShadowAction(action);
    const isArtifact = !shadow && isArtifactAction(action, ruleId);
    const phase = shadow ? 'shadow' : isArtifact ? 'artifact' : start ? 'start' : 'mid_session';
    add(shadow ? m.wouldHaveFired : isArtifact ? m.artifactRecords : m.acted, ruleId);
    const bytes = Buffer.byteLength(text, 'utf8');
    m.injectedBytes += bytes;
    if (bytes) {
      m.injectedMessages += 1;
      if (start) {
        m.startInjectedBytes += bytes;
        m.startMessages += 1;
      } else {
        m.midSessionInjectedBytes += bytes;
        m.midSessionMessages += 1;
      }
    }
    onIntervention?.({ ruleId, primitive, action, phase, shadow, isArtifact, toolName, bytes, text });
  }

  const seenSettleTextsInTurn = new Set();
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    onEvent?.(event);
    if (event.type === 'turn_end') {
      m.turns += 1;
      seenSettleTextsInTurn.clear();
      continue;
    }
    const msg = event.type === 'message_end' ? event.message : null;
    const custom = msg?.role === 'custom' ? msg
      : event.type === 'entry_appended' && event.entry?.type === 'custom_message' ? event.entry : null;
    if (custom?.customType === 'modulator-settle') {
      const text = textBlocks(custom.content).join('\n\n');
      if (!seenSettleTextsInTurn.has(text)) {
        seenSettleTextsInTurn.add(text);
        record({ ruleId: 'before_settle_contract', action: 'settle_nudge', text });
      }
    }
    if (custom?.customType === 'modulator-turn-tail') {
      const text = textBlocks(custom.content).join('\n\n');
      const key = `turn-tail:${text}`;
      if (text && !seenSettleTextsInTurn.has(key)) {
        seenSettleTextsInTurn.add(key);
        record({ ruleId: 'turn_tail_message', action: 'tell', text });
      }
    }
    if (!msg) continue;
    if (msg.role === 'custom' && START_RULES.has(msg.customType)) {
      record({ ruleId: START_RULES.get(msg.customType), action: 'inject', text: textBlocks(msg.content).join('\n\n') }, true);
    }

    if (msg.role === 'assistant') {
      const content = Array.isArray(msg.content) ? msg.content : [];
      const calls = content.filter(b => b?.type === 'toolCall').length;
      m.toolCalls += calls;
      if (calls === 1) m.singleCallTurns += 1;
      if (typeof msg.stopReason === 'string' && msg.stopReason) {
        m.lastStopReason = msg.stopReason;
      }
      if (msg.stopReason === 'error') {
        m.errors += 1;
        if (typeof msg.errorMessage === 'string' && msg.errorMessage) {
          m.lastErrorMessage = msg.errorMessage;
        }
      }
      const u = msg.usage ?? {};
      m.inputTokens += Number(u.input ?? 0);
      m.outputTokens += Number(u.output ?? 0);
      m.cacheReadTokens += Number(u.cacheRead ?? 0);
      m.cacheWriteTokens += Number(u.cacheWrite ?? 0);
      if (!Number.isFinite(u.cost?.total) || u.cost.total < 0) m.costIncomplete = true;
      else m.costUsd += u.cost.total;
      continue;
    }

    if (msg.role === 'toolResult') {
      for (const entry of toolInterventions(msg)) record(entry);
      const { toolName, isError, details } = msg;
      if (toolName === 'modulator_complete_build' && !isError && details?.ok === true) {
        m.buildCompleted = true;
      }
      if (toolName === 'modulator_complete_review' && !isError && details?.ok === true) {
        if (typeof details.verdict === 'string' && details.verdict) {
          m.reviewVerdict = details.verdict;
        }
        if (Array.isArray(details.findings)) {
          m.reviewFindingsCount = details.findings.length;
        }
      }
    }
  }

  m.costUsd = Math.round(m.costUsd * 1e6) / 1e6;
  m.cacheHitShare = computeCacheHitShare(m);
  m.interventionCount = sumCounterMap(m.acted);
  m.artifactRecordCount = sumCounterMap(m.artifactRecords);
  return m;
}

export function* parseJsonl(jsonl) {
  for (const line of String(jsonl ?? '').split('\n')) {
    if (!line.trim()) continue;
    try {
      yield JSON.parse(line);
    } catch {
      // Ignore partial or non-JSON diagnostic lines.
    }
  }
}

export function metricsFromJsonl(jsonl, options) {
  return metricsFromEvents(parseJsonl(jsonl), options);
}

/**
 * Deduplicate v2 InterventionRecord snapshots so only the latest snapshot per
 * `(session_id, record_id)` is counted.
 */
export function latestV2Records(records) {
  const byKey = new Map();
  let seq = 0;
  for (const record of records ?? []) {
    if (!record || typeof record !== 'object' || !record.opportunity?.rule_id) continue;
    const key = `${record.session_id ?? ''}\0${record.record_id ?? `idx-${seq++}`}`;
    byKey.set(key, record);
  }
  return [...byKey.values()];
}

/**
 * Parse v2 InterventionRecord JSONL text into deduplicated record objects.
 */
export function parseV2RecordsJsonl(jsonl) {
  const out = [];
  for (const item of parseJsonl(jsonl)) {
    if (item && typeof item === 'object' && item.schema_version === 'pathguided-modulator-record/v2') {
      out.push(item);
    }
  }
  return latestV2Records(out);
}

/**
 * Summarize an iterable of v2 InterventionRecord objects into run-level metrics
 * (opportunities, selected, suppressed, delivered/proposed/failed, acted vs silent
 * wouldHaveFired maps, start vs mid-session injected bytes, and response breakdown).
 */
export function summarizeV2Records(records) {
  const latest = latestV2Records(records);
  const acted = {};
  const wouldHaveFired = {};
  const suppressionsByReason = {};
  const responses = {};
  let opportunities = 0;
  let selected = 0;
  let suppressed = 0;
  let proposed = 0;
  let delivered = 0;
  let failed = 0;
  let notAttempted = 0;
  let injectedBytes = 0;
  let startInjectedBytes = 0;
  let midSessionInjectedBytes = 0;
  let injectedMessages = 0;
  let startMessages = 0;
  let midSessionMessages = 0;

  for (const rec of latest) {
    opportunities += 1;
    const ruleId = rec.opportunity?.rule_id;
    const decisionStatus = rec.decision?.status;
    if (decisionStatus === 'selected') {
      selected += 1;
    } else if (decisionStatus === 'suppressed') {
      suppressed += 1;
      const reason = rec.decision?.suppression_reason;
      if (reason) suppressionsByReason[reason] = (suppressionsByReason[reason] ?? 0) + 1;
    }

    const deliveryStatus = rec.delivery?.status;
    if (deliveryStatus === 'proposed') proposed += 1;
    else if (deliveryStatus === 'delivered') delivered += 1;
    else if (deliveryStatus === 'failed') failed += 1;
    else if (deliveryStatus === 'not_attempted') notAttempted += 1;

    const respStatus = rec.response?.status;
    if (respStatus) responses[respStatus] = (responses[respStatus] ?? 0) + 1;

    if (ruleId) {
      if (rec.mode === 'silent' && decisionStatus === 'selected') {
        wouldHaveFired[ruleId] = (wouldHaveFired[ruleId] ?? 0) + 1;
      } else if (rec.mode === 'active' && deliveryStatus === 'delivered') {
        acted[ruleId] = (acted[ruleId] ?? 0) + 1;
      }
    }

    const bytes = Number(rec.delivery?.injected_bytes ?? 0);
    if (bytes > 0) {
      const isStart = rec.delivery?.prompt_position === 'start_prefix'
        || (rec.delivery?.prompt_position == null && rec.opportunity?.event_type === 'start');
      injectedBytes += bytes;
      injectedMessages += 1;
      if (isStart) {
        startInjectedBytes += bytes;
        startMessages += 1;
      } else {
        midSessionInjectedBytes += bytes;
        midSessionMessages += 1;
      }
    }
  }

  return {
    recordCount: latest.length,
    opportunities,
    selected,
    suppressed,
    proposed,
    delivered,
    failed,
    notAttempted,
    suppressionsByReason,
    responses,
    acted,
    interventionCount: sumCounterMap(acted),
    wouldHaveFired,
    injectedBytes,
    startInjectedBytes,
    midSessionInjectedBytes,
    injectedMessages,
    startMessages,
    midSessionMessages,
  };
}

export function classifyExitReason({
  code = 0,
  signal = null,
  timedOut = false,
  lastStopReason = null,
} = {}) {
  if (timedOut) return 'timeout';
  if (signal || code === 143 || code === 137) {
    return 'signal_terminated';
  }
  if (code != null && code !== 0) return 'nonzero_exit';
  if (lastStopReason === 'error') return 'api_error';
  if (lastStopReason === 'aborted' || lastStopReason === 'length') return lastStopReason;
  return 'completed';
}

// Historical records included raw command excerpts and host paths. Project
// only known categories into summaries, even when an input record is untrusted.
const AUDIT_TOOLS = new Set(['read', 'write', 'edit', 'bash', 'ls', 'find', 'grep']);
const AUDIT_REASONS = new Set([
  'original_spec_parent', 'check_dir', 'task_dir', 'out_dir', 'sandbox_deny_read', 'candidate_pack', 'upfront_guidance',
  'bundled_packs', 'forbidden_path',
]);
const AUDIT_PROBLEMS = new Set([
  'missing_events', 'unreadable_events', 'empty_events', 'malformed_event', 'missing_arguments', 'staged_spec_changed',
]);

export function normalizeContaminationAudit(audit) {
  if (audit == null) return null;
  const suspiciousCalls = Array.isArray(audit.suspiciousCalls) ? audit.suspiciousCalls.map(call => {
    const reason = typeof call?.reason === 'string' && /^references (\w+)(?: |$)/.exec(call.reason)?.[1];
    return {
      tool: AUDIT_TOOLS.has(call?.tool) ? call.tool : 'tool',
      reason: 'references ' + (AUDIT_REASONS.has(reason) ? reason : 'forbidden_path'),
    };
  }) : [];
  const problems = Array.isArray(audit.problems)
    ? audit.problems.map(p => AUDIT_PROBLEMS.has(p) ? p : 'invalid_audit')
    : [];
  const validCount = Number.isSafeInteger(audit.checkedCalls) && audit.checkedCalls >= 0;
  if (!validCount || !Array.isArray(audit.suspiciousCalls) ||
      (audit.problems != null && !Array.isArray(audit.problems)) || typeof audit.clean !== 'boolean') {
    problems.push('invalid_audit');
  }
  return {
    clean: audit.clean === true && !problems.length && !suspiciousCalls.length,
    checkedCalls: validCount ? audit.checkedCalls : 0,
    suspiciousCalls,
    ...(problems.length ? { problems: [...new Set(problems)] } : {}),
  };
}

// Both the summary and the timeline must use the same source of truth. Older
// runs may have no log, or may record artifacts only in the legacy acted map.
export function reconcileRunMetrics(result, events, v2Records = null) {
  const v2 = Array.isArray(v2Records) && v2Records.length > 0 ? summarizeV2Records(v2Records) : null;
  const legacy = splitActedAndArtifacts(result.acted, result.artifactRecords);
  const rawActedSource = v2 && sumCounterMap(v2.acted) > 0
    ? v2.acted
    : (events?.acted ?? legacy.acted);
  const split = splitActedAndArtifacts(
    rawActedSource,
    events?.artifactRecordCount ? events.artifactRecords : legacy.artifactRecords,
  );
  const normalized = { ...result, ...split };
  // Pi can emit only a subset of the actions (e.g. a completion refusal).
  // The record stream covers the entire activation, including prefix delivery.
  const source = v2 ?? events;
  const upfront = Number(result.upfrontGuidanceBytes ?? 0);
  for (const field of [
    'injectedBytes', 'startInjectedBytes', 'midSessionInjectedBytes',
    'injectedMessages', 'startMessages', 'midSessionMessages',
  ]) {
    normalized[field] = Number(source?.[field] ?? result[field] ?? 0);
    if (upfront > 0 && !field.startsWith('midSession') && (source || !result.upfrontIncluded)) {
      normalized[field] += field.endsWith('Bytes') ? upfront : 1;
    }
  }
  if (upfront > 0) normalized.upfrontIncluded = true;
  const hasV2Shadow = Boolean(v2 && sumCounterMap(v2.wouldHaveFired) > 0);
  normalized.wouldHaveFired = hasV2Shadow
    ? v2.wouldHaveFired
    : (events?.wouldHaveFired ?? result.wouldHaveFired ?? {});
  if (v2) {
    normalized.v2Summary = {
      recordCount: v2.recordCount,
      opportunities: v2.opportunities,
      selected: v2.selected,
      suppressed: v2.suppressed,
      proposed: v2.proposed,
      delivered: v2.delivered,
      failed: v2.failed,
      suppressionsByReason: v2.suppressionsByReason,
      responses: v2.responses,
    };
  }
  normalized.timedOut = Boolean(result.timedOut);
  normalized.infraError = !normalized.timedOut && Boolean(result.unrecoveredInfraError ?? result.infraError);
  normalized.exitReason = result.exitReason ?? classifyExitReason({
    code: result.piExitCode, signal: result.piSignal,
    timedOut: normalized.timedOut, lastStopReason: result.lastStopReason,
  });
  if (result.contaminationAudit != null) {
    normalized.contaminationAudit = normalizeContaminationAudit(result.contaminationAudit);
    if (!normalized.contaminationAudit.clean) normalized.pass = false;
  }
  if (normalized.timedOut || normalized.infraError || normalized.exitReason !== 'completed' || result.workflowComplete === false || result.withinBudget === false) {
    normalized.pass = false;
  }
  if (result.cacheHitShare === undefined) normalized.cacheHitShare = computeCacheHitShare(result);
  return normalized;
}

// Only project phase metrics and outcome fields into shareable summaries.
export function normalizePhases(rawPhases) {
  if (!rawPhases || typeof rawPhases !== 'object') return null;
  const out = {};
  for (const stage of ['build', 'review', 'repair']) {
    const p = rawPhases[stage];
    if (!p || typeof p !== 'object') continue;
    const inputTokens = Number(p.inputTokens ?? 0);
    const outputTokens = Number(p.outputTokens ?? 0);
    const cacheReadTokens = Number(p.cacheReadTokens ?? 0);
    const cacheWriteTokens = Number(p.cacheWriteTokens ?? 0);
    out[stage] = {
      wallMs: Number(p.wallMs ?? 0),
      budgetMs: p.budgetMs != null ? Number(p.budgetMs) : null,
      turns: Number(p.turns ?? 0),
      toolCalls: Number(p.toolCalls ?? 0),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      cacheHitShare: p.cacheHitShare !== undefined
        ? p.cacheHitShare
        : computeCacheHitShare({ inputTokens, cacheReadTokens, cacheWriteTokens }),
      costUsd: Number(p.costUsd ?? 0),
      injectedBytes: Number(p.injectedBytes ?? 0),
      startInjectedBytes: Number(p.startInjectedBytes ?? 0),
      midSessionInjectedBytes: Number(p.midSessionInjectedBytes ?? 0),
      exitCode: p.exitCode ?? null,
      signal: p.signal ?? null,
      timedOut: Boolean(p.timedOut),
      exitReason: p.exitReason ?? (p.skipped ? 'skipped' : p.timedOut ? 'timeout' : 'completed'),
      skipped: Boolean(p.skipped),
      skippedReason: p.skippedReason ?? null,
    };
  }
  return Object.keys(out).length > 0 ? out : null;
}
