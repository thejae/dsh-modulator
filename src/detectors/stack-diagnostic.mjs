// Pair the tool that actually failed with a narrowly recognizable diagnostic.
// The adapter may only retain a short excerpt. Silence is safer than guessing
// from a command name or a failing exit code in isolation.
import { stripVTControlCharacters } from 'node:util';
import { parseShellCommand, pythonToolInvocation } from '../shell-command.mjs';
import { languageDiagnostics } from './language-diagnostics.mjs';
import { frameworkDiagnostics } from './framework-diagnostics.mjs';
import { detectorResult, isCancelledOrTimedOut } from './helpers.mjs';

function invocation(command) {
  if (typeof command !== 'string' || !command || command.length > 4096) return null;
  const parsed = parseShellCommand(command);
  if (parsed?.segments.length !== 1) return null;
  const [segment] = parsed.segments;
  // The parser skips virtual environment activation in a command chain.
  if (segment.raw !== command.trim()) return null;
  if (segment.masked || segment.expands || segment.dynamicPath || segment.filters.length) return null;
  const words = segment.tokens.slice();
  while (/^[A-Za-z_]\w*=/.test(words[0])) words.shift();
  if (!words.length || words.some(word => ['--help', '-h', '--version'].includes(word))) return null;
  return words;
}

// Accept direct invocations and common runners with an explicit binary.
// A package script name cannot establish which underlying program ran.
function jsTool(words) {
  const [tool, sub] = words;
  if (tool === 'npx') return words.slice(sub === '--no-install' ? 2 : 1);
  if (tool === 'bunx') return words.slice(1);
  if (['pnpm', 'yarn', 'bun', 'npm'].includes(tool) && sub === 'exec') {
    return words.slice(words[2] === '--' ? 3 : 2);
  }
  if (tool === 'pnpm' || tool === 'yarn') return words.slice(1);
  return words;
}

const prismaMigration = words => {
  const [bin, action, mode] = jsTool(words);
  return bin === 'prisma' && action === 'migrate' && ['deploy', 'dev', 'status'].includes(mode);
};

// Keep options bound to their own command. For example, an argv value
// passed to a container must not identify the service that failed to start.
function afterOptions(words, takesValue, flags = []) {
  let i = 0;
  while (i < words.length && words[i].startsWith('-')) {
    const [name, value] = words[i++].split('=', 2);
    if (takesValue.includes(name)) {
      if (value === '') return [];
      if (value === undefined) {
        if (!words[i] || words[i].startsWith('-')) return [];
        i++;
      }
    } else if (!flags.includes(name) || value !== undefined) return [];
  }
  return words.slice(i);
}

function pnpmAction([bin, ...args]) {
  if (bin !== 'pnpm') return null;
  return afterOptions(args, ['-C', '--dir', '-F', '--filter'], ['-r', '--recursive'])[0];
}

const stopped = /^service "([\w.-]+)" is not running\b/m;
function composeExec([bin, ...args], _event, text) {
  if (bin === 'docker' && args[0] === 'compose') args.shift();
  else if (bin !== 'docker-compose') return false;
  const [action, ...options] = afterOptions(args, ['-f', '--file', '-p', '--project-name', '--profile', '--project-directory', '--env-file']);
  if (action !== 'exec') return false;
  const [service, cmd] = afterOptions(options, ['--index', '-u', '--user', '-w', '--workdir', '-e', '--env'], ['-T', '--no-tty']);
  return Boolean(cmd && service === stopped.exec(text)?.[1]);
}

function terraformAction([bin, ...args]) {
  if (bin !== 'terraform') return null;
  return args[/^-chdir=.+/.test(args[0]) ? 1 : 0];
}

