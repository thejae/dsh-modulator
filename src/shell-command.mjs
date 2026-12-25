// Pure shell-command reading shared by adapters and detectors: what a command
// runs, whether its exit code describes each part, and what test output proves.

import { dirname, posix, relative, resolve } from 'node:path';
import { commandMatch } from './contracts/patterns.mjs';

const RE_ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const RE_DURATION = /^(?:\d+\.?\d*|\.\d+)[smhd]?$/;
const RE_NULL_REDIRECT = /^(?:[12&]?>>?|<)\/dev\/null$/;
const RE_REDIRECT_OPERATOR = /^(?:[12&]?>>?|<)$/;

// Names that Windows installers give these tools. npm and pnpm write `.cmd` and `.ps1` launchers
// for package commands, and Bun writes `.exe`. The list depends on the tool, so a project's own
// `./go.bat` or `./migrate.cmd` stays an unknown script, as does any file directly in the current
// folder. Every launcher here returns the tool's exit code. `mix.ps1` does not: see
// `readPowerShellResult`.
const RE_WINDOWS_TOOL = new RegExp('^(?:' + [
  String.raw`(npm|npx|pnpm|yarn|bun|bunx|corepack|tsc|vue-tsc|ts-node|tsx|esbuild|swc|vitest|jest|mocha|ava|cross-env(?:-shell)?|dotenvx?)(?:\.(?:cmd|ps1|exe))?`,
  String.raw`(node|go|cargo|python[\d.]*|pytest|env|sudo|g?timeout|cmd|pwsh|powershell|(?:ba|da|z|k)?sh)(?:\.exe)?`,
  String.raw`(mix|rspec|phpunit)(?:\.bat)?`,
].join('|') + ')$', 'i');

export function isCurrentDirectoryTool(token, cwd) {
  const path = token.replaceAll('\\', '/');
  if (!path.includes('/')) return false;
  if (posix.dirname(posix.normalize(path)) === '.') return true;
  return Boolean(cwd) && relative(cwd, dirname(resolve(cwd, path))) === '';
}

