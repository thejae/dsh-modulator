// Full obligation lifecycle management for Pi Modulator v2 Core Engine.
// Pure, deterministic, zero I/O, zero clock reads.

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson, commandMatch, validateRecord } from '../contracts/index.mjs';
import { exitCodeProves } from '../shell-command.mjs';
import {
  boundedId,
  createDetectorStateView,
  filterStaleTestRuns,
  hasInterruptingReason,
  isSuperseded,
  mergeTraceIncompleteReasons,
} from './state.mjs';

function parseDetectorOutcome(raw) {
  if (raw === true) return { matched: true, unknown: false, unmeasured: false, detail: null };
  if (raw === false || raw === null || raw === undefined) {
    return { matched: false, unknown: false, unmeasured: false, detail: null };
  }
  if (raw === 'unknown') return { matched: false, unknown: true, unmeasured: false, detail: null };
  if (raw === 'unmeasured') return { matched: false, unknown: false, unmeasured: true, detail: null };
  if (typeof raw === 'object') {
    const unknown = raw.unknown === true || raw.status === 'unknown' || raw.matched === 'unknown';
    const unmeasured = raw.unmeasured === true || raw.status === 'unmeasured' || raw.matched === 'unmeasured';
    const matched = !unknown && !unmeasured && raw.matched === true;
    const detail = typeof raw.detail === 'string' ? raw.detail : typeof raw.reason === 'string' ? raw.reason : null;
    const note = typeof raw.note === 'string' ? raw.note : null;
    return { matched, unknown, unmeasured, unverifiable: raw.unverifiable === true, detail, note };
  }
  return { matched: false, unknown: false, unmeasured: false, detail: null };
}

function markInterrupted(rec, reasons, turn) {
  // A later cancellation must not date an earlier gap whose timing is unknown.
  if (!hasInterruptingReason(rec.trace) && rec.response.status !== 'unknown') {
    rec.response.interrupted_at_turn = turn;
  }
  mergeTraceIncompleteReasons(rec.trace, reasons);
}

function updateLinkedRecords(obligation, recordStore, saveRecord, mutator) {
  for (const recordId of obligation.linkedRecordIds) {
    const rec = recordStore.get(recordId);
    if (!rec) continue;
    const next = structuredClone(rec);
    mutator(next);
    // Joined observation names and prefixed adapter errors can exceed the record limit.
    const detail = next.response.detail;
    if (detail?.length > 1000) {
      next.response.detail = detail.slice(0, 999).replace(/[\uD800-\uDBFF]$/, '') + '…';
    }
    // An open check is read on every event, and each save adds a line to the record file.
    if (isDeepStrictEqual(next, rec)) continue;
    const check = validateRecord(next);
    if (!check.ok) {
      throw new Error(`Obligation update produced invalid record "${recordId}": ${check.errors.join('; ')}`);
    }
    saveRecord(next);
  }
}

/**
 * Open or reset an obligation whenever its rule trigger matches — even if cooldown,
 * session limit, or a message cap suppresses the `tell`.
 * A newer matching edit supersedes old evidence cleanly. A trigger that names a `check` in its
 * origin has one obligation for each check, so a newer one does not replace another check's.
 */
