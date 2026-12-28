// Finds where a failed `edit` was aimed and describes the current text there.
// Pure and linear in the size of the file and the edit.

import { extname } from 'node:path';
import { indexLangDecls } from './adapters/lang-decls.mjs';
import { MAX_INTERPOLATED_FACT_BYTES } from './contracts/constants.mjs';

const CONTEXT_LINES = 10;
const MAX_LINE_CHARS = 400;
const MAX_PLACES = 5;
// Letters and digits. `}`, `end` or `else {` do not identify a place.
const MIN_LINE_WEIGHT = 6;
const MAX_LINE_WEIGHT = 40;
const SHINGLE_MIN_SCORE = 0.35;
const SHINGLE_MIN_TOKEN_CONTAINMENT = 0.45;
const SHINGLE_AMBIGUITY_MARGIN = 0.05;

const FIND_IT = 'Search the file for a short part of that text, or read the lines you want to change. ' +
  'Then retry with the exact text.';
const PICK_ONE = 'Read the one you mean, then retry with the exact text and enough lines to make it unique.';

const splitLines = (text) => text.split(/\r\n?|\n/);
const bytes = (text) => Buffer.byteLength(text, 'utf8');

// Indentation, spacing and the kind of quote are what a failed edit most often gets wrong.
// One space stays between two words, so that `new Map` and `newMap` differ.
function normalizeLine(line) {
  return line.replace(/["'`]/g, "'").replace(/\s+/g, ' ').replace(/ (?!\w)|(?<!\w) /g, '');
}

function lineWeight(line) {
  const weight = line.slice(0, MAX_LINE_CHARS).replace(/[^\p{L}\p{N}]/gu, '').length;
  return weight < MIN_LINE_WEIGHT ? 0 : Math.min(weight, MAX_LINE_WEIGHT);
}

const splitsWord = (line, at) => /^\w\w$/.test(line.slice(Math.max(0, at - 1), at + 1));

function holds(line, { part, fromStart, toEnd }) {
  for (let at = line.indexOf(part); at !== -1; at = line.indexOf(part, at + 1)) {
    const end = at + part.length;
    if ((!fromStart || at === 0) && (!toEnd || end === line.length) &&
      !splitsWord(line, at) && !splitsWord(line, end)) return true;
  }
  return false;
}

/**
 * The places in the file that hold enough of the target's lines, as `{ first, start, end }` line
 * indexes. More than one place means that nothing tells them apart. None means no reliable match.
 */
function findPlaces(lines, wanted) {
  const targets = new Map();
  wanted.forEach((line, index) => {
    if (!targets.has(line)) targets.set(line, { index, weight: lineWeight(line), seen: 0 });
  });
  let total = 0;
  for (const { weight } of targets.values()) total += weight;
  if (total === 0) return [];

  // The target can begin and end in the middle of a line.
  const filled = wanted.filter(Boolean);
  const edges = [
    { part: filled[0], toEnd: filled.length > 1 },
    { part: filled.at(-1), fromStart: filled.length > 1 },
  ].filter(({ part }) => targets.get(part).weight > 0);

  const hits = [];
  lines.forEach((line, at) => {
    const part = targets.has(line) || line.length > MAX_LINE_CHARS
      ? line
      : edges.find((edge) => holds(line, edge))?.part;
    const target = targets.get(part);
    if (target?.weight > 0) hits.push({ at, target });
  });

  // Slide a window with some room for added lines over the hits. Count each target line once.
  const size = wanted.length + (wanted.length >> 2);
  let score = 0;
  let to = 0;
  let best = 0;
  let places = [];
  hits.forEach(({ at, target }, from) => {
    for (; to < hits.length && hits[to].at < at + size; to += 1) {
      if (hits[to].target.seen++ === 0) score += hits[to].target.weight;
    }
    if (score > best) {
      best = score;
      places = [];
    }
    if (score === best) {
      const place = { from, to, first: at, last: hits[to - 1].at };
      const previous = places.at(-1);
      if (!previous || at > previous.last) places.push(place);
      else if (place.last - at < previous.last - previous.first) places[places.length - 1] = place;
    }
    if (--target.seen === 0) score -= target.weight;
  });
  if (best * 3 < total) return [];
  if (places.length > 1) return places;

  // Most lines in the place agree on where the target starts.
  const [{ from, to: after, first, last }] = places;
  const votes = new Map();
  for (const hit of hits.slice(from, after)) {
    const start = hit.at - hit.target.index;
    votes.set(start, (votes.get(start) ?? 0) + 1);
  }
  const start = Math.max(0, [...votes].reduce((a, b) => (b[1] > a[1] ? b : a))[0]);
  return [{ first, start, end: Math.min(lines.length, Math.max(last + 1, start + wanted.length)) - 1 }];
}

const SHINGLE_TOKEN = /[A-Za-z_$][\w$]{1,}|[0-9]+|[=!<>]=?=?|&&|\|\|/g;
const shingleText = (text) => text.replace(/\s+/g, ' ').trim();

function extractShingles(text) {
  const norm = shingleText(text);
  const tokens = new Set(norm.match(SHINGLE_TOKEN));
  const grams = new Set();
  for (let i = 0; i + 4 <= norm.length; i += 2) grams.add(norm.slice(i, i + 4));
  return { tokens, grams };
}

// A repeated shingle contributes once, until its last occurrence leaves the window.
function windowCounts(target) {
  const counts = new Map();
  return {
    hits: 0,
    get size() { return counts.size; },
    adjust(key, delta) {
      const previous = counts.get(key) ?? 0;
      const count = previous + delta;
      if (count === 0) counts.delete(key);
      else counts.set(key, count);
      if ((previous === 0 || count === 0) && target.has(key)) this.hits += delta;
    },
  };
}

function shingleScores(lines, winSize, target) {
  // A nonblank line owns the following space. Exclude that space at the right edge.
  const offsets = [0];
  const text = lines.map((line) => {
    const part = shingleText(line);
    offsets.push(offsets.at(-1) + (part ? part.length + 1 : 0));
    return part ? part + ' ' : '';
  }).join('');
  const tokens = windowCounts(target.tokens);
  const adjustLine = (i, delta) => {
    const line = text.slice(offsets[i], offsets[i + 1]);
    for (const token of line.match(SHINGLE_TOKEN) ?? []) tokens.adjust(token, delta);
  };

  // Stride two starts at the first character of each window. Keep both parities so
  // dropping an odd number of characters never requires rescanning the overlap.
  const grams = [windowCounts(target.grams), windowCounts(target.grams)];
  const scores = new Float64Array(lines.length - winSize + 1);
  const totalTarget = target.tokens.size + target.grams.size;
  let nextLine = 0;
  let left = 0;
  let right = 0;
  for (let start = 0; start < scores.length; start++) {
    if (start > 0) adjustLine(start - 1, -1);
    while (nextLine < start + winSize) adjustLine(nextLine++, 1);

    const from = offsets[start];
    const until = offsets[start + winSize] - 4;
    for (; left < from && left < right; left++) grams[left % 2].adjust(text.slice(left, left + 4), -1);
    left = from;
    right = Math.max(right, from);
    for (; right < until; right++) grams[right % 2].adjust(text.slice(right, right + 4), 1);

    if (tokens.hits / target.tokens.size < SHINGLE_MIN_TOKEN_CONTAINMENT) continue;
    const active = grams[from % 2];
    const hits = tokens.hits + active.hits;
    const union = totalTarget + tokens.size + active.size - hits;
    scores[start] = 0.72 * (hits / totalTarget) + 0.28 * (hits / union);
  }
  return scores;
}

/**
 * Ukkonen 4-gram + Broder token-shingle window fallback (#512) for when exact normalized line
 * matching returns no match (e.g. slightly drifted identifier names, extra/missing arguments,
 * or re-wrapped lines). Guarded by minimum token containment, combined similarity threshold,
 * and a top-1 vs top-2 non-overlapping margin to avoid matching repetitive boilerplate.
 */
function findShinglePlaces(lines, targetText) {
  const targetLines = splitLines(targetText).filter((l) => l.trim().length > 0);
  if (targetLines.length === 0) return [];
  const target = extractShingles(targetText);
  if (target.tokens.size < 3 || target.grams.size < 8) return [];
  // Require at least 2 target lines or >= 4 distinct tokens so short single-line fragments never false-match.
  if (targetLines.length < 2 && target.tokens.size < 4) return [];

  const winSize = Math.min(lines.length, Math.max(targetLines.length, Math.min(16, targetLines.length + 2)));
  if (winSize <= 0) return [];

  const scores = shingleScores(lines, winSize, target);
  // Preserve the coarse search on large files. Refinement only looks up cached scores.
  const stride = lines.length > 2500 ? Math.max(1, Math.floor(winSize / 4)) : 1;
  const lastStart = scores.length - 1;
  const candidates = [];
  for (let start = 0; ; start = Math.min(lastStart, start + stride)) {
    let best = start;
    if (stride > 1 && scores[start] >= SHINGLE_MIN_SCORE - 0.1) {
      const hi = Math.min(lastStart, start + stride);
      for (let i = Math.max(0, start - stride); i <= hi; i++) {
        if (scores[i] > scores[best]) best = i;
      }
    }
    if (scores[best] >= SHINGLE_MIN_SCORE) candidates.push(best);
    if (start === lastStart) break;
  }
  if (candidates.length === 0) return [];

  const better = (a, b) => {
    if (scores[a] === scores[b]) return Math.min(a, b);
    return scores[a] > scores[b] ? a : b;
  };
  const top = candidates.reduce(better);
  const others = candidates.filter((start) => Math.abs(start - top) >= winSize);
  const place = (start) => ({ first: start, start, end: start + winSize - 1 });
  if (others.length) {
    const second = others.reduce(better);
    if (scores[top] - scores[second] < SHINGLE_AMBIGUITY_MARGIN) return [place(top), place(second)];
  }
  return [place(top)];
}

function failedTarget(input, error) {
  const edits = Array.isArray(input?.edits) ? input.edits : [input];
  // Only Pi takes several edits in one call. Its error names the one that failed.
  const index = edits.length === 1 ? 0 : /\bedits\[(\d+)\]/.exec(error)?.[1];
  const edit = edits[index];
  const text = edit?.oldText ?? edit?.old_string ?? edit?.oldString;
  return {
    text: typeof text === 'string' ? text : '',
    name: edits.length > 1 && edit ? `edits[${index}]` : 'the target text',
  };
}

const heading = (title) => `${title} (the line numbers are not part of the file):`;

export function noEditTarget(reason, advice = FIND_IT) {
  return `None shown, because ${reason}. ${advice}`;
}

/**
 * Describe the current text that a failed `edit` was aimed at, in at most the size of one message
 * fact. A file that fits is shown whole. Otherwise only a reliable match is shown.
 *
 * @param {string} text Current file content.
 * @param {object} input Arguments of the `edit` call from Pi, DSH or OpenCode.
 * @param {string} error Error text of the call.
 * @returns {{ current: string, start?: number, end?: number, content: string, whole: boolean }}
 *   `start` and `end` are 1-based and absent when `current` holds no text of the file.
 */
export function describeEditTarget(text, input, error, path = '') {
  const none = (...why) => ({ current: noEditTarget(...why), content: '', whole: false });
  if (text.includes('\0')) return none('the file is not plain text');

  const lines = splitLines(text.replace(/^\uFEFF/, ''));
  if (lines.at(-1) === '') lines.pop();
  if (lines.length === 0) return { current: 'The file is empty.', content: '', whole: true };

  const target = failedTarget(input, error);
  const shownLine = (at) => lines[at].length > MAX_LINE_CHARS
    ? `${lines[at].slice(0, MAX_LINE_CHARS).replace(/[\uD800-\uDBFF]$/, '')}… (line cut)`
    : lines[at];
  const show = (from, to, title, whole = false) => {
    const shown = lines.slice(from, to + 1).map((_, i) => shownLine(from + i));
    return {
      current: [heading(title), ...shown.map((line, i) => `${from + i + 1}: ${line}`)].join('\n'),
      start: from + 1,
      end: to + 1,
      content: shown.join('\n'),
      whole,
    };
  };

  if (text.length <= MAX_INTERPOLATED_FACT_BYTES && lines.every((line) => line.length <= MAX_LINE_CHARS)) {
    const file = show(0, lines.length - 1, 'The whole file', true);
    if (bytes(file.current) <= MAX_INTERPOLATED_FACT_BYTES) return file;
  }

  const normalized = lines.map(normalizeLine);
  const wanted = splitLines(target.text).map(normalizeLine);
  let places = findPlaces(normalized, wanted);
  if (places.length === 0) places = findShinglePlaces(lines, target.text);
  if (places.length === 0) return none(`the file has no clear match for ${target.name}`);
const DECL_PATTERNS = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\([^)]*\)/,
  /^\s*(?:export\s+)?class\s+[A-Za-z_$][\w$]*/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
  /^\s*(?:static\s+)?(?:async\s+)?(?!if\b|for\b|while\b|switch\b|catch\b|return\b)([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*\{\s*$/,
  /^\s*(?:defp?\s+[a-z_][a-z0-9_?!]*|defmodule\s+[A-Z][\w.]*|def\s+[A-Za-z_]\w*\s*\(|func\s+(?:\([^)]*\)\s*)?[A-Za-z_]\w*\s*\(|pub\s+(?:async\s+)?fn\s+[A-Za-z_]\w*)/,
];

function countTextOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while (true) {
    const at = haystack.indexOf(needle, idx);
    if (at === -1) break;
    count += 1;
    idx = at + Math.max(1, needle.length);
  }
  return count;
}

// The declaration around line `at`, or null when the index has none there. For a language
// without an index, the nearest header above stands in for it; in Python, where functions nest
// without one, it must also be less indented.
function enclosingHeader(lines, decls, at, nests) {
  if (decls) {
    const around = decls.filter((d) => d.startLine <= at + 1 && d.endLine > at);
    // A local `const options = {` says less than the function it is in.
    return (around.findLast((d) => !d.minor) ?? around.at(-1))?.sig ?? null;
  }
  let indent = Infinity;
  for (let i = Math.min(at, lines.length - 1); i >= 0 && indent > 0; i -= 1) {
    const here = lines[i].search(/\S/);
    if (nests) {
      // A line such as `) -> int:` closes a signature that began further up.
      if (here < 0 || here >= indent || (i !== at && /^\s*[)\]}]/.test(lines[i]))) continue;
      indent = here;
    }
    if (DECL_PATTERNS.some((re) => re.test(lines[i]))) {
      return lines[i].trim().replace(/\s*\{\s*$/, '').slice(0, 88);
    }
  }
  return 'top-level module scope';
}

function buildUniqueDisambiguationWindow(lines, normFile, place, maxWindowLines) {
  const pStart = place.start ?? place.first;
  const pEnd = place.end ?? place.last ?? pStart;
  let wStart = Math.max(0, pStart - 2);
  let wEnd = Math.min(lines.length - 1, pEnd + 1);
  for (let step = 0; step < 60; step += 1) {
    const slice = lines.slice(wStart, wEnd + 1).join('\n');
    if (countTextOccurrences(normFile, slice) === 1) break;
    if (wStart > 0) wStart -= 1;
    else if (wEnd < lines.length - 1) wEnd += 1;
    else break;
  }
  if (wEnd - wStart + 1 > maxWindowLines) {
    let dStart = Math.max(0, pStart - 1);
    let dEnd = Math.min(lines.length - 1, pEnd + 2);
    for (let step = 0; step < maxWindowLines; step += 1) {
      const slice = lines.slice(dStart, dEnd + 1).join('\n');
      if (countTextOccurrences(normFile, slice) === 1) {
        wStart = dStart;
        wEnd = dEnd;
        break;
      }
      if (dEnd < lines.length - 1) dEnd += 1;
      else if (dStart > 0) dStart -= 1;
    }
  }
  const verbatim = lines.slice(wStart, wEnd + 1).join('\n');
  return {
    startLine: wStart + 1,
    endLine: wEnd + 1,
    verbatim,
    unique: countTextOccurrences(normFile, verbatim) === 1,
  };
}

function formatDisambiguatedPlaces(lines, normFile, places, targetName, at, more, path) {
  const decls = indexLangDecls(extname(path).toLowerCase(), lines, undefined, { includeNested: true });
  const shown = places.slice(0, MAX_PLACES);
  const intro =
    `${targetName} could mean several places: lines ${at}${more}. ` +
    'Copy the verbatim block from the intended enclosing scope below directly into your retry:';

  for (let maxWindowLines = 12; maxWindowLines >= 4; maxWindowLines -= 2) {
    const windows = shown.map((p, idx) => {
      const header = enclosingHeader(lines, decls, p.first ?? p.start, path.endsWith('.py'));
      const win = buildUniqueDisambiguationWindow(lines, normFile, p, maxWindowLines);
      return { idx: idx + 1, total: places.length, header, ...win };
    });
    if (!windows.some((w) => w.unique)) return null;
    const sections = windows.map(
      (w) => `[Match ${w.idx}/${w.total} ${w.header ? `— inside \`${w.header}\` ` : ''}(lines ${w.startLine}-${w.endLine})]\n${w.verbatim}`,
    );
    const candidate = `${intro}\n\n${sections.join('\n\n')}`;
    if (bytes(candidate) <= MAX_INTERPOLATED_FACT_BYTES) return candidate;
  }
  return null;
}

  if (places.length > 1) {
    const more = places.length > MAX_PLACES ? ` and ${places.length - MAX_PLACES} more places` : '';
    const at = places.slice(0, MAX_PLACES).map(({ first }) => first + 1).join(', ');
    const normFile = lines.join('\n');
    const disambiguated = formatDisambiguatedPlaces(lines, normFile, places, target.name, at, more, path);
    if (disambiguated) return { current: disambiguated, content: '', whole: false };
    return none(`${target.name} could mean several places: lines ${at}${more}`, PICK_ONE);
  }

  const [{ start, end }] = places;
  // A long target does not fit. Start at the first line that differs, and grow in both directions.
  const differs = wanted.findIndex((line, i) => {
    const now = normalized[start + i] ?? '';
    return i > 0 && !(i === wanted.length - 1 ? now.startsWith(line) : now === line);
  });
  let from = Math.min(end, start + Math.max(0, differs));
  let to = from;
  const title = (a, b) => `Lines ${a + 1}-${b + 1}, the closest match for ${target.name}`;
  const cost = (at) => bytes(`\n${at + 1}: ${shownLine(at)}`);
  let budget = MAX_INTERPOLATED_FACT_BYTES - bytes(heading(title(lines.length, lines.length))) - cost(from);
  for (let grew = true; grew;) {
    grew = false;
    for (const at of [to + 1, from - 1]) {
      if (at < start - CONTEXT_LINES || at > end + CONTEXT_LINES || !(at in lines) || cost(at) > budget) continue;
      budget -= cost(at);
      from = Math.min(from, at);
      to = Math.max(to, at);
      grew = true;
    }
  }
  return show(from, to, title(from, to));
}
