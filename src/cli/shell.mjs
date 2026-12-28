// The commands that `modulator init` prints, in the syntax of the user's shell, and the search for programs on PATH.
import { accessSync, constants, statSync } from 'node:fs';
import nodePath from 'node:path';

const quoteUnless = (safe, quote) => (text) => safe.test(text) ? text : quote(text);
const doubleQuote = (text) => `"${text}"`;
// Both Windows shells pass a double-quoted argument on, but only if it has no double quote in it.
const javaScript = {
  string: (text) => `'${text.replaceAll('\\', '\\\\').replaceAll("'", '%27').replaceAll('$', '%24').replaceAll('`', '%60')}'`,
  quote: doubleQuote,
};

/**
 * For each shell: `quote` makes one argument of a text, `home` and `cwd` give a path below that folder, and
 * `js.string` and `js.quote` write a URL in a program for `node -e` and quote the program.
 */
export const SHELLS = Object.freeze({
  posix: {
    quote: quoteUnless(/^[\w./:@+,-]+$/, (text) => `'${text.replaceAll("'", `'\\''`)}'`),
    home: (file) => `"$HOME/${file}"`,
    cwd: (file) => file ? `"$PWD/${file}"` : '"$PWD"',
    js: { string: JSON.stringify, quote: (code) => SHELLS.posix.quote(code) },
  },
  powershell: {
    // A comma makes a list there, so it needs quotes.
    quote: quoteUnless(/^[\w.\/\\:+-]+$/, (text) => `'${text.replaceAll("'", "''")}'`),
    home: (file) => `"$HOME/${file}"`,
    cwd: (file) => file ? `"$PWD/${file}"` : '"$PWD"',
    js: javaScript,
  },
  cmd: {
    quote: quoteUnless(/^[\w.\/\\:@+-]+$/, doubleQuote),
    home: (file) => `"%USERPROFILE%\\${file.replaceAll('/', '\\')}"`,
    cwd: (file) => file ? `"%CD%\\${file.replaceAll('/', '\\')}"` : '"%CD%"',
    js: javaScript,
  },
});

/** The shell to print commands for. Git Bash on Windows sets `MSYSTEM`. `cmd` cannot be told from PowerShell. */
export function detectShell(env, platform = process.platform) {
  return platform !== 'win32' || env.MSYSTEM || /sh(?:\.exe)?$/i.test(env.SHELL ?? '') ? 'posix' : 'powershell';
}

function isProgram(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Find a command on PATH without running it. On Windows, the endings in `PATHEXT` and PowerShell scripts count. */
export function findCommand(name, env, { platform = process.platform, isFile = isProgram } = {}) {
  const variable = (wanted) => Object.entries(env).find(([key]) => key.toUpperCase() === wanted)?.[1];
  const windows = platform === 'win32';
  const { delimiter, isAbsolute, join } = windows ? nodePath.win32 : nodePath.posix;
  const endings = windows ? [...new Set([...(variable('PATHEXT') || '.COM;.EXE;.BAT;.CMD').toLowerCase().split(';').filter(Boolean), '.ps1'])] : [''];
  for (const folder of (variable('PATH') ?? '').split(delimiter).filter(isAbsolute)) {
    const file = endings.map((ending) => join(folder, name + ending)).find((path) => isFile(path));
    if (file) return file;
  }
  return null;
}