export function armOrResetObligation({
  session,
  obligationsMap,
  supersededRevisionsMap,
  resolvedRule,
  event,
  detectorOrigin,
  detectorFacts = null,
  recordId,
  recordStore,
  saveRecord,
  isObserver = false,
}) {
  const { rule } = resolvedRule;
  if (!rule.expect) return null;

  const excerptSha = event.observations?.file_excerpts?.find((file) => file.path === event.path)?.content_sha256;
  const key = detectorOrigin?.check ? `${rule.id} ${detectorOrigin.check}` : rule.id;
  const prev = obligationsMap.get(key);
  if (prev) {
    // Remember any prior revision hash so stale test results from before this edit cannot pass.
    for (const oldRev of [prev.origin.diff_sha256, prev.origin.revision_sha256]) {
      if (!oldRev || oldRev === event.observations?.git?.diff_sha256 || oldRev === excerptSha) continue;
      let supSet = supersededRevisionsMap.get(key);
      if (!supSet) {
        supSet = new Set();
        supersededRevisionsMap.set(key, supSet);
      }
      supSet.add(oldRev);
    }

    // If the previous obligation was still unresolved, close its records without counting as pass.
    if (!prev.cleared) {
      updateLinkedRecords(prev, recordStore, saveRecord, (rec) => {
        const interrupted = hasInterruptingReason(rec.trace);
        if (!interrupted && prev.deadlineTurn !== null && event.turn > prev.deadlineTurn) {
          rec.response.status = 'miss';
        } else if (rec.response.status !== 'unknown') {
          rec.response.status = 'incomplete';
        }
        rec.response.cleared_finish_gate = false;
        rec.response.detail = `Superseded by newer matching trigger at turn ${event.turn} (seq ${event.seq}).`;
      });
    }
  }

  const withinTurns = rule.expect.within_turns ?? null;
  const anchorTurn = event.turn;
  const deadlineTurn = withinTurns !== null ? anchorTurn + withinTurns : null;
  const prefix = isObserver ? 'obs-obl' : 'obl';
  const obligationId = boundedId(prefix, session.sessionId, key, event.seq);

  const supSet = supersededRevisionsMap.get(key);
  const eventDiff = event.observations?.git?.diff_sha256 ?? null;
  const fallbackDiff = session.lastDiffSha256 && !supSet?.has(session.lastDiffSha256) ? session.lastDiffSha256 : null;
  const originDiff = eventDiff ?? fallbackDiff;
  const originRevision = excerptSha ?? originDiff;

  const origin = {
    ...detectorOrigin,
    turn: event.turn,
    seq: event.seq,
    call_id: event.call_id ?? null,
    tool: event.tool ?? null,
    path: event.path ?? null,
    real_path: event.observations?.facts?.real_path ?? null,
    command: detectorOrigin?.command ?? event.command ?? null,
    diff_sha256: originDiff,
    revision_sha256: originRevision,
  };

  const obligation = {
    obligationId,
    key,
    ruleId: rule.id,
    resolvedRule,
    // Only the refusal needs them later. They can hold a file excerpt.
    facts: rule.if_ignored ? detectorFacts : null,
    anchorTurn,
    withinTurns,
    deadlineTurn,
    origin,
    linkedRecordIds: recordId ? [recordId] : [],
    cleared: false,
    clearedAtTurn: null,
    clearedStatus: null,
    sawUnknown: false,
    sawUnmeasured: false,
  };

  obligationsMap.set(key, obligation);
  return obligation;
}

export function linkRecordToObligation(obligation, recordId) {
  if (obligation && recordId && !obligation.linkedRecordIds.includes(recordId)) {
    obligation.linkedRecordIds.push(recordId);
  }
}

/**
 * Mark an obligation's records when delivery of a review action fails so no phantom gate blocks forever.
 */
export function markObligationDeliveryFailed({
  obligationsMap,
  obligationId,
  reason,
  recordStore,
  saveRecord,
  closeObligation = false,
}) {
  for (const obl of obligationsMap.values()) {
    if (obl.obligationId !== obligationId) continue;
    obl.sawUnknown = true;
    if (closeObligation) {
      obl.cleared = true;
      obl.clearedStatus = 'unknown';
    }
    updateLinkedRecords(obl, recordStore, saveRecord, (rec) => {
      mergeTraceIncompleteReasons(rec.trace, ['adapter_crash']);
      rec.response.status = 'unknown';
      rec.response.cleared_finish_gate = false;
      rec.response.detail = reason;
    });
    return;
  }
}

/** Origins of the checks that a rule still holds open. */
export function openOriginsOf(rule, obligationsMap) {
  return Object.freeze([...obligationsMap.values()]
    .filter((obl) => obl.ruleId === rule.id && !obl.cleared)
    .map((obl) => Object.freeze({ ...obl.origin })));
}

