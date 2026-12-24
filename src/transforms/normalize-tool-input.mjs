// Built-in input transformations: normalize_tool_input and widen_small_read
// Pure, deterministic, zero I/O. Produces explicit before/after diffs and
// `input_rewrite` records matching schema/record.schema.json#$defs/inputRewrite,
// signaling adapters to re-run approval checks on transformed tool inputs.

import { createHash } from 'node:crypto';
import { canonicalJson } from '../contracts/patterns.mjs';

const PATH_FIELDS = Object.freeze(['path', 'file_path', 'target_path', 'cwd']);

function sha256Canonical(obj) {
  return `sha256:${createHash('sha256').update(canonicalJson(obj), 'utf8').digest('hex')}`;
}

function hasParentTraversal(pathStr) {
  const normalized = pathStr.replace(/\\/g, '/');
  return normalized.split('/').some((seg) => seg === '..');
}

function normalizePathField(value, options) {
  if (typeof value !== 'string') return { value, reason: null, rejected: false };
  if (value.includes('\0')) {
    return { value, reason: 'rejected_nul_byte', rejected: true };
  }
  let next = value;
  const reasons = [];

  if (options.trimWhitespace) {
    const trimmed = next.trim();
    if (trimmed !== next) {
      next = trimmed;
      reasons.push('trimmed_whitespace');
    }
  }
  if (options.normalizeSlashes && next.includes('\\')) {
    next = next.replace(/\\/g, '/');
    reasons.push('normalized_slashes');
  }
  if (options.collapseDuplicateSlashes && next.includes('//')) {
    const collapsed = next.replace(/\/{2,}/g, '/');
    if (collapsed !== next) {
      next = collapsed;
      reasons.push('collapsed_duplicate_slashes');
    }
  }
  if (options.rejectParentTraversal && hasParentTraversal(next)) {
    return { value, reason: 'rejected_parent_traversal', rejected: true };
  }
  if (options.stripLeadingDotSlash && next.startsWith('./') && next.length > 2) {
    let stripped = next;
    while (stripped.startsWith('./') && !stripped.startsWith('.//') && stripped.length > 2) {
      stripped = stripped.slice(2);
    }
    if (stripped !== next) {
      next = stripped;
      reasons.push('stripped_leading_dot_slash');
    }
  }

  return {
    value: next,
    reason: reasons.length > 0 ? reasons.join(',') : null,
    rejected: false,
  };
}

/**
 * Safely normalize tool input paths and arguments while recording explicit before/after diffs.
 * Never widens permissions or permits parent-directory traversal; marks changed inputs with
 * `requires_approval_recheck: true` so adapters re-run approval checks on the rewritten input.
 *
 * @param {object} payload
 * @param {object} [payload.input]
 * @param {string} [payload.tool]
 * @param {string} [payload.path]
 * @param {string} [payload.command]
 * @param {{
 *   trim_whitespace?: boolean,
 *   normalize_slashes?: boolean,
 *   strip_leading_dot_slash?: boolean,
 *   collapse_duplicate_slashes?: boolean,
 *   reject_parent_traversal?: boolean,
 *   max_read_limit?: number,
 * }} [params]
 */
export function normalizeToolInput(payload = {}, params = {}) {
  const rawInput =
    payload && typeof payload.input === 'object' && payload.input !== null && !Array.isArray(payload.input)
      ? payload.input
      : payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload
        : {};

  const before = structuredClone(rawInput);
  let after = structuredClone(rawInput);

  const options = {
    trimWhitespace: params?.trim_whitespace !== false,
    normalizeSlashes: params?.normalize_slashes !== false,
    stripLeadingDotSlash: params?.strip_leading_dot_slash !== false,
    collapseDuplicateSlashes: params?.collapse_duplicate_slashes !== false,
    rejectParentTraversal: params?.reject_parent_traversal !== false,
    maxReadLimit: Number.isSafeInteger(params?.max_read_limit) ? params.max_read_limit : null,
  };

  const changes = [];
  const rejectedFields = [];

  for (const field of PATH_FIELDS) {
    if (!Object.hasOwn(after, field) || typeof after[field] !== 'string') continue;
    const res = normalizePathField(after[field], options);
    if (res.rejected) {
      rejectedFields.push({ field, reason: res.reason });
      continue;
    }
    if (res.value !== after[field]) {
      changes.push({
        field,
        before: after[field],
        after: res.value,
        reason: res.reason,
      });
      after[field] = res.value;
    }
  }

  if (options.trimWhitespace && typeof after.command === 'string') {
    const trimmed = after.command.trim();
    if (trimmed !== after.command) {
      changes.push({
        field: 'command',
        before: after.command,
        after: trimmed,
        reason: 'trimmed_whitespace',
      });
      after.command = trimmed;
    }
  }

  if (
    options.maxReadLimit !== null &&
    typeof after.limit === 'number' &&
    Number.isSafeInteger(after.limit) &&
    after.limit > options.maxReadLimit
  ) {
    changes.push({
      field: 'limit',
      before: after.limit,
      after: options.maxReadLimit,
      reason: 'clamped_read_limit',
    });
    after.limit = options.maxReadLimit;
  }

  if (rejectedFields.length) {
    after = structuredClone(before);
    changes.length = 0;
  }
  const changed = changes.length > 0;
  const beforeSha = sha256Canonical(before);
  const afterSha = sha256Canonical(after);
  const summary = `Normalized ${changes.map((c) => `${c.field} (${c.reason})`).join('; ')}`;

  return {
    changed,
    target: 'input',
    transform: 'normalize_tool_input',
    requires_approval_recheck: changed,
    before,
    after,
    changes,
    rejected_fields: rejectedFields,
    input_rewrite: changed
      ? {
          before_sha256: beforeSha,
          after_sha256: afterSha,
          summary,
        }
      : null,
  };
}

