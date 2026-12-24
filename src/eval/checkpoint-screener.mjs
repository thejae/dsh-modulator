// Cheap 1-Turn Checkpoint-Fork Screener for Pi Modulator v2 (Plan Step 4).
// Extracts pre-trigger checkpoint specs from recorded sessions, invokes a pluggable
// 1-turn continuation runner with a candidate rule enabled vs disabled from identical
// prefixes, and computes next-turn behavioral conversion rate + screening pass/fail verdict.

import { createHash } from 'node:crypto';
import { validateEvent } from '../contracts/index.mjs';
import { latestRecords } from './records.mjs';
import { createSeededRng, roundTo } from './stats.mjs';

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys
    .filter((k) => value[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
    .join(',')}}`;
}

function sha256Canonical(value) {
  return `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`;
}

/**
 * Extract pre-trigger checkpoint specs from recorded v2 session events.
 *
 * Trigger points can be identified via:
 *  - baseline misses for `ruleId` in `records` (set config.includeAllOpportunities for all matches), OR
 *  - a `triggerPredicate(event, prefixEvents)` callback.
 * The prefix stops immediately before trigger_event. Replay that event once per arm.
 *
 * @param {object} params
 * @param {import('../contracts/types.mjs').ModulatorEvent[]} params.events
 * @param {import('../contracts/types.mjs').InterventionRecord[]} [params.records]
 * @param {string} params.ruleId
 * @param {(event: object, prefixEvents: object[]) => boolean} [params.triggerPredicate]
 * @param {object} [params.config]
 */
export function extractCheckpoints({
  events,
  records = null,
  ruleId,
  triggerPredicate = null,
  config = {},
} = {}) {
  if (!Array.isArray(events)) {
    throw new TypeError('extractCheckpoints: expected "events" array');
  }
  if (typeof ruleId !== 'string' || !ruleId.trim()) {
    throw new TypeError('extractCheckpoints: expected non-empty "ruleId"');
  }
  if (!records && typeof triggerPredicate !== 'function') {
    throw new TypeError('extractCheckpoints: provide either "records" or "triggerPredicate"');
  }

  const validateEvents = config.validateEvents !== false;
  const includeRedacted = config.includeRedacted === true;
  const maxCheckpoints = Number.isSafeInteger(config.maxCheckpoints) && config.maxCheckpoints > 0
    ? config.maxCheckpoints
    : Infinity;

  // Group events by session_id in deterministic seq order.
  const bySession = new Map();
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (validateEvents) {
      const check = validateEvent(ev);
      if (!check.ok) {
        throw new Error(`extractCheckpoints: invalid event at index ${i}:\n- ${check.errors.join('\n- ')}`);
      }
    }
    let list = bySession.get(ev.session_id);
    if (!list) {
      list = [];
      bySession.set(ev.session_id, list);
    }
    list.push(structuredClone(ev));
  }
  for (const list of bySession.values()) {
    list.sort((a, b) => a.seq - b.seq);
  }

  // Index record matches if records were provided.
  const matchedKeys = new Map();
  if (Array.isArray(records)) {
    for (const rec of latestRecords(records)) {
      if (rec?.opportunity?.rule_id !== ruleId) continue;
      if (!config.includeAllOpportunities && rec.response?.status !== 'miss') continue;
      const key = `${rec.session_id}#${rec.opportunity.seq}`;
      if (!matchedKeys.has(key)) {
        matchedKeys.set(key, rec);
      }
    }
  }

  const checkpoints = [];
  let skippedRedacted = 0;
  let skippedDuplicate = 0;
  const seenKeys = new Set();

  for (const sessionId of [...bySession.keys()].sort()) {
    const sessEvents = bySession.get(sessionId);
    let taskId = null;
    let model = 'unknown-model';

    for (let i = 0; i < sessEvents.length; i += 1) {
      const ev = sessEvents[i];
      if (ev.type === 'start') taskId = ev.start?.task_id ?? null;
      if (ev.model) model = ev.model;
      const key = `${sessionId}#${ev.seq}`;
      const matchedRec = matchedKeys.get(key) ?? null;

      let isTrigger = false;
      if (matchedRec) {
        isTrigger = true;
      } else if (typeof triggerPredicate === 'function') {
        const prefixView = sessEvents.slice(0, i);
        isTrigger = Boolean(triggerPredicate(ev, prefixView));
      }

      if (!isTrigger) continue;
      if (seenKeys.has(key)) {
        skippedDuplicate += 1;
        continue;
      }
      seenKeys.add(key);

      const prefixEvents = structuredClone(sessEvents.slice(0, i));
      const redacted = ev.redacted === true || prefixEvents.some((e) => e.redacted === true) ||
        matchedRec?.trace?.redacted === true;
      if (redacted && !includeRedacted) {
        skippedRedacted += 1;
        continue;
      }

      const incomplete =
        [...prefixEvents, ev].some((e) => e.incomplete_reason || e.truncated || e.cancelled ||
          e.timed_out || e.observations?.missing_observations?.length) ||
        matchedRec?.trace?.incomplete === true;

      const prefixSha = sha256Canonical(prefixEvents);
      checkpoints.push({
        checkpoint_id: `cp-${ruleId}-${sessionId}-seq${ev.seq}`,
        rule_id: ruleId,
        session_id: sessionId,
        task_id: taskId,
        model,
        trigger_turn: ev.turn,
        trigger_seq: ev.seq,
        trigger_event: structuredClone(ev),
        prefix_events: prefixEvents,
        prefix_length: prefixEvents.length,
        prefix_sha256: prefixSha,
        expected_within_turns: matchedRec?.response?.expected_within_turns ?? 1,
        redacted,
        incomplete,
      });

      if (checkpoints.length >= maxCheckpoints) break;
    }
    if (checkpoints.length >= maxCheckpoints) break;
  }

  return {
    rule_id: ruleId,
    selection: triggerPredicate ? 'custom' : config.includeAllOpportunities ? 'all' : 'baseline_misses',
    checkpoints,
    skipped_redacted: skippedRedacted,
    skipped_duplicate: skippedDuplicate,
  };
}