function checkExpectCommand(pattern, event, obligation, session, superseded) {
  if (event.is_error || (event.exit_code != null && event.exit_code !== 0)) return false;

  // Inspect the original runs before filtering. Discarding a stale result must
  // never turn it into an apparent success via the command-only fallback.
  const runs = event.observations?.test_runs?.filter((item) => commandMatch(pattern, item.command));
  if (!runs?.length) {
    return event.type === 'tool_result' && event.exit_code === 0 &&
      !event.observations?.facts?.command_unreadable && exitCodeProves(pattern, event.command);
  }
  const run = runs.findLast((item) => item.passed !== null);
  if (!run) return false; // The check ran, but its result is unknown.

  const revision = run.revision_sha256;
  if (revision) {
    const current = session.lastDiffSha256 ?? obligation.origin.revision_sha256;
    if (current && revision !== current) return false;
    if (isSuperseded(revision, obligation.origin, superseded)) return false;
  }
  // A passing test can be the last command in a list whose earlier build failed.
  return run.passed && (run.exit_code == null || run.exit_code === 0) &&
    !run.failed_cases?.length && exitCodeProves(pattern, run.command);
}

/**
 * Evaluate all open obligations against an incoming event.
 * - Counts the Nth turn inclusively (`event.turn <= deadlineTurn`).
 * - Transitions missed deadlines to `miss`, and later passes before finish to `late_pass` (clearing the finish gate).
 * - Never counts cancelled runs, timeouts, missing observations, or unavailable checks as a pass.
 */
