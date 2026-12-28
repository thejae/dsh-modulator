// Adapter-side observation capture for Pi Modulator v2.
// All filesystem I/O, Git inspection, and clock reads live strictly in the adapter
// (never inside the deterministic engine or pure detectors).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isGuardEnabled } from '../../config/builtin-guards.mjs';
import { describeEditTarget, noEditTarget } from '../../edit-target.mjs';
import { canonicalJson, globMatch } from '../../contracts/patterns.mjs';
import {
  ELIXIR_INPUT_GLOBS,
  matchesAnyGlob,
  mixCheckCommand,
  RE_ELIXIR_NON_CHECK_CMD,
  RE_MIX_NO_RESULT,
  RE_PI_DUPLICATE_EDIT,
  isNonCheckTsCommand,
  nodeCompilerIndex,
  RE_TS_BUILD_FLAG,
  RE_TS_NON_CHECK_FLAG,
  RE_TS_VALUE_FLAG,
} from '../../detectors/helpers.mjs';
import { collectCheckoutInventory, commandAndArgs, isTestFilePath, splitCommands, tokenizeShell } from '../../habit-guards.mjs';
import {
  filtersKeepAll, filtersKeepEnd, hasExUnitFailures, listsPassedCases, normalizeToolNames, npmOptionWidth, npmPrefixOption,
  npxCommandIndex, parseNpmArgs, parseShellCommand, pnpmLocalOptionWidth, readTestSummary,
  pytestInvocation, pythonToolInvocation, testCaseName, unwrapCommand, withoutToolExtension,
  exposeCommandSubstitutions, timingCommands,
} from '../../shell-command.mjs';
import { checkSourceEnd, sourceLanguage } from '../../source-end.mjs';
import { applyFlutterResult, flutterCommand, flutterEmptySuite, flutterLauncherMissing, flutterProof } from '../flutter-check.mjs';
import { observeProjects, projectScope, projectSnapshot } from '../project-coverage.mjs';
import { describeChecks } from '../check-commands.mjs';
import { gitEnv } from '../env.mjs';
import { buildHubTopologySummary } from '../hub-topology.mjs';
import { findNearestExistingAncestor, rankMissingPathCandidates } from '../missing-path-resolver.mjs';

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
const MAX_INPUT_FILES = 4000;
// Limits that a project does not leave by retrying. Keyed by the end of the digest problem.
const INPUT_LIMITS = {
  too_many_projects: 'more than 200 project markers',
  too_many_files: `more than ${MAX_INPUT_FILES.toLocaleString('en-US')} input files`,
  too_large: `more than ${MAX_OBSERVATION_BYTES / 1024 / 1024} MiB of input files`,
};
const MAX_SMALL_CONFIG_BYTES = 1024 * 1024;
const MAX_START_FACTS_BYTES = 640; // The provider reads them again on every turn.
const MAX_TSCONFIG_EXTENDS_DEPTH = 10;
const MAX_SCRIPT_RESOLVE_DEPTH = 3;

