// Reuse the paths and bytes of the input scan. Only bundled stack checks
// infer project ownership. Team checks keep their declared directory policy.
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { flutterScope } from './flutter-check.mjs';
import { pythonProject } from './python-project.mjs';

const stacks = new Map([
  ['flutter-check-before-finish', 'flutter'],
  ['go-check-before-finish', 'go'],
  ['rust-check-before-finish', 'rust'],
  ['python-pytest-before-finish', 'pytest'],
  ['python-mypy-before-finish', 'mypy'],
]);

export const projectTool = rule => rule.pack === 'stack' && !rule.expect?.params?.directory
  ? stacks.get(rule.id) : undefined;

function nearest(path, roots) {
  for (let dir = posix.dirname(path); ; dir = posix.dirname(dir)) {
    if (roots.has(dir)) return dir;
    if (dir === '.' || dir === '/') return null;
  }
}

const pythonMarker = /^(?:pyproject\.toml|setup\.py|pytest\.ini|setup\.cfg|tox\.ini|\.?mypy\.ini)$/;
function pythonConfig(name, text, tool) {
  if (name === 'pyproject.toml') return pythonProject(text)[tool];
  if (tool === 'mypy') return /^\.?mypy\.ini$/.test(name) || (name === 'setup.cfg' && /^\s*\[mypy\]/m.test(text));
  return name === 'pytest.ini' || (name === 'setup.cfg' && /^\s*\[tool:pytest\]/m.test(text)) ||
    (name === 'tox.ini' && /^\s*\[pytest\]/m.test(text));
}

// Python's packs share file globs. If the tool has local evidence, scope
// it to those projects. With no evidence, keep explicit stack selection.
export function projectScope(tool, files, isInput, present, readConfig, baseline) {
  if (tool === 'flutter') return flutterScope(files, isInput, present, readConfig, baseline);
  const marker = { go: 'go.mod', rust: 'Cargo.toml', elixir: 'mix.exs' }[tool];
  const roots = new Set();
  const markers = [];
  for (const file of files) {
    const name = posix.basename(file);
    if (marker ? name !== marker : !pythonMarker.test(name)) continue;
    const dir = posix.dirname(file);
    if (!isInput(marker ? file : posix.join(dir, 'pyproject.toml'))) continue;
    markers.push({ name, dir, file });
    if (markers.length > 200) return { incomplete: true };
  }
  // Git still lists tracked manifests after a working-tree deletion.
  const active = markers.filter(({ file }) => present(file));
  for (const { dir } of active) roots.add(dir);
  if (!roots.size) return null;

  const configured = new Set();
  const workspaces = new Set();
  for (const { name, dir, file } of active) {
    if (tool === 'go' || roots.size === 1) break;
    const text = readConfig(file);
    if (tool === 'rust') {
      if (/^\s*\[workspace\]/m.test(text)) workspaces.add(dir);
    } else if (tool === 'elixir') {
      if (/\bapps_path:\s*"apps"/.test(text)) workspaces.add(posix.join(dir, 'apps'));
    } else if (text === undefined || pythonConfig(name, text, tool)) configured.add(dir);
  }

  // Keep a Cargo workspace with one lock or a standard Mix umbrella together.
  if (workspaces.size) {
    const paths = new Set(files);
    for (const dir of roots) {
      if (dir === '.') continue;
      if (tool === 'elixir' && workspaces.has(posix.dirname(dir))) roots.delete(dir);
      if (tool === 'rust' && !workspaces.has(dir) && nearest(dir, workspaces) &&
          !paths.has(posix.join(dir, 'Cargo.lock'))) roots.delete(dir);
    }
  }
  const owners = configured.size ? configured : roots;
  return { owners, owner: path => {
    const dir = nearest(path, roots);
    return owners.has(dir) ? dir : null;
  } };
}

export function projectSnapshot({ owners, owner, supporting }) {
  const hashes = new Map([...owners].map(dir => [dir, createHash('sha256')]));
  return {
    add(path, ...parts) {
      if (supporting?.has(path)) return;
      // A go.work edit can affect every module. Hash its bytes only once.
      const dir = posix.basename(path) === 'go.work' ? null : owner(path);
      if (!hashes.has(dir)) hashes.set(dir, createHash('sha256'));
      for (const part of parts) hashes.get(dir).update(part);
    },
    finish() {
      const shared = hashes.get(null)?.digest('hex') ?? '';
      hashes.delete(null);
      return new Map([...hashes].map(([dir, hash]) => [dir, hash.update(shared).digest('hex')]));
    },
  };
}

// The aggregate digest is still the identity used by replay and finish facts.
// Partial passes can accumulate only on the same aggregate inputs.
export function observeProjects(state, snapshot, digest, start) {
  if (!state) return;
  if (!snapshot && !state.baseline) return;
  snapshot ??= new Map();
  state.baseline ??= start ? snapshot : new Map();
  if (state.digest === digest) return;
  state.digest = digest;
  state.passed = new Set();
  state.unavailable = new Map();
  state.required = new Set([...snapshot.keys()].filter(dir => state.baseline.get(dir) !== snapshot.get(dir)));
  // A removed module has no runnable folder. A rename still needs a check
  // at the destination, and every remaining edited project must pass.
  state.removed = !state.required.size && [...state.baseline.keys()].some(dir => !snapshot.has(dir));
}
