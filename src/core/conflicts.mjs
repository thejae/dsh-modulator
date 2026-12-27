// Deterministic conflict resolver, budget enforcer, and retry/recursion guardrails.
// Pure, zero I/O, zero clock reads, zero external dependencies.

import {
  DEFAULT_CONFLICT_RESOLUTION,
  PACK_PRECEDENCE,
} from '../contracts/index.mjs';
import { computeUnresolvedStateHash } from './obligations.mjs';
import {
  checkParentTaskBudget,
  estimateTokens,
  getOrCreateRuleState,
  getOrCreateTurnBudget,
} from './state.mjs';

/**
 * Compare two action candidates deterministically:
 * 1. Action precedence (`refuse` > `change` > `review` > `tell`)
 * 2. Pack layer precedence (`team` > `stack` > `universal`)
 * 3. Stable rule ID tie-breaker (UTF-16 lexicographic `<` / `>`, locale-independent)
 */
export function compareCandidates(a, b, conflictResolution = DEFAULT_CONFLICT_RESOLUTION) {
  const actionOrder = conflictResolution.action_precedence ?? DEFAULT_CONFLICT_RESOLUTION.action_precedence;
  const packOrder = conflictResolution.pack_precedence ?? PACK_PRECEDENCE;

  const aAction = actionOrder.indexOf(a.action_type);
  const bAction = actionOrder.indexOf(b.action_type);
  if (aAction !== bAction) return aAction - bAction;

  const aPack = packOrder.indexOf(a.resolvedRule.pack_layer);
  const bPack = packOrder.indexOf(b.resolvedRule.pack_layer);
  if (aPack !== bPack) return aPack - bPack;

  const aId = a.resolvedRule.rule.id;
  const bId = b.resolvedRule.rule.id;
  return aId < bId ? -1 : aId > bId ? 1 : 0;
}

/**
 * Format multiple finish refusal candidates into one combined refusal message.
 */
export function buildCombinedRefusalMessage(candidates) {
  if (candidates.length === 1) {
    return candidates[0].message;
  }
  const lines = [
    `Cannot finish yet — resolve all ${candidates.length} outstanding items:`,
    ...candidates.map((c, idx) => `${idx + 1}. [${c.resolvedRule.rule.id}] ${c.message}`),
  ];
  return lines.join('\n');
}

function checkRuleLimits(candidate, session, turn, defaultCooldownTurns, useDefaultCooldown) {
  // A refusal supersedes even an empty message. Otherwise, leave its budget unused.
  if (candidate.facts_unavailable) return 'facts_unavailable';
  const rule = candidate.resolvedRule.rule;
  const rs = getOrCreateRuleState(session.ruleState, rule.id);

  if (typeof rule.limit?.per_session === 'number' && rs.sessionCount >= rule.limit.per_session) {
    return 'session_limit';
  }

  const cooldown =
    typeof rule.limit?.cooldown_turns === 'number'
      ? rule.limit.cooldown_turns
      : useDefaultCooldown
        ? defaultCooldownTurns
        : 0;

  if (cooldown > 0 && rs.lastSelectedTurn !== null && turn - rs.lastSelectedTurn < cooldown) {
    return 'cooldown';
  }

  return null;
}

function markRuleSelected(session, ruleId, turn) {
  const rs = getOrCreateRuleState(session.ruleState, ruleId);
  rs.sessionCount += 1;
  rs.lastSelectedTurn = turn;
}

/**
 * Resolve `start` event candidates against `budgets.start` (completely separate from `budgets.mid_session`).
 */
