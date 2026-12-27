// Pi Modulator v2 Core Decision Engine & Conflict Resolver.
// Pure Node >=22.19 ESM: zero external deps, zero I/O, zero clock reads, zero model calls.
// Conforms strictly to src/contracts/interfaces.mjs (assertImplementsEngine) and Guarantees 1-6.

import {
  DEFAULT_BUDGETS,
  DEFAULT_CAPABILITIES,
  DEFAULT_CONFLICT_RESOLUTION,
  ENGINE_CONTRACT_VERSION,
  SCHEMA_VERSIONS,
  assertImplementsRecordSink,
  assertImplementsRegistry,
  commandMatch,
  globMatch,
  interpolateFacts,
  matchesModelCondition,
  validateAdapterCapabilities,
  validateEvent,
  validateRecord,
  validateRulePack,
  validateRulePacksForActivation,
} from '../contracts/index.mjs';
import { META_UV_EXPLICIT_POLICY_TELL, resolveFamilyPolicy } from '../config/family-policy.mjs';
import { profileRules } from './model-profiles.mjs';
import { timingRules, resolveYokedMessages } from './timing.mjs';
import { checkMicroPlan, microArm } from './micro.mjs';
import {
  resolveFinishCandidates,
  resolveStartCandidates,
  resolveToolCallCandidates,
  resolveToolResultCandidates,
} from './conflicts.mjs';
import {
  adoptObligations,
  armOrResetObligation,
  evaluateObligationsForEvent,
  finalizeObligationsOnFinish,
  getUnresolvedFinishObligations,
  linkRecordToObligation,
  markObligationDeliveryFailed,
  openOriginsOf,
} from './obligations.mjs';
import {
  boundedId,
  buildDirectCost,
  buildTotalCostSnapshot,
  buildTraceForEvent,
  createDetectorStateView,
  createSessionState,
  estimateTokens,
  getOrCreateRuleState,
  hasInterruptingReason,
  updateSessionFromEvent,
} from './state.mjs';

export const ENGINE_VERSION = ENGINE_CONTRACT_VERSION;

const VALID_ENGINE_MODES = new Set(['active', 'silent', 'off', 'replay']);
const ARMABLE_SUPPRESSION_REASONS = new Set([
  'cooldown',
  'session_limit',
  'turn_budget_exhausted',
  'start_budget_exhausted',
]);

function mergeBudgets(capBudgets) {
  return {
    start: { ...DEFAULT_BUDGETS.start, ...(capBudgets?.start ?? {}) },
    mid_session: { ...DEFAULT_BUDGETS.mid_session, ...(capBudgets?.mid_session ?? {}) },
    retries: { ...DEFAULT_BUDGETS.retries, ...(capBudgets?.retries ?? {}) },
    parent_task_limits: {
      ...DEFAULT_BUDGETS.parent_task_limits,
      ...(capBudgets?.parent_task_limits ?? {}),
    },
  };
}

function mergeConflictResolution(capConflict) {
  return {
    ...DEFAULT_CONFLICT_RESOLUTION,
    ...(capConflict ?? {}),
  };
}

function describeActionForRule(rule, budgets) {
  if (Object.hasOwn(rule.do, 'refuse')) {
    return {
      action_type: 'refuse',
      target: rule.when.event === 'tool_call' ? 'call' : 'finish',
      prompt_position: 'refusal',
      template: rule.do.refuse,
    };
  }
  if (Object.hasOwn(rule.do, 'change')) {
    const transform = typeof rule.do.change === 'string' ? rule.do.change : rule.do.change.transform;
    const transform_params = typeof rule.do.change === 'string' ? undefined : rule.do.change.params;
    return {
      action_type: 'change',
      target: rule.when.event === 'tool_call' ? 'input' : 'output',
      prompt_position: 'tool_result',
      transform,
      transform_params,
    };
  }
  if (Object.hasOwn(rule.do, 'review')) {
    return {
      action_type: 'review',
      target: 'review',
      prompt_position: 'subsession',
      template: rule.do.review,
    };
  }
  const promptPosition =
    rule.when.event === 'start'
      ? 'start_prefix'
      : rule.when.event === 'tool_call'
        ? 'tool_result'
        : budgets.mid_session.append_at_turn_tail
          ? 'turn_tail'
          : 'tool_result';
  return {
    action_type: 'tell',
    target: rule.when.event === 'start' ? 'start' : 'output',
    prompt_position: promptPosition,
    template: rule.do.tell,
  };
}

function evaluateRuleTrigger(resolvedRule, event, session, registry, obligationsMap = session.obligations) {
  const { rule } = resolvedRule;
  const w = rule.when;

  if (w.event !== event.type) return { matched: false };
  if (event.type === 'finish' && event.finish_status !== 'attempt') return { matched: false };

  if (w.role) {
    const roles = Array.isArray(w.role) ? w.role : [w.role];
    if (!roles.includes(event.role)) return { matched: false };
  }

  if (w.model && !matchesModelCondition(w.model, session.model)) {
    return { matched: false };
  }

  if (w.tool && !w.tool.includes(event.tool)) return { matched: false };

  if (w.path) {
    const pats = Array.isArray(w.path) ? w.path : [w.path];
    // A file behind a link has two names in the project. A rule can use either.
    const paths = [event.path, event.observations?.facts?.real_path].filter(Boolean);
    if (!paths.some((path) => pats.some((p) => globMatch(p, path)))) return { matched: false };
  }

  if (w.command) {
    const pats = Array.isArray(w.command) ? w.command : [w.command];
    if (!event.command || !pats.some((p) => commandMatch(p, event.command))) return { matched: false };
  }

  if (w.verdict && event.verdict !== w.verdict) return { matched: false };
  if (w.finish_kind && event.finish_kind !== w.finish_kind) return { matched: false };

  if (w.detector) {
    const det = registry.getDetector(w.detector);
    if (!det || typeof det.run !== 'function') return { matched: false };
    const stateView = createDetectorStateView(session, event, {
      obligationsMap,
      rule,
      openOrigins: openOriginsOf(rule, obligationsMap),
    });
    const out = det.run(event, stateView, w.params);
    if (event.type === 'tool_result' && rule.expect && (det.recheckAtFinish || det.events?.includes('finish'))) {
      const deferred = obligationsMap === session.observerObligations
        ? session.deferredObserverTriggers : session.deferredTriggers;
      if (out?.unverifiable || (det.recheckAtFinish && rule.if_ignored)) deferred.add(resolvedRule);
      else deferred.delete(resolvedRule);
    }
    if (typeof out === 'boolean') {
      return { matched: out, detectorFacts: null };
    }
    if (out && typeof out === 'object') {
      const matched = out.matched === true;
      const detectorFacts = out.facts && typeof out.facts === 'object' && !Array.isArray(out.facts) ? out.facts : null;
      return { matched, unknown: out.unknown === true, detectorFacts, detectorOrigin: out.origin, additionalMatches: out.additionalMatches };
    }
    return { matched: false };
  }

  return { matched: true, detectorFacts: null };
}