const RE_GIT_SHA = /^[0-9a-f]{7,40}$/;
// `=======` alone also underlines a seven-letter heading.
const RE_CONFLICT_MARKER = /^(?:<{7}|>{7})(?:\s|$)/m;
// Only at the start of a line: a comment or a string can mention these.
const RE_FOCUSED_TEST =
  /^[ \t]*(?:await[ \t]+)?(?:(?:describe|context|suite|it|test|specify)(?:\.\w+)*\.only(?:\.\w+)*[ \t]*[(`]|(?:fit|fdescribe|fcontext)\([ \t]*['"`])/m;
const RE_JS_FILE = /\.[cm]?[jt]sx?$/i;
const RE_LEFTOVER_COPY = /\.(?:orig|rej|bak)$/i;
const RE_DIFF_SUMMARY_FLAG =
  /^(?:-s|--(?:stat|name-only|name-status|numstat|shortstat|dirstat|compact-summary|summary|raw|quiet|check|no-patch|help)(?:=.*)?)$/;
const RE_DIFF_PATCH_FLAG = /^(?:-p|-u|--patch|--patch-with-stat|--patch-with-raw|-U\d+|--unified(?:=\d+)?)$/;
const RE_EDIT_MISMATCH = /old\s?text|exact\s+text|did\s+not\s+match|could\s+not\s+find|no\s+match/i;
const RE_PATH_NOT_FOUND = /ENOENT|No such file or directory|cannot find path|does not exist/i;

const RE_TS_SOURCE_FILE = /\.(?:[mc]?ts|tsx)$/i;
const RE_TSCONFIG_BASENAME = /^tsconfig.*\.json$/i;
const RE_ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const RE_SAFE_TOKEN = /^[a-zA-Z0-9_./:@%+=,-]+$/;
const RE_TS_ESM_CODE = /\b(?:TS2834|TS2835|ERR_MODULE_NOT_FOUND)\b/;
const RE_BARE_PACKAGE_ERR =
  /Cannot find package ['"`]([^./'"`\s][^'"`\s]*)['"`]|Cannot find module ['"`](?![A-Za-z]:[\\/]|\\\\|file:\/\/)([^./\\'"`\s][^'"`\s]*)['"`]/;
const RE_TSC_DIAG_PAREN = /^\s*([^\s:(][^(:\r\n]*)\((\d+),(\d+)\):\s*error\s+(TS2834|TS2835):\s*(.*)$/;
const RE_TSC_DIAG_COLON = /^\s*([^\s:(][^:\r\n]*):(\d+):(\d+)\s*-\s*error\s+(TS2834|TS2835):\s*(.*)$/;
const RE_NODE_MODULE_NOT_FOUND = /Cannot find module ['"]([^'"]+)['"] imported from ((?:\/|[A-Za-z]:[\\/]|\\\\).+)$/;
const RE_RELATIVE_QUOTED = /['"`](\.\.?\/[^'"`\s]+)['"`]/;
// ESLint and stylelint totals. ESLint prints `✖` here even when it found only warnings.
const RE_LINT_TOTALS = /^✖ \d+ problems? \((\d+) errors?, \d+ warnings?\)$/;
// node:test lines that look like a failed test in a passing run: the heading above failure
// details, and a failing `todo` test. Spec output prints the reason in place of `TODO`, after
// the duration that ends every other line. TAP escapes a `#` that is part of a test's name.
const RE_NODE_TODO_FAILURE =
  /^(?:✖ failing tests:$|✖ .*\([\d.]+ms\) # (?!EXPECTED FAILURE$|.*\([\d.]+ms\)$)|not ok\b.*\s# TODO\b)/;

const PKG_MANAGER_BUILTINS = new Set([
  'install', 'i', 'add', 'remove', 'rm', 'uninstall', 'update', 'up', 'upgrade',
  'exec', 'dlx', 'token', 'publish', 'login', 'logout', 'init', 'config', 'pack',
  'ls', 'list', 'outdated', 'audit', 'why', 'info', 'view', 'whoami', 'version',
  'help', 'cache', 'prune', 'dedupe', 'link', 'unlink', 'pack', 'set', 'get',
]);

// These commands run package hooks even without an explicit 'run' or a main script.
const INSTALL_HOOKS = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare'];
const INSTALL_TEST_HOOKS = [...INSTALL_HOOKS, 'pretest', 'test', 'posttest'];
const PACK_HOOKS = ['prepack', 'prepare', 'postpack'];
const START_HOOKS = ['prestart', 'start', 'poststart'];
const STOP_HOOKS = ['prestop', 'stop', 'poststop'];
const LIFECYCLE_HOOKS = new Map([
  ['install', INSTALL_HOOKS], ['i', INSTALL_HOOKS], ['ci', INSTALL_HOOKS], ['add', INSTALL_HOOKS],
  ['install-test', INSTALL_TEST_HOOKS], ['it', INSTALL_TEST_HOOKS],
  ['install-ci-test', INSTALL_TEST_HOOKS], ['cit', INSTALL_TEST_HOOKS],
  ['rebuild', INSTALL_HOOKS], ['rb', INSTALL_HOOKS],
  ['pack', PACK_HOOKS], ['publish', ['prepublishOnly', ...PACK_HOOKS, 'publish', 'postpublish']],
  ['version', ['preversion', 'version', 'postversion']],
  ['start', START_HOOKS], ['stop', STOP_HOOKS], ['env', ['preenv', 'env', 'postenv']],
  ['restart', [...STOP_HOOKS, ...START_HOOKS, 'prerestart', 'restart', 'postrestart']],
]);

// Only normalize npm aliases for hook inspection. They do not establish
// which checks ran or whether they passed.
function npmTimingCommand(name) {
  const command = name.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());
  if (/^(?:in|ins|inst|insta|instal|isnt|isnta|isntal|isntall)$/.test(command)) return 'install';
  if (['clean-install', 'install-clean', 'isntall-clean', 'ic'].includes(command)) return 'ci';
  if (['clean-install-test', 'sit'].includes(command)) return 'install-ci-test';
  if (['rum', 'urn', 'run-script'].includes(command)) return 'run';
  if (command === 'tst') return 'test';
  if (command === 'verison') return 'version';
  return command;
}

const KNOWN_VERIFY_SCRIPTS = new Set([
  'test', 't', 'typecheck', 'check', 'lint', 'db:test-rollback', 'migrate',
]);

function isVerificationScriptName(name) {
  return KNOWN_VERIFY_SCRIPTS.has(name) || /^(?:test|check|lint|typecheck)[:_-]/.test(name);
}

const DIRECT_TEST_RUNNERS = new Set([
  'vitest', 'jest', 'mocha', 'ava', 'pytest', 'rspec', 'phpunit', 'rollback', 'migrate',
]);

const TEST_SELECTORS = new Set([
  '--test-name-pattern', '--test-skip-pattern', '--testNamePattern', '-t',
  '--grep', '--fgrep', '--grep-invert', '-g', '-f', '-k', '--match',
]);
const SHELL_PREFIXES = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{']);
const PACKAGE_RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'npx', 'bun', 'bunx']);
const COMMAND_WRAPPERS = new Set([
  'env', 'sudo', 'command', 'exec', 'time', 'nice', 'nohup', 'xargs', 'bundle', 'uv', 'poetry',
  'corepack', 'cross-env', 'cross-env-shell', 'dotenv', 'dotenvx', 'stdbuf', 'setsid', 'chronic',
  ...PACKAGE_RUNNERS,
]);
const RE_DYNAMIC_TARGET = /[$~*?{\[]/;
// Stopping one part-way can leave a database half changed.
const RE_MIGRATION = /\b(?:migrate|rollback|migrations?:\w+|run[-_]?migrations?|alembic|flyway|liquibase|dbmate|sqitch)\b/i;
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
  // Pi accepts Git Bash, WSL and Cygwin drive paths on Windows.
  if (sep === '\\' && !value.includes('\\')) {
    const drive = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(value);
    if (drive) return `${drive[1].toUpperCase()}:/${drive[2] ?? ''}`;
  }
  if (value === '~') return homedir();
  if (value.startsWith('~/') || (sep === '\\' && value.startsWith('~\\'))) {
    return join(homedir(), value.slice(2));
  }
  if (value.startsWith('file://')) return fileURLToPath(value);
  return value;
}

export function resolveInsideCheckout(cwd, candidatePath, { literal = false } = {}) {
  const invalid = { ok: false, reason: 'invalid_path', absPath: null, relPath: null };
  if (typeof cwd !== 'string' || !cwd || typeof candidatePath !== 'string' || !candidatePath.trim()) {
    return invalid;
  }
  try {
    const path = literal ? candidatePath : toolPath(candidatePath);
    const absPath = canonicalPath(resolve(cwd, path));
    const rel = relative(canonicalPath(cwd), absPath);
    if (outside(rel)) return { ok: false, reason: 'escapes_checkout', absPath, relPath: rel };
    return { ok: true, reason: null, absPath, relPath: rel.split(sep).join('/') || '.' };
  } catch {
    return invalid;
  }
}

/**
 * The path of a tool call as rules match it: relative to `cwd` for a file inside it, whichever way the
 * model wrote it. A link inside the project keeps its name. Other paths stay as written.
 * `expand` does what the host's file tools do with a prefix such as `~` or `@`.
 */
export function projectPath(cwd, path, expand = toolPath) {
  // Readers of the result expand it as Pi does. Write a path so that they find the file the host means:
  // `@types/a.ts` must keep its `@`, and only some hosts read `/c/a.ts` as `C:/a.ts`.
  const literal = (rel) => (/^(?:[@~]|file:\/\/)/.test(rel) ? './' : '') + rel;
  try {
    const expanded = expand(path);
    // Normalize redundant separators and dot segments without following links.
    const abs = resolve(cwd, expanded);
    let rel = relative(cwd, abs);
    if (outside(rel)) {
      // The folder can have another spelling: through a link, such as /tmp on macOS, or in another case.
      const root = canonicalPath(cwd);
      const parents = [];
      for (let dir = abs; dir !== parents[0]; dir = dirname(dir)) parents.unshift(dir);
      const start = parents.find((dir) => canonicalPath(dir) === root);
      const found = start ? relative(start, abs) : relative(root, canonicalPath(abs));
      if (!outside(found)) rel = found;
      else if (isAbsolute(expanded)) return toolPath(path) === expanded ? path : abs;
    }
    return literal(rel.split(sep).join('/') || '.') + (rel && /[\\/]$/.test(path) ? '/' : '');
  } catch {
    return path;
  }
}

/**
 * The `real_path` fact of a tool call that reaches a project file through a link: where the file is,
 * relative to `cwd`. Git lists that path, and a rule can name either one. `path` is from `projectPath`.
 */
export function realPathFact(cwd, path) {
  const { ok, relPath } = resolveInsideCheckout(cwd, path);
  return ok && relPath !== toPosixRel(cwd, resolve(cwd, toolPath(path))) ? { real_path: relPath } : {};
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

// Hashing, JSON parsing and splitting must also be bounded.
function readExcerptFile(cwd, targetPath) {
  const resolved = resolveInsideCheckout(cwd, targetPath);
  if (!resolved.ok) return { missing: `file_excerpt_${resolved.reason}` };
  if (!existsSync(resolved.absPath)) return { missing: 'file_excerpt_not_found' };
  try {
    const stat = lstatSync(resolved.absPath);
    if (!stat.isFile()) return { missing: 'file_excerpt_not_file' };
    if (stat.size > 1024 * 1024) return { missing: 'file_excerpt_too_large' };
    return { relPath: resolved.relPath, text: readFileSync(resolved.absPath, 'utf8') };
  } catch {
    return { missing: 'file_excerpt_unreadable' };
  }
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

  const { relPath, text: fullText, missing } = readExcerptFile(cwd, targetPath);
  if (missing) return { excerpt: null, missing };

  const allLines = fullText.split(/\r?\n/);
  const sliceStart = Math.min(startLine - 1, Math.max(0, allLines.length - 1));
  const sliceEndExclusive = Math.min(allLines.length, sliceStart + maxLines);
  const selectedLines = allLines.slice(sliceStart, sliceEndExclusive);
  const joined = selectedLines.join('\n');
  const clamped = clampString(joined, maxChars);
  const truncated = sliceEndExclusive < allLines.length || sliceStart > 0 || clamped.truncated;
  const endLine = Math.max(sliceStart + 1, sliceStart + clamped.text.split('\n').length);

  const excerpt = {
    path: relPath.slice(0, 4096),
    start_line: sliceStart + 1,
    end_line: endLine,
    content: clamped.text,
    truncated,
    content_sha256: sha256Prefixed(fullText),
  };

  if (relPath.endsWith('.json')) Object.assign(excerpt, checkJson(fullText));

  return { excerpt, missing: null };
}

/**
 * Capture the current text that a failed `edit` was aimed at: the `current` fact and the same lines
 * as a file excerpt. `input` holds the arguments of the call, and `error` its error text.
 */
export function captureEditTarget(cwd, targetPath, input, error) {
  const { relPath, text, missing } = readExcerptFile(cwd, targetPath);
  if (missing) {
    const current = missing === 'file_excerpt_too_large' ? noEditTarget('the file is larger than 1 MiB') : null;
    return { excerpt: null, current, missing };
  }
  const { current, start, end, content, whole } = describeEditTarget(text, input, error, relPath);
  const excerpt = {
    path: relPath.slice(0, 4096),
    ...(start && { start_line: start, end_line: end }),
    content,
    truncated: !whole,
    content_sha256: sha256Prefixed(text),
  };
  if (relPath.endsWith('.json')) Object.assign(excerpt, checkJson(text));
  return { excerpt, current, missing: null };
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

function gitOutput(cwd, args, timeoutMs, env) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    env,
    maxBuffer: DEFAULT_GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function runGit(cwd, args, timeoutMs = DEFAULT_GIT_TIMEOUT_MS, env = {}) {
  return gitOutput(cwd, args, timeoutMs, { ...gitEnv(cwd), GIT_OPTIONAL_LOCKS: '0', ...env });
}

export function checkoutRoot(cwd, env = gitEnv(cwd)) {
  try {
    return gitOutput(cwd, ['rev-parse', '--show-toplevel'], DEFAULT_GIT_TIMEOUT_MS, { ...env, GIT_OPTIONAL_LOCKS: '0' }).replace(/\n$/, '');
  } catch {
    return resolve(cwd);
  }
}

/** Whether Git lists a file as changed or new. False for an ignored file and outside a repository. */
export function isChangedInGit(cwd, path) {
  try {
    const { relPath } = resolveInsideCheckout(cwd, path);
    return runGit(cwd, ['--literal-pathspecs', 'status', '--porcelain', '--untracked-files=normal', '--', relPath]) !== '';
  } catch {
    return false;
  }
}

/**
 * Whether an untracked path from Git is another checkout inside this one, such as
 * a linked worktree or a clone. When Git lists every untracked file, it ends a path
 * in `/` only for a checkout, whose files it does not list. Git does the same when
 * it cannot read a folder's `.git`, so that case stays an unreadable path.
 */
export function isNestedCheckout(root, path) {
  if (!path.endsWith('/')) return false;
  try {
    accessSync(join(root, path, '.git'), constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

// Git C-quotes paths with special characters, including octal UTF-8 bytes.
function unquoteGitPath(path) {
  if (!path.startsWith('"')) return path;
  const escapes = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
  const bytes = Buffer.from(path.slice(1, -1)).toString('latin1')
    .replace(/\\([0-7]{3}|.)/g, (_, code) =>
      code.length === 3 ? String.fromCharCode(parseInt(code, 8)) : escapes[code] ?? code);
  return Buffer.from(bytes, 'latin1').toString('utf8');
}

function diffBlocksByPath(text) {
  const blocks = new Map();
  const plain = text.replace(/\x1b\[[0-9;]*[mK]/g, '').replace(/\r\n/g, '\n');
  for (const block of plain.split(/^diff --git /m).slice(1)) {
    // A rename or copy names its destination explicitly. Otherwise the two
    // header paths have equal lengths, even when names contain spaces.
    const destination = /^(?:rename|copy) to (.+)$/m.exec(block)?.[1];
    const header = block.slice(0, block.indexOf('\n'));
    const middle = Math.floor(header.length / 2);
    const left = unquoteGitPath(header.slice(0, middle));
    const right = unquoteGitPath(header.slice(middle + 1));
    let path;
    if (destination) path = unquoteGitPath(destination);
    else if (left === right) path = right; // --no-prefix
    else if (left[1] === '/' && right[1] === '/' && left.slice(2) === right.slice(2)) path = right.slice(2);
    else continue;
    const [, before, after] = /^index ([0-9a-f]{4,})\.\.([0-9a-f]{4,})/m.exec(block) ?? [];
    const body = /^@@ .*@@.*\n(?: .*\n)*[+-]|^Binary files .* differ$|^GIT binary patch\n(?:literal|delta) /m.test(block);
    const metadata = destination ? 'rename or copy'
      : /^(?:new file mode|deleted file mode|new mode) .+$/m.exec(block)?.[0];
    if (!blocks.has(path)) blocks.set(path, []);
    blocks.get(path).push({ before, after, body, metadata });
  }
  return blocks;
}

// The lines that a patch adds to each file.
function addedLinesByPath(patch) {
  const added = new Map();
  for (const block of patch.split(/^diff --git /m).slice(1)) {
    const hunks = block.search(/^@@ /m);
    // Git ends a name that contains a space with a tab.
    const name = hunks === -1 ? null : /^\+\+\+ (.+?)\t?$/m.exec(block.slice(0, hunks))?.[1];
    if (!name || name === '/dev/null') continue;
    const lines = block.slice(hunks).split('\n').filter((line) => line.startsWith('+'));
    added.set(unquoteGitPath(name).slice(2), lines.map((line) => line.slice(1)).join('\n'));
  }
  return added;
}

function pathsShownInDiff(patch, output) {
  const current = diffBlocksByPath(patch);
  const shown = diffBlocksByPath(output);
  const sameBlob = (a, b) => a.startsWith(b) || b.startsWith(a); // abbreviations may differ
  return (path) => current.get(path)?.every(file => shown.get(path)?.some(candidate => {
    // Pure renames, mode changes and empty additions/deletions have no hunk.
    if (file.body ? !candidate.body : !file.metadata || file.metadata !== candidate.metadata) return false;
    if (!file.after) return !candidate.after;
    return candidate.after && sameBlob(candidate.after, file.after) &&
      (!/^0+$/.test(file.after) || sameBlob(candidate.before, file.before));
  }));
}

/**
 * Capture a non-mutating Git working-tree observation conforming to
 * `event.schema.json#/$defs/gitObservation`.
 *
 * `options.diffReads` is session state owned by the adapter: a Map from path to
 * the file content last shown to the model in a diff. A successful diff command
 * passes its output as `options.diffOutput` and adds to the Map. The diff counts
 * as read while every changed file still has the content recorded there.
 *
 * `git.problems` covers only added lines and untracked files. `options.sessionStartMs` turns on
 * the checks for focused tests and leftover copies, for files changed since then: an older file
 * can be the user's own.
 */
export function captureGitObservation(cwd, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const { diffReads, diffOutput = null, diffTruncated = false, sessionStartMs = Infinity } = options;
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
      // Work in a nested checkout belongs to that checkout, not to this change.
      if (xy === '??' && isNestedCheckout(root, path)) continue;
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
    git.problems = [];
    return { git, missing: null };
  }

  // Never issue a revision digest for a partial diff. Include raw bytes,
  // paths and modes so binary and untracked changes invalidate old evidence.
  const problems = [];
  try {
    if (!git.head_sha && changedFiles.length) throw new Error('Unborn HEAD');
    const patch = git.head_sha ? runGit(root, [
      '-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--binary',
      '--src-prefix=a/', '--dst-prefix=b/', 'HEAD', '--',
    ], timeoutMs) : '';
    if (patch.includes('\uFFFD')) throw new Error('Non-UTF8 diff');
    const hash = createHash('sha256').update(git.head_sha ?? '').update('\0').update(patch);
    let lines = patch ? patch.split('\n').length - 1 : 0;
    let remaining = MAX_OBSERVATION_BYTES;
    const untracked = new Set(untrackedFiles);
    const contents = new Map();
    let added;
    for (const path of [...changedFiles, ...untrackedFiles]) {
      const file = resolve(root, path);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat && !untracked.has(path)) { // tracked deletion
        contents.set(path, 'deleted');
        continue;
      }
      if (stat?.isSymbolicLink()) {
        contents.set(path, 'link:' + readlinkSync(file));
        if (untracked.has(path)) hash.update(JSON.stringify([path, 'link', readlinkSync(file)]));
        continue;
      }
      if (!stat?.isFile() || isPathOutsideCheckout(file, root) || stat.size > remaining) {
        throw new Error('Incomplete file observation');
      }
      remaining -= stat.size;
      const data = readFileSync(file);
      const body = data.toString('utf8');
      contents.set(path, `${stat.mode}:${createHash('sha256').update(data).digest('hex')}`);
      if (untracked.has(path)) {
        hash.update(JSON.stringify([path, stat.mode, data.length])).update(data);
        lines += body ? body.split(/\r?\n/).length : 0;
      }
      const adds = (re) => re.test(body) &&
        (untracked.has(path) || re.test((added ??= addedLinesByPath(patch)).get(path) ?? ''));
      if (adds(RE_CONFLICT_MARKER)) {
        problems.push(('Merge conflict marker found in ' + path).slice(0, 1000));
      }
      if (stat.ctimeMs < sessionStartMs) continue;
      if (RE_JS_FILE.test(path) && isTestFilePath(path) && adds(RE_FOCUSED_TEST)) {
        problems.push(('Focused test that keeps the other tests from running in ' + path).slice(0, 1000));
      }
      if (untracked.has(path) && RE_LEFTOVER_COPY.test(path) && existsSync(file.replace(RE_LEFTOVER_COPY, ''))) {
        problems.push(('Leftover copy or rejected patch ' + path).slice(0, 1000));
      }
    }

    git.diff_lines = lines;
    git.diff_sha256 = 'sha256:' + hash.digest('hex');
    if (diffReads && diffOutput !== null) {
      // Git never prints untracked files, so reading the diff covers the new files
      // present at that moment. Repeating a diff the host cut short shows no more of it.
      const shown = pathsShownInDiff(patch, diffOutput);
      for (const [path, content] of contents) {
        if (diffTruncated || untracked.has(path) || shown(path)) diffReads.set(path, content);
      }
    }
    if (diffReads && [...contents].every(([path, content]) => diffReads.get(path) === content)) {
      git.diff_read_sha256 = git.diff_sha256;
    }
    git.problems = problems;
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

export function readSmallFileInsideCheckout(root, targetPath, maxBytes = MAX_SMALL_CONFIG_BYTES) {
  // Git and project metadata supply literal paths, including names such as @app.
  const res = resolveInsideCheckout(root, targetPath, { literal: true });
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
 * The version of the `node` that the project's commands run, or null without one. A host that ships as one program
 * brings its own runtime, whose version says nothing about the project.
 */
export function projectNodeVersion(cwd, { execPath = process.execPath, version = process.version } = {}) {
  if (/^node(?:\.exe)?$/i.test(basename(execPath))) return version;
  try {
    const out = execFileSync('node', ['--version'], {
      cwd, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    }).trim();
    return /^v\d+\.\d+\.\d+\S{0,40}$/.test(out) ? out : null;
  } catch {
    return null;
  }
}

/** The `facts` of a start event: the runtime, the Git state, the project's checks, and hub topology. */
export function startFacts(cwd, git, disabledRules = []) {
  const node = projectNodeVersion(cwd);
  const state = [...(node ? [`node ${node}`] : []), ...(git?.branch ? [`git ${git.dirty ? 'dirty' : 'clean'} on ${git.branch}`] : [])].join('; ');
  const checks = describeChecks(cwd, readSmallFileInsideCheckout, { maxBytes: MAX_START_FACTS_BYTES - Buffer.byteLength(state) - 1 });
  const topology = isGuardEnabled('hub-topology', { disabledRules })
    ? buildHubTopologySummary(cwd, { maxBytes: 420 })
    : '';
  return [state, checks, topology].filter(Boolean).join('\n');
}

/**
 * Blank out what tsconfig.json and many other config files accept but JSON does not: a byte
 * order mark, `//` and `/* ... *\/` comments, and trailing commas. Positions do not move.
 */
function jsoncToJson(source) {
  const raw = source.replace(/^\uFEFF/, ' ');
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
      while (i < raw.length && raw[i] !== '\n' && raw[i] !== '\r') {
        out += ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      const close = raw.indexOf('*/', i + 2);
      if (close === -1) throw new SyntaxError(`Unterminated block comment at position ${i}`);
      const end = close + 2;
      out += raw.slice(i, end).replace(/[^\n]/g, ' ');
      i = end;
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
      let previous = j - 1;
      while (previous >= 0 && /\s/.test(out[previous])) previous--;
      if ((out[k] === '}' || out[k] === ']') && previous >= 0 && !'[{,'.includes(out[previous])) {
        cleaned += ' ';
        continue;
      }
    }
    cleaned += ch;
  }
  return cleaned;
}

function parseJsonc(raw) {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(jsoncToJson(raw));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Parse fields for a `.json` file excerpt. Whether a tool accepts comments, trailing commas or a
 * byte order mark depends on the tool, not the file name. A file that is complete apart from those
 * gets no result, so it is never reported as truncated.
 */
export function checkJson(text) {
  try {
    JSON.parse(text);
    return { parse_ok: true };
  } catch {
    try {
      JSON.parse(jsoncToJson(text));
      return {};
    } catch (err) {
      return { parse_ok: false, parse_error: String(err?.message ?? err).slice(0, 2000) };
    }
  }
}

/**
 * File excerpt with only the parse fields for a source file after a successful `write` or `edit`,
 * or null when there is no reliable answer. `written` is the content a `write` was given: the file
 * can differ when a formatter or another process changed it since.
 */
export function captureSourceEnd(cwd, path, written) {
  if (!sourceLanguage(path)) return null;
  const resolved = resolveInsideCheckout(cwd, path);
  if (!resolved.ok) return null;
  const file = readSmallFileInsideCheckout(cwd, resolved.relPath);
  if (!file || (written !== undefined && file.text !== written)) return null;
  const parsed = checkSourceEnd(path, file.text);
  return parsed && { path, content: '', truncated: true, content_sha256: sha256Prefixed(file.text), ...parsed };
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

function readNearestPackageJson(root, startDirAbs, timing, installManager = null) {
  let nearest = null;
  let current = resolveInsideCheckout(root, startDirAbs).absPath ?? root;
  const rootReal = canonicalPath(root);
  while (true) {
    // pnpm installs across projects listed outside the package manifest.
    if (installManager === 'pnpm' && existsSync(join(current, 'pnpm-workspace.yaml'))) {
      timing.exempt = true;
      return nearest;
    }
    const pkgPath = join(current, 'package.json');
    const file = readSmallFileInsideCheckout(rootReal, pkgPath);
    if (file) {
      try {
        const parsed = JSON.parse(file.text);
        if (parsed && typeof parsed === 'object') {
          nearest ??= { ...file, parsed };
          if (!installManager) return nearest;
          // An install from a workspace can also run the root package's hooks.
          if (parsed.workspaces) {
            if (timing.workspaceManifests) {
              // A package can itself declare workspaces and still belong to
              // another workspace that provides the requested executable.
              if (parsed !== nearest.parsed) timing.workspaceManifests.push(parsed);
            } else {
              timing.exempt = true;
              return nearest;
            }
          }
        } else if (timing) {
          timing.exempt = true;
          return null;
        }
      } catch {
        if (timing) timing.exempt = true;
        return { ...file, parsed: null };
      }
    }
    // An unreadable manifest still shadows its parent. A bounded read can
    // fail for size, permissions or a link that leaves the checkout.
    if (timing && !file) {
      try {
        if (lstatSync(pkgPath, { throwIfNoEntry: false })) timing.exempt = true;
      } catch {
        timing.exempt = true;
      }
      if (timing.exempt) return null;
    }
    if (current === rootReal || current === dirname(current)) break;
    const parent = dirname(current);
    if (outside(relative(rootReal, parent))) break;
    current = parent;
  }
  return nearest;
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

function listWorkspaceFilesBounded(root, timeoutMs = DEFAULT_GIT_TIMEOUT_MS, { ignoreDirs = null } = {}) {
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
  while (queue.length > 0 && files.length < MAX_INPUT_FILES * 2) {
    const { dir, depth } = queue.shift();
    if (depth > 20) return null;
    let dirents;
    try {
      dirents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const d of dirents) {
      if (files.length + queue.length >= MAX_INPUT_FILES * 2) return null;
      if (d.name === '.git' || d.name === 'node_modules' || d.name === '_build' || ignoreDirs?.has(d.name)) continue;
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
  const listed = typeof cwd === 'string' && cwd && existsSync(cwd)
    ? listWorkspaceFilesBounded(cwd, options.timeoutMs)
    : undefined;
  return digestTsInputs(listed, options.force);
}

function digestTsInputs(listed, force) {
  const empty = {
    hasTsInputs: false,
    digest: null,
    files: [],
    tsconfigFiles: [],
    packageJsonFiles: [],
    outDirs: [],
    missing: null,
  };
  if (listed === undefined) return empty;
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
  if (!hasTsInputs && !force) return empty;
  if (tsconfigSet.size + packageJsonSet.size > MAX_INPUT_FILES) {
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

  const inputs = hashInputFiles(root, candidateFiles, 'ts');
  if (inputs.missing) return { ...empty, hasTsInputs: true, missing: inputs.missing };
  return {
    hasTsInputs: true,
    ...inputs,
    tsconfigFiles: existingTsconfigs.sort(),
    packageJsonFiles: [...packageJsonSet].filter((r) => existsSync(join(root, r))).sort(),
    outDirs,
    missing: null,
  };
}

const RE_TYPE_CHECKER = /typescript|\btsc\b|tsgo|type-?s?-?check|check-?types/i;
const RE_TASK_FILE = /^(?:package\.json|makefile|justfile|taskfile\.ya?ml|turbo\.json|nx\.json|project\.json)$/i;
const RE_OTHER_TYPE_CHECK = /^(?:deno\.jsonc?|\.pnp\.c?js)$/i;

/**
 * True unless nothing shows how to check types here: no task file names a checker, and no compiler
 * is installed in a parent `node_modules` or on PATH. When unsure, answer true so that the check stays on.
 */
function hasTypeChecker(cwd, listed) {
  for (const rel of listed.files) {
    const base = posix.basename(rel);
    if (RE_OTHER_TYPE_CHECK.test(base)) return true;
    if (!RE_TASK_FILE.test(base) || hasIgnoredSegment(rel)) continue;
    const path = join(listed.root, rel);
    const file = readSmallFileInsideCheckout(listed.root, path);
    if (!file) {
      // Deleted paths can remain in the Git index. Keep the check for unsafe or unreadable files.
      try {
        if (!lstatSync(path, { throwIfNoEntry: false })) continue;
      } catch { /* Cannot determine whether a checker is configured. */ }
      return true;
    }
    if (base.toLowerCase() !== 'package.json') {
      if (RE_TYPE_CHECKER.test(file.text)) return true;
      continue;
    }
    const pkg = parseJsonc(file.text);
    if (!pkg) return true;
    if (Object.entries(pkg.scripts ?? {}).some(([name, command]) =>
      typeof command === 'string' && RE_TYPE_CHECKER.test(name + ' ' + command))) return true;
    for (const deps of [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies, pkg.optionalDependencies]) {
      if (deps?.typescript || deps?.['@typescript/native-preview'] || deps?.['vue-tsc']) return true;
    }
  }
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (['typescript', '.bin/tsc'].some(name => existsSync(join(dir, 'node_modules', name)))) return true;
    if (dir === dirname(dir)) break;
  }
  return programExists('tsc');
}

/** Whether one of these folders holds the program. Without folders, looks on PATH. */
function programExists(program, folders = (process.env.PATH ?? '').split(delimiter)) {
  return folders.some(folder => folder && ['', '.exe', '.cmd', '.bat'].some(end => existsSync(resolve(folder, program + end))));
}

export function computeElixirInputDigest(cwd, options = {}) {
  const listed = typeof cwd === 'string' && cwd && existsSync(cwd)
    ? listWorkspaceFilesBounded(cwd, options.timeoutMs, { ignoreDirs: new Set(['deps']) })
    : undefined;
  return digestElixirInputs(listed);
}

function digestElixirInputs(listed) {
  return digestInputs(listed, 'elixir',
    rel => !/(?:^|\/)(?:_build|deps)\//.test(rel) && matchesAnyGlob(rel, ELIXIR_INPUT_GLOBS), 'elixir');
}

function digestInputs(listed, prefix, isInput, tool, baseline) {
  if (listed === undefined) return { digest: null, files: [], missing: null };
  if (!listed) return { missing: `${prefix}_input_digest_incomplete` };
  const paths = listed.files.map(rel => rel.replace(/\\/g, '/')).filter(rel => rel && !hasIgnoredSegment(rel));
  const scope = tool && projectScope(tool, paths, isInput,
    path => existsSync(join(listed.root, path)),
    path => readSmallFileInsideCheckout(listed.root, path, 64 * 1024)?.text, baseline);
  if (scope?.incomplete) return { missing: `${prefix}_input_digest_too_many_projects` };
  const inputs = paths.filter(rel => isInput(rel) &&
    (!scope || scope.owner(rel) || (tool === 'go' && posix.basename(rel) === 'go.work')));
  if (scope?.supporting) inputs.push(...scope.supporting);
  const result = hashInputFiles(canonicalPath(listed.root), inputs, prefix, scope && projectSnapshot(scope));
  if (scope?.launchers) result.launchers = scope.launchers;
  return result;
}

// ---------------- File Checks (`files_edited` with `command_passed_for_head`) ----------------

/**
 * Digest the files of each file check that has a command in `command`, before that command runs.
 * Returns a map from the check's prefix to its digest, or null when no check accepts the command.
 */
export function digestBeforeFileCheck(cwd, checks, command) {
  const started = checks.filter(check => findFileCheck(check, command, cwd).found.length > 0);
  if (!started.length) return null;
  const listed = listWorkspaceFilesBounded(cwd);
  return new Map(started.map(({ prefix, isInput, tool, projects }) =>
    [prefix, digestInputs(listed, prefix, isInput, tool, projects?.baseline).digest]));
}

// Inspect tool arguments after the launcher. In particular, Python's -m
// starts a module, while pytest's -m selects tests. Only cluster switches
// without values so report options such as pytest -rsm stay eligible.
const PYTEST_PARTIAL = /^(?:@|-[lqsvx]*[hVkm]|--(?:cache-show|funcargs|collectonly|setuponly|setupplan|pyargs)(?:=|$))/;
const MYPY_PARTIAL = /^(?:@|-v*[hVcm]|--(?:command|shadow-file)(?:=|$))/;

// With --install-types, mypy can exit successfully after consulting only its
// stub cache. Option values such as the path after --config-file are not targets.
const MYPY_VALUE_OPTIONS = new Set([
  '--config-file', '--cache-dir', '--python-version', '--python-executable', '--platform',
  '--always-true', '--always-false', '--exclude', '--untyped-calls-exclude', '--deprecated-calls-exclude',
  '--enable-error-code', '--disable-error-code', '--enable-incomplete-feature', '--follow-imports',
  '--custom-typing-module', '--custom-typeshed-dir', '--junit-xml', '--find-occurrences',
  '-O', '--output', '-n', '--num-workers',
]);
function hasMypyTarget(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (MYPY_VALUE_OPTIONS.has(arg) || /^--[a-z-]+-report$/.test(arg)) i++;
    else if (!arg.startsWith('-') || /^(?:-v*p|--package=).+/.test(arg)) return true;
  }
  return false;
}

/** The parts of a shell command that a file check accepts, and the number of commands in total. */
function findFileCheck({ accepts, directory, projectFiles, projects, tool }, command, cwd, { finished = false } = {}) {
  const segments = parseShellCommand(command, cwd)?.segments ?? [];
  if (tool === 'flutter' && !flutterCommand(segments, command)) return { found: [] };
  const commands = segments.filter(({ tokens }) => tokens[0] !== 'set');
  // A variable can hold an option such as `--no-run`.
  const accepted = new Set(commands.filter(({ tokens, expands }) => {
    if (expands) return false;
    const words = tokens.slice(tokens.findIndex(token => !RE_ENV_ASSIGN.test(token)));
    // These options can point outside the command's apparent project.
    if (tool === 'go' && words.some(word => /^-C(?:=|$)/.test(word))) return false;
    if (tool === 'mypy' && words.slice(1).some(word => /(?:^|=)(?:\/|[a-z]:[/\\])|(?:^|[/\\=])\.\.(?:[/\\]|$)/i.test(word))) return false;
    const spellings = [words];
    // A pattern for `pytest` accepts every launcher that runs it for the project in this folder.
    const pytest = pytestInvocation(words);
    if (tool === 'pytest' && pytest?.args.some(arg => PYTEST_PARTIAL.test(arg))) return false;
    if (pytest && !pytest.project.length) spellings.push(['pytest', ...pytest.args]);
    // An option may consume "mypy" as its value or select a different project.
    const uvOptions = words[0] === 'uv' && words[1] === 'run' && words[2]?.startsWith('--');
    if (tool === 'mypy' || uvOptions) {
      const mypy = pythonToolInvocation(words, 'mypy');
      if (tool === 'mypy' && mypy) {
        const { args } = mypy;
        if (args.some(arg => MYPY_PARTIAL.test(arg)) ||
            (args.includes('--install-types') && !hasMypyTarget(args))) return false;
      }
      if (uvOptions && mypy && !mypy.project.length) spellings.push(['uv', 'run', 'mypy', ...mypy.args]);
    }
    return accepts(spellings);
  }));
  if (!accepted.size) return { found: [] };
  const root = canonicalPath(checkoutRoot(cwd));
  // Relative to the repository root. Null when a `cd` leaves the repository or cannot be followed.
  let folder = resolveInsideCheckout(root, canonicalPath(cwd), { literal: true }).relPath;
  const found = commands.filter((segment) => {
    const { tokens, expands, dynamicPath } = segment;
    if (['cd', 'pushd', 'popd'].includes(tokens[0])) {
      const target = folder !== null && tokens[0] === 'cd' && tokens.length === 2 && !expands && !dynamicPath &&
        resolveInsideCheckout(root, resolve(root, folder, tokens[1]));
      folder = target?.ok && existsSync(target.absPath) ? target.relPath : null;
      return false;
    }
    segment.folder = folder;
    return folder !== null && (directory ?? folder) === folder && accepted.has(segment) &&
      (tool !== 'flutter' || !finished || projects.launchers?.get(folder) === tokens[0]) &&
      (!finished || (!projects?.removed && (!projects?.required?.size || projects.required.has(folder)))) &&
      // The command itself can write the file, as Cargo does with `Cargo.lock`.
      (!finished || !projectFiles || projectFiles.some(name => existsSync(join(root, folder, name))));
  });
  return { found, onlyChecks: commands.filter(({ tokens }) => tokens[0] !== 'cd').length === found.length };
}

// Output of a command that could not start its tool.
const RE_TOOL_MISSING = /^(?:\S*python[\d.]*(?:\.exe)?: No module named \S+|error: no such command: .+|error: Failed to spawn: .+|Command not found: .+)$/m;
const RE_NO_TESTS = /^(?:=+ )?no tests ran in /m; // pytest, with exit code 5

const RUNS_ANOTHER = new Set(['npm', 'pnpm', 'yarn', 'bun', 'npx', 'uv', 'poetry', 'pdm', 'pipenv', 'python', 'python3', 'make', 'run', 'exec']);
const RE_BUILD_OR_LINT = /^(?:(?:build|lint|typecheck|type-check|format)(?:$|[:_-])|(?:tsc|vue-tsc|eslint|biome|prettier|mypy|pyright|ruff|flake8|pylint|black)$)/;
const CARGO_BUILDS = new Set(['build', 'b', 'check', 'c', 'clippy', 'doc', 'fmt']);
// Options without a value. After another option, a word can be its value instead of a test name.
const RE_CARGO_FLAG = /^(?:--|-[qrv]+|--(?:quiet|release|verbose|workspace|all|all-targets|all-features|no-default-features|locked|offline|frozen|no-fail-fast|exact|nocapture|no-capture|show-output|include-ignored))$/;

/**
 * How much of the tests a command runs: `none` for a build or lint, `some` for a selection by name,
 * otherwise `all`. When unsure, answer `all`: a missed selection does less harm than holding a full run.
 */
function testScope(tokens) {
  const words = tokens.slice(tokens.findIndex(token => !RE_ENV_ASSIGN.test(token)));
  const tool = posix.basename(words[0]);
  const args = words.slice(1);
  const has = pattern => args.some(arg => pattern.test(arg));
  if (tool === 'go') {
    if (/^(?:build|vet)$/.test(args[0]) || has(/^--?(?:list(?:=|$)|c$)/)) return 'none';
    return has(/^--?(?:test\.)?(?:run|skip)(?:=|$)/) ? 'some' : 'all';
  }
  if (tool === 'cargo') {
    if (CARGO_BUILDS.has(args[0]) || has(/^--no-run$/)) return 'none';
    const start = { test: 1, t: 1, nextest: 2 }[args[0]];
    const named = start && args.some((arg, i) => i >= start && !arg.startsWith('-') &&
      (i === start || !args[i - 1].startsWith('-') || RE_CARGO_FLAG.test(args[i - 1])));
    return named || has(/^(?:-E|--(?:skip|ignored|filterset|filter-expr|partition)(?:=.*)?$)/) ? 'some' : 'all';
  }
  const name = words.map(word => posix.basename(word)).find(word => !word.startsWith('-') && !RUNS_ANOTHER.has(word));
  return RE_BUILD_OR_LINT.test(name) && !words.some(word => word.includes('test')) ? 'none' : 'all';
}

/** What a finished command shows about a file check: `passed`, `failed` or `cannotRun`, and which tests ran. */
function fileCheckOutcome(check, { command, cwd, isError, exitCode, outputText, testRuns }) {
  const { found, onlyChecks } = findFileCheck(check, command, cwd, { finished: true });
  if (!found.length || (!Number.isSafeInteger(exitCode) && !isError)) return {};
  const succeeded = !isError && exitCode === 0;
  const analysis = analyzeVerificationCommand(command, { cwd });
  // With a pipe or `;` the exit code belongs to another command. A test runner's own totals can still tell.
  const run = testRuns.findLast(item => item.command === command.trim());
  const suite = run?.passed && found.some(({ masked }) => masked) && analysis?.summaryCheck;
  const passing = found.filter(({ raw, masked }) => (succeeded && !masked) || (suite && raw === suite.raw));
  if (check.tool === 'flutter' && passing.length && !flutterProof(passing[0].tokens, outputText)) return {};
  if (passing.length) return { passing };
  if (!onlyChecks) return {};
  const [{ raw, tokens, masked, timeLimited }] = found;
  const program = tokens.find(token => !RE_ENV_ASSIGN.test(token));
  if (check.tool === 'flutter' && tokens.includes('test') && flutterEmptySuite(outputText)) return {};
  const missing = check.tool === 'flutter'
    ? flutterLauncherMissing(program, exitCode, outputText)
    : (exitCode === 127 && !masked) || RE_TOOL_MISSING.test(outputText) || (exitCode === 5 && RE_NO_TESTS.test(outputText)) ||
      outputText.split('\n').some(line => line.trimEnd().endsWith(` ${program}: command not found`));
  if (found.length === 1 && missing) return { cannotRun: raw.slice(0, 200), folder: found[0].folder };
  // `timeout` exits with 124 or more when it stops the command.
  return {
    failed: run?.passed === false || (!succeeded && !masked && !(timeLimited && (exitCode ?? 124) >= 124)),
    attempted: found,
  };
}

function unresolvedFailure(check, key) {
  return check.shared.failedTestDigests.has(key) || check.shared.failedAnalyses?.has(key) ||
    check.restoredFailures?.has(sha256Prefixed(key));
}

// Save transitions as fixed-size hashes of the input digest and optional
// owner. Even a long path fits without adding project names to the event.
// One command chain can affect at most the 200 owners in a bounded scan.
function recordTestOutcome(check, facts, key, scope, failed) {
  if (failed && scope !== 'none' && !unresolvedFailure(check, key)) {
    check.shared.failedTestDigests.add(key);
    (facts[`${check.prefix}_failed_tests`] ??= []).push(sha256Prefixed(key));
  } else if (!failed && scope === 'all' && unresolvedFailure(check, key)) {
    const id = sha256Prefixed(key);
    check.shared.failedTestDigests.delete(key);
    check.restoredFailures?.delete(id);
    (facts[`${check.prefix}_cleared_tests`] ??= []).push(id);
  }
}

// Programs that run another one, each with the file that shows that the project uses it for this.
const LAUNCHERS = new Map(Object.entries({
  uv: 'uv.lock', poetry: 'poetry.lock', pdm: 'pdm.lock', pipenv: 'Pipfile.lock', tox: 'tox.ini', make: null, python: null, python3: null,
}));

/**
 * Why nothing here can run a file check, or null: none of its programs is on PATH or in the
 * repository, or the only attempts could not start. When unsure, answer null so that the check stays on.
 */
function fileCheckMissing(check, cwd, root) {
  const { canRun, cannotRun } = check.shared;
  const { required, passed, unavailable } = check.projects;
  if (required?.size && unavailable.size && [...required].every(dir => passed.has(dir) || unavailable.has(dir))) {
    return `no usable command for this check: \`${unavailable.values().next().value}\` could not start or found no tests`;
  }
  if (check.tool === 'flutter') {
    const pending = [...(required ?? [])].filter(dir => !passed.has(dir) && !unavailable.has(dir));
    // PATH availability cannot turn a known failure into an unknown result.
    if (pending.some(dir => unresolvedFailure(check, check.projects.digest + ':' + dir))) return null;
    const launchers = new Set(pending.map(dir => check.projects.launchers.get(dir)));
    if (pending.length && ![...launchers].some(program => programExists(program))) {
      return `no installed Flutter launcher for the remaining packages (${[...launchers].join(', ')})`;
    }
    return null;
  }
  if (canRun || !check.patterns.length) return null;
  if (check.restoredFailures?.size) {
    if (!required?.size && check.lastDigest && unresolvedFailure(check, check.lastDigest)) return null;
    for (const dir of required ?? []) {
      if (unresolvedFailure(check, check.projects.digest + ':' + dir)) return null;
    }
  }
  // Before the first edit a missing command may have come from any sibling.
  if (cannotRun && !required?.size) return `no usable command for this check: \`${cannotRun}\` could not start or found no tests`;
  const folders = [cwd, root, join(root, check.directory ?? '')];
  for (const dir of check.projects.required ?? []) folders.push(join(root, dir));
  const exists = program => program.includes('*') || programExists(program, program.includes('/') ? folders : undefined);
  const programs = [...new Set(check.patterns.map(pattern => pattern.split(' ')[0]))];
  // An installed `python3` or `uv` does not show that the tool it would run is installed too.
  const tools = programs.filter(program => !LAUNCHERS.has(posix.basename(program)));
  if ((tools.length ? tools : programs).some(exists)) return null;
  if (programs.some(program => LAUNCHERS.get(program) && exists(program) &&
    folders.some(folder => existsSync(join(folder, LAUNCHERS.get(program)))))) return null;
  const names = new Set((tools.length ? tools : programs).map(program => posix.basename(program)));
  return `no installed command for this check (${[...names].join(', ')})`;
}

// A literal change to a Mix project inside this checkout followed by a
// recognized check. Keep wrappers, pipes and status handling in mixCheckCommand.
function mixFolder(command, cwd) {
  if (mixCheckCommand(command, cwd)) return cwd ? resolveInsideCheckout(checkoutRoot(cwd), cwd).relPath : '.';
  const cd = cwd && /^cd ([\w.\/-]+) && (.+)$/.exec(command?.trim());
  if (!cd) return null;
  const target = resolveInsideCheckout(checkoutRoot(cwd), resolve(cwd, cd[1]));
  return target.ok && existsSync(join(target.absPath, 'mix.exs')) && mixCheckCommand(cd[2], target.absPath)
    ? target.relPath : null;
}

export function isMixCheck(command, cwd) {
  return mixFolder(command, cwd) !== null;
}

function hashInputFiles(root, candidateFiles, stack, projects) {
  const sorted = [...candidateFiles].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (sorted.length > MAX_INPUT_FILES) {
    return { missing: `${stack}_input_digest_too_many_files` };
  }

  const hash = createHash('sha256');
  const existingFiles = [];
  let remaining = MAX_OBSERVATION_BYTES;

  for (const rel of sorted) {
    const inside = resolveInsideCheckout(root, join(root, rel));
    if (!inside.ok) return { missing: `${stack}_input_digest_unreadable` };
    let stat;
    try {
      stat = lstatSync(inside.absPath, { throwIfNoEntry: false });
    } catch {
      return { missing: `${stack}_input_digest_unreadable` };
    }
    if (!stat) {
      // File was deleted from working tree: omitting it from hash changes the digest
      // deterministically (matching staged deletions as well).
      continue;
    }
    if (stat.isSymbolicLink()) {
      try {
        const link = JSON.stringify([rel, 'link', readlinkSync(inside.absPath)]);
        hash.update(link).update('\0');
        projects?.add(rel, link, '\0');
        existingFiles.push(rel);
      } catch {
        return { missing: `${stack}_input_digest_unreadable` };
      }
      continue;
    }
    if (!stat.isFile()) continue;
    if (stat.size > remaining) {
      return { missing: `${stack}_input_digest_too_large` };
    }
    remaining -= stat.size;
    try {
      const data = readFileSync(inside.absPath);
      const header = JSON.stringify([rel, data.length]);
      hash.update(header).update('\0').update(data).update('\0');
      projects?.add(rel, header, '\0', data, '\0');
      existingFiles.push(rel);
    } catch {
      return { missing: `${stack}_input_digest_unreadable` };
    }
  }

  const snapshot = projects?.finish();
  if (snapshot && (snapshot.size > 1 || !snapshot.has('.'))) {
    // Moving a project boundary can change which check is needed without
    // changing a single source byte (for example, adding pytest.ini).
    hash.update(JSON.stringify([...snapshot].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
  }
  return { digest: `sha256:${hash.digest('hex')}`, files: existingFiles, ...(snapshot && { projects: snapshot }) };
}

// ---------------- Command Classification ----------------

function parseTscInvocation(args, segCwd, rawText) {
  let buildMode = false;
  let variableOption = false;
  const projectArgs = [];
  const explicitFiles = [];
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    // --project is a scalar. Only positional build targets accumulate.
    if (/^--?p(?:roject)?$/i.test(tok)) {
      if (args[i + 1]) projectArgs[0] = args[++i];
      continue;
    }
    if (tok.startsWith('--project=')) {
      projectArgs[0] = tok.slice('--project='.length);
      continue;
    }
    if (RE_TS_VALUE_FLAG.test(tok)) {
      // A list ends before a following option, even when it has no entries.
      const list = /^--?(?:types|typeRoots|lib|moduleSuffixes|customConditions|excludeDirectories|excludeFiles)$/i.test(tok);
      if (!list || !args[i + 1]?.trimStart().startsWith('-')) {
        i += 1;
        if (args[i]?.includes('$')) variableOption = true;
      }
      continue;
    }
    // Unconsumed @arguments are response files. Their options are unknown.
    if (tok.startsWith('@') || RE_TS_NON_CHECK_FLAG.test(tok) || (buildMode && /^--?d$/i.test(tok))) {
      return { kind: 'non_check_ts', raw: rawText };
    }
    if (RE_TS_BUILD_FLAG.test(tok)) {
      buildMode = true;
      continue;
    }
    // Boolean options can take an explicit value before any positional inputs.
    // TypeScript can resolve a positional input even without an extension.
    if (tok.startsWith('-')) {
      if (/^(?:true|false|null)$/.test(args[i + 1])) i += 1;
      continue;
    }
    if (buildMode) projectArgs.push(tok);
    else explicitFiles.push(tok);
  }
  return {
    kind: 'ts_typecheck',
    segCwd,
    projectArgs,
    buildMode,
    variableOption,
    explicitFiles,
    raw: rawText,
  };
}

// Script bodies such as `c8 node --test` or `cross-env CI=1 jest`.
function isWrappedTestRunner(segments) {
  return segments?.length === 1 && filtersKeepEnd(segments[0].filters) &&
    segments[0].tokens.some((t) => t === '--test' || DIRECT_TEST_RUNNERS.has(basename(t)));
}

// `cmd` is also a common folder name, so it needs an option such as `/c`.
function isWindowsShell(words, index) {
  const name = basename(withoutToolExtension(words[index])).toLowerCase();
  return name === 'pwsh' || name === 'powershell' || (name === 'cmd' && Boolean(words[index + 1]?.startsWith('/')));
}

// npm ends option parsing at two or more dashes, even after a missing value.
const RE_NPM_SEPARATOR = /^-{2,}$/;

// npm exec tries the package's own executables before node_modules/.bin.
function declaresBin(pkg, name) {
  if (!pkg?.bin) return false;
  const names = typeof pkg.bin === 'string' ? [pkg.name] :
    Array.isArray(pkg.bin) ? pkg.bin : Object.keys(pkg.bin);
  return names.some(key => typeof key === 'string' &&
    posix.basename(posix.normalize(key.replace(/[\\:]/g, '/'))) === name);
}

function classifyDirectCommandTokens(tokens, segCwd, repoRoot, rawText, depth = 0, timing, syntax) {
  let idx = 0;
  while (idx < tokens.length && RE_ENV_ASSIGN.test(tokens[idx])) idx += 1;
  // The singular setting names a workspace, even if its name is "false".
  const workspaceIndex = tokens.findIndex(token => {
    const match = /^npm_config_workspace(s?)=(.+)$/i.exec(token);
    return match && (!match[1] || match[2] !== 'false');
  });
  const workspaceSelected = workspaceIndex >= 0 && workspaceIndex < idx;
  if (timing && workspaceIndex >= 0) timing.workspaceSelected = true;
  // Inspect commands inside shell guards without using the guard's exit
  // status as proof that the command ran.
  if (timing && SHELL_PREFIXES.has(tokens[idx])) {
    while (SHELL_PREFIXES.has(tokens[idx])) idx += 1;
    const inner = unwrapCommand(tokens.slice(idx));
    timing.exempt ||= inner.timeLimited;
    return classifyDirectCommandTokens(inner.tokens, segCwd, repoRoot, rawText, depth, timing);
  }
  const invocation = tokens.slice(idx);
  if (!invocation.length) return { kind: 'other', raw: rawText };
  let rest = invocation;
  let omittedScriptArgs = 0;
  let firstExpansion = syntax?.expansionTail ? invocation.length - syntax.expansionTail : Infinity;
  let firstWordExpansion = syntax?.wordExpansionTail ? invocation.length - syntax.wordExpansionTail : Infinity;

  const head = rest[0];
  const headBase = basename(head).toLowerCase();
  if (timing && headBase === 'corepack') {
    const manager = /^(npm|pnpm|yarn)(?:@.+)?$/.exec(rest[1])?.[1];
    if (manager) {
      return classifyDirectCommandTokens([manager, ...rest.slice(2)], segCwd, repoRoot, rawText, depth, timing);
    }
  }
  if (timing && PACKAGE_RUNNERS.has(headBase)) {
    // Strip optional flags before deciding whether the separator precedes
    // a script name or introduces arguments for an already selected script.
    const separator = rest.indexOf('--');
    const keep = arg => !['--if-present', '--silent', '-s'].includes(arg);
    const args = (separator < 0 ? rest : rest.slice(0, separator)).filter(keep);
    // Keep the expansion index aligned when timing strips flags and the
    // separator. Forwarded words cannot change an earlier directory.
    const adjustedIndex = index => index > 0 && Number.isFinite(index)
      ? invocation.slice(0, index).filter((arg, i) => separator >= 0 && i >= separator ? i > separator : keep(arg)).length
      : index;
    firstExpansion = adjustedIndex(firstExpansion);
    firstWordExpansion = adjustedIndex(firstWordExpansion);
    rest = args;
    if (separator >= 0) {
      const run = args.findIndex(arg => ['run', 'run-script', 'rum', 'urn'].includes(arg));
      const namedScript = run >= 0 ? run + 1 < args.length :
        args.some(arg => ['test', 't', 'tst', 'start', 'stop', 'restart'].includes(arg));
      if (namedScript) omittedScriptArgs = invocation.length - separator - 1;
      else rest = args.concat(tokens.slice(idx + separator + 1));
    }
  }
  // Keep wrapper inspection separate from exit-code evidence. A timeout
  // left after unwrapping can have a duration supplied by the shell.
  if (timing && (/^g?timeout$/.test(headBase) || RE_MIGRATION.test(headBase))) timing.exempt = true;
  // Commands for `cmd` and PowerShell are not read. They may hide a migration or a background process.
  if (timing && isWindowsShell(invocation, 0)) timing.exempt = true;
  if (timing && headBase === 'env') {
    let i = 1;
    while (i < rest.length) {
      const opt = rest[i];
      if (opt === '-u' || opt === '--unset') i += 2;
      else if (/^(?:-i|--ignore-environment|--unset=.+|-u.+)$/.test(opt)) i += 1;
      else if (opt === '--') { i += 1; break; }
      else break;
    }
    if (i > 1 && rest[i] && !rest[i].startsWith('-')) {
      const { tokens: inner, timeLimited } = unwrapCommand(rest.slice(i));
      timing.exempt ||= timeLimited;
      return classifyDirectCommandTokens(inner, segCwd, repoRoot, rawText, depth, timing);
    }
  }
  // A launcher can forward a deadline or run another package's scripts.
  // Look at its arguments even when the outer command parsed successfully.
  if (timing) {
    const launcher = COMMAND_WRAPPERS.has(headBase);
    // Arguments after -- can be executable even when they are not runner options.
    for (let i = 1; i < invocation.length && !timing.exempt; i += 1) {
      // A test name such as "timeout" is data, even after a package separator.
      if (TEST_SELECTORS.has(invocation[i - 1]) &&
          (PACKAGE_RUNNERS.has(headBase) || DIRECT_TEST_RUNNERS.has(headBase) || headBase === 'node')) continue;
      const token = withoutToolExtension(invocation[i]);
      const bin = basename(token).toLowerCase();
      if (/^g?timeout$/.test(bin) && invocation[i + 1]) {
        // A positive duration is recognizable even behind a custom launcher.
        // Only use the normalized timeout name for timing. Windows timeout.exe
        // can be a delay utility, so its exit code proves no nested check ran.
        const nested = unwrapCommand([token, ...invocation.slice(i + 1)]);
        timing.exempt = nested.timeLimited || (launcher && nested.tokens[0] === token);
      }
      if ((launcher || depth > 0) && (PACKAGE_RUNNERS.has(bin) || /^(?:ba|da|z|k)?sh$/.test(bin) || isWindowsShell(invocation, i))) {
        timing.exempt = true;
      }
    }
    if (headBase === 'cross-env-shell') {
      const program = rest.slice(1).join(' ');
      if (depth >= MAX_SCRIPT_RESOLVE_DEPTH || !program) timing.exempt = true;
      else analyzeVerificationCommand(program, { cwd: segCwd, repoRoot, depth: depth + 1, timing });
    }
    const shell = /^(?:ba|da|z|k)?sh$/.test(headBase);
    const npmExec = headBase === 'npx' || (headBase === 'npm' && (rest.includes('exec') || rest.includes('x')));
    if (shell || npmExec) {
      const option = rest.findIndex(arg => shell
        ? /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)
        : /^(?:-c|--call)(?:=|$)/.test(arg));
      if (option > 0) {
        const flag = rest[option];
        const body = flag.includes('=') ? flag.slice(flag.indexOf('=') + 1) : rest[option + 1];
        if (depth >= MAX_SCRIPT_RESOLVE_DEPTH || !body) timing.exempt = true;
        else analyzeVerificationCommand(body, { cwd: segCwd, repoRoot, depth: depth + 1, timing });
      }
    }
  }
  if (PACKAGE_RUNNERS.has(headBase)) {
    if (timing) {
      timing.packageCommand = true;
      // These selectors can run a different package's scripts or several at once.
      if ((headBase === 'yarn' && rest.some(arg => /^workspaces?$/.test(arg))) ||
          (headBase === 'pnpm' && rest.some(arg =>
            /^(?:--recursive|-r|--dir|--workspace-root|-W|-F|recursive|r)(?:=|$)/.test(arg)))) {
        timing.exempt = true;
      }
    }
    const separator = rest.indexOf('--');
    // npx passes options after the executable to that program.
    const optionEnd = separator < 0 ? rest.length : separator;
    const npmArgs = headBase === 'npx' ? Math.min(optionEnd, npxCommandIndex(rest)) : optionEnd;
    // Usage mode can exit without a check. An explicit script shell can
    // replace the command entirely, including when selected by env.exe.
    // npm accepts unique abbreviations of usage starting at -usa.
    const uncertainNpm = (headBase === 'npm' || headBase === 'npx') && (
      tokens.slice(0, idx).some(arg => /^npm_config_script[-_]shell=.+/i.test(arg) ||
        (/^npm_config_usage=.+/i.test(arg) && arg.slice(arg.indexOf('=') + 1) !== 'false')) ||
      rest.slice(1, npmArgs).some(arg => /^-+(?:usa(?:ge?)?|versions|[vhH?]|help|script-shell|shell)(?:=|$)/.test(arg))
    );
    // npm splits attached values before parsing options. A value such as
    // --usage or -- can change whether the compiler runs or which flags it gets.
    const attachedOption = headBase === 'npm' && rest.slice(1, npmArgs).some(arg => /^-[^=]+=-/.test(arg));
    if (uncertainNpm || attachedOption || rest.some(arg => /^(?:--if-present|--dry-run|--help|-h|--version)(?:=|$)/.test(arg))) {
      if (timing) timing.exempt = true;
      return { kind: 'other', raw: rawText };
    }
    // Another package's script cannot be inspected here, so it proves only its exit code.
    const selectsWorkspace = rest.some((arg, i) => {
      if (headBase === 'npm' && /^(?:--workspaces|-ws)(?:=|$)/.test(arg)) {
        return npmOptionWidth(arg, rest[i + 1]) === 0;
      }
      return /^(?:--workspaces?|-ws?|--filter)(?:=|$)/.test(arg);
    });
    if (workspaceSelected || selectsWorkspace) {
      if (timing) timing.exempt = true;
      const scriptName = rest[1] === 'run' ? rest[2] : rest[1];
      return KNOWN_VERIFY_SCRIPTS.has(scriptName)
        ? { kind: 'test_run', raw: rawText, scriptName, summaryIsFinal: false }
        : { kind: 'other', raw: rawText };
    }
  }

  // The directory stack is private to the shell. Subsequent package paths
  // cannot be resolved from the checkout alone.
  if (headBase === 'pushd' || headBase === 'popd') return { kind: 'escaped', raw: rawText };
  if (head === 'cd') {
    if (rest.length !== 2 || rest[1].startsWith('-') ||
        (timing && !syntax && RE_DYNAMIC_TARGET.test(rest[1]))) {
      return { kind: 'escaped', raw: rawText };
    }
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
  const compiler = nodeCompilerIndex(rest);
  if (compiler > 0) return parseTscInvocation(rest.slice(compiler + 1), segCwd, rawText);

  // `npx` / `bunx`
  if (headBase === 'npx' || headBase === 'bunx') {
    const j = npxCommandIndex(rest);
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
    let trustLocalScript = true;
    // Skip flags like `--silent`, `--prefix`, `-s`; validate directory overrides stay inside checkout.
    while (subIdx < rest.length && rest[subIdx].startsWith('-')) {
      const flag = rest[subIdx];
      // pnpm flags can select other packages. Keep the exit status of a known
      // suite even when the local manifest cannot identify the compiler.
      if (headBase === 'pnpm' && flag !== '-C') {
        const literalWords = syntax ? firstWordExpansion - subIdx : 0;
        const width = pnpmLocalOptionWidth(flag, rest[subIdx + 1], literalWords);
        if (!width) {
          trustLocalScript = false;
          if (timing) timing.exempt = true;
        }
        subIdx += width || (['--dir', '-F', '--filter-prod', '--workspace-concurrency'].includes(flag) ? 2 : 1);
        continue;
      }
      let dirArg = null;
      const prefix = headBase === 'npm' && npmPrefixOption(flag, rest[subIdx + 1]);
      if (prefix) {
        if (!prefix.directory) {
          if (timing) timing.exempt = true;
          return { kind: 'other', raw: rawText };
        }
        dirArg = prefix.directory;
        subIdx += prefix.width;
      } else if (flag === '--prefix' || flag === '-C' || (headBase !== 'npm' && flag === '--cwd')) {
        dirArg = rest[subIdx + 1] ?? null;
        subIdx += 2;
      } else if (flag.startsWith('--prefix=')) {
        dirArg = flag.slice('--prefix='.length);
        subIdx += 1;
      } else if (headBase !== 'npm' && flag.startsWith('--cwd=')) {
        dirArg = flag.slice('--cwd='.length);
        subIdx += 1;
      } else if (headBase === 'npm') {
        // An early -- also ends npm parsing for options after the subcommand.
        // Do not infer a script or project from that unsupported argument order.
        const width = npmOptionWidth(flag, rest[subIdx + 1]);
        if (!width || (width === 2 && RE_NPM_SEPARATOR.test(rest[subIdx + 1]))) {
          if (timing) timing.exempt = true;
          return { kind: 'other', raw: rawText };
        }
        subIdx += width;
      } else if (timing && ['--loglevel', '--userconfig', '--registry', '--cache', '--config', '--store-dir'].includes(flag)) {
        subIdx += 2;
      } else {
        // Unknown options can consume the next word. Do not guess which
        // package script runs if that would look like a subcommand.
        if (timing && !flag.includes('=') && !/^(?:--|--verbose|-v|--offline|--ignore-scripts)$/.test(flag) &&
            !(headBase === 'bun' && /^(?:-e|--eval|-p|--print|-)$/.test(flag))) timing.exempt = true;
        subIdx += 1;
      }
      // npm can interpolate ${VAR} and expand ~/ even after shell quoting.
      // Other special characters can name a literal directory.
      if (dirArg !== null && (!dirArg || /\$\{|^~(?:[\\/]|$)/.test(dirArg) ||
          (RE_DYNAMIC_TARGET.test(dirArg) && (!syntax || firstExpansion < subIdx)))) {
        if (timing) timing.exempt = true;
        return { kind: 'escaped', raw: rawText };
      }
      if (dirArg && repoRoot && effectiveSegCwd) {
        // npm's last --prefix is relative to the original working directory.
        const nextDir = resolveInsideCheckout(repoRoot, resolve(headBase === 'npm' ? segCwd : effectiveSegCwd, dirArg));
        if (!nextDir.ok) return { kind: 'escaped', raw: rawText };
        effectiveSegCwd = nextDir.absPath;
      }
    }
    let sub = rest[subIdx] ?? (timing && headBase === 'yarn' ? 'install' : null);
    if (timing && headBase === 'npm' && sub) sub = npmTimingCommand(sub);
    if (!sub) return { kind: 'other', raw: rawText };

    // `npm exec -- tsc ...` / `pnpm exec tsc ...` / `yarn exec tsc ...`
    if (trustLocalScript && headBase !== 'bun' && (sub === 'exec' || (headBase === 'npm' && sub === 'x'))) {
      let execArgs = rest.slice(subIdx + 1);
      let execCwd = effectiveSegCwd;
      let skipImplicitWorkspace = false;
      if (headBase === 'npm') {
        // Parse the original argv, including the subcommand. A prefix directory
        // may itself be named exec, and timing normalization removes `--`.
        const parsed = parseNpmArgs(invocation.slice(1), { includeSubcommand: true });
        execArgs = parsed?.forwarded[0] === sub ? parsed.forwarded.slice(1) : [];
        skipImplicitWorkspace = parsed?.skipImplicitWorkspace;
        execCwd = segCwd;
      }
      // npm can replace a package spec such as @scope/tsc with its manifest's binary.
      const bin = headBase === 'npm' ? execArgs[0] : basename(execArgs[0] ?? '').toLowerCase();
      if (TS_COMPILER_BINS.has(bin)) {
        if (headBase === 'npm' && repoRoot && segCwd) {
          // npm exec normally uses the caller's directory, but an implicit workspace
          // can move it to the package root. A nested tsconfig would then be wrong.
          for (const dir of new Set([segCwd, effectiveSegCwd])) {
            const scan = { workspaceManifests: [] };
            const pkg = readNearestPackageJson(repoRoot, dir, scan, 'npm');
            if (scan.exempt || (!skipImplicitWorkspace && scan.workspaceManifests.length &&
                (!pkg?.parsed || dirname(pkg.absPath) !== dir))) {
              return { kind: 'other', raw: rawText };
            }
            if (dir === effectiveSegCwd &&
                (declaresBin(pkg?.parsed, bin) || scan.workspaceManifests.some(manifest => declaresBin(manifest, bin)))) {
              return { kind: 'other', raw: rawText };
            }
          }
        }
        return parseTscInvocation(execArgs.slice(1), execCwd, rawText);
      }
      if (NON_CHECK_TS_BINS.has(bin)) return { kind: 'non_check_ts', raw: rawText };
    }
    // Yarn and pnpm run a same-named script before falling back to the compiler binary.
    const compilerShortcut = (headBase === 'yarn' || headBase === 'pnpm') && TS_COMPILER_BINS.has(sub.toLowerCase());

    let scriptName = null;
    let extraArgs = [];
    if (sub === 'run' || sub === 'run-script') {
      while (/^(?:-s|--silent)$/.test(rest[subIdx + 1])) subIdx += 1;
      scriptName = rest[subIdx + 1] ?? null;
      extraArgs = rest.slice(subIdx + 2);
    } else if (sub === 'test' || sub === 't') {
      scriptName = 'test';
      extraArgs = rest.slice(subIdx + 1);
    } else if ((headBase === 'pnpm' || headBase === 'yarn' || (timing && headBase === 'bun' &&
        !rest.slice(1, subIdx).some(arg => ['-e', '--eval', '-p', '--print'].includes(arg)))) &&
        !PKG_MANAGER_BUILTINS.has(sub)) {
      scriptName = sub;
      extraArgs = rest.slice(subIdx + 1);
    }

    // A single package's summary cannot describe the entire suite.
    if (!trustLocalScript) {
      return isVerificationScriptName(scriptName)
        ? { kind: 'test_run', raw: rawText, scriptName, summaryIsFinal: false }
        : { kind: 'other', raw: rawText };
    }

    // npm supplies these scripts itself. Their hooks can still run when the
    // main script is absent from the manifest.
    const implicitScript = headBase === 'npm' && ['start', 'restart', 'env'].includes(scriptName);
    const hooks = timing && (implicitScript || !scriptName) && LIFECYCLE_HOOKS.get(scriptName ?? sub);
    if (!scriptName && !hooks) return { kind: 'other', raw: rawText };
    if (hooks) extraArgs = rest.slice(subIdx + 1);
    // npm pack and publish run hooks in the positional package directory.
    // Multiple or indirect targets cannot be checked against a single manifest.
    if (hooks && (sub === 'pack' || sub === 'publish')) {
      const targets = extraArgs.filter(arg => !arg.startsWith('-'));
      if (targets.length) {
        const [target] = targets;
        if (targets.length > 1 || !repoRoot || !effectiveSegCwd || RE_DYNAMIC_TARGET.test(target) ||
            !/^(?:\.{1,2}(?:[/\\]|$)|[/\\]|[A-Za-z]:[/\\])/.test(target)) {
          timing.exempt = true;
          return { kind: 'other', raw: rawText };
        }
        const dir = resolveInsideCheckout(repoRoot, resolve(effectiveSegCwd, target));
        if (!dir.ok) return { kind: 'escaped', raw: rawText };
        effectiveSegCwd = dir.absPath;
      }
    }
    if (extraArgs.some(arg => /^(?:--prefix|--cwd|-C)(?:=|$)/.test(arg))) return { kind: 'escaped', raw: rawText };
    // A flag or shell expansion in the script position makes the target ambiguous.
    if (timing && scriptName && (scriptName.startsWith('-') || RE_DYNAMIC_TARGET.test(scriptName))) timing.exempt = true;
    if (hooks && (!repoRoot || !effectiveSegCwd)) timing.exempt = true;
    const cleanExtra = headBase === 'npm' ? parseNpmArgs(extraArgs)?.forwarded : extraArgs.filter(a => a !== '--');

    if (!cleanExtra) {
      if (timing) timing.exempt = true;
      return { kind: 'other', raw: rawText };
    }
    // An unresolved script chain may still run a migration or set a longer limit.
    if (timing && depth >= MAX_SCRIPT_RESOLVE_DEPTH) timing.exempt = true;

    // Inspect package.json scripts when inside a checkout to verify real compiler invocation.
    if (repoRoot && effectiveSegCwd && depth < MAX_SCRIPT_RESOLVE_DEPTH) {
      const installManager = hooks === INSTALL_HOOKS || hooks === INSTALL_TEST_HOOKS ? headBase : null;
      // An unreadable child manifest shadows parent scripts for evidence as well as timing.
      const pkg = readNearestPackageJson(repoRoot, effectiveSegCwd, timing ?? {}, installManager);
      if (hooks) {
        for (const name of hooks) {
          const body = pkg?.parsed?.scripts?.[name];
          if (typeof body === 'string' && body.trim()) {
            analyzeVerificationCommand(body, { cwd: dirname(pkg.absPath), repoRoot, depth: depth + 1, timing });
            if (timing.exempt) break;
          }
        }
        return { kind: 'other', raw: rawText };
      }
      if (compilerShortcut && pkg?.parsed && !Object.hasOwn(pkg.parsed.scripts ?? {}, scriptName)) {
        return parseTscInvocation(extraArgs, effectiveSegCwd, rawText);
      }
      const scriptBody = pkg?.parsed?.scripts?.[scriptName];
      if (typeof scriptBody === 'string' && scriptBody.trim()) {
        const pkgDir = dirname(pkg.absPath);
        const nested = { cwd: pkgDir, repoRoot, depth: depth + 1, timing };
        // Hooks run under the same timer, but their results cannot certify the main script.
        if (timing) {
          for (const prefix of ['pre', 'post']) {
            const hook = pkg.parsed.scripts[prefix + scriptName];
            if (typeof hook === 'string' && hook.trim()) analyzeVerificationCommand(hook, nested);
          }
        }
        // Package arguments apply only to the last command of a script.
        // Keep any uncertainty in the launcher itself on the whole invocation.
        // At every npm launcher, options before -- can stop the script running.
        const separator = extraArgs.indexOf('--');
        const forwardedCount = headBase !== 'npm' ? cleanExtra.length :
          separator < 0 ? 0 : extraArgs.length - separator - 1;
        const forwardExpansion = syntax?.expansionTail > 0 && syntax.expansionTail <= forwardedCount;
        const subAnalysis = analyzeVerificationCommand(scriptBody, {
          ...nested, forwardedArgs: cleanExtra, forwardedSyntax: forwardExpansion ? syntax : null,
        });
        // npm reports nothing when a command after the tests fails, so the runner's
        // totals describe the script only when the runner is the last thing it runs.
        const fallbackSegments = subAnalysis ? null : parseShellCommand(scriptBody)?.segments;
        const scriptMasked = subAnalysis?.checksMasked ?? fallbackSegments?.some(seg => seg.masked);
        const summaryIsFinal = !pkg.parsed.scripts[`post${scriptName}`] &&
          (subAnalysis ? subAnalysis.endsWithSummary : isWrappedTestRunner(fallbackSegments));
        const firstTc = subAnalysis?.tsTypecheckSegments[0];
        if (firstTc && !subAnalysis.escapedCheckout) {
          return {
            kind: 'ts_typecheck',
            segCwd: firstTc.segCwd ?? pkgDir,
            projectArgs: firstTc.projectArgs,
            buildMode: firstTc.buildMode,
            explicitFiles: firstTc.explicitFiles,
            variableOption: firstTc.variableOption,
            scriptChecks: subAnalysis.tsTypecheckSegments,
            // Timing omits arguments after a named script's separator.
            // Expansions in those arguments do not change the launcher.
            forwardExpansion: forwardExpansion || syntax?.expansionTail <= omittedScriptArgs,
            raw: rawText,
            scriptName,
            summaryIsFinal,
          };
        }
        // Script exists in package.json but does NOT invoke a clean TS compiler check.
        if (isVerificationScriptName(scriptName)) {
          return { kind: 'test_run', raw: rawText, scriptName, summaryIsFinal, scriptMasked };
        }
        return { kind: 'other', raw: rawText };
      }
    }

    // An unresolved shortcut can warrant a timer, but cannot prove a compiler ran.
    if (timing && compilerShortcut) return parseTscInvocation(extraArgs, effectiveSegCwd, rawText);

    // Without package.json proof, NEVER classify a package script as verified `ts_typecheck`,
    // only as a generic `test_run` if it is a known verification script name.
    if (KNOWN_VERIFY_SCRIPTS.has(scriptName)) {
      return { kind: 'test_run', raw: rawText, scriptName, summaryIsFinal: depth < MAX_SCRIPT_RESOLVE_DEPTH };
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
    const skip = rest[1] === 'test' ? RE_MIX_NO_RESULT : RE_ELIXIR_NON_CHECK_CMD;
    if (skip.test(rest.join(' '))) return { kind: 'other', raw: rawText };
    // An umbrella project keeps testing after one app fails, and each app prints its own totals.
    const umbrella = Boolean(segCwd && existsSync(join(segCwd, 'apps')));
    return { kind: 'test_run', raw: rawText, summaryIsFinal: !umbrella, isMix: true, isMixCompile: rest[1] === 'compile' };
  }
  const pytest = pytestInvocation(rest);
  if (pytest || DIRECT_TEST_RUNNERS.has(headBase)) {
    // Reject invalid tokens for legacy parity
    if ((pytest?.args ?? rest.slice(1)).every((t) => RE_SAFE_TOKEN.test(t) || t.includes(' '))) {
      return { kind: 'test_run', raw: rawText, isPytest: Boolean(pytest) };
    }
  }

  return { kind: 'other', raw: rawText };
}

/**
 * Analyze a shell command to determine whether it executes verification tests and/or trusted
 * TypeScript compiler checks inside the checkout. Returns null when it runs neither.
 *
 * `timeLimited` is true when `timeout` already bounds every check in the command.
 */
export function analyzeVerificationCommand(command, options = {}) {
  const { timing } = options;
  const cwd = typeof options.cwd === 'string' && options.cwd ? options.cwd : null;
  const chain = parseShellCommand(command, cwd, options.forwardedArgs);
  if (!chain) {
    // An unreadable nested script may hide a migration hook or its own timer.
    if (timing && options.depth) timing.exempt = true;
    else if (timing) timing.unparsed = true;
    return null;
  }

  const repoRoot = options.repoRoot
    ? canonicalPath(options.repoRoot)
    : cwd && existsSync(cwd)
      ? canonicalPath(checkoutRoot(cwd))
      : null;
  const depth = options.depth ?? 0;

  let segCwd = cwd && existsSync(cwd) ? canonicalPath(cwd) : cwd;
  let escapedCheckout = false;
  let conditionalDirectory = false;
  let tsTypecheckSegments = [];
  let testRunSegments = [];
  let hasNonCheckTs = false;
  let exportedNpmConfig = false;

  for (const seg of chain.segments) {
    if (options.forwardedSyntax && seg === chain.segments.at(-1) && !seg.filters.length) {
      seg.expands ||= options.forwardedSyntax.expands;
      seg.dynamicPath ||= options.forwardedSyntax.dynamicPath;
      seg.expansionTail ||= options.forwardedSyntax.expansionTail;
      seg.wordExpansionTail ||= options.forwardedSyntax.wordExpansionTail;
    }
    const info = {
      ...classifyDirectCommandTokens(seg.tokens, segCwd, repoRoot, seg.raw, depth, timing, seg),
      seg,
    };
    // A previous export can change npm's workspace or binary, or print usage.
    // Alternate config files can do the same. Do not read them or use a
    // successful exit as proof, but retain the timer and failure history.
    const toolIndex = seg.tokens.findIndex(token => !RE_ENV_ASSIGN.test(token));
    const tool = basename(seg.tokens[toolIndex] ?? '').toLowerCase();
    // A standalone assignment keeps an existing variable's export attribute.
    if (toolIndex < 0 || ['export', 'declare', 'typeset', 'readonly'].includes(tool)) {
      exportedNpmConfig ||= seg.tokens.slice(toolIndex + 1).some(arg => {
        const setting = /^npm_config_(workspaces?|package|usage|script[-_]shell|userconfig|globalconfig)(?:=(.*))?$/i.exec(arg);
        if (!setting) return false;
        // Singular workspace names a package even when its name is "false".
        return setting[2] !== 'false' || !/^(?:workspaces|usage)$/i.test(setting[1]);
      });
    }
    if (info.kind === 'ts_typecheck' && (tool === 'npm' || tool === 'npx')) {
      const argv = seg.tokens.slice(toolIndex);
      const end = tool === 'npx' ? npxCommandIndex(argv) : argv.indexOf('--');
      if (exportedNpmConfig ||
          seg.tokens.slice(0, toolIndex).some(arg => /^npm_config_(?:package|userconfig|globalconfig)=/i.test(arg)) ||
          argv.slice(1, end < 0 ? undefined : end).some(arg => /^--(?:userconfig|globalconfig)(?:=|$)/.test(arg))) {
        info.unresolvedFiles = true;
      }
    }
    // Shell expansion can change the directory, introduce --version, or
    // turn an apparent project check into a check of individual files.
    if ((seg.expands || seg.dynamicPath) && info.kind === 'cd') info.kind = 'escaped';
    if (info.kind === 'ts_typecheck' && !info.forwardExpansion) {
      // Preserve the compiler's timer and failure history for positional
      // source and build paths. An arbitrary variable can instead be a flag.
      const pathOperand = info.variableOption || info.projectArgs.some(arg => arg.includes('$')) ||
        info.explicitFiles.some(arg => arg.includes('$') && (arg.includes('/') || RE_TS_SOURCE_FILE.test(arg)));
      if (seg.expands && !pathOperand) info.kind = 'non_check_ts';
      else if (seg.expands || seg.dynamicPath) info.unresolvedFiles = true;
    }
    if (timing) {
      // Test arguments can name files or selectors such as `pytest -k rollback`.
      // For other segments include subcommands such as `prisma migrate deploy`.
      const subject = info.scriptName ?? (info.kind === 'test_run' ? basename(seg.tokens[toolIndex]) : seg.raw);
      timing.exempt ||= RE_MIGRATION.test(subject) ||
        seg.filters.some((filter) => filter?.some((token) => RE_MIGRATION.test(token))) ||
        seg.timeLimited;
      // Pipeline stages share the timer even though they cannot certify a check.
      for (const filter of seg.filters) {
        if (!filter) {
          if (depth > 0) timing.exempt = true;
          else timing.unparsed = true;
          continue;
        }
        const { tokens, timeLimited } = unwrapCommand(filter);
        const stage = classifyDirectCommandTokens(tokens, segCwd, repoRoot, filter.join(' '), depth, timing);
        timing.exempt ||= timeLimited || stage.kind === 'escaped';
      }
    }
    // A package manager inherits its script's exit code, including a pipeline's final filter.
    if (info.scriptMasked) seg.masked = true;
    if (info.kind === 'cd') {
      // A failed or conditional cd leaves the next package in a different directory.
      if (timing && (seg.masked || SHELL_PREFIXES.has(seg.tokens[0]))) conditionalDirectory = true;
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

  if (timing?.packageCommand && (escapedCheckout || conditionalDirectory || timing.workspaceSelected)) timing.exempt = true;
  if (tsTypecheckSegments.length === 0 && testRunSegments.length === 0) {
    return null;
  }

  // Compiler evidence needs an exit code that covers the whole command. In `tsc && npm test | tail`,
  // exit code 0 still shows that `tsc` passed, but says nothing about the tests. An earlier masked
  // command could be a failed `cd`, so the typecheck must come first.
  let provenTypecheckSegments = [];
  const firstMasked = chain.segments.findIndex((seg) => seg.masked);
  if (firstMasked >= 0) {
    if (!escapedCheckout) {
      provenTypecheckSegments = tsTypecheckSegments.filter((info) => chain.segments.indexOf(info.seg) < firstMasked);
    }
    testRunSegments = [...testRunSegments, ...tsTypecheckSegments];
    tsTypecheckSegments = [];
  }
  const checks = [...testRunSegments, ...tsTypecheckSegments];

  // Totals printed by one of several runs say nothing about the others.
  const suites = testRunSegments.filter((info) =>
    (info.kind === 'test_run' || info.summaryIsFinal) && !['lint', 'typecheck'].includes(info.scriptName));
  const [suite] = suites;
  // A masked run shares its output with every command in the chain. A log
  // reader before or after the run can supply unrelated passing totals.
  const checksMasked = checks.some(info => info.seg.masked);
  const isolatedOutput = !checksMasked || chain.segments.every(seg => {
    if (seg === suite?.seg) return true;
    if (seg.filters.length) return false;
    return ['cd', 'set'].includes(seg.tokens[0]) || /^echo\s+[\w.-]+$/.test(seg.raw);
  });
  const summaryCheck = isolatedOutput && suites.length === 1 && !escapedCheckout && suite.summaryIsFinal !== false &&
    filtersKeepEnd(suite.seg.filters) &&
    checks.every((info) => info === suite || !info.seg.masked) &&
    !suite.seg.tokens.some((t) => /^--no-(?:fail-fast|bail)$/.test(t))
    ? suite
    : null;

  return {
    command: command.trim(),
    escapedCheckout,
    hasNonCheckTs,
    tsTypecheckSegments,
    provenTypecheckSegments,
    testRunSegments,
    isTypecheck: tsTypecheckSegments.length > 0 && !escapedCheckout,
    isTestRun: checks.length > 0,
    timeLimited: checks.every((info) => info.seg.timeLimited),
    canTimeOut: checks.some((info) => info.seg.timeLimited),
    checksMasked,
    // A pipeline inside a package script can also remove lines.
    keepsAllOutput: (lineCount) => checks.every((info) => !info.scriptMasked && filtersKeepAll(info.seg.filters, lineCount)),
    filtersCanFail: chain.segments.some((seg) => !filtersKeepEnd(seg.filters)),
    summaryCheck,
    endsWithSummary: Boolean(summaryCheck && summaryCheck.seg === chain.segments.at(-1)),
  };
}

export function isVerificationCommand(command, cwd = null) {
  return Boolean(analyzeVerificationCommand(command, { cwd }));
}

const RE_COMMAND_START = String.raw`(?:^|[\n;&|(])[ \t]*(?:(?:\w+=\S*|if|then|elif|else|while|until|do|!|time|env|exec|sudo|npx|bunx|(?:-u|--unset)[ \t]+\w+|--unset=\w+|-i|(?:uv|poetry)[ \t]+run|(?:pnpm|bundle)[ \t]+exec)[ \t]+)*(?:[^\s;&|()]*\/)?`;
// Code passed as an argument (`node -e`), or read from a heredoc or a pipe.
const RE_INLINE_SCRIPT = new RegExp(
  String.raw`${RE_COMMAND_START}(?:node|bun|tsx|python[\d.]*|ruby|perl|php|elixir)(?:[ \t]+(?:(?:-r|--require|--import|--loader)[ \t]+[^-\s]\S*|-[\w-]+(?:=\S*)?))*` +
  String.raw`(?:[ \t]+(?:-[a-z]*[cep]|--eval|--print)(?=[\s=]|$)|[ \t]+-(?=\s|$)|[ \t]*<)`);
const RE_PIPED_SCRIPT = /\|[ \t]*(?:\S*\/)?(?:node|bun|python[\d.]*|ruby|perl|php)(?:[ \t]+-[\w-]*(?:=\S*)?)*[ \t]*(?=$|[\n;&|)])/;
const RE_BACKGROUND_JOB = /(?<![&<>|])&(?![&>])/;

const RE_FIND_COMMAND = new RegExp(String.raw`${RE_COMMAND_START}find(?=\s|$)`);
// `find` with `/` among its paths. Paths end at the first test, such as `-name`.
const RE_ROOT_SEARCH = new RegExp(
  String.raw`${RE_COMMAND_START}find(?:[ \t]+-(?:[HLPEXdsx]+|O\d|D[ \t]+\w+))*(?:[ \t]+--)?(?:[ \t]+[^\s;&|()<>!-][^\s;&|()<>]*)*[ \t]+/+(?=[\s;&|)<>]|$)`);
// Commands that finish quickly or only read what a search prints.
const RE_QUICK_COMMAND = new RegExp(
  String.raw`^\s*(?:(?:if|then|elif|else|while|until|do|!|time|env|exec|sudo|\w+=\S*)(?:\s+|$))*(?:["\s]*$|` +
  // Require a known consumer. With a bare wrapper such as env, xargs can
  // supply an executable from the search results.
  String.raw`xargs(?:\s+-(?:0|r|I\s*\{\}|[nP]\s*\d+))*\s+(?:/(?:usr/)?bin/)?(?:ls|stat|file|cat|head|echo|grep|egrep|wc|dirname|basename|realpath|readlink)(?=\s|$)|` +
  // Only finite tail pipelines qualify. A log follower may need the full timer.
  String.raw`(?:/(?:usr/)?bin/)?tail(?:\s+-(?:(?:n|c)\s*|-(?:lines|bytes)=)?[+-]?\d+)?\s*$|` +
  String.raw`(?:/(?:usr/)?bin/)?(?:find|cd|pwd|echo|printf|ls|cat|head|tee|grep|egrep|sort|uniq|wc|cut|tr|which|type|test|\[\[?|true|false|:|for|read|done|fi|export|set|stat|file|dirname|basename|realpath|readlink)(?=\s|$)|` +
  String.raw`(?:exit|return)(?=\s|$)|command\s+-[vV]\s+|(?:node|npm|pnpm|yarn|tsc|vue-tsc)\s+(?:--version|-v)\s*$|npm\s+(?:bin|config\s+get|ls|list|prefix|root)(?=\s|$))`);

// Heredoc bodies, quoted text and comments can contain anything, so leave only shell syntax.
function shellSyntax(command, keepSubstitutions = false) {
  const expands = part => keepSubstitutions && /(?<!\\)(?:\$\(|\x60)/.test(part);
  const expansions = [];
  const syntax = command
    .replace(/(<<-?[ \t]*(['"]?)(\w+)\2[^\n]*)\n[\s\S]*?\n[ \t]*\3(?=\n|$)/g, (part, header, quote) => {
      // Quotes inside an expanding heredoc do not protect shell substitutions.
      if (!quote && expands(part)) expansions.push(part);
      return header;
    })
    .replace(/\$'(?:\\[\s\S]|[^'\\])*'|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|(?<=^|(?<!\\)\s)#[^\n]*/g, part => {
      if (part.startsWith('"') && expands(part)) return part;
      if (part.startsWith('#')) return '';
      return 'x';
    });
  return normalizeToolNames([syntax, ...expansions].join('\n'));
}

// Read ordinary shell lists for timing only. Preserve arguments verbatim,
// including quoted operators. A simple output path can contain variables.
function simplifyForTiming(command) {
  const list = command.trim().replace(
    /'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|(?<=^|\s)#[^\n]*|(?:^|[ \t])(?:[12]|&)?>>?[ \t]*(?:[\w./$-]+|"[^"\n\x60()]*"|'[^'\n]*')(?=\s|$)|(?:&&|\|\||\|&?|;)[ \t\r\n]*|(?:\r?\n[ \t]*)+/g,
    part => {
      if (part.startsWith('#') || /^[ \t12&>]*>/.test(part)) return '';
      if (part.startsWith('||') || /^[\r\n]/.test(part)) return ';';
      if (/^(?:&&|[|;])/.test(part)) return part.trimEnd();
      return part;
    },
  );
  // Basic shell flags affect execution, but cannot supply a deadline.
  return list.replace(/^(?:set[ \t]+[-+][euxvCaf]+[ \t]*(?:;|&&)[ \t]*)+/, '');
}

// Use the same command boundaries for root detection, action checks and
// the quick-command list. A leading redirect must not hide a find action.
function withoutSearchRedirects(command) {
  // Keep quoted words intact unless they are the destination of a redirect.
  return command.replace(/('[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S])|(?:&|\d)?>>?(?:&\d|[ \t]*(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|[^'"\s;&|()<>])*)/g,
    (part, literal) => literal ?? ' ');
}

function searchSyntax(command) {
  const syntax = shellSyntax(command.replace(/(?<=[ \t])(["'])(\/+|-[\w-]+|!|\{\})\1(?=[\s;&|)]|$)/g, '$2'), true);
  return withoutSearchRedirects(syntax)
    // Braces in command position group a list. Keep every command inside it.
    .replace(/(^|[\n;&|(])([ \t]*)[{}](?=[\s;&|)]|$)/g, '$1$2')
    .replace(/(^|[\n;&|(])([ \t]*)(?:command|env[ \t]+-i|sudo[ \t]+-n)[ \t]+(?=find[ \t])/g, '$1$2');
}

// A short limit stops the whole command. Use normal timing for mixed commands.
function isQuickSearch(shell, command) {
  // Redirect destinations can execute backticks before find starts.
  if (RE_BACKGROUND_JOB.test(shell) || (command.includes('`') && shellSyntax(command, true).includes('`'))) return false;
  // A find action can start any program. Check each command separately so a
  // variable in a later echo cannot hide an otherwise simple search.
  const parts = timingCommands(command);
  if (!parts) return false;
  for (const part of parts) {
    if (!RE_FIND_COMMAND.test(searchSyntax(part))) continue;
    const find = /\bfind\b/.exec(part);
    if (!find) continue;
    // Quoted arrays and "$@" can expand into several words, including actions.
    if (/\$@|\$\{[^}]*@/.test(part)) return false;
    // A quoted scalar pattern is one operand, including a regex anchor.
    const args = withoutSearchRedirects(part.slice(find.index + find[0].length))
      .replace(/\s-i?(?:name|path|regex|wholename|lname)\s+(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*")(?=\s|$)/g, ' x');
    if (/(?:^|\s)-(?:exec|ok)(?:dir)?\b/.test(args.replace(/['"\\]/g, '')) ||
        /\$[\w{(@#?!*$'"-]/.test(args)) return false;
  }
  return shell.split(/[\n;&|()]/).every(part => RE_QUICK_COMMAND.test(part));
}

/**
 * Which time limit a command needs: `search` for a search of the whole disk, `check` for tests,
 * lint, type checks and inline scripts, `other` for the rest, or null when it must run without one
 * because it, or a package script it runs,
 * - sets its own limit, which is the model's choice,
 * - runs a migration, or
 * - starts a background process. Pi stops the whole process group at the limit, including a
 *   server that was meant to keep running, even after the shell itself has exited.
 */
function missingTimeLimit(command, cwd) {
  // Join continued lines before interpreting newlines as shell separators.
  // An escaped backslash is literal and does not continue the line.
  command = command.replace(/\\\\|\\\r?\n/g, part => part.endsWith('\n') ? '' : part);
  // Keep nested commands visible to both the search and exemption checks.
  const exposed = command.includes('find') && command.includes('$(')
    ? exposeCommandSubstitutions(command) : command;
  // Before the exemptions: `find / -name migrate` is not a migration.
  const syntax = exposed?.includes('find') ? searchSyntax(exposed) : '';
  const search = RE_ROOT_SEARCH.test(syntax) ? syntax : '';
  if (search && isQuickSearch(search, exposed)) return 'search';
  const timing = { exempt: false, unparsed: false, packageCommand: false, workspaceSelected: false };
  const analysis = analyzeVerificationCommand(command, { cwd, timing });
  if (timing.exempt) return null;
  const shell = shellSyntax(command);
  if (RE_BACKGROUND_JOB.test(shell)) return null;
  if (timing.unparsed) {
    // Simple redirects, line breaks and `||` can hide a check result. Inspect the
    // commands for exemptions only, never as evidence that a check ran.
    const simplified = simplifyForTiming(command);
    if (simplified !== command) {
      timing.unparsed = false;
      analyzeVerificationCommand(simplified, { cwd, timing });
      if (timing.exempt) return null;
    }
    if (timing.unparsed) {
      if (RE_MIGRATION.test(command)) return null;
      // Command substitutions still execute inside double quotes. If the
      // parser cannot isolate them, keep potential hazards visible.
      const original = shellSyntax(command, true);
      // A substitution boundary after a filename such as npm is a command
      // separator, not whitespace introducing a package subcommand.
      const source = search && exposed !== command ? original + ';' + search.replaceAll('\n', ';') : original;
      if (RE_BACKGROUND_JOB.test(source) || /(?<![\w-])g?timeout\s/.test(source)) return null;
      const programs = search ? source.replace(/(\bfind[ \t]+\/+(?=\s)[^;&|()\n]*?[ \t]+-i?name[ \t]+)[\w.-]+/g, '$1x') : source;
      if (/\b(?:npm|npx|pnpm|yarn|bun(?!\s+(?:-|<))|(?:ba|da|z|k)?sh|pwsh|powershell|cmd(?=\s+\/))\s/i.test(programs)) return null;
    }
  }
  return analysis?.isTestRun || RE_INLINE_SCRIPT.test(shell) || RE_PIPED_SCRIPT.test(shell) ? 'check' : 'other';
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
  if (!tcInfo || depth > 8 || visited.size >= MAX_INPUT_FILES) return null;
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

// A package script has one exit status and summary, but its compiler
// invocations can each cover a different project.
function* compilerInvocations(segments) {
  for (const seg of segments) {
    if (seg.unresolvedFiles) continue;
    if (seg.scriptChecks) yield* compilerInvocations(seg.scriptChecks);
    else yield seg;
  }
}

/** Up to three paths for one line of a message, such as "a.ts, b.ts, c.ts and 2 more". */
function listFiles(paths) {
  const shown = paths.slice(0, 3).map((path) => path.replace(/\p{Cc}/gu, '?').slice(0, 200)).join(', ');
  return paths.length > 3 ? `${shown} and ${paths.length - 3} more` : shown;
}

function evaluateTsTypecheckCoverage(root, typecheckSegments, changedFiles) {
  const checkedConfigs = [];
  const explicitFileSet = new Set();

  invocation: for (const seg of compilerInvocations(typecheckSegments)) {
    const baseDir = seg.segCwd ?? root;
    if (seg.explicitFiles.length > 0 && seg.projectArgs.length === 0 && !seg.buildMode) {
      for (const f of seg.explicitFiles) {
        const res = resolveInsideCheckout(root, resolve(baseDir, f));
        // Reading a config as JSON data does not check the project it describes.
        if (res.ok && RE_TS_SOURCE_FILE.test(res.relPath)) explicitFileSet.add(res.relPath);
      }
      continue;
    }

    // A complete invocation can establish coverage independently of a
    // later emit-only or unresolved one. Keep each build's references together.
    const projects = [];
    const targets = seg.projectArgs.length > 0 ? seg.projectArgs : ['.'];
    for (const target of targets) {
      const absTarget = resolve(baseDir, target);
      const inside = resolveInsideCheckout(root, absTarget);
      if (!inside.ok) continue invocation;
      const stat = lstatSync(inside.absPath, { throwIfNoEntry: false });
      const tsconfigAbs = stat?.isDirectory() ? join(inside.absPath, 'tsconfig.json') : inside.absPath;
      const info = loadTsconfigChain(root, tsconfigAbs);
      if (!info || (seg.buildMode && !collectReferencedTsconfigs(root, info, projects))) {
        continue invocation;
      }
      if (!seg.buildMode) projects.push(info);
    }
    if (!projects.some(tc => tc.compilerOptions.noCheck === true)) checkedConfigs.push(...projects);
  }

  if (checkedConfigs.length === 0 && explicitFileSet.size === 0) {
    return { covers: false, targetLabel: null };
  }

  const changedTsInputs = (changedFiles ?? [])
    .map((f) => f.replace(/\\/g, '/'))
    .filter((f) => {
      const base = posix.basename(f);
      return RE_TS_SOURCE_FILE.test(base) || RE_TSCONFIG_BASENAME.test(base) || base === 'package.json';
    });

  // Deleted files do not have to exist on disk; check by path against configs.
  const uncovered = changedTsInputs.filter((fileRel) => !explicitFileSet.has(fileRel) &&
    !checkedConfigs.some((cfg) => tsconfigCoversFile(cfg, fileRel)));

  const primaryRel = checkedConfigs[0]?.relPath ?? 'explicit';
  const targetLabel = `ts:typecheck:${primaryRel}`.slice(0, 4096);
  return { covers: uncovered.length === 0, targetLabel, uncovered };
}

// Whether the shell's exit code describes the checks. A failing `grep` can cause a non-zero
// code, and `timeout` exits with 124 or more when it stops the command or cannot start it.
function exitCodeDecides(analysis, succeeded, exitCode) {
  if (!analysis) return true;
  if (analysis.checksMasked) return false;
  return succeeded || (!analysis.filtersCanFail && !(analysis.canTimeOut && exitCode >= 124));
}

const MAX_PASSED_CASES = 400;

// Preserve one pass for each shared name so the limit cannot turn an ambiguous
// failure into evidence that a previously passing test regressed.
function boundedPassingCases(passed, failed) {
  const limit = MAX_PASSED_CASES;
  if (passed.length <= limit || !failed.length) return passed.slice(0, limit);
  const names = new Set(failed.slice(0, 50).map(testCaseName).filter(Boolean));
  const shared = [];
  const others = [];
  for (const line of passed) {
    if (names.size && names.delete(testCaseName(line))) shared.push(line);
    else if (others.length < limit) others.push(line);
  }
  return [...shared, ...others].slice(0, limit);
}

/**
 * Build a structured test-run observation from a shell tool result when the command
 * looks like a verification/test/typecheck/migration check.
 *
 * `passed` is null when neither the exit code nor the visible output settles the result:
 * for example, `npm test | tail` exits with the status of `tail`. It is never true on
 * error, non-zero exit, cancellation, or timeout. `cases_omitted` marks a passing run whose
 * `passed_cases` can lack a test that passed.
 */
export function extractTestRunObservation({
  command,
  isError,
  exitCode = null,
  cancelled = false,
  timedOut = false,
  outputText = '',
  outputTruncated = false,
  revisionSha256 = null,
  cwd = null,
  target = null,
  allowExactCommand = false,
  knownMixFailure = false,
}) {
  if (typeof command !== 'string' || command.length > 4096) {
    return null;
  }
  const trimmed = command.trim();
  const analysis = analyzeVerificationCommand(trimmed, { cwd });
  if (!analysis && !knownMixFailure) {
    const segments = allowExactCommand ? parseShellCommand(trimmed)?.segments : null;
    if (!segments || segments.some((seg) => seg.masked)) return null;
  }

  if (!Number.isSafeInteger(exitCode) && !isError && !cancelled && !timedOut) return null;

  const succeeded = !isError && exitCode === 0;
  const conclusive = exitCodeDecides(analysis, succeeded, exitCode);

  const text = typeof outputText === 'string' ? outputText : '';
  // ExUnit does not use the case markers from Jest, TAP or node:test.
  // A log line beginning with FAIL cannot override a successful Mix exit.
  const mix = knownMixFailure || (conclusive && !analysis?.isTypecheck &&
    analysis?.testRunSegments.length > 0 && analysis.testRunSegments.every(run => run.isMix));
  const lines = mix ? [] : text.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/);
  const failedCases = [];
  const passedCases = [];
  let openFailures = []; // indentation of failures whose enclosing group is not printed yet
  let lintErrors = false;
  for (const [index, line] of lines.entries()) {
    const trimmedLine = line.trim();
    if (!trimmedLine || trimmedLine.length > 512 || RE_NODE_TODO_FAILURE.test(trimmedLine)) continue;
    const lintTotals = RE_LINT_TOTALS.exec(trimmedLine);
    if (trimmedLine.startsWith('ESLint found too many warnings')) {
      lintErrors = true;
      continue;
    }
    if (lintTotals) {
      lintErrors ||= lintTotals[1] !== '0';
      continue;
    }
    const indent = line.search(/\S/);
    if (/^(?:✖|FAIL\b|not ok\b|✗|✕|×)/i.test(trimmedLine)) {
      // Far into the output of a command that exited with 0, trust the exit code.
      if (conclusive && succeeded && index >= 400) continue;
      if (/^(?:✖|not ok\b)/i.test(trimmedLine)) {
        // node:test and TAP print a group after its tests. A group that failed because of a
        // listed test adds nothing, and would make a new failing test look like a regression.
        const closesFailedGroup = openFailures.some((i) => i > indent);
        openFailures = [...openFailures.filter((i) => i < indent), indent];
        if (closesFailedGroup) continue;
      }
      failedCases.push(trimmedLine);
    } else if (/^(?:✔|PASS\b|ok \d+\b|✓)/i.test(trimmedLine)) {
      openFailures = openFailures.filter((i) => i <= indent);
      passedCases.push(trimmedLine);
    }
  }

  let passed;
  if (knownMixFailure || cancelled || timedOut || lintErrors || failedCases.length > 0) {
    passed = false;
  } else if (conclusive) {
    passed = succeeded;
  } else {
    passed = readTestSummary(lines);
    if (passed && !(succeeded && analysis.summaryCheck)) passed = null;
  }
  // The launcher found no pytest, so no test ran.
  if (passed === false && !cancelled && !timedOut && analysis?.testRunSegments.length > 0 && analysis.testRunSegments.every(run => run.isPytest) &&
      (exitCode === 127 || RE_TOOL_MISSING.test(text)) && readTestSummary(lines) === null) passed = null;

  const casesOmitted = passed === true && (outputTruncated || passedCases.length > MAX_PASSED_CASES ||
    analysis?.keepsAllOutput(text.trimEnd().split('\n').length) === false || !listsPassedCases(lines, passedCases));

  return {
    command: trimmed.slice(0, 4096),
    passed,
    ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
    ...(target ? { target: String(target).slice(0, 4096) } : {}),
    ...(revisionSha256 ? { revision_sha256: revisionSha256 } : {}),
    ...(failedCases.length > 0 ? { failed_cases: failedCases.slice(0, 50) } : {}),
    // Passing lines from an unsettled run may be a selection of its output.
    ...(passedCases.length > 0 && passed !== null ? { passed_cases: boundedPassingCases(passedCases, failedCases) } : {}),
    ...(casesOmitted ? { cases_omitted: true } : {}),
  };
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

      let relSpec = posix.relative(posix.dirname(importerInside.relPath), missingInside.relPath);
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
 * Determine if any part of a shell command prints a `git diff` patch. Summaries
 * such as `--stat` and `--name-only` do not show the changes.
 */
export function isGitDiffCommand(command) {
  if (typeof command !== 'string' || !/\bdiff\b/.test(command)) return false;
  return splitCommands(tokenizeShell(command)).some((tokens) => {
    const parsed = commandAndArgs(tokens);
    if (!parsed || !/^git(?:\.exe)?$/i.test(parsed.cmd)) return false;
    let i = 0;
    while (parsed.args[i]?.startsWith('-')) i += ['-C', '-c'].includes(parsed.args[i]) ? 2 : 1;
    if (parsed.args[i] !== 'diff') return false;
    const args = parsed.args.slice(i + 1);
    const end = args.indexOf('--');
    const flags = end < 0 ? args : args.slice(0, end);
    return flags.some((arg) => RE_DIFF_PATCH_FLAG.test(arg)) ||
      !flags.some((arg) => RE_DIFF_SUMMARY_FLAG.test(arg));
  });
}

/**
 * Capture structured, schema-valid `observations` for a lifecycle event.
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
  tsContext,
  elixirContext,
  elixirStartDigest,
  powerShellMix,
  fileChecks,
  fileStartDigests,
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
        (tool === 'bash' && (isGitDiffCommand(command) || Boolean(cmdAnalysis) || Boolean(powerShellMix) || isPendingEsmRerun)))) ||
    (eventType === 'finish' && finishStatus === 'attempt' && (role === 'build' || role === 'review'));

  if (needsGit && cwd) {
    const gitRes = captureGitObservation(cwd, {
      timeoutMs: gitTimeoutMs,
      sessionStartMs: Date.now() - safeElapsed,
      diffReads,
      diffTruncated,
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

  if (eventType === 'tool_call' && tool === 'bash' && command) {
    const missing = missingTimeLimit(command, cwd);
    facts.unlimited_root_search = missing === 'search';
    facts.unlimited_test_run = missing === 'check';
    facts.unlimited_command = missing === 'other';
  }

  if (eventType === 'start' && cwd) {
    if (!Object.hasOwn(facts, 'facts')) facts.facts = startFacts(cwd, gitObs, disabledRules);
  }

  if (eventType === 'tool_result' && cwd) {
    if (tool === 'edit' && isError && path &&
        (RE_EDIT_MISMATCH.test(outputExcerpt) || RE_PI_DUPLICATE_EDIT.test(outputExcerpt))) {
      const cap = captureEditTarget(cwd, path, toolInput, outputExcerpt);
      if (cap.current) facts.current = cap.current;
      if (cap.excerpt) {
        fileExcerpts.push(cap.excerpt);
        facts.file = cap.excerpt.path;
      } else if (cap.missing) {
        missing.push(cap.missing);
      }
    }

    if (tool === 'write' && !isError && path?.endsWith('.json')) {
      // Without an excerpt the detector already answers "unknown". Reporting a missing observation
      // here would also mark every other open expectation as unmeasured.
      const { excerpt } = captureFileExcerpt(cwd, path);
      // Detectors match an excerpt by the event's path, which can go through a link.
      if (excerpt) fileExcerpts.push({ ...excerpt, path });
    } else if (['write', 'edit'].includes(tool) && !isError && path) {
      const excerpt = captureSourceEnd(cwd, path, tool === 'write' ? writtenContent : undefined);
      if (excerpt) fileExcerpts.push(excerpt);
    }

    if (isError && path && RE_PATH_NOT_FOUND.test(outputExcerpt)) {
      const targetDir = dirname(path);
      const normTargetDir = targetDir.replace(/\\/g, '/').replace(/^\.\//, '') || '.';
      const cap = captureDirectoryListing(cwd, targetDir);
      const normListingPath = cap.listing ? String(cap.listing.path ?? '.').replace(/\\/g, '/').replace(/^\.\//, '') || '.' : null;
      const exactDirHit = Boolean(cap.listing && normListingPath === normTargetDir);
      const inv = collectCheckoutInventory(cwd);
      const candidates = rankMissingPathCandidates(inv.allFiles, path, { cwd, maxResults: 6 });
      const resolved = candidates
        .filter((c) => c.aliasReason || c.score >= 30)
        .map((c) => c.file);

      if (cap.listing) {
        dirListings.push(cap.listing);
        if (!exactDirHit && resolved.length > 0) {
          const fallbackEntries = cap.listing.entries.filter((e) => !resolved.includes(e));
          facts.nearby = [...resolved, ...fallbackEntries].slice(0, 40);
        } else if (exactDirHit && resolved.length > 0) {
          const extra = resolved.filter((r) => !cap.listing.entries.includes(r));
          facts.nearby = [...cap.listing.entries, ...extra].slice(0, 40);
        } else {
          facts.nearby = cap.listing.entries.slice(0, 40);
        }
      } else if (resolved.length > 0) {
        const nearest = findNearestExistingAncestor(cwd, path);
        const ancCap = nearest ? captureDirectoryListing(cwd, nearest) : null;
        if (ancCap?.listing) dirListings.push(ancCap.listing);
        const fallbackEntries = ancCap?.listing ? ancCap.listing.entries.filter((e) => !resolved.includes(e)) : [];
        facts.nearby = [...resolved, ...fallbackEntries].slice(0, 40);
      } else if (cap.missing) {
        missing.push(cap.missing);
      }
    }
  }

  captureStackObservations({
    cwd, eventType, finishStatus, tool, command, isError, exitCode, cancelled, timedOut, outputExcerpt, outputText,
    outputTruncated: diffTruncated,
    tsContext, elixirContext, elixirStartDigest, powerShellMix, gitTimeoutMs, gitObs, cmdAnalysis, isPendingEsmRerun,
    fileChecks, fileStartDigests,
    facts, missing, testRuns,
  });

  if (fileExcerpts.length > 0) observations.file_excerpts = fileExcerpts;
  if (dirListings.length > 0) observations.directory_listings = dirListings;
  if (gitObs) observations.git = gitObs;
  if (testRuns.length > 0) observations.test_runs = testRuns;
  if (Object.keys(facts).length > 0) observations.facts = facts;
  if (missing.length > 0) observations.missing_observations = [...new Set(missing)];

  return observations;
}

// A missing observation leaves every open check unresolved, also those of other rules. So report
// inputs that this project never lets us track as a fact that only the stack's own rules read.
// After one successful read, a failure can be temporary and stays a missing observation.
function reportInputProblem(stack, problem, context, facts, missing, hasInputs) {
  const limit = INPUT_LIMITS[problem.replace(`${stack}_input_digest_`, '')];
  if (limit || !(context.baselineDigest || context.lastDigest)) {
    facts[`${stack}_inputs_untracked`] = limit ?? 'input files that cannot be listed or read';
    // Below the limit again, compare with the last verified inputs, so an unchecked edit still counts.
    if (stack === 'ts') context.onTsState?.({ type: 'untracked', hasInputs });
    else context.lastDigest = null;
  } else {
    missing.push(problem);
  }
}

/** Add the facts about one stack's or file check's inputs, and remember their digest. */
function recordInputDigest(prefix, context, { digest, projects, launchers, missing: problem }, eventType, facts, missing) {
  if (problem) {
    reportInputProblem(prefix, problem, context, facts, missing);
  } else if (digest) {
    observeProjects(context.projects, projects, digest, eventType === 'start');
    if (launchers) {
      context.projects.launchers = launchers;
      // Resume replaces the start event. Keep the original source hashes
      // on the first recorded change as well, so later resumes retain them.
      if (eventType === 'start' || (eventType === 'tool_result' && !context.savedBaseline)) {
        const baseline = context.projects.baseline;
        const dirs = [...baseline.keys()];
        if (dirs.every(dir => dir.length <= 1024)) {
          facts[`${prefix}_baseline_projects`] = dirs;
          facts[`${prefix}_baseline_sources`] = [...baseline.values()];
          if (eventType === 'tool_result') context.savedBaseline = true;
        }
      }
      // A support file changes the receipt, but cannot open a Flutter
      // obligation unless production sources differ from the baseline.
      if (!context.projects.required.size && !context.projects.removed) digest = context.baselineDigest ?? digest;
    }
    // If the initial scan failed, the first readable sources are still unchecked.
    context.baselineDigest ??= eventType === 'start' ? digest : sha256Prefixed('');
    addInputFacts(prefix, context, digest, facts);
    if (eventType === 'tool_result' && context.lastDigest) facts[`${prefix}_previous_input_digest`] = context.lastDigest;
    context.lastDigest = digest;
  }
}

function addInputFacts(prefix, context, digest, facts) {
  if (context.projects?.removed) facts[`${prefix}_inputs_untracked`] = 'the edited project no longer has a check folder';
  if (context.projects?.required?.size) {
    const dirs = [...context.projects.required];
    if (dirs.length <= 200 && dirs.every(dir => dir.length <= 1024)) facts[`${prefix}_changed_projects`] = dirs;
  }
  facts[`${prefix}_input_digest`] = digest;
  if (context.baselineDigest) facts[`${prefix}_baseline_input_digest`] = context.baselineDigest;
  if (context.lastVerifiedDigest) facts[`${prefix}_last_verified_input_digest`] = context.lastVerifiedDigest;
}

// An event that cannot change the inputs keeps the last digest.
function repeatInputDigest(prefix, context, facts) {
  addInputFacts(prefix, context, context.lastDigest, facts);
  facts[`${prefix}_previous_input_digest`] = context.lastDigest;
}

/**
 * Record a check that ran on the current inputs. A pass counts only when the inputs were the same
 * before and after it. A failure on inputs that passed earlier takes that pass back.
 */
function recordCheck(prefix, context, { stable, passed, failed }, facts) {
  const digest = facts[`${prefix}_input_digest`];
  facts[`${prefix}_check_verified`] = stable && passed;
  if (stable && passed) {
    facts[`${prefix}_check_digest`] = digest;
    facts[`${prefix}_last_verified_input_digest`] = digest;
    context.lastVerifiedDigest = digest;
  } else if (stable && failed && digest === context.lastVerifiedDigest) {
    facts[`${prefix}_check_invalidated`] = true;
    context.lastVerifiedDigest = null;
    delete facts[`${prefix}_last_verified_input_digest`];
  }
}

// Say explicitly that nothing verified the current inputs yet, so a session without a check
// resolves as a miss and not as unknown.
function noteUnverifiedInputs(prefix, context, eventType, finishStatus, facts) {
  const digest = facts[`${prefix}_input_digest`];
  if ((eventType === 'tool_result' || (eventType === 'finish' && finishStatus === 'attempt')) && digest &&
      !Object.hasOwn(facts, `${prefix}_check_verified`) && context.lastVerifiedDigest !== digest) {
    facts[`${prefix}_check_verified`] = false;
  }
}

// Pi and dsh share input snapshots and verification evidence. Host-specific
// error handling, Git observations and output capture stay in each adapter.
export function captureStackObservations({
  cwd, eventType, finishStatus, tool, command, isError, exitCode, cancelled, timedOut, outputExcerpt, outputText,
  outputTruncated = false,
  tsContext, elixirContext, elixirStartDigest, powerShellMix, gitTimeoutMs, gitObs, cmdAnalysis, isPendingEsmRerun,
  captureTestRun = true,
  fileChecks = [], fileStartDigests = null, shellCommand = command,
  facts, missing, testRuns,
}) {
  const observeInputs = cwd && (eventType === 'start' ||
    (eventType === 'tool_result' && ['edit', 'write', 'bash'].includes(tool)) ||
    (eventType === 'finish' && finishStatus === 'attempt'));

  const needsTsDigest = tsContext !== null &&
    (observeInputs || (cwd && eventType === 'tool_result' && tsContext?.pendingEsmError));

  // Both stacks should see the same tracked and untracked paths for this event.
  const listed = needsTsDigest || ((elixirContext || fileChecks.length) && observeInputs)
    ? listWorkspaceFilesBounded(cwd, gitTimeoutMs, {
        ignoreDirs: needsTsDigest || fileChecks.length ? null : new Set(['deps']),
      })
    : null;

  if (elixirContext && observeInputs) {
    recordInputDigest('elixir', elixirContext, digestElixirInputs(listed), eventType, facts, missing);
  } else if (eventType === 'tool_result' && elixirContext?.lastDigest) {
    repeatInputDigest('elixir', elixirContext, facts);
  }

  for (const check of fileChecks) {
    const { prefix } = check;
    if (observeInputs) {
      recordInputDigest(prefix, check, digestInputs(listed, prefix, check.isInput, check.tool, check.projects?.baseline), eventType, facts, missing);
    } else if (eventType === 'tool_result' && check.lastDigest) {
      repeatInputDigest(prefix, check, facts);
    }
  }

  let tsDigestInfo = null;
  if (needsTsDigest) {
    tsDigestInfo = digestTsInputs(listed, Boolean(tsContext?.lastDigest || tsContext?.hadInputs));
    if (tsDigestInfo.missing) {
      reportInputProblem('ts', tsDigestInfo.missing, tsContext ?? {}, facts, missing, tsDigestInfo.hasTsInputs);
    } else if (!tsDigestInfo.hasTsInputs && eventType === 'start') {
      // Remember an empty baseline so creation of the first TS file is observable.
      tsContext?.onTsState?.({ type: 'baseline', digest: sha256Prefixed('') });
    } else if (tsDigestInfo.hasTsInputs && tsDigestInfo.digest) {
      if (eventType === 'tool_result' && tsContext?.lastDigest) {
        facts.ts_previous_input_digest = tsContext.lastDigest;
      }
      facts.ts_input_digest = tsDigestInfo.digest;
      if (!hasTypeChecker(cwd, listed)) facts.ts_checker_missing = 'no TypeScript compiler installed or configured';
      // A late first scan cannot establish that the sources are unchanged.
      const baseline = tsContext?.baselineDigest ?? (eventType === 'start' ? tsDigestInfo.digest : sha256Prefixed(''));
      facts.ts_baseline_input_digest = baseline;
      if (tsContext?.lastVerifiedDigest) {
        facts.ts_last_verified_input_digest = tsContext.lastVerifiedDigest;
      }
      if (!tsContext?.baselineDigest) tsContext?.onTsState?.({ type: 'baseline', digest: baseline });
      tsContext?.onTsState?.({ type: 'digest', digest: tsDigestInfo.digest });
    }
  } else if (eventType === 'tool_result' && tsContext?.lastDigest) {
    facts.ts_input_digest = tsContext.lastDigest;
    facts.ts_previous_input_digest = tsContext.lastDigest;
    if (tsContext.baselineDigest) facts.ts_baseline_input_digest = tsContext.baselineDigest;
    if (tsContext.lastVerifiedDigest) {
      facts.ts_last_verified_input_digest = tsContext.lastVerifiedDigest;
    }
  }

  if (eventType === 'tool_result' && cwd) {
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
        const cleanTypecheckCmd = isNonCheckTsCommand(runCommandForObs)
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
            !isNonCheckTsCommand(cleanTypecheckCmd),
        );

        facts.ts_typecheck_verified = verified;
        facts.ts_typecheck_digest = endDigest;
        if (startDigest) facts.ts_typecheck_start_digest = startDigest;
        facts.ts_typecheck_end_digest = endDigest;
        facts.ts_typecheck_covers_changed_projects = coverage.covers;
        if (passed && startDigest === endDigest && coverage.uncovered?.length) {
          facts.ts_typecheck_uncovered_files = listFiles(coverage.uncovered);
        }
        facts.ts_typecheck_command = cleanTypecheckCmd.slice(0, 4096);
        runCommandForObs = cleanTypecheckCmd;

        if (verified) {
          facts.ts_last_verified_input_digest = endDigest;
          tsContext?.onTsState?.({ type: 'typecheck_passed', digest: endDigest });
        } else if (!passed && exitCodeDecides(cmdAnalysis, false, exitCode)) {
          tsContext?.onTsState?.({ type: 'typecheck_failed', digest: endDigest });
        }
      } else if (cmdAnalysis?.provenTypecheckSegments.length > 0 && tsDigest && gitObs && !isError && exitCode === 0 &&
          !cancelled && !timedOut && tsContext?.startDigest === tsDigest) {
        const segments = cmdAnalysis.provenTypecheckSegments;
        const changedFiles = [...(gitObs.changed_files ?? []), ...(gitObs.untracked_files ?? [])];
        if (evaluateTsTypecheckCoverage(repoRoot, segments, changedFiles).covers && !isNonCheckTsCommand(segments[0].raw)) {
          Object.assign(facts, {
            ts_typecheck_verified: true,
            ts_typecheck_digest: tsDigest,
            ts_typecheck_start_digest: tsDigest,
            ts_typecheck_end_digest: tsDigest,
            ts_typecheck_covers_changed_projects: true,
            ts_typecheck_command: segments[0].raw.slice(0, 4096),
            ts_last_verified_input_digest: tsDigest,
          });
          tsContext.onTsState?.({ type: 'typecheck_passed', digest: tsDigest });
        }
      } else if (cmdAnalysis?.escapedCheckout && cmdAnalysis.tsTypecheckSegments.length > 0 && tsDigest) {
        facts.ts_typecheck_verified = false;
        facts.ts_typecheck_covers_changed_projects = false;
      }

      const useTsRevision = Boolean(tsDigest && (cmdAnalysis?.isTypecheck || isPendingEsmRerun));
      // A failed PowerShell check may revoke a pass even when its full
      // syntax cannot earn one. A pipeline's exit status alone is ambiguous.
      const knownMixFailure = powerShellMix?.command === command &&
        (isError || (exitCode != null && exitCode !== 0)) &&
        (!powerShellMix.needsSummary || hasExUnitFailures(outputText));
      const mixDir = elixirContext && (mixFolder(command, cwd) ??
        (knownMixFailure && powerShellMix.verifiesInputs ? resolveInsideCheckout(repoRoot, cwd).relPath : null));
      const mixCheck = mixDir != null && (!elixirContext.projects?.required?.size || elixirContext.projects.required.has(mixDir));
      const tr = captureTestRun
        ? extractTestRunObservation({
            command: runCommandForObs,
            isError,
            exitCode,
            cancelled,
            timedOut,
            outputText,
            outputTruncated,
            revisionSha256: mixCheck ? facts.elixir_input_digest : useTsRevision ? tsDigest : gitRevSha,
            cwd,
            target: typecheckTarget,
            allowExactCommand: isPendingEsmRerun,
            knownMixFailure,
          })
        : null;
      if (mixCheck && facts.elixir_input_digest && !elixirContext.projects?.removed) {
        const digest = facts.elixir_input_digest;
        if (!elixirStartDigest || !Number.isSafeInteger(exitCode)) {
          missing.push('elixir_check_incomplete');
        }
        const stable = Boolean(elixirStartDigest && digest === elixirStartDigest);
        // A check spanning an edit says nothing about the resulting revision.
        if (!stable && tr) {
          tr.passed = null;
          delete tr.revision_sha256;
          delete tr.passed_cases;
          delete tr.cases_omitted;
          delete tr.failed_cases;
        }
        const { required, passed } = elixirContext.projects ?? {};
        const failed = !cancelled && !timedOut && tr?.passed === false;
        if (stable && required?.size) {
          if (failed) passed.delete(mixDir);
          if (tr?.passed === true) passed.add(mixDir);
        }
        const covered = !required?.size || [...required].every(dir => passed.has(dir));
        recordCheck('elixir', elixirContext, {
          stable, passed: tr?.passed === true && covered, failed,
        }, facts);
      }
      if (tr) {
        if (isPendingEsmRerun && !facts.ts_inputs_untracked && (!tsDigest || tsContext.startDigest !== tsDigest)) {
          tr.passed = false;
          missing.push('esm_import_unstable_inputs');
        }
        if (cmdAnalysis?.isTypecheck && tr.passed === false) {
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

  if (elixirContext) noteUnverifiedInputs('elixir', elixirContext, eventType, finishStatus, facts);
  for (const check of fileChecks) {
    const { prefix } = check;
    const digest = facts[`${prefix}_input_digest`];
    if (eventType === 'tool_result' && tool === 'bash' && shellCommand && cwd && digest && !cancelled && !timedOut) {
      const { passing, failed, attempted, cannotRun, folder: unavailableDir } =
        fileCheckOutcome(check, { command: shellCommand, cwd, isError, exitCode, outputText, testRuns });
      // A check that started before an edit says nothing about the files after it.
      const stable = fileStartDigests?.get(prefix) === digest;
      if (cannotRun && (check.tool !== 'flutter' || stable)) {
        if (!check.projects.required?.size) check.shared.cannotRun = cannotRun;
        else if (!unresolvedFailure(check, digest + ':' + unavailableDir)) {
          check.projects.unavailable.set(unavailableDir, cannotRun);
        }
      }
      if (passing || failed) {
        check.shared.canRun = true;
        const { required, passed } = check.projects;
        for (const { folder, tokens } of stable ? passing ?? attempted : []) {
          const key = required?.size ? digest + ':' + folder : digest;
          // A successful build in a sibling cannot settle failed tests here.
          if (check.tool === 'flutter') {
            const result = [digest, folder, tokens.includes('analyze') ? 'analyze' : 'test', failed ? 'failed' : 'passed'];
            applyFlutterResult(check.shared, result);
            if (folder.length <= 1024) facts[`${prefix}_flutter_result`] = result;
          } else {
            recordTestOutcome(check, facts, key, testScope(tokens), failed);
          }
          if (required?.size) {
            check.projects.unavailable.delete(folder);
            if (failed) passed.delete(folder);
            else if (!unresolvedFailure(check, key)) passed.add(folder);
          }
        }
        const covered = required?.size ? [...required].every(dir => passed.has(dir)) : !unresolvedFailure(check, digest);
        recordCheck(prefix, check, { stable, passed: Boolean(passing && covered), failed }, facts);
      }
    }
    noteUnverifiedInputs(prefix, check, eventType, finishStatus, facts);
    const reason = listed && fileCheckMissing(check, cwd, listed.root);
    if (reason) facts[`${prefix}_checker_missing`] = reason;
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
}
