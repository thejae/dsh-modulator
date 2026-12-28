import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildSparseFenceToc,
  normalizeWindowsStoredPathInMessage,
  storeAndReference,
} from '../src/transforms/store-and-reference.mjs';

describe('normalizeWindowsStoredPathInMessage', () => {
  it('rewrites forward-slash, backslash, and mixed-separator variants to exact storedPath on win32', () => {
    const storedPath = 'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\offload-1\\artifacts\\s-1\\c-abc.txt';

    const forwardMsg =
      '[output stored outside checkout at C:/Users/runneradmin/AppData/Local/Temp/offload-1/artifacts/s-1/c-abc.txt (lines=900, exit_code=1)]\n' +
      'src/Foo.cs(12,5): error CS1002: ; expected\n' +
      'C:/other/unrelated/path.txt';
    const fixedForward = normalizeWindowsStoredPathInMessage(forwardMsg, storedPath, 'win32');
    assert.ok(fixedForward.includes(storedPath));
    assert.ok(fixedForward.includes('src/Foo.cs(12,5): error CS1002: ; expected'));
    assert.ok(fixedForward.includes('C:/other/unrelated/path.txt'));

    const exactMsg = `[output stored outside checkout at ${storedPath} (exit_code=1)]\nsrc/Bar.cs`;
    assert.equal(normalizeWindowsStoredPathInMessage(exactMsg, storedPath, 'win32'), exactMsg);

    const mixedMsg =
      'first: C:\\Users/runneradmin\\AppData/Local\\Temp/offload-1\\artifacts/s-1/c-abc.txt\n' +
      'second: C:/Users\\runneradmin/AppData\\Local/Temp\\offload-1/artifacts\\s-1\\c-abc.txt';
    const fixedMixed = normalizeWindowsStoredPathInMessage(mixedMsg, storedPath, 'win32');
    assert.equal(fixedMixed, `first: ${storedPath}\nsecond: ${storedPath}`);
  });

  it('handles paths longer than 260 characters, UNC paths, extended-length paths, and regex/dollar metacharacters on win32', () => {
    const longSegments = Array.from({ length: 20 }, (_, i) => `nested_directory_segment_${String(i).padStart(2, '0')}`).join('\\');
    const longDrivePath = `C:\\Users\\dev\\${longSegments}\\out.txt`;
    assert.ok(longDrivePath.length > 260);
    const longDriveMsg = `[output stored outside checkout at ${longDrivePath.replace(/\\/g, '/')} (exit_code=1)]`;
    const fixedLongDrive = normalizeWindowsStoredPathInMessage(longDriveMsg, longDrivePath, 'win32');
    assert.equal(fixedLongDrive, `[output stored outside checkout at ${longDrivePath} (exit_code=1)]`);

    const extendedLongPath = `\\\\?\\${longDrivePath}`;
    const extendedMixedMsg = `[path: //?/C:/Users\\dev/${longSegments.replace(/\\/g, '/')}/out.txt]`;
    assert.equal(
      normalizeWindowsStoredPathInMessage(extendedMixedMsg, extendedLongPath, 'win32'),
      `[path: ${extendedLongPath}]`,
    );

    const uncPath = '\\\\fileserver\\share\\artifacts\\session-1\\call.txt';
    const uncMsg = 'stored at //fileserver/share/artifacts/session-1/call.txt and \\\\fileserver/share\\artifacts/session-1/call.txt';
    assert.equal(
      normalizeWindowsStoredPathInMessage(uncMsg, uncPath, 'win32'),
      `stored at ${uncPath} and ${uncPath}`,
    );

    const specialPath = 'C:\\Users\\dev+1(test)[0]\\$1\\$&\\a.b\\out.txt';
    const specialMsg = 'at C:/Users/dev+1(test)[0]/$1/$&/a.b/out.txt done';
    assert.equal(
      normalizeWindowsStoredPathInMessage(specialMsg, specialPath, 'win32'),
      `at ${specialPath} done`,
    );
  });

  it('leaves POSIX hosts untouched because backslash is a valid filename character on POSIX', () => {
    const posixSlashPath = '/tmp/dir/a\\b/out.txt';
    const msg = 'stored at /tmp/dir/a/b/out.txt';
    assert.equal(normalizeWindowsStoredPathInMessage(msg, posixSlashPath, 'linux'), msg);
    assert.equal(normalizeWindowsStoredPathInMessage(msg, posixSlashPath, 'darwin'), msg);

    const winStylePath = 'C:\\Temp\\out.txt';
    const winMsg = 'stored at C:/Temp/out.txt';
    assert.equal(normalizeWindowsStoredPathInMessage(winMsg, winStylePath, 'linux'), winMsg);
    assert.equal(normalizeWindowsStoredPathInMessage(winMsg, winStylePath, 'darwin'), winMsg);
  });

  it('matches storeAndReference Windows output for standard and >260-char paths while preserving error line and exit code', () => {
    const failingDotnetOutput = Array.from({ length: 900 }, (_, i) =>
      i === 450 ? 'Foo.cs(12,5): error CS1002: ; expected' : `build step ${i}`,
    ).join('\n');

    const longSuffix = Array.from({ length: 16 }, (_, i) => `dir_${String(i).padStart(2, '0')}_segment`).join('\\');
    const cases = [
      {
        label: 'standard drive path',
        repoRoot: 'C:\\Users\\dev\\repo',
        externalArtifactDir: 'C:\\Users\\dev\\AppData\\Local\\Temp\\offload-1\\artifacts\\s-1',
      },
      {
        label: '>260-char drive path',
        repoRoot: 'C:\\Users\\dev\\repo',
        externalArtifactDir: `C:\\Users\\dev\\AppData\\Local\\Temp\\${longSuffix}\\artifacts\\s-1`,
      },
    ];

    for (const c of cases) {
      for (const isError of [false, true]) {
        const res = storeAndReference(
          { text: failingDotnetOutput, is_error: isError, exit_code: 1, session_id: 's', call_id: 'c' },
          {},
          { repoRoot: c.repoRoot, externalArtifactDir: c.externalArtifactDir },
        );
        const suggested = res.storage_instruction.suggested_external_path;
        assert.ok(suggested.includes('/'), `${c.label}: expected forward slashes in suggested path`);
        const winStoredPath = suggested.replace(/\//g, '\\');
        if (c.label.includes('>260')) {
          assert.ok(winStoredPath.length > 260, `expected >260 char storedPath, got ${winStoredPath.length}`);
        }
        assert.equal(res.text.includes(winStoredPath), false, 'raw store_and_reference text uses / separators');

        const normalizedWin = normalizeWindowsStoredPathInMessage(res.text, winStoredPath, 'win32');
        assert.equal(normalizedWin.includes(winStoredPath), true, `${c.label} isError=${isError}: must include exact win32 storedPath`);
        assert.equal(normalizedWin.includes('error CS1002'), true, `${c.label} isError=${isError}: must preserve error CS1002`);
        assert.match(normalizedWin, /exit_code=1\b/, `${c.label} isError=${isError}: must preserve exit_code=1`);

        assert.equal(normalizeWindowsStoredPathInMessage(res.text, winStoredPath, 'linux'), res.text);
      }
    }
  });
});

describe('buildSparseFenceToc and storeAndReference Landmark TOC', () => {
  it('credits only complete read lines at their original positions in a preview', () => {
    const preview = first => storeAndReference({
      tool: 'read',
      text: [first, ...Array(34).fill('balance() {}'), '// error detected', 'last() {}'].join('\n'),
    }, { preview_head_lines: 1, preview_tail_lines: 1, max_preview_bytes: 512 });
    const repeated = preview('balance() {}');
    assert.deepEqual(new Set(repeated.retained_read_lines), new Set([1, 36, 37]));
    const clipped = preview('界'.repeat(200));
    assert.match(clipped.text, /界…/);
    assert.ok(!clipped.retained_read_lines.includes(1));
  });

  it('indexes middle sections and discrepancy line offsets within max_preview_bytes', () => {
    const blocks = [];
    for (let s = 1; s <= 12; s += 1) {
      blocks.push(`## Section ${String(s).padStart(2, '0')}: Module check ${s}`);
      for (let i = 1; i <= 40; i += 1) {
        if (s === 6 && i === 20) {
          blocks.push('not ok 6 - ledger balance mismatch [CONTRACT_MISMATCH]');
        } else {
          blocks.push(`ok ${s}.${i} - checked invariant row ${i}`);
        }
      }
    }
    const rawText = blocks.join('\n');
    const toc = buildSparseFenceToc(rawText);
    assert.ok(toc.length >= 10 && toc.length <= 14);
    const flagged = toc.find((line) => line.includes('Section 06'));
    assert.ok(flagged, 'expected Section 06 entry in TOC');
    assert.match(flagged, /\[flags=1, first=L\d+\]/);

    const res = storeAndReference(
      { text: rawText, is_error: true, exit_code: 1, session_id: 's1', call_id: 'c1' },
      { max_preview_bytes: 4096 },
      { repoRoot: '/workspace/repo', externalArtifactDir: '/tmp/modulator-scratch' },
    );
    assert.ok(res.output_bytes <= 4096, `expected <= 4096 bytes, got ${res.output_bytes}`);
    assert.match(res.text, /\[Landmark TOC/);
    assert.match(res.text, /Section 06.*\[flags=1, first=L\d+\]/);
  });

  // node --test --test-name-pattern='retained failures' test/transforms.test.mjs
  it('keeps retained failures searchable without adding them to the pointer', () => {
    const capture = 'plain output\n'.repeat(900) + 'Exit code 1';
    const text = capture + '\n[earlier failures]\n--- FAIL: TestMiddle\n    x_test.go:5: got 19, want 22';
    const stored = storeAndReference({ text, captureChars: capture.length, is_error: true, exit_code: 1 });
    assert.match(stored.text, /Earlier failures L902\.\.L904/);
    assert.doesNotMatch(stored.text, /TestMiddle/);
    assert.equal(stored.storage_instruction.content, text);
  });

  it('falls back to fixed-stride page fences on unheaded outputs and omits TOC on short outputs', () => {
    const shortText = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');
    assert.deepEqual(buildSparseFenceToc(shortText), []);

    const plainLong = Array.from({ length: 500 }, (_, i) =>
      i === 275 ? 'AssertionError: expected 42 got 41' : `trace step ${i}`,
    ).join('\n');
    const toc = buildSparseFenceToc(plainLong);
    assert.ok(toc.length >= 4 && toc.length <= 14);
    assert.ok(toc.some((line) => line.includes('[flags=1, first=L276]')));
  });
});
