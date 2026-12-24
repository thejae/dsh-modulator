// Adapter-side observation capture for the DeepSeek Harness (`dsh`) v2 adapter.
// All filesystem I/O, Git inspection, and clock reads live strictly in the adapter
// (never inside the deterministic engine or pure detectors).
// Pure Node >=22.19 ESM, zero external dependencies.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_MAX_FILE_EXCERPT_CHARS = 8192;
const MAX_SCHEMA_FILE_EXCERPT_CHARS = 32768;
const DEFAULT_MAX_FILE_EXCERPT_LINES = 120;
const DEFAULT_MAX_DIR_ENTRIES = 100;
const MAX_SCHEMA_DIR_ENTRIES = 500;
const DEFAULT_MAX_OUTPUT_EXCERPT_CHARS = 16384;
const MAX_SCHEMA_OUTPUT_EXCERPT_CHARS = 65536;
const DEFAULT_GIT_TIMEOUT_MS = 5000;
const DEFAULT_GIT_MAX_BUFFER = 4 * 1024 * 1024;
const MAX_OBSERVATION_BYTES = 16 * 1024 * 1024;

const RE_GIT_SHA = /^[0-9a-f]{7,40}$/;
const RE_CONFLICT_MARKER = /^(<{7}|={7}|>{7})(?:\s|$)/m;
// Credit only standalone verification commands (not pipelines or echoed text).
const RE_TEST_COMMAND =
  /^(?:npm\s+(?:run\s+)?(?:test|t|typecheck|check|lint|db:test-rollback|migrate)|pnpm\s+(?:test|typecheck|check)|yarn\s+(?:test|typecheck)|node\s+--test|npx\s+(?:tsc|vitest|jest|mocha|ava)|tsc|vitest|jest|mocha|pytest|go\s+test|cargo\s+test|mix\s+(?:compile|test)|rspec|phpunit|rollback|migrate)(?:[ \t]+[a-zA-Z0-9_./:@%+=,-]+)*$/;
const RE_GIT_DIFF_CMD = /^git\s+(?:--no-pager\s+)?diff(?:\s+(?:--no-color|--binary|HEAD|--staged|--cached))*$/;
const RE_EDIT_MISMATCH =
  /old\s?_?(?:text|string)|FS_EDIT_NOT_FOUND|exact\s+text|did\s+not\s+match|does\s+not\s+match|could\s+not\s+find|not\s+found\s+in|no\s+match/i;
const RE_PATH_NOT_FOUND =
  /ENOENT|FS_NOT_FOUND|No such file or directory|cannot find path|does not exist|:\s*not found\b/i;

export function sha256Prefixed(data) {
  const hash = createHash('sha256').update(data).digest('hex');
  return `sha256:${hash}`;
}

// Resolve the nearest existing path component, including dangling symlinks.
function canonicalPath(path) {
  let current = resolve(path);
  const tail = [];
  while (!lstatSync(current, { throwIfNoEntry: false })) {
    if (current === dirname(current)) throw new Error('Unresolvable path');
    tail.push(basename(current));
    current = dirname(current);
  }
  return resolve(realpathSync.native(current), ...tail.reverse());
}

function isOutsideRelative(rel) {
  return rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel);
}

function expandToolPath(path) {
  const value = path.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, ' ').replace(/^@/, '');
  if (value === '~') return homedir();
  if (value.startsWith('~/') || (sep === '\\' && value.startsWith('~\\'))) {
    return join(homedir(), value.slice(2));
  }
  if (value.startsWith('file://')) return fileURLToPath(value);
  return value;
}

export function resolveInsideCheckout(cwd, candidatePath) {
  const invalid = { ok: false, reason: 'invalid_path', absPath: null, relPath: null };
  if (typeof cwd !== 'string' || !cwd || typeof candidatePath !== 'string' || !candidatePath.trim()) {
    return invalid;
  }
  try {
    const expanded = expandToolPath(candidatePath);
    const absPath = canonicalPath(resolve(cwd, expanded));
    const rel = relative(canonicalPath(cwd), absPath);
    if (isOutsideRelative(rel)) return { ok: false, reason: 'escapes_checkout', absPath, relPath: rel };
    return { ok: true, reason: null, absPath, relPath: rel.split(sep).join('/') || '.' };
  } catch {
    return invalid;
  }
}

