// The generic "after editing <files>, <command> must pass" pair for declarative packs.
// The adapters digest the files and judge the command. Pure, deterministic, zero live I/O.

import {
  EDIT_TOOLS,
  detectorResult,
  evaluateInputs,
  extractParams,
  fileCheckPrefix,
  gitPath,
  hasMissingObservation,
  isCancelledOrTimedOut,
  matchesAnyGlob,
  unknownResult,
  unverifiableResult,
} from './helpers.mjs';
import { splitShellCommand } from '../shell-command.mjs';

/** Facts about one rule's files, and why its check is off in this project, if it is. */
function readFileCheck(event, state) {
  const { when, expect } = state?.rule ?? {};
  const prefix = fileCheckPrefix(when?.params, expect?.detector === 'command_passed_for_head' ? expect.params : null);
  const fact = (name) => event?.observations?.facts?.[`${prefix}_${name}`];
  return { prefix, fact, off: fact('inputs_untracked') ?? fact('checker_missing') };
}

function globProblem(glob) {
  if (/^(?:[\\/~!]|\.{1,2}[\\/]|[A-Za-z]:)/.test(glob) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(glob)) {
    return 'use a path relative to the repository root, such as "src/**/*.sql"';
  }
  if (/[{}?]/.test(glob)) return 'only "*" and "**" are special; list each alternative as its own glob';
  if (/[\\/]$/.test(glob)) return 'a folder matches no file; end the glob with "/**"';
  return null;
}

function commandProblem(pattern) {
  const [first] = pattern.split(' ');
  if (pattern !== pattern.trim() || !pattern.replaceAll('*', '').trim()) return 'name a command, such as "npm test*"';
  if (['cd', 'timeout', 'gtimeout', 'time', 'env'].includes(first) || /^\w+=/.test(first)) {
    return `leave out "${first}": a directory change, a time limit and variables before the command are ignored`;
  }
  const parts = splitShellCommand(pattern);
  if (parts?.commands.length !== 1 || parts.nested || parts.commands[0].operator) {
    return 'name one command without pipes, "&&", ";" or substitutions';
  }
  return null;
}

const problemsIn = (params, names, problemOf) => names.flatMap((name) =>
  (params[name] ?? []).map((value, i) => [value, problemOf(value), i]).filter(([, problem]) => problem)
    .map(([value, problem, i]) => ({ path: `${name}[${i}]`, message: `${JSON.stringify(value)}: ${problem}` })));

export const FILE_CHECK_DETECTORS = Object.freeze([
  Object.freeze({
    name: 'files_edited',
    description:
      'Matches when files that match `globs` (relative to the repository root) differ from the start of the session and nothing verified them yet. Covers edits, shell commands, deletions and renames, but not files that Git ignores. Pair it with `command_passed_for_head`.',
    events: ['tool_result', 'finish'],
    supportsExpect: false,
    recheckAtFinish: true,
    params: {
      globs: { type: 'string_array', required: true },
      exclude_globs: { type: 'string_array' },
    },
    checkParams: (params) => problemsIn(params, ['globs', 'exclude_globs'], globProblem),
    run: (event, state, params) => {
      const { prefix, fact, off } = readFileCheck(event, state);
      if (off) return unverifiableResult(off);
      if (!fact('input_digest')) {
        if (hasMissingObservation(event, [`${prefix}_input_digest`]) || isCancelledOrTimedOut(event)) return unknownResult();
        // A host or a saved session without digests still shows native edits.
        const { globs = [], exclude_globs: excluded = [] } = extractParams(params);
        if (event?.type === 'tool_result' && EDIT_TOOLS.has(event.tool) && event.is_error === false) {
          const path = event.path ? gitPath(event) : '';
          return detectorResult(matchesAnyGlob(path, globs) && !matchesAnyGlob(path, excluded));
        }
        return unknownResult();
      }
      // The check is already open. Opening it again would only restart its window.
      if (event.type === 'finish' && state?.openOrigins?.length) return detectorResult(false);
      // Undone edits need no check, also when an earlier version was checked.
      if (fact('input_digest') === fact('baseline_input_digest')) return detectorResult(false);
      const result = evaluateInputs(event, prefix);
      return result.matched ? { ...result, origin: { baseline_digest: fact('baseline_input_digest') } } : result;
    },
  }),

  Object.freeze({
    name: 'command_passed_for_head',
    description:
      'Expectation detector for `files_edited`: one command that matches `command_patterns` and no `exclude_command_patterns` exited with 0 on the current content of the files. `cd`, `env`, `timeout` and variables before the command are ignored. `directory` requires it to run in that folder of the repository, and `project_files` in a folder that holds one of these files.',
    events: ['tool_result', 'finish'],
    supportsExpect: true,
    requiresTrigger: 'files_edited',
    params: {
      command_patterns: { type: 'string_array', required: true },
      exclude_command_patterns: { type: 'string_array' },
      directory: { type: 'string' },
      project_files: { type: 'string_array' },
    },
    checkParams: (params) => [
      ...problemsIn(params, ['command_patterns'], commandProblem),
      ...problemsIn(params, ['project_files'], name => /[\\/*]/.test(name) ? 'name a file without a folder or "*", such as "go.mod"' : null),
      ...(params.directory && (globProblem(params.directory.replace(/\/$/, '')) || params.directory.includes('*'))
        ? [{ path: 'directory', message: `${JSON.stringify(params.directory)}: name one folder relative to the repository root, such as "services/api"` }]
        : []),
    ],
    run: (event, state) => {
      const { prefix, fact, off } = readFileCheck(event, state);
      if (off) return unverifiableResult(off);
      if (isCancelledOrTimedOut(event) || hasMissingObservation(event, [`${prefix}_input_digest`])) return unknownResult();
      const current = fact('input_digest');
      if (!current) return unknownResult();
      if (fact('last_verified_input_digest') === current) return detectorResult(true);
      // The baseline of the session that opened the check. A DSH subagent has its own.
      if (state?.origin?.baseline_digest === current) {
        return { matched: true, detail: 'The files have the same content as at the start of the session.' };
      }
      return detectorResult(false);
    },
  }),
]);
