// Finds the commits a build made, so a self-review can cover them together
// with the uncommitted changes. The HEAD reflog is the only record that tells a
// commit made here from one that a pull, merge or checkout brought in.
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isNestedCheckout, runGit, sha256Prefixed } from './observations.mjs';

const MAX_REFLOG_ENTRIES = 1000;
const RE_COMMIT_ACTION = /^(?:commit|cherry-pick|revert|am)\b/;

function readHead(cwd) {
  try {
    return runGit(cwd, ['rev-parse', '--verify', '-q', 'HEAD']).trim();
  } catch {
    return null; // No commits yet, or not a repository.
  }
}

/** Newest first. Each entry is `<sha>\t<selector with time>\t<action>`. */
function readHeadLog(cwd, limit) {
  try {
    return runGit(cwd, ['log', '-g', `-n${limit}`, '--no-show-signature', '--no-color', '--date=raw',
      '--format=%H%x09%gd%x09%gs', 'HEAD', '--']).split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

/** Remember where HEAD is. Commits made after this point belong to the build. */
export function markHead(cwd) {
  const read = () => ({ head: readHead(cwd), entry: readHeadLog(cwd, 1)[0] ?? null });
  const mark = read();
  // Without a complete mark, no review can cover the commits of the build. One slow Git call must not cause that.
  return mark.head && mark.entry ? mark : read();
}

/**
 * Find the commits made since `mark`. `base` is the commit they started from and
 * `tip` the last of them; they are equal when there are none. `problem` says why
 * a diff from `base` would not show exactly this build's work.
 */
function commitsSince(cwd, mark, head) {
  if (!mark.head) return { base: null, tip: head, problem: 'the repository had no commits when the build started' };
  const entries = readHeadLog(cwd, MAX_REFLOG_ENTRIES);
  const known = entries.indexOf(mark.entry);
  if (known < 0 || !entries[0].startsWith(head)) {
    return head === mark.head ? { base: head, tip: head }
      : { base: null, tip: head, problem: 'Git has no complete record of how HEAD moved' };
  }
  let base = mark.head;
  let tip = base;
  let position = base;
  let merged = false;
  const own = new Set();
  for (const entry of entries.slice(0, known).reverse()) {
    const [sha, , action] = entry.split('\t');
    if (RE_COMMIT_ACTION.test(action)) {
      // A commit on top of other history, or one that completes a merge, mixes both.
      merged ||= position !== tip || action.startsWith('commit (merge)');
      own.add(sha);
      tip = sha;
    } else if (tip === base) {
      base = tip = sha; // Nothing committed yet: HEAD only moved to other history.
    } else if (action.startsWith('reset:') && position === tip && (sha === base || own.has(sha))) {
      tip = sha; // Commits were undone. Their changes are uncommitted now, or gone.
      if (tip === base) merged = false;
    }
    position = sha;
  }
  return { base, tip, problem: merged || position !== tip
    ? 'HEAD also moved to other history, for example by a merge, rebase or checkout' : null };
}

/** The tree Git would commit now, without nested checkouts or changes to its index. */
function worktreeTree(cwd, objects = null) {
  const temp = mkdtempSync(join(tmpdir(), 'pi-modulator-tree-'));
  try {
    const root = runGit(cwd, ['rev-parse', '--show-toplevel']).replace(/\n$/, '');
    const gitPath = name => resolve(root, runGit(root, ['rev-parse', '--git-path', name]).replace(/\n$/, ''));
    const index = gitPath('index');
    const env = {
      GIT_INDEX_FILE: join(temp, 'index'),
      GIT_OBJECT_DIRECTORY: objects ?? join(temp, 'objects'),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(gitPath('objects')),
    };
    if (!objects) mkdirSync(env.GIT_OBJECT_DIRECTORY);
    copyFileSync(index, env.GIT_INDEX_FILE);
    // Git rechecks files as new as the index. A newer copy would hide recent edits.
    const mtime = Math.floor(statSync(index).mtimeMs / 1000);
    utimesSync(env.GIT_INDEX_FILE, mtime, mtime);
    const git = (...args) => runGit(root, ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], undefined, env);
    // Git would add a nested checkout as a link to its commit, or fail when it has none.
    const nested = git('ls-files', '--others', '--exclude-standard', '-z').split('\0')
      .filter(path => isNestedCheckout(root, path));
    git('add', '-A', '--', '.', ...nested.map(path => `:(exclude,top,literal)${path}`));
    return git('write-tree').trim();
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** Save a dirty command-start tree in private Git objects without changing the builder's index or refs. */
export function captureBuildBaseline(root, head, repo) {
  mkdirSync(repo, { mode: 0o700 });
  try {
    runGit(root, ['init', '--bare', '--template=', repo]);
    const objects = join(repo, 'objects');
    const alternate = runGit(root, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']).replace(/\n$/, '');
    writeFileSync(join(objects, 'info', 'alternates'), alternate + '\n');
    const tree = worktreeTree(root, objects);
    const git = (...args) => runGit(root, ['--git-dir', repo, '-c', 'core.hooksPath=/dev/null',
      '-c', 'user.name=Modulator', '-c', 'user.email=modulator@localhost', ...args]);
    const commit = git('commit-tree', tree, '-p', head, '-m', 'Build command baseline').trim();
    git('update-ref', 'refs/heads/baseline', commit);
    return { tree, commit };
  } catch (error) {
    rmSync(repo, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Describe what a self-review of the build must cover. Returns
 * - `base`, `revision`: the commit to compare with and an ID of the resulting
 *   content. Committing reviewed changes keeps both, so they stay reviewed.
 *   A known base with a null revision means the build made no net change.
 * - `commits`: ID of the committed part when no review can cover it, and
 *   `problem`: the reason.
 */
export function captureReviewScope(cwd, mark, git, baselineTree = null) {
  const head = git.head_sha;
  if (!head) return null;
  const { base, tip, problem = null } = commitsSince(cwd, mark, head);
  const committed = tip !== base;
  const treeOf = sha => runGit(cwd, ['rev-parse', `${sha}^{tree}`]).trim();
  const id = (from, tree) => sha256Prefixed(`${from}\0${tree}`);
  try {
    // Uncommitted changes can still be reviewed when the commits cannot.
    const from = problem ? head : base;
    const tree = git.dirty ? worktreeTree(cwd) : treeOf(head);
    const before = baselineTree ?? treeOf(from);
    return {
      base: from,
      revision: tree === before ? null : id(baselineTree ?? from, tree),
      commits: problem && base ? id(base, treeOf(tip)) : null,
      problem,
    };
  } catch {
    return committed
      ? { base: null, revision: null, commits: null, problem: problem ?? 'Git could not provide a complete diff of them' }
      : null;
  }
}