export function isPathOutsideCheckout(targetPath, checkoutDir) {
  if (!targetPath || !checkoutDir) return false;
  try {
    return isOutsideRelative(relative(canonicalPath(checkoutDir), canonicalPath(targetPath)));
  } catch {
    return false;
  }
}

/**
 * Normalize DeepSeek Harness native tool names to Pi Modulator v2 canonical tool vocabulary.
 * `dsh` names its file-finder tool `glob`; mapping it to `find` enables universal lookup
 * and `block-root-traversal` rules without modifying core detectors.
 */
export function normalizeDshToolName(toolName) {
  const raw = typeof toolName === 'string' ? toolName.trim() : '';
  if (!raw) return 'unknown';
  if (raw === 'glob') return 'find';
  return raw.slice(0, 128);
}

/**
 * Extract the target path from a `dsh` tool argument object.
 * Absolute paths inside `cwd` are normalized to checkout-relative POSIX paths so
 * glob-based pack rules match consistently; escaping paths are preserved verbatim
 * so refusal rules (such as `block-root-traversal`) still see them.
 */
export function extractPathFromInput(input, cwd = null) {
  if (!input || typeof input !== 'object') return undefined;
  const candidate =
    input.file_path ??
    input.path ??
    input.file ??
    input.dir_path ??
    input.directory ??
    input.target;
  if (typeof candidate !== 'string' || candidate.trim().length === 0) return undefined;
  const trimmed = candidate.trim();
  if (cwd && isAbsolute(trimmed)) {
    const inside = resolveInsideCheckout(cwd, trimmed);
    if (inside.ok && inside.relPath) {
      return inside.relPath.slice(0, 4096);
    }
  }
  return trimmed.slice(0, 4096);
}

export function extractCommandFromInput(toolName, input) {
  if (!input || typeof input !== 'object') return undefined;
  if (toolName !== 'bash' && typeof input.command !== 'string') return undefined;
  return typeof input.command === 'string' && input.command.length > 0
    ? input.command.slice(0, 32768)
    : undefined;
}

export function extractDshErrorCode(result) {
  const code = result?.error?.info?.code ?? result?.error?.code ?? null;
  return typeof code === 'string' && code.length > 0 ? code : null;
}

export function extractDshExitCode(result) {
  const candidates = [
    result?.value?.exitCode,
    result?.value?.exit_code,
    result?.exitCode,
    result?.exit_code,
    result?.details?.exitCode,
    result?.meta?.exitCode,
  ];
  for (const raw of candidates) {
    if (Number.isSafeInteger(raw)) return raw;
  }
  return null;
}

/**
 * Annotate the event-only `output_excerpt` with canonical detector cues when `dsh`
 * surfaces structured filesystem errors (`FS_EDIT_NOT_FOUND`, `FS_NOT_FOUND`).
 * Never mutates the actual tool output returned to the model.
 */
export function annotateDshErrorExcerpt(excerpt, { tool = null, isError = false, errorCode = null } = {}) {
  const base = typeof excerpt === 'string' ? excerpt : '';
  if (!isError) return base;
  const tags = [];
  if (
    tool === 'edit' &&
    (errorCode === 'FS_EDIT_NOT_FOUND' || /old_string\s+was\s+not\s+found/i.test(base)) &&
    !/old\s?_?text|did not match|not found in file/i.test(base)
  ) {
    tags.push('[FS_EDIT_NOT_FOUND: old_text did not match]');
  }
  if (
    (errorCode === 'FS_NOT_FOUND' || /:\s*not found\b/i.test(base)) &&
    !/\bENOENT\b|No such file or directory|file not found|path does not exist/i.test(base)
  ) {
    tags.push('[FS_NOT_FOUND: ENOENT]');
  }
  if (tags.length === 0) return base;
  const suffix = `\n${tags.join(' ')}`;
  if (base.length + suffix.length <= MAX_SCHEMA_OUTPUT_EXCERPT_CHARS) {
    return `${base}${suffix}`;
  }
  return `${base.slice(0, MAX_SCHEMA_OUTPUT_EXCERPT_CHARS - suffix.length)}${suffix}`;
}

function clampString(str, maxChars) {
  if (typeof str !== 'string') return { text: '', truncated: false };
  if (str.length <= maxChars) return { text: str, truncated: false };
  return { text: str.slice(0, maxChars), truncated: true };
}

