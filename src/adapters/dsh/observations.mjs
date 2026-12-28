// Adapter-side observation capture for the DeepSeek Harness (`dsh`) v2 adapter.
// All filesystem I/O, Git inspection, and clock reads live strictly in the adapter
// (never inside the deterministic engine or pure detectors).
// Pure Node >=22.19 ESM, zero external dependencies.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeVerificationCommand,
  captureEditTarget,
  captureGitObservation,
  captureSourceEnd,
  captureStackObservations,
  checkJson,
  extractTestRunObservation,
  isGitDiffCommand,
  isMixCheck,
  projectPath,
  realPathFact,
  startFacts,
} from '../pi/observations.mjs';
import { powerShellToPosix, readPowerShellResult } from '../../shell-command.mjs';
import { patchPaths } from '../patch-paths.mjs';

export { captureGitObservation, extractTestRunObservation, isGitDiffCommand };

const DEFAULT_MAX_FILE_EXCERPT_CHARS = 8192;
const MAX_SCHEMA_FILE_EXCERPT_CHARS = 32768;
const DEFAULT_MAX_FILE_EXCERPT_LINES = 120;
const DEFAULT_MAX_DIR_ENTRIES = 100;
const MAX_SCHEMA_DIR_ENTRIES = 500;
const DEFAULT_MAX_OUTPUT_EXCERPT_CHARS = 16384;
const MAX_SCHEMA_OUTPUT_EXCERPT_CHARS = 65536;
const DEFAULT_GIT_TIMEOUT_MS = 5000;
const DEFAULT_GIT_MAX_BUFFER = 4 * 1024 * 1024;

const RE_EDIT_MISMATCH =
  /old\s?_?(?:text|string)|FS_EDIT_NOT_FOUND|exact\s+text|did\s+not\s+match|does\s+not\s+match|could\s+not\s+find|not\s+found\s+in|no\s+match/i;
const RE_PATH_NOT_FOUND =
  /ENOENT|FS_NOT_FOUND|No such file or directory|cannot find path|does not exist|:\s*not found\b/i;

export function sha256Prefixed(data) {
  const hash = createHash('sha256').update(data).digest('hex');
  return `sha256:${hash}`;
}

