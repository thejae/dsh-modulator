// Built-in output transformation: store_and_reference
// Pure, deterministic, zero I/O. Never writes inside the repository checkout;
// returns an explicit external-scratch storage descriptor for the adapter plus a
// concise bounded pointer text that preserves error lines and exit status.

import { createHash } from 'node:crypto';
import { posix, win32 } from 'node:path';
import { compactOutput } from './compact-output.mjs';

const RE_SAFE_SEGMENT = /[^A-Za-z0-9._-]+/g;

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
  const statusBits = [
    `lines=${originalLines}`,
    `bytes=${originalBytes}`,
    `sha256=${contentHashHex.slice(0, 12)}`,
  ];
  if (exitCode !== null && exitCode !== undefined) statusBits.push(`exit_code=${exitCode}`);
  if (isError) statusBits.push('is_error=true');

  const action = suggestedExternalPath ? 'output stored outside checkout at' : 'external storage requested for';
  let pointerHeader = `[${action} ${locationLabel} (${statusBits.join(', ')})]`;
  let extractNote = '\n[This is an extract. Read that file in parts to see the rest.]';
  if (Buffer.byteLength(pointerHeader + extractNote) > maxPreviewBytes) {
    pointerHeader = `[${locationLabel}${exitCode === null ? '' : ` exit_code=${exitCode}`}]`;
    if (Buffer.byteLength(pointerHeader + extractNote) > maxPreviewBytes) extractNote = '';
  }
  const remaining = maxPreviewBytes - Buffer.byteLength(pointerHeader + extractNote);
  if (remaining < 0) throw new Error('store_and_reference refused: artifact path exceeds max_preview_bytes');
  const preview = compactOutput(
    { text: rawText, is_error: isError, exit_code: exitCode },
    {
      max_lines: Math.max(10, headLines + tailLines + 10),
      max_bytes: Math.max(0, remaining - 1),
      head_lines: headLines,
      tail_lines: tailLines,
    },
  );
  if (preview.changed) pointerHeader += extractNote;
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
