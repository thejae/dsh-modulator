// Pure, deterministic helper utilities for Pi Modulator v2 detectors.
// Zero external dependencies; never touches filesystem, git, clock, network, or models.

import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { canonicalJson, globMatch } from '../contracts/patterns.mjs';
import {
  isCurrentDirectoryTool, npxCommandIndex, parseNpmArgs, parseShellCommand, pnpmLocalOptionWidth, testCaseName, testCheckKey,
} from '../shell-command.mjs';

export const LOOKUP_TOOLS = new Set(['read', 'grep', 'find', 'ls']);
export const EDIT_TOOLS = new Set(['edit', 'write']);
export const SHELL_TOOLS = new Set(['bash', 'shell']);

export const RE_SHELL_LOOKUP =
  /^\s*(?:cd\s+[^;&|]+(?:&&|;)\s*)?(?:cat|sed\s+-n|head|tail|grep|rg|ls|find|nl|awk|wc|pwd|stat|file|tree|git\s+(?:status|diff|log|show|rev-parse|branch|ls-files))\b/;

export const RE_SHELL_REWRITE =
  /(?:^|[;&|]\s*)(?:sed\s+-[a-zA-Z]*i|perl\s+-[a-zA-Z]*i|apply_patch\b|git\s+apply\b)|(?:^|[\s;|&])(?:cat|printf|echo)\b[^;&|\n]*>{1,2}\s*(?!\/dev\/null\b)\S+\.(?:c|cc|cpp|h|hpp|mjs|cjs|js|jsx|ts|mts|cts|tsx|ex|exs|py|rb|rs|go|java|kt|sql|y|l|pl|json|ya?ml|toml|md|sh|css|html)\b|\btee\s+(?:-a\s+)?(?!\/dev\/null\b)\S+\.(?:c|cc|cpp|h|hpp|mjs|cjs|js|jsx|ts|mts|cts|tsx|ex|exs|py|rb|rs|go|java|kt|sql|json|ya?ml|toml|md|sh)\b|\b(?:write_text|writeFileSync|writeFile)\s*\(|open\s*\([^)]*['"][wa]['"]/;

export const RE_PATH_NOT_FOUND =
  /\bENOENT\b|No such file or directory|cannot access\b.*No such file|cannot stat\b.*No such file|file not found|path does not exist|does not exist:/i;

export const RE_EDIT_MISMATCH =
  /old\s?_?text|exact text|did not match|does not match|could not find oldstring\b|could not find\b[\s\S]{0,80}\b(?:replace|match|text)|not found in file|no match found/i;

// Pi names oldText in a batch, but a single ambiguous edit uses this wording.
export const RE_PI_DUPLICATE_EDIT = /^Found \d+ occurrences of the text in .+\. The text must be unique\./;

export const RE_TEST_FILE =
  /(?:^|\/)(?:tests?|__tests__|spec|specs)\/|(?:^|\/)[^/]+(?:\.test|\.spec|_test|_spec)\.[^./]+$/i;

// TypeScript accepts long and short option names with either one or two dashes.
const TS_SKIP_CHECK = /--?(?:help|h|\?|all|version|v|showConfig|listFilesOnly|transpileOnly|noCheck|init|dry|clean)/i;
export const RE_TS_NON_CHECK_FLAG = new RegExp('^' + TS_SKIP_CHECK.source + '(?:=.*)?$', 'i');
export const RE_TS_BUILD_FLAG = /^--?b(?:uild)?$/i;
// A path or scoped package consumed by an option is neither a project operand
// nor a response file. Include the value-taking build and watch options.
const TS_VALUE_FLAG = new RegExp('--?(?:' + [
  'p|project|types|typeRoots|baseUrl|outDir|outFile|rootDir|declarationDir|tsBuildInfoFile',
  'm|module|moduleResolution|moduleDetection|moduleSuffixes|customConditions|importsNotUsedAsValues',
  't|target|lib|jsx|jsxFactory|jsxFragmentFactory|jsxImportSource|reactNamespace|maxNodeModuleJsDepth',
  'newLine|sourceRoot|mapRoot|out|charset|ignoreDeprecations|generateTrace|generateCpuProfile|locale',
  'watchFile|watchDirectory|fallbackPolling|excludeDirectories|excludeFiles',
].join('|') + ')', 'i');
export const RE_TS_VALUE_FLAG = new RegExp('^' + TS_VALUE_FLAG.source + '$', 'i');
export const RE_NON_CHECK_TS_CMD = new RegExp([
  String.raw`(?:^|\s)${TS_SKIP_CHECK.source}(?=[\s=;&|]|$)`,
  // In build mode -d means dry run. Otherwise it requests declarations.
  String.raw`(?:^|\s)--?b(?:uild)?\s+(?:[^\s;&|]+\s+)*--?d(?=[\s;&|]|$)`,
  String.raw`\b(?:vue-)?tsc(?:\.(?:cmd|ps1|exe))?\s+(?:[^\s;&|]+\s+)*(?<!\s${TS_VALUE_FLAG.source}\s+)@\S`,
  String.raw`\b(?:tsx|esbuild|swc)\b|\bts-node\b[^\n]*--transpile-only\b|\bnode\b[^\n]*--experimental-strip-types\b`,
].join('|'), 'i');

// npm consumes --all before its separator and npx before its executable.
// TypeScript treats the same flag as help when it reaches the compiler.
export function isNonCheckTsCommand(command) {
  if (!RE_NON_CHECK_TS_CMD.test(command)) return false;
  if (!command.includes('--all')) return true;
  const segments = parseShellCommand(command)?.segments;
  if (segments?.length !== 1 || segments[0].filters.length) return true;
  const { tokens } = segments[0];
  const start = tokens.findIndex(arg => !/^[A-Za-z_]\w*=/.test(arg));
  if (start < 0) return true;
  const invocation = tokens.slice(start);
  const tool = posix.basename(invocation[0]);
  let end;
  if (tool === 'npx') {
    end = npxCommandIndex(invocation);
    if (end >= invocation.length) return true;
  } else if (tool === 'npm' && invocation.some(arg => /^(?:run|run-script|test|t|exec|x)$/.test(arg))) {
    const separator = invocation.indexOf('--');
    end = separator < 0 ? invocation.length : separator;
  } else {
    return true;
  }
  const args = invocation.filter((arg, i) => i >= end || !/^--all(?:=|$)/.test(arg));
  return RE_NON_CHECK_TS_CMD.test(args.join(' '));
}

export const RE_TS_COMPILER_CMD =
  /(?:^|[;&|]\s*)(?:npx\s+|pnpm\s+(?:exec\s+)?|yarn\s+|bunx\s+|(?:\S*\/)?)?(?:tsc|vue-tsc)(?=[\s;&|<>]|$)/;

// Match installed entry points and Bun's versioned cache. A project can have its own typescript/lib/tsc.js.
function isCompilerFile(file) {
  const path = file.replaceAll('\\', '/');
  return /(?:^|\/)node_modules\/\.bin\/(?:vue-)?tsc$/.test(path) ||
    /(?:^|\/)(?:node_modules\/typescript|cache\/typescript@\d[^/]*)\/(?:bin\/tsc|lib\/tsc\.js)$/.test(path) ||
    /(?:^|\/)(?:node_modules\/vue-tsc|cache\/vue-tsc@\d[^/]*)\/bin\/vue-tsc\.js$/.test(path);
}

// Even a single-word option can replace the script (--eval=...) or change the project (--cwd=...).
const RE_NODE_PLAIN_OPTION = /^--(?:max[-_]old[-_]space[-_]size=\d+|no-warnings|no-deprecation|enable-source-maps|bun)$/;

/** Index of the compiler in `node …/typescript/lib/tsc.js`, also with `bun`, or -1. */
export function nodeCompilerIndex(tokens) {
  const tool = posix.basename((tokens[0] ?? '').replaceAll('\\', '/')).toLowerCase().replace(/\.exe$/, '');
  if ((tool !== 'node' && tool !== 'bun') || isCurrentDirectoryTool(tokens[0])) return -1;
  let i = 1;
  while (RE_NODE_PLAIN_OPTION.test(tokens[i] ?? '')) i += 1;
  if (tool === 'bun' && tokens[i] === 'run') i += 1;
  return isCompilerFile(tokens[i] ?? '') ? i : -1;
}

// For historical runs without a target, identify the binary after package
// manager options. Only the adapter can establish project coverage.
export function isCompilerCommand(command) {
  if (RE_TS_COMPILER_CMD.test(command)) return true;
  if (!/\b(?:p?npm|node|bun)\b/.test(command)) return false;
  return parseShellCommand(command)?.segments.some(({ tokens, wordExpansionTail = 0 }) => {
    let i = tokens.findIndex(arg => !/^[A-Za-z_]\w*=/.test(arg));
    if (i < 0) return false;
    if (nodeCompilerIndex(tokens.slice(i)) > 0) return true;
    const tool = posix.basename(tokens[i++]);
    if (tool === 'npm') {
      const [sub, bin] = parseNpmArgs(tokens.slice(i), { includeSubcommand: true })?.forwarded ?? [];
      return (sub === 'exec' || sub === 'x') && /^(?:vue-)?tsc$/.test(bin);
    }
    if (tool !== 'pnpm') return false;
    while (tokens[i]?.startsWith('-')) {
      const literalWords = tokens.length - wordExpansionTail - i;
      const width = tokens[i] === '-C' ? 2 : pnpmLocalOptionWidth(tokens[i], tokens[i + 1], literalWords);
      if (!width) return false;
      i += width;
    }
    if (tokens[i] === 'exec') i += 1;
    return /^(?:vue-)?tsc$/.test(tokens[i]);
  }) ?? false;
}

export const RE_MIX_NO_RESULT =
  /(?:^|\s)(?:--help|-h|--version|-v|--list|--return-errors|--dry-run|--profile-require)(?=[=\s]|$)|(?:^|\s)--exit-status(?:=|\s+)0+(?:\s|$)|\bmix\s+help\b/;

// Tests against an existing build still report regressions, but cannot verify edited source.
export const RE_ELIXIR_NON_CHECK_CMD = new RegExp(RE_MIX_NO_RESULT.source + String.raw`|(?:^|\s)--no-compile(?=[=\s]|$)`);

// Settings that change where Mix builds or whether it goes online, not what it checks.
const RE_MIX_SETTING = /^(?:MIX_ENV|MIX_OFFLINE|HEX_OFFLINE|MIX_BUILD_PATH|MIX_BUILD_ROOT|MIX_DEPS_PATH|HEX_HOME|MIX_HOME|MIX_QUIET)=[\w./:@+-]+$/;

// Accept one simple Mix check, or several joined by `&&`. The shell parser removes wrappers
// that preserve the exit status and `2>&1`, and marks a pipe or `;` that can hide a failure.
export function mixCheckCommand(command, cwd) {
  const text = command?.trim();
  if (!text || /[^\w./:=@+ \t-]/.test(text.replace(/ 2>&1(?=\s|$)| && /g, ' ')) || RE_ELIXIR_NON_CHECK_CMD.test(text)) return null;
  const checks = parseShellCommand(text, cwd)?.segments.map(({ tokens, masked }) => {
    const start = tokens.findIndex(token => !RE_MIX_SETTING.test(token));
    if (masked || start < 0 || isCurrentDirectoryTool(tokens[start], cwd)) return null;
    const check = tokens.slice(start).join(' ');
    return /^(?:[\w./:+-]+\/)?mix (?:compile|test)(?: [\w./:=@+-]+)*$/.test(check) ? tokens.join(' ') : null;
  });
  return checks?.length && checks.every(Boolean) ? checks.join(' && ') : null;
}

export const RE_EXECUTION_CMD =
  /(?:^|[;&|]\s*)(?:[A-Z_][A-Z0-9_]*=\S+\s+)*(?:(?:\S*\/)?(?:node|npm|pnpm|yarn|bun|npx|tsx|tsc|vitest|jest|mocha|ava|tap|mix|elixir|iex|pytest|python3?|ruby|bundle|rspec|cargo|go|make|ctest|psql|initdb|pg_ctl|sqlite3|curl|sh|bash|zsh)\b|\.\/[^\s;&|]+)/;

// Commands that manage files or Git and say nothing about whether the code works.
const RE_SHELL_HOUSEKEEPING =
  /^\s*(?:git|cd|mkdir|rm|mv|cp|touch|chmod|echo|printf|export|set|which|sleep|kill)\b/;

// Code whose behavior a check can exercise. Documentation, data, styles and lock files are not here.
export const RE_SOURCE_FILE =
  /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|rs|go|java|kt|scala|swift|cs|php|c|cc|cpp|h|hpp|exs?|pl|sql|sh)$/i;

export const RE_DEFECT_LANGUAGE =
  /\b(?:crash(?:es|ed|ing)?|uncaught|unhandled|exception|panic|segfault|data\s+loss|corrupt(?:s|ed|ion)?|race\s+condition|deadlock|infinite\s+loop|memory\s+leak|sql\s+injection|xss|csrf|bypass(?:es|ed)?|vulnerab(?:le|ility)|violat(?:es|ed|ing)\s+(?:the\s+)?spec|breaks?\s+(?:the\s+)?(?:spec|contract|api|behavior|invariant)|wrong\s+(?:result|value|output|status|exit\s+code)|incorrect(?:ly)?|null\s+deref|undefined\s+behavior|fails?\s+(?:when|if|on|to)\b|broken\b|regression\b|defect\b|bug\b)/i;

export const TS_INPUT_GLOBS = Object.freeze([
  '**/*.ts',
  '**/*.mts',
  '**/*.cts',
  '**/*.tsx',
  '**/tsconfig*.json',
  '**/package.json',
]);

export const ELIXIR_INPUT_GLOBS = Object.freeze([
  '**/*.ex',
  '**/*.exs',
  '**/mix.exs',
  '**/config/*.exs',
]);

/**
 * Normalize a repository-relative path for deterministic comparisons.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizePath(value) {
  if (typeof value !== 'string') return '';
  const path = value.trim().replace(/\\/g, '/');
  if (!path) return '';
  const normalized = posix.normalize(path);
  return normalized.length > 1 ? normalized.replace(/\/$/, '') : normalized;
}

/** The path of an event, or of the origin of a check, as Git lists it. The model can reach the file through a link. */
export function gitPath(event) {
  return normalizePath(event.real_path ?? event.observations?.facts?.real_path ?? event.path);
}

/**
 * Pure POSIX dirname helper (no node:path OS variance).
 * @param {string} p
 * @returns {string}
 */
export function dirnamePosix(p) {
  const norm = normalizePath(p);
  const idx = norm.lastIndexOf('/');
  return idx <= 0 ? '' : norm.slice(0, idx);
}

/**
 * Pure POSIX basename helper.
 * @param {string} p
 * @returns {string}
 */
export function basenamePosix(p) {
  const norm = normalizePath(p);
  const idx = norm.lastIndexOf('/');
  return idx === -1 ? norm : norm.slice(idx + 1);
}

/**
 * Build a normalized structured detector result.
 * Guarantees `facts` only contains primitive `string | number | boolean` values
 * and `matched` is never true when `unknown` is true.
 *
 * @param {boolean} matched
 * @param {{ unknown?: boolean, facts?: Record<string, string|number|boolean> }} [options]
 * @returns {{ matched: boolean, unknown?: boolean, facts?: Record<string, string|number|boolean> }}
 */
export function detectorResult(matched, options = {}) {
  const isUnknown = Boolean(options.unknown);
  const out = { matched: isUnknown ? false : Boolean(matched) };
  if (isUnknown) {
    out.unknown = true;
  }
  if (options.facts && typeof options.facts === 'object') {
    const clean = {};
    for (const [k, v] of Object.entries(options.facts)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        clean[k] = v;
      } else if (Array.isArray(v)) {
        clean[k] = v.map((item) => String(item)).join(', ');
      }
    }
    if (Object.keys(clean).length > 0) {
      out.facts = clean;
    }
  }
  return out;
}