/**
 * Capture a bounded file excerpt conforming to `event.schema.json#/$defs/fileExcerpt`.
 */
export function captureFileExcerpt(cwd, targetPath, options = {}) {
  const maxChars = Math.min(
    options.maxChars ?? DEFAULT_MAX_FILE_EXCERPT_CHARS,
    MAX_SCHEMA_FILE_EXCERPT_CHARS,
  );
  const maxLines = Math.max(1, options.maxLines ?? DEFAULT_MAX_FILE_EXCERPT_LINES);
  const startLine = Math.max(1, options.startLine ?? 1);

  const resolved = resolveInsideCheckout(cwd, targetPath);
  if (!resolved.ok) {
    return { excerpt: null, missing: `file_excerpt_${resolved.reason}` };
  }
  if (!existsSync(resolved.absPath)) {
    return { excerpt: null, missing: 'file_excerpt_not_found' };
  }

  try {
    const stat = lstatSync(resolved.absPath);
    if (!stat.isFile()) {
      return { excerpt: null, missing: 'file_excerpt_not_file' };
    }
    if (stat.size > 1024 * 1024) {
      return { excerpt: null, missing: 'file_excerpt_too_large' };
    }
    const fullText = readFileSync(resolved.absPath, 'utf8');
    const contentSha = sha256Prefixed(fullText);
    const allLines = fullText.split(/\r?\n/);
    const sliceStart = Math.min(startLine - 1, Math.max(0, allLines.length - 1));
    const sliceEndExclusive = Math.min(allLines.length, sliceStart + maxLines);
    const selectedLines = allLines.slice(sliceStart, sliceEndExclusive);
    const joined = selectedLines.join('\n');
    const clamped = clampString(joined, maxChars);
    const truncated = sliceEndExclusive < allLines.length || sliceStart > 0 || clamped.truncated;
    const endLine = Math.max(sliceStart + 1, sliceStart + clamped.text.split('\n').length);

    const excerpt = {
      path: resolved.relPath.slice(0, 4096),
      start_line: sliceStart + 1,
      end_line: endLine,
      content: clamped.text,
      truncated,
      content_sha256: contentSha,
    };

    if (resolved.relPath.endsWith('.json')) {
      try {
        JSON.parse(fullText);
        excerpt.parse_ok = true;
      } catch (err) {
        excerpt.parse_ok = false;
        excerpt.parse_error = String(err?.message ?? err).slice(0, 2000);
      }
    }

    return { excerpt, missing: null };
  } catch {
    return { excerpt: null, missing: 'file_excerpt_unreadable' };
  }
}

/**
 * Capture a bounded directory listing for `targetPath` (or its nearest existing ancestor
 * inside the checkout) conforming to `event.schema.json#/$defs/directoryListing`.
 */
export function captureDirectoryListing(cwd, targetPath, options = {}) {
  const maxEntries = Math.min(
    Math.max(1, options.maxEntries ?? DEFAULT_MAX_DIR_ENTRIES),
    MAX_SCHEMA_DIR_ENTRIES,
  );
  const absCwd = resolve(cwd);
  const realCwd = existsSync(absCwd) ? realpathSync(absCwd) : absCwd;
  const resolved = resolveInsideCheckout(realCwd, targetPath || '.');
  if (!resolved.ok) {
    return { listing: null, missing: `dir_listing_${resolved.reason}` };
  }

  let candidate = resolved.absPath;
  while (candidate && candidate !== dirname(candidate)) {
    if (existsSync(candidate)) {
      try {
        if (lstatSync(candidate).isDirectory()) break;
      } catch {
        // continue walking up
      }
    }
    const parent = dirname(candidate);
    const relParent = relative(realCwd, parent);
    if (isOutsideRelative(relParent)) {
      candidate = realCwd;
      break;
    }
    candidate = parent;
  }

  if (!existsSync(candidate)) {
    return { listing: null, missing: 'dir_listing_not_found' };
  }

  try {
    const dirents = readdirSync(candidate, { withFileTypes: true })
      .filter((d) => d.name !== '.git')
      .map((d) => (d.isDirectory() ? `${d.name}/` : d.name))
      .filter((name) => name.length > 0 && name.length <= 512)
      .sort();
    const truncated = dirents.length > maxEntries;
    const entries = dirents.slice(0, maxEntries);
    const relDir = (relative(realCwd, candidate).replace(/\\/g, '/') || '.').slice(0, 4096);
    return {
      listing: {
        path: relDir,
        entries,
        truncated,
      },
      missing: null,
    };
  } catch {
    return { listing: null, missing: 'dir_listing_unreadable' };
  }
}

