// Adapter-side observation capture for Pi Modulator v2.
// All filesystem I/O, Git inspection, and clock reads live strictly in the adapter
// (never inside the deterministic engine or pure detectors).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, globMatch } from '../../contracts/patterns.mjs';
import { RE_NON_CHECK_TS_CMD } from '../../detectors/helpers.mjs';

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
const MAX_TS_INPUT_FILES = 4000;
const MAX_SMALL_CONFIG_BYTES = 1024 * 1024;
const MAX_TSCONFIG_EXTENDS_DEPTH = 10;
const MAX_SCRIPT_RESOLVE_DEPTH = 3;

const RE_GIT_SHA = /^[0-9a-f]{7,40}$/;
const RE_CONFLICT_MARKER = /^(<{7}|={7}|>{7})(?:\s|$)/m;
const RE_GIT_DIFF_CMD = /^git\s+(?:--no-pager\s+)?diff(?:\s+(?:--no-color|--binary|HEAD|--staged|--cached))*$/;
const RE_EDIT_MISMATCH = /old\s?text|exact\s+text|did\s+not\s+match|could\s+not\s+find|no\s+match/i;
const RE_PATH_NOT_FOUND = /ENOENT|No such file or directory|cannot find path|does not exist/i;

const RE_TS_SOURCE_FILE = /\.(?:[mc]?ts|tsx)$/i;
const RE_TSCONFIG_BASENAME = /^tsconfig.*\.json$/i;
const RE_ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const RE_SAFE_TOKEN = /^[a-zA-Z0-9_./:@%+=,-]+$/;
const RE_TS_ESM_CODE = /\b(?:TS2834|TS2835|ERR_MODULE_NOT_FOUND)\b/;
const RE_BARE_PACKAGE_ERR =
  /Cannot find package ['"`]([^./'"`\s][^'"`\s]*)['"`]|Cannot find module ['"`]([^./'"`\s/][^'"`\s]*)['"`]/;
