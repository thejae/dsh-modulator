// The checks that a project's own files show, for the start facts of a build or review.
// Reads a few files with a size limit and runs nothing, so it cannot tell whether a tool is installed.
// The text is part of the system prompt: the same files must always give the same text.
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pythonProject } from './python-project.mjs';

const TIME_LIMIT_MS = 400;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_NAMES = 6; // Per file.
const MAX_WORKSPACE_PACKAGES = 12;
const RE_SAFE_WORKSPACE_SEG = /^[\w.-]+$/;
const RE_SAFE_WORKSPACE_PATTERN = /^[\w.-]+(?:\/[\w.-]+)*(?:\/\*)?$/;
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
  return pythonProject(source).checks;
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

function workspacePatterns(manifest) {
  const raw = Array.isArray(manifest?.workspaces)
    ? manifest.workspaces
    : Array.isArray(manifest?.workspaces?.packages)
      ? manifest.workspaces.packages
      : [];
  return raw
    .filter(item => typeof item === 'string')
    .map(item => item.trim().replace(/^\.\//, '').replace(/\/+$/, ''))
    .filter(item => item && !item.includes('..') && RE_SAFE_WORKSPACE_PATTERN.test(item));
}

function listWorkspacePackageDirs(rootFolder, patterns) {
  const dirs = new Set();
  for (const pattern of patterns) {
    if (dirs.size >= MAX_WORKSPACE_PACKAGES) break;
    if (pattern.endsWith('/*')) {
      const parentRel = pattern.slice(0, -2);
      const parentAbs = join(rootFolder, parentRel);
      let entries;
      try {
        entries = readdirSync(parentAbs, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (dirs.size >= MAX_WORKSPACE_PACKAGES) break;
        if (!entry.isDirectory() || entry.name.startsWith('.') || !RE_SAFE_WORKSPACE_SEG.test(entry.name)) continue;
        const rel = `${parentRel}/${entry.name}`;
        if (existsSync(join(rootFolder, rel, 'package.json'))) dirs.add(rel);
      }
    } else if (existsSync(join(rootFolder, pattern, 'package.json'))) {
      dirs.add(pattern);
    }
  }
  return [...dirs].sort();
}

function workspacePackageLines(rootFolder, rootManifest, read, deadline) {
  const patterns = workspacePatterns(rootManifest);
  if (!patterns.length) return [];
  const pkgDirs = listWorkspacePackageDirs(rootFolder, patterns);
  if (!pkgDirs.length) return [];

  const pkgs = [];
  const dirByName = new Map();
  for (const relDir of pkgDirs) {
    if (performance.now() > deadline) return null;
    const raw = read(join(rootFolder, relDir), 'package.json');
    const manifest = parseManifest(raw);
    if (!manifest) continue;
    const checks = packageScripts(raw);
    const name = typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name.trim() : null;
    const deps = new Set([
      ...Object.keys(manifest.dependencies && typeof manifest.dependencies === 'object' ? manifest.dependencies : {}),
      ...Object.keys(manifest.devDependencies && typeof manifest.devDependencies === 'object' ? manifest.devDependencies : {}),
      ...Object.keys(manifest.peerDependencies && typeof manifest.peerDependencies === 'object' ? manifest.peerDependencies : {}),
    ]);
    pkgs.push({ relDir, name, checks, deps });
    if (name) dirByName.set(name, relDir);
  }

  // Compute direct + transitive reverse dependencies (`rdeps`) within the workspace.
  const directRdeps = new Map(pkgs.map(p => [p.relDir, new Set()]));
  for (const p of pkgs) {
    for (const depName of p.deps) {
      const targetDir = dirByName.get(depName);
      if (targetDir && targetDir !== p.relDir) directRdeps.get(targetDir).add(p.relDir);
    }
  }

  const lines = [];
  for (const p of pkgs) {
    if (!p.checks) continue;
    const visited = new Set();
    const queue = [...(directRdeps.get(p.relDir) ?? [])];
    while (queue.length) {
      const next = queue.shift();
      if (visited.has(next)) continue;
      visited.add(next);
      for (const upstream of directRdeps.get(next) ?? []) {
        if (!visited.has(upstream)) queue.push(upstream);
      }
    }
    const rdeps = [...visited].sort();
    const rdepSuffix = rdeps.length ? ` (rdeps: ${rdeps.slice(0, 4).join(', ')}${rdeps.length > 4 ? ` +${rdeps.length - 4}` : ''})` : '';
    lines.push(`\n${p.relDir} scripts: ${p.checks}${rdepSuffix}`);
  }
  return lines;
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

  // When invoked at a workspace root whose package.json declares `workspaces`, also list
  // sub-package check scripts and transitive reverse dependencies within remaining `maxBytes`.
  if (folders.length === 1) {
    const rootManifest = parseManifest(read(folders[0], 'package.json'));
    if (rootManifest) {
      const wsLines = workspacePackageLines(folders[0], rootManifest, read, deadline);
      if (wsLines === null) return '';
      for (const line of wsLines) {
        if (Buffer.byteLength(text + line) <= maxBytes) {
          text += line;
          listed = true;
        }
      }
    }
  }

  return listed && performance.now() <= deadline ? text : '';
}
