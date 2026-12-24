import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import { inspectPreCommitHygiene } from '../src/hygiene-checkpoint.mjs';

test('inspectPreCommitHygiene syntax-checks JS files without false positives', () => {
  const dir = mkdtempSync(join(tmpdir(), 'modulator-hygiene-'));
  try {
    writeFileSync(join(dir, 'good.js'), 'export const answer = 42;\n');
    writeFileSync(join(dir, 'broken.js'), 'function f( {\n');

    const good = inspectPreCommitHygiene({
      cwd: dir,
      changedFiles: ['good.js'],
      checkGitDiff: false,
      checkWarningSuppressions: false,
      checkStrayArtifacts: false,
      checkPostCommitDirty: false,
    });
    assert.deepEqual(good.issues.filter((i) => i.kind === 'syntax_error'), []);
    assert.equal(good.ok, true);

    const broken = inspectPreCommitHygiene({
      cwd: dir,
      changedFiles: ['broken.js'],
      checkGitDiff: false,
      checkWarningSuppressions: false,
      checkStrayArtifacts: false,
      checkPostCommitDirty: false,
    });
    const syntaxIssues = broken.issues.filter((i) => i.kind === 'syntax_error');
    assert.equal(syntaxIssues.length, 1);
    assert.equal(syntaxIssues[0].file, 'broken.js');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inspectPreCommitHygiene reports a missing node checker as a checker failure, not a syntax error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'modulator-hygiene-'));
  const emptyBin = mkdtempSync(join(tmpdir(), 'modulator-nobin-'));
  const savedExecPath = process.execPath;
  const savedPath = process.env.PATH;
  try {
    writeFileSync(join(dir, 'good.js'), 'export const answer = 42;\n');
    process.execPath = join(emptyBin, 'pi-bolt');
    process.env.PATH = emptyBin;

    const res = inspectPreCommitHygiene({
      cwd: dir,
      changedFiles: ['good.js'],
      checkGitDiff: false,
      checkWarningSuppressions: false,
      checkStrayArtifacts: false,
      checkPostCommitDirty: false,
    });
    assert.equal(res.ok, false);
    const syntaxIssues = res.issues.filter((i) => i.kind === 'syntax_error');
    const checkerIssues = res.issues.filter((i) => i.kind === 'syntax_checker_failure');
    assert.equal(syntaxIssues.length, 0);
    assert.equal(checkerIssues.length, 1);
    assert.match(checkerIssues[0].detail, /Could not run syntax check/);
  } finally {
    process.execPath = savedExecPath;
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
    rmSync(emptyBin, { recursive: true, force: true });
  }
});

test('compiled hosts skip checkout executables and distinguish a failed Node shim', {
  skip: process.platform === 'win32',
}, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'modulator-compiled-'));
  const bin = mkdtempSync(join(tmpdir(), 'modulator-shim-'));
  const originalNode = process.execPath;
  const originalPath = process.env.PATH;
  t.after(() => {
    process.execPath = originalNode;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    rmSync(dir, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  });

  writeFileSync(join(dir, 'valid.js'), 'let answer = 42;');
  writeFileSync(join(dir, 'node'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  process.execPath = join(bin, 'pi-bolt');
  process.env.PATH = ['.', '', dir, dirname(originalNode)].join(delimiter);
  const inspect = () => inspectPreCommitHygiene({ cwd: dir, changedFiles: ['valid.js'] });
  assert.equal(inspect().ok, true);

  writeFileSync(join(bin, 'node'), '#!/bin/sh\necho "runtime unavailable" >&2\nexit 1\n', { mode: 0o755 });
  process.env.PATH = bin;
  assert.deepEqual(inspect().issues.map(i => i.kind), ['syntax_checker_failure']);
});