const RE_TSC_DIAG_PAREN = /^\s*([^\s:(][^(:\r\n]*)\((\d+),(\d+)\):\s*error\s+(TS2834|TS2835):\s*(.*)$/;
const RE_TSC_DIAG_COLON = /^\s*([^\s:(][^:\r\n]*):(\d+):(\d+)\s*-\s*error\s+(TS2834|TS2835):\s*(.*)$/;
const RE_NODE_MODULE_NOT_FOUND = /Cannot find module ['"]([^'"]+)['"] imported from (\/.+)$/;
const RE_RELATIVE_QUOTED = /['"`](\.\.?\/[^'"`\s]+)['"`]/;
const RE_TS_NON_CHECK_FLAG =
  /^(?:--help|-h|--version|-v|--showConfig|--listFilesOnly|--transpileOnly|--noCheck|--init|--dry|--clean)(?:=.*)?$/i;

const PKG_MANAGER_BUILTINS = new Set([
  'install', 'i', 'add', 'remove', 'rm', 'uninstall', 'update', 'up', 'upgrade',
  'exec', 'dlx', 'token', 'publish', 'login', 'logout', 'init', 'config', 'pack',
  'ls', 'list', 'outdated', 'audit', 'why', 'info', 'view', 'whoami', 'version',
  'help', 'cache', 'prune', 'dedupe', 'link', 'unlink', 'pack', 'set', 'get',
]);

const KNOWN_VERIFY_SCRIPTS = new Set([
  'test', 't', 'typecheck', 'check', 'lint', 'db:test-rollback', 'migrate',
]);

const DIRECT_TEST_RUNNERS = new Set([
  'vitest', 'jest', 'mocha', 'ava', 'pytest', 'rspec', 'phpunit', 'rollback', 'migrate',
]);

const NPX_TEST_RUNNERS = new Set(['vitest', 'jest', 'mocha', 'ava']);
const TS_COMPILER_BINS = new Set(['tsc', 'vue-tsc']);
const NON_CHECK_TS_BINS = new Set(['tsx', 'esbuild', 'swc']);
const NODE_ESM_MODULES = new Set([
  'nodenext', 'node16', 'node18', 'node20', 'esnext', 'es2022', 'es2020', 'es2015', 'preserve',
]);
const BUNDLER_RESOLUTIONS = new Set(['bundler']);
const STRICT_NODE_ESM_RESOLUTIONS = new Set(['nodenext', 'node16']);

export function sha256Prefixed(data) {
  const hash = createHash('sha256').update(data).digest('hex');
  return `sha256:${hash}`;
}

// Resolve the nearest existing component, including a dangling link. A link
// that cannot be resolved must never be treated as an ordinary missing file.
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

// Match Pi's file tool expansion before checking the checkout boundary.
function toolPath(path) {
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
    const path = toolPath(candidatePath);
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
    // Hashing, JSON parsing and splitting must also be bounded.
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
    if (relParent === '..' || relParent.startsWith('../') || relParent.startsWith('..\\') || isAbsolute(relParent)) {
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
    // Unborn HEAD (empty repo with no commits yet) — omit head_sha.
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
      if (!path || path.length > 4096 || path.includes('\uFFFD') ||
          outside(relative(root, resolve(root, path)))) {
        throw new Error('Invalid Git status path');
      }
      (xy === '??' ? untrackedFiles : changedFiles).push(path);
      // With -z a rename/copy lists the destination first, then the source.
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

  // Never issue a revision digest for a partial diff. Include raw bytes,
  // paths and modes so binary and untracked changes invalidate old evidence.
  const problems = [];
  try {
    if (!git.head_sha && changedFiles.length) throw new Error('Unborn HEAD');
    const patch = git.head_sha ? runGit(root, [
      'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--binary', 'HEAD', '--',
    ], timeoutMs) : '';
    if (patch.includes('\uFFFD')) throw new Error('Non-UTF8 diff');
    const hash = createHash('sha256').update(git.head_sha ?? '').update('\0').update(patch);
    let lines = patch ? patch.split('\n').length - 1 : 0;
    let remaining = MAX_OBSERVATION_BYTES;
    const untracked = new Set(untrackedFiles);
    for (const path of [...changedFiles, ...untrackedFiles]) {
      const file = resolve(root, path);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat && !untracked.has(path)) continue; // tracked deletion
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

// ---------------- Bounded JSONC / TypeScript / ESM Helpers ----------------

function toPosixRel(root, absPath) {
  const rel = relative(root, absPath).split(sep).join('/');
  return rel || '.';
}

function hasIgnoredSegment(relPosix) {
  return relPosix.split('/').some((seg) => seg === '.git' || seg === 'node_modules');
}

function readSmallFileInsideCheckout(root, targetPath, maxBytes = MAX_SMALL_CONFIG_BYTES) {
  const res = resolveInsideCheckout(root, targetPath);
  if (!res.ok) return null;
  try {
    const stat = lstatSync(res.absPath, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.size > maxBytes) return null;
    return {
      absPath: res.absPath,
      relPath: res.relPath,
      text: readFileSync(res.absPath, 'utf8'),
    };
  } catch {
    return null;
  }
}

/**
 * Parse JSON with `//` and `/* ... *\/` comments and trailing commas (for tsconfig.json).
 */
function parseJsonc(raw) {
  if (typeof raw !== 'string') return null;
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i = Math.min(raw.length, i + 2);
      continue;
    }
    out += ch;
    i += 1;
  }
  // Remove trailing commas outside strings.
  let cleaned = '';
  inString = false;
  escaped = false;
  for (let j = 0; j < out.length; j += 1) {
    const ch = out[j];
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k += 1;
      if (out[k] === '}' || out[k] === ']') continue;
    }
    cleaned += ch;
  }
  try {
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function resolveRelativeTsconfigExtends(root, fromTsconfigAbs, extSpec) {
  if (typeof extSpec !== 'string') return null;
  const spec = extSpec.trim();
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
  const baseDir = dirname(fromTsconfigAbs);
  const candidates = [
    resolve(baseDir, spec),
    ...(spec.endsWith('.json') ? [] : [resolve(baseDir, `${spec}.json`)]),
    resolve(baseDir, spec, 'tsconfig.json'),
  ];
  for (const cand of candidates) {
    const inside = resolveInsideCheckout(root, cand);
    if (!inside.ok) continue;
    const stat = lstatSync(inside.absPath, { throwIfNoEntry: false });
    if (stat?.isFile()) return inside;
  }
  return null;
}

/**
 * Load a tsconfig file and merge its relative `extends` chain inside the checkout.
 */
function loadTsconfigChain(root, tsconfigPath, visited = new Set(), depth = 0) {
  if (depth > MAX_TSCONFIG_EXTENDS_DEPTH) return null;
  const file = readSmallFileInsideCheckout(root, tsconfigPath);
  if (!file || visited.has(file.absPath)) return null;
  visited.add(file.absPath);
  const parsed = parseJsonc(file.text);
  if (!parsed) return null;

  const extendedFiles = [file.relPath];
  let mergedOptions = {};
  let mergedInclude = Array.isArray(parsed.include) ? [...parsed.include] : null;
  let mergedExclude = Array.isArray(parsed.exclude) ? [...parsed.exclude] : null;
  let mergedFiles = Array.isArray(parsed.files) ? [...parsed.files] : null;

  const extList = typeof parsed.extends === 'string'
    ? [parsed.extends]
    : Array.isArray(parsed.extends)
      ? parsed.extends.filter((x) => typeof x === 'string')
      : [];

  for (const extSpec of extList) {
    const target = resolveRelativeTsconfigExtends(root, file.absPath, extSpec);
    if (!target) return null;
    const parent = loadTsconfigChain(root, target.absPath, visited, depth + 1);
    if (!parent) return null;
    extendedFiles.push(...parent.chainFiles);
    mergedOptions = { ...mergedOptions, ...parent.compilerOptions };
    if (mergedInclude === null && parent.include !== null) mergedInclude = parent.include;
    if (mergedExclude === null && parent.exclude !== null) mergedExclude = parent.exclude;
    if (mergedFiles === null && parent.files !== null) mergedFiles = parent.files;
  }

  if (parsed.compilerOptions && typeof parsed.compilerOptions === 'object') {
    mergedOptions = { ...mergedOptions, ...parsed.compilerOptions };
  }

  const references = Array.isArray(parsed.references)
    ? parsed.references
        .map((r) => (r && typeof r.path === 'string' ? r.path.trim() : null))
        .filter(Boolean)
    : [];

  return {
    absPath: file.absPath,
    relPath: file.relPath,
    dirAbs: dirname(file.absPath),
    dirRel: toPosixRel(root, dirname(file.absPath)),
    parsed,
    compilerOptions: mergedOptions,
    include: mergedInclude,
    exclude: mergedExclude,
    files: mergedFiles,
    references,
    chainFiles: [...new Set(extendedFiles)],
  };
}

function readNearestPackageJson(root, startDirAbs) {
  let current = resolveInsideCheckout(root, startDirAbs).absPath ?? root;
  const rootReal = canonicalPath(root);
  while (true) {
    const pkgPath = join(current, 'package.json');
    const file = readSmallFileInsideCheckout(rootReal, pkgPath);
    if (file) {
      try {
        const parsed = JSON.parse(file.text);
        if (parsed && typeof parsed === 'object') {
          return { ...file, parsed };
        }
      } catch {
        return { ...file, parsed: null };
      }
    }
    if (current === rootReal || current === dirname(current)) break;
    const parent = dirname(current);
    if (outside(relative(rootReal, parent))) break;
    current = parent;
  }
  return null;
}

function findNearestTsconfig(root, startDirAbs) {
  let current = resolveInsideCheckout(root, startDirAbs).absPath ?? root;
  const rootReal = canonicalPath(root);
  while (true) {
    const cand = join(current, 'tsconfig.json');
    const info = loadTsconfigChain(rootReal, cand);
    if (info) return info;
    if (current === rootReal || current === dirname(current)) break;
    const parent = dirname(current);
    if (outside(relative(rootReal, parent))) break;
    current = parent;
  }
  return null;
}

function listWorkspaceFilesBounded(root, timeoutMs = DEFAULT_GIT_TIMEOUT_MS) {
  let gitCheckout = false;
  try {
    const inside = runGit(root, ['rev-parse', '--is-inside-work-tree'], timeoutMs).trim();
    if (inside === 'true') {
      gitCheckout = true;
      const top = runGit(root, ['rev-parse', '--show-toplevel'], timeoutMs).replace(/\n$/, '');
      const trackedRaw = runGit(top, ['ls-files', '-z', '--cached'], timeoutMs);
      const untrackedRaw = runGit(top, ['ls-files', '-z', '--others', '--exclude-standard'], timeoutMs);
      const tracked = new Set(trackedRaw.split('\0').filter(Boolean));
      const all = new Set(tracked);
      for (const rel of untrackedRaw.split('\0')) {
        if (rel) all.add(rel);
      }
      return { root: top, files: [...all], tracked, fromGit: true };
    }
  } catch {
    if (gitCheckout) return null;
  }

  const realRoot = existsSync(root) ? realpathSync.native(resolve(root)) : resolve(root);
  const files = [];
  const queue = [{ dir: realRoot, depth: 0 }];
  while (queue.length > 0 && files.length < MAX_TS_INPUT_FILES * 2) {
    const { dir, depth } = queue.shift();
    if (depth > 20) return null;
    let dirents;
    try {
      dirents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const d of dirents) {
      if (files.length + queue.length >= MAX_TS_INPUT_FILES * 2) return null;
      if (d.name === '.git' || d.name === 'node_modules') continue;
      const abs = join(dir, d.name);
      const rel = toPosixRel(realRoot, abs);
      if (d.isDirectory()) {
        queue.push({ dir: abs, depth: depth + 1 });
      } else if (d.isFile() || d.isSymbolicLink()) {
        files.push(rel);
      }
    }
  }
  return queue.length ? null : { root: realRoot, files, tracked: new Set(), fromGit: false };
}

function collectEmitOutputDirs(root, tsconfigRelPaths) {
  const outDirs = [];
  for (const rel of tsconfigRelPaths) {
    const info = loadTsconfigChain(root, join(root, rel));
    if (!info) continue;
    const rootDirOpt = typeof info.compilerOptions.rootDir === 'string'
      ? resolveInsideCheckout(root, resolve(info.dirAbs, info.compilerOptions.rootDir))
      : null;
    for (const field of ['outDir', 'declarationDir']) {
      const raw = info.compilerOptions[field];
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const resolved = resolveInsideCheckout(root, resolve(info.dirAbs, raw));
      if (!resolved.ok || resolved.relPath === '.') continue;
      if (rootDirOpt?.ok && resolved.relPath === rootDirOpt.relPath) continue;
      if (resolved.relPath === info.dirRel) continue;
      outDirs.push(resolved.relPath);
    }
  }
  return [...new Set(outDirs)];
}

function isInsideDirRel(fileRel, dirRel) {
  return fileRel === dirRel || fileRel.startsWith(`${dirRel}/`);
}

/**
 * Compute deterministic `ts_input_digest` across tracked + untracked `.ts`, `.mts`, `.cts`,
 * `.tsx`, `tsconfig*.json` (including relative `extends` configs), and `package.json`,
 * reflecting deletions too. Returns `{ hasTsInputs: false, digest: null }` for non-TS repos
 * unless `force` is true (e.g., a baseline TS digest was already recorded in this session).
 */
export function computeTsInputDigest(cwd, options = {}) {
  const empty = {
    hasTsInputs: false,
    digest: null,
    files: [],
    tsconfigFiles: [],
    packageJsonFiles: [],
    outDirs: [],
    missing: null,
  };
  if (typeof cwd !== 'string' || !cwd || !existsSync(cwd)) return empty;

  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const listed = listWorkspaceFilesBounded(cwd, timeoutMs);
  if (!listed) return { ...empty, missing: 'ts_input_digest_incomplete' };
  const root = canonicalPath(listed.root);

  const tsconfigSet = new Set();
  const tsSourceSet = new Set();
  const packageJsonSet = new Set();

  for (const relRaw of listed.files) {
    const rel = relRaw.replace(/\\/g, '/');
    if (!rel || hasIgnoredSegment(rel)) continue;
    const base = posix.basename(rel);
    if (RE_TSCONFIG_BASENAME.test(base)) {
      tsconfigSet.add(rel);
    } else if (RE_TS_SOURCE_FILE.test(base)) {
      tsSourceSet.add(rel);
    } else if (base === 'package.json') {
      packageJsonSet.add(rel);
    }
  }

  const hasTsInputs = tsconfigSet.size > 0 || tsSourceSet.size > 0;
  if (!hasTsInputs && !options.force) return empty;
  if (tsconfigSet.size + packageJsonSet.size > MAX_TS_INPUT_FILES) {
    return { ...empty, hasTsInputs, missing: 'ts_input_digest_too_many_files' };
  }

  // Resolve extended tsconfig files (may have arbitrary *.json names inside checkout)
  const extendedSet = new Set();
  const existingTsconfigs = [];
  for (const rel of [...tsconfigSet].sort()) {
    const abs = join(root, rel);
    if (!existsSync(abs)) continue;
    existingTsconfigs.push(rel);
    const chain = loadTsconfigChain(root, abs);
    if (chain) {
      for (const cf of chain.chainFiles) {
        if (!hasIgnoredSegment(cf)) extendedSet.add(cf);
      }
    }
  }

  const outDirs = collectEmitOutputDirs(root, existingTsconfigs);
  const candidateFiles = new Set([...tsconfigSet, ...extendedSet, ...packageJsonSet]);
  for (const rel of tsSourceSet) {
    // Exclude untracked emitted files inside tsconfig outDir/declarationDir (e.g. dist/*.d.ts)
    // so `npm run build && npm run typecheck` does not cause false digest drift.
    if (!listed.tracked.has(rel) && outDirs.some((d) => isInsideDirRel(rel, d))) {
      continue;
    }
    candidateFiles.add(rel);
  }

  const sorted = [...candidateFiles].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (sorted.length > MAX_TS_INPUT_FILES) {
    return { ...empty, hasTsInputs: true, missing: 'ts_input_digest_too_many_files' };
  }

  const hash = createHash('sha256');
  const existingFiles = [];
  let remaining = MAX_OBSERVATION_BYTES;

  for (const rel of sorted) {
    const inside = resolveInsideCheckout(root, join(root, rel));
    if (!inside.ok) return { ...empty, hasTsInputs, missing: 'ts_input_digest_unreadable' };
    let stat;
    try {
      stat = lstatSync(inside.absPath, { throwIfNoEntry: false });
    } catch {
      return { ...empty, hasTsInputs: true, missing: 'ts_input_digest_unreadable' };
    }
    if (!stat) {
      // File was deleted from working tree: omitting it from hash changes the digest
      // deterministically (matching staged deletions as well).
      continue;
    }
    if (stat.isSymbolicLink()) {
      try {
        hash.update(JSON.stringify([rel, 'link', readlinkSync(inside.absPath)])).update('\0');
        existingFiles.push(rel);
      } catch {
        return { ...empty, hasTsInputs: true, missing: 'ts_input_digest_unreadable' };
      }
      continue;
    }
    if (!stat.isFile()) continue;
    if (stat.size > remaining) {
      return { ...empty, hasTsInputs: true, missing: 'ts_input_digest_incomplete' };
    }
    remaining -= stat.size;
    try {
      const data = readFileSync(inside.absPath);
      hash.update(JSON.stringify([rel, data.length])).update('\0').update(data).update('\0');
      existingFiles.push(rel);
    } catch {
      return { ...empty, hasTsInputs: true, missing: 'ts_input_digest_unreadable' };
    }
  }

  return {
    hasTsInputs: true,
    digest: `sha256:${hash.digest('hex')}`,
    files: existingFiles,
    tsconfigFiles: existingTsconfigs.sort(),
    packageJsonFiles: [...packageJsonSet].filter((r) => existsSync(join(root, r))).sort(),
    outDirs,
    missing: null,
  };
}

// ---------------- Safe Shell Chain Parser & Command Classification ----------------

/**
 * Parse a shell command into `&&`-chained segments while preserving strict exit-status semantics.
 * Rejects `;`, `||`, background `&`, subshells, command substitution, file redirections (except
 * `2>&1`/`1>&2`), and unguarded pipes `|` (pipes are allowed only after an explicit `set -o pipefail`).
 */
function parseSafeShellChain(rawCommand) {
  if (typeof rawCommand !== 'string') return null;
  const trimmed = rawCommand.trim();
  if (!trimmed || trimmed.length > 4096 || /[\r\n]/.test(trimmed)) return null;

  const rawSegments = [];
  let buf = '';
  let quote = null;
  let escaped = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    const next = trimmed[i + 1];

    if (escaped) {
      buf += ch;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      buf += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        buf += ch;
        escaped = true;
        continue;
      }
      if (ch === '`' || (ch === '$' && next === '(')) return null;
      if (ch === '"') quote = null;
      buf += ch;
      continue;
    }

    if (ch === '\\') {
      buf += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '#' || ch === ';' || ch === '`' || ch === '(' || ch === ')') return null;
    if (ch === '$' && next === '(') return null;
    if (ch === '|' && next === '|') return null; // `||` masks failures
    if (ch === '&' && next === '&') {
      rawSegments.push(buf.trim());
      buf = '';
      i += 1;
      continue;
    }
    if (ch === '&') {
      // Allow `2>&1` or `1>&2` fd redirection only.
      const prev = trimmed[i - 1];
      if (prev === '>' && (next === '1' || next === '2')) {
        buf += ch;
        continue;
      }
      return null;
    }
    buf += ch;
  }

  if (quote !== null || escaped) return null;
  rawSegments.push(buf.trim());
  if (rawSegments.some((s) => !s)) return null;

  let hasPipefail = false;
  const parsed = [];

  for (const seg of rawSegments) {
    // Check for single pipe `|` outside quotes.
    const pipeParts = splitOutsideQuotes(seg, '|');
    if (!pipeParts) return null;
    if (pipeParts.length > 1 && !hasPipefail) {
      // Without pipefail, a pipeline's exit status is masked by the rightmost command.
      return null;
    }

    const headRaw = pipeParts[0].trim();
    const tokens = tokenizeShellSegment(headRaw);
    if (!tokens || tokens.length === 0) return null;

    const head = tokens.find(t => !RE_ENV_ASSIGN.test(t));
    if (['exit', 'exec', 'return', 'source', '.', 'eval', 'alias', 'trap'].includes(head)) return null;
    if (head === 'set') {
      if (tokens.length !== 3 || !/^-[eu]*o$/.test(tokens[1]) || tokens[2] !== 'pipefail' || pipeParts.length !== 1) return null;
      hasPipefail = true;
    }

    parsed.push({
      raw: headRaw,
      fullSegment: seg,
      tokens,
      piped: pipeParts.length > 1,
    });
  }

  return { segments: parsed, hasPipefail };
}

function splitOutsideQuotes(str, delimiter) {
  const parts = [];
  let buf = '';
  let quote = null;
  let escaped = false;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (escaped) {
      buf += ch;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      buf += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
      buf += ch;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      buf += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === delimiter) {
      parts.push(buf);
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (quote !== null || escaped) return null;
  parts.push(buf);
  return parts;
}

function tokenizeShellSegment(seg) {
  const tokens = [];
  let cur = '';
  let inToken = false;
  let quote = null;
  let escaped = false;

  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i];
    if (escaped) {
      cur += ch;
      inToken = true;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      inToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') escaped = true;
      else if (ch === '"') quote = null;
      else cur += ch;
      inToken = true;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      inToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }

  if (quote !== null || escaped) return null;
  if (inToken) tokens.push(cur);

  // Strip safe fd redirections (`2>&1`, `1>&2`) and reject any file redirections (`>`, `<`).
  const cleaned = [];
  for (const tok of tokens) {
    if (tok === '2>&1' || tok === '1>&2') continue;
    if (/[<>]/.test(tok)) return null;
    cleaned.push(tok);
  }
  return cleaned;
}

function parseTscInvocation(args, segCwd, rawText) {
  if (args.some((a) => RE_TS_NON_CHECK_FLAG.test(a))) {
    return { kind: 'non_check_ts', raw: rawText };
  }
  const projectArgs = [];
  let buildMode = false;
  const explicitFiles = [];
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (tok === '-p' || tok === '--project') {
      if (args[i + 1]) projectArgs.push(args[++i]);
      continue;
    }
    if (tok.startsWith('--project=')) {
      projectArgs.push(tok.slice('--project='.length));
      continue;
    }
    if (tok === '-b' || tok === '--build') {
      buildMode = true;
      while (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        projectArgs.push(args[++i]);
      }
      continue;
    }
    if (!tok.startsWith('-') && RE_TS_SOURCE_FILE.test(tok)) {
      explicitFiles.push(tok);
    }
  }
  return {
    kind: 'ts_typecheck',
    segCwd,
    projectArgs,
    buildMode,
    explicitFiles,
    raw: rawText,
  };
}