// Resolve the nearest existing path component, including dangling symlinks.
export function canonicalPath(path) {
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

const DSH_POWERSHELL_TOOL_NAMES = new Set([
  'pwsh',
  'pwsh.exe',
  'powershell',
  'powershell.exe',
]);

/**
 * Normalize DeepSeek Harness native tool names to Pi Modulator v2 canonical tool vocabulary.
 * `dsh` names its file-finder tool `glob` (mapped to `find`) and its Windows shell tool
 * `pwsh` / `powershell` (with or without `.exe`, case-insensitive; mapped to `bash`), and its patch
 * tool `apply_patch` (mapped to `edit`), so
 * universal rules, detectors, and test-run capture apply identically across platforms.
 */
export function normalizeDshToolName(toolName) {
  const raw = typeof toolName === 'string' ? toolName.trim() : '';
  if (!raw) return 'unknown';
  if (raw === 'glob') return 'find';
  if (raw === 'apply_patch') return 'edit';
  if (isPowerShellTool(raw)) return 'bash';
  return raw.slice(0, 128);
}

function isPowerShellTool(toolName) {
  return typeof toolName === 'string' && DSH_POWERSHELL_TOOL_NAMES.has(toolName.trim().toLowerCase());
}

/**
 * List what a call does. A patch counts as one edit for each file it names, so that a rule about a path also
 * applies to the second file of a patch.
 */
export function readDshCalls(nativeToolName, input, cwd) {
  const paths = nativeToolName === 'apply_patch' ? patchPaths(input.input, { preserveUpdateContext: true }) : [];
  const inputs = paths.length > 0 ? paths.map((path) => ({ path })) : [input];
  return inputs.map((each) => ({ input: each, path: extractPathFromInput(each, cwd) }));
}

// A stopped DSH patch can return a normal tool result. A failed move may
// still have written the destination before the source deletion failed.
export function appliedPatchPaths(value, cwd) {
  if (value?.phase !== 'commit' || !Array.isArray(value.operations)) return null;
  const applied = new Set();
  const add = path => {
    const name = extractPathFromInput({ path }, cwd);
    if (name) applied.add(name);
  };
  for (const operation of value.operations) {
    if (operation.status === 'completed') {
      add(operation.path);
      add(operation.destination);
    }
    for (const change of operation.changes ?? []) add(change.path);
  }
  return applied;
}

/**
 * Read the command of a call by its native tool name. `readable` is the command in the POSIX syntax
 * that the checks read, or null when there is none or the effect of a PowerShell command is not known.
 */
export function readDshCommand(nativeToolName, input) {
  const raw = extractCommandFromInput(normalizeDshToolName(nativeToolName), input);
  const powerShell = isPowerShellTool(nativeToolName);
  const readable = (raw && powerShell ? powerShellToPosix(raw) : raw) ?? null;
  return { command: readable ?? raw, readable, powerShell };
}

/** Read the result of a finished call: the command and exit code that the checks can use. */
export function readDshResult(nativeToolName, readable, exitCode, output, isError) {
  return isPowerShellTool(nativeToolName)
    ? readPowerShellResult(readable, exitCode, output, isError)
    : { command: readable, exitCode };
}

/**
 * Convert the data of a `dsh` `assistant/message` session event to the message shape that the
 * review verdict parser reads. An interrupted or truncated answer keeps a stop reason other
 * than `stop`, so it never yields a verdict.
 */
export function readDshFinalMessage(data) {
  const finish = data?.stream?.findLast?.((record) => record?.chunk?.type === 'finish');
  return {
    role: 'assistant',
    // The host also treats a stream without a finish record as a normal stop.
    stopReason: data?.interrupted ? 'aborted' : finish?.chunk.reason?.kind ?? 'stop',
    content: (data?.message?.content ?? []).map((block) =>
      block?.type === 'tool-call' ? { ...block, type: 'toolCall' } : block),
  };
}

/**
 * Extract the target path from a `dsh` tool argument object.
 * `projectPath` makes the path of a project file relative to `cwd`, so rules match it.
 * `dsh` expands `~` but, unlike Pi, not `@` or a Git Bash drive such as `/c/`.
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
  const expand = (path) => path.startsWith('~') ? expandToolPath(path) : path;
  return (cwd ? projectPath(cwd, trimmed, expand) : trimmed).slice(0, 4096);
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

    if (resolved.relPath.endsWith('.json')) Object.assign(excerpt, checkJson(fullText));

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
  const realCwd = existsSync(absCwd) ? realpathSync.native(absCwd) : absCwd;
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

/**
 * Capture structured, schema-valid `observations` for a `dsh` lifecycle event.
 */
export function captureObservationsForEvent({
  cwd,
  disabledRules = [], // Read at the start, for the built-in guard of the start facts.
  eventType,
  role,
  tool = null,
  path = null,
  writtenContent = null,
  command = null,
  commandUnreadable = false,
  isError = false,
  exitCode = null,
  errorCode = null,
  outputExcerpt = '',
  outputText = outputExcerpt,
  toolInput = null,
  cancelled = false,
  timedOut = false,
  finishStatus = null,
  elapsedMs = 0,
  maxElapsedMs = null,
  diffReads,
  diffOutput = null,
  diffTruncated = false,
  includeGit = false,
  extraFacts = null,
  extraMissing = null,
  previousTestRuns = null,
  tsContext = null,
  elixirContext = null,
  elixirStartDigest = null,
  powerShellMix,
  fileChecks = [],
  fileStartDigests = null,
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
  const facts = { ...(extraFacts && typeof extraFacts === 'object' ? extraFacts : {}), ...(path && cwd ? realPathFact(cwd, path) : {}) };
  if (commandUnreadable) facts.command_unreadable = true;
  const fileExcerpts = [];
  const dirListings = [];
  const testRuns = Array.isArray(previousTestRuns) ? [...previousTestRuns] : [];
  let gitObs = null;

  const shellResult = eventType === 'tool_result' && tool === 'bash' && Boolean(command);
  const cmdAnalysis = shellResult ? analyzeVerificationCommand(command, { cwd }) : null;
  const isPendingEsmRerun = Boolean(
    shellResult &&
      tsContext?.pendingEsmError?.originalCommand &&
      command.trim() === tsContext.pendingEsmError.originalCommand,
  );
  const isEsmError = Boolean(
    tsContext &&
      shellResult &&
      isError &&
      !cancelled &&
      !timedOut &&
      /\b(?:TS2834|TS2835|ERR_MODULE_NOT_FOUND)\b/.test(outputExcerpt),
  );
  // Keep dsh's existing test-run classification outside the active stack checks.
  const stackCheck = (tsContext && cmdAnalysis?.tsTypecheckSegments.length > 0) ||
    isPendingEsmRerun ||
    (shellResult && (powerShellMix?.command === command || (elixirContext && isMixCheck(command, cwd))));

  const needsGit =
    stackCheck ||
    includeGit ||
    eventType === 'start' ||
    (eventType === 'tool_result' &&
      ((['edit', 'write'].includes(tool) && !isError) ||
        (tool === 'bash' && (isGitDiffCommand(command) || Boolean(cmdAnalysis))))) ||
    (eventType === 'finish' && finishStatus === 'attempt' && (role === 'build' || role === 'review'));

  if (needsGit && cwd) {
    const gitRes = captureGitObservation(cwd, {
      timeoutMs: gitTimeoutMs,
      sessionStartMs: Date.now() - safeElapsed,
      diffReads,
      diffTruncated,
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
    if (!Object.hasOwn(facts, 'facts')) facts.facts = startFacts(cwd, gitObs, disabledRules);
  }

  if (eventType === 'tool_result' && cwd) {
    const isEditMismatch =
      tool === 'edit' &&
      isError &&
      path &&
      (errorCode === 'FS_EDIT_NOT_FOUND' || RE_EDIT_MISMATCH.test(outputExcerpt));

    if (isEditMismatch) {
      const cap = captureEditTarget(cwd, path, toolInput, outputExcerpt);
      if (cap.current) facts.current = cap.current;
      if (cap.excerpt) {
        fileExcerpts.push(cap.excerpt);
        facts.file = cap.excerpt.path;
      } else if (cap.missing) {
        missing.push(cap.missing);
      }
    } else if (tool === 'write' && !isError && path && path.endsWith('.json')) {
      const cap = captureFileExcerpt(cwd, path);
      if (cap.excerpt) {
        // Detectors match an excerpt by the event's path, which can go through a link.
        fileExcerpts.push({ ...cap.excerpt, path });
      } else if (cap.missing) {
        missing.push(cap.missing);
      }
    } else if (['write', 'edit'].includes(tool) && !isError && path) {
      const excerpt = captureSourceEnd(cwd, path, tool === 'write' ? writtenContent : undefined);
      if (excerpt) fileExcerpts.push(excerpt);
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

    if (tool === 'bash' && command && !stackCheck) {
      const revSha =
        gitObs?.diff_sha256 ?? (!gitObs?.dirty && gitObs?.head_sha ? sha256Prefixed(gitObs.head_sha) : null);
      const tr = extractTestRunObservation({
        command,
        isError,
        exitCode,
        cancelled,
        timedOut,
        outputText,
        outputTruncated: diffTruncated,
        revisionSha256: revSha,
        cwd,
      });
      if (tr) {
        testRuns.push(tr);
      }
    }
  }

  if (tsContext || elixirContext || powerShellMix || fileChecks.length) {
    captureStackObservations({
      cwd, eventType, finishStatus, tool, command: (stackCheck || isEsmError) ? command : null,
      isError, exitCode, cancelled, timedOut, outputExcerpt, outputText,
      outputTruncated: diffTruncated,
      tsContext, elixirContext, elixirStartDigest, powerShellMix, gitTimeoutMs, gitObs, cmdAnalysis: tsContext ? cmdAnalysis : null, isPendingEsmRerun,
      captureTestRun: stackCheck,
      fileChecks, fileStartDigests, shellCommand: command,
      facts, missing, testRuns,
    });
  }

  if (fileExcerpts.length > 0) observations.file_excerpts = fileExcerpts;
  if (dirListings.length > 0) observations.directory_listings = dirListings;
  if (gitObs) observations.git = gitObs;
  if (testRuns.length > 0) observations.test_runs = testRuns;
  if (Object.keys(facts).length > 0) observations.facts = facts;
  if (missing.length > 0) observations.missing_observations = [...new Set(missing)];

  return observations;
}