export function evaluateObligationsForEvent({
  session,
  obligationsMap,
  supersededRevisionsMap,
  event,
  registry,
  recordStore,
  saveRecord,
  mode,
}) {
  const isCancelled = event.cancelled === true || event.finish_status === 'cancelled';
  const isTimedOut = event.timed_out === true || event.finish_status === 'timeout';
  const missingObs = Array.isArray(event.observations?.missing_observations)
    ? event.observations.missing_observations
    : [];
  const hasMissingObs = missingObs.length > 0;

  // A background job can bring inputs back under the limit after the last
  // tool result. Recheck the triggers that could not inspect that result, and
  // those that look for something only at the finish.
  const isObserver = obligationsMap === session.observerObligations;
  const deferred = isObserver ? session.deferredObserverTriggers : session.deferredTriggers;
  if (event.type === 'finish' && event.finish_status === 'attempt' && !(mode === 'replay' && event.incomplete_reason)) {
    for (const resolvedRule of deferred) {
      const { when } = resolvedRule.rule;
      const trigger = registry.getDetector(when.detector);
      const state = createDetectorStateView(session, event, {
        obligationsMap, rule: resolvedRule.rule, openOrigins: openOriginsOf(resolvedRule.rule, obligationsMap),
      });
      const outcome = trigger.run(event, state, when.params);
      const result = parseDetectorOutcome(outcome);
      if (result.unknown) continue;
      deferred.delete(resolvedRule);
      if (!result.matched) continue;
      for (const { facts, origin } of [outcome, ...(outcome.additionalMatches ?? [])]) {
        // The rule can cover only some commands.
        if (when.command && origin && ![when.command].flat().some((pattern) => commandMatch(pattern, origin.command))) continue;
        // Preserve the unknown result of any previous check.
        armOrResetObligation({
          session, obligationsMap, supersededRevisionsMap, resolvedRule, event,
          detectorOrigin: origin, detectorFacts: facts, recordStore, saveRecord, isObserver,
        });
      }
    }
  }

  for (const obl of obligationsMap.values()) {
    if (obl.cleared) continue;
    if (event.seq <= obl.origin.seq) continue;

    const { rule } = obl.resolvedRule;
    const expect = rule.expect;
    if (!expect) continue;

    // A failed review cannot satisfy an expectation.
    if (
      event.type === 'finish' &&
      event.review_result &&
      ['failed', 'cancelled', 'timeout'].includes(event.review_result.verdict) &&
      Object.hasOwn(rule.do, 'review')
    ) {
      const verdictReason =
        event.review_result.verdict === 'cancelled'
          ? 'cancelled'
          : event.review_result.verdict === 'timeout'
            ? 'timeout'
            : 'adapter_crash';
      obl.sawUnknown = true;
      obl.cleared = true;
      obl.clearedStatus = verdictReason === 'timeout' ? 'incomplete' : 'unknown';
      updateLinkedRecords(obl, recordStore, saveRecord, (rec) => {
        mergeTraceIncompleteReasons(rec.trace, [verdictReason]);
        rec.response.status = obl.clearedStatus;
        rec.response.cleared_finish_gate = false;
        rec.response.detail = `Review ended with verdict "${event.review_result.verdict}"; never counted as pass.`;
      });
      continue;
    }

    // Terminal interruptions are recorded by finalizeObligationsOnFinish.
    if (event.type === 'finish' && (isCancelled || isTimedOut)) continue;

    let applicable = false;
    let detector = null;
    if (expect.detector) {
      detector = registry.getDetector(expect.detector);
      if (!detector || typeof detector.run !== 'function') {
        applicable = true;
      } else if (!detector.events || detector.events.includes(event.type)) {
        applicable = true;
      }
    } else if (expect.command) {
      applicable = event.type === 'tool_result' || event.type === 'finish';
    }

    let outcome = { matched: false, unknown: false, unmeasured: false, detail: null };
    const replayGap = mode === 'replay' && event.incomplete_reason && applicable;
    if (applicable && !replayGap) {
      const superseded = supersededRevisionsMap.get(obl.key);
      if (expect.detector) {
        if (!detector || typeof detector.run !== 'function') {
          outcome = {
            matched: false,
            unknown: true,
            unmeasured: false,
            detail: `Expectation detector "${expect.detector}" is unavailable.`,
          };
        } else {
          const evalEvent = filterStaleTestRuns(event, obl.origin, superseded);
          const stateView = createDetectorStateView(session, evalEvent, {
            obligationsMap,
            superseded,
            rule,
            origin: Object.freeze({ ...obl.origin }),
            obligationId: obl.obligationId,
          });
          const paramsOrOrigin = {
            ...(expect.params ?? {}),
            path: expect.params?.path ?? obl.origin.path,
            tool: expect.params?.tool ?? obl.origin.tool,
            command: expect.params?.command ?? obl.origin.command,
            turn: obl.origin.turn,
            seq: obl.origin.seq,
            call_id: obl.origin.call_id,
            diff_sha256: obl.origin.diff_sha256,
            revision_sha256: obl.origin.revision_sha256,
            origin: stateView.origin,
            params: expect.params ?? {},
          };
          outcome = parseDetectorOutcome(detector.run(evalEvent, stateView, paramsOrOrigin));
        }
      } else if (expect.command) {
        const passed = checkExpectCommand(expect.command, event, obl, session, superseded);
        outcome = { matched: passed, unknown: false, unmeasured: false, detail: null };
      }
    }

    // Why the last check did not count, for the refusal. It describes only the current state.
    obl.note = outcome.note ?? null;

    // Nothing can satisfy this check any more, so it must not hold the finish or its review.
    if (outcome.unverifiable) {
      obl.sawUnknown = true;
      obl.cleared = true;
      obl.clearedStatus = 'unknown';
      updateLinkedRecords(obl, recordStore, saveRecord, (rec) => {
        rec.response.status = 'unknown';
        rec.response.cleared_finish_gate = false;
        rec.response.detail = outcome.detail;
      });
      continue;
    }

    if (isCancelled || isTimedOut || (hasMissingObs && (applicable || event.type === 'finish'))) {
      const commandInterrupted =
        !expect.command ||
        commandMatch(expect.command, event.command) ||
        event.observations?.test_runs?.some((run) => commandMatch(expect.command, run.command));
      if (!hasMissingObs && (!applicable || !commandInterrupted)) continue;
      const reasons = [];
      if (isCancelled) reasons.push('cancelled');
      if (isTimedOut) reasons.push('timeout');
      if (hasMissingObs) reasons.push('missing_observations');
      obl.sawUnknown ||= hasMissingObs;
      updateLinkedRecords(obl, recordStore, saveRecord, (rec) => {
        markInterrupted(rec, reasons, event.turn);
        rec.response.status = obl.sawUnknown ? 'unknown' : 'incomplete';
        rec.response.cleared_finish_gate = false;
        rec.response.detail = hasMissingObs
          ? `Missing observations (${missingObs.join(', ')}).`
          : `Check interrupted at turn ${event.turn} (${reasons.join(', ')}).`;
      });
      continue;
    }

    if (outcome.matched) {
      // A fresh check can resolve the live gate. Interrupted snapshots keep their original outcome.
      const turnsAfterDelivery = Math.max(0, event.turn - obl.anchorTurn);
      const isWithinWindow = obl.deadlineTurn === null || event.turn <= obl.deadlineTurn;
      const status = isWithinWindow ? 'within_window' : 'late_pass';

      obl.cleared = true;
      obl.clearedAtTurn = event.turn;
      obl.clearedStatus = status;

      updateLinkedRecords(obl, recordStore, saveRecord, (rec) => {
        if (hasInterruptingReason(rec.trace)) return;
        rec.response.status = status;
        rec.response.observed_at_turn = event.turn;
        rec.response.turns_after_delivery = turnsAfterDelivery;
        rec.response.deadline_turn = obl.deadlineTurn;
        rec.response.cleared_finish_gate = true;
        if (status === 'late_pass') {
          rec.response.detail =
            outcome.detail ??
            `Missed ${obl.withinTurns}-turn deadline (turn ${obl.deadlineTurn}), passed at turn ${event.turn}.`;
        } else if (outcome.detail) {
          rec.response.detail = outcome.detail;
        }
      });
      continue;
    }

    if (outcome.unknown) {
      obl.sawUnknown = true;
      updateLinkedRecords(obl, recordStore, saveRecord, (rec) => {
        rec.response.status = 'unknown';
        rec.response.cleared_finish_gate = false;
        if (outcome.detail) rec.response.detail = outcome.detail;
      });
      continue;
    }

    if (outcome.unmeasured || replayGap) {
      obl.sawUnmeasured = true;
      updateLinkedRecords(obl, recordStore, saveRecord, (rec) => {
        if (hasInterruptingReason(rec.trace)) return;
        if (replayGap) mergeTraceIncompleteReasons(rec.trace, ['replay_gap']);
        rec.response.status = 'unmeasured';
        rec.response.cleared_finish_gate = false;
        if (outcome.detail) rec.response.detail = outcome.detail;
      });
      continue;
    }

    // The deadline turn itself is still inside the window.
    if (obl.deadlineTurn !== null && event.turn > obl.deadlineTurn) {
      updateLinkedRecords(obl, recordStore, saveRecord, (rec) => {
        if (hasInterruptingReason(rec.trace)) return;
        if (rec.response.status !== 'miss' && rec.response.status !== 'unknown') {
          rec.response.status = 'miss';
          rec.response.observed_at_turn = null;
          rec.response.turns_after_delivery = null;
          rec.response.deadline_turn = obl.deadlineTurn;
          rec.response.cleared_finish_gate = false;
        }
      });
    }
  }
}

