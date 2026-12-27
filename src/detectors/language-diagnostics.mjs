import { pythonToolInvocation } from '../shell-command.mjs';

// Cargo changed the wording of an update refusal. A missing lock, a parse
// error or a flag forwarded to the test harness is a different diagnosis.
const lockPath = String.raw`(?:[^\r\n]{0,768}[\\/])?Cargo\.lock`;
const updateRefused = new RegExp(
  '^error: (?:cannot update the lock file ' + lockPath + ' because|the lock file ' + lockPath +
  ' needs to be updated but) --locked was passed to prevent this[ \\t]*$', 'm');

function lockedCargo(words) {
  if (!/^cargo(?:\.exe)?$/.test(words[0])) return false;
  const delimiter = words.indexOf('--');
  const args = words.slice(1, delimiter < 0 ? undefined : delimiter);
  if (/^\+[\w.-]+$/.test(args[0])) args.shift();
  if (!args.includes('--locked')) return false;
  if (args[0] === '--locked') args.shift();
  return ['check', 'test', 'build', 'clippy'].includes(args[0]);
}

const mix = name => /^mix(?:\.bat)?$/.test(name);
const missingTest = /^(?:\*\* \(Mix\) )?Paths given to "mix test" did not match any directory\/file: ((?:\.\/)?(?:apps\/[\w-]+\/)?test\/(?:[\w-]+\/)*[\w-]+_test\.exs(?::\d+)?)$/m;

// In full output the location must immediately follow this F401. An unused
// import elsewhere and an unrelated package diagnostic must not combine.
const location = String.raw`(?:[A-Za-z]:)?(?:[\w.@+ /\\-]{1,512}[\\/])?__init__\.py:\d+:\d+`;
const unused = 'F401 (?:\\[\\*\\] )?`[^`\\r\\n]{1,240}` imported but unused\\b';
const packageExport = new RegExp('^(?:' + location + ': ' + unused + '|' +
  unused + '[^\\r\\n]{0,512}\\r?\\n[ \\t]*--> ' + location + '[ \\t]*$)', 'm');

export const languageDiagnostics = {
  'rust-lock-drift': {
    output: updateRefused,
    command: lockedCargo,
  },
  'elixir-lock-mismatch': {
    output: /^Unchecked dependencies for environment [\w-]+:\r?\n/m,
    command: ([bin, task], _event, text) => {
      if (!mix(bin) || !['test', 'compile'].includes(task)) return false;
      // Stop at the end of the list so an unrelated message cannot complete it.
      let inReport = false;
      let dependency = false;
      for (const line of text.split(/\r?\n/)) {
        if (/^Unchecked dependencies for environment [\w-]+:$/.test(line)) inReport = true;
        else if (!/^(?:\* |[ \t])/.test(line)) inReport = false;
        if (inReport && dependency && /^[ \t]+lock mismatch: the dependency is out of date\./.test(line)) return true;
        dependency = inReport && /^\* [\w-]+ \([^\r\n]{1,256}\)$/.test(line);
      }
      return false;
    },
  },
  'elixir-test-path': {
    output: missingTest,
    command: (words, _event, text) => mix(words[0]) && words[1] === 'test' &&
      words.length === 3 && words[2] === missingTest.exec(text)?.[1],
  },
  'ruff-package-export': {
    output: packageExport,
    command: (words, event) => {
      const args = pythonToolInvocation(words, 'ruff')?.args;
      return event.exit_code === 1 && args?.[0] === 'check' &&
        !args.some(arg => ['--fix', '--fix-only', '--add-noqa', '--diff', '--statistics', '--watch', '-w'].includes(arg));
    },
  },
};