// Give each check in a batched result its own record and expectation. All still share the rule's limits.
function* evaluateRuleTriggers(rules, event, session, registry, obligationsMap) {
  for (const resolvedRule of rules) {
    const trig = evaluateRuleTrigger(resolvedRule, event, session, registry, obligationsMap);
    yield { resolvedRule, trig };
    if (trig.matched && Array.isArray(trig.additionalMatches)) {
      for (const { origin, facts } of trig.additionalMatches) {
        yield { resolvedRule, trig: { matched: true, detectorOrigin: origin, detectorFacts: facts } };
      }
    }
  }
}

function renderTemplateForEvent(template, event, detectorFacts) {
  if (template === undefined) {
    return { text: undefined, bytes: 0, empty: false };
  }
  const mergedFacts = {
    ...(event.observations?.facts ?? {}),
    ...(detectorFacts ?? {}),
  };
  const rendered = interpolateFacts(template, mergedFacts);
  // A message that holds only facts nobody observed, such as "{review_brief}" without a brief.
  const empty = rendered.missingFacts.length > 0 &&
    interpolateFacts(template, mergedFacts, { missingFallback: '' }).text.trim() === '';
  return { text: rendered.text, bytes: rendered.bytes, empty };
}

function normalizeSilentObserverRules({
  silentObserverRules = [],
  silentObserverPacks = [],
  silentRuleIds = [],
  activeRules,
  registry,
  approvedTeamDigests,
  skipUnapprovedTeamPacks,
}) {
  const observerRules = [];
  const silentIdSet = new Set();

  if (!Array.isArray(silentRuleIds)) {
    throw new TypeError('silentRuleIds must be an array of rule IDs');
  }
  for (const id of silentRuleIds) {
    if (typeof id !== 'string' || !id.trim()) {
      throw new TypeError('silentRuleIds entries must be non-empty strings');
    }
    silentIdSet.add(id);
  }

  const remainingActive = [];
  for (const resolved of activeRules) {
    if (silentIdSet.has(resolved.rule.id)) {
      observerRules.push(resolved);
    } else {
      remainingActive.push(resolved);
    }
  }

  if (!Array.isArray(silentObserverRules)) {
    throw new TypeError('silentObserverRules must be an array');
  }
  for (let i = 0; i < silentObserverRules.length; i++) {
    const entry = silentObserverRules[i];
    const isWrapped = entry && typeof entry === 'object' && Object.hasOwn(entry, 'rule');
    const rule = isWrapped ? entry.rule : entry;
    const metadata = isWrapped ? entry : {};
    const pack = {
      schema_version: SCHEMA_VERSIONS.RULE_PACK,
      pack_id: metadata.pack_id ?? 'silent-observer',
      layer: metadata.pack_layer ?? rule?.pack ?? 'team',
      version: metadata.pack_version ?? '0.1.0',
      owner: 'silent-observer',
      ...(metadata.pack_digest != null ? { digest: metadata.pack_digest } : {}),
      rules: [rule],
    };
    const res = validateRulePack(pack, {
      registry,
      requireDetectorImpl: true,
      requireTransformImpl: true,
      // A resolved rule carries the digest of its full source pack. Only its
      // format can be checked here. Full observer packs use normal activation.
      verifyDigest: false,
    });
    if (!res.ok) {
      throw new Error(`Invalid silent observer rule at index ${i}:\n- ${res.errors.join('\n- ')}`);
    }
    if (rule.enabled === false) continue;
    observerRules.push({
      rule: { ...structuredClone(rule), pack: pack.layer },
      pack_id: pack.pack_id,
      pack_layer: pack.layer,
      pack_version: pack.version,
      pack_digest: pack.digest ?? null,
    });
  }

  if (!Array.isArray(silentObserverPacks)) {
    throw new TypeError('silentObserverPacks must be an array');
  }
  if (silentObserverPacks.length > 0) {
    const obsAct = validateRulePacksForActivation(silentObserverPacks, {
      registry,
      capabilities: DEFAULT_CAPABILITIES,
      approvedTeamDigests,
      skipUnapprovedTeamPacks,
    });
    if (!obsAct.ok) {
      throw new Error(`Silent observer pack activation failed:\n- ${obsAct.errors.join('\n- ')}`);
    }
    observerRules.push(...obsAct.activeRules);
  }

  // Active and silent versions may share an ID, but two observers would share
  // one cooldown counter and overwrite each other's obligation.
  const seen = new Set();
  for (const { rule } of observerRules) {
    if (seen.has(rule.id)) throw new Error(`Duplicate silent observer rule "${rule.id}"`);
    seen.add(rule.id);
  }
  return { activeRules: remainingActive, observerRules };
}

/**
 * Create a production Pi Modulator v2 Core Decision Engine.
 *
 * @param {{
 *   packs?: import('../contracts/types.mjs').RulePack[],
 *   disabledRules?: string[],
 *   approvedTeamDigests?: string[],
 *   skipUnapprovedTeamPacks?: boolean,
 *   registry: import('../contracts/types.mjs').RegistryInterface,
 *   capabilities: import('../contracts/types.mjs').AdapterCapabilities,
 *   mode?: 'active' | 'silent' | 'off' | 'replay',
 *   silentObserverRules?: Array<import('../contracts/types.mjs').RuleDefinition | Partial<import('../contracts/types.mjs').ResolvedRule>>,
 *   silentObserverPacks?: import('../contracts/types.mjs').RulePack[],
 *   silentRuleIds?: string[],
 *   modelProfiles?: object[], // Validated, host- and context-selected profiles
 *   timingStudy?: {arm: string, queue: object[]},
 *   microRandomize?: {seed: string, rules: object, onAssign?: (row: object) => void}, // See micro.mjs
 *   familyPolicyEnv?: Record<string, string | undefined>,
 *   recordSink?: import('../contracts/types.mjs').RecordSinkInterface | null,
 * }} options
 */
