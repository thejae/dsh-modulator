// Universal build & chat detectors for Pi Modulator v2.
// Pure, deterministic, zero external deps, zero live I/O/git/clock/network/model calls.

import { createHash } from 'node:crypto';
import {
  EDIT_TOOLS,
  LOOKUP_TOOLS,
  RE_EDIT_MISMATCH,
  RE_PATH_NOT_FOUND,
  RE_PI_DUPLICATE_EDIT,
  RE_SHELL_REWRITE,
  SHELL_TOOLS,
  basenamePosix,
  caseNames,
  collectTestChecks,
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
  gitPath,
  hasMissingObservation,
  isCancelledOrTimedOut,
  isLookupEvent,
  latestRunsForRevision,
  latestRunStatus,
  normalizePath,
  sourceEditedSinceCheck,
  testRunPassed,
  unknownResult,
} from './helpers.mjs';
import { sourceLanguage } from '../source-end.mjs';
import { testCaseName, testCheckKey } from '../shell-command.mjs';

// A reviewer needs every line of the change. `output_over` still moves a very long diff to a file.
const RE_READS_DIFF = /\bgit\b[^;&|\n]*\s(?:diff|show)\b/;

// Match the revision recorded by the shell adapters on a clean checkout.
function observedTestRevision(event) {
  if (hasMissingObservation(event, ['git'])) return null;
  const git = event?.observations?.git;
  if (git?.dirty !== false || git.diff_sha256) return git?.diff_sha256;
  return git.head_sha ? 'sha256:' + createHash('sha256').update(git.head_sha).digest('hex') : null;
}

function currentTestRevisions(event) {
  const { ts_input_digest: ts, elixir_input_digest: elixir } = event.observations?.facts ?? {};
  return [observedTestRevision(event), ts, elixir].filter(Boolean);
}

/**
 * Checks that passed earlier and failed in their latest run, for a finish attempt. One failure
 * while working is normal, so nothing reports it before the finish.
 */
function failedChecksAtFinish(event, state) {
  // A reviewer does not answer for the builder's checks.
  if (event.finish_status !== 'attempt' || event.role !== 'build') return detectorResult(false);
  const held = new Set(state?.openOrigins?.map((origin) => origin.check));
  const current = currentTestRevisions(event);
  const matches = [];
  for (const [check, { command, cases, failing, passedRevision }] of collectTestChecks(event, state)) {
    // The same code also passed, so the test is flaky or the builder undid a trial change.
    if (!failing || held.has(check) || current.includes(passedRevision)) continue;
    const regressed = [...cases].filter(([name, { count }]) => name !== null && count > 0);
    matches.push({
      facts: { regressed: regressed.map(([name]) => name).sort().join(', ') || command, regressed_check: command },
      origin: {
        check, command, finish_only: true,
        ...(regressed.length ? { regressed_cases: regressed.map(([, { line }]) => line) } : {}),
      },
    });
  }
  const [first, ...additionalMatches] = matches;
  return first ? { matched: true, ...first, additionalMatches } : detectorResult(false);
}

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

