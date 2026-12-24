// Universal build & chat detectors for Pi Modulator v2.
// Pure, deterministic, zero external deps, zero live I/O/git/clock/network/model calls.

import {
  EDIT_TOOLS,
  LOOKUP_TOOLS,
  RE_EDIT_MISMATCH,
  RE_PATH_NOT_FOUND,
  RE_SHELL_REWRITE,
  SHELL_TOOLS,
  basenamePosix,
  collectTestRuns,
  countLines,
  detectorResult,
  dirnamePosix,
  extractOrigin,
  extractParams,
  getChangedFiles,
  getEventsIncludingCurrent,
  getHistoryEvents,
  getLatestDiffSha256,
  getSingleCallStreak,
  getSingleLookupStreak,
  hasMissingObservation,
  isCancelledOrTimedOut,
  isLookupEvent,
  latestRunsForRevision,
  latestRunStatus,
  normalizePath,
  testRunPassed,
  unknownResult,
} from './helpers.mjs';

function extractNearbyFact(event) {
  const obs = event?.observations;
  if (typeof obs?.facts?.nearby === 'string' && obs.facts.nearby.trim()) {
    return obs.facts.nearby.trim();
  }
  if (Array.isArray(obs?.facts?.nearby) && obs.facts.nearby.length > 0) {
    return obs.facts.nearby.slice(0, 20).map(String).join(', ');
  }
  if (Array.isArray(obs?.directory_listings) && obs.directory_listings.length > 0) {
    const targetDir = dirnamePosix(event?.path ?? '');
    const preferred =
      obs.directory_listings.find((dl) => normalizePath(dl.path) === targetDir) ?? obs.directory_listings[0];
    if (Array.isArray(preferred?.entries) && preferred.entries.length > 0) {
      return preferred.entries.slice(0, 20).join(', ');
    }
  }
  return null;
}

function extractCurrentExcerptFact(event) {
  const obs = event?.observations;
  if (typeof obs?.facts?.current === 'string' && obs.facts.current.length > 0) {
    return obs.facts.current;
  }
  if (Array.isArray(obs?.file_excerpts) && obs.file_excerpts.length > 0) {
    const targetPath = normalizePath(event?.path ?? '');
    const match = obs.file_excerpts.find((ex) => targetPath && normalizePath(ex.path) === targetPath);
    if (typeof match?.content === 'string' && match.content.length > 0) {
      return match.content;
    }
  }
  return null;
}

function checkOutputSize(event, minBytes, minLines) {
  const bytes =
    typeof event?.output_bytes === 'number'
      ? event.output_bytes
      : !event?.truncated && typeof event?.output_excerpt === 'string'
        ? Buffer.byteLength(event.output_excerpt, 'utf8')
        : null;
  const lines =
    typeof event?.output_lines === 'number'
      ? event.output_lines
      : !event?.truncated && typeof event?.output_excerpt === 'string'
        ? countLines(event.output_excerpt)
        : null;

  if ((bytes !== null && bytes >= minBytes) || (lines !== null && lines >= minLines)) {
    return detectorResult(true);
  }
  if ((minBytes < Infinity && bytes === null) || (minLines < Infinity && lines === null)) {
    return unknownResult();
  }
  return detectorResult(false);
}