function classifyDirectCommandTokens(tokens, segCwd, repoRoot, rawText, depth = 0) {
  let idx = 0;
  while (idx < tokens.length && RE_ENV_ASSIGN.test(tokens[idx])) idx += 1;
  const rest = tokens.slice(idx);
  if (rest.length === 0) return { kind: 'other', raw: rawText };

  const head = rest[0];
  const headBase = basename(head).toLowerCase();
  if (['npm', 'pnpm', 'yarn', 'npx', 'bun', 'bunx'].includes(headBase) &&
      rest.some(arg => /^(?:--if-present|--dry-run|--help|-h|--version|--workspaces?|-w|--filter)(?:=|$)/.test(arg))) {
    return { kind: 'other', raw: rawText };
  }

  if (head === 'cd') {
    if (rest.length !== 2 || /^[-~$]/.test(rest[1])) return { kind: 'escaped', raw: rawText };
    return { kind: 'cd', targetDir: rest[1] ?? null, raw: rawText };
  }
  if (head === 'set') {
    return { kind: 'setup', raw: rawText };
  }
  if (NON_CHECK_TS_BINS.has(headBase)) {
    return { kind: 'non_check_ts', raw: rawText };
  }
  if (headBase === 'ts-node' && rest.some((a) => /--transpile-?only/i.test(a))) {
    return { kind: 'non_check_ts', raw: rawText };
  }

  // Direct `tsc` or `vue-tsc` (bare or `./node_modules/.bin/tsc`)
  if (TS_COMPILER_BINS.has(headBase)) {
    return parseTscInvocation(rest.slice(1), segCwd, rawText);
  }

  // `npx` / `bunx`
  if (headBase === 'npx' || headBase === 'bunx') {
    let j = 1;
    while (j < rest.length && rest[j].startsWith('-')) {
      if (rest[j] === '-p' || rest[j] === '--package') j += 2;
      else j += 1;
    }
    const sub = rest[j];
    if (!sub) return { kind: 'other', raw: rawText };
    const subBase = basename(sub).toLowerCase();
    if (TS_COMPILER_BINS.has(subBase)) {
      return parseTscInvocation(rest.slice(j + 1), segCwd, rawText);
    }
    if (NON_CHECK_TS_BINS.has(subBase)) {
      return { kind: 'non_check_ts', raw: rawText };
    }
    if (NPX_TEST_RUNNERS.has(subBase)) {
      return { kind: 'test_run', raw: rawText };
    }
    return { kind: 'other', raw: rawText };
  }

  // `npm` / `pnpm` / `yarn` / `bun`
  if (headBase === 'npm' || headBase === 'pnpm' || headBase === 'yarn' || headBase === 'bun') {
    let subIdx = 1;
    let effectiveSegCwd = segCwd;
    // Skip flags like `--silent`, `--prefix`, `-s`; validate directory overrides stay inside checkout.
    while (subIdx < rest.length && rest[subIdx].startsWith('-')) {
      const flag = rest[subIdx];
      let dirArg = null;
      if (flag === '--prefix' || flag === '-C' || flag === '--cwd') {
        dirArg = rest[subIdx + 1] ?? null;
        subIdx += 2;
      } else if (flag.startsWith('--prefix=')) {
        dirArg = flag.slice('--prefix='.length);
        subIdx += 1;
      } else if (flag.startsWith('--cwd=')) {
        dirArg = flag.slice('--cwd='.length);
        subIdx += 1;
      } else {
        subIdx += 1;
      }
      if (dirArg && repoRoot && effectiveSegCwd) {
        const nextDir = resolveInsideCheckout(repoRoot, resolve(effectiveSegCwd, dirArg));
        if (!nextDir.ok) return { kind: 'escaped', raw: rawText };
        effectiveSegCwd = nextDir.absPath;
      }
    }
    const sub = rest[subIdx];
    if (!sub) return { kind: 'other', raw: rawText };

    // `pnpm exec tsc ...` / `yarn exec tsc ...` / `yarn tsc ...`
    if ((headBase === 'pnpm' || headBase === 'yarn') && sub === 'exec' && rest[subIdx + 1]) {
      const bin = basename(rest[subIdx + 1]).toLowerCase();
      if (TS_COMPILER_BINS.has(bin)) {
        return parseTscInvocation(rest.slice(subIdx + 2), effectiveSegCwd, rawText);
      }
      if (NON_CHECK_TS_BINS.has(bin)) return { kind: 'non_check_ts', raw: rawText };
    }
    if (headBase === 'yarn' && TS_COMPILER_BINS.has(sub.toLowerCase())) {
      return parseTscInvocation(rest.slice(subIdx + 1), effectiveSegCwd, rawText);
    }

    let scriptName = null;
    let extraArgs = [];
    if (sub === 'run' || sub === 'run-script') {
      scriptName = rest[subIdx + 1] ?? null;
      extraArgs = rest.slice(subIdx + 2);
    } else if (sub === 'test' || sub === 't') {
      scriptName = 'test';
      extraArgs = rest.slice(subIdx + 1);
    } else if ((headBase === 'pnpm' || headBase === 'yarn') && !PKG_MANAGER_BUILTINS.has(sub)) {
      scriptName = sub;
      extraArgs = rest.slice(subIdx + 1);
    }

    if (!scriptName) return { kind: 'other', raw: rawText };
    if (extraArgs.some(arg => /^(?:--prefix|--cwd|-C)(?:=|$)/.test(arg))) return { kind: 'escaped', raw: rawText };
    const cleanExtra = extraArgs.filter((a) => a !== '--');
    const extraHasNonCheckFlag = cleanExtra.some((a) => RE_TS_NON_CHECK_FLAG.test(a));

    // Inspect package.json scripts when inside a checkout to verify real compiler invocation.
    if (repoRoot && effectiveSegCwd && depth < MAX_SCRIPT_RESOLVE_DEPTH) {
      const pkg = readNearestPackageJson(repoRoot, effectiveSegCwd);
      const scriptBody = pkg?.parsed?.scripts?.[scriptName];
      if (typeof scriptBody === 'string' && scriptBody.trim()) {
        if (!extraHasNonCheckFlag) {
          const pkgDir = dirname(pkg.absPath);
          const subAnalysis = analyzeVerificationCommand(scriptBody, {
            cwd: pkgDir,
            repoRoot,
            depth: depth + 1,
          });
          if (subAnalysis && subAnalysis.tsTypecheckSegments.length > 0 && !subAnalysis.escapedCheckout) {
            const firstTc = subAnalysis.tsTypecheckSegments[0];
            // Merge any `-p`/`--project`/`-b` args forwarded via `-- -p ...`
            const extraParsed = parseTscInvocation(cleanExtra, firstTc.segCwd ?? pkgDir, rawText);
            return {
              kind: 'ts_typecheck',
              segCwd: firstTc.segCwd ?? pkgDir,
              projectArgs: [...firstTc.projectArgs, ...(extraParsed.projectArgs ?? [])],
              buildMode: Boolean(firstTc.buildMode || extraParsed.buildMode),
              explicitFiles: [...firstTc.explicitFiles, ...(extraParsed.explicitFiles ?? [])],
              raw: rawText,
              scriptName,
            };
          }
        }
        // Script exists in package.json but does NOT invoke a clean TS compiler check.
        if (KNOWN_VERIFY_SCRIPTS.has(scriptName) || /^(?:test|check|lint|typecheck)[:_-]/.test(scriptName)) {
          return { kind: 'test_run', raw: rawText, scriptName };
        }
        return { kind: 'other', raw: rawText };
      }
    }

    // Without package.json proof, NEVER classify a package script as verified `ts_typecheck`,
    // only as a generic `test_run` if it is a known verification script name.
    if (KNOWN_VERIFY_SCRIPTS.has(scriptName)) {
      return { kind: 'test_run', raw: rawText, scriptName };
    }
    return { kind: 'other', raw: rawText };
  }

  // `node --test ...` (note: `node --experimental-strip-types --test` is test_run, NEVER ts_typecheck)
  if (headBase === 'node') {
    if (rest.slice(1).some((a) => a === '--test' || a.startsWith('--test-'))) {
      return { kind: 'test_run', raw: rawText };
    }
    return { kind: 'other', raw: rawText };
  }

  if (headBase === 'go' && rest[1] === 'test') return { kind: 'test_run', raw: rawText };
  if (headBase === 'cargo' && rest[1] === 'test') return { kind: 'test_run', raw: rawText };
  if (headBase === 'mix' && (rest[1] === 'compile' || rest[1] === 'test')) {
    return { kind: 'test_run', raw: rawText };
  }
  if (DIRECT_TEST_RUNNERS.has(headBase)) {
    // Reject invalid tokens for legacy parity
    if (rest.slice(1).every((t) => RE_SAFE_TOKEN.test(t) || t.includes(' '))) {
      return { kind: 'test_run', raw: rawText };
    }
  }

  return { kind: 'other', raw: rawText };
}

