// Per-Rule & Pack-Level Measurement Scorecard for Pi Modulator v2.
// Computes funnel metrics from v2 InterventionRecord streams:
// opportunities, suppressions by exact SUPPRESSION_REASONS, proposed vs delivered vs failed,
// response breakdown (within_window, late_pass, miss, incomplete, unknown, unmeasured, none),
// injected bytes (start vs mid-session), cache hit share, tokens, elapsed time,
// direct action spend, and deduplicated total session spend.
// Renders structured JSON, plain-English Markdown tables, and aligned CLI text tables.

import {
  INCOMPLETE_TRACE_REASONS,
  RECORD_MODES,
  RESPONSE_STATUSES,
  SUPPRESSION_REASONS,
  validateRecord,
} from '../contracts/index.mjs';
import { computeCacheHitShare, roundTo } from './stats.mjs';
import { latestRecords } from './records.mjs';

function makeSuppressionMap() {
  const map = Object.create(null);
  for (const reason of SUPPRESSION_REASONS) map[reason] = 0;
  return map;
}

function makeResponseMap() {
  const map = Object.create(null);
  for (const status of RESPONSE_STATUSES) map[status] = 0;
  return map;
}

function makeModeMap() {
  const map = Object.create(null);
  for (const mode of RECORD_MODES) map[mode] = 0;
  return map;
}

function makeIncompleteReasonMap() {
  const map = Object.create(null);
  for (const reason of INCOMPLETE_TRACE_REASONS) map[reason] = 0;
  return map;
}

function isStartRecord(record) {
  if (record.delivery?.prompt_position === 'start_prefix') return true;
  if (record.delivery?.prompt_position != null) return false;
  return record.opportunity?.event_type === 'start';
}

function createBucketAccumulator(meta = {}) {
  return {
    meta,
    opportunities: 0,
    selected: 0,
    suppressed: 0,
    suppressions_by_reason: makeSuppressionMap(),
    delivery: {
      proposed: 0,
      delivered: 0,
      failed: 0,
      not_attempted: 0,
      failure_reasons: Object.create(null),
    },
    obligations_armed: 0,
    finish_gates_cleared: 0,
    responses: makeResponseMap(),
    turns_after_delivery_sum: 0,
    turns_after_delivery_count: 0,
    injected_bytes: {
      total: 0,
      start: 0,
      mid_session: 0,
      proposed_total: 0,
      proposed_start: 0,
      proposed_mid_session: 0,
    },
    direct: [],
    sessions_seen: new Set(),
    modes: makeModeMap(),
    action_types: new Set(),
    trace: {
      incomplete_records: 0,
      redacted_records: 0,
      unreplayable_records: 0,
      incomplete_reasons: makeIncompleteReasonMap(),
    },
  };
}

function shouldReplaceSessionTotal(prev, seq, totalBlock) {
  if (!prev) return true;
  if (seq > prev.seq) return true;
  if (seq < prev.seq) return false;
  const prevSpend = prev.total.spend_usd ?? -1;
  const nextSpend = totalBlock.spend_usd ?? -1;
  if (nextSpend !== prevSpend) return nextSpend > prevSpend;
  const prevElapsed = prev.total.elapsed_ms ?? -1;
  const nextElapsed = totalBlock.elapsed_ms ?? -1;
  return nextElapsed > prevElapsed;
}

