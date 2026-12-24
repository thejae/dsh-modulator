// Built-in output transformation: compact_output
// Pure, deterministic, zero I/O. Preserves error/diagnostic lines and exit codes
// while bounding verbose middle sections with head/tail windows and byte/line metadata.

const RE_ERROR_LINE =
  /(?:^|\s)(?:error|err|fatal|fail|failed|panic|exception|traceback|assertionerror|typeerror|referenceerror|syntaxerror|rangeerror)\b|\bTS\d{4,5}\b|\bERR_[A-Z0-9_]+\b|\bENOENT\b|\bEACCES\b|\bECONNREFUSED\b|^\s+at\s+\S+.*:\d+:\d+|exit\s+code\s+[1-9]\d*|^Command timed out after |^\s*(?:not ok|✖|✗|FAIL\s)/i;

function splitLines(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const raw = normalized.split('\n');
  if (raw.length > 1 && raw[raw.length - 1] === '') raw.pop();
  return raw;
}

function truncateLineUtf8(line, maxBytes) {
  if (Buffer.byteLength(line) <= maxBytes) return line;
  const budget = maxBytes - Buffer.byteLength('…');
  if (budget <= 0) return '';
  const { read } = new TextEncoder().encodeInto(line, new Uint8Array(budget));
  return line.slice(0, read) + '…';
}

/**
 * Deterministically compact verbose tool output while preserving error/diagnostic lines and exit status.
 *
 * @param {object} payload
 * @param {string} [payload.text]
 * @param {string} [payload.output]
 * @param {string} [payload.output_excerpt]
 * @param {boolean} [payload.is_error]
 * @param {number | null} [payload.exit_code]
 * @param {{ max_lines?: number, max_bytes?: number, head_lines?: number, tail_lines?: number }} [params]
 */
export function compactOutput(payload = {}, params = {}) {
  const rawText =
    typeof payload?.text === 'string'
      ? payload.text
      : typeof payload?.output === 'string'
        ? payload.output
        : typeof payload?.output_excerpt === 'string'
          ? payload.output_excerpt
          : '';
  const isError = Boolean(payload?.is_error ?? payload?.isError);
  const exitCode = payload?.exit_code ?? payload?.exitCode ?? null;

  const maxLines = Number.isSafeInteger(params?.max_lines) ? params.max_lines : 120;
  const maxBytes = Number.isSafeInteger(params?.max_bytes) ? params.max_bytes : 16384;
  const defaultHead = Math.max(1, Math.min(30, Math.floor(maxLines * 0.35)));
  const defaultTail = Math.max(1, Math.min(50, Math.floor(maxLines * 0.45)));
  const headLines = Number.isSafeInteger(params?.head_lines) ? Math.min(params.head_lines, maxLines) : defaultHead;
  const tailLines = Number.isSafeInteger(params?.tail_lines) ? Math.min(params.tail_lines, maxLines) : defaultTail;

  const lines = splitLines(rawText);
  const originalLines = lines.length;
  const originalBytes = Buffer.byteLength(rawText, 'utf8');

  if (originalLines <= maxLines && originalBytes <= maxBytes) {
    return {
      changed: false,
      target: 'output',
      transform: 'compact_output',
      text: rawText,
      is_error: isError,
      exit_code: exitCode,
      original_bytes: originalBytes,
      original_lines: originalLines,
      output_bytes: originalBytes,
      output_lines: originalLines,
      preserved_error_lines: 0,
      omitted_lines: 0,
      omitted_bytes: 0,
    };
  }

  // One shared budget prevents either window or a byte fallback from
  // displacing diagnostics or adding lines after the other limit was applied.
  const status = exitCode === null ? '' : `; exit_code=${exitCode}`;
  const header = `[compacted: ${originalLines} lines / ${originalBytes} bytes${status}${isError ? '; is_error=true' : ''}]`;
  const marker = Buffer.byteLength(header) <= maxBytes ? header : '';
  const kept = new Map();
  let bytesLeft = maxBytes - Buffer.byteLength(marker);
  let linesLeft = maxLines - (marker ? 1 : 0);
  let omittedBytes = originalBytes;
  let preservedErrors = 0;

  function keep(index, diagnostic) {
    if (kept.has(index) || linesLeft <= 0 || bytesLeft <= 0) return;
    const prefix = diagnostic ? `[L${index + 1}] ` : '';
    const overhead = Buffer.byteLength(prefix) + (marker || kept.size ? 1 : 0);
    const available = bytesLeft - overhead;
    if (available < 0) return;
    const line = lines[index];
    const bounded = truncateLineUtf8(line, available);
    if (!bounded && line) return;
    const bytes = Buffer.byteLength(bounded);
    kept.set(index, prefix + bounded);
    linesLeft--;
    bytesLeft -= overhead + bytes;
    // Count source bytes only, excluding labels and the truncation marker.
    omittedBytes -= bounded === line ? bytes : bytes - Buffer.byteLength('…');
    if (index < originalLines - 1 || rawText.endsWith('\n')) omittedBytes--;
    if (diagnostic) preservedErrors++;
  }

  // A single long error can consume the whole preview before the final status.
  if (lines.at(-1)?.startsWith('Command timed out after ')) keep(originalLines - 1, true);
  const diagnostics = [];
  for (let i = 0; i < originalLines; i++) {
    if (RE_ERROR_LINE.test(lines[i])) diagnostics.push(i);
  }
  for (let lo = 0, hi = diagnostics.length - 1; lo <= hi && linesLeft && bytesLeft > 0; lo++, hi--) {
    keep(diagnostics[lo], true);
    if (hi !== lo) keep(diagnostics[hi], true);
  }
  const window = Math.min(originalLines, Math.max(headLines, tailLines));
  for (let i = 0; i < window && linesLeft && bytesLeft > 0; i++) {
    if (i < headLines) keep(i, false);
    if (i < tailLines) keep(originalLines - 1 - i, false);
  }

  const sections = [...kept.keys()].sort((a, b) => a - b).map((i) => kept.get(i));
  if (marker) sections.unshift(marker);
  const outText = sections.join('\n');
  const outputLines = splitLines(outText).length;
  const outputBytes = Buffer.byteLength(outText, 'utf8');

  return {
    changed: true,
    target: 'output',
    transform: 'compact_output',
    text: outText,
    is_error: isError,
    exit_code: exitCode,
    original_bytes: originalBytes,
    original_lines: originalLines,
    output_bytes: outputBytes,
    output_lines: outputLines,
    preserved_error_lines: preservedErrors,
    omitted_lines: originalLines - kept.size,
    omitted_bytes: omittedBytes,
  };
}

export const COMPACT_OUTPUT_TRANSFORM = Object.freeze({
  name: 'compact_output',
  description: 'Compacts verbose output with bounded head/tail windows while preserving error lines and exit codes.',
  targets: ['output'],
  params: {
    max_lines: { type: 'integer', min: 10, max: 10000 },
    max_bytes: { type: 'integer', min: 512, max: 1048576 },
    head_lines: { type: 'integer', min: 1, max: 5000 },
    tail_lines: { type: 'integer', min: 1, max: 5000 },
  },
  apply: compactOutput,
});