/**
 * Analyze a shell command (standalone or `&&`-chained) to determine whether it executes
 * verification tests and/or trusted TypeScript compiler checks inside the checkout.
 */
export function analyzeVerificationCommand(command, options = {}) {
  const chain = parseSafeShellChain(command);
  if (!chain) return null;

  const cwd = typeof options.cwd === 'string' && options.cwd ? options.cwd : null;
  const repoRoot = options.repoRoot
    ? canonicalPath(options.repoRoot)
    : cwd && existsSync(cwd)
      ? canonicalPath(checkoutRoot(cwd))
      : null;
  const depth = options.depth ?? 0;

  let segCwd = cwd && existsSync(cwd) ? canonicalPath(cwd) : cwd;
  let escapedCheckout = false;
  const tsTypecheckSegments = [];
  const testRunSegments = [];
  let hasNonCheckTs = false;

  for (const seg of chain.segments) {
    const info = classifyDirectCommandTokens(seg.tokens, segCwd, repoRoot, seg.raw, depth);
    if (info.kind === 'cd') {
      if (repoRoot && segCwd && info.targetDir) {
        const nextResolved = resolveInsideCheckout(repoRoot, resolve(segCwd, info.targetDir));
        if (!nextResolved.ok) {
          escapedCheckout = true;
        } else {
          segCwd = nextResolved.absPath;
        }
      }
      continue;
    }
    if (info.kind === 'escaped') {
      escapedCheckout = true;
      continue;
    }
    if (info.kind === 'ts_typecheck') {
      tsTypecheckSegments.push(info);
    } else if (info.kind === 'test_run') {
      testRunSegments.push(info);
    } else if (info.kind === 'non_check_ts') {
      hasNonCheckTs = true;
    }
  }

  if (tsTypecheckSegments.length === 0 && testRunSegments.length === 0) {
    return null;
  }

  return {
    command: command.trim(),
    escapedCheckout,
    hasNonCheckTs,
    tsTypecheckSegments,
    testRunSegments,
    isTypecheck: tsTypecheckSegments.length > 0 && !escapedCheckout,
    isTestRun: testRunSegments.length > 0 || tsTypecheckSegments.length > 0,
  };
}