/**
 * Convenience constructor for `{ matched: false, unknown: true }`.
 * @param {Record<string, string|number|boolean>} [facts]
 */
export function unknownResult(facts) {
  return detectorResult(false, { unknown: true, ...(facts ? { facts } : {}) });
}

/**
 * Report a check that nothing in this project can verify. A trigger opens no obligation for it,
 * and the engine closes an open one as unknown.
 * @param {string} reason
 */
export function unverifiableResult(reason) {
  return { matched: false, unknown: true, unverifiable: true, detail: `This project has ${reason}, so the check cannot be verified.` };
}

/**
 * Check if an event represents a cancelled or timed-out action/finish.
 * Cancelled or timed-out events must never count as a passing check.
 * @param {object} event
 * @returns {boolean}
 */
export function isCancelledOrTimedOut(event) {
  if (!event || typeof event !== 'object') return false;
  return (
    event.cancelled === true ||
    event.timed_out === true ||
    event.finish_status === 'cancelled' ||
    event.finish_status === 'timeout'
  );
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Evaluate whether a `tool_result` left stack inputs changed and unverified.
 * Interrupted shell/edit calls still report confirmed on-disk digest changes
 * (or confirmed no-ops), while returning `unknown` if the digest or a
 * conclusive comparison reference is missing.
 */
export function evaluateInputDigestChange(
  event,
  { current, previous, baseline, verified, missingKey },
) {
  const interrupted = isCancelledOrTimedOut(event);
  const hasCurrent = isNonEmptyString(current) && !(missingKey && hasMissingObservation(event, [missingKey]));
  const hasPrevious = isNonEmptyString(previous);
  const hasBaseline = isNonEmptyString(baseline);
  const hasVerified = isNonEmptyString(verified);

  if (interrupted) {
    const canCompare =
      event?.type === 'tool_result' &&
      (SHELL_TOOLS.has(event.tool) || EDIT_TOOLS.has(event.tool)) &&
      hasCurrent;
    if (!canCompare) return unknownResult();
    if (hasPrevious && current === previous) return detectorResult(false);
    if (hasVerified) return detectorResult(current !== verified);
    if (hasBaseline) return detectorResult(current !== baseline);
    return unknownResult();
  }

  if (!hasCurrent) return detectorResult(false);
  // An unchanged command must not restart the verification window.
  if (hasPrevious && current === previous) return detectorResult(false);
  if (hasVerified) return detectorResult(current !== verified);
  if (hasBaseline) return detectorResult(current !== baseline);
  return detectorResult(false);
}

/**
 * Start of the fact names for one `files_edited` rule. The adapters and the detectors derive it from
 * the rule's parameters, so evidence recorded for other files or commands never answers this rule.
 */
export function fileCheckPrefix(whenParams, expectParams) {
  const id = canonicalJson([whenParams ?? null, expectParams ?? null]);
  return `files_${createHash('sha256').update(id).digest('hex').slice(0, 12)}`;
}

/**
 * Evaluate a tool result for a trigger on stack inputs or on the files of a rule: a failed rerun
 * took back a passed check, or the inputs changed and nothing verified them.
 */
export function evaluateInputs(event, prefix) {
  const facts = event?.observations?.facts ?? {};
  const current = facts[`${prefix}_input_digest`];
  const baseline = facts[`${prefix}_baseline_input_digest`];
  // A failed rerun can invalidate a previously satisfied check without another edit.
  if (facts[`${prefix}_check_invalidated`] && current && baseline && current !== baseline) return detectorResult(true);
  return evaluateInputDigestChange(event, {
    current,
    previous: facts[`${prefix}_previous_input_digest`],
    baseline,
    verified: facts[`${prefix}_last_verified_input_digest`],
    missingKey: `${prefix}_input_digest`,
  });
}

/**
 * Check whether adapter explicitly recorded one or more missing observations.
 * @param {object} event
 * @param {string[]} [names]
 * @returns {boolean}
 */
export function hasMissingObservation(event, names = []) {
  const missing = event?.observations?.missing_observations;
  if (!Array.isArray(missing) || missing.length === 0) return false;
  if (names.length === 0) return true;
  return missing.some((entry) => names.some((n) => entry === n || entry.includes(n)));
}

/**
 * Safely extract detector parameters from `paramsOrOrigin`.
 * @param {unknown} paramsOrOrigin
 * @returns {Record<string, any>}
 */
export function extractParams(paramsOrOrigin) {
  if (!paramsOrOrigin || typeof paramsOrOrigin !== 'object') return {};
  if (paramsOrOrigin.params && typeof paramsOrOrigin.params === 'object') {
    return paramsOrOrigin.params;
  }
  return paramsOrOrigin;
}

/**
 * Safely extract triggering origin metadata for expectation detectors.
 * Supports `state.origin`, `paramsOrOrigin.origin`, or direct origin object.
 * @param {object} [state]
 * @param {object} [paramsOrOrigin]
 * @returns {object | null}
 */
export function extractOrigin(state, paramsOrOrigin) {
  if (state?.origin && typeof state.origin === 'object') {
    return state.origin;
  }
  if (paramsOrOrigin?.origin && typeof paramsOrOrigin.origin === 'object') {
    return paramsOrOrigin.origin;
  }
  if (
    paramsOrOrigin &&
    typeof paramsOrOrigin === 'object' &&
    (typeof paramsOrOrigin.path === 'string' ||
      typeof paramsOrOrigin.command === 'string' ||
      typeof paramsOrOrigin.seq === 'number' ||
      typeof paramsOrOrigin.turn === 'number' ||
      typeof paramsOrOrigin.rule_id === 'string' ||
      typeof paramsOrOrigin.call_id === 'string' ||
      Array.isArray(paramsOrOrigin.regressed_cases))
  ) {
    return paramsOrOrigin;
  }
  return null;
}

/**
 * Extract recorded session event history array from state.
 * @param {object} [state]
 * @returns {object[]}
 */
export function getHistoryEvents(state) {
  if (Array.isArray(state?.history)) return state.history;
  if (Array.isArray(state?.events)) return state.events;
  if (Array.isArray(state?.recentEvents)) return state.recentEvents;
  return [];
}

/**
 * Combine history events with the current event without duplicating the same seq.
 * @param {object} event
 * @param {object} [state]
 * @returns {object[]}
 */
export function getEventsIncludingCurrent(event, state) {
  const history = getHistoryEvents(state);
  if (!event || typeof event !== 'object') return history;
  // The engine may already include a summary of this event without its observations.
  const earlier = history.filter((item) =>
    item !== event && (typeof event.seq !== 'number' || typeof item?.seq !== 'number' || item.seq < event.seq));
  return [...earlier, event];
}

function invalidatesGitSnapshot(event) {
  return hasMissingObservation(event, ['git']) ||
    (event?.type === 'tool_result' && event.is_error === false &&
      (EDIT_TOOLS.has(event.tool) || (SHELL_TOOLS.has(event.tool) && RE_SHELL_REWRITE.test(event.command ?? ''))));
}

/**
 * Retrieve the current git diff SHA-256 from the event, state, or latest history git observation.
 * Returns `null` if a successful edit occurred after the last recorded git digest (so stale
 * pre-edit digests can never be reused).
 * @param {object} event
 * @param {object} [state]
 * @returns {string | null}
 */
export function getLatestDiffSha256(event, state) {
  if (hasMissingObservation(event, ['git'])) return null;
  if (typeof event?.observations?.git?.diff_sha256 === 'string' && event.observations.git.diff_sha256.length > 0) {
    return event.observations.git.diff_sha256;
  }
  if (invalidatesGitSnapshot(event)) return null;
  // An explicit null means the engine invalidated the snapshot (for example
  // on a HEAD change). Do not resurrect an older digest from history.
  if (state?.currentDiffSha256 === null) return null;
  const history = getHistoryEvents(state);
  for (let i = history.length - 1; i >= 0; i--) {
    const ev = history[i];
    if (!ev || ev.seq >= event?.seq) continue;
    if (hasMissingObservation(ev, ['git'])) return null;
    const sha = ev.observations?.git?.diff_sha256 ?? ev.diff_sha256;
    if (typeof sha === 'string' && sha.length > 0) {
      return state?.currentDiffSha256 ?? sha;
    }
    if (invalidatesGitSnapshot(ev)) return null;
  }
  return state?.currentDiffSha256 ?? state?.lastDiffSha256 ?? null;
}

/**
 * True if a path matches any glob in the provided list.
 * @param {string} targetPath
 * @param {readonly string[]} globs
 * @returns {boolean}
 */
export function matchesAnyGlob(targetPath, globs) {
  const norm = normalizePath(targetPath);
  if (!norm) return false;
  return globs.some((pattern) => globMatch(pattern, norm));
}

/**
 * True if a tool_result event represents a lookup-only call (read/grep/find/ls or read-only bash).
 * @param {object} event
 * @returns {boolean}
 */
export function isLookupEvent(event) {
  if (!event || typeof event !== 'object') return false;
  if (LOOKUP_TOOLS.has(event.tool)) return true;
  if (SHELL_TOOLS.has(event.tool) && typeof event.command === 'string') {
    return RE_SHELL_LOOKUP.test(event.command) && !RE_SHELL_REWRITE.test(event.command);
  }
  return false;
}

/**
 * True if an event represents an actual code/test/probe execution (not read-only lookup).
 * @param {object} event
 * @returns {boolean}
 */
export function isExecutionEvent(event) {
  if (event?.type !== 'tool_result' || isCancelledOrTimedOut(event)) return false;
  const runs = event.observations?.test_runs;
  if (Array.isArray(runs) && runs.some((tr) => tr && (tr.passed === null || typeof tr.passed === 'boolean') && tr.exit_code !== null)) {
    return true;
  }
  if (SHELL_TOOLS.has(event.tool) && typeof event.command === 'string') {
    const cmd = event.command.trim();
    if (!cmd) return false;
    return RE_EXECUTION_CMD.test(cmd);
  }
  return false;
}

const withoutHeredocs = (command) =>
  command.replace(/<<-?[ \t]*(['"]?)(\w+)\1([^\n]*)\n(?:[\s\S]*?\n)?[ \t]*\2(?=[\s)]|$)/g, '$3');

/**
 * What a shell command does, read without the contents of its heredocs and quotes: `edits` is the
 * text that can name the files it rewrites, or null, and `rest` is what runs after that edit.
 */
function readShellCommand(command) {
  const outline = withoutHeredocs(command).replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""');
  const after = (match) => (match ? outline.slice(match.index + match[0].length) : '');
  const rewrite = RE_SHELL_REWRITE.exec(outline);
  if (rewrite) return { edits: withoutHeredocs(command), rest: after(rewrite) };
  // An inline script that writes a file. The interpreter that runs it is not a check.
  if (RE_SHELL_REWRITE.test(command)) return { edits: command, rest: after(RE_EXECUTION_CMD.exec(outline)) };
  return { edits: null, rest: outline };
}

// Asks whether the model tried to check its work, so the result does not matter. An unknown
// command counts, because it can be a build tool that is not listed anywhere here.
function isCheckAttempt(event) {
  const recordedRun = Boolean(event.observations?.test_runs?.length);
  if (!SHELL_TOOLS.has(event.tool)) return recordedRun;
  if (typeof event.command !== 'string') return true;
  const { edits, rest } = readShellCommand(event.command);
  // A recorded run can precede the edit in the same call, as in `pytest && sed -i ...`.
  if (recordedRun && edits === null) return true;
  if (rest.split('\n').some((line) => RE_EXECUTION_CMD.test(line))) return true;
  return edits === null && rest.split(/\n|&&|;/)
    .some((text) => text.trim() && !RE_SHELL_LOOKUP.test(text) && !RE_SHELL_HOUSEKEEPING.test(text));
}

/**
 * Source files that the model edited after its last attempt to run a check, for a finish attempt
 * with a Git observation. Only files in the change count: Git leaves out ignored files, files
 * outside the checkout, and edits that were undone. A shell command counts as an edit of the
 * changed files that it names.
 * @returns {string[]}
 */
export function sourceEditedSinceCheck(event, state) {
  const results = getHistoryEvents(state).filter((ev) => ev.type === 'tool_result' && !(ev.seq >= event.seq));
  const sources = (git) => [...(git?.changed_files ?? []), ...(git?.untracked_files ?? [])]
    .filter((file) => RE_SOURCE_FILE.test(file));
  const { git, facts } = event.observations;
  const files = new Set();
  for (const ev of results.slice(results.findLastIndex(isCheckAttempt) + 1)) {
    if (ev.is_error || ev.cancelled) continue;
    const seen = ev.observations?.git;
    // A later commit takes the file out of the uncommitted changes, but not out of the work.
    const changed = seen?.head_sha === git.head_sha ? sources(git) : [...sources(git), ...sources(seen)];
    const path = EDIT_TOOLS.has(ev.tool) ? gitPath(ev) : null;
    const command = SHELL_TOOLS.has(ev.tool) ? readShellCommand(ev.command ?? '').edits : null;
    const isEdited = (file) => {
      if (path === null) return command?.includes(basenamePosix(file));
      // Pi reports the folder of its session in the repository, so a relative path names one file.
      if (facts?.session_folder && !/^(?:\/|[A-Za-z]:)/.test(path)) return file === normalizePath(`${facts.session_folder}/${path}`);
      return `/${path}`.endsWith(`/${file}`) || `/${file}`.endsWith(`/${path}`);
    };
    for (const file of changed) if (isEdited(file)) files.add(file);
  }
  return [...files].sort();
}

/**
 * Derive consecutive single-call turn streak ending at `event.turn` from state or history.
 * Returns `null` when neither precomputed state nor history is available.
 * @param {object} event
 * @param {object} [state]
 * @returns {number | null}
 */
export function getSingleCallStreak(event, state) {
  if (typeof state?.singleCallStreak === 'number') return state.singleCallStreak;
  if (typeof state?.single === 'number') return state.single;

  const history = getHistoryEvents(state);
  if (history.length === 0) {
    if (typeof event?.turn_call_count === 'number') {
      return event.turn_call_count === 1 ? 1 : 0;
    }
    return null;
  }

  const events = getEventsIncludingCurrent(event, state).filter(
    (e) => e && e.type === 'tool_result' && (!event?.phase || e.phase === event.phase),
  );
  if (events.length === 0) return null;

  const byTurn = new Map();
  for (const e of events) {
    const turn = typeof e.turn === 'number' ? e.turn : -1;
    if (turn < 0) continue;
    const prev = byTurn.get(turn) ?? { count: 0, declared: null };
    prev.count += 1;
    if (typeof e.turn_call_count === 'number') {
      prev.declared = Math.max(prev.declared ?? 0, e.turn_call_count);
    }
    byTurn.set(turn, prev);
  }

  const turns = [...byTurn.keys()].sort((a, b) => a - b);
  let streak = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const info = byTurn.get(turns[i]);
    const effectiveCount = Math.max(info.count, info.declared ?? 0);
    if (effectiveCount === 1) {
      streak += 1;
    } else {
      break;
    }
  }
  return streak;
}

/**
 * Derive consecutive single-lookup turn streak ending at `event.turn` from state or history.
 * Returns `null` when neither precomputed state nor history is available.
 * @param {object} event
 * @param {object} [state]
 * @returns {number | null}
 */
export function getSingleLookupStreak(event, state) {
  if (typeof state?.singleLookupStreak === 'number') return state.singleLookupStreak;
  if (typeof state?.lookups === 'number') return state.lookups;

  const history = getHistoryEvents(state);
  if (history.length === 0) {
    if (typeof event?.turn_call_count === 'number') {
      return event.turn_call_count === 1 && isLookupEvent(event) ? 1 : 0;
    }
    return null;
  }

  const events = getEventsIncludingCurrent(event, state).filter(
    (e) => e && e.type === 'tool_result' && (!event?.phase || e.phase === event.phase),
  );
  if (events.length === 0) return null;

  const byTurn = new Map();
  for (const e of events) {
    const turn = typeof e.turn === 'number' ? e.turn : -1;
    if (turn < 0) continue;
    const list = byTurn.get(turn) ?? [];
    list.push(e);
    byTurn.set(turn, list);
  }

  const turns = [...byTurn.keys()].sort((a, b) => a - b);
  let streak = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const calls = byTurn.get(turns[i]);
    const declaredMax = calls.reduce(
      (max, c) => (typeof c.turn_call_count === 'number' ? Math.max(max, c.turn_call_count) : max),
      0,
    );
    const effectiveCount = Math.max(calls.length, declaredMax);
    if (effectiveCount === 1 && isLookupEvent(calls[0])) {
      streak += 1;
    } else {
      break;
    }
  }
  return streak;
}

/**
 * Derive total tool calls made so far in the current phase/session.
 * @param {object} event
 * @param {object} [state]
 * @returns {number | null}
 */
export function getTotalToolCalls(event, state) {
  if (typeof state?.totalCalls === 'number') return state.totalCalls;
  if (typeof state?.total === 'number') return state.total;
  const history = getHistoryEvents(state);
  if (history.length === 0) return null;
  const events = getEventsIncludingCurrent(event, state).filter(
    (e) => e && e.type === 'tool_result' && (!event?.phase || e.phase === event.phase),
  );
  return events.length;
}

/**
 * Collect test_run observations with a known result from history + current event (most
 * recent last). An unknown result (`passed: null`) must not replace earlier evidence.
 * @param {object} event
 * @param {object} [state]
 * @returns {Array<{ event: object, run: object }>}
 */
export function collectTestRuns(event, state) {
  const events = getEventsIncludingCurrent(event, state);
  const out = [];
  for (const ev of events) {
    if (!['tool_result', 'finish'].includes(ev?.type) || isCancelledOrTimedOut(ev)) continue;
    const runs = ev.observations?.test_runs;
    if (!Array.isArray(runs)) continue;
    for (const run of runs) {
      if (run && typeof run === 'object' && run.passed !== null) {
        out.push({ event: ev, run });
      }
    }
  }
  return out;
}

export function testRunPassed(run) {
  return run.passed === true && (run.exit_code == null || run.exit_code === 0) &&
    !run.failed_cases?.length;
}

export function caseNames(lines) {
  return new Set((lines ?? []).map(testCaseName).filter(Boolean));
}

// The adapters report at most 400 passed and 50 failed cases per run, so the latest run always fits.
const MAX_TEST_CHECKS = 200;
const MAX_CASES_PER_CHECK = 500;

function setNewest(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}

/**
 * Add one run with a known result to `checks`, which maps each check to its cases: failures of
 * each case since it last passed, with null for the whole check, and the latest failing line.
 * A name has an entry only after it passed in that check. Names are not compared across checks
 * because another test file can contain a new test with the same name.
 *
 * `failing` tells that the latest run of a check that passed earlier failed, and `passedRevision`
 * is the revision of its last pass. A failure that can only come from new tests does not count.
 *
 * Above a limit, the least recently run check or case is dropped. It then looks as if it never
 * passed, so a regression can be missed but not invented.
 */
export function recordTestRun(checks, run) {
  const key = testCheckKey(run.command);
  // Detectors can hold a shallow copy of `checks`, so never change its entries in place.
  const previous = checks.get(key);
  const cases = new Map(previous?.cases);
  const passedNames = caseNames(run.passed_cases);
  const failedNames = new Map((run.failed_cases ?? []).map((line) => [testCaseName(line), line]));
  failedNames.delete(null);
  // Many runners do not name passing tests, and a file that cannot load names none of its tests.
  const passedBefore = cases.has(null);
  const noneStillPass = passedBefore && ![...cases.keys()].some((name) => passedNames.has(name));
  const passed = testRunPassed(run);
  if (passed) passedNames.add(null);
  // A run that lists failed cases can contain only new tests that never passed.
  else if (run.passed === false && !run.failed_cases?.length) failedNames.set(null, undefined);

  for (const name of passedNames) {
    if (!failedNames.has(name)) setNewest(cases, name, { count: 0 }, MAX_CASES_PER_CHECK);
  }
  for (const [name, line] of failedNames) {
    // Two tests share this name, so an earlier pass can belong to the other one.
    if (passedNames.has(name)) cases.delete(name);
    else if (cases.has(name)) setNewest(cases, name, { count: cases.get(name).count + 1, line }, MAX_CASES_PER_CHECK);
  }
  // Individual tests can trade failures without the command ever passing.
  const failing = passedBefore && !passed && (noneStillPass || [...cases.values()].some(({ count }) => count > 0));
  const passedRevision = passed ? run.revision_sha256 : previous?.passedRevision;
  setNewest(checks, key, { command: run.command, cases, failing, passedRevision }, MAX_TEST_CHECKS);

  if (!passed) return;
  // A narrow run often fails, and then the whole suite passes. That settles the narrow check
  // too if the suite names every test that the narrow check is known to contain.
  for (const [other, entry] of checks) {
    const names = entry.failing ? [...entry.cases.keys()].filter((name) => name !== null) : [];
    if (names.length && names.every((name) => passedNames.has(name))) {
      checks.set(other, { ...entry, failing: false, coveredBySuite: true });
    }
  }
}

/**
 * Checks and their cases, as described in `recordTestRun`, up to and including the current event.
 * The engine supplies the earlier runs in `state.testChecks`. Without it, they come from history.
 */
export function collectTestChecks(event, state) {
  const checks = new Map(state?.testChecks);
  for (const { run } of collectTestRuns(event, state?.testChecks ? undefined : state)) recordTestRun(checks, run);
  return checks;
}

// A rerun with an unknown revision must supersede a previous pass for the same
// check. Callers decide how to report incomplete evidence after selecting it.
export function latestRunsForRevision(runs, revision, keyFor) {
  const latest = new Map();
  for (const entry of runs) {
    const { run } = entry;
    if (run.revision_sha256 && run.revision_sha256 !== revision) continue;
    const key = keyFor(run);
    if (key) latest.set(key, entry);
  }
  return [...latest.values()];
}

// Use after selecting the relevant runs. A known failure is conclusive even
// when another check lacks a revision.
export function latestRunStatus(latest) {
  if (latest.some(({ run }) => run.revision_sha256 && !testRunPassed(run))) return detectorResult(false);
  if (latest.some(({ run }) => !run.revision_sha256)) return unknownResult();
  return detectorResult(latest.length > 0);
}

/**
 * Collect changed + untracked files from current event git observation or state.
 * Returns `null` if git file list is unavailable.
 * @param {object} event
 * @param {object} [state]
 * @returns {string[] | null}
 */
export function getChangedFiles(event, state) {
  if (hasMissingObservation(event, ['git'])) return null;
  const git = event?.observations?.git;
  if (git && (Array.isArray(git.changed_files) || Array.isArray(git.untracked_files))) {
    const combined = new Set();
    for (const f of git.changed_files ?? []) combined.add(normalizePath(f));
    for (const f of git.untracked_files ?? []) combined.add(normalizePath(f));
    return [...combined].filter(Boolean).sort();
  }
  if (invalidatesGitSnapshot(event)) return null;
  if (Array.isArray(state?.changedFiles)) {
    return state.changedFiles.map(normalizePath).filter(Boolean).sort();
  }
  // Fall back to latest git observation in history
  const history = getHistoryEvents(state);
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i]?.seq >= event?.seq) continue;
    const hg = history[i]?.observations?.git;
    if (hg && (Array.isArray(hg.changed_files) || Array.isArray(hg.untracked_files))) {
      const combined = new Set();
      for (const f of hg.changed_files ?? []) combined.add(normalizePath(f));
      for (const f of hg.untracked_files ?? []) combined.add(normalizePath(f));
      return [...combined].filter(Boolean).sort();
    }
    if (invalidatesGitSnapshot(history[i])) return null;
  }
  return null;
}

/**
 * Count lines in a string deterministically.
 * @param {string} text
 * @returns {number}
 */
export function countLines(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  if (text.endsWith('\n')) count -= 1;
  return Math.max(1, count);
}
