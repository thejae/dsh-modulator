import assert from 'node:assert/strict';
import { test } from 'node:test';

import { checkSourceEnd } from '../src/source-end.mjs';

// Text that a scanner without the language's rules reads as unclosed or mismatched.
const COMPLETE = {
  'a.js': [
    '#!/usr/bin/env node (\nrun()',
    'if (x) /[(]/.test(y)',
    'const a = b / c / (d)',
    'a = x++ / 2 + "("',
    'const r = 1./2; f(3)',
    '`a${`b${c}`}(`',
    'const s = "a\\\n(b"; // (',
    'f(await (x) / a) / 2',
    'a.return / 2 / (b)',
  ],
  'a.ts': [
    'const a = x! / 2 / (3)',
    'type A<T> = T extends `${infer X}(` ? X : never',
  ],
  'a.rs': [
    '#![allow(\n  dead_code,\n)]',
    "fn f<'a>(x: &'a str) -> char { '(' }",
    'let x = b\'\\\'\'; let y = \'"\';',
    'let x = r#"("("#; let y = r"\\";',
    '/* /* ( */ ( */ fn a() {}',
    'let s = "a\n(b";',
  ],
  'a.go': ["r := '('; s := '\\''", 's := `(\\`', '/* ( */ var x = 1'],
  'a.py': [
    "x = '''(\n'''",
    'f"{{("',
    'from a import *',
    'def f(): ...',
    'x = 0.',
    '# only a comment:',
    'rb"\\"("',
  ],
  'a.ex': [
    'x = ?(; y = ?"',
    '[do: 1, end: 2, fn: 3]',
    'if x, do: :end, else: :fn',
    'm.end',
    '~s(a "b" #{f("}")} c)',
    '~S(#{)',
    '@doc """\nif x do "\n"""',
    '"#{if a do "x" end}"',
  ],
};

test('complete source is never reported as cut off', () => {
  for (const [path, texts] of Object.entries(COMPLETE)) {
    for (const text of texts) {
      assert.deepEqual(checkSourceEnd(path, text), { parse_ok: true }, `${path}: ${text}`);
      assert.deepEqual(checkSourceEnd(path, `${text}\n`), { parse_ok: true }, `${path}: ${text}`);
    }
  }
});

test('source that stops inside something names where it opened', () => {
  for (const [path, text, error] of [
    ['a.js', 'let a;\nexport function render() {', 'the file ends before the "{" on line 2 is closed'],
    ['a.mjs', 'f(a, [1,\n', 'the file ends before the "[" on line 1 is closed; 2 are open in total'],
    ['a.cjs', 'x = `a ${b} c', 'the file ends before the template string on line 1 is closed'],
    ['a.ts', 'interface A {\n  x: string;\n', 'the file ends before the "{" on line 1 is closed'],
    ['a.rs', 'fn test() {', 'the file ends before the "{" on line 1 is closed'],
    ['a.go', 'package a\n/* text', 'the file ends before the comment on line 2 is closed'],
    ['a.ex', 'defmodule Demo do\n  def a do\n  end\n', 'the file ends before the "do" on line 1 is closed'],
    ['a.exs', 'f = fn x ->', 'the file ends before the "fn" on line 1 is closed'],
    ['a.py', 'x = 1\nclass A(B', 'the file ends before the "(" on line 2 is closed'],
    ['a.py', 'x = 1\n\ndef f():\n    # todo\n', 'the file ends before the statement on line 3 is complete'],
  ]) assert.deepEqual(checkSourceEnd(path, text), { parse_ok: false, parse_error: error }, text);
});

test('text the scanner cannot read with confidence gets no answer', () => {
  for (const [path, text] of [
    ['a.jsx', 'f('],
    ['a.txt', 'f('],
    ['a.js', "x = <p>don't (</p>"], // JSX
    ['a.js', '} / ('], // regular expression or division
    ['a.js', 'f(]'],
    ['a.py', 'f"{d["("]}"'], // same quotes inside an f-string, Python 3.12
    ['a.js', '('.repeat(256 * 1024 + 1)],
  ]) assert.equal(checkSourceEnd(path, text), null, text.slice(0, 40));
});

test('hostile text at the size limit is read in linear time', () => {
  const many = unit => unit.repeat(60_000);
  for (const [path, text] of [
    ['a.js', many('`${')],
    ['a.js', many('a/')],
    ['a.rs', many('/*') + many('*/')],
    ['a.ex', '"""\n' + many(' """')],
  ]) {
    const start = performance.now();
    checkSourceEnd(path, text);
    // About 50 ms. A quadratic scan takes many seconds.
    assert.ok(performance.now() - start < 2000, `${path}: ${text.slice(0, 10)}`);
  }
});
