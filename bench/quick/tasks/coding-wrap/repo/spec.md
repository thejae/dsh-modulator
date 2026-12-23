# Specification: `wrapText(text, width)`

Implement a word-wrapping helper exported from `src/wrap.mjs` as a named export
`wrapText`. The repository is a small ES module package with no dependencies;
keep it that way. The existing public tests describe only the two simplest
behaviors; your implementation must satisfy the complete contract below.

## Requirements

R1. Signature and validation. `wrapText(text, width)` is a synchronous function.
  It throws a `TypeError` when `text` is not a string, and a `RangeError` when
  `width` is not a positive integer (zero, negative, fractional, `NaN`, or
  non-number values are all invalid). Validation happens before any text
  processing.

R2. Line endings. Both `\r\n` and lone `\r` are normalized to `\n` before
  wrapping. Input text is never mutated.

R3. Paragraphs and blank lines. Split the normalized text on `\n` into
  paragraphs and wrap each paragraph independently. A paragraph containing only
  spaces or tabs, or no characters at all, produces an empty line so blank
  lines are preserved. Leading and trailing horizontal whitespace of each
  non-empty paragraph is discarded. The final result joins lines with `\n` and
  has no trailing newline unless the input itself ended with one normalized
  paragraph break (in which case the trailing empty paragraph emits the final
  empty line). The empty string returns the empty string.

R4. Words and whitespace. Inside a paragraph, words are separated by runs of
  one or more spaces or tabs (`/[ \t]+/`). Those runs collapse to a single
  space when words stay on the same output line; their exact width does not
  count toward the line width. Newlines are hard breaks, never converted to
  spaces.

R5. Greedy packing. Pack words into lines greedily from left to right. A word
  is appended to the current line with one separating space when the resulting
  line length is less than or equal to `width`; otherwise start a new line with
  that word. A single word longer than `width` is never split or truncated: it
  occupies its own line and may exceed the width. No line may have leading or
  trailing spaces.

R6. Determinism and exports. The function is pure and deterministic: repeated
  calls with equal inputs return equal outputs. Export only the named
  `wrapText` function from `src/wrap.mjs`; do not require any third-party
  package, network access, or filesystem access. Keep the existing public tests
  passing and add focused tests for the edge cases above.

## Examples

- `wrapText('one two three', 7)` returns `'one two\nthree'`.
- `wrapText('a b c', 1)` returns `'a\nb\nc'`.
- `wrapText('supercalifragilistic ok', 5)` returns
  `'supercalifragilistic\nok'`.
- `wrapText('a  b\tc', 3)` returns `'a b\nc'`.
- `wrapText('x\r\ny', 10)` returns `'x\ny'`.
- `wrapText('a\n\nb', 10)` returns `'a\n\nb'`.
- `wrapText('', 4)` returns `''`.

## Edge-case notes

- Width is measured in JavaScript string length units (UTF-16 code units). All
  hidden checks are ASCII, so no locale or grapheme segmentation is involved.
- Tabs are horizontal whitespace only for splitting; they are never expanded
  to tab stops and never emitted in the output. Output labels are separated by
  a single ASCII space.
- A paragraph with no words is an empty line, regardless of how many spaces or
  tabs it contains. This includes the first and last paragraphs: for example,
  `wrapText('  \n', 4)` normalizes to a single newline, splits into two empty
  paragraphs, and returns a single newline (`'\n'`).
- If the input ends with a newline, the split produces a trailing empty
  paragraph, so the output ends with the same number of newline characters.
  If the input does not end with a newline, the output does not either. Empty
  input has no paragraphs and returns `''` without throwing even though the
  resulting string has zero length.
- Consecutive separators between words never produce empty words: splitting on
  `/[ \t]+/` after trimming guarantees every token is non-empty.
- The greedy rule compares the prospective line length including the single
  space between the candidate word and the previous word. A line that reaches
  exactly `width` is allowed; a line that would reach `width + 1` breaks before
  that word. Once a long word is placed alone on a line, the next word always
  starts a fresh line rather than being appended to the overlong line.
- `width` validation must reject arrays, objects, booleans, `null`, `undefined`,
  symbols, and bigints as `RangeError` when passed to `wrapText`, while a
  non-string `text` takes precedence as `TypeError` because text is validated
  first. Number objects are not required to be accepted.
- The public tests must remain intact and continue to pass; add tests that cover
  at least CRLF normalization, long-word handling, blank lines, and width
  validation. Do not add a dependency or change `package.json` unless needed
  for module syntax, and do not remove the existing named export.
- This task is intentionally small: a correct implementation is roughly 15 to
  30 lines of plain JavaScript with no regular-expression backtracking risk.
