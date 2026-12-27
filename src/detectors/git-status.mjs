import { detectorResult, isCancelledOrTimedOut } from './helpers.mjs';

// The host has already run the command. Recognize only plain, single Git
// invocations. No shell expansion, pipelines, alternate checkouts or aliases.
function invocation(event, verb) {
  const command = event.command;
  if (event.tool !== 'bash' || isCancelledOrTimedOut(event) || event.truncated || event.redacted ||
      event.observations?.facts?.command_unreadable || typeof command !== 'string' ||
      command.length > 1024 || !/^[a-zA-Z0-9_./:=@ \t-]+$/.test(command)) return null;
  const [git, name, ...args] = command.trim().split(/[ \t]+/);
  return git === 'git' && name === verb ? args : null;
}

function succeeded(event) {
  return !event.is_error && event.exit_code === 0;
}

const unmerged = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
const short = new Set(['--short', '-s', '-sb', '-bs', '--porcelain', '--porcelain=v1']);

function inspection(event) {
  const status = invocation(event, 'status');
  if (status) return !status.length || (status.length === 1 &&
    (short.has(status[0]) || status[0] === '--porcelain=v2'));
  const diff = invocation(event, 'diff');
  return diff && (!diff.length || (diff.length === 1 && ['--cached', '--staged'].includes(diff[0])));
}

// `m` and `?` in the second column mark changes inside a submodule.
const shortXY = /^(?:[ MTARC][MTDm?]|[MTADRC] | [ARC])$/;
const v2Conflict = /^(?:[0-7]{6} ){4}(?:(?:[a-f0-9]{40}|[a-f0-9]{64}) ){3}.+$/;
const v2Change = /^(?:[0-7]{6} ){3}(?:(?:[a-f0-9]{40}|[a-f0-9]{64}) ){2}.+$/;

