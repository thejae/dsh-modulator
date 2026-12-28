import test from 'node:test';
import assert from 'node:assert/strict';
import { compactOutput } from '../src/transforms/compact-output.mjs';

test('compactOutput clusters repeated runtime failure syndromes and preserves middle distinct syndromes + app stack frames', () => {
  const outerDup = (i) => [
    `not ok ${i} - billing rounding case ${i}`,
    `AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:`,
    `  actual: ${100 + i}`,
    `  expected: ${101 + i}`,
    `    at roundInvoice (file:///repo/src/billing.mjs:42:11)`,
    `    at TestContext.<anonymous> (file:///repo/test/billing.test.mjs:18:5)`,
  ].join('\n');

  const middleDistinct = [
    'not ok 41 - auth token expiry boundary',
    'RangeError: Negative TTL not allowed',
    '  actual: -5',
    '  expected: 0',
    '    at checkExpiry (file:///repo/src/auth.mjs:88:9)',
    '    at TestContext.<anonymous> (file:///repo/test/auth.test.mjs:27:5)',
  ].join('\n');

  const log = [
    'TAP version 13',
    ...Array.from({ length: 40 }, (_, i) => outerDup(i + 1)),
    middleDistinct,
    ...Array.from({ length: 40 }, (_, i) => outerDup(i + 42)),
    '# tests 81',
    '# pass 0',
    '# fail 81',
  ].join('\n');

  const res = compactOutput({ text: log, isError: true, exitCode: 1 }, { max_lines: 120, max_bytes: 8192 });
  assert.equal(res.changed, true);
  assert.match(res.text, /RangeError: Negative TTL not allowed/);
  assert.match(res.text, /src\/auth\.mjs:88:9/);
  assert.match(res.text, /src\/billing\.mjs:42:11/);
  assert.match(res.text, /\[syndrome-collapsed: \+79 identical AssertionError \[ERR_ASSERTION\] failures at src\/billing\.mjs:42\]/);
  assert.ok(res.output_lines <= 120);
  assert.ok(res.output_bytes <= 8192);
});