function addRecordToBucket(acc, record) {
  acc.opportunities += 1;
  acc.sessions_seen.add(record.session_id);
  if (record.mode in acc.modes) acc.modes[record.mode] += 1;
  if (record.opportunity?.action_type) acc.action_types.add(record.opportunity.action_type);

  if (record.opportunity?.obligation_armed === true) {
    acc.obligations_armed += 1;
  }

  if (record.decision.status === 'selected') {
    acc.selected += 1;
  } else {
    acc.suppressed += 1;
    const reason = record.decision.suppression_reason;
    if (reason && reason in acc.suppressions_by_reason) {
      acc.suppressions_by_reason[reason] += 1;
    }
  }

  const dStatus = record.delivery.status;
  if (dStatus in acc.delivery) {
    acc.delivery[dStatus] += 1;
  }
  if (dStatus === 'failed' && record.delivery.failure_reason) {
    const fr = record.delivery.failure_reason;
    acc.delivery.failure_reasons[fr] = (acc.delivery.failure_reasons[fr] ?? 0) + 1;
  }

  const injected = record.delivery.injected_bytes ?? 0;
  const proposed = record.delivery.proposed_bytes ?? 0;
  const isStart = isStartRecord(record);
  acc.injected_bytes.total += injected;
  acc.injected_bytes.proposed_total += proposed;
  if (isStart) {
    acc.injected_bytes.start += injected;
    acc.injected_bytes.proposed_start += proposed;
  } else {
    acc.injected_bytes.mid_session += injected;
    acc.injected_bytes.proposed_mid_session += proposed;
  }

  const rStatus = record.response.status;
  if (rStatus in acc.responses) {
    acc.responses[rStatus] += 1;
  }
  if (record.response.cleared_finish_gate === true) {
    acc.finish_gates_cleared += 1;
  }
  if (typeof record.response.turns_after_delivery === 'number' && Number.isFinite(record.response.turns_after_delivery)) {
    acc.turns_after_delivery_sum += record.response.turns_after_delivery;
    acc.turns_after_delivery_count += 1;
  }

  if (record.cost?.direct) acc.direct.push(record.cost.direct);
  if (record.trace?.incomplete) {
    acc.trace.incomplete_records += 1;
    for (const reason of record.trace.incomplete_reasons ?? []) {
      if (reason in acc.trace.incomplete_reasons) {
        acc.trace.incomplete_reasons[reason] += 1;
      }
    }
  }
  if (record.trace?.redacted) {
    acc.trace.redacted_records += 1;
  }
  if (record.trace?.replayable === false) {
    acc.trace.unreplayable_records += 1;
  }
}

const TOKEN_FIELDS = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'];

// Retain measured subtotals and expose their coverage. A partial token report
// cannot supply the missing terms of the cache denominator.
function summarizeCosts(blocks, expected) {
  const tokens = blocks.filter((b) => TOKEN_FIELDS.some((field) => b[field] != null));
  const usage = {};
  for (const field of TOKEN_FIELDS) {
    usage[field] = tokens.length && tokens.every((b) => b[field] != null)
      ? tokens.reduce((sum, b) => sum + b[field], 0)
      : null;
  }
  const spend = blocks.filter((b) => b.spend_usd != null);
  const elapsed = blocks.filter((b) => b.elapsed_ms != null);
  return {
    ...usage,
    cache_hit_share: computeCacheHitShare(usage),
    cache_usage_complete: tokens.length === expected && expected > 0 &&
      usage.input_tokens != null && usage.cache_read_tokens != null && usage.cache_write_tokens != null,
    elapsed_ms: elapsed.length ? elapsed.reduce((sum, b) => sum + b.elapsed_ms, 0) : null,
    spend_usd: spend.length ? roundTo(spend.reduce((sum, b) => sum + b.spend_usd, 0), 6) : null,
    spend_complete: spend.length === expected && expected > 0,
  };
}