const staleLock = /^(?:error: )?The lockfile at `(?:[^`\r\n]+\/)?uv\.lock` needs to be updated, but `(--check|--locked)` was provided\./m;
function uvLockCheck([bin, action, ...args], _event, text) {
  if (bin !== 'uv') return false;
  const flag = staleLock.exec(text)?.[1];
  if (action === 'lock') return flag === '--check' && args.includes(flag);
  if (flag !== '--locked') return false;
  // For uv run, accept the leading switch only. A child may have its own --locked.
  return (action === 'sync' && args.includes(flag)) || (action === 'run' && args[0] === flag);
}

const shadowError = /^(?:Error(?: code)?:\s*)?P3006\b/m;
const diagnostics = {
  'pnpm-workspace-root': {
    output: /^\s*ERR_PNPM_ADDING_TO_ROOT\b/m,
    command: words => pnpmAction(words) === 'add',
  },
  'pnpm-frozen-install': {
    output: /^\s*ERR_PNPM_(?:FROZEN_LOCKFILE_WITH_)?OUTDATED_LOCKFILE\b/m,
    command: words => ['install', 'i'].includes(pnpmAction(words)),
  },
  'uv-lock-stale': {
    output: staleLock,
    command: uvLockCheck,
  },
  'compose-stopped-service': {
    output: stopped,
    command: composeExec,
  },
  'terraform-stale-plan': {
    output: /^[ \t│]*Error: Saved plan is stale\b/m,
    command: words => terraformAction(words) === 'apply',
  },
  'terraform-state-lock': {
    output: /^[ \t│]*Error: Error acquiring the state lock\b/m,
    command: words => ['plan', 'apply', 'destroy', 'import', 'refresh'].includes(terraformAction(words)),
  },
  ...languageDiagnostics,
  ...frameworkDiagnostics,
  'prisma-failed-migration': {
    output: /^(?:Error(?: code)?:\s*)?(?:P3009|P3018|MIGRATION\.EXECUTION_FAILED)\b/im,
    // A nested error during replay is not evidence about the target database.
    command: (words, _event, text) => prismaMigration(words) && !shadowError.test(text),
  },
  'prisma-shadow-database': {
    output: shadowError,
    command: words => prismaMigration(words) && jsTool(words)[2] === 'dev',
  },
  'expo-dependency-mismatch': {
    output: /^(?:The following packages should be updated for best compatibility with the installed expo version:|[ \t]*[\w@.\/-]{1,96}@[\w.-]+ - expected version: [~^]?\d|✖ Check that packages match versions required by installed Expo SDK)/im,
    command: words => {
      const [bin, action, ...args] = jsTool(words);
      return bin === 'expo-doctor' || (bin === 'expo' && action === 'install' && args.includes('--check'));
    },
  },
  'next-client-hook': {
    output: /nextjs\.org\/docs\/messages\/react-client-hook-in-server-component\b|You're importing a component that needs.{0,16}\buse(?:State|Effect|Ref|Context|Reducer|LayoutEffect)\b/i,
    command: words => {
      const [bin, action] = jsTool(words);
      return bin === 'next' && ['dev', 'build'].includes(action);
    },
  },
  'pytest-empty-selection': {
    output: /\bno tests ran\b|\bcollected 0 items\b|\b0 selected\b/i,
    command: (words, event) => event.exit_code === 5 && Boolean(pythonToolInvocation(words, 'pytest')),
  },
  'mypy-untyped-import': {
    output: /\berror: (?:Library stubs not installed for|Skipping analyzing ).{1,400}\[import-untyped\]/,
    command: words => Boolean(pythonToolInvocation(words, 'mypy')),
  },
  'go-module-drift': {
    output: /^go: updates to go\.mod needed\b/m,
    command: ([bin, action]) => bin === 'go' && ['build', 'test', 'vet', 'list'].includes(action),
  },
};

export const STACK_DIAGNOSTIC = Object.freeze({
  name: 'stack_diagnostic',
  description: 'A failed standalone command reports a recognized stack-specific diagnostic.',
  events: ['tool_result'],
  supportsExpect: false,
  params: {
    diagnostic: { type: 'enum', values: Object.keys(diagnostics), required: true },
  },
  run(event, _state, params) {
    if (event.tool !== 'bash' || isCancelledOrTimedOut(event) || event.redacted ||
        event.observations?.facts?.command_unreadable || event.exit_code === 0 ||
        (event.is_error !== true && !(event.exit_code > 0)) ||
        typeof event.output_excerpt !== 'string' || !Object.hasOwn(diagnostics, params?.diagnostic)) {
      return detectorResult(false);
    }
    const check = diagnostics[params.diagnostic];
    const text = stripVTControlCharacters(event.output_excerpt.slice(0, 16384));
    if (!check.output.test(text)) return detectorResult(false);
    const words = invocation(event.command);
    return detectorResult(Boolean(words && check.command(words, event, text)));
  },
});