export function resolveStartCandidates({ candidates, session, event, budgets, conflictResolution }) {
  const sorted = [...candidates].sort((a, b) => compareCandidates(a, b, conflictResolution));
  const startBudget = budgets.start;
  const used = session.startBudgetUsed;
  const results = [];

  for (const cand of sorted) {
    const limitSuppression = checkRuleLimits(cand, session, event.turn, 0, false);
    if (limitSuppression) {
      results.push({ candidate: cand, status: 'suppressed', suppression_reason: limitSuppression });
      continue;
    }

    const bytes = cand.proposed_bytes;
    const tokens = estimateTokens(bytes);
    const exceedsBytes = used.bytes + bytes > startBudget.max_bytes;
    const exceedsTokens =
      typeof startBudget.max_tokens === 'number' && used.tokens + tokens > startBudget.max_tokens;
    const exceedsMessages =
      typeof startBudget.max_messages === 'number' && used.messages + 1 > startBudget.max_messages;

    if (exceedsBytes || exceedsTokens || exceedsMessages) {
      results.push({
        candidate: cand,
        status: 'suppressed',
        suppression_reason: 'start_budget_exhausted',
        budget_slot_consumer_rule_id: used.consumers[0] ?? null,
      });
      continue;
    }

    used.bytes += bytes;
    used.tokens += tokens;
    used.messages += 1;
    used.consumers.push(cand.resolvedRule.rule.id);
    markRuleSelected(session, cand.resolvedRule.rule.id, event.turn);

    results.push({
      candidate: cand,
      status: 'selected',
      suppression_reason: null,
    });
  }

  return results;
}

/**
 * Resolve `tool_call` candidates:
 * - `refuse` beats `change` and `tell` (`conflict_refusal_precedence`).
 * - Refusals are exempt from mid-session message caps, bounded by `max_tool_refusals_per_session`.
 * - At most 1 `change` per `input` target (`conflict_single_change_per_target`).
 * - `tell` shares `budgets.mid_session` across all calls and packs in the turn.
 */
export function resolveToolCallCandidates({ candidates, session, event, budgets, conflictResolution }) {
  const sorted = [...candidates].sort((a, b) => compareCandidates(a, b, conflictResolution));
  const results = [];

  const refuseCandidates = sorted.filter((c) => c.action_type === 'refuse');
  const changeCandidates = sorted.filter((c) => c.action_type === 'change');
  const tellCandidates = sorted.filter((c) => c.action_type === 'tell');

  let winningRefusal = null;
  for (const cand of refuseCandidates) {
    if (winningRefusal) {
      results.push({
        candidate: cand,
        status: 'suppressed',
        suppression_reason: 'conflict_refusal_precedence',
        superseded_by_rule_id: winningRefusal.resolvedRule.rule.id,
      });
      continue;
    }

    const limitSuppression = checkRuleLimits(cand, session, event.turn, 0, false);
    if (limitSuppression) {
      results.push({ candidate: cand, status: 'suppressed', suppression_reason: limitSuppression });
      continue;
    }

    if (session.retryCounts.toolRefusals >= budgets.retries.max_tool_refusals_per_session) {
      results.push({ candidate: cand, status: 'suppressed', suppression_reason: 'retry_limit_exhausted' });
      continue;
    }

    winningRefusal = cand;
    session.retryCounts.toolRefusals += 1;
    session.cost.retryCount += 1;
    markRuleSelected(session, cand.resolvedRule.rule.id, event.turn);
    results.push({ candidate: cand, status: 'selected', suppression_reason: null });
  }

  // If a refusal won, all change and tell actions on this call are superseded.
  if (winningRefusal) {
    const winnerId = winningRefusal.resolvedRule.rule.id;
    for (const cand of [...changeCandidates, ...tellCandidates]) {
      results.push({
        candidate: cand,
        status: 'suppressed',
        suppression_reason: 'conflict_refusal_precedence',
        superseded_by_rule_id: winnerId,
      });
    }
    return results;
  }

  // At most one `change` for target `input`.
  let winningChange = null;
  for (const cand of changeCandidates) {
    if (winningChange) {
      results.push({
        candidate: cand,
        status: 'suppressed',
        suppression_reason: 'conflict_single_change_per_target',
        superseded_by_rule_id: winningChange.resolvedRule.rule.id,
      });
      continue;
    }

    const limitSuppression = checkRuleLimits(cand, session, event.turn, 0, false);
    if (limitSuppression) {
      results.push({ candidate: cand, status: 'suppressed', suppression_reason: limitSuppression });
      continue;
    }

    winningChange = cand;
    markRuleSelected(session, cand.resolvedRule.rule.id, event.turn);
    results.push({ candidate: cand, status: 'selected', suppression_reason: null });
  }

  // `tell` candidates share `budgets.mid_session` for the turn.
  const turnBudget = getOrCreateTurnBudget(session, event.turn);
  const mid = budgets.mid_session;
  for (const cand of tellCandidates) {
    const limitSuppression = checkRuleLimits(cand, session, event.turn, mid.default_cooldown_turns, true);
    if (limitSuppression) {
      results.push({ candidate: cand, status: 'suppressed', suppression_reason: limitSuppression });
      continue;
    }

    const exceedsCount = turnBudget.messages + 1 > mid.max_messages_per_turn;
    const exceedsBytes = turnBudget.bytes + cand.proposed_bytes > mid.max_bytes_per_turn;
    if (exceedsCount || exceedsBytes) {
      results.push({
        candidate: cand,
        status: 'suppressed',
        suppression_reason: 'turn_budget_exhausted',
        budget_slot_consumer_rule_id: turnBudget.consumers[0] ?? null,
      });
      continue;
    }

    turnBudget.messages += 1;
    turnBudget.bytes += cand.proposed_bytes;
    turnBudget.consumers.push(cand.resolvedRule.rule.id);
    markRuleSelected(session, cand.resolvedRule.rule.id, event.turn);
    results.push({ candidate: cand, status: 'selected', suppression_reason: null });
  }

  return results;
}