function resolveBehaviorResult(continuation, checkpoint, arm, enabled, evaluateBehavior) {
  if (!continuation || typeof continuation !== 'object') {
    return { status: 'error', converted: false, detail: 'Runner returned invalid result' };
  }
  if (continuation.error) {
    return { status: 'error', converted: false, detail: String(continuation.error) };
  }
  if (continuation.cancelled || continuation.timed_out) {
    return {
      status: 'unknown',
      converted: false,
      detail: continuation.cancelled ? 'Continuation cancelled' : 'Continuation timed out',
    };
  }
  if (continuation.status === 'error' || continuation.finish_reason === 'error') {
    return { status: 'error', converted: false, detail: continuation.detail ?? 'Continuation failed' };
  }
  if (continuation.status === 'unknown' || continuation.truncated ||
      ['length', 'content_filter', 'aborted'].includes(continuation.finish_reason)) {
    return { status: 'unknown', converted: false, detail: continuation.detail ?? 'Incomplete continuation' };
  }
  if (typeof evaluateBehavior === 'function') {
    const out = evaluateBehavior({ checkpoint, arm, enabled, continuation });
    if (typeof out === 'boolean') {
      return { status: out ? 'pass' : 'miss', converted: out, detail: null };
    }
    if (out && typeof out === 'object') {
      const converted = out.converted;
      const status = out.status ?? (converted ? 'pass' : 'miss');
      if (status === 'unknown' || status === 'error') {
        return { status, converted: false, detail: out.detail ?? null };
      }
      if (typeof converted !== 'boolean' || status !== (converted ? 'pass' : 'miss')) {
        return { status: 'error', converted: false, detail: 'Invalid conversion outcome' };
      }
      return { status, converted, detail: out.detail ?? null };
    }
    return { status: 'error', converted: false, detail: 'evaluateBehavior returned unsupported value' };
  }

  const flag = continuation.converted ?? continuation.complied;
  if (typeof flag !== 'boolean') {
    return {
      status: 'unknown',
      converted: false,
      detail: 'Continuation lacked boolean "converted"/"complied" and no evaluateBehavior callback was provided',
    };
  }
  return { status: flag ? 'pass' : 'miss', converted: flag, detail: continuation.detail ?? null };
}

