// Keep input history per session and verification snapshots per tool call.
import { posix } from 'node:path';
import {
  computeElixirInputDigest,
  computeTsInputDigest,
  digestBeforeFileCheck,
  isMixCheck,
  isVerificationCommand,
  sha256Prefixed,
} from './pi/observations.mjs';
import { projectTool } from './project-coverage.mjs';
import { restoreFlutterState } from './flutter-check.mjs';
import { commandMatch, globMatcher } from '../contracts/patterns.mjs';
import { ELIXIR_INPUT_GLOBS, fileCheckPrefix, matchesAnyGlob, RE_ELIXIR_NON_CHECK_CMD, RE_MIX_NO_RESULT, TS_INPUT_GLOBS } from '../detectors/helpers.mjs';
import { powerShellMixInfo } from '../shell-command.mjs';

// Differs from every real input digest, so inputs compared with it count as changed.
// It is also the baseline of a checkout that had no TypeScript inputs.
const UNKNOWN_INPUTS = sha256Prefixed('');

const FINISH_STACK_FACT_KEYS = Object.freeze([
  'ts_input_digest',
  'ts_inputs_untracked',
  'ts_checker_missing',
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

const RE_FILE_CHECK_FACT = /^files_[0-9a-f]{12}_/;

const STACK_DETECTORS = {
  typescript: ['ts_source_edited', 'node_esm_ts_import_error', 'ts_typecheck_passed_for_head', 'esm_import_fixed_cleanly'],
  elixir: ['elixir_source_edited', 'elixir_compile_or_test_passed_for_head'],
};

const rolesOf = (rule) => [rule.when.role ?? ['chat', 'build', 'review']].flat();

/** The active rules that watch files of their own, with `files_edited`. */
export function fileCheckRules(activeRules) {
  return activeRules.map(({ rule }) => rule).filter(({ when }) => when.detector === 'files_edited');
}

/** What a session tracks for each different `files_edited` rule. Rules with the same parameters share it. */
function createFileChecks(rules, verified) {
  const checks = new Map();
  for (const rule of rules) {
    const { id, when, expect } = rule;
    const run = expect?.detector === 'command_passed_for_head' ? expect.params : null;
    const [globs, excluded] = [when.params.globs, when.params.exclude_globs ?? []].map(list => list.map(globMatcher));
    const { command_patterns: patterns = [], exclude_command_patterns: rejected = [], directory, project_files: projectFiles } = run ?? {};
    const prefix = fileCheckPrefix(when.params, run);
    if (checks.has(prefix)) continue;
    // A command that works, or cannot start, does so for every session on the same files.
    const shared = verified[prefix] ??= {
      verifiedDigest: null,
      canRun: false, // A command that the rule accepts has run, whatever its result.
      cannotRun: null, // The last such command that could not start.
      failedTestDigests: new Set(), // Restoring earlier content also restores its outstanding failures.
    };
    checks.set(prefix, {
      ruleId: id,
      tool: projectTool(rule),
      projects: shared.projects ??= {},
      prefix,
      patterns,
      projectFiles,
      directory: directory && posix.normalize(directory).replace(/(?<=.)\/$/, ''),
      isInput: path => globs.some(matches => matches(path)) && !excluded.some(matches => matches(path)),
      // `spellings` are the ways to write one command.
      accepts: spellings => {
        let accepted = false;
        for (const args of spellings) {
          const original = args.join(' ');
          const normalized = args.map(arg => arg.replace(/(?<=.)\/$/, '')).join(' ');
          // A trailing slash is optional unless a pattern explicitly asks for one.
          // For example, `pytest* */*` rejects nested paths but allows `pytest tests/`.
          const matches = pattern => commandMatch(pattern, /\/(?: |$)/.test(pattern) ? original : normalized);
          if (/\s--(?:help|version)(?=[\s=]|$)/.test(normalized) || rejected.some(matches)) return false;
          if (patterns.some(matches)) accepted = true;
        }
        return accepted;
      },
      baselineDigest: null,
      lastDigest: null,
      get lastVerifiedDigest() { return shared.verifiedDigest; },
      set lastVerifiedDigest(digest) { shared.verifiedDigest = digest; },
      shared,
    });
  }
  return [...checks.values()];
}

/**
 * List the roles in which an active rule reads each stack's input digest. The digest reads every
 * source file after each edit and command, so a session takes it only in those roles.
 */
export function stackDigestRoles(activeRules) {
  const rolesFor = (detectors) => new Set(activeRules
    .filter(({ rule }) => detectors.includes(rule.when.detector) || detectors.includes(rule.expect?.detector))
    .flatMap(({ rule }) => rolesOf(rule)));
  return {
    typescript: rolesFor(STACK_DETECTORS.typescript),
    elixir: rolesFor(STACK_DETECTORS.elixir),
    files: new Set(fileCheckRules(activeRules).flatMap(rolesOf)),
  };
}

export function finishStackEvidence(attempt) {
  if (!attempt) return {};
  const facts = {};
  for (const [key, value] of Object.entries(attempt.facts ?? {})) {
    if (FINISH_STACK_FACT_KEYS.includes(key) || RE_FILE_CHECK_FACT.test(key)) facts[key] = value;
  }
  return {
    ...(Object.keys(facts).length ? { facts } : {}),
    ...(attempt.missing_observations ? { missing_observations: [...attempt.missing_observations] } : {}),
  };
}

/** Sessions that work on the same files can share `verified`, so a check that passes in one counts in all. */
export function createStackSession({ observeTypeScript, observeElixir, fileRules = [] }, verified = {}) {
  const fileChecks = createFileChecks(fileRules, verified);
  const ts = observeTypeScript ? {
    baselineDigest: null,
    lastDigest: null,
    get lastVerifiedDigest() { return verified.ts ?? null; },
    set lastVerifiedDigest(digest) { verified.ts = digest; },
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
  const elixir = observeElixir ? {
    projects: verified.elixirProjects ??= {},
    baselineDigest: null,
    lastDigest: null,
    get lastVerifiedDigest() { return verified.elixir ?? null; },
    set lastVerifiedDigest(digest) { verified.elixir = digest; },
  } : null;

  return {
    fileChecks,
    /**
     * Continue from the input digests in an earlier session's events. `changedFiles`
     * are the changes in the checkout now. Returns facts about inputs that changed
     * without a recorded digest, so an earlier check cannot count for them.
     */
    restore(events, changedFiles) {
      const factsOf = event => event?.observations?.facts ?? {};
      const start = factsOf(events.find(event => event.type === 'start'));
      const later = events.filter(event => event.type !== 'start').map(factsOf);
      // A check can be open without any failed tests. Only replay explicit
      // failure transitions, including those on inputs later edited away.
      for (const check of fileChecks) {
        if (check.tool === 'flutter') continue;
        const { prefix } = check;
        const outstanding = new Set();
        for (const facts of later) {
          const failed = facts[`${prefix}_failed_tests`];
          const cleared = facts[`${prefix}_cleared_tests`];
          if (Array.isArray(failed)) for (const key of failed) outstanding.add(key);
          if (Array.isArray(cleared)) for (const key of cleared) outstanding.delete(key);
        }
        check.restoredFailures = outstanding.size ? outstanding : null;
      }
      const unrecorded = {};
      for (const [state, stack, isInput] of [
        [ts, 'ts', path => matchesAnyGlob(path, TS_INPUT_GLOBS)],
        [elixir, 'elixir', path => matchesAnyGlob(path, ELIXIR_INPUT_GLOBS)],
        ...fileChecks.map(check => [check, check.prefix, check.isInput]),
      ]) {
        let current = state?.lastDigest; // From the start of this run.
        if (!current) continue;
        const [input, baseline, verified] = ['input', 'baseline_input', 'last_verified_input'].map(name => `${stack}_${name}_digest`);
        const recorded = later.filter(facts => facts[input]);
        if (start[input] || recorded.length) {
          state.baselineDigest = later.find(facts => facts[baseline])?.[baseline] ?? start[input] ?? UNKNOWN_INPUTS;
          const last = recorded.at(-1) ?? start;
          // Do not infer a clean sibling from a pre-coverage trace or an
          // unrecorded edit. Partial passes never cross a session boundary.
          if (state.tool === 'flutter' && restoreFlutterState(state, start, later)) {
            current = state.lastDigest;
          } else if (state.projects?.baseline && state.baselineDigest !== current) {
            const affected = last[`${stack}_changed_projects`];
            const roots = state.projects.baseline;
            if (last[input] === current && Array.isArray(affected) && affected.some(dir => roots.has(dir))) {
              for (const dir of affected) roots.delete(dir);
            } else roots.clear();
            state.projects.digest = null;
          }
          const failed = last[`${stack}_${stack === 'ts' ? 'typecheck' : 'check'}_verified`] === false && last[verified] === last[input];
          state.lastVerifiedDigest = failed ? null : last[verified] ?? null;
          // A later untracked interval closed the old check. Re-evaluate the
          // recovered inputs even when they match the last readable snapshot.
          const untracked = `${stack}_inputs_untracked`;
          const latest = later.findLast(facts => facts[input] || facts[untracked]);
          if (last[input] === current && !latest?.[untracked]) continue;
        } else {
          if (!changedFiles.some(isInput)) continue;
          state.baselineDigest = UNKNOWN_INPUTS;
          if (state.projects?.baseline) {
            state.projects.baseline.clear();
            state.projects.digest = null;
          }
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
      const files = digestBeforeFileCheck(cwd, fileChecks, command);
      if (files) digests.files = files;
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
        fileChecks,
        fileStartDigests: start?.files,
        powerShellMix: effectiveExitCode !== exitCode ? inferred : mix?.status ?? mix?.summary,
      };
    },
  };
}
