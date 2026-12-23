import test from 'node:test';
import assert from 'node:assert/strict';
import { wrapText } from '../src/wrap.mjs';

test('wraps a short sentence at word boundaries', () => {
  assert.equal(wrapText('one two three', 7), 'one two\nthree');
});

test('rejects non-positive widths', () => {
  assert.throws(() => wrapText('a', 0), RangeError);
});