function finalizeBucket(acc, sessionTotals) {
  const resolvedExpectations =
    acc.responses.within_window + acc.responses.late_pass + acc.responses.miss;
  const totalWithExpectation =
    resolvedExpectations + acc.responses.incomplete + acc.responses.unknown;

  const totals = [];
  for (const sessionId of acc.sessions_seen) {
    const snapshot = sessionTotals.get(sessionId);
    if (snapshot) totals.push(snapshot.total);
  }
  return {
    ...acc.meta,
    sessions_count: acc.sessions_seen.size,
    action_types: [...acc.action_types].sort(),
    modes: { ...acc.modes },
    opportunities: acc.opportunities,
    selected: acc.selected,
    suppressed: acc.suppressed,
    suppressions_by_reason: { ...acc.suppressions_by_reason },
    delivery: {
      proposed: acc.delivery.proposed,
      delivered: acc.delivery.delivered,
      failed: acc.delivery.failed,
      not_attempted: acc.delivery.not_attempted,
      failure_reasons: { ...acc.delivery.failure_reasons },
    },
    obligations_armed: acc.obligations_armed,
    finish_gates_cleared: acc.finish_gates_cleared,
    responses: { ...acc.responses },
    response_rates: {
      resolved_expectations: resolvedExpectations,
      total_with_expectation: totalWithExpectation,
      within_window_rate: resolvedExpectations > 0
        ? roundTo(acc.responses.within_window / resolvedExpectations, 6)
        : null,
      eventual_pass_rate: resolvedExpectations > 0
        ? roundTo((acc.responses.within_window + acc.responses.late_pass) / resolvedExpectations, 6)
        : null,
      completion_rate_including_incomplete: totalWithExpectation > 0
        ? roundTo((acc.responses.within_window + acc.responses.late_pass) / totalWithExpectation, 6)
        : null,
      mean_turns_after_delivery: acc.turns_after_delivery_count > 0
        ? roundTo(acc.turns_after_delivery_sum / acc.turns_after_delivery_count, 4)
        : null,
    },
    injected_bytes: { ...acc.injected_bytes },
    cost: {
      direct: {
        injected_bytes: acc.injected_bytes.total,
        ...summarizeCosts(acc.direct, acc.opportunities),
      },
      total: {
        sessions_with_total_cost: totals.length,
        ...summarizeCosts(totals, acc.sessions_seen.size),
        review_sessions: totals.reduce((sum, t) => sum + (t.review_sessions ?? 0), 0),
        retry_count: totals.reduce((sum, t) => sum + (t.retry_count ?? 0), 0),
      },
    },
    trace: {
      incomplete_records: acc.trace.incomplete_records,
      redacted_records: acc.trace.redacted_records,
      unreplayable_records: acc.trace.unreplayable_records,
      incomplete_reasons: { ...acc.trace.incomplete_reasons },
    },
  };
}

/**
 * Compute per-rule, per-pack, and overall measurement scorecard from v2 InterventionRecords.
 *
 * @param {Iterable<import('../contracts/types.mjs').InterventionRecord>} records
 * @param {object} [options]
 */
export function computeScorecard(records, options = {}) {
  if (!records || typeof records[Symbol.iterator] !== 'function') {
    throw new TypeError('computeScorecard: expected an iterable of InterventionRecord objects');
  }
  const validate = options.validate !== false;

  const overallAcc = createBucketAccumulator({ scope: 'overall' });
  const packAccs = new Map();
  const ruleAccs = new Map();
  const sessionTotals = new Map();

  function* checkedRecords() {
    let index = 0;
    for (const record of records) {
      if (validate) {
        const check = validateRecord(record);
        if (!check.ok) {
          throw new Error(`computeScorecard: invalid record at index ${index}:\n- ${check.errors.join('\n- ')}`);
        }
      }
      yield record;
      index += 1;
    }
  }
  for (const record of latestRecords(checkedRecords())) {
    const total = record.cost?.total;
    const seq = record.opportunity.seq;
    if (total && shouldReplaceSessionTotal(sessionTotals.get(record.session_id), seq, total)) {
      sessionTotals.set(record.session_id, { seq, total });
    }
    addRecordToBucket(overallAcc, record);

    const packId = record.opportunity.pack_id;
    let packAcc = packAccs.get(packId);
    if (!packAcc) {
      packAcc = createBucketAccumulator({
        pack_id: packId,
        pack_layer: record.opportunity.pack_layer,
        pack_version: record.opportunity.pack_version,
      });
      packAccs.set(packId, packAcc);
    }
    addRecordToBucket(packAcc, record);

    const ruleId = record.opportunity.rule_id;
    let ruleAcc = ruleAccs.get(ruleId);
    if (!ruleAcc) {
      ruleAcc = createBucketAccumulator({
        rule_id: ruleId,
        pack_id: packId,
        pack_layer: record.opportunity.pack_layer,
        pack_version: record.opportunity.pack_version,
      });
      ruleAccs.set(ruleId, ruleAcc);
    }
    addRecordToBucket(ruleAcc, record);
  }

  const byPack = {};
  for (const packId of [...packAccs.keys()].sort()) {
    byPack[packId] = finalizeBucket(packAccs.get(packId), sessionTotals);
  }

  const byRule = {};
  for (const ruleId of [...ruleAccs.keys()].sort()) {
    byRule[ruleId] = finalizeBucket(ruleAccs.get(ruleId), sessionTotals);
  }

  return {
    overall: finalizeBucket(overallAcc, sessionTotals),
    by_pack: byPack,
    by_rule: byRule,
    rules: Object.values(byRule),
    packs: Object.values(byPack),
  };
}