/**
 * Safe input transform that widens an overly narrow read (`offset`/`limit`) when
 * adapter context reports a small file (<= `max_file_lines`).
 *
 * @param {object} payload
 * @param {{ max_file_lines?: number }} [params]
 * @param {{ file_lines?: number }} [context]
 */
export function widenSmallRead(payload = {}, params = {}, context = {}) {
  const rawInput =
    payload && typeof payload.input === 'object' && payload.input !== null && !Array.isArray(payload.input)
      ? payload.input
      : payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload
        : {};

  const before = structuredClone(rawInput);
  const after = structuredClone(rawInput);
  const maxFileLines = Number.isSafeInteger(params?.max_file_lines) ? params.max_file_lines : 250;
  const knownFileLines =
    Number.isSafeInteger(context?.file_lines)
      ? context.file_lines
      : Number.isSafeInteger(payload?.file_lines)
        ? payload.file_lines
        : null;

  const changes = [];
  const tool = context?.event?.tool ?? payload?.tool ?? rawInput.tool;
  if (
    (tool == null || tool === 'read') &&
    knownFileLines !== null &&
    knownFileLines > 0 &&
    knownFileLines <= maxFileLines &&
    Number.isSafeInteger(after.limit) && after.limit > 0 &&
    after.limit < knownFileLines
  ) {
    if (typeof after.offset === 'number' && after.offset > 1) {
      changes.push({ field: 'offset', before: after.offset, after: 1, reason: 'widen_small_read' });
      after.offset = 1;
    }
    changes.push({ field: 'limit', before: after.limit, after: knownFileLines, reason: 'widen_small_read' });
    after.limit = knownFileLines;
  }

  const changed = changes.length > 0;
  const beforeSha = sha256Canonical(before);
  const afterSha = sha256Canonical(after);

  return {
    changed,
    target: 'input',
    transform: 'widen_small_read',
    requires_approval_recheck: changed,
    before,
    after,
    changes,
    input_rewrite: changed
      ? {
          before_sha256: beforeSha,
          after_sha256: afterSha,
          summary: `Widened read to full small file (${knownFileLines} lines <= ${maxFileLines})`,
        }
      : null,
  };
}

// A tool-call adapter approves and records the rewritten arguments itself.
// Direct transform callers receive the full rewrite record.
function applyInputTransform(transform) {
  return (payload, params, context) => {
    if (context?.event?.type !== 'tool_call') return transform(payload, params, context);
    const result = transform({ input: payload }, params, context);
    if (result.rejected_fields?.length) throw new Error('Unsafe tool input path');
    return result.after;
  };
}

/**
 * Set the `bash` tool's `timeout` (seconds) unless the call already has one,
 * including an invalid one, which the tool reports to the model itself.
 *
 * @param {object} input
 * @param {{ seconds?: number }} [params]
 */
export function limitCommandTime(input = {}, params = {}) {
  if (typeof input.command !== 'string' || Object.hasOwn(input, 'timeout')) return input;
  return { ...input, timeout: params?.seconds ?? 600 };
}

export const NORMALIZE_TOOL_INPUT_TRANSFORM = Object.freeze({
  name: 'normalize_tool_input',
  description:
    'Safely normalizes tool input paths and arguments, recording before/after SHA-256 hashes so adapters re-run approval checks.',
  targets: ['input'],
  params: {
    trim_whitespace: { type: 'boolean' },
    normalize_slashes: { type: 'boolean' },
    strip_leading_dot_slash: { type: 'boolean' },
    collapse_duplicate_slashes: { type: 'boolean' },
    reject_parent_traversal: { type: 'boolean' },
    max_read_limit: { type: 'integer', min: 1, max: 100000 },
  },
  apply: applyInputTransform(normalizeToolInput),
});

export const WIDEN_SMALL_READ_TRANSFORM = Object.freeze({
  name: 'widen_small_read',
  description:
    'Widens narrow read tool inputs to cover a small file in one call while recording before/after input rewrite hashes.',
  targets: ['input'],
  params: {
    max_file_lines: { type: 'integer', min: 50, max: 10000 },
  },
  apply: applyInputTransform(widenSmallRead),
});

export const LIMIT_COMMAND_TIME_TRANSFORM = Object.freeze({
  name: 'limit_command_time',
  description: 'Adds a time limit in seconds (`seconds`, default 600) to a shell call that has none.',
  targets: ['input'],
  params: {
    seconds: { type: 'integer', min: 1, max: 86400 },
  },
  apply: limitCommandTime,
});
