// Stack Elixir detectors for Pi Modulator v2.
// Clean, conservative, pure, deterministic; zero live I/O/git/clock/network/model calls.

import {
  EDIT_TOOLS,
  ELIXIR_INPUT_GLOBS,
  mixCheckCommand,
  RE_ELIXIR_NON_CHECK_CMD,
  collectTestRuns,
  detectorResult,
  evaluateInputDigestChange,
  getChangedFiles,
  getLatestDiffSha256,
  hasMissingObservation,
  isCancelledOrTimedOut,
  latestRunsForRevision,
  latestRunStatus,
  matchesAnyGlob,
  unknownResult,
  unverifiableResult,
} from './helpers.mjs';

function getCurrentElixirDigest(event, state) {
  const facts = event?.observations?.facts;
  if (typeof facts?.elixir_input_digest === 'string' && facts.elixir_input_digest.length > 0) {
    return facts.elixir_input_digest;
  }
  return getLatestDiffSha256(event, state);
}

function mixCheckKey(run) {
  const command = run.command.trim();
  if (RE_ELIXIR_NON_CHECK_CMD.test(command) || /[;&|\r\n`$<>]/.test(command)) return null;
  const target = run.target?.trim();
  if (target && /^(?:elixir|mix):(?:compile|test)(?::.+)?$/i.test(target)) return target;
  return mixCheckCommand(command);
}

export const STACK_ELIXIR_DETECTORS = Object.freeze([
  Object.freeze({
    name: 'elixir_source_edited',
    description: 'Matches applied Elixir source or Mix configuration edits and finish-time digest changes.',
    events: ['tool_result', 'finish'],
    supportsExpect: false,
    run: (event, state) => {
      const facts = event?.observations?.facts ?? {};
      if (facts.elixir_inputs_untracked) return unverifiableResult(facts.elixir_inputs_untracked);
      const currentDigest = facts.elixir_input_digest;
      const baselineDigest = facts.elixir_baseline_input_digest ?? state?.elixirBaselineInputDigest;
      const verifiedDigest = facts.elixir_last_verified_input_digest ?? state?.elixirLastVerifiedInputDigest;

      if (event?.type === 'tool_result') {
        if (!isCancelledOrTimedOut(event) && EDIT_TOOLS.has(event.tool) && event.is_error === false) {
          if (matchesAnyGlob(event.path ?? '', ELIXIR_INPUT_GLOBS)) {
            return detectorResult(true);
          }
        }
        // A failed rerun can invalidate a previously satisfied check without another edit.
        if (facts.elixir_check_invalidated && currentDigest && baselineDigest && currentDigest !== baselineDigest) {
          return detectorResult(true);
        }
        return evaluateInputDigestChange(event, {
          current: currentDigest,
          previous: facts.elixir_previous_input_digest,
          baseline: baselineDigest,
          verified: verifiedDigest,
          missingKey: 'elixir_input_digest',
        });
      }

      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (hasMissingObservation(event, ['elixir_input_digest', 'git'])) return unknownResult();
      if (typeof currentDigest === 'string' && currentDigest.length > 0) {
        if (typeof verifiedDigest === 'string' && verifiedDigest.length > 0) {
          return detectorResult(currentDigest !== verifiedDigest);
        }
        if (typeof baselineDigest === 'string' && baselineDigest.length > 0) {
          return detectorResult(currentDigest !== baselineDigest);
        }
        return unknownResult();
      }

      const changedFiles = getChangedFiles(event, state);
      if (changedFiles === null) return unknownResult();
      return detectorResult(changedFiles.some((f) => matchesAnyGlob(f, ELIXIR_INPUT_GLOBS)));
    },
  }),

  Object.freeze({
    name: 'elixir_compile_or_test_passed_for_head',
    description:
      'Expectation detector confirming trusted Mix compile or ExUnit test verification passed for the current revision.',
    events: ['tool_result', 'finish'],
    supportsExpect: true,
    run: (event, state) => {
      const facts = event?.observations?.facts ?? {};
      if (facts.elixir_inputs_untracked) return unverifiableResult(facts.elixir_inputs_untracked);
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (hasMissingObservation(event, ['elixir_check', 'elixir_input_digest', 'test_runs'])) {
        return unknownResult();
      }

      const currentDigest = getCurrentElixirDigest(event, state);
      if (!currentDigest) return unknownResult();

      if (Object.hasOwn(facts, 'elixir_check_verified')) {
        if (facts.elixir_check_verified !== true) return detectorResult(false);
        const checkDigest = facts.elixir_check_digest;
        if (typeof checkDigest !== 'string' || !checkDigest) return unknownResult();
        const checks = latestRunsForRevision(collectTestRuns(event), currentDigest, mixCheckKey);
        if (checkDigest !== currentDigest) return detectorResult(false);
        return checks.length ? latestRunStatus(checks) : detectorResult(true);
      }

      const runs = collectTestRuns(event, state);
      if (runs.length === 0) return unknownResult();

      return latestRunStatus(latestRunsForRevision(runs, currentDigest, mixCheckKey));
    },
  }),
]);
