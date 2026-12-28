// Built-in output transformation: store_and_reference
// Pure, deterministic, zero I/O. Never writes inside the repository checkout;
// returns an explicit external-scratch storage descriptor for the adapter plus a
// concise bounded pointer text that preserves error lines and exit status.

import { createHash } from 'node:crypto';
import { posix, win32 } from 'node:path';
import { compactOutput } from './compact-output.mjs';

const RE_SAFE_SEGMENT = /[^A-Za-z0-9._-]+/g;
const MIN_TOC_LINES = 60;
const MIN_TOC_REMAINING_BYTES = 1024;
const DEFAULT_TOC_MAX_ENTRIES = 14;
const DEFAULT_TOC_MIN_BLOCK_GAP = 25;

const RE_STRUCTURAL_FENCE =
  /^(?:#{1,4}\s+\S.*|={3,}\s+\S.*|diff --git\s+\S+\s+\S+|#\s*Subtest:\s+\S.*|▶\s+\S.*|\[SECTION\b.*|SUITE\s+\S.*)/;

const RE_DISCREPANCY_LINE =
  /(?:^\s*(?:not ok\b|✖|✗|FAIL\b|---\s+FAIL:)|^@@\s+-\d+|\b(?:AssertionError|TypeError|RangeError|ReferenceError|SyntaxError|CompileError|SPEC_MISMATCH|CONTRACT_MISMATCH|SNAPSHOT_DIVERGENCE|VIOLATION|MISMATCH|DIVERGENCE)\b|\berror\s+[A-Z]{2}\d{3,5}\b|\berror\[E\d+\])/i;

function splitOutputLines(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const raw = text.replace(/\r\n/g, '\n').split('\n');
  if (raw.length > 1 && raw[raw.length - 1] === '') raw.pop();
  return raw;
}

function cleanFenceLabel(line, maxChars = 46) {
  const trimmed = String(line ?? '').trim().replace(/\s+/g, ' ');
  return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars - 1).toWellFormed()}…`;
}

/**
 * Build a sparse B-tree fence-key block directory (`<= maxEntries` 1-indexed line ranges)
 * for oversized stored output so readers can jump directly to middle sections/discrepancies
 * with `read(path, offset, limit)` instead of scanning sequentially.
 */
export function buildSparseFenceToc(rawText, { maxEntries = DEFAULT_TOC_MAX_ENTRIES, minBlockGap = DEFAULT_TOC_MIN_BLOCK_GAP } = {}) {
  const lines = splitOutputLines(rawText);
  const totalLines = lines.length;
  if (totalLines < MIN_TOC_LINES || maxEntries <= 0) return [];

  const candidateStarts = [];
  for (let i = 0; i < totalLines; i += 1) {
    if ((i === 0 || i === totalLines - 1) && /^={3,}/.test(lines[i])) continue;
    if (RE_STRUCTURAL_FENCE.test(lines[i])) {
      if (candidateStarts.length === 0 || i - candidateStarts[candidateStarts.length - 1] >= minBlockGap) {
        candidateStarts.push(i);
      }
    }
  }

  // Fixed-stride page fallback when the output has no explicit structural headings.
  if (candidateStarts.length < 4) {
    candidateStarts.length = 0;
    const stride = Math.max(minBlockGap, Math.ceil(totalLines / Math.min(12, maxEntries)));
    for (let i = 0; i < totalLines; i += stride) {
      candidateStarts.push(i);
    }
  }

  const rawBlocks = candidateStarts.map((startIdx, idx) => {
    const endIdx = idx + 1 < candidateStarts.length ? candidateStarts[idx + 1] - 1 : totalLines - 1;
    let flagCount = 0;
    let firstFlagLine = null;
    for (let j = startIdx + 1; j <= endIdx; j += 1) {
      if (RE_DISCREPANCY_LINE.test(lines[j])) {
        flagCount += 1;
        if (firstFlagLine === null) firstFlagLine = j + 1;
      }
    }
    return {
      startLine: startIdx + 1,
      endLine: endIdx + 1,
      label: cleanFenceLabel(lines[startIdx]),
      flagCount,
      firstFlagLine,
    };
  });

  let selected = rawBlocks;
  if (rawBlocks.length > maxEntries) {
    const flagged = rawBlocks.filter((b) => b.flagCount > 0);
    const unflagged = rawBlocks.filter((b) => b.flagCount === 0);
    const keepUnflagged = Math.max(0, maxEntries - flagged.length);
    const picked = new Set(flagged);
    if (keepUnflagged > 0 && unflagged.length > 0) {
      for (let k = 0; k < keepUnflagged; k += 1) {
        const idx = Math.min(unflagged.length - 1, Math.floor((k * unflagged.length) / keepUnflagged));
        picked.add(unflagged[idx]);
      }
    }
    selected = rawBlocks.filter((b) => picked.has(b)).slice(0, maxEntries);
  }

  const width = Math.max(4, String(totalLines).length);
  return selected.map((b) => {
    const startTag = `L${String(b.startLine).padStart(width, '0')}`;
    const endTag = `L${String(b.endLine).padStart(width, '0')}`;
    const flagSuffix = b.firstFlagLine !== null ? ` [flags=${b.flagCount}, first=L${b.firstFlagLine}]` : '';
    return `  ${startTag}..${endTag} | ${b.label}${flagSuffix}`;
  });
}

function sanitizeSegment(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(RE_SAFE_SEGMENT, '_').replace(/^\.+/, '').slice(0, 64);
  return cleaned.length > 0 ? cleaned : fallback;
}

// Lexical validation is deterministic. The writing adapter must also verify
// the resolved destination on disk, including any symlinks in its parents.
function absolutePath(value, name) {
  const raw = typeof value === 'string' ? value.replace(/\\/g, '/') : '';
  if (!/^(?:\/(?!\/)|[A-Za-z]:\/)/.test(raw) || /[\0\r\n]/.test(raw)) {
    throw new Error('store_and_reference refused: ' + name + ' must be an absolute path');
  }
  const windows = !raw.startsWith('/');
  const path = windows ? win32.normalize(raw).replace(/\\/g, '/') : posix.normalize(raw);
  return { path, windows };
}

function externalPath(directory, root, relative) {
  const dir = absolutePath(directory, 'externalArtifactDir');
  const repo = absolutePath(root, 'repoRoot');
  if (dir.windows !== repo.windows) {
    throw new Error('store_and_reference refused: incompatible path roots');
  }
  const destination = posix.join(dir.path, relative);
  const canonical = (p) => dir.windows ? p.toLowerCase() : p;
  const base = canonical(repo.path).replace(/\/$/, '');
  const inside = (p) => canonical(p) === base || canonical(p).startsWith(base + '/');
  if (inside(dir.path) || inside(destination)) {
    throw new Error('store_and_reference refused: artifact must be outside repoRoot');
  }
  return destination;
}

function countLines(text) {
  if (!text) return 0;
  const normalized = text.replace(/\r\n/g, '\n');
  const parts = normalized.split('\n');
  if (parts.length > 1 && parts[parts.length - 1] === '') parts.pop();
  return parts.length;
}

/**
 * On Windows (`platform === 'win32'`), rewrite occurrences of `storedPath` inside `message`
 * spelled with `/` or mixed `/` and `\` separators to the exact `storedPath`.
 * Leaves POSIX hosts untouched because `\` is a valid filename character on POSIX.
 *
 * @param {string} message
 * @param {string} storedPath
 * @param {string} [platform=process.platform]
 * @returns {string}
 */
export function normalizeWindowsStoredPathInMessage(message, storedPath, platform = process.platform) {
  if (platform !== 'win32' || typeof message !== 'string' || typeof storedPath !== 'string' || !storedPath) {
    return message;
  }
  const canonicalStored = storedPath.replace(/\\/g, '/');
  const canonicalMessage = message.replace(/\\/g, '/');
  let idx = canonicalMessage.indexOf(canonicalStored);
  if (idx === -1) return message;

  let out = '';
  let cursor = 0;
  const len = canonicalStored.length;
  while (idx !== -1) {
    out += message.slice(cursor, idx) + storedPath;
    cursor = idx + len;
    idx = canonicalMessage.indexOf(canonicalStored, cursor);
  }
  out += message.slice(cursor);
  return out;
}

/**
 * Prepare an external-scratch storage instruction and bounded pointer text for oversized output.
 * Pure: performs lexical path checks only. The adapter owns storage and filesystem checks.
 *
 * @param {object} payload
 * @param {string} [payload.text]
 * @param {string} [payload.output]
 * @param {string} [payload.output_excerpt]
 * @param {number} [payload.captureChars] Original shell capture length before appended failure records
 * @param {boolean} [payload.is_error]
 * @param {number | null} [payload.exit_code]
 * @param {string} [payload.session_id]
 * @param {string} [payload.call_id]
 * @param {string} [payload.tool]
 * @param {{ preview_head_lines?: number, preview_tail_lines?: number, max_preview_bytes?: number, namespace?: string }} [params]
 * @param {{ externalArtifactDir?: string, repoRoot?: string, session_id?: string, call_id?: string }} [context]
 */
export function storeAndReference(payload = {}, params = {}, context = {}) {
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

  const originalBytes = Buffer.byteLength(rawText, 'utf8');
  const originalLines = countLines(rawText);
  const contentHashHex = createHash('sha256').update(rawText, 'utf8').digest('hex');
  const contentSha256 = `sha256:${contentHashHex}`;

  const namespace = sanitizeSegment(params?.namespace ?? 'tool-outputs', 'tool-outputs');
  const sessionSeg = sanitizeSegment(payload?.session_id ?? context?.session_id ?? context?.event?.session_id ?? 'session', 'session');
  const callSeg = sanitizeSegment(payload?.call_id ?? payload?.callId ?? context?.call_id ?? payload?.tool ?? 'output', 'output');
  const relativeArtifactPath = `${namespace}/${sessionSeg}/${callSeg}-${contentHashHex.slice(0, 12)}.txt`;

  const suggestedExternalPath = context?.externalArtifactDir == null
    ? null
    : externalPath(context.externalArtifactDir, context.repoRoot, relativeArtifactPath);

  const headLines = Number.isSafeInteger(params?.preview_head_lines) ? params.preview_head_lines : 15;
  const tailLines = Number.isSafeInteger(params?.preview_tail_lines) ? params.preview_tail_lines : 25;
  const maxPreviewBytes = Number.isSafeInteger(params?.max_preview_bytes) ? params.max_preview_bytes : 4096;

  const locationLabel = suggestedExternalPath ?? relativeArtifactPath;
  // Keep the same compaction input and byte allowance as the original
  // capture, even if the appended file's byte or line count grew a digit.
  const hasSupplement = Number.isSafeInteger(payload?.captureChars) &&
    payload.captureChars > 0 && payload.captureChars < rawText.length;
  const capture = hasSupplement ? rawText.slice(0, payload.captureChars) : rawText;
  const captureLines = hasSupplement ? countLines(capture) : originalLines;
  const action = suggestedExternalPath ? 'output stored outside checkout at' : 'external storage requested for';
  function header(lines, bytes) {
    const statusBits = [`lines=${lines}`, `bytes=${bytes}`, `sha256=${contentHashHex.slice(0, 12)}`];
    if (exitCode !== null && exitCode !== undefined) statusBits.push(`exit_code=${exitCode}`);
    if (isError) statusBits.push('is_error=true');
    return `[${action} ${locationLabel} (${statusBits.join(', ')})]`;
  }
  let pointerHeader = header(originalLines, originalBytes);
  let extractNote = '\n[This is an extract. Read that file in parts to see the rest.]';
  const baseHeader = hasSupplement ? header(captureLines, Buffer.byteLength(capture)) : pointerHeader;
  let remaining = maxPreviewBytes - Buffer.byteLength(baseHeader + extractNote);
  if (remaining < 0) {
    pointerHeader = `[${locationLabel}${exitCode === null ? '' : ` exit_code=${exitCode}`}]`;
    if (Buffer.byteLength(pointerHeader + extractNote) > maxPreviewBytes) extractNote = '';
    remaining = maxPreviewBytes - Buffer.byteLength(pointerHeader + extractNote);
  }
  if (remaining < 0) throw new Error('store_and_reference refused: artifact path exceeds max_preview_bytes');

  let tocBlock = '';
  let tocBytes = 0;
  if (captureLines >= MIN_TOC_LINES && remaining >= MIN_TOC_REMAINING_BYTES) {
    const maxTocBytes = Math.floor(remaining * 0.45);
    const tocLines = buildSparseFenceToc(capture);
    if (tocLines.length > 0) {
      let entries = tocLines;
      while (entries.length >= 2) {
        const candidate = `\n[Landmark TOC — jump directly with read(path, offset, limit)]\n${entries.join('\n')}`;
        const bytes = Buffer.byteLength(candidate, 'utf8');
        if (bytes <= maxTocBytes) {
          tocBlock = candidate;
          tocBytes = bytes;
          break;
        }
        entries = entries.slice(0, Math.floor(entries.length * 0.75));
      }
    }
  }

  const preview = compactOutput(
    { text: capture, is_error: isError, exit_code: exitCode, tool: payload?.tool },
    {
      max_lines: Math.max(10, headLines + tailLines + 10),
      max_bytes: Math.max(0, remaining - tocBytes - 1),
      head_lines: tocBlock ? Math.min(headLines, 8) : headLines,
      tail_lines: tocBlock ? Math.min(tailLines, 10) : tailLines,
    },
  );
  if (hasSupplement && preview.changed && extractNote) {
    // Spend spare bytes or unflagged landmarks only. Dense reports may
    // have room for the line range alone.
    extractNote = '\n[Partial. Earlier failures L' + (captureLines + 1) + '..L' + originalLines + ']';
  }
  if (preview.changed) {
    pointerHeader += extractNote;
    if (tocBlock) pointerHeader += tocBlock;
  }
  const pointerText = preview.text ? `${pointerHeader}\n${preview.text}` : pointerHeader;

  return {
    changed: true,
    target: 'output',
    transform: 'store_and_reference',
    text: pointerText,
    is_error: isError,
    exit_code: exitCode,
    original_bytes: originalBytes,
    original_lines: originalLines,
    output_bytes: Buffer.byteLength(pointerText, 'utf8'),
    output_lines: countLines(pointerText),
    preserved_error_lines: preview.preserved_error_lines,
    ...(preview.retained_read_lines && { retained_read_lines: preview.retained_read_lines }),
    storage_instruction: {
      outside_repo_checkout: true,
      relative_artifact_path: relativeArtifactPath,
      suggested_external_path: suggestedExternalPath,
      content: rawText,
      content_sha256: contentSha256,
      content_bytes: originalBytes,
      content_lines: originalLines,
      media_type: 'text/plain; charset=utf-8',
    },
  };
}

export const STORE_AND_REFERENCE_TRANSFORM = Object.freeze({
  name: 'store_and_reference',
  description:
    'Returns an external-scratch storage descriptor (outside the repository checkout) and concise pointer text preserving errors and exit codes.',
  targets: ['output'],
  params: {
    preview_head_lines: { type: 'integer', min: 1, max: 200 },
    preview_tail_lines: { type: 'integer', min: 1, max: 200 },
    max_preview_bytes: { type: 'integer', min: 256, max: 32768 },
    namespace: { type: 'string', maxLength: 64 },
  },
  apply(payload, params, context) {
    const result = storeAndReference(payload, params, context);
    // Adapters with a writer select the real filename at delivery. Supplying
    // final text here would skip their write and publish an unusable pointer.
    if (!result.storage_instruction.suggested_external_path && typeof context?.writeExternalArtifact === 'function') {
      return { storage_instruction: result.storage_instruction };
    }
    return result;
  },
});
