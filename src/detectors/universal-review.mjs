// Universal review & finish detectors for Pi Modulator v2.
// Pure, deterministic, zero external deps, zero live I/O/git/clock/network/model calls.

import {
  RE_DEFECT_LANGUAGE,
  RE_TEST_FILE,
  SHELL_TOOLS,
  detectorResult,
  extractOrigin,
  extractParams,
  getChangedFiles,
  getEventsIncludingCurrent,
  getHistoryEvents,
  getTotalToolCalls,
  gitPath,
  hasMissingObservation,
  isCancelledOrTimedOut,
  isExecutionEvent,
  normalizePath,
  unknownResult,
} from './helpers.mjs';

function isValidReviewVerdict(verdict) {
  return verdict === 'pass' || verdict === 'needs-fix';
}

function outsideDiff(path, changedSet) {
  const p = normalizePath(path);
  return Boolean(p) && !/^(?:\/|[A-Za-z]:|(?:\.{1,2}|~|\.git)(?:\/|$))/.test(p) && !changedSet.has(p);
}

export const UNIVERSAL_REVIEW_DETECTORS = Object.freeze([
  Object.freeze({
    name: 'calls_made',
    description: 'Matches once total tool calls in the phase reach `min`.',
    events: ['tool_result'],
    supportsExpect: false,
    params: {
      min: { type: 'integer', min: 1, max: 1000 },
    },
    run: (event, state, paramsOrOrigin) => {
      const min = extractParams(paramsOrOrigin).min ?? 2;
      const total = getTotalToolCalls(event, state);
      if (total === null) {
        return min <= 1 ? detectorResult(true) : unknownResult();
      }
      return detectorResult(total >= min);
    },
  }),

  Object.freeze({
    name: 'read_outside_diff',
    description:
      'Expectation detector confirming the reviewer read a concrete repository file outside the changed diff.',
    events: ['tool_result', 'finish'],
    supportsExpect: true,
    run: (event, state) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (hasMissingObservation(event, ['git'])) return unknownResult();

      const changedFiles = getChangedFiles(event, state);
      if (changedFiles === null) return unknownResult();
      const changedSet = new Set(changedFiles);

      // Grep alone cannot prove caller tracing; require concrete file reads or captured file_excerpts.
      // Scope finish-time history scan to the current phase so prior build reads cannot satisfy review.
      const eventsToCheck =
        event?.type === 'finish'
          ? getEventsIncludingCurrent(event, state).filter((ev) => ev && (!event.phase || ev.phase === event.phase))
          : [event];

      for (const ev of eventsToCheck) {
        if (!ev || isCancelledOrTimedOut(ev)) continue;
        if (ev.type === 'tool_result' && ev.tool === 'read' && ev.is_error === false) {
          if (outsideDiff(gitPath(ev), changedSet)) return detectorResult(true);
        }
        const excerpts = ev.observations?.file_excerpts;
        if (Array.isArray(excerpts)) {
          for (const ex of excerpts) {
            if (outsideDiff(ex?.path === ev.path ? gitPath(ev) : ex?.path, changedSet)) return detectorResult(true);
          }
        }
      }

      return detectorResult(false);
    },
  }),

  Object.freeze({
    name: 'nothing_executed',
    description:
      'Matches when total tool calls reach `min` and no code/test/probe has been executed yet. Never matches when the adapter reports that the session has no shell tool.',
    events: ['tool_result'],
    supportsExpect: false,
    params: {
      min: { type: 'integer', min: 1, max: 1000 },
    },
    run: (event, state, paramsOrOrigin) => {
      // Only Pi reports its tools. Without the fact, assume the session has a shell.
      if (event?.observations?.facts?.has_shell === false) return detectorResult(false);
      const min = extractParams(paramsOrOrigin).min ?? 4;
      const total = getTotalToolCalls(event, state);
      if (total === null) {
        return unknownResult();
      }
      if (total < min) return detectorResult(false);

      if (typeof state?.executed === 'boolean') {
        return detectorResult(!state.executed && !isExecutionEvent(event));
      }

      const events = getEventsIncludingCurrent(event, state).filter(
        (e) => e && (!event?.phase || e.phase === event.phase),
      );
      const hasExecuted = events.some((ev) => isExecutionEvent(ev));
      return detectorResult(!hasExecuted);
    },
  }),

  Object.freeze({
    name: 'executed',
    description: 'Expectation detector confirming a real code/test/probe command was executed (not read-only lookups).',
    events: ['tool_result', 'finish'],
    supportsExpect: true,
    run: (event, state) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();

      if (event?.type === 'tool_result') {
        if (isExecutionEvent(event)) return detectorResult(true);
        if (
          SHELL_TOOLS.has(event.tool) &&
          typeof event.command !== 'string' &&
          !Array.isArray(event.observations?.test_runs)
        ) {
          return unknownResult();
        }
        return detectorResult(false);
      }

      // On finish: check session history in current phase
      const history = getHistoryEvents(state);
      if (history.length === 0 && typeof state?.executed !== 'boolean') {
        return unknownResult();
      }
      if (typeof state?.executed === 'boolean') {
        return detectorResult(state.executed);
      }
      const hasExec = getEventsIncludingCurrent(event, state)
        .filter((e) => e && (!event?.phase || e.phase === event.phase))
        .some((e) => isExecutionEvent(e));
      return detectorResult(hasExec);
    },
  }),

  Object.freeze({
    name: 'blocking_findings_over',
    description: 'Matches a review finish attempt whose blocking findings count exceeds `max`.',
    events: ['finish'],
    supportsExpect: false,
    params: {
      max: { type: 'integer', min: 1, max: 100 },
    },
    run: (event, _state, paramsOrOrigin) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (event?.finish_status !== 'attempt') return detectorResult(false);
      const findings = event?.review_result?.findings;
      if (!Array.isArray(findings)) return unknownResult();

      const max = extractParams(paramsOrOrigin).max ?? 3;
      const blockingCount = findings.filter((f) => f?.severity === 'blocking').length;
      return detectorResult(blockingCount > max);
    },
  }),

  Object.freeze({
    name: 'findings_reassessed',
    description: 'Expectation detector confirming the reviewer submitted a reassessed review verdict.',
    events: ['finish'],
    supportsExpect: true,
    run: (event, state, paramsOrOrigin) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      const rr = event?.review_result;
      const verdict = rr?.verdict ?? event?.verdict;
      if (!isValidReviewVerdict(verdict)) return unknownResult();
      if (rr && !Array.isArray(rr.findings)) return unknownResult();

      const origin = extractOrigin(state, paramsOrOrigin);
      if (origin && typeof origin.seq === 'number' && typeof event?.seq === 'number') {
        return detectorResult(event.seq > origin.seq);
      }
      if (origin && typeof origin.turn === 'number' && typeof event?.turn === 'number') {
        return detectorResult(event.turn > origin.turn);
      }
      return detectorResult(true);
    },
  }),

  Object.freeze({
    name: 'only_test_findings',
    description: 'Matches a review finish attempt where every blocking finding points solely to test files.',
    events: ['finish'],
    supportsExpect: false,
    run: (event) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (event?.finish_status !== 'attempt') return detectorResult(false);
      const findings = event?.review_result?.findings;
      if (!Array.isArray(findings)) return unknownResult();

      const blocking = findings.filter((f) => f?.severity === 'blocking');
      if (blocking.length === 0) return detectorResult(false);
      if (blocking.some((f) => typeof f.path !== 'string' || f.path.trim().length === 0)) {
        return unknownResult();
      }
      return detectorResult(blocking.every((f) => RE_TEST_FILE.test(normalizePath(f.path))));
    },
  }),

  Object.freeze({
    name: 'defect_marked_advisory',
    description:
      'Matches a passing review finish attempt that downgraded a concrete correctness/spec defect to advisory/minor.',
    events: ['finish'],
    supportsExpect: false,
    run: (event) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (event?.finish_status !== 'attempt') return detectorResult(false);
      const findings = event?.review_result?.findings;
      if (!Array.isArray(findings)) return unknownResult();

      if ((event.review_result?.verdict ?? event.verdict) !== 'pass') return detectorResult(false);
      const hasBlocking = findings.some((f) => f?.severity === 'blocking');
      if (hasBlocking) return detectorResult(false);

      const downgradedDefect = findings.some(
        (f) =>
          (f?.severity === 'advisory' || f?.severity === 'minor') &&
          typeof f.summary === 'string' &&
          RE_DEFECT_LANGUAGE.test(f.summary),
      );
      return detectorResult(downgradedDefect);
    },
  }),

  Object.freeze({
    name: 'verdict_resubmitted',
    description: 'Expectation detector confirming a valid review verdict (`pass` or `needs-fix`) was resubmitted.',
    events: ['finish'],
    supportsExpect: true,
    run: (event, state, paramsOrOrigin) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      const verdict = event?.verdict ?? event?.review_result?.verdict;
      if (!isValidReviewVerdict(verdict)) return unknownResult();

      const origin = extractOrigin(state, paramsOrOrigin);
      if (origin && typeof origin.seq === 'number' && typeof event?.seq === 'number') {
        return detectorResult(event.seq > origin.seq);
      }
      if (origin && typeof origin.turn === 'number' && typeof event?.turn === 'number') {
        return detectorResult(event.turn > origin.turn);
      }
      return detectorResult(true);
    },
  }),
]);
