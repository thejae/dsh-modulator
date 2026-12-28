// Deterministic $0-LLM Furnas (1986) Generalized Fisheye block-snapped reads and
// once-per-revision out-of-window top-level declaration outline for large (>250-line) files.

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { resolveInsideCheckout } from './observations.mjs';
import { isTestFilePath } from '../../habit-guards.mjs';
import { indexLangDecls } from '../lang-decls.mjs';

export const FISHEYE_MIN_LINES = 250;
export const FISHEYE_EXTRA_LINES = 35;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_SNAP_LIMIT = 150;
const MAX_SNAP_BYTES = 50 * 1024; // Pi read's default byte limit.

function splitLines(text) {
  if (typeof text !== 'string' || !text.length) return [];
  const raw = text.replace(/\r\n/g, '\n').split('\n');
  if (raw.length > 1 && raw.at(-1) === '') raw.pop();
  return raw;
}

function readBoundedFile(cwd, relPath) {
  const res = resolveInsideCheckout(cwd, relPath);
  if (!res.ok) return null;
  try {
    const st = lstatSync(res.absPath, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size > MAX_FILE_BYTES) return null;
    const text = readFileSync(res.absPath, 'utf8');
    if (text.includes('\u0000')) return null;
    return { relPath: res.relPath, text };
  } catch {
    return null;
  }
}

export function countBraceDelta(line) {
  let delta = 0;
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') delta += 1;
    else if (ch === '}') delta -= 1;
  }
  return delta;
}

export function indexTopLevelDecls(relPath, lines) {
  const ext = extname(relPath).toLowerCase();
  const langDecls = indexLangDecls(ext, lines);
  if (langDecls) return langDecls;
  const decls = [];
  if (ext === '.ex') {
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^\s{0,4}(defmodule|defp?)\s+([A-Za-z_][A-Za-z0-9_.?!]*)(?:\(([^)]*)\))?/.exec(lines[i]);
      if (!m) continue;
      const startLine = i + 1;
      const sig = lines[i].trim().replace(/\s+do\s*$/, '').slice(0, 88);
      let endLine = Math.min(lines.length, startLine + 24);
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^\s{0,4}(?:defmodule|defp?|@doc|@spec)\b/.test(lines[j])) {
          endLine = j;
          break;
        }
        if (j === lines.length - 1) endLine = lines.length;
      }
      decls.push({ name: m[2], startLine, endLine: Math.max(startLine, endLine), sig });
    }
    return decls;
  }
  if (ext === '.py') {
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(lines[i]);
      if (!m) continue;
      const startLine = i + 1;
      let endLine = lines.length;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^(?:async\s+)?(?:def|class)\s+/.test(lines[j])) {
          endLine = j;
          break;
        }
      }
      decls.push({ name: m[2], startLine, endLine, sig: lines[i].trim().slice(0, 88) });
    }
    return decls;
  }
  return decls;
}

export function computeFisheyeReadSnap(cwd, targetPath, rawOffset, rawLimit) {
  if (!cwd || !targetPath || isTestFilePath(targetPath)) return null;
  if (
    !Number.isInteger(rawOffset) ||
    rawOffset < 1 ||
    !Number.isInteger(rawLimit) ||
    rawLimit < 1 ||
    rawLimit > MAX_SNAP_LIMIT
  ) {
    return null;
  }
  const loaded = readBoundedFile(cwd, targetPath);
  if (!loaded) return null;
  const lines = splitLines(loaded.text);
  const total = lines.length;
  if (total <= FISHEYE_MIN_LINES || rawOffset > total) return null;

  // Only expand the requested range. Pi counts a trailing newline as an
  // extra empty line and handles offsets beyond EOF itself.
  const reqStart = rawOffset;
  const reqEnd = reqStart + rawLimit - 1;
  const maxLines = rawLimit + FISHEYE_EXTRA_LINES;

  const decls = indexTopLevelDecls(loaded.relPath, lines);
  if (decls.length === 0) return null;

  let snapStart = reqStart;
  let snapEnd = reqEnd;
  const startDecl = decls.find((d) => d.startLine < reqStart && d.endLine >= reqStart);
  if (startDecl && (snapEnd - startDecl.startLine + 1) <= maxLines) {
    snapStart = startDecl.startLine;
  }
  const endDecl = decls.find((d) => d.startLine <= reqEnd && d.endLine > reqEnd);
  if (endDecl && (endDecl.endLine - snapStart + 1) <= maxLines) {
    snapEnd = endDecl.endLine;
  }

  const snapLimit = snapEnd - snapStart + 1;
  if (snapStart === reqStart && snapLimit === rawLimit) return null;
  // A long line in the added context can truncate Pi's output before the
  // requested offset. Count the original line endings as well.
  if (Buffer.byteLength(loaded.text) > MAX_SNAP_BYTES) {
    const expanded = loaded.text.split('\n').slice(snapStart - 1, snapEnd).join('\n');
    if (Buffer.byteLength(expanded) > MAX_SNAP_BYTES) return null;
  }
  return { offset: snapStart, limit: snapLimit, totalLines: total };
}

export function buildFisheyeOutlineNote(cwd, targetPath, startLine, endLine, seenOutlines) {
  if (!cwd || !targetPath || isTestFilePath(targetPath)) return null;
  const loaded = readBoundedFile(cwd, targetPath);
  if (!loaded) return null;
  const lines = splitLines(loaded.text);
  if (lines.length <= FISHEYE_MIN_LINES) return null;

  const sha = createHash('sha256').update(loaded.text).digest('hex').slice(0, 16);
  const key = `${loaded.relPath}@${sha}`;
  if (seenOutlines && seenOutlines.has(key)) return null;

  const decls = indexTopLevelDecls(loaded.relPath, lines);
  const outOfWindow = decls.filter((d) => d.endLine < startLine || d.startLine > endLine);
  if (outOfWindow.length < 3) return null;

  if (seenOutlines) seenOutlines.add(key);
  // `minor` entries give up their place first; the listing stays in file order.
  const listed = new Set([...outOfWindow].sort((a, b) => Boolean(a.minor) - Boolean(b.minor)).slice(0, 10));
  const shown = outOfWindow.filter((d) => listed.has(d)).map((d) => `  L${d.startLine}-L${d.endLine}: ${d.sig}`);
  const more = outOfWindow.length > 10 ? `\n  (+${outOfWindow.length - 10} more declarations)` : '';
  return `[Fisheye declaration outline ${loaded.relPath} (${lines.length} lines) — out-of-window symbols]\n${shown.join('\n')}${more}`;
}