function runGit(cwd, args, timeoutMs = DEFAULT_GIT_TIMEOUT_MS) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    maxBuffer: DEFAULT_GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function checkoutRoot(cwd) {
  try {
    return runGit(cwd, ['rev-parse', '--show-toplevel']).replace(/\n$/, '');
  } catch {
    return resolve(cwd);
  }
}

/**
 * Capture a non-mutating Git working-tree observation conforming to
 * `event.schema.json#/$defs/gitObservation`.
 */
export function captureGitObservation(cwd, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const diffReadSha = options.diffReadSha ?? undefined;
  const absCwd = resolve(cwd);

  try {
    const inside = runGit(absCwd, ['rev-parse', '--is-inside-work-tree'], timeoutMs).trim();
    if (inside !== 'true') {
      return { git: null, missing: 'git_not_a_repository' };
    }
  } catch {
    return { git: null, missing: 'git_unavailable' };
  }

  const git = {};

  try {
    const head = runGit(absCwd, ['rev-parse', 'HEAD'], timeoutMs).trim();
    if (RE_GIT_SHA.test(head)) {
      git.head_sha = head;
    }
  } catch {
    // Unborn HEAD (empty repo with no commits yet).
  }

  try {
    const branch = runGit(absCwd, ['rev-parse', '--abbrev-ref', 'HEAD'], timeoutMs).trim();
    if (branch) {
      git.branch = branch.slice(0, 256);
    }
  } catch {
    // Ignore detached/unborn branch errors.
  }

  const changedFiles = [];
  const untrackedFiles = [];
  let root;
  try {
    root = runGit(absCwd, ['rev-parse', '--show-toplevel'], timeoutMs).replace(/\n$/, '');
    const fields = runGit(root, ['status', '--porcelain=v1', '-z', '-uall'], timeoutMs).split('\0');
    for (let i = 0; i < fields.length - 1; i++) {
      const xy = fields[i].slice(0, 2);
      const path = fields[i].slice(3);
      if (
        !path ||
        path.length > 4096 ||
        path.includes('\uFFFD') ||
        isOutsideRelative(relative(root, resolve(root, path)))
      ) {
        throw new Error('Invalid Git status path');
      }
      (xy === '??' ? untrackedFiles : changedFiles).push(path);
      if (/[RC]/.test(xy)) i++;
    }
  } catch {
    return { git: null, missing: 'git_status_failed' };
  }

  git.changed_files = changedFiles.sort();
  git.untracked_files = untrackedFiles.sort();
  git.dirty = Boolean(changedFiles.length || untrackedFiles.length);
  if (!git.dirty) {
    git.diff_lines = 0;
    return { git, missing: null };
  }

  const problems = [];
  try {
    if (!git.head_sha && changedFiles.length) throw new Error('Unborn HEAD');
    const patch = git.head_sha
      ? runGit(
          root,
          ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--binary', 'HEAD', '--'],
          timeoutMs,
        )
      : '';
    if (patch.includes('\uFFFD')) throw new Error('Non-UTF8 diff');
    const hash = createHash('sha256').update(git.head_sha ?? '').update('\0').update(patch);
    let lines = patch ? patch.split('\n').length - 1 : 0;
    let remaining = MAX_OBSERVATION_BYTES;
    const untracked = new Set(untrackedFiles);
    for (const path of [...changedFiles, ...untrackedFiles]) {
      const file = resolve(root, path);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat && !untracked.has(path)) continue;
      if (stat?.isSymbolicLink()) {
        if (untracked.has(path)) hash.update(JSON.stringify([path, 'link', readlinkSync(file)]));
        continue;
      }
      if (!stat?.isFile() || isPathOutsideCheckout(file, root) || stat.size > remaining) {
        throw new Error('Incomplete file observation');
      }
      remaining -= stat.size;
      const data = readFileSync(file);
      const body = data.toString('utf8');
      if (untracked.has(path)) {
        hash.update(JSON.stringify([path, stat.mode, data.length])).update(data);
        lines += body ? body.split(/\r?\n/).length : 0;
      }
      if (RE_CONFLICT_MARKER.test(body)) {
        problems.push(('Merge conflict marker found in ' + path).slice(0, 1000));
      }
    }

    git.diff_lines = lines;
    git.diff_sha256 = 'sha256:' + hash.digest('hex');
    if (diffReadSha === git.diff_sha256) git.diff_read_sha256 = diffReadSha;
    if (patch && !untrackedFiles.length && options.diffOutput?.trimEnd() === patch.trimEnd()) {
      git.diff_read_sha256 = git.diff_sha256;
    }
    if (problems.length) git.problems = problems;
    return { git, missing: null };
  } catch {
    return { git, missing: 'git_diff_incomplete' };
  }
}

