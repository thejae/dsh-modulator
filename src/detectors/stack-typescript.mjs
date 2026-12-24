// Stack TypeScript-on-Node detectors for Pi Modulator v2.
// Evidence requirements are described in docs/evaluation/typescript-node-stack-eval.md.
// Pure, deterministic, zero external deps, zero live I/O/git/clock/network/model calls.

import { posix } from 'node:path';
import {
  EDIT_TOOLS,
  RE_NON_CHECK_TS_CMD,
  RE_TS_COMPILER_CMD,
  SHELL_TOOLS,
  TS_INPUT_GLOBS,
  collectTestRuns,
  detectorResult,
  extractOrigin,
  getChangedFiles,
  getLatestDiffSha256,
  hasMissingObservation,
  isCancelledOrTimedOut,
  latestRunsForRevision,
  latestRunStatus,
  matchesAnyGlob,
  testRunPassed,
  unknownResult,
} from './helpers.mjs';

const RE_TS_ESM_CODE = /\b(?:TS2834|TS2835|ERR_MODULE_NOT_FOUND)\b/;
const RE_RELATIVE_SPECIFIER = /['"`](\.\.?\/[^'"`\s]+)['"`]/;
const RE_BARE_PACKAGE_ERR =
  /Cannot find package ['"`]([^./'"`\s][^'"`\s]*)['"`]|Cannot find module ['"`]([^./'"`\s/][^'"`\s]*)['"`]/;

const RE_COMPILER_TARGET = /^(?:(?:ts|typescript):typecheck(?::.+)?|tsconfig(?:[.:/].+)?)$/i;

function compilerEvidence(facts, command, digest, current, accepted) {
  if (facts.ts_typecheck_verified === false || facts.ts_typecheck_covers_changed_projects === false) {
    return detectorResult(false);
  }
  if (typeof command === 'string' && RE_NON_CHECK_TS_CMD.test(command)) return detectorResult(false);
  if (accepted != null) {
    if (!Array.isArray(accepted)) return unknownResult();
    if (typeof command !== 'string') return unknownResult();
    if (!accepted.includes(command.trim())) return detectorResult(false);
  }

  const snapshots = [digest, facts.ts_typecheck_start_digest, facts.ts_typecheck_end_digest];
  if (snapshots.some((value) => value && value !== current)) return detectorResult(false);
  if (snapshots.some((value) => !value) || facts.ts_typecheck_covers_changed_projects !== true) {
    return unknownResult();
  }
  return detectorResult(true);
}

function compilerCheckKey(run, accepted) {
  if (RE_NON_CHECK_TS_CMD.test(run.command)) return null;
  const target = run.target?.trim();
  if (target && RE_COMPILER_TARGET.test(target)) return target;
  const possibleCheck = RE_TS_COMPILER_CMD.test(run.command) || /\btypecheck\b/i.test(run.command) ||
    (Array.isArray(accepted) && accepted.includes(run.command.trim()));
  return possibleCheck ? run.command : null;
}

function matchesImport(diagnostic, specifier) {
  const quoted = diagnostic.match(RE_RELATIVE_SPECIFIER)?.[1];
  if (quoted) {
    // The compiler often quotes the suggested emitted filename.
    return quoted === specifier || quoted.replace(/\.[mc]?js$/, '') === specifier;
  }
  // Node reports the absolute resolved filename instead of the import text.
  const missing = diagnostic.match(/Cannot find module ['"]([^'"]+)['"] imported from (\/.+)$/);
  return Boolean(missing && posix.join(posix.dirname(missing[2]), specifier) === missing[1]);
}

function getCurrentTsDigest(event, state) {
  const facts = event?.observations?.facts;
  if (typeof facts?.ts_input_digest === 'string' && facts.ts_input_digest.length > 0) {
    return facts.ts_input_digest;
  }
  return getLatestDiffSha256(event, state);
}

export const STACK_TYPESCRIPT_DETECTORS = Object.freeze([
  Object.freeze({
    name: 'ts_source_edited',
    description:
      'Matches applied TypeScript source/config edits and finish-time digest changes covering shell edits, deletions, extended configs, and package settings.',
    events: ['tool_result', 'finish'],
    supportsExpect: false,
    run: (event, state) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();

      const facts = event?.observations?.facts ?? {};
      const currentDigest = facts.ts_input_digest;
      const baselineDigest = facts.ts_baseline_input_digest ?? state?.tsBaselineInputDigest;
      const verifiedDigest = facts.ts_last_verified_input_digest ?? state?.tsLastVerifiedInputDigest;

      if (event?.type === 'tool_result') {
        if (EDIT_TOOLS.has(event.tool) && event.is_error === false) {
          if (matchesAnyGlob(event.path ?? '', TS_INPUT_GLOBS)) {
            return detectorResult(true);
          }
        }
        // Shell/external edits observed via changed input digest
        if (typeof currentDigest === 'string' && currentDigest.length > 0) {
          if (verifiedDigest && currentDigest !== verifiedDigest) return detectorResult(true);
          if (!verifiedDigest && baselineDigest && currentDigest !== baselineDigest) return detectorResult(true);
        }
        return detectorResult(false);
      }

      // Finish event: compare current input digest with baseline & last verified digest (covers shell edits/deletions)
      if (hasMissingObservation(event, ['ts_input_digest', 'git'])) return unknownResult();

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
      const hasTsChanges = changedFiles.some((f) => matchesAnyGlob(f, TS_INPUT_GLOBS));
      return detectorResult(hasTsChanges);
    },
  }),

  Object.freeze({
    name: 'ts_typecheck_passed_for_head',
    description:
      'Expectation detector requiring trusted compiler check evidence covering changed projects with identical input digest at start, completion, and decision time.',
    events: ['tool_result', 'finish'],
    supportsExpect: true,
    run: (event, state) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (hasMissingObservation(event, ['ts_typecheck', 'ts_input_digest', 'test_runs'])) {
        return unknownResult();
      }

      const facts = event?.observations?.facts ?? {};
      const current = getCurrentTsDigest(event, state);
      if (!current) return unknownResult();
      if (facts.ts_typecheck_covers_changed_projects === false) return detectorResult(false);
      const accepted = state?.tsAcceptedTypecheckCommands ?? facts.ts_accepted_typecheck_commands;
      const hasInputDigest = typeof facts.ts_input_digest === 'string' && facts.ts_input_digest.length > 0;
      const keyFor = (run) => compilerCheckKey(run, accepted);
      if (Object.hasOwn(facts, 'ts_typecheck_verified')) {
        if (facts.ts_typecheck_verified !== true) return detectorResult(false);
        const checks = latestRunsForRevision(collectTestRuns(event), current, keyFor);
        if (checks.length) {
          const status = latestRunStatus(checks);
          if (!status.matched) return status;
        }
        const result = compilerEvidence(facts, facts.ts_typecheck_command, facts.ts_typecheck_digest, current, accepted);
        if (!result.matched) return result;
        return hasInputDigest ? result : unknownResult();
      }

      const runs = collectTestRuns(event, state);
      if (!runs.length) return unknownResult();
      const latest = latestRunsForRevision(runs, current, keyFor);
      const status = latestRunStatus(latest);
      if (!status.matched) return status;

      let incomplete = !hasInputDigest;
      for (const { event: observed, run } of latest) {
        // A command allowlist narrows the trusted checks. It cannot attest
        // that a package script actually ran the compiler.
        if (!RE_COMPILER_TARGET.test(run.target?.trim() ?? '')) {
          incomplete = true;
          continue;
        }
        const evidence = observed.observations.facts ?? {};
        const result = compilerEvidence(evidence, run.command, run.revision_sha256, current,
          accepted ?? evidence.ts_accepted_typecheck_commands);
        if (result.unknown) incomplete = true;
        else if (!result.matched) return result;
      }
      return incomplete ? unknownResult() : detectorResult(true);
    },
  }),

  Object.freeze({
    name: 'node_esm_ts_import_error',
    description:
      'Matches a failed command caused by an extensionless/wrong-extension relative import in a Node ESM TypeScript project where the intended local target exists.',
    events: ['tool_result'],
    supportsExpect: false,
    run: (event) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (!SHELL_TOOLS.has(event?.tool)) return detectorResult(false);
      if (event.is_error !== true) return detectorResult(false);
      if (hasMissingObservation(event, ['node_esm', 'esm_target', 'esm_failing_specifier'])) return unknownResult();
      if (typeof event.output_excerpt !== 'string') return unknownResult();

      const diagnostics = event.output_excerpt.split(/\r?\n/).filter((line) => RE_TS_ESM_CODE.test(line));
      if (!diagnostics.length || diagnostics.every((line) => RE_BARE_PACKAGE_ERR.test(line))) {
        return detectorResult(false);
      }

      const facts = event.observations?.facts ?? {};
      if (facts.node_esm === false || facts.esm_target_exists === false ||
          facts.accepts_extensionless_relative_import === true) return detectorResult(false);
      const specifier = facts.esm_failing_specifier;
      if (facts.node_esm !== true || facts.esm_target_exists !== true ||
          typeof specifier !== 'string' || !specifier.trim()) return unknownResult();
      if (!/^\.\.?\//.test(specifier)) return detectorResult(false);

      for (const line of diagnostics) {
        if (RE_BARE_PACKAGE_ERR.test(line) || !matchesImport(line, specifier)) continue;
        if (line.includes('ERR_MODULE_NOT_FOUND')) {
          // Runtime resolution failures alone do not prove an emit mismatch.
          if (facts.esm_wrong_extension === false) return detectorResult(false);
          if (facts.esm_wrong_extension !== true) return unknownResult();
        }
        return detectorResult(true);
      }
      return detectorResult(false);
    },
  }),

  Object.freeze({
    name: 'esm_import_fixed_cleanly',
    description:
      'Expectation detector requiring a corrected relative specifier resolving to the intended target, preserved module/typecheck settings, and a passing rerun of the original failing check.',
    events: ['tool_result', 'finish'],
    supportsExpect: true,
    run: (event, state, paramsOrOrigin) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (hasMissingObservation(event, ['esm_import', 'test_runs'])) return unknownResult();

      const facts = event?.observations?.facts ?? {};

      // Explicitly fail if module or typecheck settings were weakened/altered
      if (facts.ts_module_settings_preserved === false) {
        return detectorResult(false);
      }
      if (facts.esm_specifier_resolved === false) {
        return detectorResult(false);
      }

      // Require adapter confirmation for both specifier resolution and preserved settings
      if (facts.esm_specifier_resolved !== true || facts.ts_module_settings_preserved !== true) {
        return unknownResult();
      }

      const origin = extractOrigin(state, paramsOrOrigin);
      const expectedCmd =
        (typeof origin?.command === 'string' && origin.command.trim()) ||
        (typeof facts.esm_original_command === 'string' && facts.esm_original_command.trim()) ||
        '';
      if (!expectedCmd) return unknownResult();

      const currentDigest = getCurrentTsDigest(event, state);
      if (!currentDigest) return unknownResult();
      const matching = collectTestRuns(event, state).filter(({ event: ev, run }) => {
        if (run.command.trim() !== expectedCmd) return false;
        if (typeof origin?.seq === 'number') return ev.seq > origin.seq;
        if (typeof origin?.turn === 'number') return ev.turn > origin.turn;
        return ev === event;
      });
      const latest = matching.at(-1)?.run;
      if (!latest?.revision_sha256) return unknownResult();
      return detectorResult(testRunPassed(latest) && latest.revision_sha256 === currentDigest);
    },
  }),
]);