// Only a native edit can supply the replacement evidence for an edit-only
// signal. Broader context can surface on other operations. A suppressed
// verification message must still arm its check before we prefer that signal.
function editPriority(candidate) {
  if (candidate.resolvedRule.pack_layer !== 'stack') return null;
  const { when, expect } = candidate.resolvedRule.rule;
  if (expect) return 1;
  return when.tool?.length === 1 && when.tool[0] === 'edit' ? 0 : 2;
}

function prioritizeEditAdvice(tells, session, turn, used, mid, conflictResolution) {
  if (conflictResolution?.message_cap_exempts_obligation_arming === false) return;
  // A rule at its own limit takes no space.
  const eligible = tells.filter(c => !checkRuleLimits(c, session, turn, mid.default_cooldown_turns, true));
  if (used.messages + eligible.length <= mid.max_messages_per_turn &&
      eligible.reduce((total, c) => total + c.proposed_bytes, used.bytes) <= mid.max_bytes_per_turn) return;
  if (!eligible.some(c => editPriority(c) === 0)) return;
  tells.sort((a, b) => {
    const left = editPriority(a);
    const right = editPriority(b);
    if (left != null && right != null && left !== right) return left - right;
    return compareCandidates(a, b, conflictResolution);
  });
}

/**
 * Resolve `tool_result` candidates:
 * - At most 1 `change` for target `output` (`conflict_single_change_per_target`).
 * - `tell` candidates share `budgets.mid_session` across all calls and packs in the turn.
 */
export function resolveToolResultCandidates({ candidates, session, event, budgets, conflictResolution }) {
  const sorted = [...candidates].sort((a, b) => compareCandidates(a, b, conflictResolution));
  const results = [];

  const changeCandidates = sorted.filter((c) => c.action_type === 'change');
  const tellCandidates = sorted.filter((c) => c.action_type === 'tell');

  let winningChange = null;
  for (const cand of changeCandidates) {
    if (winningChange) {
      results.push({
        candidate: cand,
        status: 'suppressed',
        suppression_reason: 'conflict_single_change_per_target',
        superseded_by_rule_id: winningChange.resolvedRule.rule.id,
      });
      continue;
    }

    const limitSuppression = checkRuleLimits(cand, session, event.turn, 0, false);
    if (limitSuppression) {
      results.push({ candidate: cand, status: 'suppressed', suppression_reason: limitSuppression });
      continue;
    }

    winningChange = cand;
    markRuleSelected(session, cand.resolvedRule.rule.id, event.turn);
    results.push({ candidate: cand, status: 'selected', suppression_reason: null });
  }

  const turnBudget = getOrCreateTurnBudget(session, event.turn);
  const mid = budgets.mid_session;
  if (event.tool === 'edit') prioritizeEditAdvice(tellCandidates, session, event.turn, turnBudget, mid, conflictResolution);
  for (const cand of tellCandidates) {
    const limitSuppression = checkRuleLimits(cand, session, event.turn, mid.default_cooldown_turns, true);
    if (limitSuppression) {
      results.push({ candidate: cand, status: 'suppressed', suppression_reason: limitSuppression });
      continue;
    }

    const exceedsCount = turnBudget.messages + 1 > mid.max_messages_per_turn;
    const exceedsBytes = turnBudget.bytes + cand.proposed_bytes > mid.max_bytes_per_turn;
    if (exceedsCount || exceedsBytes) {
      results.push({
        candidate: cand,
        status: 'suppressed',
        suppression_reason: 'turn_budget_exhausted',
        budget_slot_consumer_rule_id: turnBudget.consumers[0] ?? null,
      });
      continue;
    }

    turnBudget.messages += 1;
    turnBudget.bytes += cand.proposed_bytes;
    turnBudget.consumers.push(cand.resolvedRule.rule.id);
    markRuleSelected(session, cand.resolvedRule.rule.id, event.turn);
    results.push({ candidate: cand, status: 'selected', suppression_reason: null });
  }

  return results;
}