/**
 * Run a cheap 1-turn checkpoint-fork screen comparing `ruleId` enabled vs disabled
 * from identical saved pre-trigger prefixes.
 * The runner reports new errors via tool_errors (count) or tool_error (boolean).
 * Omission means no tool errors. Report unknown outcomes as errors or timeouts.
 *
 * @param {object} params
 * @param {string} params.ruleId
 * @param {object[]} params.checkpoints
 * @param {(input: { checkpoint: object, ruleId: string, enabled: boolean, arm: 'enabled'|'disabled', prefixEvents: object[], prefixSha256: string }) => Promise<object> | object} params.runner
 * @param {(input: { checkpoint: object, arm: 'enabled'|'disabled', enabled: boolean, continuation: object }) => boolean | { converted: boolean, status?: string, detail?: string }} [params.evaluateBehavior]
 * @param {object} [params.config]
 */
export async function screenRuleCheckpoints({
  ruleId,
  checkpoints,
  runner,
  evaluateBehavior = null,
  config = {},
} = {}) {
  if (typeof ruleId !== 'string' || !ruleId.trim()) {
    throw new TypeError('screenRuleCheckpoints: expected non-empty "ruleId"');
  }
  if (!Array.isArray(checkpoints)) {
    throw new TypeError('screenRuleCheckpoints: expected "checkpoints" array');
  }
  if (typeof runner !== 'function') {
    throw new TypeError('screenRuleCheckpoints: expected "runner" function');
  }

  const minCheckpoints = Number.isSafeInteger(config.minCheckpoints) && config.minCheckpoints >= 1
    ? config.minCheckpoints
    : 5;
  const minConversionLift = typeof config.minConversionLift === 'number' && Number.isFinite(config.minConversionLift)
    ? config.minConversionLift
    : 0.20;
  const randomizeOrder = config.randomizeOrder === true;
  const rng = createSeededRng(config.seed ?? 20260401);

  const perCheckpoint = [];
  const bases = new Set();
  let validCount = 0;
  let erroredCount = 0;
  let newToolErrors = 0;
  let enabledConversions = 0;
  let disabledConversions = 0;
  let gained = 0;
  let lost = 0;
  let bothPass = 0;
  let bothFail = 0;
  let enabledSpend = 0;
  let disabledSpend = 0;
  let spendAvailable = true;

  for (const cp of checkpoints) {
    const prefixEvents = structuredClone(cp.prefix_events ?? []);
    const computedSha = sha256Canonical(prefixEvents);
    if (cp.prefix_sha256 && cp.prefix_sha256 !== computedSha) {
      throw new Error(
        `screenRuleCheckpoints: prefix digest mismatch on checkpoint "${cp.checkpoint_id}" (expected ${cp.prefix_sha256}, computed ${computedSha})`,
      );
    }

    const arms = randomizeOrder && rng() >= 0.5
      ? [false, true]
      : [true, false];

    const outcomes = {};
    for (const enabled of arms) {
      const arm = enabled ? 'enabled' : 'disabled';
      const armPrefix = structuredClone(prefixEvents);
      const armSha = sha256Canonical(armPrefix);
      if (armSha !== computedSha) {
        throw new Error(`screenRuleCheckpoints: prefix diverged before invoking "${arm}" arm`);
      }

      let continuation;
      try {
        continuation = await runner({
          checkpoint: structuredClone(cp),
          ruleId,
          enabled,
          arm,
          prefixEvents: armPrefix,
          prefixSha256: armSha,
        });
      } catch (err) {
        continuation = { error: err instanceof Error ? err.message : String(err) };
      }

      const evaluated = resolveBehaviorResult(continuation, structuredClone(cp), arm, enabled, evaluateBehavior);
      const toolErrors = continuation?.tool_errors ?? (continuation?.tool_error ? 1 : 0);
      if (!Number.isSafeInteger(toolErrors) || toolErrors < 0) {
        throw new TypeError('screenRuleCheckpoints: tool_errors must be a nonnegative integer');
      }
      const spend = typeof continuation?.spend_usd === 'number' && Number.isFinite(continuation.spend_usd) && continuation.spend_usd >= 0
        ? continuation.spend_usd
        : null;
      if (spend === null) {
        spendAvailable = false;
      } else if (enabled) {
        enabledSpend += spend;
      } else {
        disabledSpend += spend;
      }

      const basis = ['proposed_next_action', 'executed_tool_results'].includes(continuation?.evaluation_basis)
        ? continuation.evaluation_basis : null;
      outcomes[arm] = {
        ...evaluated,
        ...(basis ? { evaluation_basis: basis } : {}),
        ...(continuation?.prompt_prefix_sha256 != null ? { prompt_prefix_sha256: continuation.prompt_prefix_sha256 } : {}),
        tool_errors: toolErrors,
        spend_usd: spend,
        elapsed_ms: typeof continuation?.elapsed_ms === 'number' ? continuation.elapsed_ms : null,
      };
    }

    const complete = Object.values(outcomes).every(outcome => ['pass', 'miss'].includes(outcome.status));
    const samePrompt = outcomes.enabled.prompt_prefix_sha256 === outcomes.disabled.prompt_prefix_sha256;
    const sameBasis = outcomes.enabled.evaluation_basis === outcomes.disabled.evaluation_basis;
    // Different prompts invalidate both outcomes. With identical prompts a
    // disagreement between two measured bases must still surface as mixed.
    if (!complete || samePrompt) {
      for (const outcome of Object.values(outcomes)) {
        if (['pass', 'miss'].includes(outcome.status)) bases.add(outcome.evaluation_basis ?? null);
      }
    }
    if (complete && (!samePrompt || !sameBasis)) {
      for (const outcome of Object.values(outcomes)) {
        const detail = samePrompt ? 'Continuation evaluation bases differ' : 'Continuation prompt prefixes differ';
        Object.assign(outcome, { status: 'error', converted: false, detail });
      }
    }
    const validPair = complete && samePrompt && sameBasis;

    if (validPair) {
      validCount += 1;
      newToolErrors += Math.max(0, outcomes.enabled.tool_errors - outcomes.disabled.tool_errors);
      const eConv = outcomes.enabled.converted;
      const dConv = outcomes.disabled.converted;
      if (eConv) enabledConversions += 1;
      if (dConv) disabledConversions += 1;
      if (eConv && !dConv) gained += 1;
      else if (!eConv && dConv) lost += 1;
      else if (eConv && dConv) bothPass += 1;
      else bothFail += 1;
    } else {
      erroredCount += 1;
    }

    perCheckpoint.push({
      checkpoint_id: cp.checkpoint_id,
      session_id: cp.session_id,
      task_id: cp.task_id ?? null,
      trigger_turn: cp.trigger_turn,
      trigger_seq: cp.trigger_seq,
      prefix_sha256: computedSha,
      arm_order: arms.map((e) => (e ? 'enabled' : 'disabled')),
      valid: validPair,
      enabled: outcomes.enabled,
      disabled: outcomes.disabled,
    });
  }

  const enabledRate = validCount > 0 ? roundTo(enabledConversions / validCount, 6) : null;
  const disabledRate = validCount > 0 ? roundTo(disabledConversions / validCount, 6) : null;
  const netConversions = gained - lost;
  const conversionLift = validCount > 0 ? roundTo(netConversions / validCount, 6) : null;

  let verdict;
  let passed = false;
  let reason;

  const evaluationBasis = bases.size > 1 ? 'mixed' : ([...bases][0] ?? null);
  if (evaluationBasis === 'mixed') {
    verdict = 'inconclusive';
    reason = 'All arms must measure the same behavior to compare conversion rates';
  } else if (validCount < minCheckpoints) {
    verdict = 'inconclusive';
    passed = false;
    reason = `Only ${validCount} valid checkpoint(s) evaluated (minimum ${minCheckpoints} required for screening)`;
  } else if (erroredCount > 0) {
    verdict = 'inconclusive';
    reason = `${erroredCount} checkpoint(s) lack paired outcomes`;
  } else if (newToolErrors > 0) {
    verdict = 'fail';
    reason = `Enabling the rule introduced ${newToolErrors} new tool error(s)`;
  } else if (netConversions / validCount >= minConversionLift && netConversions > 0) {
    verdict = 'pass';
    passed = true;
    reason = `Next-turn behavioral conversion improved by +${(conversionLift * 100).toFixed(1)} pp (${gained} gained, ${lost} lost; threshold >= +${(minConversionLift * 100).toFixed(1)} pp)`;
  } else if (conversionLift < 0 || netConversions < 0) {
    verdict = 'fail';
    passed = false;
    reason = `Negative next-turn conversion lift (${(conversionLift * 100).toFixed(1)} pp; ${gained} gained, ${lost} lost)`;
  } else {
    verdict = 'fail';
    passed = false;
    reason = `Next-turn conversion lift (+${(conversionLift * 100).toFixed(1)} pp) is below screening threshold (+${(minConversionLift * 100).toFixed(1)} pp)`;
  }

  const totalSpend = spendAvailable ? roundTo(enabledSpend + disabledSpend, 6) : null;

  return {
    rule_id: ruleId,
    checkpoint_count: checkpoints.length,
    evaluation_basis: evaluationBasis,
    valid_checkpoints: validCount,
    errored_checkpoints: erroredCount,
    new_tool_errors: newToolErrors,
    enabled_conversions: enabledConversions,
    disabled_conversions: disabledConversions,
    enabled_rate: enabledRate,
    disabled_rate: disabledRate,
    conversion_lift: conversionLift,
    discordant_pairs: {
      gained,
      lost,
      both_pass: bothPass,
      both_fail: bothFail,
      net_conversions: netConversions,
    },
    cost: {
      enabled_spend_usd: spendAvailable ? roundTo(enabledSpend, 6) : null,
      disabled_spend_usd: spendAvailable ? roundTo(disabledSpend, 6) : null,
      total_spend_usd: totalSpend,
      mean_spend_per_checkpoint: totalSpend != null && checkpoints.length > 0
        ? roundTo(totalSpend / checkpoints.length, 6)
        : null,
    },
    thresholds: {
      min_checkpoints: minCheckpoints,
      min_conversion_lift: minConversionLift,
    },
    verdict,
    passed,
    reason,
    checkpoints: perCheckpoint,
  };
}

