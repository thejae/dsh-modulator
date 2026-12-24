import { randomUUID } from 'node:crypto';
import {
  lstatSync, mkdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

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
  return join(realpathSync.native(current), ...missing);
}

export function isPathInsideDir(candidate, parent) {
  const rel = relative(canonicalizeRepoPath(parent), canonicalizeRepoPath(candidate));
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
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

// The lock covers the entire read/modify/write operation, including appends
// that compete with compaction. Never break a lock held by another process.
export function withStoreLock(lockPath, mutate) {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  try {
    mkdirSync(lockPath, { mode: 0o700 });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    throw new Error(`Store busy. Retry after the writer releases ${lockPath}`, { cause: err });
  }
  try {
    return mutate();
  } finally {
    rmdirSync(lockPath);
  }
}

export function writeFileAtomic(path, content) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } catch (err) {
    if (err.code !== 'EEXIST') {
      try { unlinkSync(tmp); } catch { /* Preserve the write failure. */ }
    }
    throw err;
  }
}