/**
 * Resolve `finish` attempt candidates:
 * - Parent task spend/time limits (`cost_budget_exhausted`, `time_budget_exhausted`) block new retries & reviews.
 * - All unresolved obligations + direct finish refusals combine into ONE combined refusal before any `review`.
 * - Refuse at most `max_refusals_per_unresolved_state` per distinct state fingerprint, and `max_finish_refusals_per_session` total.
 * - Prevent recursive reviews (`max_review_depth`, `event.role === 'review'`) and bound `max_review_passes_per_session`.
 * - Surface any remaining unresolved gaps when refusal ceilings or parent budgets prevent another refusal.
 */
export function resolveFinishCandidates({
  refuseCandidates,
  reviewCandidates,
  unresolvedObligations,
  session,
  event,
  budgets,
  conflictResolution,
}) {
  const sortedRefuses = [...refuseCandidates].sort((a, b) => compareCandidates(a, b, conflictResolution));
  const sortedReviews = [...reviewCandidates].sort((a, b) => compareCandidates(a, b, conflictResolution));
  const results = [];
  const remainingGaps = [];

  const parentBudgetExhausted = checkParentTaskBudget(session, budgets.parent_task_limits);

  // Filter out direct finish refuse rules blocked by their own per-rule limits (obligation escalations use retry ceilings).
  const eligibleRefuses = [];
  for (const cand of sortedRefuses) {
    if (!cand.obligation) {
      const limitSuppression = checkRuleLimits(cand, session, event.turn, 0, false);
      if (limitSuppression) {
        results.push({ candidate: cand, status: 'suppressed', suppression_reason: limitSuppression });
        continue;
      }
    }
    eligibleRefuses.push(cand);
  }

  let finishRefusalSelected = false;
  let primaryRefusalRuleId = null;

  if (eligibleRefuses.length > 0) {
    const stateHash = computeUnresolvedStateHash({
      unresolvedObligations,
      finishRefusalCandidates: eligibleRefuses,
      event,
      session,
    });
    const priorForState = session.retryCounts.unresolvedStateRefusals.get(stateHash) ?? 0;

    let refusalBlockReason = parentBudgetExhausted;
    if (!refusalBlockReason) {
      if (session.retryCounts.finishRefusals >= budgets.retries.max_finish_refusals_per_session) {
        refusalBlockReason = 'retry_limit_exhausted';
      } else if (priorForState >= budgets.retries.max_refusals_per_unresolved_state) {
        refusalBlockReason = 'retry_limit_exhausted';
      }
    }

    if (refusalBlockReason) {
      for (const cand of eligibleRefuses) {
        results.push({
          candidate: cand,
          status: 'suppressed',
          suppression_reason: refusalBlockReason,
        });
        remainingGaps.push({
          rule_id: cand.resolvedRule.rule.id,
          obligation_id: cand.obligation?.obligationId ?? null,
          reason: refusalBlockReason,
          message: cand.message,
          blocks_review: cand.resolvedRule.rule.if_ignored?.blocks_review !== false,
        });
      }
    } else if (conflictResolution.combine_finish_refusals !== false) {
      const primary = eligibleRefuses[0];
      const secondary = eligibleRefuses.slice(1);
      const combinedMessage = buildCombinedRefusalMessage(eligibleRefuses);
      const combinedBytes = Buffer.byteLength(combinedMessage, 'utf8');
      // One rule can hold the finish for several checks.
      const allRuleIds = [...new Set(eligibleRefuses.map((c) => c.resolvedRule.rule.id))];
      const otherRuleIds = allRuleIds.slice(1);

      finishRefusalSelected = true;
      primaryRefusalRuleId = primary.resolvedRule.rule.id;

      session.retryCounts.finishRefusals += 1;
      session.retryCounts.unresolvedStateRefusals.set(stateHash, priorForState + 1);
      session.cost.retryCount += 1;
      for (const c of eligibleRefuses) {
        if (!c.obligation) {
          markRuleSelected(session, c.resolvedRule.rule.id, event.turn);
        }
      }

      results.push({
        candidate: {
          ...primary,
          message: combinedMessage,
          proposed_bytes: combinedBytes,
        },
        status: 'selected',
        suppression_reason: null,
        combined_with_rule_ids: otherRuleIds.length > 0 ? otherRuleIds : undefined,
        combined_rule_ids: allRuleIds.length > 1 ? allRuleIds : undefined,
      });

      for (const sec of secondary) {
        results.push({
          candidate: sec,
          status: 'suppressed',
          suppression_reason: 'conflict_combined_finish_refusal',
          superseded_by_rule_id: primaryRefusalRuleId,
        });
      }
    } else {
      // Uncombined mode fallback (if combine_finish_refusals is explicitly false).
      const primary = eligibleRefuses[0];
      finishRefusalSelected = true;
      primaryRefusalRuleId = primary.resolvedRule.rule.id;
      session.retryCounts.finishRefusals += 1;
      session.retryCounts.unresolvedStateRefusals.set(stateHash, priorForState + 1);
      session.cost.retryCount += 1;
      if (!primary.obligation) markRuleSelected(session, primaryRefusalRuleId, event.turn);

      results.push({ candidate: primary, status: 'selected', suppression_reason: null });
      for (const sec of eligibleRefuses.slice(1)) {
        results.push({
          candidate: sec,
          status: 'suppressed',
          suppression_reason: 'conflict_refusal_precedence',
          superseded_by_rule_id: primaryRefusalRuleId,
        });
      }
    }
  }

  // Evaluate review candidates.
  let reviewSelected = false;
  for (const cand of sortedReviews) {
    // Finish refusals always run before any review launches.
    if (finishRefusalSelected && conflictResolution.finish_refusals_before_review !== false) {
      results.push({
        candidate: cand,
        status: 'suppressed',
        suppression_reason: 'conflict_refusal_precedence',
        superseded_by_rule_id: primaryRefusalRuleId,
      });
      continue;
    }

    // Do not pay to review code that an unresolved check says is broken or unverified.
    if (remainingGaps.some((gap) => gap.blocks_review) && conflictResolution.finish_refusals_before_review !== false) {
      results.push({
        candidate: cand,
        status: 'suppressed',
        suppression_reason: parentBudgetExhausted ?? 'retry_limit_exhausted',
      });
      continue;
    }

    if (parentBudgetExhausted) {
      results.push({
        candidate: cand,
        status: 'suppressed',
        suppression_reason: parentBudgetExhausted,
      });
      continue;
    }

    // Prevent recursive reviews (already inside review role or at/above max_review_depth).
    if (event.role === 'review' || session.reviewDepth >= budgets.retries.max_review_depth) {
      results.push({
        candidate: cand,
        status: 'suppressed',
        suppression_reason: 'conflict_recursive_review',
      });
      continue;
    }

    if (reviewSelected) {
      results.push({
        candidate: cand,
        status: 'suppressed',
        suppression_reason: 'conflict_recursive_review',
      });
      continue;
    }

    if (session.retryCounts.reviewPasses >= budgets.retries.max_review_passes_per_session) {
      results.push({
        candidate: cand,
        status: 'suppressed',
        suppression_reason: 'retry_limit_exhausted',
      });
      continue;
    }

    const limitSuppression = checkRuleLimits(cand, session, event.turn, 0, false);
    if (limitSuppression) {
      results.push({ candidate: cand, status: 'suppressed', suppression_reason: limitSuppression });
      continue;
    }

    // Only an eligible review can be skipped by the user. Leave its limits and cost untouched.
    if (event.observations?.facts?.reviews_disabled === true) {
      results.push({ candidate: cand, status: 'suppressed', suppression_reason: 'rule_disabled' });
      continue;
    }

    reviewSelected = true;
    session.retryCounts.reviewPasses += 1;
    session.cost.reviewSessions += 1;
    markRuleSelected(session, cand.resolvedRule.rule.id, event.turn);
    results.push({ candidate: cand, status: 'selected', suppression_reason: null });
  }

  return { results, remainingGaps };
}