/**
 * Render a plain-English Markdown summary of a 1-turn checkpoint screening run.
 */
export function renderCheckpointScreenMarkdown(result) {
  const fmtRate = (v) => (v == null ? 'n/a' : `${(v * 100).toFixed(1)}%`);
  const fmtLift = (v) => (v == null ? 'n/a' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)} pp`);
  const fmtUsd = (v) => (v == null ? 'n/a' : `$${v.toFixed(4)}`);

  return [
    `# 1-Turn Checkpoint Screening: \`${result.rule_id}\``,
    '',
    `- **Verdict:** ${result.verdict.toUpperCase()} (${result.reason})`,
    `- **Checkpoints:** ${result.valid_checkpoints}/${result.checkpoint_count} valid (${result.errored_checkpoints} errored/unknown)`,
    `- **Next-turn conversion:** enabled ${fmtRate(result.enabled_rate)} (${result.enabled_conversions}/${result.valid_checkpoints}) vs disabled ${fmtRate(result.disabled_rate)} (${result.disabled_conversions}/${result.valid_checkpoints})`,
    `- **Conversion lift:** ${fmtLift(result.conversion_lift)} (gained: ${result.discordant_pairs.gained}, lost: ${result.discordant_pairs.lost}, both pass: ${result.discordant_pairs.both_pass}, both fail: ${result.discordant_pairs.both_fail})`,
    `- **Screening spend:** ${fmtUsd(result.cost.total_spend_usd)} (enabled ${fmtUsd(result.cost.enabled_spend_usd)}, disabled ${fmtUsd(result.cost.disabled_spend_usd)})`,
    '',
  ].join('\n');
}