/**
 * Build a structured test-run observation from a shell tool result.
 * Never marks `passed: true` on error, non-zero exit, cancellation, timeout, or failed test lines.
 */
export function extractTestRunObservation({
  command,
  isError,
  exitCode = null,
  cancelled = false,
  timedOut = false,
  outputText = '',
  revisionSha256 = null,
}) {
  if (typeof command !== 'string' || command.length > 4096 || !RE_TEST_COMMAND.test(command.trim())) {
    return null;
  }
  if (!Number.isSafeInteger(exitCode) && !isError && !cancelled && !timedOut) return null;
  const passed = !isError && exitCode === 0 && !cancelled && !timedOut;
  const obs = {
    command: command.trim().slice(0, 4096),
    passed,
    ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
    ...(revisionSha256 ? { revision_sha256: revisionSha256 } : {}),
  };

  if (typeof outputText === 'string' && outputText.length > 0) {
    const failedCases = [];
    const passedCases = [];
    for (const line of outputText.split(/\r?\n/).slice(0, 400)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.length > 512) continue;
      if (/^(?:✖|FAIL\b|not ok\b|✗)/i.test(trimmed)) {
        failedCases.push(trimmed);
      } else if (/^(?:✔|PASS\b|ok \d+\b|✓)/i.test(trimmed)) {
        passedCases.push(trimmed);
      }
    }
    if (failedCases.length > 0) {
      obs.failed_cases = failedCases.slice(0, 50);
      obs.passed = false;
    }
    if (passedCases.length > 0) obs.passed_cases = passedCases.slice(0, 50);
  }

  return obs;
}

/**
 * Bound untrusted tool output to an excerpt and exact byte/line counts.
 */
export function captureOutputSummary(rawText, maxChars = DEFAULT_MAX_OUTPUT_EXCERPT_CHARS) {
  const text = typeof rawText === 'string' ? rawText : '';
  const limit = Math.min(maxChars, MAX_SCHEMA_OUTPUT_EXCERPT_CHARS);
  const output_bytes = Buffer.byteLength(text, 'utf8');
  const output_lines = text.length === 0 ? 0 : text.split(/\r?\n/).length;
  const clamped = clampString(text, limit);
  return {
    output_excerpt: clamped.text,
    output_bytes,
    output_lines,
    truncated: clamped.truncated,
  };
}

export function isGitDiffCommand(command) {
  return typeof command === 'string' && RE_GIT_DIFF_CMD.test(command.trim());
}

/**
 * Capture structured, schema-valid `observations` for a `dsh` lifecycle event.
 */