/**
 * Finalize all still-open obligations when a session ends (`accepted`, `cancelled`, or `timeout`).
 */
export function finalizeObligationsOnFinish({
  session,
  obligationsMap,
  event,
  recordStore,
  saveRecord,
}) {
  const status = event.finish_status;
  const isCancelled = status === 'cancelled' || event.cancelled === true;
  const isTimeout = status === 'timeout' || event.timed_out === true;
  const missingObs = Array.isArray(event.observations?.missing_observations)
    ? event.observations.missing_observations
    : [];
  const hasMissingObs = missingObs.length > 0;
  const hasUnclosedCalls = session.openToolCalls.size > 0;

  const traceReasons = [];
  if (isCancelled) traceReasons.push('cancelled');
  if (isTimeout) traceReasons.push('timeout');
  if (hasMissingObs) traceReasons.push('missing_observations');
  if ((isCancelled || isTimeout) && hasUnclosedCalls) traceReasons.push('unclosed_tool_call');

  for (const obl of obligationsMap.values()) {
    if (obl.cleared) continue;

    updateLinkedRecords(obl, recordStore, saveRecord, (rec) => {
      if (traceReasons.length > 0) {
        markInterrupted(rec, traceReasons, event.turn);
        const useUnknown = hasMissingObs || obl.sawUnknown;
        rec.response.status = useUnknown ? 'unknown' : 'incomplete';
        rec.response.cleared_finish_gate = false;
        rec.response.detail = isCancelled
          ? `Session cancelled at turn ${event.turn}${hasMissingObs ? ` with missing observations (${missingObs.join(', ')})` : ''}; never counted as pass.`
          : isTimeout
            ? `Session timed out at turn ${event.turn}${obl.deadlineTurn !== null ? ` before deadline turn ${obl.deadlineTurn}` : ''}; never counted as pass.`
            : `Missing observations (${missingObs.join(', ')}) at session finish; never counted as pass.`;
      } else if (hasInterruptingReason(rec.trace)) {
        return;
      } else if (obl.sawUnmeasured) {
        rec.response.status = 'unmeasured';
        rec.response.cleared_finish_gate = false;
      } else if (obl.sawUnknown) {
        rec.response.status = 'unknown';
        rec.response.cleared_finish_gate = false;
      } else {
        rec.response.status = 'miss';
        rec.response.observed_at_turn = null;
        rec.response.turns_after_delivery = null;
        rec.response.deadline_turn = obl.deadlineTurn;
        rec.response.cleared_finish_gate = false;
      }
    });
  }
  obligationsMap.clear();
}