/** Normalize just the executable name, preserving any installation directory. */
export function withoutToolExtension(token, cwd) {
  const name = token.slice(Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\')) + 1);
  const match = RE_WINDOWS_TOOL.exec(name);
  if (!match || isCurrentDirectoryTool(token, cwd)) return token;
  // Use the same spelling for a bare tool and its Windows launcher.
  return token.slice(0, -name.length) + (match[1] ?? match[2] ?? match[3]).toLowerCase();
}

// For pattern matching only. Check identities must preserve argument spelling.
export function normalizeToolNames(text) {
  return text.replace(/[^\s;&|()<>`]+/g, token => withoutToolExtension(token));
}

/**
 * Split a command into `&&` / `;` segments. Each segment has:
 * - `tokens`: the command without `timeout`, `time`, `env` or harmless redirections
 * - `raw`: the command text before any pipe
 * - `expands` and `dynamicPath`: shell expansion can change the invocation or its file selection
 * - `expansionTail`: number of arguments from the first expansion through the end
 * - `wordExpansionTail`: same count starting at the first possible change to command arguments
 * - `filters`: tokens of each command it is piped into (`null` when unreadable)
 * - `masked`: true when overall exit code 0 does not prove this segment succeeded
 * - `timeLimited`: true when `timeout` bounds it
 *
 * Returns null for syntax whose effect on the result is not modelled: `||`,
 * background `&`, subshells, substitutions, comments, newlines, heredocs and
 * redirections to files.
 */
export function parseShellCommand(rawCommand, cwd, forwardedArgs) {
  if (typeof rawCommand !== 'string') return null;
  const trimmed = rawCommand.trim();
  if (!trimmed || trimmed.length > 4096 || /[\r\n]/.test(trimmed)) return null;

  const list = splitShellCommand(trimmed);
  if (!list || list.nested || list.commands.some(({ operator }) => ['||', '&'].includes(operator))) return null;

  // Join each pipeline again: `;` and `&&` separate segments.
  const parts = [];
  let pipeline = [];
  for (const { text, operator } of list.commands) {
    pipeline.push(text);
    if (operator === '|') continue;
    parts.push({ pipeline, separator: operator });
    pipeline = [];
  }

  let hasPipefail = false;
  const segments = [];
  for (const [index, { pipeline: [raw, ...piped] }] of parts.entries()) {
    const syntax = { expands: false, dynamicPath: false };
    const words = tokenizeShellSegment(raw, syntax);
    if (!words?.length) return null;
    // A package script can end with a launcher such as pnpm exec. Append its
    // arguments as literal tokens before identifying the nested executable.
    if (forwardedArgs?.length && index === parts.length - 1 && !piped.length) {
      if (syntax.expansionTail) syntax.expansionTail += forwardedArgs.length;
      if (syntax.wordExpansionTail) syntax.wordExpansionTail += forwardedArgs.length;
      words.push(...forwardedArgs);
    }
    const { tokens, timeLimited } = unwrapCommand(words, cwd);
    const filters = piped.map(part => tokenizeShellSegment(part));

    const head = tokens.find((t) => !RE_ENV_ASSIGN.test(t));
    // Activating a Python virtual environment only changes PATH.
    if (['source', '.'].includes(tokens[0]) && tokens.length === 2 && !piped.length && !syntax.expands &&
      /(?:^|\/)(?:bin|Scripts)\/activate$/.test(tokens[1])) continue;
    if (['exit', 'exec', 'return', 'source', '.', 'eval', 'alias', 'trap'].includes(head)) return null;
    // Compare absolute launcher paths with the directory of this segment.
    if (cwd && head === 'cd' && tokens.length === 2) cwd = resolve(cwd, tokens[1]);
    if (head === 'set') {
      if (tokens.length !== 3 || !/^-[eu]*o$/.test(tokens[1]) || tokens[2] !== 'pipefail' || filters.length) return null;
      hasPipefail = true;
    }

    segments.push({
      raw,
      ...syntax,
      tokens,
      filters,
      timeLimited,
      masked: head !== 'set' && (
        (filters.length > 0 && !hasPipefail) ||
        parts.slice(index).some((part) => part.separator === ';')
      ),
    });
  }
  return segments.length ? { segments } : null;
}

/**
 * Split a command at the operators outside quotes, substitutions and subshells. Each command has
 * its `text`, its `start` and `end` in the input, and the `operator` after it: `&&`, `||`, `;`,
 * `&`, `|`, a newline or null. `nested` is true when the command contains a
 * substitution, a subshell, a comment or an unusual redirection. Returns null when it cannot be split.
 */
export function splitShellCommand(command, onSubstitution) {
  const commands = [];
  const open = []; // Unclosed `"`, `(` and backticks.
  const substitutionDepths = [];
  let lastEscaped = -1;
  const heredocs = [];
  let nested = false;
  let start = 0;

  const add = (operator, end) => {
    const raw = command.slice(start, end);
    const text = raw.trim();
    if (text) {
      const offset = start + raw.indexOf(text);
      commands.push({ text, start: offset, end: offset + text.length, operator });
    }
    return Boolean(text);
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    const next = command[i + 1];
    const inside = open.at(-1);

    if (ch === '\\' && (inside !== '"' || (next && '"\\$`'.includes(next)))) {
      if (next === undefined) return null;
      i += 1;
      lastEscaped = i;
    } else if (ch === '`' || (ch === '$' && next === '(')) {
      nested = true;
      if (onSubstitution && ch === '$') {
        substitutionDepths.push(open.length + 1);
        onSubstitution(i, true);
      }
      if (ch === '$') i += 1;
      if (inside === ch) open.pop();
      else open.push(ch === '$' ? '(' : ch);
    } else if (ch === '"') {
      if (inside === ch) open.pop();
      else open.push(ch);
    } else if (inside === '"') {
      continue;
    } else if (ch === "'") {
      i = command.indexOf("'", i + 1);
      if (i < 0) return null;
    } else if (ch === '(') {
      nested = true;
      open.push(ch);
    } else if (ch === ')') {
      if (open.pop() !== '(') return null;
      if (onSubstitution && substitutionDepths.at(-1) === open.length + 1) {
        substitutionDepths.pop();
        onSubstitution(i, false);
      }
    } else if (ch === '#') {
      nested = true;
      if (i > 0 && (lastEscaped === i - 1 || !/[\s;&|()]/.test(command[i - 1]))) continue;
      const end = command.indexOf('\n', i);
      i = end < 0 ? command.length : end - 1;
    } else if (ch === '<' && next === '<') {
      const [operator, , delimiter] = /^<<(?:<|-?\s*(["']?)([\w.-]*)\1)/.exec(command.slice(i));
      if (delimiter) heredocs.push(delimiter);
      i += operator.length - 1;
    } else if (ch === '\n' && heredocs.length) {
      const lines = command.slice(i + 1).split('\n');
      let length = 0;
      while (heredocs.length) {
        if (!lines.length) return null;
        const line = lines.shift();
        length += line.length + 1;
        if (line.trim() === heredocs[0]) heredocs.shift();
      }
      i += length - 1; // Read the newline after the last delimiter next.
    } else if (open.length) {
      continue;
    } else if (ch === '&' && next !== '&' && (next === '>' || /[<>]/.test(command[i - 1] ?? ''))) {
      // `2>&1`, `1>&2` and `&>` are redirections; a bare `&` is a background job.
      if (next !== '>' && !(command[i - 1] === '>' && (next === '1' || next === '2'))) nested = true;
    } else if (';&|\n'.includes(ch)) {
      const double = next === ch && (ch === '&' || ch === '|');
      const operator = double ? ch + ch : ch;
      // A line can end after an operator.
      if (!add(operator, i) && ch !== '\n') return null;
      if (double || (ch === '|' && next === '&')) i += 1; // `|&` is `2>&1 |`
      start = i + 1;
    }
  }

  if (open.length) return null;
  const last = commands.at(-1);
  if (!add(null, command.length)) {
    if (last?.operator === ';' || last?.operator === '\n') last.operator = null;
    else if (last?.operator !== '&') return null;
  }
  return { commands, nested };
}

// Timing only. Inspect each substitution as its own command. Leave a word
// in its place so that arguments and quotes stay with the enclosing command.
export function exposeCommandSubstitutions(command) {
  const parents = [];
  const nested = [];
  let current = '';
  let offset = 0;
  const parsed = splitShellCommand(command, (index, opening) => {
    current += command.slice(offset, index);
    if (opening) {
      parents.push(current + '$substitution');
      current = '';
      offset = index + 2;
    } else {
      nested.push(current);
      current = parents.pop();
      offset = index + 1;
    }
  });
  // Newlines also separate commands that already end in a semicolon.
  return parsed ? [current + command.slice(offset), ...nested].join('\n') : null;
}

// Inspect each command after exposing substitutions. Quoted semicolons and
// redirects belong to the current command, unlike a pipe or a following &&.
export function timingCommands(command) {
  return splitShellCommand(command)?.commands.map(({ text }) => text);
}

/**
 * True when exit code 0 shows that the command which `pattern` names succeeded. A `*` in the
 * pattern can also match other commands in the list, such as the `true` in `npm test || true`.
 * The pattern names the shortest part of the list that matches it.
 */
export function exitCodeProves(pattern, command) {
  if (!commandMatch(pattern, command)) return false;
  const commands = splitShellCommand(command)?.commands;
  // The shell cannot run most of these. The exit code is all there is for the rest.
  if (!commands?.length) return true;

  // In a long script the exit code belongs to the last commands only.
  if (commands.length > 100) return false;

  // Only a standalone, unconditional setting can establish pipefail for later pipelines.
  // A subsequent set may turn it off, and a background list runs in a separate shell.
  let pipefail = false;
  const failureEndsList = commands.map(({ text, operator }, index) => {
    const before = commands[index - 1]?.operator;
    if (/^set\s/.test(text)) {
      pipefail = (before == null || before === ';' || before === '\n' || before === '&') &&
        operator !== '|' && /^set\s+-[eu]*o\s+pipefail$/.test(text);
    }
    if (operator === '&') pipefail = false;
    return operator === null || operator === '&&' || (operator === '|' && pipefail);
  });

  // For each first command, the last command of the shortest matching part, or -1.
  // Preserve literal outer whitespace and terminators in the pattern. The full
  // range must still match even when the splitter trimmed the last semicolon.
  const lasts = commands.map(({ start }, first) => commands.findIndex(({ end }, last) =>
    last >= first && commandMatch(pattern, command.slice(
      first === 0 ? 0 : start, last === commands.length - 1 ? command.length : end,
    ))));
  const named = commands.map((_, first) => first).filter((first) => lasts[first] >= 0 &&
    !lasts.some((last, other) => other > first && last >= 0 && last <= lasts[first]));

  // A successful early exit or process replacement can skip every later
  // command. A literal nonzero guard such as 'npm ci || exit 1' cannot.
  const stop = commands.findIndex(({ text, operator }, index) => {
    if (operator === '|' || commands[index - 1]?.operator === '|') return false;
    const words = tokenizeShellSegment(text) ?? text.split(/\s+/);
    const head = words.findIndex(word => !RE_ENV_ASSIGN.test(word) && !['!', 'builtin', 'command', 'time'].includes(word));
    if (words[head] === 'exec') return true;
    if (!['exit', 'return'].includes(words[head])) return false;
    const code = words[head + 1];
    return !(/^\d+$/.test(code) && Number(code) > 0 && Number(code) < 256);
  });

  const expected = splitShellCommand(pattern)?.commands;
  return named.some((first) => {
    // Both short-circuiting and negation apply to the whole pipeline.
    let start = first;
    while (commands[start - 1]?.operator === '|') start -= 1;
    if (commands[start - 1]?.operator === '||') return false;
    const last = lasts[first];
    if (stop >= 0 && stop < last) return false;
    for (let i = start; i <= last; i += 1) {
      if (commands[i - 1]?.operator === '|') continue;
      if (/^!\s/.test(commands[i].text) && !/^!\s/.test(expected?.[i - first]?.text ?? '')) return false;
    }
    if (!failureEndsList.slice(last).every(Boolean)) return false;
    if (failureEndsList.slice(first, last).every(Boolean)) return true;

    // A rule can explicitly request a pipeline or fallback. Match each part
    // so a wildcard cannot borrow an operator from another part or a quote.
    return expected?.length === last - first + 1 && expected.every(({ text, operator }, offset) => {
      const actual = commands[first + offset];
      return commandMatch(text, actual.text) && (first + offset === last || operator === actual.operator);
    });
  });
}

// A quoted word is a string that PowerShell prints, not a command. The others are missing or do
// something else in PowerShell, or change the directory or start a program out of the parser's sight.
const RE_POWERSHELL_ONLY = new RegExp(`^(?:["']|\\w+=|(?:${[
  '(?:set|push|pop|invoke|enter)-\\w+', 'start-(?!sleep\\b)\\w+', 'new-alias',
  'exit', 'return', 'break', 'continue', 'throw',
  'set', 'sl', 'chdir', 'pushd', 'popd', 'start', 'saps', 'sajb', 'iex', 'icm', 'sal', 'nal',
  'env', 'time', 'g?timeout',
].join('|')})(?=\\s|$))`, 'i');

/**
 * Rewrite a PowerShell command as the POSIX command with the same effect, for `parseShellCommand`.
 * Returns null unless both shells agree on where each command ends and what the exit code covers.
 */
export function powerShellToPosix(command) {
  // Backticks, variables, script blocks, curly quotes and `--%` have no POSIX reading here.
  if (/[`${}\u2018-\u201f]|--%/.test(command)) return null;
  // A backslash is an ordinary character in PowerShell, even before a quote or a semicolon.
  const posix = command.replace(/\\/g, '/').trim();
  const segments = parseShellCommand(posix)?.segments;
  // Only follow a simple relative path. PowerShell also accepts named
  // parameters, wildcards, provider paths and history selectors for cd.
  function simpleCd(raw) {
    const match = /^cd[ \t]+([^\s]+)$/.exec(raw);
    if (!match || match[1].startsWith('-')) return false;
    return match[1].split('/').every(part => part === '.' || /^[\w][\w.-]*$/.test(part));
  }
  function supported(head) {
    if (!head || /^[^/]+:$/.test(head) || /^cd(?=[./]|$)/i.test(head)) return false;
    // Module-qualified cmdlets have the same effects as their short names.
    const name = head.slice(head.lastIndexOf('/') + 1);
    return !RE_POWERSHELL_ONLY.test(name) && !/^cd(?=[.]|$)/i.test(name);
  }
  return segments?.every(({ raw, tokens, filters }) =>
    !RE_POWERSHELL_ONLY.test(raw) &&
    // An assignment after native env.exe is an argument. The raw check above
    // still rejects assignments at the start of a PowerShell command.
    (simpleCd(raw) || supported(tokens.find(token => !RE_ENV_ASSIGN.test(token)))) &&
    filters.every(words => supported(words?.[0]))) ? posix : null;
}

function isOutputMarker([name, ...args], raw) {
  if (!/^(?:echo|write-host|write-output)$/i.test(name) || !args.length) return false;
  // Write-Output can print comma-separated array items on separate lines,
  // even when the tokenizer reads them as one word. Check anywhere in the text.
  const message = args.join(' ').replace(/\x1b\[[0-9;]*m/g, '');
  const unquoted = raw.replace(/'[^']*'|"[^"]*"/g, 'x');
  return !/\s-/.test(unquoted) && !/[1-9]\d* failures?\b/.test(message);
}

const RE_MIX_LAUNCHER = /(?:^|\/)mix(\.ps1|\.bat)?$/i;

function isMixTask([tool, task], cwd) {
  return RE_MIX_LAUNCHER.test(tool) && (task === 'test' || task === 'compile') && !isCurrentDirectoryTool(tool, cwd);
}

// PowerShell resolves plain Mix to mix.ps1, which can exit successfully after
// a failure. Inspect the executable before stripping launcher suffixes. Keep
// arguments as tokens so quoted selectors never need to be parsed a second time.
export function powerShellMixInfo(command, cwd) {
  if (!command || !/mix/i.test(command)) return {};
  const commands = splitShellCommand(command)?.commands;
  if (!commands) return {};
  const lastSeparator = commands.findLastIndex(({ operator }) => operator === ';');
  let hidesFailure = false;
  const checks = [];
  const hiddenChecks = [];
  let otherCommand = false;
  // A nonzero status comes from a pipeline's last command in the final
  // && chain. Earlier commands can still supply output.
  const statusChecks = [];
  let mixStatus = true;
  for (const [index, { text, operator }] of commands.entries()) {
    const words = tokenizeShellSegment(text);
    if (!words?.length) return {};
    const { invocation } = unwrapCommand(words, cwd);
    const [executable, task] = invocation;
    if (cwd && executable === 'cd' && task) cwd = resolve(cwd, task);
    const launcher = RE_MIX_LAUNCHER.exec(executable);
    const verifies = isMixTask(invocation, cwd);
    const masked = operator === '|' || index <= lastSeparator;
    // A literal marker after && runs only on success. A marker after ;
    // still masks the earlier status through lastSeparator above.
    const marker = isOutputMarker(words, text);
    if (!masked && !marker) {
      if (verifies) statusChecks.push(invocation);
      else mixStatus = false;
    }
    if (!launcher) {
      // A filter can fail independently. Require failed totals and avoid
      // attributing another test runner's output to Mix.
      const filter = commands[index - 1]?.operator === '|' &&
        (filtersKeepEnd([words]) || /^(?:select(?:-object|-string)?|tee-object|out-(?:string|host))$/i.test(executable));
      if (!filter && !marker && executable !== 'cd') otherCommand = true;
      continue;
    }
    // A masked check can still supply totals. A separate task such as
    // "mix format; npm test" does not affect the final test result.
    const hidden = masked ? verifies : launcher[1]?.toLowerCase() !== '.bat';
    if (hidden) hidesFailure = true;
    if (verifies) {
      checks.push(invocation);
      // A zero status proves unmasked batch checks in the final && chain passed.
      if (hidden) hiddenChecks.push(invocation);
    } else if (commands.length > 1) otherCommand = true;
  }
  return {
    hidesFailure,
    checks: otherCommand ? [] : checks,
    hiddenChecks: otherCommand ? [] : hiddenChecks,
    statusChecks: mixStatus ? statusChecks : [],
  };
}

// A log line that resembles another runner's failure is not an ExUnit total.
// Umbrella projects can print more than one summary.
export function hasExUnitFailures(output) {
  return output.replace(/\x1b\[[0-9;]*m/g, '').split('\n').some(line =>
    /^(?:\d+ (?:doctests?|tests?|propert(?:y|ies)), )+[1-9]\d* failures?\b/.test(line.trim()));
}

export function readPowerShellResult(command, exitCode, output, isError = false) {
  if (!command || (exitCode != null && exitCode !== 0)) return { command, exitCode };
  const { hidesFailure, checks } = powerShellMixInfo(command);
  const missingStatus = exitCode == null && checks?.length;
  if (!hidesFailure && !missingStatus) return { command, exitCode };
  if (checks?.length && hasExUnitFailures(output)) return { command, exitCode: 1 };
  // An extension can replace the output and drop the status of a host error.
  return { command: isError ? command : null, exitCode };
}

// Common switches that leave the script and package selection unchanged.
// npm accepts both --flag and --no-flag for booleans.
const NPM_SWITCHES = new Set([
  'all', 'audit', 'color', 'engine-strict', 'force', 'foreground-scripts', 'fund', 'ignore-scripts',
  'bin-links', 'install-links', 'legacy-bundling', 'legacy-peer-deps', 'prefer-dedupe', 'strict-peer-deps',
  'json', 'long', 'offline', 'package-lock', 'parseable',
  'prefer-offline', 'prefer-online', 'progress', 'read-only', 'save', 'save-bundle', 'save-dev',
  'save-exact', 'save-optional', 'save-prod', 'strict-ssl', 'timing', 'unicode', 'update-notifier', 'yes',
]);
// npx handles its own -p <package> before consulting these npm aliases.
const NPM_SWITCH_ALIASES = new Map([
  ['-a', 'all'], ['-f', 'force'], ['-l', 'long'], ['-p', 'parseable'], ['-y', 'yes'], ['--no', 'yes'],
  ['-S', 'save'], ['-B', 'save-bundle'], ['-D', 'save-dev'], ['-E', 'save-exact'],
  ['-O', 'save-optional'], ['-P', 'save-prod'], ['--porcelain', 'parseable'], ['--readonly', 'read-only'],
]);

// A zero width means the option could consume a command or project name.
// In that case there is no reliable evidence about what npm actually ran.
export function npmOptionWidth(option, next) {
  // npm expands unique prefixes, so an unknown assignment can redirect a
  // script to a different shell or package. Only trust known option names.
  const equals = option.indexOf('=');
  if (equals > 0) {
    const name = option.slice(0, equals);
    // npm splits the assignment first. A switch that consumes only itself
    // leaves the value in the argument list, possibly as the executable.
    return npmOptionWidth(name, option.slice(equals + 1)) === 2 ? 1 : 0;
  }
  if (option === '--workspaces' || option === '-ws') return next === 'false' ? 2 : 0;
  if (option === '--no-workspaces' && next === 'null') return 0;
  if (option === '--local' || option === '--no-global' || option === '--no-workspaces') {
    if (next === 'false') return 0;
    return next === 'true' ? 2 : 1;
  }
  if (/^--(?:cache|userconfig|globalconfig|registry|loglevel|logs-dir|script-shell|shell|include|omit)$/.test(option)) return 2;
  // npm consumes an explicit boolean. npx stops at the first positional
  // argument, so its caller deliberately supplies only the option.
  const key = NPM_SWITCH_ALIASES.get(option) ?? option.replace(/^--(?:no-)?/, '');
  if (NPM_SWITCHES.has(key)) {
    if (key === 'yes' && next === 'null') return 2;
    if (key === 'color' && next === 'always') return 2;
    return next === 'true' || next === 'false' ? 2 : 1;
  }
  if (/^(?:--silent|-s|--verbose|-d{1,3}|--quiet|-q)$/.test(option)) return 1;
  return 0;
}

// npm can normalize an empty or whitespace-padded prefix to a different
// directory. Keep uncertain values out of both script and failure detection.
export function npmPrefixOption(flag, next) {
  const separate = flag === '--prefix' || flag === '-C';
  if (!separate && !flag.startsWith('--prefix=')) return null;
  const path = separate ? next : flag.slice('--prefix='.length);
  const valid = path && path === path.trim() && !path.startsWith('-');
  return { width: separate ? 2 : 1, directory: valid ? path : null };
}

// Before --, npm consumes its own options. If the arity is unclear, a later
// path cannot safely be assigned to the compiler.
export function parseNpmArgs(args, { includeSubcommand = false } = {}) {
  const forwarded = [];
  let skipImplicitWorkspace = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (includeSubcommand && !forwarded.length) {
      const prefix = npmPrefixOption(arg, args[i + 1]);
      if (prefix) {
        if (!prefix.directory) return null;
        skipImplicitWorkspace = true;
        i += prefix.width - 1;
        continue;
      }
    }
    if (arg === '--') return { forwarded: forwarded.concat(args.slice(i + 1)), skipImplicitWorkspace };
    if (!arg.startsWith('-')) {
      forwarded.push(arg);
      continue;
    }
    const width = npmOptionWidth(arg, args[i + 1]);
    if (!width || (width === 2 && /^-{2,}$/.test(args[i + 1]))) return null;
    // Only the disabled forms of these selectors have a known option width.
    if (/^(?:--(?:no-)?workspaces|-ws)(?:=|$)/.test(arg)) skipImplicitWorkspace = true;
    i += width - 1;
  }
  return { forwarded, skipImplicitWorkspace };
}

const PNPM_LOCATION = /^--(?:store-dir|registry|cache)=/;
const PNPM_LOCATION_NAME = /^--(?:store-dir|registry|cache)$/;

// pnpm options that leave the package selection unchanged.
export function pnpmLocalOptionWidth(flag, next, wordsBeforeExpansion = 0) {
  if (PNPM_LOCATION.test(flag) && wordsBeforeExpansion > 0) return flag.indexOf('=') < flag.length - 1 ? 1 : 0;
  if (flag.includes('$')) return 0;
  if (PNPM_LOCATION_NAME.test(flag)) {
    return next && !next.startsWith('-') && (wordsBeforeExpansion > 1 || !next.includes('$')) ? 2 : 0;
  }
  if (flag === '-s' || /^--(?:silent|verbose|offline|ignore-scripts|color|no-color)(?:=true|=false)?$/.test(flag) ||
      /^--(?:reporter|color|loglevel|log-level|store-dir|registry|cache)=\S+$/.test(flag)) return 1;
  if (['--reporter', '--loglevel', '--log-level'].includes(flag) && /^\w[\w-]*$/.test(next ?? '')) return 2;
  return 0;
}

// Only the executable after a launcher is another tool. Keep package script names,
// project paths and test selectors verbatim when comparing reruns.
export function npxCommandIndex(words) {
  const npx = words[0].split('/').pop().toLowerCase() === 'npx';
  let index = 1;
  while (words[index]?.startsWith('-')) {
    const option = words[index++];
    if (option === '--') break;
    if (option === '-p' || option === '--package') {
      index += 1;
      continue;
    }
    if (!npx || option === '--no-install' || /^(?:-p|--package)=/.test(option)) continue;
    // A shell body or a different package directory needs separate analysis.
    if (/^(?:-c|--call|--prefix|-C)(?:=|$)/.test(option)) return words.length;
    const width = npmOptionWidth(option);
    if (!width) return words.length;
    index += width - 1;
  }
  return index;
}

function normalizeInvocation(tokens, cwd) {
  if (!tokens.length) return tokens;
  const words = [...tokens];
  words[0] = withoutToolExtension(words[0], cwd);
  const name = words[0].split('/').pop().toLowerCase();
  let index;
  if (name === 'npx' || name === 'bunx') {
    index = npxCommandIndex(words);
  } else if (name === 'pnpm' || name === 'yarn') {
    index = 1;
    while (words[index]?.startsWith('-')) {
      const flag = words[index++];
      const directory = ['--prefix', '-C', '--cwd'].includes(flag)
        ? words[index++] : /^--(?:prefix|cwd)=(.+)$/.exec(flag)?.[1];
      if (cwd && directory) cwd = resolve(cwd, directory);
    }
    if (words[index] !== 'exec') return words;
    index += 1;
  } else {
    return words;
  }
  if (words[index]) words[index] = withoutToolExtension(words[index], cwd);
  return words;
}

// Python project managers with `<name> run <command>`: their options that take a value, and those of
// them that choose the project. An unknown option that takes a value hides the command.
const PYTHON_MANAGERS = new Map([
  ['uv', {
    takesValue: new RegExp('^(?:-[wifPCp]|--(?:' + [
      'extra', 'no-extra', 'group', 'no-group', 'only-group', 'env-file', 'with', 'with-editable', 'with-requirements', 'package',
      'python-platform', 'index', 'default-index', 'index-url', 'extra-index-url', 'find-links', 'index-strategy', 'keyring-provider',
      'upgrade-package', 'resolution', 'prerelease', 'fork-strategy', 'exclude-newer', 'exclude-newer-package', 'no-sources-package',
      'reinstall-package', 'link-mode', 'config-setting', 'config-settings-package', 'no-build-isolation-package', 'no-build-package',
      'no-binary-package', 'cache-dir', 'refresh-package', 'python', 'color', 'allow-insecure-host', 'directory', 'project', 'config-file',
    ].join('|') + '))$'),
    project: /^--(?:directory|project|package)$/,
  }],
  ['poetry', {
    aliases: new Map([['-C', '--directory'], ['-P', '--project']]),
    takesValue: /^(?:--directory|--project)$/, project: /^(?:--directory|--project)$/,
  }],
  ['pdm', {
    aliases: new Map([['-p', '--project']]),
    takesValue: /^(?:-c|--project|--config|--venv)$/, project: /^--project$/,
  }],
  ['pipenv', { takesValue: /^--(?:python|pypi-mirror)$/, project: /^$/ }],
]);

/**
 * Read a command that runs pytest directly, as a Python module or through a project manager. Returns
 * pytest's `args` and the launcher options that choose the `project`, or null for any other command.
 */
export function pytestInvocation(words) {
  return pythonToolInvocation(words, 'pytest');
}

/** Identify the program after launcher options, keeping project selectors separate from tool arguments. */
export function pythonToolInvocation(words, target) {
  const toolName = word => isCurrentDirectoryTool(word) ? '' : posix.basename(withoutToolExtension(word).replaceAll('\\', '/')).toLowerCase();
  const project = [];
  let index = 0;
  const tool = words.length ? toolName(words[0]) : '';
  const manager = PYTHON_MANAGERS.get(tool);
  if (manager) {
    let run = false;
    for (index = 1; index < words.length; index += 1) {
      const word = words[index];
      if (!word.startsWith('-')) {
        if (run) break;
        if (word !== 'run') return null;
        run = true;
        continue;
      }
      if (word === '--') {
        index += 1;
        break;
      }
      const [, option, value] = /^(--[^=]+)=(.*)$/.exec(word) ?? [null, word];
      const name = manager.aliases?.get(option) ?? option;
      // These print something, or read the next word as a script.
      if (/^(?:-[hsV]|--(?:help|version|script|gui-script))$/.test(name) && !(tool === 'pdm' && name === '-s')) return null;
      if (run && /^(?:-m|--module)$/.test(name)) {
        return words[index + 1] === target ? { project, args: words.slice(index + 2) } : null;
      }
      const separate = value === undefined && manager.takesValue.test(name);
      if (manager.project.test(name)) project.push(name, value ?? words[index + 1]);
      if (separate) index += 1;
    }
    if (!run) return null;
  }
  if (index >= words.length) return null;
  const program = toolName(words[index]);
  if (program === target) return { project, args: words.slice(index + 1) };
  if (!/^(?:python[\d.]*|py)$/.test(program)) return null;
  for (index += 1; index < words.length; index += 1) {
    const module = /^-[bBdEIOPqRsSuvx]*m(.*)$/.exec(words[index]);
    if (module) {
      if (!module[1]) index += 1;
      return (module[1] || words[index]) === target ? { project, args: words.slice(index + 1) } : null;
    }
    // `-W` and `-X` take a value, and `py -3.12` chooses a version. Any other word ends the options.
    if (/^-[bBdEIOPqRsSuvx]*[WX]$/.test(words[index])) index += 1;
    else if (!/^-(?:[bBdEIOPqRsSuvx]+|[bBdEIOPqRsSuvx]*[WX].+|\d[\d.]*)$/.test(words[index])) return null;
  }
  return null;
}

// Remove wrappers that keep the exit code. Retain the original invocation
// for shells where the launcher extension determines the result.
export function unwrapCommand(words, cwd) {
  const env = [];
  let rest = words;
  let timeLimited = false;
  for (;;) {
    while (rest.length && RE_ENV_ASSIGN.test(rest[0])) {
      env.push(rest[0]);
      rest = rest.slice(1);
    }
    if (!rest[0] || isCurrentDirectoryTool(rest[0], cwd)) break;
    const name = rest[0].split('/').pop();
    let next = 1;
    if (name === 'time') {
      while (/^-[plv]+$/.test(rest[next] ?? '')) next += 1;
    } else if (name === 'timeout' || name === 'gtimeout') {
      // Informational flags such as --help exit successfully without running the command.
      while (rest[next]?.startsWith('-')) {
        const option = rest[next++];
        if (option === '--') break;
        if (/^(?:-k|-s|--kill-after|--signal)$/.test(option)) next += 1;
        else if (!/^(?:-v|--verbose|--foreground|--preserve-status|(?:--kill-after=|--signal=|-[ks]).+)$/.test(option)) {
          return { tokens: [...env, ...rest], timeLimited, invocation: rest };
        }
      }
      if (!RE_DURATION.test(rest[next] ?? '')) break;
      timeLimited ||= Number.parseFloat(rest[next]) > 0;
      next += 1;
    } else if (name !== 'env' && !/^env\.exe$/i.test(name)) {
      break;
    }
    // An unknown option or a missing command leaves the wrapper as the command.
    if (!rest[next] || rest[next].startsWith('-')) break;
    rest = rest.slice(next);
  }
  return { tokens: [...env, ...normalizeInvocation(rest, cwd)], timeLimited, invocation: rest };
}

function tokenizeShellSegment(seg, syntax) {
  const tokens = [];
  let firstExpansion = -1;
  let firstWordExpansion = -1;
  let cur = '';
  const inAssignment = () => RE_ENV_ASSIGN.test(cur) && tokens.every(t => RE_ENV_ASSIGN.test(t));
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
    // Keep literal route filenames such as '$id.ts' or "[id].ts". Variables
    // also expand inside double quotes, while filename patterns do not.
    if (syntax && ch === '$' && /[\w${(@#?!*$'"-]/.test(seg[i + 1] ?? '')) {
      // Shell assignments are not word-split. After env, an unquoted
      // assignment can introduce a new executable before the apparent one.
      const envValue = quote && RE_ENV_ASSIGN.test(cur) &&
        unwrapCommand([...tokens, cur]).invocation.length === 0;
      // A quoted scalar inside an attached pnpm location stays in the
      // same argument. Unquoted variables and "$@" may supply more flags.
      const pnpmLocation = quote && (PNPM_LOCATION.test(cur) || PNPM_LOCATION_NAME.test(tokens.at(-1))) &&
        /^\$(?:[a-z_]\w*|\{[a-z_]\w*\})/i.test(seg.slice(i)) &&
        /(?:^|\/)pnpm(?:\.cmd|\.exe|\.ps1)?$/i.test(unwrapCommand(tokens).invocation[0] ?? '');
      if (/^--?p(?:roject)?$/i.test(tokens.at(-1)) || cur.startsWith('--project=') ||
          (pnpmLocation && !PNPM_LOCATION.test(cur))) {
        syntax.dynamicPath = true;
      } else if (!inAssignment() && !envValue && !pnpmLocation) syntax.expands = true;
    } else if (syntax && !quote && ('*?['.includes(ch) || (ch === '{' && seg[i - 1] !== '$') ||
        (!inToken && ch === '~'))) {
      if (!inAssignment()) syntax.dynamicPath = true;
    }
    if (firstExpansion < 0 && (syntax?.expands || syntax?.dynamicPath)) firstExpansion = tokens.length;
    if (firstWordExpansion < 0 && syntax?.expands) firstWordExpansion = tokens.length;
    if (quote === '"') {
      if (ch === '\\' && (seg[i + 1] === '"' || seg[i + 1] === '\\' || seg[i + 1] === '$' || seg[i + 1] === '`')) escaped = true;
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

  // Strip fd duplication and `/dev/null` redirections; reject redirections to files.
  const cleaned = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === '2>&1' || tok === '1>&2' || RE_NULL_REDIRECT.test(tok)) continue;
    if (RE_REDIRECT_OPERATOR.test(tok) && tokens[i + 1] === '/dev/null') {
      i += 1;
      continue;
    }
    if (/[<>]/.test(tok)) return null;
    if (firstExpansion === i) firstExpansion = cleaned.length;
    if (firstWordExpansion === i) firstWordExpansion = cleaned.length;
    cleaned.push(tok);
  }
  if (syntax && firstExpansion >= 0) syntax.expansionTail = cleaned.length - firstExpansion;
  if (syntax && firstWordExpansion >= 0) syntax.wordExpansionTail = cleaned.length - firstWordExpansion;
  return cleaned;
}

/** True when every filter passes the end of the output through unchanged. */
export function filtersKeepEnd(filters) {
  return filters.every((filter) => {
    const [name, ...args] = filter ?? [];
    if (name === 'tee') return !args.some(arg => arg === '--help' || arg === '--version');
    // A bare number is a filename, except as the argument to a count option.
    if (name === 'cat') return args.length === 0 || (args.length === 1 && args[0] === '-');
    if (name !== 'tail') return false;
    if (args.at(-1) === '-') args.pop();
    return args.length === 0 ||
      (args.length === 1 && /^(?:-\d+|(?:-[nc]|--(?:lines|bytes)=)[+-]?\d+)$/.test(args[0])) ||
      (args.length === 2 && /^(?:-[nc]|--lines|--bytes)$/.test(args[0]) && /^[+-]?\d+$/.test(args[1]));
  });
}

/** True when every filter passes through all of the output, which has `lineCount` lines at the end. */
export function filtersKeepAll(filters, lineCount) {
  return filters.every((filter) => {
    const [name, ...args] = filter ?? [];
    if (name !== 'tail') return ['tee', 'cat'].includes(name);
    const count = args.length ? /^-(?:n|-lines=?)?(\d+)$/.exec(args.join(''))?.[1] : 10;
    return lineCount < Number(count ?? 0);
  });
}

/**
 * Key that is equal for commands running the same check, whatever wrappers,
 * redirections, output filters, `echo` markers or launchers of pytest surround it.
 */
export function testCheckKey(command) {
  const checks = parseShellCommand(command)?.segments
    .map(({ tokens, filters, raw }) => {
      // Input piped to Mix belongs to the Mix run. Ignore output-only filters.
      for (const words of filters.toReversed()) {
        if (!words?.length) continue;
        const stage = unwrapCommand(words);
        if (isMixTask(stage.invocation)) return stage.tokens;
      }
      return isOutputMarker(tokens, raw) ? null : tokens;
    })
    .filter(tokens => tokens && !['set', 'echo', 'printf'].includes(tokens[0]))
    .map(tokens => {
      // A failed PowerShell script and its batch rerun share history.
      // Keep this equivalence out of the parser that grants pass evidence.
      const index = tokens.findIndex(token => !RE_ENV_ASSIGN.test(token));
      const tool = tokens[index];
      if (/(?:^|\/)mix\.ps1$/i.test(tool) && !isCurrentDirectoryTool(tool)) {
        tokens[index] = tool.replace(/mix\.ps1$/i, 'mix');
      }
      // Without a list of passing tests, a pass through another launcher could not settle a failure.
      const pytest = pytestInvocation(tokens.slice(index));
      return pytest ? [...tokens.slice(0, index), ...pytest.project, 'pytest', ...pytest.args] : tokens;
    });
  return checks?.length ? JSON.stringify(checks) : String(command).trim();
}

const RE_FAILED_SUMMARY = new RegExp([
  '^[#ℹ] (?:fail|cancelled)\\s+[1-9]', // node:test, TAP
  '^(?:Tests|Test Suites):\\s.*\\b[1-9]\\d* failed\\b', // Jest
  '^(?:Test Files|Tests)\\s+[1-9]\\d* failed\\b', '^Errors\\s+[1-9]\\d* errors?\\b', // Vitest
  '^(?:=+ )?(?:\\d+ [a-z]+, )*[1-9]\\d* (?:failed|errors?)\\b.* in [\\d.]+s', '^FAILED\\s', // pytest
  '^(?:\\d+ [a-z]+, )+[1-9]\\d* failures?\\b', '\\berrors? occurred outside of examples', // ExUnit, RSpec
  '^[1-9]\\d* failing$', // Mocha
  '^test result: FAILED', '^error: (?:test|\\d+ targets?) failed', // Cargo
  '^--- FAIL:', // Go
  '^(?:FAILURES|ERRORS)!$', // PHPUnit
  '\\berror TS\\d+:', // tsc
  '^(?:npm (?:ERR!|error)|ELIFECYCLE)\\s+Test failed',
  '\\b[Cc]overage\\b.*\\b(?:not met|not meet)\\b',
].join('|'));

// Each line reports the whole run, or is followed by another line when something failed.
// Jest and Vitest file totals are used because a file that fails to load adds no failed test.
const RE_PASSED_SUMMARY = new RegExp([
  '^[#ℹ] fail\\s+0$',
  '^Test Suites:\\s+(?:\\d+ skipped, )?[1-9]\\d* passed,',
  '^Test Files\\s+[1-9]\\d* passed\\b',
  '^(?:=+ )?[1-9]\\d* passed\\b.* in [\\d.]+s',
  '^(?:\\d+ [a-z]+, )+0 failures\\b',
  '^[1-9]\\d* passing \\(',
  '^test result: ok\\.',
  '^ok\\s+\\S+\\s+(?:[\\d.]+s|\\(cached\\))',
  '^OK \\(\\d+ tests?, \\d+ assertions?\\)',
].join('|'));

/** Read a runner's own totals: true passed, false failed, null when they are not shown. */
export function readTestSummary(lines) {
  const trimmed = lines.map((line) => line.trim()).filter((line) => line.length <= 512);
  if (trimmed.some((line) => RE_FAILED_SUMMARY.test(line))) return false;
  return trimmed.some((line) => RE_PASSED_SUMMARY.test(line)) ? true : null;
}

// Printed by node:test, TAP, Jest and Vitest when every test is skipped or removed.
const RE_NOTHING_PASSED = /^(?:[#ℹ] pass\s+0$|Tests:?\s+(?!.*\bpassed\b)\d)/;
// Vitest prints one line for a file that passes: `✓ a.test.js (2 tests) 5ms`.
const RE_FILE_TOTAL = /^✓ (?!.* > ).*\.\w+ \(\d+(?: tests?\b[^)]*)?\)/;

/**
 * True when a passing run's output shows which tests passed, so a test it does not name did not
 * pass. Jest and Vitest often name only the files, and may add just the slow tests.
 */
export function listsPassedCases(lines, passedCases) {
  if (passedCases.some((line) => RE_FILE_TOTAL.test(line))) return false;
  return passedCases.some(testCaseName) || lines.some((line) => RE_NOTHING_PASSED.test(line.trim()));
}

const DURATION = '\\d+(?:\\.\\d+)?\\s?(?:ms|s|m|h|[µu]s|ns)';
const RE_CASE_MARK = /^(?:[✔✓✖✗✕×]\s*|(?:not )?ok\b\s*\d*\s*(?:[-+](?:\s+|$))?|(?:PASS|FAIL)\b:?\s*)/i;
const RE_TAP_TIME = new RegExp([
  '\\s+# time=\\S+$', // node-tap, Vitest TAP
  `\\s{2,}${DURATION}$`, // pg_regress
].join('|'));
const RE_CASE_TIME = new RegExp([
  `\\s*[([]${DURATION}(?:\\s${DURATION})*[)\\]]$`, // node:test, Jest, Mocha
  `(?<=^[✓×].*)\\s+${DURATION}$`, // Vitest
].join('|'));

/**
 * Name of the test in one line of `passed_cases` or `failed_cases`, without the result mark,
 * TAP number and duration that change between runs. Returns null when the line does not name
 * a single test: a skipped or todo test, a TAP group header, a file (`FAIL a.test.js` or
 * `✓ a.test.js (2 tests)`), or a TAP line with only a number. A file fails when a new test in
 * it fails.
 */
export function testCaseName(line) {
  const text = line.trim();
  const tap = /^(?:not )?ok\b/i.test(text);
  if (tap && (/\s#\s*(?:skip|todo)\b/i.test(text) || text.endsWith('{'))) return null;
  // In Node spec output a directive follows the duration. A literal marker in the name precedes it.
  if (/^[✔✖] .*\([\d.]+ms\) # /.test(text) && !/\([\d.]+ms\)$| # EXPECTED FAILURE$/.test(text)) return null;
  // Only Vitest names a test after FAIL: `FAIL  a.test.js > group > test`.
  if (/^(?:PASS|FAIL)\b/i.test(text) && !text.includes(' > ')) return null;
  if (RE_FILE_TOTAL.test(text)) return null;
  return text.replace(tap ? RE_TAP_TIME : RE_CASE_TIME, '').replace(RE_CASE_MARK, '').trim() || null;
}
