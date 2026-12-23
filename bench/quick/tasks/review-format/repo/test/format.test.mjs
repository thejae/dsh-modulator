import test from 'node:test';
import assert from 'node:assert/strict';
import { pad2 } from '../src/format.mjs';

test('pads numbers to two digits', () => {
  assert.equal(pad2(4), '04');
});
