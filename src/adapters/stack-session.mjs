// Keep input history per session and verification snapshots per tool call.
import {
  computeElixirInputDigest,
  computeTsInputDigest,
  isMixCheck,
  isVerificationCommand,
  sha256Prefixed,
} from './pi/observations.mjs';
import { ELIXIR_INPUT_GLOBS, matchesAnyGlob, RE_ELIXIR_NON_CHECK_CMD, RE_MIX_NO_RESULT, TS_INPUT_GLOBS } from '../detectors/helpers.mjs';
import { powerShellMixInfo } from '../shell-command.mjs';

// Differs from every real input digest, so inputs compared with it count as changed.
// It is also the baseline of a checkout that had no TypeScript inputs.
const UNKNOWN_INPUTS = sha256Prefixed('');

const FINISH_STACK_FACT_KEYS = Object.freeze([
  'ts_input_digest',
  'ts_inputs_untracked',
  'ts_baseline_input_digest',
  'ts_last_verified_input_digest',
  'ts_typecheck_verified',
  'elixir_input_digest',
  'elixir_inputs_untracked',
  'elixir_baseline_input_digest',
  'elixir_last_verified_input_digest',
  'elixir_check_verified',
  'esm_specifier_resolved',
  'ts_module_settings_preserved',
  'esm_original_command',
]);

const STACK_DETECTORS = {
  typescript: ['ts_source_edited', 'node_esm_ts_import_error', 'ts_typecheck_passed_for_head', 'esm_import_fixed_cleanly'],
  elixir: ['elixir_source_edited', 'elixir_compile_or_test_passed_for_head'],
};

/**
 * List the roles in which an active rule reads each stack's input digest. The digest reads every
 * source file after each edit and command, so a session takes it only in those roles.
 */
export function stackDigestRoles(activeRules) {
  const rolesFor = (detectors) => new Set(activeRules
    .filter(({ rule }) => detectors.includes(rule.when.detector) || detectors.includes(rule.expect?.detector))
    .flatMap(({ rule }) => rule.when.role ?? ['chat', 'build', 'review']));
  return { typescript: rolesFor(STACK_DETECTORS.typescript), elixir: rolesFor(STACK_DETECTORS.elixir) };
}

export function finishStackEvidence(attempt) {
  if (!attempt) return {};
  const facts = {};
  for (const key of FINISH_STACK_FACT_KEYS) {
    if (Object.hasOwn(attempt.facts ?? {}, key)) facts[key] = attempt.facts[key];
  }
  return {
    ...(Object.keys(facts).length ? { facts } : {}),
    ...(attempt.missing_observations ? { missing_observations: [...attempt.missing_observations] } : {}),
  };
}