export function createEngine({
  packs = [],
  disabledRules = [],
  approvedTeamDigests = [],
  skipUnapprovedTeamPacks = false,
  registry,
  capabilities,
  mode,
  silentObserverRules = [],
  silentObserverPacks = [],
  silentRuleIds = [],
  modelProfiles = [],
  timingStudy = null,
  microRandomize = null,
  familyPolicyEnv = undefined,
  recordSink = null,
} = {}) {
  if (mode !== undefined && !VALID_ENGINE_MODES.has(mode)) {
    throw new Error(`Invalid engine mode "${mode}": expected active, silent, off, or replay`);
  }

  assertImplementsRegistry(registry);

  const capCheck = validateAdapterCapabilities(capabilities);
  if (!capCheck.ok) {
    throw new Error(`Invalid adapter capabilities:\n- ${capCheck.errors.join('\n- ')}`);
  }

  if (recordSink !== null) {
    assertImplementsRecordSink(recordSink);
  }

  const activation = validateRulePacksForActivation(packs, {
    registry,
    capabilities,
    disabledRules,
    approvedTeamDigests,
    skipUnapprovedTeamPacks,
  });
  if (!activation.ok) {
    throw new Error(`Engine activation failed:\n- ${activation.errors.join('\n- ')}`);
  }

  if (microRandomize && timingStudy) throw new Error('microRandomize cannot run inside a timing study');
  // A study may raise a session limit so that one session yields more decision points.
  const microRules = microRandomize && checkMicroPlan(microRandomize, activation.activeRules).rules;
  if (microRules && silentRuleIds.some(id => microRules[id])) throw new Error('microRandomize cannot draw a silent rule');
  const withStudyLimit = (resolved) => (microRules[resolved.rule.id]?.limit
    ? { ...resolved, rule: { ...resolved.rule, limit: { ...resolved.rule.limit, ...microRules[resolved.rule.id].limit } } }
    : resolved);
  const rules = timingStudy
    ? timingRules(activation.activeRules, timingStudy.arm === 't2-live-facts')
    : microRules ? activation.activeRules.map(withStudyLimit) : activation.activeRules;
  const observeOnly = ['t0-none', 't1-upfront', 't4-yoked-reminder'].includes(timingStudy?.arm);
  const yokedRules = timingStudy?.arm === 't4-yoked-reminder'
    ? new Map(rules.map(r => [r.rule.id, r])) : null;
  const { activeRules, observerRules } = normalizeSilentObserverRules({
    silentObserverRules,
    silentObserverPacks,
    silentRuleIds: observeOnly ? rules.map(r => r.rule.id) : silentRuleIds,
    activeRules: rules,
    registry,
    approvedTeamDigests,
    skipUnapprovedTeamPacks,
  });

  const reminders = timingStudy || !modelProfiles.length ? [] : profileRules(structuredClone(modelProfiles), {
    registry, capabilities,
    blocked: new Set([...disabledRules, ...silentRuleIds, ...activation.explain.map(r => r.rule_id),
      ...observerRules.map(r => r.rule.id)]),
  });
  const budgets = mergeBudgets(capabilities.budgets);
  const conflictResolution = mergeConflictResolution(capabilities.conflict_resolution);

  /**
   * Apply a compaction. Once no copy of a rule's reminder is left in the context, its limit and cooldown
   * start again. Only `tell` rules have reminders, so refusals, reviews and open checks keep their state.
   */
  function forgetReminders(session, seqs) {
    for (const seq of seqs) session.compactedReminders.add(seq);
    const selected = [...records.values()].filter(({ session_id, opportunity, decision }) =>
      session_id === session.sessionId && opportunity.action_type === 'tell' && decision.status === 'selected');
    const isObserver = (rec) => observerRecords.has(rec.record_id);
    const isCompacted = (rec) => session.compactedReminders.has(rec.opportunity.seq);
    // The system prompt survives a compaction. Outside active mode nobody can tell where a start rule went.
    const inSystemPrompt = (rec) => rec.mode === 'active' && rec.delivery.prompt_position === 'start_prefix';
    const kept = selected.filter((rec) => rec.delivery.status !== 'failed' && (!isCompacted(rec) || inSystemPrompt(rec)));
    // A failed delivery counts here: after a resume, the text came from an earlier message.
    for (const rec of selected.filter(isCompacted)) {
      const { rule_id: ruleId } = rec.opportunity;
      if (kept.some((other) => other.opportunity.rule_id === ruleId && isObserver(other) === isObserver(rec))) continue;
      // A withheld reminder has no message to compact. Keep a randomized rule's limits in every arm.
      if (microRules?.[ruleId]) continue;
      (isObserver(rec) ? session.observerRuleState : session.ruleState).delete(ruleId);
    }
    // The start budget limits the start text in the context. The budget of a turn stays spent.
    const start = kept.filter((rec) => rec.opportunity.event_type === 'start' && !isObserver(rec));
    const sum = (count) => start.reduce((total, rec) => total + count(rec.delivery.proposed_bytes), 0);
    session.startBudgetUsed = {
      bytes: sum((bytes) => bytes),
      tokens: sum(estimateTokens),
      messages: start.length,
      consumers: start.map((rec) => rec.opportunity.rule_id),
    };
  }

  function shouldArmExpectation(actionType, status, reason) {
    if (status === 'selected') return true;
    if (actionType === 'review') return false;
    // Missing text suppresses only the message. The rule still matched.
    if (reason === 'facts_unavailable') return true;
    return conflictResolution.message_cap_exempts_obligation_arming !== false &&
      ARMABLE_SUPPRESSION_REASONS.has(reason);
  }

  const pinnedMode = mode;

  const sessions = new Map();
  const records = new Map();
  const observerRecords = new Map();
  const obligationByRecordId = new Map();
  let recordCounter = 0;
  let observerRecordCounter = 0;
  let pendingWrite;
  let sinkError;

  function getOrCreateSession(sessionId) {
    let s = sessions.get(sessionId);
    if (!s) {
      s = createSessionState(sessionId);
      sessions.set(sessionId, s);
    }
    return s;
  }

  function effectiveModeForSession(session) {
    if (pinnedMode !== undefined) return pinnedMode;
    return session.modeOverride ?? 'active';
  }

  function resolveEffectiveTellTemplate(resolvedRule, template, session) {
    if (timingStudy || template === undefined) return template;
    if (
      resolvedRule.pack_layer === 'stack' &&
      resolvedRule.pack_id === 'pathguided-stack-uv' &&
      resolvedRule.rule.id === 'python-env' &&
      resolveFamilyPolicy(session.model, { env: familyPolicyEnv ?? process.env }).settings.uv_explicit_policy === true
    ) {
      return META_UV_EXPLICIT_POLICY_TELL;
    }
    return template;
  }

  function saveRecordToMap(targetMap, record) {
    if (sinkError) throw sinkError;
    if (recordSink) {
      const write = () => {
        if (!sinkError) return recordSink.write(structuredClone(record));
      };
      const res = pendingWrite ? pendingWrite.then(write) : write();
      if (res) {
        pendingWrite = Promise.resolve(res).catch((err) => {
          sinkError = err instanceof Error ? err : new Error('Record sink failed', { cause: err });
        });
      }
    }
    targetMap.set(record.record_id, record);
    if (targetMap !== records) {
      records.set(record.record_id, record);
    }
  }

  // A terminal event can include usage without triggering another rule. The
  // scorecard takes the latest event's total, including ties at the same seq.
  function finalizeCosts(session) {
    const total = buildTotalCostSnapshot(session);
    for (const id of [...session.latestActiveIds, ...session.latestObserverIds]) {
      const record = records.get(id);
      const next = { ...record, cost: { ...record.cost, total } };
      const check = validateRecord(next);
      if (!check.ok) throw new Error(`Invalid final cost for "${id}": ${check.errors.join('; ')}`);
      saveRecordToMap(observerRecords.has(id) ? observerRecords : records, next);
    }
    session.latestActiveIds = [];
    session.latestObserverIds = [];
  }

  function snapshotRecords(source) {
    const snapshot = structuredClone([...source.values()]);
    if (pinnedMode !== 'replay') return snapshot;

    // An offline stream can end without a terminal event. Include usage since
    // the last match without closing obligations or writing to the record sink.
    for (const record of snapshot) {
      const session = sessions.get(record.session_id);
      if (session.latestActiveIds.includes(record.record_id) || session.latestObserverIds.includes(record.record_id)) {
        record.cost.total = buildTotalCostSnapshot(session);
      }
    }
    return snapshot;
  }

  function buildRecord({
    recordId,
    session,
    event,
    recordMode,
    resolvedRule,
    actionType,
    target,
    promptPosition,
    proposedBytes,
    decisionStatus,
    suppressionReason,
    supersededByRuleId,
    budgetSlotConsumerRuleId,
    combinedWithRuleIds,
    obligationArmed,
    obligationId,
    expectedWithinTurns,
    deadlineTurn,
    trace,
  }) {
    const deliveryStatus = decisionStatus === 'suppressed' ? 'not_attempted' : 'proposed';
    const interrupted = hasInterruptingReason(trace);
    const initialResponseStatus = obligationArmed
      ? interrupted && trace.incomplete_reasons?.includes('missing_observations')
        ? 'unknown'
        : 'incomplete'
      : 'none';

    const response = {
      status: initialResponseStatus,
    };
    if (obligationArmed) {
      response.expected_within_turns = expectedWithinTurns ?? null;
      if (interrupted) response.interrupted_at_turn = event.turn;
      if (deadlineTurn !== null && deadlineTurn !== undefined) {
        response.deadline_turn = deadlineTurn;
      }
      response.cleared_finish_gate = false;
    }

    const decisionObj = {
      status: decisionStatus,
      suppression_reason: decisionStatus === 'suppressed' ? suppressionReason : null,
      ...(supersededByRuleId ? { superseded_by_rule_id: supersededByRuleId } : {}),
      ...(budgetSlotConsumerRuleId !== undefined && decisionStatus === 'suppressed'
        ? { budget_slot_consumer_rule_id: budgetSlotConsumerRuleId }
        : {}),
      ...(combinedWithRuleIds && combinedWithRuleIds.length > 0
        ? { combined_with_rule_ids: combinedWithRuleIds }
        : {}),
    };

    const rec = {
      schema_version: SCHEMA_VERSIONS.RECORD,
      record_id: recordId,
      session_id: event.session_id,
      phase: event.phase,
      role: event.role,
      mode: recordMode,
      opportunity: {
        event_type: event.type,
        turn: event.turn,
        seq: event.seq,
        call_id: event.call_id ?? null,
        rule_id: resolvedRule.rule.id,
        pack_id: resolvedRule.pack_id,
        pack_layer: resolvedRule.pack_layer,
        pack_version: resolvedRule.pack_version,
        pack_digest: resolvedRule.pack_digest ?? null,
        engine_version: ENGINE_VERSION,
        model: session.model,
        ...(session.normalizedModel ? { normalized_model: session.normalizedModel } : {}),
        action_type: actionType,
        target,
        obligation_armed: Boolean(obligationArmed),
        obligation_id: obligationArmed ? obligationId : null,
      },
      decision: decisionObj,
      delivery: {
        status: deliveryStatus,
        injected_bytes: 0,
        proposed_bytes: proposedBytes,
        prompt_position: promptPosition,
      },
      response,
      cost: {
        direct: buildDirectCost(event, 0),
        total: buildTotalCostSnapshot(session),
      },
      trace,
    };

    const check = validateRecord(rec);
    if (!check.ok) {
      throw new Error(`Engine produced invalid record "${recordId}":\n- ${check.errors.join('\n- ')}`);
    }
    return rec;
  }

  function isChildInterruption(session, event) {
    // A reviewer can time out under the builder's session ID. Repair still
    // needs the builder's pending checks after the review has ended.
    return event.role === 'review' && event.finish_kind === 'review_verdict' &&
      session.retryCounts.reviewPasses > 0 && ['timeout', 'cancelled'].includes(event.finish_status) &&
      event.review_result?.verdict === event.finish_status;
  }

  function evaluateSilentObservers(session, event) {
    if (observerRules.length === 0) return [];

    const emitted = [];
    const saveObserverRec = (rec) => saveRecordToMap(observerRecords, rec);

    // 1. Evaluate existing open observer obligations on this event.
    evaluateObligationsForEvent({
      session,
      obligationsMap: session.observerObligations,
      supersededRevisionsMap: session.observerSupersededRevisions,
      event,
      registry,
      recordStore: records,
      saveRecord: saveObserverRec,
      mode: 'silent',
    });

    // 2. Finalize observer obligations on session end.
    if (event.type === 'finish' && event.finish_status !== 'attempt') {
      if (isChildInterruption(session, event)) return emitted;
      finalizeObligationsOnFinish({
        session,
        obligationsMap: session.observerObligations,
        event,
        recordStore: records,
        saveRecord: saveObserverRec,
      });
      return emitted;
    }

    // Snapshot pending escalations before arming any new review on this attempt.
    const pending = event.type === 'finish' ? getUnresolvedFinishObligations(session.observerObligations) : [];
    const ordinaryReply =
      event.type === 'finish' &&
      event.role === 'chat' &&
      (event.finish_kind === 'reply' || event.finish_kind === undefined);

    // Each observer tracks its own cooldown and session limit.
    const eligible = ordinaryReply ? [] : observerRules.filter(({ rule }) => !pending.some(obl => obl.ruleId === rule.id));
    for (const { resolvedRule, trig } of evaluateRuleTriggers(eligible, event, session, registry, session.observerObligations)) {
      if (!trig.matched) continue;
      const { rule } = resolvedRule;

      const info = describeActionForRule(rule, budgets);
      const rendered = renderTemplateForEvent(
        resolveEffectiveTellTemplate(resolvedRule, info.template, session),
        event,
        trig.detectorFacts,
      );

      // Check only this observer rule's own per-rule limits (zero interference with active pack).
      const rs = getOrCreateRuleState(session.observerRuleState, rule.id);
      let suppressionReason = null;
      if (info.action_type === 'tell' && rendered.empty) {
        suppressionReason = 'facts_unavailable';
      } else if (typeof rule.limit?.per_session === 'number' && rs.sessionCount >= rule.limit.per_session) {
        suppressionReason = 'session_limit';
      } else {
        const defaultCd = info.action_type === 'tell' ? budgets.mid_session.default_cooldown_turns : 0;
        const cd = typeof rule.limit?.cooldown_turns === 'number' ? rule.limit.cooldown_turns : defaultCd;
        if (cd > 0 && rs.lastSelectedTurn !== null && event.turn - rs.lastSelectedTurn < cd) {
          suppressionReason = 'cooldown';
        }
      }

      const decisionStatus = suppressionReason ? 'suppressed' : 'selected';
      if (decisionStatus === 'selected') {
        rs.sessionCount += 1;
        rs.lastSelectedTurn = event.turn;
      }

      const recordId = boundedId('obs', event.session_id, ++observerRecordCounter);
      let armedObligation = null;
      if (rule.expect && shouldArmExpectation(info.action_type, decisionStatus, suppressionReason)) {
        armedObligation = armOrResetObligation({
          session,
          obligationsMap: session.observerObligations,
          supersededRevisionsMap: session.observerSupersededRevisions,
          resolvedRule,
          event,
          detectorOrigin: trig.detectorOrigin,
          detectorFacts: trig.detectorFacts,
          recordId,
          recordStore: records,
          saveRecord: saveObserverRec,
          isObserver: true,
        });
      }

      const trace = buildTraceForEvent(event);
      const rec = buildRecord({
        recordId,
        session,
        event,
        recordMode: 'silent',
        resolvedRule,
        actionType: info.action_type,
        target: info.target,
        promptPosition: info.prompt_position,
        proposedBytes: rendered.bytes,
        decisionStatus,
        suppressionReason,
        obligationArmed: Boolean(armedObligation),
        obligationId: armedObligation?.obligationId ?? null,
        expectedWithinTurns: rule.expect?.within_turns ?? null,
        deadlineTurn: armedObligation?.deadlineTurn ?? null,
        trace,
      });

      saveObserverRec(rec);
      emitted.push(structuredClone(rec));
    }

    // Proposed escalations never block the active session.
    for (const obl of pending) {
      const { resolvedRule } = obl;
      const rendered = renderTemplateForEvent(resolvedRule.rule.if_ignored.refuse, event, obl.facts);
      const recordId = boundedId('obs', event.session_id, ++observerRecordCounter);
      linkRecordToObligation(obl, recordId);

      const trace = buildTraceForEvent(event);
      const rec = buildRecord({
        recordId,
        session,
        event,
        recordMode: 'silent',
        resolvedRule,
        actionType: 'refuse',
        target: 'finish',
        promptPosition: 'refusal',
        proposedBytes: rendered.bytes,
        decisionStatus: 'selected',
        suppressionReason: null,
        obligationArmed: true,
        obligationId: obl.obligationId,
        expectedWithinTurns: obl.withinTurns,
        deadlineTurn: obl.deadlineTurn,
        trace,
      });
      saveObserverRec(rec);
      emitted.push(structuredClone(rec));
    }

    if (emitted.length) session.latestObserverIds = emitted.map((rec) => rec.record_id);
    return emitted;
  }

  return {
    version: ENGINE_VERSION,

    evaluate(event, { skipModelProfiles = false } = {}) {
      const evCheck = validateEvent(event);
      if (!evCheck.ok) {
        throw new Error(`Invalid event:\n- ${evCheck.errors.join('\n- ')}`);
      }

      const session = getOrCreateSession(event.session_id);
      updateSessionFromEvent(session, event, {
        chargeReviewsAndRetries: budgets.parent_task_limits.charge_reviews_and_retries !== false,
      });
      if (event.compacted_reminders) forgetReminders(session, event.compacted_reminders);

      const currentMode = effectiveModeForSession(session);
      if (currentMode === 'off') {
        return {
          session_id: event.session_id,
          turn: event.turn,
          seq: event.seq,
          mode: 'off',
          actions: [],
          records: [],
        };
      }

      const saveActiveRec = (rec) => saveRecordToMap(records, rec);

      // 1. Evaluate open active obligations against this event.
      evaluateObligationsForEvent({
        session,
        obligationsMap: session.obligations,
        supersededRevisionsMap: session.supersededRevisions,
        event,
        registry,
        recordStore: records,
        saveRecord: saveActiveRec,
        mode: currentMode,
      });

      // 2. Non-attempt finishes retire the pending obligations for this session.
      if (event.type === 'finish' && event.finish_status !== 'attempt') {
        const childInterrupted = isChildInterruption(session, event);
        if (!childInterrupted) {
          finalizeObligationsOnFinish({
            session,
            obligationsMap: session.obligations,
            event,
            recordStore: records,
            saveRecord: saveActiveRec,
          });
        }
        const observerEmitted = evaluateSilentObservers(session, event);
        if (!childInterrupted) finalizeCosts(session);
        return {
          session_id: event.session_id,
          turn: event.turn,
          seq: event.seq,
          mode: currentMode,
          actions: [],
          records: observerEmitted,
        };
      }

      // 3. Role gating: in `chat`, ordinary replies (`finish_kind: 'reply'` or omitted) end the turn
      // without running `build`/`review` finish gates UNLESS an active obligation is open.
      const isOrdinaryChatReply =
        event.type === 'finish' &&
        event.role === 'chat' &&
        (event.finish_kind === 'reply' || event.finish_kind === undefined);

      if (isOrdinaryChatReply && getUnresolvedFinishObligations(session.obligations).length === 0) {
        const observerEmitted = evaluateSilentObservers(session, event);
        return {
          session_id: event.session_id,
          turn: event.turn,
          seq: event.seq,
          mode: currentMode,
          actions: [],
          records: observerEmitted,
        };
      }

      // 4. Match active rules against the event (skip non-obligation finish gates on ordinary chat replies).
      const matchedCandidates = [];
      let reviewUndetermined = false;
      if (!isOrdinaryChatReply) {
        for (const { resolvedRule, trig } of evaluateRuleTriggers(activeRules, event, session, registry)) {
          if (!trig.matched) {
            // There are changes, but not enough evidence to tell whether they need a review.
            if (trig.unknown && Object.hasOwn(resolvedRule.rule.do, 'review')) {
              reviewUndetermined ||= session.hasUncommittedChanges ||
                event.observations?.git?.unreviewable_commits === true;
            }
            continue;
          }

          const info = describeActionForRule(resolvedRule.rule, budgets);
          const effectiveTemplate = resolveEffectiveTellTemplate(resolvedRule, info.template, session);
          // A study arm may carry its own wording in place of the template.
          const studyArm = microRandomize?.rules[resolvedRule.rule.id] && event.type === 'tool_result'
            ? microArm(microRandomize, event.session_id, resolvedRule.rule.id, event.seq) : undefined;
          const arms = studyArm && microRandomize.rules[resolvedRule.rule.id].arms;
          const shipped = renderTemplateForEvent(effectiveTemplate, event, trig.detectorFacts);
          const rendered = typeof arms?.[studyArm] === 'string'
            ? renderTemplateForEvent(arms[studyArm], event, trig.detectorFacts) : shipped;
          // Every arm claims the bytes of the longest wording and shares the shipped text's facts
          // check. Otherwise the wording could decide whether the reminder is selected at all.
          const armBytes = !arms ? rendered.bytes : Math.max(shipped.bytes, ...Object.values(arms)
            .filter(text => typeof text === 'string').map(text => renderTemplateForEvent(text, event, trig.detectorFacts).bytes));

          matchedCandidates.push({
            resolvedRule,
            ...(studyArm ? { studyArm, withhold: arms[studyArm] === null } : {}),
            facts_unavailable: info.action_type === 'tell' && shipped.empty,
            action_type: info.action_type,
            target: info.target,
            prompt_position: info.prompt_position,
            message: rendered.text,
            proposed_bytes: armBytes,
            transform: info.transform,
            transform_params: info.transform_params,
            obligation: null,
            detectorOrigin: trig.detectorOrigin,
            detectorFacts: trig.detectorFacts,
          });
        }
      }

      // 5. Resolve conflicts & budgets by event type.
      let resolvedOutcomes = [];
      let observerEmitted;
      let remainingGaps = [];

      if (event.type === 'start') {
        resolvedOutcomes = resolveStartCandidates({
          candidates: matchedCandidates,
          session,
          event,
          budgets,
          conflictResolution,
        });
      } else if (event.type === 'tool_call') {
        resolvedOutcomes = resolveToolCallCandidates({
          candidates: matchedCandidates,
          session,
          event,
          budgets,
          conflictResolution,
        });
      } else if (event.type === 'tool_result' && yokedRules) {
        observerEmitted = evaluateSilentObservers(session, event);
        resolvedOutcomes = resolveYokedMessages({
          event, session, observations: observerEmitted, queue: timingStudy.queue,
          rules: yokedRules, budgets, conflictResolution,
        });
      } else if (event.type === 'tool_result') {
        resolvedOutcomes = resolveToolResultCandidates({
          candidates: matchedCandidates,
          session,
          event,
          budgets,
          conflictResolution,
        });
      } else if (event.type === 'finish') {
        const unresolvedObligations = getUnresolvedFinishObligations(session.obligations);
        const unresolvedRuleIds = new Set(unresolvedObligations.map((o) => o.ruleId));

        const obligationRefuseCandidates = unresolvedObligations.map((obl) => {
          const rendered = renderTemplateForEvent(obl.resolvedRule.rule.if_ignored.refuse, event, obl.facts);
          return {
            resolvedRule: obl.resolvedRule,
            action_type: 'refuse',
            target: 'finish',
            prompt_position: 'refusal',
            message: rendered.text,
            proposed_bytes: rendered.bytes,
            obligation: obl,
          };
        });

        const directRefuseCandidates = matchedCandidates.filter(
          (c) => c.action_type === 'refuse' && !unresolvedRuleIds.has(c.resolvedRule.rule.id),
        );
        const reviewCandidates = matchedCandidates.filter((c) => c.action_type === 'review');

        const finishResolution = resolveFinishCandidates({
          refuseCandidates: [...obligationRefuseCandidates, ...directRefuseCandidates],
          reviewCandidates,
          unresolvedObligations,
          session,
          event,
          budgets,
          conflictResolution,
        });
        resolvedOutcomes = finishResolution.results;
        remainingGaps = finishResolution.remainingGaps;
      }

      // Resolve additional reminders last, with only the remaining message
      // budget. Never rearrange the normal rules or their obligations.
      if (!skipModelProfiles && reminders.length && (event.type === 'start' || event.type === 'tool_result')) {
        const candidates = [];
        for (const resolvedRule of reminders) {
          if (resolvedRule.profileModel !== session.model) continue;
          const trig = evaluateRuleTrigger(resolvedRule, event, session, registry);
          if (!trig.matched) continue;
          const { rule, escalation } = resolvedRule;
          const count = session.ruleState.get(rule.id)?.sessionCount ?? 0;
          const info = describeActionForRule(rule, budgets);
          const template = escalation && count >= escalation.after ? escalation.tell : info.template;
          const rendered = renderTemplateForEvent(template, event, trig.detectorFacts);
          candidates.push({ resolvedRule, ...info, message: rendered.text, proposed_bytes: rendered.bytes,
            facts_unavailable: rendered.empty, detectorFacts: trig.detectorFacts });
        }
        const resolve = event.type === 'start' ? resolveStartCandidates : resolveToolResultCandidates;
        if (candidates.length) resolvedOutcomes.push(...resolve({ candidates, session, event, budgets, conflictResolution }));
      }

      // 6. Emit records, arm/reset obligations, and construct actions.
      const proposedActions = [];
      const emittedRecords = [];
      const traceBase = buildTraceForEvent(event);

      for (const item of resolvedOutcomes) {
        const cand = item.candidate;
        const { resolvedRule } = cand;
        const { rule } = resolvedRule;

        const recordId = boundedId('rec', event.session_id, ++recordCounter);
        // The draw counts only where the reminder would have been sent. A withheld reminder keeps
        // its limit, cooldown and expectation, so every arm meets the same later decision points.
        const drawn = cand.studyArm !== undefined && item.status === 'selected';
        const withheld = drawn && cand.withhold;
        if (drawn) {
          microRandomize.onAssign?.({ session_id: event.session_id, rule_id: rule.id, arm: cand.studyArm, turn: event.turn, seq: event.seq });
        }

        if (cand.action_type === 'review' && item.status === 'selected') {
          session.pendingReview = { recordId, diffSha256: event.observations?.git?.review_sha256 ?? session.lastDiffSha256 };
        }

        // If a tool_call is refused in active mode, it will not execute, so remove it from openToolCalls.
        if (
          currentMode === 'active' &&
          event.type === 'tool_call' &&
          cand.action_type === 'refuse' &&
          item.status === 'selected' &&
          event.call_id
        ) {
          session.openToolCalls.delete(event.call_id);
        }

        // Arm or link obligation:
        // - Obligation escalations on finish link to their existing open obligation.
        // - Tell/change rules with `expect` arm/reset even when suppressed by cooldown/session/turn/start cap.
        // - Review rules with `expect` arm only when selected (review actually launches).
        let obligation = cand.obligation ?? null;
        if (obligation) {
          linkRecordToObligation(obligation, recordId);
        } else if (rule.expect && shouldArmExpectation(cand.action_type, item.status, item.suppression_reason)) {
          obligation = armOrResetObligation({
            session,
            obligationsMap: session.obligations,
            supersededRevisionsMap: session.supersededRevisions,
            resolvedRule,
            event,
            detectorOrigin: cand.detectorOrigin,
            detectorFacts: cand.detectorFacts,
            recordId,
            recordStore: records,
            saveRecord: saveActiveRec,
            isObserver: false,
          });
        }

        if (obligation) {
          obligationByRecordId.set(recordId, {
            sessionId: event.session_id,
            obligationId: obligation.obligationId,
            actionType: cand.action_type,
          });
        }

        const rec = buildRecord({
          recordId,
          session,
          event,
          recordMode: currentMode,
          resolvedRule,
          actionType: cand.action_type,
          target: cand.target,
          promptPosition: cand.prompt_position,
          proposedBytes: cand.proposed_bytes,
          decisionStatus: withheld ? 'suppressed' : item.status,
          suppressionReason: withheld ? 'study_withheld' : item.suppression_reason ?? null,
          supersededByRuleId: item.superseded_by_rule_id,
          budgetSlotConsumerRuleId: item.budget_slot_consumer_rule_id,
          combinedWithRuleIds: item.combined_with_rule_ids,
          obligationArmed: Boolean(obligation),
          obligationId: obligation?.obligationId ?? null,
          expectedWithinTurns: obligation?.withinTurns ?? rule.expect?.within_turns ?? null,
          deadlineTurn: obligation?.deadlineTurn ?? null,
          trace: structuredClone(traceBase),
        });

        saveActiveRec(rec);
        emittedRecords.push(structuredClone(rec));

        if (item.status === 'selected' && !withheld) {
          proposedActions.push({
            record_id: recordId,
            rule_id: rule.id,
            pack_id: resolvedRule.pack_id,
            pack_layer: resolvedRule.pack_layer,
            pack_version: resolvedRule.pack_version,
            action_type: cand.action_type,
            target: cand.target,
            ...(cand.message !== undefined ? { message: cand.message } : {}),
            ...(cand.transform ? { transform: cand.transform } : {}),
            ...(cand.transform_params ? { transform_params: structuredClone(cand.transform_params) } : {}),
            ...(item.combined_rule_ids ? { combined_rule_ids: [...item.combined_rule_ids] } : {}),
            prompt_position: cand.prompt_position,
            proposed_bytes: cand.proposed_bytes,
          });
        }
      }

      // 7. Run isolated per-rule silent observers (zero interference on active budgets/decisions).
      if (emittedRecords.length) session.latestActiveIds = emittedRecords.map((rec) => rec.record_id);
      observerEmitted ??= evaluateSilentObservers(session, event);
      if (observerEmitted.length > 0) {
        emittedRecords.push(...observerEmitted);
      }

      // In `silent` and `replay` modes, the engine never emits executable actions
      // (cannot emit prompts, rewrite inputs/outputs, block calls/finishes, or launch reviews).
      const isExecutable = currentMode === 'active';
      return {
        session_id: event.session_id,
        turn: event.turn,
        seq: event.seq,
        mode: currentMode,
        actions: isExecutable ? proposedActions : [],
        ...(!isExecutable && proposedActions.length > 0 ? { proposed_actions: proposedActions } : {}),
        ...(remainingGaps.length > 0 ? { remaining_gaps: remainingGaps } : {}),
        ...(reviewUndetermined ? { review_undetermined: true } : {}),
        records: emittedRecords,
      };
    },

    reportDelivery(outcomes) {
      if (!Array.isArray(outcomes)) {
        throw new TypeError('reportDelivery expects an array of delivery outcomes');
      }

      const updates = new Map();
      for (const out of outcomes) {
        if (!out || typeof out !== 'object') {
          throw new TypeError('Each delivery outcome must be an object');
        }
        let recordId = out.record_id;
        if (recordId === undefined) {
          const pending = [...records.values()].filter(
            (r) =>
              !observerRecords.has(r.record_id) &&
              r.opportunity.rule_id === out.rule_id &&
              r.delivery.status === 'proposed',
          );
          if (pending.length !== 1) {
            throw new Error(
              `Expected a unique pending record for rule "${out.rule_id}", found ${pending.length}; supply record_id`,
            );
          }
          recordId = pending[0].record_id;
        }

        const rec = records.get(recordId);
        if (
          !rec ||
          rec.opportunity.rule_id !== out.rule_id ||
          rec.delivery.status !== 'proposed' ||
          updates.has(recordId)
        ) {
          throw new Error(`No matching pending delivery for record "${recordId}" (rule "${out.rule_id}")`);
        }

        // Silent and replay modes forbid delivery or non-zero injected bytes.
        if (rec.mode === 'silent' || rec.mode === 'replay') {
          if (out.status !== 'proposed' || out.injected_bytes !== 0) {
            throw new Error(
              `Invalid delivery outcome for ${rec.mode} record "${recordId}": mode "${rec.mode}" forbids delivery`,
            );
          }
        }

        const next = structuredClone(rec);
        next.delivery.status = out.status;
        next.delivery.injected_bytes = out.injected_bytes;
        next.cost.direct.injected_bytes = out.injected_bytes;
        for (const field of ['failure_reason', 'stored_artifact_path', 'input_rewrite', 'prompt_position']) {
          if (Object.hasOwn(out, field)) {
            next.delivery[field] = structuredClone(out[field]);
          }
        }

        const check = validateRecord(next);
        if (!check.ok) {
          throw new Error(`Invalid delivery outcome for "${recordId}": ${check.errors.join('; ')}`);
        }
        updates.set(recordId, next);
      }

      for (const [recordId, next] of updates.entries()) {
        saveRecordToMap(records, next);

        const session = sessions.get(next.session_id);
        if (session) {
          if (next.delivery.status === 'delivered') {
            const rs = getOrCreateRuleState(session.ruleState, next.opportunity.rule_id);
            rs.lastDeliveredTurn = next.opportunity.turn;
          } else if (next.delivery.status === 'failed') {
            if (session.pendingReview?.recordId === recordId) session.pendingReview = null;
            const meta = obligationByRecordId.get(recordId);
            if (meta && meta.actionType === 'review') {
              markObligationDeliveryFailed({
                obligationsMap: session.obligations,
                obligationId: meta.obligationId,
                reason: `Review delivery failed: ${next.delivery.failure_reason}`,
                recordStore: records,
                saveRecord: (r) => saveRecordToMap(records, r),
                closeObligation: true,
              });
            }
          }
        }
      }
    },

    async flushRecords() {
      await pendingWrite;
      if (sinkError) throw sinkError;
    },

    getRecords() {
      return snapshotRecords(records);
    },

    getObserverRecords() {
      return snapshotRecords(observerRecords);
    },

    getOpenObligations(sessionId) {
      const session = sessions.get(sessionId);
      if (!session) return [];
      const open = [];
      for (const obl of session.obligations.values()) {
        if (!obl.cleared) {
          open.push({
            obligation_id: obl.obligationId,
            rule_id: obl.ruleId,
            anchor_turn: obl.anchorTurn,
            within_turns: obl.withinTurns,
            deadline_turn: obl.deadlineTurn,
            origin: structuredClone(obl.origin),
          });
        }
      }
      return open;
    },

    /** Record the test runs of two sessions on the same files together. */
    shareTestHistory(sessionId, otherSessionId) {
      getOrCreateSession(sessionId).testHistory = getOrCreateSession(otherSessionId).testHistory;
    },

    /**
     * Continue in the session of `event` with the finish checks that another session leaves open.
     * `event` gives only the session, turn and seq.
     */
    adoptOpenChecks(fromSessionId, event) {
      const from = sessions.get(fromSessionId);
      const session = sessions.get(event.session_id);
      if (!from || !session) return;
      adoptObligations({
        from, session, event, recordStore: records, saveRecord: (rec) => saveRecordToMap(records, rec),
      });
    },

    /**
     * Resolve a session's open finish checks with a check that ran in another session on the same
     * files. The event does not count as work in this session and triggers no rule.
     */
    applySharedCheck(event) {
      const session = sessions.get(event.session_id);
      if (!session) return;
      evaluateObligationsForEvent({
        session,
        obligationsMap: new Map(getUnresolvedFinishObligations(session.obligations).map((obl) => [obl.key, obl])),
        supersededRevisionsMap: session.supersededRevisions,
        event,
        registry,
        recordStore: records,
        saveRecord: (rec) => saveRecordToMap(records, rec),
        mode: effectiveModeForSession(session),
      });
    },

    getActivationWarnings() {
      return [...activation.warnings];
    },

    // Adapters can restrict fact collection to the current route. A null
    // model requests only ordinary rules and observers.
    usesDetector(name, params = {}, { model, role } = {}) {
      const matches = ({ rule }) => rule.when.detector === name &&
        Object.entries(params).every(([key, value]) => rule.when.params?.[key] === value);
      return activeRules.some(matches) || observerRules.some(matches) ||
        reminders.some(r => (model === undefined || r.profileModel === model) &&
          (role === undefined || r.rule.when.role === role) && matches(r));
    },

    explain() {
      return structuredClone([...activation.explain, ...reminders.map(({ rule, profileModel, pack_id, pack_digest }) =>
        ({ rule_id: rule.id, pack_id, pack_digest, model: profileModel, role: rule.when.role, status: 'conditional' }))]);
    },
  };
}

/**
 * Class wrapper around `createEngine` conforming to `EngineInterface` (`assertImplementsEngine`).
 */
export class Engine {
  constructor(options = {}) {
    const instance = createEngine(options);
    this.version = instance.version;
    this.evaluate = instance.evaluate.bind(instance);
    this.reportDelivery = instance.reportDelivery.bind(instance);
    this.flushRecords = instance.flushRecords.bind(instance);
    this.getRecords = instance.getRecords.bind(instance);
    this.getObserverRecords = instance.getObserverRecords.bind(instance);
    this.getOpenObligations = instance.getOpenObligations.bind(instance);
    this.shareTestHistory = instance.shareTestHistory.bind(instance);
    this.adoptOpenChecks = instance.adoptOpenChecks.bind(instance);
    this.applySharedCheck = instance.applySharedCheck.bind(instance);
    this.getActivationWarnings = instance.getActivationWarnings.bind(instance);
    this.usesDetector = instance.usesDetector.bind(instance);
    this.explain = instance.explain.bind(instance);
  }
}