export function isVerificationCommand(command, cwd = null) {
  return Boolean(analyzeVerificationCommand(command, { cwd }));
}

function matchTsconfigPattern(baseDirRel, pattern, fileRel) {
  const cleanPat = pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!cleanPat) return false;
  const fullPat = baseDirRel === '.' ? cleanPat : `${baseDirRel}/${cleanPat}`;
  if (globMatch(fullPat, fileRel)) return true;
  if (!/[*?[\]]/.test(cleanPat)) {
    return fileRel === fullPat || fileRel.startsWith(`${fullPat}/`);
  }
  return false;
}

function collectReferencedTsconfigs(root, tcInfo, out = [], visited = new Set(), depth = 0) {
  if (!tcInfo || depth > 8 || visited.size >= MAX_TS_INPUT_FILES) return null;
  if (visited.has(tcInfo.absPath)) return out;
  visited.add(tcInfo.absPath);
  out.push(tcInfo);
  for (const refPath of tcInfo.references ?? []) {
    const target = resolveInsideCheckout(root, resolve(tcInfo.dirAbs, refPath));
    if (!target.ok) return null;
    const absTarget = target.absPath;
    const stat = lstatSync(absTarget, { throwIfNoEntry: false });
    const tsconfigFile = stat?.isDirectory() ? join(absTarget, 'tsconfig.json') : absTarget;
    const child = loadTsconfigChain(root, tsconfigFile);
    if (!collectReferencedTsconfigs(root, child, out, visited, depth + 1)) return null;
  }
  return out;
}

function tsconfigCoversFile(tcInfo, fileRel) {
  if (tcInfo.chainFiles.includes(fileRel)) return true;
  if (posix.basename(fileRel) === 'package.json') {
    return tcInfo.dirRel === '.' || isInsideDirRel(fileRel, tcInfo.dirRel);
  }

  const inSubtree = tcInfo.dirRel === '.' || isInsideDirRel(fileRel, tcInfo.dirRel);
  if (Array.isArray(tcInfo.files)) {
    const explicitlyListed = tcInfo.files.some((f) => matchTsconfigPattern(tcInfo.dirRel, f, fileRel));
    if (explicitlyListed) return true;
    if (!Array.isArray(tcInfo.include)) return false;
  }

  if (!inSubtree) {
    if (Array.isArray(tcInfo.include)) {
      const included = tcInfo.include.some((pat) => matchTsconfigPattern(tcInfo.dirRel, pat, fileRel));
      if (!included) return false;
    } else {
      return false;
    }
  } else if (Array.isArray(tcInfo.include)) {
    const included = tcInfo.include.some((pat) => matchTsconfigPattern(tcInfo.dirRel, pat, fileRel));
    if (!included) return false;
  }

  if (Array.isArray(tcInfo.exclude)) {
    const excluded = tcInfo.exclude.some((pat) => matchTsconfigPattern(tcInfo.dirRel, pat, fileRel));
    if (excluded) return false;
  }
  return true;
}

function evaluateTsTypecheckCoverage(root, typecheckSegments, changedFiles) {
  const checkedConfigs = [];
  const explicitFileSet = new Set();

  for (const seg of typecheckSegments) {
    const baseDir = seg.segCwd ?? root;
    if (seg.explicitFiles.length > 0 && seg.projectArgs.length === 0 && !seg.buildMode) {
      for (const f of seg.explicitFiles) {
        const res = resolveInsideCheckout(root, resolve(baseDir, f));
        if (res.ok) explicitFileSet.add(res.relPath);
      }
      continue;
    }

    const targets = seg.projectArgs.length > 0 ? seg.projectArgs : ['.'];
    for (const target of targets) {
      const absTarget = resolve(baseDir, target);
      const inside = resolveInsideCheckout(root, absTarget);
      if (!inside.ok) return { covers: false, targetLabel: null };
      const stat = lstatSync(inside.absPath, { throwIfNoEntry: false });
      const tsconfigAbs = stat?.isDirectory() ? join(inside.absPath, 'tsconfig.json') : inside.absPath;
      const info = loadTsconfigChain(root, tsconfigAbs);
      if (!info) return { covers: false, targetLabel: null };
      if (seg.buildMode) {
        if (!collectReferencedTsconfigs(root, info, checkedConfigs)) return { covers: false, targetLabel: null };
      } else {
        checkedConfigs.push(info);
      }
    }
  }

  if (checkedConfigs.some(tc => tc.compilerOptions.noCheck === true) ||
      (checkedConfigs.length === 0 && explicitFileSet.size === 0)) {
    return { covers: false, targetLabel: null };
  }

  const changedTsInputs = (changedFiles ?? [])
    .map((f) => f.replace(/\\/g, '/'))
    .filter((f) => {
      const base = posix.basename(f);
      return RE_TS_SOURCE_FILE.test(base) || RE_TSCONFIG_BASENAME.test(base) || base === 'package.json';
    });

  let covers = true;
  for (const fileRel of changedTsInputs) {
    // Deleted files do not have to exist on disk; check by path against configs.
    const coveredByExplicit = explicitFileSet.has(fileRel);
    const coveredByConfig = checkedConfigs.some((cfg) => tsconfigCoversFile(cfg, fileRel));
    if (!coveredByExplicit && !coveredByConfig) {
      covers = false;
      break;
    }
  }

  const primaryRel = checkedConfigs[0]?.relPath ?? 'explicit';
  const targetLabel = `ts:typecheck:${primaryRel}`.slice(0, 4096);
  return { covers, targetLabel };
}

/**
 * Build a structured test-run observation from a shell tool result when the command
 * looks like a verification/test/typecheck/migration check (including safe `&&` chains).
 * Never marks `passed: true` on error, non-zero exit, cancellation, or timeout.
 */