export function captureObservationsForEvent({
  cwd,
  eventType,
  role,
  tool = null,
  path = null,
  command = null,
  isError = false,
  exitCode = null,
  errorCode = null,
  outputExcerpt = '',
  cancelled = false,
  timedOut = false,
  finishStatus = null,
  elapsedMs = 0,
  maxElapsedMs = null,
  diffReadSha = null,
  diffOutput = null,
  includeGit = false,
  extraFacts = null,
  extraMissing = null,
  previousTestRuns = null,
  gitTimeoutMs = DEFAULT_GIT_TIMEOUT_MS,
}) {
  const safeElapsed = Math.max(0, Math.floor(Number.isFinite(elapsedMs) ? elapsedMs : 0));
  const observations = {
    elapsed_ms: safeElapsed,
  };

  if (typeof maxElapsedMs === 'number' && Number.isFinite(maxElapsedMs) && maxElapsedMs > 0) {
    observations.budget_elapsed_share = Number((safeElapsed / maxElapsedMs).toFixed(6));
  }

  const missing = Array.isArray(extraMissing) ? [...extraMissing] : [];
  const facts = extraFacts && typeof extraFacts === 'object' ? { ...extraFacts } : {};
  const fileExcerpts = [];
  const dirListings = [];
  const testRuns = Array.isArray(previousTestRuns) ? [...previousTestRuns] : [];
  let gitObs = null;

  const needsGit =
    includeGit ||
    eventType === 'start' ||
    (eventType === 'tool_result' &&
      ((['edit', 'write'].includes(tool) && !isError) ||
        (tool === 'bash' && (isGitDiffCommand(command) || RE_TEST_COMMAND.test(command?.trim() ?? ''))))) ||
    (eventType === 'finish' && finishStatus === 'attempt' && (role === 'build' || role === 'review'));

  if (needsGit && cwd) {
    const gitRes = captureGitObservation(cwd, {
      timeoutMs: gitTimeoutMs,
      diffReadSha: diffReadSha ?? undefined,
      diffOutput:
        tool === 'bash' &&
        isGitDiffCommand(command) &&
        !isError &&
        !cancelled &&
        !timedOut &&
        exitCode === 0
          ? diffOutput
          : null,
    });
    if (gitRes.git) {
      gitObs = gitRes.git;
      if (gitObs.problems?.length) {
        facts.problems = gitObs.problems.join('; ').slice(0, 4000);
      }
    }
    if (gitRes.missing && (gitRes.git || eventType !== 'start')) {
      missing.push(gitRes.missing);
    }
  }

  if (eventType === 'start' && cwd) {
    const parts = [`node ${process.version}`];
    if (gitObs?.branch) {
      parts.push(`git ${gitObs.dirty ? 'dirty' : 'clean'} on ${gitObs.branch}`);
    }
    if (!Object.hasOwn(facts, 'facts')) {
      facts.facts = parts.join('; ');
    }
  }

  if (eventType === 'tool_result' && cwd) {
    const isEditMismatch =
      tool === 'edit' &&
      isError &&
      path &&
      (errorCode === 'FS_EDIT_NOT_FOUND' || RE_EDIT_MISMATCH.test(outputExcerpt));

    if (isEditMismatch) {
      const cap = captureFileExcerpt(cwd, path);
      if (cap.excerpt) {
        fileExcerpts.push(cap.excerpt);
        facts.current = cap.excerpt.content.slice(0, 4096);
        facts.file = cap.excerpt.path;
      } else if (cap.missing) {
        missing.push(cap.missing);
      }
    } else if (tool === 'write' && !isError && path && path.endsWith('.json')) {
      const cap = captureFileExcerpt(cwd, path);
      if (cap.excerpt) {
        fileExcerpts.push(cap.excerpt);
      } else if (cap.missing) {
        missing.push(cap.missing);
      }
    }

    const isMissingPath =
      isError &&
      path &&
      (errorCode === 'FS_NOT_FOUND' || RE_PATH_NOT_FOUND.test(outputExcerpt));

    if (isMissingPath) {
      const cap = captureDirectoryListing(cwd, dirname(path));
      if (cap.listing) {
        dirListings.push(cap.listing);
        facts.nearby = cap.listing.entries.slice(0, 40);
      } else if (cap.missing) {
        missing.push(cap.missing);
      }
    }

    if (tool === 'bash' && command) {
      const revSha =
        gitObs?.diff_sha256 ?? (!gitObs?.dirty && gitObs?.head_sha ? sha256Prefixed(gitObs.head_sha) : null);
      const tr = extractTestRunObservation({
        command,
        isError,
        exitCode,
        cancelled,
        timedOut,
        outputText: outputExcerpt,
        revisionSha256: revSha,
      });
      if (tr) {
        testRuns.push(tr);
      }
    }
  }

  if (fileExcerpts.length > 0) observations.file_excerpts = fileExcerpts;
  if (dirListings.length > 0) observations.directory_listings = dirListings;
  if (gitObs) observations.git = gitObs;
  if (testRuns.length > 0) observations.test_runs = testRuns;
  if (Object.keys(facts).length > 0) observations.facts = facts;
  if (missing.length > 0) observations.missing_observations = [...new Set(missing)];

  return observations;
}
