// Adapter-side observation capture for OpenCode Modulator v2.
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
  captureEditTarget,
  captureGitObservation,
  captureSourceEnd,
  checkJson,
  extractTestRunObservation,
  isGitDiffCommand,
  isVerificationCommand,
} from '../pi/observations.mjs';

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
  /old\s?_?(?:text|string)|exact\s+text|did\s+not\s+match|does\s+not\s+match|could\s+not\s+find\b[\s\S]{0,80}\b(?:oldstring|replace|match|text)|not\s+found\s+in\s+(?:file|content)|no\s+match/i;
const RE_PATH_NOT_FOUND =
  /\bENOENT\b|No such file or directory|file not found|cannot find path|path does not exist|does not exist/i;

const OPENCODE_TOOL_ALIASES = Object.freeze({
  glob: 'find',
  list: 'ls',
});

export function sha256Prefixed(data) {
  const hash = createHash('sha256').update(data).digest('hex');
  return `sha256:${hash}`;
}

/**
 * Map OpenCode built-in tool names to the canonical v2 tool vocabulary used by
 * universal and stack rule packs.
 */
export function normalizeOpenCodeToolName(toolName) {
  if (typeof toolName !== 'string') return 'unknown';
  const lowered = toolName.trim().toLowerCase();
  if (!lowered) return 'unknown';
  const mapped = OPENCODE_TOOL_ALIASES[lowered] ?? lowered;
  return mapped.slice(0, 128);
}

// Resolve the nearest existing component, including a dangling symlink.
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

function outside(rel) {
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
    const path = expandToolPath(candidatePath);
    const absPath = canonicalPath(resolve(cwd, path));
    const rel = relative(canonicalPath(cwd), absPath);
    if (outside(rel)) return { ok: false, reason: 'escapes_checkout', absPath, relPath: rel };
    return { ok: true, reason: null, absPath, relPath: rel.split(sep).join('/') || '.' };
  } catch {
    return invalid;
  }
}

export function isPathOutsideCheckout(targetPath, checkoutDir) {
  if (!targetPath || !checkoutDir) return false;
  try {
    return outside(relative(canonicalPath(checkoutDir), canonicalPath(targetPath)));
  } catch {
    return false;
  }
}

/**
 * Extract a tool path from OpenCode tool arguments (`filePath`, `path`, `file`, etc.).
 * Preserves root, home, parent-traversal, and out-of-checkout raw paths so safety detectors
 * inspect them accurately; normalizes in-checkout paths to clean POSIX repo-relative paths.
 */
export function extractOpenCodePath(args, cwd = null) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
  const candidate = args.filePath ?? args.path ?? args.file ?? args.file_path ?? args.target;
  if (typeof candidate !== 'string') return undefined;
  const trimmed = candidate.trim();
  if (!trimmed) return undefined;

  const hasParentSegment = trimmed.split(/[\\/]/).includes('..');
  const isRootOrHome =
    trimmed === '/' ||
    /^[a-z]:[\\/]?$/i.test(trimmed) ||
    trimmed === '~' ||
    trimmed.startsWith('~/') ||
    trimmed.startsWith('~\\');

  if (hasParentSegment || isRootOrHome || !cwd) {
    return trimmed.slice(0, 4096);
  }

  const resolved = resolveInsideCheckout(cwd, trimmed);
  if (resolved.ok && resolved.relPath) {
    return resolved.relPath.slice(0, 4096);
  }
  return trimmed.slice(0, 4096);
}

/**
 * Extract a shell command string from OpenCode tool arguments.
 */
export function extractOpenCodeCommand(toolName, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
  if (toolName !== 'bash' && typeof args.command !== 'string') return undefined;
  return typeof args.command === 'string' && args.command.length > 0
    ? args.command.slice(0, 32768)
    : undefined;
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
    if (stat.size > 1024 * 1024) return { excerpt: null, missing: 'file_excerpt_too_large' };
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
    if (outside(relParent)) {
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
 * Capture structured, schema-valid `observations` for an OpenCode lifecycle event.
 */
export function captureObservationsForEvent({
  cwd,
  eventType,
  role,
  tool = null,
  path = null,
  writtenContent = null,
  command = null,
  isError = false,
  exitCode = null,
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
        (tool === 'bash' && (isGitDiffCommand(command) || isVerificationCommand(command, cwd))))) ||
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
    const parts = [`node ${process.version}`];
    if (gitObs?.branch) {
      parts.push(`git ${gitObs.dirty ? 'dirty' : 'clean'} on ${gitObs.branch}`);
    }
    if (!Object.hasOwn(facts, 'facts')) {
      facts.facts = parts.join('; ');
    }
  }

  if (eventType === 'tool_result' && cwd) {
    if (tool === 'edit' && isError && path && RE_EDIT_MISMATCH.test(outputExcerpt)) {
      const cap = captureEditTarget(cwd, path, toolInput, outputExcerpt);
      if (cap.current) facts.current = cap.current;
      if (cap.excerpt) {
        fileExcerpts.push(cap.excerpt);
        facts.file = cap.excerpt.path;
      } else if (cap.missing) {
        missing.push(cap.missing);
      }
    }

    if (tool === 'write' && !isError && path && path.endsWith('.json')) {
      const cap = captureFileExcerpt(cwd, path);
      if (cap.excerpt) {
        fileExcerpts.push(cap.excerpt);
        if (cap.excerpt.parse_ok === false) {
          facts.file = cap.excerpt.path;
          facts.parse_error = cap.excerpt.parse_error ?? 'File failed to parse';
        }
      } else if (cap.missing) {
        missing.push(cap.missing);
      }
    } else if (['write', 'edit'].includes(tool) && !isError && path) {
      const excerpt = captureSourceEnd(cwd, path, tool === 'write' ? writtenContent : undefined);
      if (excerpt) fileExcerpts.push(excerpt);
    }

    if (isError && path && RE_PATH_NOT_FOUND.test(outputExcerpt)) {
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

  if (fileExcerpts.length > 0) observations.file_excerpts = fileExcerpts;
  if (dirListings.length > 0) observations.directory_listings = dirListings;
  if (gitObs) observations.git = gitObs;
  if (testRuns.length > 0) observations.test_runs = testRuns;
  if (Object.keys(facts).length > 0) observations.facts = facts;
  if (missing.length > 0) observations.missing_observations = [...new Set(missing)];

  return observations;
}