/**
 * Return all currently open obligations that carry an `if_ignored.refuse` escalation.
 */
export function getUnresolvedFinishObligations(obligationsMap) {
  const unresolved = [];
  for (const obl of obligationsMap.values()) {
    if (!obl.cleared && obl.resolvedRule.rule.if_ignored?.refuse) {
      unresolved.push(obl);
    }
  }
  return unresolved;
}

/**
 * Open in `session` the finish obligations that are still open in `from`. One that is already open
 * keeps its place, because the same check resolves both. Triggers that `from` had to look at again
 * at its finish are left to the finish of `session`.
 */
export function adoptObligations({ from, session, event, recordStore, saveRecord }) {
  for (const trigger of from.deferredTriggers) session.deferredTriggers.add(trigger);
  for (const { key, resolvedRule, origin, facts } of getUnresolvedFinishObligations(from.obligations)) {
    const own = session.obligations.get(key);
    if (own && !own.cleared) continue;
    const { path, command, tool, call_id, diff_sha256 } = origin;
    armOrResetObligation({
      session,
      obligationsMap: session.obligations,
      supersededRevisionsMap: session.supersededRevisions,
      resolvedRule,
      event: { ...event, path, command, tool, call_id, observations: { git: { diff_sha256 } } },
      detectorOrigin: origin,
      detectorFacts: facts,
      recordStore,
      saveRecord,
    });
  }
}

/**
 * Return true if any open obligation exists (used for chat ordinary-reply gating).
 */
export function hasOpenObligations(obligationsMap) {
  for (const obl of obligationsMap.values()) {
    if (!obl.cleared) return true;
  }
  return false;
}

/**
 * Compute a deterministic fingerprint of the current unresolved finish state so the engine
 * refuses at most `max_refusals_per_unresolved_state` times per distinct unresolved state,
 * while re-arming cleanly whenever an edit or resolution changes the state.
 */
export function computeUnresolvedStateHash({
  unresolvedObligations,
  finishRefusalCandidates,
  event,
  session,
}) {
  const obligationKeys = unresolvedObligations
    .map((obl) => ({
      rule_id: obl.ruleId,
      obligation_id: obl.obligationId,
      origin_seq: obl.origin.seq,
      origin_path: obl.origin.path,
      origin_diff: obl.origin.diff_sha256,
    }))
    .sort((a, b) => (a.rule_id < b.rule_id ? -1 : a.rule_id > b.rule_id ? 1 : 0));

  const directRefusalKeys = finishRefusalCandidates
    .filter((c) => !c.obligation)
    .map((c) => c.resolvedRule.rule.id)
    .sort();

  const gitState = {
    head_sha: event.observations?.git?.head_sha ?? session.lastHeadSha ?? null,
    diff_sha256: event.observations?.git?.diff_sha256 ?? session.lastDiffSha256 ?? null,
    changed_files: Array.isArray(event.observations?.git?.changed_files)
      ? [...event.observations.git.changed_files].sort()
      : [...(session.lastChangedFiles ?? session.editedPaths)].sort(),
  };

  const payload = canonicalJson({
    obligations: obligationKeys,
    direct_refusals: directRefusalKeys,
    git: gitState,
  });

  return `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`;
}
