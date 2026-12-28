import { randomUUID } from 'node:crypto';
import {
  lstatSync, mkdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import nodePath, { basename, dirname, join, resolve } from 'node:path';

/** Windows can return a real path as `\\?\C:\repo`, which `relative` takes for another drive than `C:\repo`. */
export const withoutLongPathPrefix = (path) =>
  path.replace(/^\\\\\?\\(UNC\\)?/i, (_, unc) => unc ? '\\\\' : '');

/** Editors and PowerShell 5.1 on Windows start a UTF-8 file with a byte order mark, which `JSON.parse` rejects. */
export const parseJsonText = (text) => JSON.parse(text.replace(/^\uFEFF/, ''));

// Resolve the deepest existing ancestor. A dangling link or inaccessible
// ancestor is an error, since its destination cannot be checked.
export function canonicalizeRepoPath(path) {
  if (typeof path !== 'string' || !path.trim()) throw new TypeError('repoPath must be a non-empty string');
  let current = resolve(path);
  const missing = [];
  while (!lstatSync(current, { throwIfNoEntry: false })) {
    if (dirname(current) === current) throw new Error(`Cannot resolve root of ${path}`);
    missing.unshift(basename(current));
    current = dirname(current);
  }
  return join(withoutLongPathPrefix(realpathSync.native(current)), ...missing);
}

/** Compare two canonical paths. The Windows `relative` ignores case and gives an absolute path across drives. */
export function isInsideCanonical(candidate, parent, { relative, sep, isAbsolute } = nodePath) {
  const rel = relative(withoutLongPathPrefix(parent), withoutLongPathPrefix(candidate));
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function isPathInsideDir(candidate, parent) {
  return isInsideCanonical(canonicalizeRepoPath(candidate), canonicalizeRepoPath(parent));
}

export function assertOutsideRepo(path, repoPath) {
  if (isPathInsideDir(path, repoPath)) {
    throw new Error(`Refused storage inside repository checkout (${repoPath}): ${path}`);
  }
}

export function checkStoreFile(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) {
    throw new Error(`Expected a regular storage file without symlinks or additional hard links at ${path}`);
  }
  return stat;
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Sessions share one store, and a write holds the lock for about a millisecond.
const LOCK_WAIT_MS = 500;

// The lock covers the entire read/modify/write operation, including appends
// that compete with compaction. Never break a lock held by another process.
export function withStoreLock(lockPath, mutate) {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(lockPath, { mode: 0o700 });
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (Date.now() >= deadline) {
        throw new Error(`Store busy. Retry after the writer releases ${lockPath}`, { cause: err });
      }
      // Writes are synchronous, so the wait is too. The random part keeps waiting sessions out of step.
      sleepSync(1 + Math.random() * 10);
    }
  }
  try {
    return mutate();
  } finally {
    rmdirSync(lockPath);
  }
}

const RENAME_RETRIES = 3;
const RENAME_WAIT_MS = 15;

/** Rename over a file. On Windows this fails for a moment while a virus scanner or an editor has the target open. */
export function renameWithRetry(from, to, { platform = process.platform, rename = renameSync } = {}) {
  for (let retry = 0; ; retry += 1) {
    try {
      return rename(from, to);
    } catch (err) {
      if (platform !== 'win32' || retry >= RENAME_RETRIES || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
      sleepSync(RENAME_WAIT_MS);
    }
  }
}

export function writeFileAtomic(path, content) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
    renameWithRetry(tmp, path);
  } catch (err) {
    if (err.code !== 'EEXIST') {
      try { unlinkSync(tmp); } catch { /* Preserve the write failure. */ }
    }
    throw err;
  }
}