// Read the status columns only. A filename that looks like another status
// line stays part of its own record. Reject mixed output and unknown formats.
function statusKind(event) {
  const args = invocation(event, 'status');
  if (!args || !succeeded(event) || args.length !== 1 || !event.output_excerpt) return null;
  const v2 = args[0] === '--porcelain=v2';
  if (!v2 && !short.has(args[0])) return null;

  const untracked = v2 ? '? ' : '?? ';
  let staged = false, unstaged = false, conflicts = false;
  for (const line of event.output_excerpt.split(/\r?\n/)) {
    if (!line || (!v2 && /^(?:## |!! )/.test(line)) || (v2 && line.startsWith('! '))) continue;
    if (line.startsWith(untracked)) {
      if (line.length === untracked.length) return null;
      unstaged = true;
      continue;
    }
    let xy;
    if (v2) {
      // v2 uses '.' for unchanged and a dedicated 'u' record for conflicts.
      const record = /^([12u]) (\S{2}) (?:N\.\.\.|S[.C][.M][.U]) (.+)$/.exec(line);
      if (!record) return null;
      const [, type, status, rest] = record;
      xy = status.replaceAll('.', ' ');
      if (type === 'u') {
        if (!unmerged.has(xy) || !v2Conflict.test(rest)) return null;
      } else if (unmerged.has(xy) || !v2Change.test(rest)) return null;
    } else {
      if (line.length < 4 || line[2] !== ' ') return null;
      xy = line.slice(0, 2);
    }
    if (unmerged.has(xy)) conflicts = true;
    else if (!shortXY.test(xy)) return null;
    else {
      staged ||= xy[0] !== ' ';
      unstaged ||= xy[1] !== ' ';
    }
  }
  if (conflicts) return 'unmerged';
  if (staged && unstaged) return 'mixed';
  return staged || unstaged ? 'dirty' : null;
}

export const GIT_STATUS_CHANGES = Object.freeze({
  name: 'git_status_changes',
  description: 'A short or porcelain status shows changes, optionally classified by index and worktree state.',
  events: ['tool_result'],
  supportsExpect: false,
  params: { kind: { type: 'enum', values: ['dirty', 'mixed', 'unmerged'] } },
  run(event, _state, params) {
    const kind = statusKind(event);
    return detectorResult(kind !== null && (!params?.kind || kind === params.kind));
  },
});

// History retains Git observations but no previous stdout. Require positive
// evidence from the start of this build and abandon it after an opaque shell
// command. No inference that a particular path belongs to somebody else.
function broadStage(event, state) {
  const args = invocation(event, 'add');
  if (!args || !succeeded(event) || args.length !== 1 || !['-A', '--all'].includes(args[0])) return false;
  const history = state?.history ?? [];
  const start = history[0];
  if (history.length > 24 || start?.type !== 'start' || start.role !== 'build') return false;
  const initial = start.observations?.git;
  if (!initial?.dirty) return false;
  let current = initial;
  for (const prior of history.slice(1)) {
    if (event.call_id && prior.type === 'tool_call' && prior.call_id === event.call_id) continue;
    if (prior.role !== 'build' || prior.type === 'start' || prior.type === 'finish') return false;
    if (prior.tool === 'bash') {
      if (!inspection(prior)) return false;
    } else if (!['read', 'edit', 'write'].includes(prior.tool)) return false;
    if (prior.observations?.git) current = prior.observations.git;
  }
  current = event.observations?.git ?? current;
  if (!current.dirty || initial.head_sha !== current.head_sha || initial.branch !== current.branch) return false;
  // A shared path is positive evidence even if a large checkout exceeds
  // the comparison budget. If the prefix has no overlap, stay silent.
  const paths = git => [...(git.changed_files ?? []).slice(0, 256), ...(git.untracked_files ?? []).slice(0, 256)];
  const original = new Set(paths(initial));
  return paths(current).some(path => original.has(path));
}

const GIT_STAGE_REVIEW = Object.freeze({
  name: 'git_stage_review',
  description: 'A repository-wide add succeeded shortly after a build began with uncommitted files.',
  events: ['tool_result'],
  supportsExpect: false,
  run: (event, state) => detectorResult(broadStage(event, state)),
});

const GIT_CLEAN_PREVIEW = Object.freeze({
  name: 'git_clean_preview',
  description: 'A Git clean dry run listed files for removal.',
  events: ['tool_result'],
  supportsExpect: false,
  run(event) {
    const args = invocation(event, 'clean');
    return detectorResult(Boolean(args && succeeded(event) &&
      args.every(arg => arg === '--dry-run' || /^-[ndfxX]+$/.test(arg)) &&
      args.some(arg => arg === '--dry-run' || arg.includes('n')) &&
      /^Would remove [^\r\n]+$/m.test(event.output_excerpt ?? '')));
  },
});

const GIT_PUSH_REJECTED = Object.freeze({
  name: 'git_push_rejected',
  description: 'A failed Git push reports a rejected ref with a non-fast-forward or fetch-first reason.',
  events: ['tool_result'],
  supportsExpect: false,
  run(event) {
    const args = invocation(event, 'push');
    const failed = event.exit_code > 0 || (event.exit_code == null && event.is_error === true);
    if (!args || !failed || !args.every(arg => !arg.startsWith('-') ||
        ['--porcelain', '--set-upstream', '-u'].includes(arg))) return detectorResult(false);
    // Both normal and --porcelain push results have a status flag, ref
    // mapping and reason. A server hint, hook message or permission error
    // that mentions non-fast-forward is insufficient.
    const output = event.output_excerpt ?? '';
    const rejected = args.includes('--porcelain')
      ? /^!\t[^:\s]+:[^:\s]+\t\[rejected\] \((?:non-fast-forward|fetch first)\)$/m
      : /^ ?! +\[rejected\] +\S+ -> \S+ \((?:non-fast-forward|fetch first)\)$/m;
    return detectorResult(rejected.test(output));
  },
});

export const GIT_DETECTORS = Object.freeze([
  GIT_STATUS_CHANGES, GIT_STAGE_REVIEW, GIT_CLEAN_PREVIEW, GIT_PUSH_REJECTED,
]);