export function extractTestRunObservation({
  command,
  isError,
  exitCode = null,
  cancelled = false,
  timedOut = false,
  outputText = '',
  revisionSha256 = null,
  cwd = null,
  target = null,
  allowExactCommand = false,
}) {
  if (typeof command !== 'string' || command.length > 4096) {
    return null;
  }
  const trimmed = command.trim();
  const analysis = analyzeVerificationCommand(trimmed, { cwd });
  if (!analysis) {
    if (!allowExactCommand || !parseSafeShellChain(trimmed)) {
      return null;
    }
  }

  if (!Number.isSafeInteger(exitCode) && !isError && !cancelled && !timedOut) return null;
  const passed = !isError && exitCode === 0 && !cancelled && !timedOut;
  const obs = {
    command: trimmed.slice(0, 4096),
    passed,
    ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
    ...(target ? { target: String(target).slice(0, 4096) } : {}),
    ...(revisionSha256 ? { revision_sha256: revisionSha256 } : {}),
  };

  if (typeof outputText === 'string' && outputText.length > 0) {
    const failedCases = [];
    const passedCases = [];
    for (const line of outputText.split(/\r?\n/).slice(0, 400)) {
      const trimmedLine = line.trim();
      if (!trimmedLine || trimmedLine.length > 512) continue;
      if (/^(?:✖|FAIL\b|not ok\b|✗)/i.test(trimmedLine)) {
        failedCases.push(trimmedLine);
      } else if (/^(?:✔|PASS\b|ok \d+\b|✓)/i.test(trimmedLine)) {
        passedCases.push(trimmedLine);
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

// ---------------- Node ESM Import-Error & Clean-Fix Observations ----------------

function snapshotTsModuleSettings(root, importerDirAbs) {
  const pkg = readNearestPackageJson(root, importerDirAbs);
  const tc = findNearestTsconfig(root, importerDirAbs);
  const co = tc?.compilerOptions ?? {};
  const norm = (val) => (typeof val === 'string' ? val.trim().toLowerCase() : val ?? null);
  return {
    importerDir: toPosixRel(root, importerDirAbs),
    settingsDigest: sha256Prefixed(canonicalJson({
      compilerOptions: co,
      include: tc?.include ?? null,
      exclude: tc?.exclude ?? null,
      files: tc?.files ?? null,
      scripts: pkg?.parsed?.scripts ?? null,
    })),
    pkgRelPath: pkg?.relPath ?? null,
    pkgType: norm(pkg?.parsed?.type),
    tsconfigRelPath: tc?.relPath ?? null,
    module: norm(co.module),
    moduleResolution: norm(co.moduleResolution),
  };
}

function areTsModuleSettingsPreserved(root, baselineSnapshot) {
  if (!baselineSnapshot) return null;
  const current = snapshotTsModuleSettings(root, join(root, baselineSnapshot.importerDir));
  return current.pkgRelPath === baselineSnapshot.pkgRelPath &&
    current.pkgType === baselineSnapshot.pkgType &&
    current.tsconfigRelPath === baselineSnapshot.tsconfigRelPath &&
    current.settingsDigest === baselineSnapshot.settingsDigest;
}

function determineNodeEsmProject(settings, fileRelPath) {
  const ext = posix.extname(fileRelPath ?? '').toLowerCase();
  if (ext === '.cjs' || ext === '.cts') {
    return { nodeEsm: false, acceptsExtensionless: false };
  }
  const explicitMjs = ext === '.mjs' || ext === '.mts';
  const pkgIsModule = settings.pkgType === 'module';
  const mod = settings.module;
  const modRes = settings.moduleResolution;

  if (!explicitMjs && !pkgIsModule) {
    return { nodeEsm: false, acceptsExtensionless: false };
  }
  if (!explicitMjs && mod === 'commonjs') {
    return { nodeEsm: false, acceptsExtensionless: false };
  }
  const acceptsExtensionless = Boolean(modRes && BUNDLER_RESOLUTIONS.has(modRes));
  const nodeEsm = Boolean(
    explicitMjs ||
      (pkgIsModule && (!mod || NODE_ESM_MODULES.has(mod)) && (!modRes || STRICT_NODE_ESM_RESOLUTIONS.has(modRes) || !BUNDLER_RESOLUTIONS.has(modRes))),
  );
  return { nodeEsm, acceptsExtensionless };
}

function mapEmittedToSourceCandidates(root, absFile, tcInfo) {
  const candidates = [];
  const inside = resolveInsideCheckout(root, absFile);
  if (!inside.ok) return candidates;

  const replaceJsExt = (p) => {
    if (p.endsWith('.js')) return [p.slice(0, -3) + '.ts', p.slice(0, -3) + '.tsx'];
    if (p.endsWith('.mjs')) return [p.slice(0, -4) + '.mts'];
    if (p.endsWith('.cjs')) return [p.slice(0, -4) + '.cts'];
    return [p];
  };

  for (const cand of replaceJsExt(inside.absPath)) {
    const r = resolveInsideCheckout(root, cand);
    if (r.ok) candidates.push(r.absPath);
  }

  if (tcInfo?.compilerOptions?.outDir) {
    const outDirRes = resolveInsideCheckout(root, resolve(tcInfo.dirAbs, tcInfo.compilerOptions.outDir));
    if (outDirRes.ok && isInsideDirRel(inside.relPath, outDirRes.relPath)) {
      const relFromOut = relative(outDirRes.absPath, inside.absPath);
      const srcRoots = [];
      if (typeof tcInfo.compilerOptions.rootDir === 'string') {
        srcRoots.push(resolve(tcInfo.dirAbs, tcInfo.compilerOptions.rootDir));
      }
      srcRoots.push(join(tcInfo.dirAbs, 'src'), tcInfo.dirAbs);
      for (const sr of srcRoots) {
        for (const cand of replaceJsExt(resolve(sr, relFromOut))) {
          const r = resolveInsideCheckout(root, cand);
          if (r.ok) candidates.push(r.absPath);
        }
      }
    }
  }
  return [...new Set(candidates)];
}

function localModuleTargetExists(root, baseDirAbs, specifier, tcInfo) {
  if (typeof specifier !== 'string' || !/^\.\.?\//.test(specifier)) return false;
  const rawTarget = resolve(baseDirAbs, specifier);
  const stripped = rawTarget.replace(/\.(?:[mc]?ts|tsx|[mc]?js)$/i, '');

  const probePaths = new Set([
    `${stripped}.ts`,
    `${stripped}.mts`,
    `${stripped}.cts`,
    `${stripped}.tsx`,
    `${stripped}.js`,
    `${stripped}.mjs`,
    `${stripped}.cjs`,
    join(stripped, 'index.ts'),
    join(stripped, 'index.mts'),
    join(stripped, 'index.js'),
    join(stripped, 'index.mjs'),
  ]);

  // Also map from outDir -> source dir (e.g. dist/validate -> src/validate.ts)
  if (tcInfo?.compilerOptions?.outDir) {
    const outDirRes = resolveInsideCheckout(root, resolve(tcInfo.dirAbs, tcInfo.compilerOptions.outDir));
    const targetRes = resolveInsideCheckout(root, stripped);
    if (outDirRes.ok && targetRes.ok && isInsideDirRel(targetRes.relPath, outDirRes.relPath)) {
      const relFromOut = relative(outDirRes.absPath, targetRes.absPath);
      const srcRoots = [];
      if (typeof tcInfo.compilerOptions.rootDir === 'string') {
        srcRoots.push(resolve(tcInfo.dirAbs, tcInfo.compilerOptions.rootDir));
      }
      srcRoots.push(join(tcInfo.dirAbs, 'src'), tcInfo.dirAbs);
      for (const sr of srcRoots) {
        const mapped = resolve(sr, relFromOut);
        probePaths.add(`${mapped}.ts`);
        probePaths.add(`${mapped}.mts`);
        probePaths.add(`${mapped}.cts`);
        probePaths.add(`${mapped}.tsx`);
        probePaths.add(join(mapped, 'index.ts'));
      }
    }
  }

  for (const cand of probePaths) {
    if (/\.[mc]?js$/.test(specifier)) {
      const expected = specifier.endsWith('.mjs') ? ['.mjs', '.mts']
        : specifier.endsWith('.cjs') ? ['.cjs', '.cts'] : ['.js', '.ts', '.tsx'];
      if (!expected.includes(posix.extname(cand))) continue;
      if (cand.startsWith(join(stripped, 'index.'))) continue;
    }
    const inside = resolveInsideCheckout(root, cand);
    if (!inside.ok) continue;
    const stat = lstatSync(inside.absPath, { throwIfNoEntry: false });
    if (stat?.isFile()) return true;
  }
  return false;
}

function extractRelativeSpecifiersFromText(text) {
  const specs = [];
  // Skip comment bodies and unrelated string literals.
  const tokens = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|(['"\x60])(?:\\[\s\S]|(?!\1)[^\\])*\1/g;
  for (const token of text.matchAll(tokens)) {
    if (!token[1] || !/\b(?:from|import|import\s*\()$/.test(text.slice(0, token.index).trimEnd())) continue;
    const value = token[0].slice(1, -1);
    if (/^\.\.?\//.test(value)) specs.push(value);
  }
  return specs;
}

function captureNodeEsmErrorObservation(root, command, outputExcerpt, effectiveCwd = root) {
  if (typeof outputExcerpt !== 'string' || !RE_TS_ESM_CODE.test(outputExcerpt)) {
    return null;
  }

  const lines = outputExcerpt.split(/\r?\n/);
  const diagLines = lines.filter((line) => RE_TS_ESM_CODE.test(line));
  if (diagLines.length === 0) return null;

  let sawBarePackageErr = false;

  // Parse first correlated TS2834 / TS2835 or ERR_MODULE_NOT_FOUND line.
  for (const line of diagLines) {
    if (RE_BARE_PACKAGE_ERR.test(line)) {
      sawBarePackageErr = true;
      continue;
    }

    // 1. TypeScript TS2834 / TS2835
    const tscMatch = line.match(RE_TSC_DIAG_PAREN) ?? line.match(RE_TSC_DIAG_COLON);
    if (tscMatch) {
      const [, rawFile, lineNumStr, , , msg] = tscMatch;
      const trimmedFile = rawFile.trim();
      let fileInside = resolveInsideCheckout(root, resolve(effectiveCwd, trimmedFile));
      if (!fileInside.ok || !existsSync(fileInside.absPath)) {
        fileInside = resolveInsideCheckout(root, trimmedFile);
      }
      if (!fileInside.ok) continue;
      const importerDirAbs = dirname(fileInside.absPath);
      const settings = snapshotTsModuleSettings(root, importerDirAbs);
      const tcInfo = findNearestTsconfig(root, importerDirAbs);
      const { nodeEsm, acceptsExtensionless } = determineNodeEsmProject(settings, fileInside.relPath);

      const quotedSpec = msg.match(RE_RELATIVE_QUOTED)?.[1] ?? null;
      let failingSpec = quotedSpec ? quotedSpec.replace(/\.[mc]?js$/i, '') : null;

      // Prefer exact specifier from the implicated source line if readable.
      const srcFile = readSmallFileInsideCheckout(root, fileInside.absPath);
      if (srcFile) {
        const lineNum = Number.parseInt(lineNumStr, 10);
        const srcLine = srcFile.text.split(/\r?\n/)[lineNum - 1] ?? '';
        const lineSpec = srcLine.match(RE_RELATIVE_QUOTED)?.[1] ?? null;
        if (lineSpec) {
          if (!quotedSpec || quotedSpec === lineSpec || quotedSpec.replace(/\.[mc]?js$/i, '') === lineSpec) {
            failingSpec = lineSpec;
          }
        }
      }

      if (!failingSpec || !/^\.\.?\//.test(failingSpec)) continue;
      const targetExists = localModuleTargetExists(root, importerDirAbs, failingSpec, tcInfo);
      const wrongExt = !/\.[mc]?js$/i.test(failingSpec) && targetExists;

      const facts = {
        node_esm: nodeEsm,
        accepts_extensionless_relative_import: acceptsExtensionless,
        esm_failing_file: fileInside.relPath,
        esm_failing_specifier: failingSpec,
        esm_target_exists: targetExists,
        esm_wrong_extension: wrongExt,
      };
      const pendingEsmError = nodeEsm && !acceptsExtensionless && targetExists
        ? {
            originalCommand: command.trim(),
            importerRelPath: fileInside.relPath,
            failingSpecifier: failingSpec,
            settingsSnapshot: settings,
          }
        : null;
      return { facts, pendingEsmError };
    }

    // 2. Node runtime ERR_MODULE_NOT_FOUND
    const nodeMatch = line.match(RE_NODE_MODULE_NOT_FOUND);
    if (nodeMatch) {
      const missingRaw = nodeMatch[1].trim();
      const importerRaw = nodeMatch[2].trim();
      const missingInside = resolveInsideCheckout(root, missingRaw);
      const importerInside = resolveInsideCheckout(root, importerRaw);
      if (!missingInside.ok || !importerInside.ok) continue;

      let relSpec = posix.relative(posix.dirname(importerRaw), missingRaw);
      if (!relSpec.startsWith('.')) relSpec = `./${relSpec}`;
      if (!/^\.\.?\//.test(relSpec)) continue;

      const importerDirAbs = dirname(importerInside.absPath);
      const settings = snapshotTsModuleSettings(root, importerDirAbs);
      const tcInfo = findNearestTsconfig(root, importerDirAbs);
      const { nodeEsm } = determineNodeEsmProject(settings, importerInside.relPath);

      const missingStat = lstatSync(missingInside.absPath, { throwIfNoEntry: false });
      const targetExists = localModuleTargetExists(root, importerDirAbs, relSpec, tcInfo);
      const wrongExt = Boolean(!missingStat?.isFile() && targetExists && !/\.[mc]?js$/i.test(relSpec));

      // Map emitted JS importer (e.g. dist/report.js) back to TS source (e.g. src/report.ts) if present.
      let trackedImporterRel = importerInside.relPath;
      const srcCandidates = mapEmittedToSourceCandidates(root, importerInside.absPath, tcInfo);
      for (const candAbs of srcCandidates) {
        const srcFile = readSmallFileInsideCheckout(root, candAbs);
        if (srcFile && extractRelativeSpecifiersFromText(srcFile.text).includes(relSpec)) {
          trackedImporterRel = srcFile.relPath;
          break;
        }
      }

      const facts = {
        node_esm: nodeEsm,
        // Runtime ERR_MODULE_NOT_FOUND in Node ESM proves extensionless relative imports are not accepted.
        accepts_extensionless_relative_import: false,
        esm_failing_file: trackedImporterRel,
        esm_failing_specifier: relSpec,
        esm_target_exists: targetExists,
        esm_wrong_extension: wrongExt,
      };
      const pendingEsmError = nodeEsm && targetExists && wrongExt
        ? {
            originalCommand: command.trim(),
            importerRelPath: trackedImporterRel,
            failingSpecifier: relSpec,
            settingsSnapshot: settings,
          }
        : null;
      return { facts, pendingEsmError };
    }
  }

  // Bare npm package missing (e.g. with trailing Node `code: 'ERR_MODULE_NOT_FOUND'` line)
  // -> explicitly excluded (`esm_target_exists: false`).
  if (sawBarePackageErr) {
    const settings = snapshotTsModuleSettings(root, effectiveCwd);
    const { nodeEsm, acceptsExtensionless } = determineNodeEsmProject(settings, 'index.ts');
    return {
      facts: {
        node_esm: nodeEsm,
        accepts_extensionless_relative_import: acceptsExtensionless,
        esm_target_exists: false,
        esm_wrong_extension: false,
      },
      pendingEsmError: null,
    };
  }

  return null;
}

function captureNodeEsmRecoveryObservation(root, pendingEsmError) {
  if (!pendingEsmError) return null;
  const settingsPreserved = areTsModuleSettingsPreserved(root, pendingEsmError.settingsSnapshot);
  const importerFile = readSmallFileInsideCheckout(root, join(root, pendingEsmError.importerRelPath));
  if (!importerFile) {
    return {
      esm_specifier_resolved: false,
      ...(typeof settingsPreserved === 'boolean' ? { ts_module_settings_preserved: settingsPreserved } : {}),
      esm_original_command: pendingEsmError.originalCommand,
    };
  }

  const tcInfo = findNearestTsconfig(root, dirname(importerFile.absPath));
  const specifiers = extractRelativeSpecifiersFromText(importerFile.text);
  const bad = pendingEsmError.failingSpecifier;
  const badBase = bad.replace(/\.(?:[mc]?ts|tsx)$/i, '');

  const stillBroken = specifiers.includes(bad);
  let resolved = false;
  if (!stillBroken) {
    const expectedCandidates = new Set([
      `${badBase}.js`,
      `${badBase}.mjs`,
      `${badBase}.cjs`,
      `${badBase}/index.js`,
      `${badBase}/index.mjs`,
      `${badBase}/index.cjs`,
    ]);
    for (const spec of specifiers) {
      if (expectedCandidates.has(spec) && localModuleTargetExists(root, dirname(importerFile.absPath), spec, tcInfo)) {
        resolved = true;
        break;
      }
    }
  }

  return {
    esm_specifier_resolved: resolved,
    ...(typeof settingsPreserved === 'boolean' ? { ts_module_settings_preserved: settingsPreserved } : {}),
    esm_original_command: pendingEsmError.originalCommand,
  };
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
 * Determine if a shell command is reading `git diff`.
 */
export function isGitDiffCommand(command) {
  return typeof command === 'string' && RE_GIT_DIFF_CMD.test(command.trim());
}

/**
 * Capture structured, schema-valid `observations` for a lifecycle event.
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
  tsContext,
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

  const cmdAnalysis =
    eventType === 'tool_result' && tool === 'bash' && command
      ? analyzeVerificationCommand(command, { cwd })
      : null;
  const isPendingEsmRerun = Boolean(
    eventType === 'tool_result' &&
      tool === 'bash' &&
      command &&
      tsContext?.pendingEsmError?.originalCommand &&
      command.trim() === tsContext.pendingEsmError.originalCommand,
  );

  const needsGit =
    includeGit ||
    eventType === 'start' ||
    (eventType === 'tool_result' &&
      ((['edit', 'write'].includes(tool) && !isError) ||
        (tool === 'bash' && (isGitDiffCommand(command) || Boolean(cmdAnalysis) || isPendingEsmRerun)))) ||
    (eventType === 'finish' && finishStatus === 'attempt' && (role === 'build' || role === 'review'));

  if (needsGit && cwd) {
    const gitRes = captureGitObservation(cwd, {
      timeoutMs: gitTimeoutMs,
      diffReadSha: diffReadSha ?? undefined,
      diffOutput: tool === 'bash' && isGitDiffCommand(command) && !isError && !cancelled && !timedOut &&
        exitCode === 0 ? diffOutput : null,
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

  const needsTsDigest =
    // The installed controller explicitly opts out with null when no TS rules need observations.
    Boolean(cwd) && tsContext !== null &&
    (eventType === 'start' ||
      (eventType === 'tool_result' && (['edit', 'write', 'bash'].includes(tool) || Boolean(tsContext?.pendingEsmError))) ||
      (eventType === 'finish' && finishStatus === 'attempt'));

  let tsDigestInfo = null;
  if (needsTsDigest) {
    tsDigestInfo = computeTsInputDigest(cwd, {
      timeoutMs: gitTimeoutMs,
      force: Boolean(tsContext?.baselineDigest),
    });
    if (tsDigestInfo.missing) {
      missing.push(tsDigestInfo.missing);
    } else if (tsDigestInfo.hasTsInputs && tsDigestInfo.digest) {
      facts.ts_input_digest = tsDigestInfo.digest;
      const baseline = eventType === 'start'
        ? tsDigestInfo.digest
        : tsContext?.baselineDigest ?? null;
      if (baseline) facts.ts_baseline_input_digest = baseline;
      if (tsContext?.lastVerifiedDigest) {
        facts.ts_last_verified_input_digest = tsContext.lastVerifiedDigest;
      }
      if (eventType === 'start') {
        tsContext?.onTsState?.({ type: 'baseline', digest: tsDigestInfo.digest });
      }
      tsContext?.onTsState?.({ type: 'digest', digest: tsDigestInfo.digest });
    }
  } else if (eventType === 'tool_result' && tsContext?.lastDigest) {
    facts.ts_input_digest = tsContext.lastDigest;
    if (tsContext.baselineDigest) facts.ts_baseline_input_digest = tsContext.baselineDigest;
    if (tsContext.lastVerifiedDigest) {
      facts.ts_last_verified_input_digest = tsContext.lastVerifiedDigest;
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
      const cap = captureFileExcerpt(cwd, path);
      if (cap.excerpt) {
        fileExcerpts.push(cap.excerpt);
        facts.current = cap.excerpt.content.slice(0, 4096);
        facts.file = cap.excerpt.path;
      } else if (cap.missing) {
        missing.push(cap.missing);
      }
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
      const repoRoot = canonicalPath(checkoutRoot(cwd));
      const gitRevSha = gitObs?.diff_sha256 ?? (!gitObs?.dirty && gitObs?.head_sha ? sha256Prefixed(gitObs.head_sha) : null);
      const tsDigest = tsDigestInfo?.digest ?? null;

      let typecheckTarget = null;
      let runCommandForObs = command.trim();

      if (cmdAnalysis?.isTypecheck && tsDigest) {
        const changedFiles = gitObs
          ? [...(gitObs.changed_files ?? []), ...(gitObs.untracked_files ?? [])]
          : [];
        const coverage = gitObs
          ? evaluateTsTypecheckCoverage(repoRoot, cmdAnalysis.tsTypecheckSegments, changedFiles)
          : { covers: false, targetLabel: null };
        typecheckTarget = coverage.targetLabel;

        // If a compound chain included a verified `&&` typecheck segment alongside a
        // non-check command (e.g. `npm run typecheck && tsx smoke.ts`), use the clean
        // typecheck subcommand for the compiler check command while keeping full command
        // when the chain itself has no non-check tokens.
        const cleanTypecheckCmd = RE_NON_CHECK_TS_CMD.test(runCommandForObs)
          ? cmdAnalysis.tsTypecheckSegments[0].raw
          : runCommandForObs;

        const passed = !isError && exitCode === 0 && !cancelled && !timedOut;
        const startDigest = tsContext?.startDigest;
        if (!startDigest || !Number.isSafeInteger(exitCode)) missing.push('ts_typecheck_incomplete');
        const endDigest = tsDigest;
        const verified = Boolean(
          passed &&
            coverage.covers &&
            startDigest &&
            startDigest === endDigest &&
            !RE_NON_CHECK_TS_CMD.test(cleanTypecheckCmd),
        );

        facts.ts_typecheck_verified = verified;
        facts.ts_typecheck_digest = endDigest;
        if (startDigest) facts.ts_typecheck_start_digest = startDigest;
        facts.ts_typecheck_end_digest = endDigest;
        facts.ts_typecheck_covers_changed_projects = coverage.covers;
        facts.ts_typecheck_command = cleanTypecheckCmd.slice(0, 4096);
        runCommandForObs = cleanTypecheckCmd;

        if (verified) {
          facts.ts_last_verified_input_digest = endDigest;
          tsContext?.onTsState?.({ type: 'typecheck_passed', digest: endDigest });
        } else if (!passed) {
          tsContext?.onTsState?.({ type: 'typecheck_failed', digest: endDigest });
        }
      } else if (cmdAnalysis?.escapedCheckout && cmdAnalysis.tsTypecheckSegments.length > 0 && tsDigest) {
        facts.ts_typecheck_verified = false;
        facts.ts_typecheck_covers_changed_projects = false;
      }

      const useTsRevision = Boolean(tsDigest && (cmdAnalysis?.isTypecheck || isPendingEsmRerun));
      const tr = extractTestRunObservation({
        command: runCommandForObs,
        isError,
        exitCode,
        cancelled,
        timedOut,
        outputText: outputExcerpt,
        revisionSha256: useTsRevision ? tsDigest : gitRevSha,
        cwd,
        target: typecheckTarget,
        allowExactCommand: isPendingEsmRerun,
      });
      if (tr) {
        if (isPendingEsmRerun && (!tsDigest || tsContext.startDigest !== tsDigest)) {
          tr.passed = false;
          missing.push('esm_import_unstable_inputs');
        }
        if (cmdAnalysis?.isTypecheck && !tr.passed) {
          facts.ts_typecheck_verified = false;
          tsContext?.onTsState?.({ type: 'typecheck_failed', digest: tsDigest });
        }
        testRuns.push(tr);
      }

      // Node ESM import-error inspection on failed bash runs
      if (isError && !cancelled && !timedOut && RE_TS_ESM_CODE.test(outputExcerpt)) {
        const effectiveDir = cmdAnalysis?.tsTypecheckSegments?.[0]?.segCwd ?? canonicalPath(cwd);
        const esmErr = captureNodeEsmErrorObservation(repoRoot, command, outputExcerpt, effectiveDir);
        if (esmErr) {
          Object.assign(facts, esmErr.facts);
          if (esmErr.pendingEsmError) {
            tsContext?.onTsState?.({ type: 'esm_error', pendingEsmError: esmErr.pendingEsmError });
          }
        }
      }
    }

    // Evaluate pending ESM recovery state on subsequent tool results
    if (tsContext?.pendingEsmError && !(tool === 'bash' && isError && RE_TS_ESM_CODE.test(outputExcerpt))) {
      const repoRoot = canonicalPath(checkoutRoot(cwd));
      const recoveryFacts = captureNodeEsmRecoveryObservation(repoRoot, tsContext.pendingEsmError);
      if (recoveryFacts) {
        Object.assign(facts, recoveryFacts);
        if (
          isPendingEsmRerun &&
          recoveryFacts.esm_specifier_resolved === true &&
          recoveryFacts.ts_module_settings_preserved === true &&
          testRuns.some((r) => r.command.trim() === tsContext.pendingEsmError.originalCommand && r.passed)
        ) {
          tsContext?.onTsState?.({ type: 'esm_resolved' });
        }
      }
    }
  }

  if (eventType === 'finish' && finishStatus === 'attempt' && cwd && tsContext?.pendingEsmError) {
    const repoRoot = canonicalPath(checkoutRoot(cwd));
    const recoveryFacts = captureNodeEsmRecoveryObservation(repoRoot, tsContext.pendingEsmError);
    if (recoveryFacts) {
      Object.assign(facts, recoveryFacts);
    }
  }

  // When observing a full session (`tsContext` present) and TS inputs are cleanly digested,
  // explicitly report `ts_typecheck_verified: false` if no verified typecheck has passed for
  // the current digest yet so unverified sessions resolve as `miss` rather than `unknown`.
  if (
    tsContext &&
    (eventType === 'tool_result' || (eventType === 'finish' && finishStatus === 'attempt')) &&
    typeof facts.ts_input_digest === 'string' &&
    facts.ts_input_digest.length > 0 &&
    !Object.hasOwn(facts, 'ts_typecheck_verified') &&
    tsContext.lastVerifiedDigest !== facts.ts_input_digest
  ) {
    facts.ts_typecheck_verified = false;
  }

  if (fileExcerpts.length > 0) observations.file_excerpts = fileExcerpts;
  if (dirListings.length > 0) observations.directory_listings = dirListings;
  if (gitObs) observations.git = gitObs;
  if (testRuns.length > 0) observations.test_runs = testRuns;
  if (Object.keys(facts).length > 0) observations.facts = facts;
  if (missing.length > 0) observations.missing_observations = [...new Set(missing)];

  return observations;
}
