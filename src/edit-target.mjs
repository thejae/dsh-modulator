// Finds where a failed `edit` was aimed and describes the current text there.
// Pure and linear in the size of the file and the edit.

import { MAX_INTERPOLATED_FACT_BYTES } from './contracts/constants.mjs';

const CONTEXT_LINES = 10;
const MAX_LINE_CHARS = 400;
const MAX_PLACES = 5;
// Letters and digits. `}`, `end` or `else {` do not identify a place.
const MIN_LINE_WEIGHT = 6;
const MAX_LINE_WEIGHT = 40;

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
export function describeEditTarget(text, input, error) {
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
  const places = findPlaces(normalized, wanted);
  if (places.length === 0) return none(`the file has no clear match for ${target.name}`);
  if (places.length > 1) {
    const more = places.length > MAX_PLACES ? ` and ${places.length - MAX_PLACES} more places` : '';
    const at = places.slice(0, MAX_PLACES).map(({ first }) => first + 1).join(', ');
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
