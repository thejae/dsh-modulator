import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeEditTarget } from '../src/edit-target.mjs';

const filler = (count, from = 0) => Array.from({ length: count }, (_, i) => `const setting${from + i} = load(${from + i});`);
const BLOCK = [
  'export function refreshCache(state) {',
  '  const entry = state.entries.get(state.key);',
  '  if (!entry) return null;',
  '  return entry.value;',
  '}',
];
const FILE = [...filler(1800), ...BLOCK, ...filler(200, 1800)].join('\n') + '\n';
const STALE = BLOCK.with(2, '  if (entry.expired) return null;').join('\n');
const describeOne = (text, oldText) => describeEditTarget(text, { edits: [{ oldText, newText: '' }] }, '');

describe('failed edit target', () => {
  it('shows numbered lines around a target late in the file, for every argument format', () => {
    const calls = {
      pi: [{ edits: [{ oldText: STALE }] }, 'Could not find the exact text in a.js.'],
      'pi, second of two edits': [
        { edits: [{ oldText: 'const setting3 = load(3);' }, { oldText: STALE }] },
        'Could not find edits[1] in a.js. The oldText must match exactly.',
      ],
      'pi, older single form': [{ oldText: STALE }, ''],
      dsh: [{ old_string: STALE }, ''],
      opencode: [{ oldString: STALE }, ''],
    };
    for (const [name, [input, error]] of Object.entries(calls)) {
      const result = describeEditTarget(FILE, input, error);
      assert.match(result.current, /\n1803:   if \(!entry\) return null;\n/, name);
      assert.doesNotMatch(result.current, /setting3 /, name);
      assert.equal(result.content, FILE.split('\n').slice(result.start - 1, result.end).join('\n'), name);
    }
  });

  it('finds a target that differs only in spacing, quotes or line endings', () => {
    const file = [...filler(300), "  register('refresh', { every: 5 });", ...filler(300, 300)];
    for (const text of [file.join('\n'), file.join('\r\n')]) {
      const { current } = describeOne(text, '\tregister("refresh", {every: 5});\r\n');
      assert.match(current, /\n301:   register\('refresh', \{ every: 5 \}\);\n/);
    }
  });

  it('finds a target that starts and ends inside a line, but not inside a word', () => {
    const file = [...filler(300), 'return recount(total);', ...filler(300, 300)].join('\n');
    assert.match(describeOne(file, 'recount( total )').current, /\n301: /);
    assert.equal(describeOne(file, 'count( total )').start, undefined);
  });

  it('shows no text when several places match equally well', () => {
    const file = [...filler(300), ...BLOCK, ...filler(300, 300), ...BLOCK].join('\n');
    const result = describeOne(file, STALE);
    assert.match(result.current, /several places: lines 301, 606\./);
    assert.equal(result.content, '');
  });

  it('shows no text when the target is absent, weak or not known', () => {
    const file = [...filler(300), 'done();', '}', ...filler(300, 300)].join('\n');
    const absent = [
      [{ oldText: 'function neverWritten() {\n  return missing;\n}' }, ''],
      [{ oldText: '}' }, ''],
      // One common line does not identify a target that is otherwise different.
      [{ oldText: 'const setting5 = load(5);\nfirst(unknownThing, other);\nsecond(unknownThing, other);\nthird(unknownThing, other);' }, ''],
      // The error does not say which edit failed.
      [{ edits: [{ oldText: 'const setting5 = load(5);' }, { oldText: 'missing' }] }, 'No match'],
      [null, ''],
    ];
    for (const [input, error] of absent) {
      const result = describeEditTarget(file, input, error);
      assert.match(result.current, /^None shown, .*Search the file/, JSON.stringify(input));
      assert.equal(result.content, '');
    }
    assert.match(describeOne('\0'.repeat(5000), 'anything here').current, /^None shown, because the file is not plain text/);
  });

  it('shows a short file whole, also without a match', () => {
    const result = describeOne("export const routes = [\n  '/health',\n];\n", 'NO_SUCH_ANCHOR');
    assert.match(result.current, /^The whole file .*\n1: export const routes = \[\n2:   '\/health',\n3: \];$/);
    assert.equal(result.whole, true);
  });

  it('keeps a long target within the message limit and shows the line that differs', () => {
    const long = Array.from({ length: 200 }, (_, i) => `  await step${i}('größe ${i}');`);
    const file = [...filler(500), ...long, `const table = '${'€'.repeat(5000)}';`].join('\n');
    const middle = describeOne(file, long.with(150, '  await renamed();').join('\n'));
    assert.match(middle.current, /\n651:   await step150\(/);
    const cut = describeOne(file, `const table =  '${'€'.repeat(5000)}';`);
    assert.match(cut.current, /\n701: const table = '€+… \(line cut\)$/);
    for (const { current } of [middle, cut]) assert.ok(Buffer.byteLength(current) <= 2048);
  });
});
