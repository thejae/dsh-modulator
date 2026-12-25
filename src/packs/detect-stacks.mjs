// Find the bundled stack packs that match a project's files.
import { posix } from 'node:path';
import { pythonTools } from '../adapters/check-commands.mjs';
import { readSmallFileInsideCheckout, runGit } from '../adapters/pi/observations.mjs';

const NAMES = [
  'mix.exs', 'tsconfig.json', 'package.json', 'Cargo.toml', 'go.mod',
  'pyproject.toml', 'pytest.ini', 'setup.cfg', 'tox.ini', 'mypy.ini', '.mypy.ini',
];
const MAX_FOLDERS_DOWN = 3; // Reaches apps/web/assets in a Phoenix umbrella project.
const MAX_FILES_PER_NAME = 200;
// Dependencies and sample projects do not show what the project itself uses.
const SKIPPED_FOLDERS = new Set([
  'node_modules', 'deps', '_build', 'vendor', 'test', 'tests', 'fixtures', '__fixtures__', 'examples',
]);

// Git answers from its index, so ignored files never appear and no folder is walked.
function listTracked(root) {
  const patterns = NAMES.flatMap((name) =>
    Array.from({ length: MAX_FOLDERS_DOWN }, (_, i) => `:(glob)${'*/'.repeat(i + 1)}${name}`));
  try {
    return runGit(root, ['ls-files', '-z', '--', ...patterns]).split('\0').filter(Boolean);
  } catch {
    return []; // Not a Git checkout. The root files still count.
  }
}

function dependsOnTypeScript(text) {
  try {
    const manifest = JSON.parse(text);
    return [manifest?.dependencies, manifest?.devDependencies].some((deps) => Object.hasOwn(deps ?? {}, 'typescript'));
  } catch {
    return false;
  }
}

/**
 * Name each stack the project uses and the file that shows it, nearest to the root first.
 * Looks at the root folder and at tracked files up to three folders down.
 *
 * @param {string} root
 * @returns {Array<{ stack: string, file: string }>}
 */
export function detectStacks(root) {
  const tracked = listTracked(root)
    .filter((path) => !/\p{Cc}/u.test(path)) // The path is printed, so it must not control the terminal.
    .filter((path) => !posix.dirname(path).split('/').some((folder) => SKIPPED_FOLDERS.has(folder)))
    .sort((a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : 1));
  // The reader refuses links that leave the project, special files and files over 1 MiB.
  const find = (name, accepts = () => true) =>
    [name, ...tracked.filter((path) => posix.basename(path) === name).slice(0, MAX_FILES_PER_NAME)].find((path) => {
      const file = readSmallFileInsideCheckout(root, path);
      return file && accepts(file.text);
    });

  return [
    { stack: 'typescript-node', file: find('tsconfig.json') ?? find('package.json', dependsOnTypeScript) },
    { stack: 'elixir', file: find('mix.exs') },
    { stack: 'rust', file: find('Cargo.toml') },
    { stack: 'go', file: find('go.mod') },
    // Only the tools that the project sets up. A Python file alone does not show how it is checked.
    {
      stack: 'python-pytest',
      file: find('pytest.ini') ?? find('pyproject.toml', text => pythonTools(text).split(', ').includes('pytest')) ??
        find('setup.cfg', text => /^\[tool:pytest\]/m.test(text)) ?? find('tox.ini', text => /^\[pytest\]/m.test(text)),
    },
    {
      stack: 'python-mypy',
      file: find('mypy.ini') ?? find('.mypy.ini') ?? find('pyproject.toml', text => /^[ \t]*\[tool\.mypy\]/m.test(text)) ??
        find('setup.cfg', text => /^\[mypy\]/m.test(text)),
    },
  ].filter(({ file }) => file);
}