function fmtSpend({ spend_usd: val, spend_complete: complete }) {
  if (val == null || !Number.isFinite(val)) return 'n/a';
  return `$${val.toFixed(val < 0.01 && val > 0 ? 5 : 4)}${complete ? '' : ' (partial)'}`;
}

function fmtCache({ cache_hit_share: val, cache_usage_complete: complete }) {
  if (val == null || !Number.isFinite(val)) return 'n/a';
  return `${(val * 100).toFixed(1)}%${complete ? '' : ' (partial)'}`;
}

function fmtMs(val) {
  if (val == null || !Number.isFinite(val)) return 'n/a';
  if (val >= 1000) return `${(val / 1000).toFixed(2)}s`;
  return `${val}ms`;
}

function fmtTokens(costBlock) {
  if (TOKEN_FIELDS.some((field) => costBlock[field] == null)) return 'n/a';
  return String(TOKEN_FIELDS.reduce((sum, field) => sum + costBlock[field], 0));
}

function renderTable(headers, rows, markdown = true) {
  if (markdown) {
    const head = `| ${headers.join(' | ')} |`;
    const sep = `| ${headers.map(() => '---').join(' | ')} |`;
    const body = rows.map((r) => `| ${r.join(' | ')} |`);
    return [head, sep, ...body].join('\n');
  }
  const widths = headers.map((h, i) =>
    Math.max(String(h).length, ...rows.map((r) => String(r[i] ?? '').length)),
  );
  const pad = (val, i) => String(val ?? '').padEnd(widths[i], ' ');
  const head = headers.map(pad).join('  ');
  const sep = widths.map((w) => '-'.repeat(w)).join('  ');
  const body = rows.map((r) => r.map(pad).join('  '));
  return [head, sep, ...body].join('\n');
}