export const UNIVERSAL_BUILD_DETECTORS = Object.freeze([
  Object.freeze({
    name: 'always',
    description: 'Always matches the event.',
    supportsExpect: false,
    run: () => detectorResult(true),
  }),

  Object.freeze({
    name: 'path_not_found',
    description: 'Matches a failed tool result caused by a missing file or directory.',
    events: ['tool_result'],
    supportsExpect: false,
    providesFacts: ['nearby'],
    run: (event) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (event?.is_error === false) return detectorResult(false);
      if (event?.is_error !== true || typeof event?.output_excerpt !== 'string') {
        return unknownResult();
      }
      if (!RE_PATH_NOT_FOUND.test(event.output_excerpt)) {
        return detectorResult(false);
      }
      const nearby = extractNearbyFact(event);
      return detectorResult(true, nearby ? { facts: { nearby } } : {});
    },
  }),

  Object.freeze({
    name: 'path_found',
    description:
      'Expectation detector confirming a follow-up lookup/file operation resolved the previously missing path.',
    events: ['tool_result'],
    supportsExpect: true,
    run: (event, state, paramsOrOrigin) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (event?.is_error !== false) return detectorResult(false);

      const facts = event?.observations?.facts ?? {};
      if (facts.path_recovered === true) return detectorResult(true);
      if (facts.path_recovered === false) return detectorResult(false);

      const eligibleTool =
        LOOKUP_TOOLS.has(event.tool) || EDIT_TOOLS.has(event.tool) || (SHELL_TOOLS.has(event.tool) && isLookupEvent(event));
      if (!eligibleTool) return detectorResult(false);

      const origin = extractOrigin(state, paramsOrOrigin);
      const eventPath = normalizePath(event.path ?? facts.resolved_path ?? '');
      const originPath = normalizePath(origin?.path ?? '');

      if (originPath) {
        if (!eventPath) return unknownResult();
        if (eventPath === originPath) return detectorResult(true);
        const originDir = dirnamePosix(originPath);
        const eventDir = dirnamePosix(eventPath);
        if (originDir && eventDir === originDir) return detectorResult(true);
        const originBase = basenamePosix(originPath);
        const eventBase = basenamePosix(eventPath);
        if (originBase && eventBase === originBase) return detectorResult(true);
        if (
          Array.isArray(origin?.nearby_paths) &&
          origin.nearby_paths.map(normalizePath).includes(eventPath)
        ) {
          return detectorResult(true);
        }
        return detectorResult(false);
      }

      if (typeof facts.resolved_path === 'string' && facts.resolved_path.trim().length > 0) {
        return detectorResult(true);
      }
      // Without target correlation or explicit adapter recovery fact, do not credit unrelated calls.
      return unknownResult();
    },
  }),

  Object.freeze({
    name: 'edit_did_not_match',
    description: 'Matches a failed edit tool result caused by target text mismatch.',
    events: ['tool_result'],
    supportsExpect: false,
    providesFacts: ['current'],
    run: (event) => {
      if (event?.tool !== 'edit') return detectorResult(false);
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (event.is_error === false) return detectorResult(false);
      if (typeof event.output_excerpt !== 'string') return unknownResult();
      if (!RE_EDIT_MISMATCH.test(event.output_excerpt)) return detectorResult(false);

      const current = extractCurrentExcerptFact(event);
      return detectorResult(true, current ? { facts: { current } } : {});
    },
  }),

  Object.freeze({
    name: 'edit_succeeded',
    description: 'Expectation detector confirming a native edit succeeded on the same file.',
    events: ['tool_result'],
    supportsExpect: true,
    run: (event, state, paramsOrOrigin) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (!EDIT_TOOLS.has(event?.tool) || event?.is_error !== false) {
        return detectorResult(false);
      }
      const origin = extractOrigin(state, paramsOrOrigin);
      const originPath = normalizePath(origin?.path ?? '');
      const eventPath = normalizePath(event?.path ?? '');
      if (originPath) {
        if (!eventPath) return unknownResult();
        return detectorResult(eventPath === originPath);
      }
      return unknownResult();
    },
  }),

  Object.freeze({
    name: 'edit_applied',
    description: 'Matches a successfully applied native edit or write tool result.',
    events: ['tool_result'],
    supportsExpect: true,
    run: (event) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      return detectorResult(EDIT_TOOLS.has(event?.tool) && event?.is_error === false);
    },
  }),

  Object.freeze({
    name: 'native_edit',
    description: 'Expectation detector confirming a successful native edit or write tool call.',
    events: ['tool_result'],
    supportsExpect: true,
    run: (event) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      return detectorResult(EDIT_TOOLS.has(event?.tool) && event?.is_error === false);
    },
  }),

  Object.freeze({
    name: 'single_call_streak',
    description: 'Matches when consecutive single-call turns reach `min`.',
    events: ['tool_result'],
    supportsExpect: false,
    params: {
      min: { type: 'integer', min: 2, max: 50 },
    },
    run: (event, state, paramsOrOrigin) => {
      const min = extractParams(paramsOrOrigin).min ?? 4;
      if (typeof event?.turn_call_count === 'number' && event.turn_call_count >= 2) {
        return detectorResult(false);
      }
      const hasStateStreak = typeof state?.singleCallStreak === 'number' || typeof state?.single === 'number';
      const hasHistory = getHistoryEvents(state).length > 0;
      if (!hasStateStreak && !hasHistory) {
        if (typeof event?.turn === 'number' && event.turn < min) {
          return detectorResult(false);
        }
        return unknownResult();
      }
      const streak = getSingleCallStreak(event, state);
      if (streak === null) return unknownResult();
      return detectorResult(streak >= min);
    },
  }),

  Object.freeze({
    name: 'single_lookup_streak',
    description: 'Matches when consecutive single-call lookup turns reach `min`.',
    events: ['tool_result'],
    supportsExpect: false,
    params: {
      min: { type: 'integer', min: 2, max: 50 },
    },
    run: (event, state, paramsOrOrigin) => {
      const min = extractParams(paramsOrOrigin).min ?? 4;
      if ((typeof event?.turn_call_count === 'number' && event.turn_call_count >= 2) || !isLookupEvent(event)) {
        return detectorResult(false);
      }
      const hasStateStreak = typeof state?.singleLookupStreak === 'number' || typeof state?.lookups === 'number';
      const hasHistory = getHistoryEvents(state).length > 0;
      if (!hasStateStreak && !hasHistory) {
        if (typeof event?.turn === 'number' && event.turn < min) {
          return detectorResult(false);
        }
        return unknownResult();
      }
      const streak = getSingleLookupStreak(event, state);
      if (streak === null) return unknownResult();
      return detectorResult(streak >= min);
    },
  }),

  Object.freeze({
    name: 'batched_turn',
    description: 'Expectation detector confirming multiple tool calls were issued in one turn.',
    events: ['tool_call', 'tool_result'],
    supportsExpect: true,
    params: {
      min_calls: { type: 'integer', min: 2, max: 50 },
    },
    run: (event, state, paramsOrOrigin) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      const minCalls = extractParams(paramsOrOrigin).min_calls ?? 2;
      if (typeof event?.turn_call_count === 'number') {
        return detectorResult(event.turn_call_count >= minCalls);
      }
      if (typeof state?.turnCallCount === 'number') {
        return detectorResult(state.turnCallCount >= minCalls);
      }
      if (typeof state?.calls === 'number') {
        return detectorResult(state.calls >= minCalls);
      }
      const history = getHistoryEvents(state);
      if (history.length > 0 && typeof event?.turn === 'number') {
        const sameTurn = getEventsIncludingCurrent(event, state).filter(
          (e) => e && e.type === event.type && e.turn === event.turn && e.phase === event.phase,
        );
        return detectorResult(sameTurn.length >= minCalls);
      }
      return unknownResult();
    },
  }),

  Object.freeze({
    name: 'shell_rewrote_source',
    description: 'Matches shell commands that rewrite source files in-place instead of using native edit/write tools.',
    events: ['tool_call', 'tool_result'],
    supportsExpect: false,
    run: (event) => {
      if (!SHELL_TOOLS.has(event?.tool)) return detectorResult(false);
      if (event.type === 'tool_result') {
        if (isCancelledOrTimedOut(event)) return unknownResult();
        if (event.is_error === true) return detectorResult(false);
      }
      const cmd =
        typeof event.command === 'string'
          ? event.command
          : typeof event.input?.command === 'string'
            ? event.input.command
            : null;
      if (cmd === null) return unknownResult();
      return detectorResult(RE_SHELL_REWRITE.test(cmd));
    },
  }),

  Object.freeze({
    name: 'long_shell_output',
    description: 'Matches verbose shell tool outputs exceeding `min_lines` or `min_bytes`.',
    events: ['tool_result'],
    supportsExpect: false,
    params: {
      min_lines: { type: 'integer', min: 1, max: 100000 },
      min_bytes: { type: 'integer', min: 1, max: 10485760 },
    },
    run: (event, _state, paramsOrOrigin) => {
      if (!SHELL_TOOLS.has(event?.tool)) return detectorResult(false);
      const params = extractParams(paramsOrOrigin);
      const hasLines = typeof params.min_lines === 'number';
      const hasBytes = typeof params.min_bytes === 'number';
      const minLines = hasLines ? params.min_lines : hasBytes ? Infinity : 120;
      const minBytes = hasBytes ? params.min_bytes : hasLines ? Infinity : 8192;
      return checkOutputSize(event, minBytes, minLines);
    },
  }),

  Object.freeze({
    name: 'output_over',
    description: 'Matches any tool result whose output exceeds `kb` kilobytes or `lines` lines.',
    events: ['tool_result'],
    supportsExpect: false,
    params: {
      kb: { type: 'integer', min: 1, max: 10240 },
      lines: { type: 'integer', min: 1, max: 100000 },
    },
    run: (event, _state, paramsOrOrigin) => {
      const params = extractParams(paramsOrOrigin);
      const hasKb = typeof params.kb === 'number';
      const hasLines = typeof params.lines === 'number';
      const minBytes = hasKb ? params.kb * 1024 : hasLines ? Infinity : 16 * 1024;
      const minLines = hasLines ? params.lines : hasKb ? Infinity : 300;
      return checkOutputSize(event, minBytes, minLines);
    },
  }),

  Object.freeze({
    name: 'file_incomplete',
    description: 'Matches when adapter-captured file parse checks detect a truncated or unparseable written file.',
    events: ['tool_result'],
    supportsExpect: false,
    providesFacts: ['file', 'parse_error'],
    run: (event) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (hasMissingObservation(event, ['file_excerpts', 'parse'])) return unknownResult();

      const excerpts = event?.observations?.file_excerpts;
      if (!Array.isArray(excerpts) || excerpts.length === 0) {
        if (EDIT_TOOLS.has(event?.tool) && event?.is_error === false) {
          return unknownResult();
        }
        return detectorResult(false);
      }

      const targetPath = normalizePath(event?.path ?? '');
      if (!targetPath) return unknownResult();
      const pool = excerpts.filter((ex) => normalizePath(ex?.path) === targetPath);
      if (!pool.length) return unknownResult();

      const failed = pool.find((ex) => ex && ex.parse_ok === false);
      if (failed) {
        return detectorResult(true, {
          facts: {
            file: failed.path,
            parse_error:
              typeof failed.parse_error === 'string' && failed.parse_error.trim()
                ? failed.parse_error.trim()
                : 'File appears truncated or failed to parse',
          },
        });
      }

      if (pool.some((ex) => ex && typeof ex.parse_ok !== 'boolean')) {
        return unknownResult();
      }
      return detectorResult(false);
    },
  }),

  Object.freeze({
    name: 'file_parses',
    description: 'Expectation detector confirming adapter-captured file parse check succeeds cleanly.',
    events: ['tool_result', 'finish'],
    supportsExpect: true,
    run: (event, state, paramsOrOrigin) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (hasMissingObservation(event, ['file_excerpts', 'parse'])) return unknownResult();

      const excerpts = event?.observations?.file_excerpts;
      if (!Array.isArray(excerpts) || excerpts.length === 0) {
        return unknownResult();
      }

      const origin = extractOrigin(state, paramsOrOrigin);
      const targetPath = normalizePath(origin?.path ?? event?.path ?? '');
      if (!targetPath) return unknownResult();
      const match = excerpts.find((ex) => normalizePath(ex?.path) === targetPath);

      if (!match || typeof match.parse_ok !== 'boolean') {
        return unknownResult();
      }
      return detectorResult(match.parse_ok === true && match.truncated !== true);
    },
  }),

  Object.freeze({
    name: 'tests_regressed_twice',
    description: 'Matches when previously passing test checks fail repeatedly (`min_regressions`, default 2).',
    events: ['tool_result'],
    supportsExpect: false,
    providesFacts: ['regressed'],
    params: {
      min_regressions: { type: 'integer', min: 1, max: 20 },
    },
    run: (event, state, paramsOrOrigin) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (hasMissingObservation(event, ['test_runs'])) return unknownResult();

      const currentRuns = event?.observations?.test_runs;
      if (!Array.isArray(currentRuns) || currentRuns.length === 0) {
        return detectorResult(false);
      }

      const minRegressions = extractParams(paramsOrOrigin).min_regressions ?? 2;
      const allRuns = collectTestRuns(event, state);

      const seenPassedCases = new Set(Array.isArray(state?.passedTestCases) ? state.passedTestCases : []);
      const seenPassedCommands = new Set(Array.isArray(state?.passedTestCommands) ? state.passedTestCommands : []);
      const caseFailCounts = new Map();
      const cmdFailCounts = new Map();

      for (const { run } of allRuns) {
        for (const c of run.passed_cases ?? []) {
          seenPassedCases.add(c);
          caseFailCounts.set(c, 0);
        }
        for (const c of run.failed_cases ?? []) {
          if (seenPassedCases.has(c)) {
            caseFailCounts.set(c, (caseFailCounts.get(c) ?? 0) + 1);
          }
        }
        if (testRunPassed(run)) {
          seenPassedCommands.add(run.command);
          cmdFailCounts.set(run.command, 0);
        } else if (run.passed === false && seenPassedCommands.has(run.command) && (run.failed_cases ?? []).length === 0) {
          cmdFailCounts.set(run.command, (cmdFailCounts.get(run.command) ?? 0) + 1);
        }
      }

      const regressed = new Set();
      for (const run of currentRuns) {
        for (const c of run.failed_cases ?? []) {
          if ((caseFailCounts.get(c) ?? 0) >= minRegressions) {
            regressed.add(c);
          }
        }
        if (run.passed === false && (run.failed_cases ?? []).length === 0) {
          if ((cmdFailCounts.get(run.command) ?? 0) >= minRegressions) {
            regressed.add(run.command);
          }
        }
      }

      if (regressed.size === 0) return detectorResult(false);
      return detectorResult(true, {
        facts: { regressed: [...regressed].sort().join(', ') },
      });
    },
  }),

  Object.freeze({
    name: 'tests_green',
    description: 'Expectation detector confirming trusted test runs are green for the current revision.',
    events: ['tool_result', 'finish'],
    supportsExpect: true,
    run: (event, state, paramsOrOrigin) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (hasMissingObservation(event, ['test_runs'])) return unknownResult();

      const currentRev = getLatestDiffSha256(event, state);
      if (!currentRev) return unknownResult();
      const origin = extractOrigin(state, paramsOrOrigin);
      const runs = collectTestRuns(event, state).filter(({ event: ev }) =>
        origin?.seq == null || ev.seq > origin.seq);
      if (runs.length === 0) return unknownResult();

      const latest = latestRunsForRevision(runs, currentRev, (run) =>
        JSON.stringify([run.command, run.target]));
      const status = latestRunStatus(latest);
      if (!status.matched) return status;
      if (Array.isArray(origin?.regressed_cases) && origin.regressed_cases.length > 0) {
        const passedCases = new Set(latest.flatMap(({ run }) => run.passed_cases ?? []));
        if (passedCases.size === 0) return unknownResult();
        return detectorResult(origin.regressed_cases.every((c) => passedCases.has(c)));
      }
      if (origin?.command && !latest.some(({ run }) => run.command === origin.command)) {
        return detectorResult(false);
      }
      return detectorResult(true);
    },
  }),

  Object.freeze({
    name: 'diff_unclean',
    description: 'Matches when adapter-captured git hygiene observations report uncommitted diff problems.',
    events: ['tool_result', 'finish'],
    supportsExpect: false,
    providesFacts: ['problems'],
    run: (event) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (hasMissingObservation(event, ['git'])) return unknownResult();
      const git = event?.observations?.git;
      if (!git || !Array.isArray(git.problems)) return unknownResult();
      if (git.problems.length === 0) return detectorResult(false);
      return detectorResult(true, {
        facts: { problems: git.problems.join('; ') },
      });
    },
  }),

  Object.freeze({
    name: 'diff_clean',
    description: 'Expectation detector confirming adapter-captured git hygiene problems are cleared.',
    events: ['tool_result', 'finish'],
    supportsExpect: true,
    run: (event) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (hasMissingObservation(event, ['git'])) return unknownResult();
      const git = event?.observations?.git;
      if (!git || !Array.isArray(git.problems)) return unknownResult();
      return detectorResult(git.problems.length === 0);
    },
  }),

  Object.freeze({
    name: 'tests_passed_diff_unread',
    description: 'Matches after a passing test run when a large diff (>= `min_lines`) has not been read.',
    events: ['tool_result'],
    supportsExpect: false,
    params: {
      min_lines: { type: 'integer', min: 1, max: 100000 },
    },
    run: (event, _state, paramsOrOrigin) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      const runs = event?.observations?.test_runs;
      if (!runs?.some(testRunPassed)) return detectorResult(false);

      if (hasMissingObservation(event, ['git'])) return unknownResult();
      const git = event?.observations?.git;
      if (!git || typeof git.diff_lines !== 'number' || typeof git.diff_sha256 !== 'string' || !git.diff_sha256) {
        return unknownResult();
      }
      if (!runs.some((run) => testRunPassed(run) &&
        (!run.revision_sha256 || run.revision_sha256 === git.diff_sha256))) return detectorResult(false);
      const minLines = extractParams(paramsOrOrigin).min_lines ?? 40;
      return detectorResult(git.diff_lines >= minLines && git.diff_read_sha256 !== git.diff_sha256);
    },
  }),

  Object.freeze({
    name: 'diff_read',
    description: 'Expectation detector confirming the current diff revision has been read.',
    events: ['tool_result', 'finish'],
    supportsExpect: true,
    run: (event) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (hasMissingObservation(event, ['git'])) return unknownResult();
      const git = event?.observations?.git;
      if (!git) return unknownResult();
      if (git.dirty === false && git.diff_lines === 0) return detectorResult(true);
      if (typeof git.diff_sha256 !== 'string' || !git.diff_sha256) return unknownResult();
      return detectorResult(git.diff_read_sha256 === git.diff_sha256);
    },
  }),

  Object.freeze({
    name: 'diff_not_reviewed',
    description: 'Matches a build finish attempt whose current diff revision has not yet been reviewed.',
    events: ['finish'],
    supportsExpect: false,
    run: (event, state) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (event?.finish_status !== 'attempt') return detectorResult(false);
      if (hasMissingObservation(event, ['git'])) return unknownResult();

      const git = event?.observations?.git;
      if (!git) return unknownResult();
      if (git.dirty === false && (git.diff_lines === 0 || !git.diff_sha256)) {
        return detectorResult(false);
      }
      if (typeof git.diff_sha256 !== 'string' || !git.diff_sha256) {
        return unknownResult();
      }

      if (
        event.review_result &&
        (event.review_result.verdict === 'pass' || event.review_result.verdict === 'needs-fix')
      ) {
        return detectorResult(false);
      }
      if (state?.reviewedDiffSha256 === git.diff_sha256) {
        return detectorResult(false);
      }
      const history = getHistoryEvents(state);
      const alreadyReviewed = history.some(
        (ev) =>
          ev &&
          ev.type === 'finish' && ev.seq < event.seq &&
          !isCancelledOrTimedOut(ev) &&
          ev.observations?.git?.diff_sha256 === git.diff_sha256 &&
          (ev.review_result?.verdict === 'pass' || ev.review_result?.verdict === 'needs-fix'),
      );
      return detectorResult(!alreadyReviewed);
    },
  }),

  Object.freeze({
    name: 'findings_resolved',
    description: 'Expectation detector confirming isolated review passed with zero blocking findings.',
    events: ['finish'],
    supportsExpect: true,
    run: (event) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      const rr = event?.review_result;
      if (!rr || typeof rr !== 'object') return unknownResult();
      if (rr.verdict === 'failed' || rr.verdict === 'cancelled' || rr.verdict === 'timeout') {
        return unknownResult();
      }
      if (!Array.isArray(rr.findings)) return unknownResult();
      return detectorResult(rr.verdict === 'pass' && rr.findings.every((f) => f?.severity !== 'blocking'));
    },
  }),

  Object.freeze({
    name: 'budget_ahead_of_progress',
    description: 'Matches when elapsed budget share reaches `share` while implementation/verification lags behind.',
    events: ['tool_result'],
    supportsExpect: false,
    providesFacts: ['share'],
    params: {
      share: { type: 'number', min: 0.1, max: 0.99 },
    },
    run: (event, state, paramsOrOrigin) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      const threshold = extractParams(paramsOrOrigin).share ?? 0.6;
      const elapsedShare = event?.observations?.budget_elapsed_share;
      if (typeof elapsedShare !== 'number' || !Number.isFinite(elapsedShare)) {
        return unknownResult();
      }
      if (elapsedShare < threshold) return detectorResult(false);

      const changed = getChangedFiles(event, state);
      const history = getEventsIncludingCurrent(event, state);
      const hasEdits =
        typeof state?.hasEdits === 'boolean'
          ? state.hasEdits
          : (Array.isArray(changed) && changed.length > 0) ||
            history.some((e) => e && e.type === 'tool_result' && EDIT_TOOLS.has(e.tool) && e.is_error === false);

      const hasGreenTest = collectTestRuns(event, state).some(({ run }) => testRunPassed(run));

      if (hasEdits && hasGreenTest) {
        return detectorResult(false);
      }
      return detectorResult(true, {
        facts: { share: `${Math.round(elapsedShare * 100)}%` },
      });
    },
  }),

  Object.freeze({
    name: 'broad_traversal_blocked',
    description: 'Matches overly broad directory traversal tool calls targeting filesystem root or parent directories.',
    events: ['tool_call'],
    supportsExpect: false,
    run: (event) => {
      if (!['find', 'ls', 'grep'].includes(event?.tool)) return detectorResult(false);
      const rawPath =
        typeof event.path === 'string'
          ? event.path.trim()
          : typeof event.input?.path === 'string'
            ? event.input.path.trim()
            : '';
      if (!rawPath) return detectorResult(false);
      const norm = normalizePath(rawPath);
      return detectorResult(
        norm === '/' || /^[a-z]:$/i.test(norm) || norm === '~' || norm.startsWith('~/') ||
        rawPath.split(/[\\/]/).includes('..'),
      );
    },
  }),
]);