// Any `timeout` counts, including an invalid one, which the tool reports to the model itself.
function lacksTimeLimit(event, fact) {
  if (!SHELL_TOOLS.has(event?.tool) || Object.hasOwn(event.input ?? {}, 'timeout')) return detectorResult(false);
  const unlimited = event.observations?.facts?.[fact];
  return typeof unlimited === 'boolean' ? detectorResult(unlimited) : unknownResult();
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
      if (!RE_EDIT_MISMATCH.test(event.output_excerpt) && !RE_PI_DUPLICATE_EDIT.test(event.output_excerpt)) {
        return detectorResult(false);
      }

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
      if (origin?.path) {
        if (!event.path) return unknownResult();
        return detectorResult(gitPath(event) === gitPath(origin));
      }
      return unknownResult();
    },
  }),

  Object.freeze({
    name: 'file_access_succeeded',
    description: 'A native read, edit or write returned successfully for a named file.',
    events: ['tool_result'],
    supportsExpect: false,
    run: (event) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      return detectorResult((event.tool === 'read' || EDIT_TOOLS.has(event.tool)) &&
        !!event.path && event.is_error === false);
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
    name: 'root_search_unlimited',
    description:
      'Matches a shell call that searches the whole disk with `find /` and has no time limit. Commands that also run something which may need longer match another detector.',
    events: ['tool_call'],
    supportsExpect: false,
    run: (event) => lacksTimeLimit(event, 'unlimited_root_search'),
  }),

  Object.freeze({
    name: 'test_run_unlimited',
    description:
      'Matches a shell call that runs tests, lint, type checks or an inline script without a time limit, set through the tool or with `timeout`.',
    events: ['tool_call'],
    supportsExpect: false,
    run: (event) => lacksTimeLimit(event, 'unlimited_test_run'),
  }),

  Object.freeze({
    name: 'command_unlimited',
    description:
      'Matches any other shell call without a time limit, except database migrations and commands that start a background process.',
    events: ['tool_call'],
    supportsExpect: false,
    run: (event) => lacksTimeLimit(event, 'unlimited_command'),
  }),

  Object.freeze({
    name: 'long_shell_output',
    description: 'Matches verbose shell tool outputs exceeding `min_lines` or `min_bytes`, except the diff that a reviewer reads.',
    events: ['tool_result'],
    supportsExpect: false,
    params: {
      min_lines: { type: 'integer', min: 1, max: 100000 },
      min_bytes: { type: 'integer', min: 1, max: 10485760 },
    },
    run: (event, _state, paramsOrOrigin) => {
      if (!SHELL_TOOLS.has(event?.tool)) return detectorResult(false);
      if (event.role === 'review' && RE_READS_DIFF.test(event.command ?? '')) return detectorResult(false);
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
    providesFacts: ['file', 'parse_error', 'repair'],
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
            // A long file written in full again can be cut off again.
            repair: sourceLanguage(targetPath)
              ? 'If it was cut off, keep the existing text and add only the rest.'
              : 'Rewrite the complete file cleanly.',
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
      const sameFile = origin?.path && event?.path && gitPath(event) === gitPath(origin);
      const targetPath = normalizePath((sameFile ? event.path : origin?.path ?? event?.path) ?? '');
      if (!targetPath) return unknownResult();
      const match = excerpts.find((ex) => normalizePath(ex?.path) === targetPath);

      if (!match || typeof match.parse_ok !== 'boolean') {
        return unknownResult();
      }
      // `truncated` describes the excerpt. The adapter parsed the whole file.
      return detectorResult(match.parse_ok);
    },
  }),

  Object.freeze({
    name: 'tests_regressed_twice',
    description: 'Matches when previously passing test checks fail repeatedly (`min_regressions`, default 2). A rule with `if_ignored` also holds the finish when the latest run of such a check failed, even once.',
    events: ['tool_result'],
    supportsExpect: false,
    providesFacts: ['regressed', 'regressed_check'],
    params: {
      min_regressions: { type: 'integer', min: 1, max: 20 },
    },
    recheckAtFinish: true,
    run: (event, state, paramsOrOrigin) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (event?.type === 'finish') return failedChecksAtFinish(event, state);
      if (hasMissingObservation(event, ['test_runs'])) return unknownResult();

      const currentRuns = event?.observations?.test_runs;
      if (!Array.isArray(currentRuns) || currentRuns.length === 0) {
        return detectorResult(false);
      }

      const minRegressions = extractParams(paramsOrOrigin).min_regressions ?? 2;
      const checks = collectTestChecks(event, state);
      // A tool result may report several commands and need not have a command of its own.
      const regressions = new Map();
      for (const run of currentRuns) {
        if (run.passed === null) continue;
        const check = testCheckKey(run.command);
        const cases = checks.get(check)?.cases;
        if (!cases) continue; // Later runs in this batch evicted the check.
        const failedNames = run.failed_cases?.length ? caseNames(run.failed_cases) : [null];
        for (const name of failedNames) {
          if ((cases.get(name)?.count ?? 0) < minRegressions) continue;
          if (!regressions.has(check)) regressions.set(check, { command: run.command, names: new Set() });
          regressions.get(check).names.add(name ?? run.command);
        }
      }
      if (!regressions.size) return detectorResult(false);

      const matches = [];
      for (const [check, { command, names }] of regressions) {
        // A partial pass resets the failure count, but the open check still needs every
        // regressed case to pass together on the revision that clears it.
        const previous = state?.openOrigins?.find((origin) => origin.check === check);
        const unresolved = new Map();
        for (const line of previous?.regressed_cases ?? []) unresolved.set(testCaseName(line), line);
        for (const [name, { count, line }] of checks.get(check).cases) {
          if (name !== null && count >= minRegressions) unresolved.set(name, line);
        }
        matches.push({
          facts: {
            regressed: [...new Set([...names, ...unresolved.keys()])].sort().join(', '),
            regressed_check: command,
          },
          origin: { check, command, ...(unresolved.size > 0 ? { regressed_cases: [...unresolved.values()] } : {}) },
        });
      }
      const [first, ...additionalMatches] = matches;
      return { matched: true, ...first, additionalMatches };
    },
  }),

  Object.freeze({
    name: 'tests_green',
    description: 'Expectation detector confirming trusted test runs are green for the current revision and name each regressed test as passed.',
    events: ['tool_result', 'finish'],
    supportsExpect: true,
    run: (event, state, paramsOrOrigin) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (hasMissingObservation(event, ['test_runs'])) return unknownResult();

      const origin = extractOrigin(state, paramsOrOrigin);
      // A retry after a refused finish has the same exceptions as the first attempt.
      // A repeated failure replaces this origin and still requires its own command.
      if (origin?.finish_only && event.type === 'finish' && event.finish_status === 'attempt') {
        const entry = collectTestChecks(event, state).get(origin.check);
        if (entry?.coveredBySuite || (entry?.failing && currentTestRevisions(event).includes(entry.passedRevision))) {
          return detectorResult(true);
        }
      }
      const currentRev = event.observations?.git?.dirty === false
        ? observedTestRevision(event) : getLatestDiffSha256(event, state);
      if (!currentRev) return unknownResult();
      const runs = collectTestRuns(event, state).filter(({ event: ev }) =>
        origin?.seq == null || ev.seq > origin.seq);
      if (runs.length === 0) return unknownResult();

      // Mix records the input digest used by the Elixir gate. Count that
      // evidence only if both the Git diff and the Elixir inputs still match.
      // The same applies to a compiler run and the TypeScript inputs.
      const { elixir_input_digest: inputs, ts_input_digest: tsInputs } = event.observations?.facts ?? {};
      const revisions = runs.map(entry => {
        const { event: observed, run } = entry;
        if (tsInputs && run.revision_sha256 === tsInputs && observedTestRevision(observed) === currentRev) {
          return { ...entry, run: { ...run, revision_sha256: currentRev } };
        }
        if (!inputs || run.revision_sha256 !== inputs || observedTestRevision(observed) !== currentRev) return entry;
        const facts = observed.observations.facts;
        if (facts?.elixir_input_digest !== inputs || !Object.hasOwn(facts, 'elixir_check_verified')) return entry;
        if (run.passed && !(facts.elixir_check_verified && facts.elixir_check_digest === inputs)) return entry;
        return { ...entry, run: { ...run, revision_sha256: currentRev } };
      });
      const latest = latestRunsForRevision(revisions, currentRev, (run) =>
        JSON.stringify([testCheckKey(run.command), run.target]));
      // Judge only the check that regressed. Another check that regressed is held separately.
      const check = origin?.check ?? (origin?.command && testCheckKey(origin.command));
      const relevant = check
        ? latest.filter(({ run }) => testCheckKey(run.command) === check)
        : latest;
      const status = latestRunStatus(relevant);
      if (!status.matched) return status;
      if (Array.isArray(origin?.regressed_cases) && origin.regressed_cases.length > 0) {
        const passedCases = caseNames(relevant.flatMap(({ run }) => run.passed_cases ?? []));
        const required = origin.regressed_cases.map(testCaseName);
        if (required.every((name) => passedCases.has(name))) return detectorResult(true);
        // The same check passes, but its output cannot show whether these cases ran. A correct
        // fix can look the same as a removed test, so stop waiting without reporting a pass.
        if (relevant.some(({ run }) => run.cases_omitted)) {
          return {
            ...unknownResult(),
            unverifiable: true,
            detail: 'The check passed, but its output does not list every test that passed, so nothing confirms that the regressed tests passed.',
          };
        }
        if (passedCases.size === 0 || required.includes(null)) return unknownResult();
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
    name: 'edits_unchecked',
    description: 'Matches a finish attempt when source files changed after the last command that could check them: tests, a type check, lint, a build or the program. The result of that command does not matter. Never matches while another verification rule holds the finish.',
    events: ['finish'],
    supportsExpect: false,
    providesFacts: ['unchecked_files'],
    run: (event, state) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (event?.finish_status !== 'attempt') return detectorResult(false);
      const git = event.observations?.git;
      if (!git || hasMissingObservation(event, ['git'])) return unknownResult();
      // Without a shell the model cannot run anything. Only Pi reports its tools.
      if (event.observations.facts?.has_shell === false || state?.openVerification) return detectorResult(false);
      // Hosts that do not track the build's commits report only uncommitted changes.
      if (git.dirty === false && !git.review_sha256) return detectorResult(false);
      const files = sourceEditedSinceCheck(event, state);
      if (files.length === 0) return detectorResult(false);
      const shown = files.slice(0, 5).join(', ');
      return detectorResult(true, {
        facts: { unchecked_files: files.length > 5 ? `${shown} and ${files.length - 5} more` : shown },
      });
    },
  }),

  Object.freeze({
    name: 'diff_not_reviewed',
    description: 'Matches a build finish attempt whose changes, committed or not, have not yet been reviewed.',
    events: ['finish'],
    supportsExpect: false,
    run: (event, state) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (event?.finish_status !== 'attempt') return detectorResult(false);
      if (hasMissingObservation(event, ['git'])) return unknownResult();

      const git = event?.observations?.git;
      if (!git) return unknownResult();
      // Commits without a usable starting point leave work that no review covered.
      const nothingElse = git.unreviewable_commits === true ? unknownResult() : detectorResult(false);
      // A restore can leave a diff against HEAD but no change against the build base.
      if (git.review_base_sha && !git.review_sha256) return nothingElse;
      // Hosts that do not track the build's commits report only uncommitted changes.
      const revisionOf = (g) => g?.review_sha256 ?? g?.diff_sha256;
      const revision = revisionOf(git);
      if (git.dirty === false && !git.review_sha256 && (git.diff_lines === 0 || !revision)) {
        return nothingElse;
      }
      if (typeof revision !== 'string' || !revision) {
        return unknownResult();
      }

      if (
        event.review_result &&
        (event.review_result.verdict === 'pass' || event.review_result.verdict === 'needs-fix')
      ) {
        return detectorResult(false);
      }
      if (state?.reviewedDiffSha256 === revision) {
        return nothingElse;
      }
      const history = getHistoryEvents(state);
      const alreadyReviewed = history.some(
        (ev) =>
          ev &&
          ev.type === 'finish' && ev.seq < event.seq &&
          !isCancelledOrTimedOut(ev) &&
          revisionOf(ev.observations?.git) === revision &&
          (ev.review_result?.verdict === 'pass' || ev.review_result?.verdict === 'needs-fix'),
      );
      return alreadyReviewed ? nothingElse : detectorResult(true);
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

      // A check has a null case only after a run of it passed.
      const hasGreenTest = [...collectTestChecks(event, state).values()].some(({ cases }) => cases.has(null));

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
      // The event's path can already be relative to the project. Judge what the model wrote.
      const written = event.input?.path ?? event.path;
      const rawPath = typeof written === 'string' ? written.trim() : '';
      if (!rawPath) return detectorResult(false);
      const norm = normalizePath(rawPath);
      return detectorResult(
        norm === '/' || /^[a-z]:$/i.test(norm) || norm === '~' || norm.startsWith('~/') ||
        rawPath.split(/[\\/]/).includes('..'),
      );
    },
  }),
]);