function buildScorecardReport(scorecard, { markdown = true, showZeroSuppressions = false } = {}) {
  const o = scorecard.overall;
  const lines = [];

  if (markdown) {
    lines.push('# Rule Measurement Scorecard');
    lines.push('');
    lines.push(
      `Sessions: **${o.sessions_count}** | Opportunities: **${o.opportunities}** | Selected: **${o.selected}** | Suppressed: **${o.suppressed}** | Delivered: **${o.delivery.delivered}** | Proposed: **${o.delivery.proposed}** | Failed: **${o.delivery.failed}**`,
    );
    lines.push(
      `Injected bytes: **${o.injected_bytes.total}** (start: ${o.injected_bytes.start}, mid-session: ${o.injected_bytes.mid_session}) | Direct spend: **${fmtSpend(o.cost.direct)}** | Total session spend: **${fmtSpend(o.cost.total)}** | Session cache hit share: **${fmtCache(o.cost.total)}**`,
    );
    lines.push('');
    lines.push('## Per-Rule Funnel & Responses');
    lines.push('');
  } else {
    lines.push('RULE MEASUREMENT SCORECARD');
    lines.push(
      `Sessions: ${o.sessions_count} | Opps: ${o.opportunities} | Sel: ${o.selected} | Supp: ${o.suppressed} | Deliv: ${o.delivery.delivered} | Prop: ${o.delivery.proposed} | Fail: ${o.delivery.failed}`,
    );
    lines.push(
      `Injected bytes: ${o.injected_bytes.total} (start=${o.injected_bytes.start}, mid=${o.injected_bytes.mid_session}) | Direct spend: ${fmtSpend(o.cost.direct)} | Total spend: ${fmtSpend(o.cost.total)} | Cache hit: ${fmtCache(o.cost.total)}`,
    );
    lines.push('');
  }

  const ruleHeaders = [
    'Rule',
    'Pack',
    'Opps',
    'Sel',
    'Supp',
    'Prop',
    'Deliv',
    'Fail',
    'Win',
    'Late',
    'Miss',
    'Inc',
    'Unk',
    'Unm',
    'None',
    'Bytes (S/M)',
    'Direct $',
  ];
  const ruleRows = scorecard.rules.map((r) => [
    r.rule_id,
    `${r.pack_id}@${r.pack_version}`,
    String(r.opportunities),
    String(r.selected),
    String(r.suppressed),
    String(r.delivery.proposed),
    String(r.delivery.delivered),
    String(r.delivery.failed),
    String(r.responses.within_window),
    String(r.responses.late_pass),
    String(r.responses.miss),
    String(r.responses.incomplete),
    String(r.responses.unknown),
    String(r.responses.unmeasured),
    String(r.responses.none),
    `${r.injected_bytes.total} (${r.injected_bytes.start}/${r.injected_bytes.mid_session})`,
    fmtSpend(r.cost.direct),
  ]);
  lines.push(renderTable(ruleHeaders, ruleRows, markdown));

  if (scorecard.packs.length > 0) {
    lines.push('');
    lines.push(markdown ? '## Pack Rollup & Cost' : 'PACK ROLLUP & COST');
    if (markdown) lines.push('');
    const packHeaders = [
      'Pack',
      'Layer',
      'Opps',
      'Deliv',
      'Supp',
      'Bytes (S/M)',
      'Direct Tokens',
      'Direct $',
      'Session $',
      'Cache Hit',
      'Elapsed',
    ];
    const packRows = scorecard.packs.map((p) => [
      `${p.pack_id}@${p.pack_version}`,
      p.pack_layer,
      String(p.opportunities),
      String(p.delivery.delivered),
      String(p.suppressed),
      `${p.injected_bytes.total} (${p.injected_bytes.start}/${p.injected_bytes.mid_session})`,
      fmtTokens(p.cost.direct),
      fmtSpend(p.cost.direct),
      fmtSpend(p.cost.total),
      fmtCache(p.cost.total),
      fmtMs(p.cost.total.elapsed_ms ?? p.cost.direct.elapsed_ms),
    ]);
    lines.push(renderTable(packHeaders, packRows, markdown));
  }

  const activeReasons = SUPPRESSION_REASONS.filter(
    (reason) => showZeroSuppressions || o.suppressions_by_reason[reason] > 0,
  );
  if (activeReasons.length > 0) {
    lines.push('');
    lines.push(markdown ? '## Suppressions by Reason' : 'SUPPRESSIONS BY REASON');
    if (markdown) lines.push('');
    const suppHeaders = ['Reason', 'Count'];
    const suppRows = activeReasons.map((reason) => [reason, String(o.suppressions_by_reason[reason])]);
    lines.push(renderTable(suppHeaders, suppRows, markdown));
  }

  if (o.trace.incomplete_records > 0 || o.trace.redacted_records > 0) {
    lines.push('');
    const note = `Trace notes: ${o.trace.incomplete_records} incomplete record(s), ${o.trace.redacted_records} redacted record(s), ${o.trace.unreplayable_records} unreplayable record(s).`;
    lines.push(markdown ? `> ${note}` : note);
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Render a scorecard as plain-English Markdown tables.
 */
export function renderScorecardMarkdown(scorecard, options = {}) {
  return buildScorecardReport(scorecard, { ...options, markdown: true });
}

/**
 * Render a scorecard as aligned plain-text CLI tables.
 */
export function renderScorecardText(scorecard, options = {}) {
  return buildScorecardReport(scorecard, { ...options, markdown: false });
}
