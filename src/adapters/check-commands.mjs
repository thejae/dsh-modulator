// The checks that a project's own files show, for the start facts of a build or review.
// Reads a few files with a size limit and runs nothing, so it cannot tell whether a tool is installed.
// The text is part of the system prompt: the same files must always give the same text.
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

const TIME_LIMIT_MS = 400;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_NAMES = 6; // Per file.
const FIRST = ['test', 'typecheck', 'type-check', 'check', 'lint', 'build'];
const CHECK_WORDS = new Set(['test', 'tests', 'typecheck', 'tsc', 'check', 'checks', 'lint', 'eslint', 'verify', 'validate', 'precommit', 'ci']);
// `lint:fix` changes files, `test:watch` does not end, and `check:deploy` is not for a build to try.
const OTHER_WORDS = new Set([
  'fix', 'write', 'update', 'clean', 'watch', 'dev', 'serve', 'ui', 'open', 'debug', 'setup', 'install', 'deploy', 'publish', 'release',
]);
const NODE_LOCKS = {
  'pnpm-lock.yaml': 'pnpm', 'yarn.lock': 'yarn', 'bun.lock': 'bun', 'bun.lockb': 'bun', 'package-lock.json': 'npm', 'npm-shrinkwrap.json': 'npm',
};
const PYTHON_LOCKS = { 'uv.lock': 'uv', 'poetry.lock': 'poetry', 'pdm.lock': 'pdm' };

/**
 * Keep the names that say they check something. Names with spaces, quotes or line breaks could carry other
 * text into the prompt, and a make target with a dot or slash, such as `test.o`, is a file.
 */
function checkNames(names) {
  const rank = name => FIRST.includes(name) ? FIRST.indexOf(name) : FIRST.length;
  const found = [...new Set(names)].filter((name) => {
    const words = name.split(/[^A-Za-z0-9]/);
    return /^[A-Za-z][\w:-]{0,31}$/.test(name) &&
      (name === 'build' || words.some(word => CHECK_WORDS.has(word))) && !words.some(word => OTHER_WORDS.has(word));
  }).sort((a, b) => rank(a) - rank(b));
  const more = found.length - MAX_NAMES;
  return found.slice(0, MAX_NAMES).join(', ') + (more > 0 ? ` (+${more} more)` : '');
}

function parseManifest(text) {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function packageScripts(text) {
  const scripts = parseManifest(text)?.scripts;
  if (!scripts || typeof scripts !== 'object') return '';
  // `npm init` writes a `test` script that only fails.
  return checkNames(Object.keys(scripts).filter(name =>
    typeof scripts[name] === 'string' && scripts[name].trim() && !scripts[name].includes('no test specified')));
}

function makeTargets(text) {
  const names = [];
  let skip = false; // Inside `define`, or after a line that continues.
  let define = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^ *define\b/.test(line)) define = true;
    // A second colon starts a double-colon rule, and `:=`, `::=` and `:::=` set a variable.
    const targets = !skip && !define && /^([^\s:=#][^:=#]*):(?!:{0,2}=)/.exec(line);
    if (targets) names.push(targets[1].trim().split(/\s+/));
    if (/^ *endef\b/.test(line)) define = false;
    skip = line.endsWith('\\');
  }
  return checkNames(names.flat());
}

/** Tools that the file configures or lists as a dependency. */
export function pythonTools(source) {
  const text = source.replace(/^[ \t]*#.*$/gm, '');
  return ['pytest', 'ruff', 'mypy', 'pyright'].filter(tool => [
    `^[ \\t]*\\[+tool\\.${tool}[.\\]]`, // [tool.pytest.ini_options]
    `["']${tool}(?:\\[[^\\]"'\\n]*\\])?[ \\t]*(?:[<>=~!;@][^"'\\n]*)?["']`, // "pytest>=8"
    `^[ \\t]*${tool}[ \\t]*=`, // Poetry: pytest = "^8"
  ].some(pattern => new RegExp(pattern, 'm').test(text))).join(', ');
}

const FILES = [
  { name: 'package.json', kind: ' scripts', locks: NODE_LOCKS, checks: packageScripts },
  { name: 'Cargo.toml', checks: text => /^[ \t]*\[(?:package|workspace)[.\]]/m.test(text) ? 'cargo check, cargo test' : '' },
  { name: 'go.mod', checks: text => /^module[ \t]/m.test(text) ? 'go vet ./..., go test ./...' : '' },
  { name: 'pyproject.toml', locks: PYTHON_LOCKS, checks: pythonTools },
  { name: 'mix.exs', checks: text => /\buse Mix\.Project\b/.test(text) ? 'mix test' : '' },
  { name: 'Makefile', kind: ' targets', checks: makeTargets },
];

/** `cwd` and the folders above it, up to the root of the checkout. Outside a checkout, only `cwd`. */
function foldersUp(cwd) {
  const start = realpathSync(cwd);
  const folders = [start];
  while (!existsSync(join(folders.at(-1), '.git'))) {
    const parent = dirname(folders.at(-1));
    if (parent === folders.at(-1)) return [start];
    folders.push(parent);
  }
  return folders;
}

/**
 * List the checks as text of at most `maxBytes`, or '' if there are none. Each kind of file counts once: the
 * nearest one with a check, looking from `cwd` up to the root of the checkout. `readFile(root, path, maxBytes)`
 * must refuse larger files and links out of `root`, and return null for a file it does not read.
 */
export function describeChecks(cwd, readFile, { maxBytes, timeLimitMs = TIME_LIMIT_MS }) {
  const deadline = performance.now() + timeLimitMs;
  let folders;
  try {
    folders = foldersUp(cwd);
  } catch {
    return '';
  }
  const read = (folder, name) => existsSync(join(folder, name)) ? readFile(folders.at(-1), join(folder, name), MAX_FILE_BYTES)?.text ?? '' : '';

  // A lockfile or `packageManager` is often only at the root of a workspace.
  const manager = (from, locks) => {
    for (const folder of folders.slice(from)) {
      const declared = locks === NODE_LOCKS && parseManifest(read(folder, 'package.json'))?.packageManager;
      const [, name] = /^(npm|pnpm|yarn|bun)@/.exec(typeof declared === 'string' ? declared : '') ?? [];
      if (name) return name;
      const found = new Set(Object.keys(locks).filter(lock => existsSync(join(folder, lock))).map(lock => locks[lock]));
      if (found.size) return found.size === 1 ? [...found][0] : ''; // Two managers: the files do not say which.
    }
    return '';
  };

  let text = 'Checks from project files (tools may be missing):';
  let listed = false;
  for (const { name, kind = '', locks, checks } of FILES) {
    for (const [up, folder] of folders.entries()) {
      // Part of the list would depend on how fast the disk is, and change the system prompt.
      if (performance.now() > deadline) return '';
      const found = checks(read(folder, name));
      if (!found) continue;
      const tool = locks ? manager(up, locks) : '';
      const line = `\n${'../'.repeat(up)}${name}${kind}${tool && ` (${tool})`}: ${found}`;
      if (Buffer.byteLength(text + line) <= maxBytes) {
        text += line;
        listed = true;
      }
      break;
    }
  }
  return listed && performance.now() <= deadline ? text : '';
}