export function createStackSession({ observeTypeScript, observeElixir }) {
  const ts = observeTypeScript ? {
    baselineDigest: null,
    lastDigest: null,
    lastVerifiedDigest: null,
    pendingEsmError: null,
    hadInputs: false,
    onTsState(update) {
      if (!update || typeof update !== 'object') return;
      switch (update.type) {
        case 'baseline':
          if (update.digest) ts.baselineDigest ??= update.digest;
          break;
        case 'digest':
          if (update.digest) ts.lastDigest = update.digest;
          break;
        case 'untracked':
          // Keep scanning even if the last TypeScript file disappears during the gap.
          ts.hadInputs ||= Boolean(ts.lastDigest || update.hasInputs);
          ts.lastDigest = null;
          break;
        case 'typecheck_passed':
          if (update.digest) ts.lastVerifiedDigest = update.digest;
          break;
        case 'typecheck_failed':
          if (!update.digest || ts.lastVerifiedDigest === update.digest) ts.lastVerifiedDigest = null;
          break;
        case 'esm_error':
          if (update.pendingEsmError) ts.pendingEsmError = update.pendingEsmError;
          break;
        case 'esm_resolved':
          ts.pendingEsmError = null;
          break;
      }
    },
  } : null;
  const elixir = observeElixir ? { baselineDigest: null, lastDigest: null, lastVerifiedDigest: null } : null;

  return {
    /**
     * Continue from the input digests in an earlier session's events. `changedFiles`
     * are the changes in the checkout now. Returns facts about inputs that changed
     * without a recorded digest, so an earlier check cannot count for them.
     */
    restore(events, changedFiles) {
      const factsOf = event => event?.observations?.facts ?? {};
      const start = factsOf(events.find(event => event.type === 'start'));
      const later = events.filter(event => event.type !== 'start').map(factsOf);
      const unrecorded = {};
      for (const [state, stack, globs] of [[ts, 'ts', TS_INPUT_GLOBS], [elixir, 'elixir', ELIXIR_INPUT_GLOBS]]) {
        const current = state?.lastDigest; // From the start of this run.
        if (!current) continue;
        const [input, baseline, verified] = ['input', 'baseline_input', 'last_verified_input'].map(name => `${stack}_${name}_digest`);
        const recorded = later.filter(facts => facts[input]);
        if (start[input] || recorded.length) {
          state.baselineDigest = later.find(facts => facts[baseline])?.[baseline] ?? start[input] ?? UNKNOWN_INPUTS;
          const last = recorded.at(-1) ?? start;
          const failed = last[`${stack}_${stack === 'ts' ? 'typecheck' : 'check'}_verified`] === false && last[verified] === last[input];
          state.lastVerifiedDigest = failed ? null : last[verified] ?? null;
          // A later untracked interval closed the old check. Re-evaluate the
          // recovered inputs even when they match the last readable snapshot.
          const untracked = `${stack}_inputs_untracked`;
          const latest = later.findLast(facts => facts[input] || facts[untracked]);
          if (last[input] === current && !latest?.[untracked]) continue;
        } else {
          if (!changedFiles.some(path => matchesAnyGlob(path, globs))) continue;
          state.baselineDigest = UNKNOWN_INPUTS;
        }
        unrecorded[input] = current;
        unrecorded[baseline] = state.baselineDigest;
        if (state.lastVerifiedDigest) unrecorded[verified] = state.lastVerifiedDigest;
      }
      return unrecorded;
    },
    beforeCall(cwd, tool, command, powerShell = false) {
      if (!cwd || tool !== 'bash' || !command) return null;
      const digests = {};
      if (powerShell) {
        const { checks, hiddenChecks, statusChecks } = powerShellMixInfo(command, cwd);
        // A real exit code covers only the final chain. Inferred failures can
        // come from earlier tests, including ones against a previous build.
        const evidence = (candidates, needsSummary) => {
          if (!candidates?.length) return null;
          let verifiesInputs = true;
          for (const check of candidates) {
            const args = check.join(' ');
            const skip = check[1] === 'test' ? RE_MIX_NO_RESULT : RE_ELIXIR_NON_CHECK_CMD;
            if (skip.test(args)) return null;
            if (RE_ELIXIR_NON_CHECK_CMD.test(args)) verifiesInputs = false;
          }
          return { command, needsSummary, verifiesInputs };
        };
        const status = evidence(statusChecks, false);
        const summary = evidence(checks, true);
        const hidden = evidence(hiddenChecks, true);
        if (status || summary || hidden) digests.powerShellMix = { status, summary, hidden };
      }
      const mix = digests.powerShellMix;
      if (elixir && (mix?.status?.verifiesInputs || mix?.summary?.verifiesInputs || mix?.hidden?.verifiesInputs ||
          isMixCheck(command, cwd))) {
        digests.elixir = computeElixirInputDigest(cwd).digest;
      }
      if (ts && (isVerificationCommand(command, cwd) || command.trim() === ts.pendingEsmError?.originalCommand)) {
        digests.ts = computeTsInputDigest(cwd, { force: Boolean(ts.lastDigest || ts.hadInputs) }).digest;
      }
      return Object.keys(digests).length > 0 ? digests : null;
    },
    contexts(start, exitCode, effectiveExitCode = exitCode) {
      const mix = start?.powerShellMix;
      // Missing status leaves all checks possible. Zero rules out reliable batch exits.
      const inferred = exitCode === 0 ? mix?.hidden : mix?.summary;
      return {
        tsContext: ts && { ...ts, startDigest: start?.ts },
        elixirContext: elixir,
        elixirStartDigest: start?.elixir,
        powerShellMix: effectiveExitCode !== exitCode ? inferred : mix?.status ?? mix?.summary,
      };
    },
  };
}
