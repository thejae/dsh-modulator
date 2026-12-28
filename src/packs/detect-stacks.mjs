// Find the bundled stack packs that match a project's files.
import { opendirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { bazelFiles, valdiBuild } from '../adapters/web-signals.mjs';
import { gradleLaunchers, gradleProject, ruffConfigs, ruffProject } from '../adapters/build-tool-signals.mjs';
import { tailwindProject } from '../adapters/tailwind-signals.mjs';
import { stackDependencies } from '../adapters/framework-context.mjs';
import { composeNames, pnpmManagerChange, toolingProjectChecks, toolingPath } from '../adapters/tooling-signals.mjs';
import { djangoProject, railsProject } from '../adapters/schema-signals.mjs';
import { openapiProject } from '../adapters/openapi-signals.mjs';
import { flutterProject } from '../adapters/flutter-project.mjs';
import { appleTargets, composeProject } from '../adapters/mobile-signals.mjs';
import { pythonProject } from '../adapters/python-project.mjs';
import { readSmallFileInsideCheckout, runGit } from '../adapters/pi/observations.mjs';

const NAMES = [
  ...bazelFiles,
  'build.gradle.kts', 'build.gradle', 'Package.swift', 'pubspec.yaml',
  'mix.exs', 'tsconfig.json', 'package.json', 'Cargo.toml', 'go.mod',
  ...composeNames, '*.tf',
  'openapitools.json',
  'manage.py', 'requirements.txt', 'Gemfile', 'gems.rb',
  ...gradleLaunchers, ...ruffConfigs, 'pytest.ini', 'setup.cfg', 'tox.ini', 'mypy.ini', '.mypy.ini',
];
const MAX_FOLDERS_DOWN = 4; // Reaches services/api/src/worker in a large monorepo.
// Without Git, folders are read one by one, so look at less.
const MAX_WALK_FOLDERS_DOWN = 3;
const MAX_WALK_ENTRIES = 400;
const MAX_FILES_PER_NAME = 200;
const SHARED_MANIFESTS = new Set(['package.json', 'pyproject.toml', 'setup.cfg']);
const MAX_SHARED_MANIFEST_BYTES = 4 * 1024 * 1024;
// Dependencies and sample projects do not show what the project itself uses.
const SKIPPED_FOLDERS = new Set([
  'node_modules', 'deps', '_build', 'vendor', 'test', 'tests', 'fixtures', '__fixtures__', 'examples',
]);

// Output and environments that Git does not list.
const UNTRACKED_FOLDERS = new Set(['dist', 'build', 'out', 'target', 'coverage', 'venv', 'env', '__pycache__', 'site-packages']);

// Match the source scope in stack-signals and framework-context. Filter
// these directories before the candidate limit so generated packages and
// test cases cannot crowd out their owning applications.
const PACKAGE_MARKERS = new Set(['package.json', 'tsconfig.json', ...bazelFiles]);
const PACKAGE_EXCLUSIONS = new Set(['__tests__', 'dist', '.next', '.expo']);
function eligibleMarker(path) {
  const marker = PACKAGE_MARKERS.has(posix.basename(path));
  return !posix.dirname(path).split('/').some(folder =>
    SKIPPED_FOLDERS.has(folder) || (marker && PACKAGE_EXCLUSIONS.has(folder)));
}

// Git answers from its index, so ignored files never appear and no folder is walked.
function listTracked(root) {
  const patterns = NAMES.flatMap((name) =>
    Array.from({ length: MAX_FOLDERS_DOWN }, (_, i) => `:(glob)${'*/'.repeat(i + 1)}${name}`));
  patterns.push(':(glob)*.tf');
  try {
    return runGit(root, ['ls-files', '-z', '--', ...patterns]).split('\0').filter(Boolean);
  } catch {
    return listFolders(root); // Not a Git checkout.
  }
}

/** The same files without Git, nearest folders first. Skips hidden folders, links and folders that Git users ignore. */
function listFolders(root) {
  if (resolve(root) === homedir()) return []; // Its folders are separate projects.
  const wanted = new Set(NAMES);
  const found = [];
  let entries = 0;
  let folders = [''];
  for (let depth = 0; depth <= MAX_WALK_FOLDERS_DOWN && folders.length; depth += 1) {
    const next = [];
    for (const folder of folders) {
      const children = [];
      try {
        const dir = opendirSync(join(root, folder));
        try {
          while (entries < MAX_WALK_ENTRIES) {
            const child = dir.readSync();
            if (!child) break;
            children.push(child);
            entries += 1;
          }
        } finally {
          dir.closeSync();
        }
      } catch { /* The directory may be unreadable or removed. */ }
      for (const child of children.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const path = posix.join(folder, child.name);
        if (child.isDirectory()) {
          if (!child.name.startsWith('.') && !SKIPPED_FOLDERS.has(child.name) && !UNTRACKED_FOLDERS.has(child.name)) next.push(path);
        } else if (child.name.endsWith('.tf') || (folder && wanted.has(child.name))) found.push(path);
      }
      if (entries === MAX_WALK_ENTRIES) return found;
    }
    folders = next;
  }
  return found;
}

// Share bounded reads across checks only within this discovery. Keep the
// original reader and limits for every miss, including after the memo fills.
function manifestReader(root) {
  const files = new Map();
  let remaining = MAX_SHARED_MANIFEST_BYTES;
  return (path, { retain = true } = {}) => {
    if (files.has(path)) return files.get(path);
    const name = posix.basename(path);
    let file = readSmallFileInsideCheckout(root, path);
    // A linked marker cannot supply an owner to the file adapter.
    if (file && file.relPath !== path && PACKAGE_MARKERS.has(name)) file = null;
    if (retain && SHARED_MANIFESTS.has(name)) {
      const bytes = file ? Buffer.byteLength(file.text) : 0;
      if (bytes <= remaining) {
        files.set(path, file);
        remaining -= bytes;
      }
    }
    return file;
  };
}

/**
 * Name each stack the project uses and the file that shows it, nearest to the root first.
 * Looks at the root folder and at tracked files up to four folders down, or without Git at a limited number of
 * files up to three folders down.
 *
 * @param {string} root
 * @param {{absPath:string, input:object}} [currentEdit] A completed native edit in a per-event hook.
 * @returns {Array<{ stack: string, file: string }>}
 */
export function detectStacks(root, currentEdit) {
  const read = manifestReader(root);
  const nearestFirst = (a, b) => a.split('/').length - b.split('/').length || (a < b ? -1 : 1);
  const tracked = listTracked(root)
    .filter((path) => !/\p{Cc}/u.test(path)) // The path is printed, so it must not control the terminal.
    .filter(eligibleMarker)
    .sort(nearestFirst);
  // The reader refuses links that leave the project, special files and files over 1 MiB.
  const candidates = (name) => [name, ...tracked.filter((path) => posix.basename(path) === name).slice(0, MAX_FILES_PER_NAME)];
  const find = (name, accepts = () => true) => candidates(name).find((path) => {
    const file = read(path);
    return file && accepts(file.text, path, file.relPath);
  });

  const python = new Map();
  const pythonFile = tool => find('pyproject.toml', (text, path) => {
    if (!python.has(path)) python.set(path, pythonProject(text));
    return python.get(path)[tool];
  });
  // The file checks reject a linked manifest, so it does not select a pack either.
  const django = name => find(name, (text, path, target) => target === path && djangoProject(name, text, path));
  const rails = name => find(name, (text, path, target) => target === path && railsProject(text, path));
  const compose = ['build.gradle.kts', 'build.gradle'].map(name => find(name, composeProject))
    .filter(Boolean).sort(nearestFirst)[0];
  const buildTool = (names, accepts) => {
    const nested = tracked.filter(path => names.includes(posix.basename(path))).slice(0, MAX_FILES_PER_NAME);
    return [...names, ...nested].find(path => {
      try {
        return accepts(root, path);
      } catch {
        return false;
      }
    });
  };

  const valdi = () => {
    for (const name of bazelFiles) {
      const file = find(name, valdiBuild);
      if (file) return file;
    }
  };
  // Use the same project evidence as the file operation. Arbitrary .tf
  // filenames come only from the index, including those at the root.
  const toolingPaths = ['package.json', 'pyproject.toml', ...composeNames, ...tracked].filter(toolingPath);
  const tooling = toolingProjectChecks.map(({ stack, path: pattern, check }) => {
    const matches = toolingPaths.filter(path => pattern.test(path)).slice(0, MAX_FILES_PER_NAME);
    const file = matches.find(path => {
      const data = read(path);
      if (data?.relPath !== path) return false;
      const context = { path, absPath: data.absPath, source: () => data.text };
      if (check(context) === true) return true;
      // A manager switch invalidates ordinary pnpm discovery. Require the
      // same lock and replacement evidence as the post-edit reminder.
      return stack === 'pnpm' && currentEdit?.absPath === data.absPath &&
        pnpmManagerChange.check({ ...context, input: currentEdit.input }) === true;
    });
    return { stack, file };
  });
  // Reuse the packages checked for pnpm. After its first match only
  // dependency discovery needs the rest, so avoid retaining them.
  const packages = new Map();
  for (const path of candidates('package.json')) {
    const file = read(path, { retain: false });
    if (!file) continue;
    for (const name of Object.keys(stackDependencies(file.text))) {
      if (name === 'tailwindcss' && !tailwindProject(file.text)) continue;
      const key = name === '@prisma/client' ? 'prisma' : name;
      if (!packages.has(key)) packages.set(key, path);
    }
  }
  return [
    ...tooling,
    { stack: 'typescript-node', file: find('tsconfig.json') ?? packages.get('typescript') },
    { stack: 'nextjs', file: packages.get('next') },
    { stack: 'expo', file: packages.get('expo') },
    { stack: 'react', file: packages.get('react') },
    { stack: 'angular', file: packages.get('@angular/core') },
    { stack: 'vue', file: packages.get('vue') },
    { stack: 'tailwind', file: packages.get('tailwindcss') },
    { stack: 'convex', file: packages.get('convex') },
    { stack: 'valdi', file: packages.get('valdi_core') ?? valdi() },
    { stack: 'prisma', file: packages.get('prisma') },
    { stack: 'django', file: django('manage.py') ?? django('pyproject.toml') ?? django('requirements.txt') },
    { stack: 'rails', file: rails('Gemfile') ?? rails('gems.rb') },
    { stack: 'jetpack-compose', file: compose },
    { stack: 'swiftui', file: find('Package.swift', text => appleTargets(text).length > 0) },
    { stack: 'flutter', file: find('pubspec.yaml', flutterProject) },
    { stack: 'elixir', file: find('mix.exs') },
    { stack: 'rust', file: find('Cargo.toml') },
    { stack: 'gradle', file: buildTool(gradleLaunchers, gradleProject) },
    { stack: 'ruff', file: buildTool(ruffConfigs, ruffProject) },
    { stack: 'openapi', file: buildTool(['openapitools.json'], openapiProject) },
    { stack: 'go', file: find('go.mod') },
    // Only the tools that the project sets up. A Python file alone does not show how it is checked.
    {
      stack: 'python-pytest',
      file: find('pytest.ini') ?? pythonFile('pytest') ??
        find('setup.cfg', text => /^\[tool:pytest\]/m.test(text)) ?? find('tox.ini', text => /^\[pytest\]/m.test(text)),
    },
    {
      stack: 'python-mypy',
      file: find('mypy.ini') ?? find('.mypy.ini') ?? pythonFile('mypy') ??
        find('setup.cfg', text => /^\[mypy\]/m.test(text)),
    },
  ].filter(({ file }) => file);
}
