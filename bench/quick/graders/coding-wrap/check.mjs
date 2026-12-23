// Hidden external grader for the wrapText micro coding task.
// It runs against the agent worktree (AB_TASK_DIR) and writes a check report.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const taskDir = process.env.AB_TASK_DIR;
const reportPath = process.env.AB_CHECK_REPORT;
const resultPath = process.env.AB_RESULT_FILE;
if (!taskDir) {
  console.error('AB_TASK_DIR is required');
  process.exit(2);
}

const checks = [];
function check(name, fn) {
  try {
    const detail = fn();
    checks.push({ name, ok: true, message: detail ?? 'ok' });
  } catch (error) {
    checks.push({ name, ok: false, message: error instanceof Error ? error.message : String(error) });
  }
}
function equal(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

let wrapText;
try {
  const moduleUrl = pathToFileURL(join(taskDir, 'src/wrap.mjs')).href + `?t=${Date.now()}`;
  ({ wrapText } = await import(moduleUrl));
  if (typeof wrapText !== 'function') throw new Error('wrapText is not exported as a function');
} catch (error) {
  checks.push({ name: 'module loads', ok: false, message: error instanceof Error ? error.message : String(error) });
}

if (typeof wrapText === 'function') {
  check('R1 validation', () => {
    for (const badText of [null, 42, {}, []]) {
      let threw = false;
      try { wrapText(badText, 10); } catch (error) { threw = error instanceof TypeError; }
      equal(threw, true, `text ${JSON.stringify(badText)} TypeError`);
    }
    for (const badWidth of [0, -1, 1.5, NaN, '3', Infinity]) {
      let threw = false;
      try { wrapText('a b', badWidth); } catch (error) { threw = error instanceof RangeError; }
      equal(threw, true, `width ${String(badWidth)} RangeError`);
    }
    return 'TypeError/RangeError validation';
  });
  check('R1 had public example', () => equal(wrapText('one two three', 7), 'one two\nthree', 'basic wrap'));
  check('R2 CRLF and CR normalization', () => {
    equal(wrapText('aa bb\r\ncc dd', 20), 'aa bb\ncc dd', 'CRLF');
    equal(wrapText('aa bb\rcc dd', 20), 'aa bb\ncc dd', 'CR');
  });
  check('R3 paragraph and blank-line preservation', () => {
    equal(wrapText('', 5), '', 'empty');
    equal(wrapText('   \t ', 5), '', 'whitespace-only paragraph');
    equal(wrapText('one two\n\nthree four', 7), 'one two\n\nthree\nfour', 'blank line');
    equal(wrapText('abc\n', 10), 'abc\n', 'trailing newline');
    equal(wrapText('  a   b  \n\tc\t', 10), 'a b\nc', 'edge whitespace');
  });
  check('R4 whitespace runs collapse', () => {
    equal(wrapText('a     b\t\tc', 5), 'a b c', 'spaces/tabs');
    equal(wrapText('a \t b', 3), 'a b', 'mixed spacing');
  });
  check('R5 greedy packing and long words', () => {
    equal(wrapText('aa bb cc dd', 5), 'aa bb\ncc dd', 'greedy lines');
    equal(wrapText('a b c', 1), 'a\nb\nc', 'width one');
    equal(wrapText('supercalifragilistic ok', 5), 'supercalifragilistic\nok', 'long word unsplit');
    equal(wrapText('width exactly', 13), 'width exactly', 'exact width');
    equal(wrapText('a bb ccc dddd', 4), 'a bb\nccc\ndddd', 'mixed lengths');
  });
  check('R6 pure and no trailing spaces', () => {
    const input = 'one   two three';
    equal(wrapText(input, 8), wrapText(input, 8), 'deterministic');
    equal(wrapText(input, 8), 'one two\nthree', 'no trailing spaces');
    equal(wrapText('one two', 100), 'one two', 'single line');
  });
}

const passed = checks.filter(item => item.ok).length;
const total = checks.length;
const report = {
  passed,
  total,
  checks,
};
if (reportPath) {
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
}
if (resultPath) {
  // The runner created AB_RESULT_FILE; expose the grader view without
  // overwriting the attempt result (the runner merges this report itself).
  try {
    JSON.parse(readFileSync(resultPath, 'utf8'));
  } catch {
    // Optional read; absence is not a grader failure.
  }
}
console.log(`${passed}/${total} checks passed`);
for (const item of checks) {
  console.log(`${item.ok ? 'PASS' : 'FAIL'} ${item.name}: ${item.message}`);
}
process.exit(passed === total && total > 0 ? 0 : 1);
