// DSH <-> vendored-engine normalization. The vendored engine was written for
// Pi tool names/arguments and Pi-facing wording; the adapter translates only
// at the boundary without changing the engine or the profile JSON.

export const META_TOOLS = Object.freeze(new Set([
  'modulator_artifact',
  'modulator_complete_build',
  'modulator_complete_review',
]));

export function isMetaTool(name) {
  return META_TOOLS.has(name);
}

/**
 * Map a DSH tool name to the engine's vocabulary.
 * - DSH `glob` is the lookup equivalent of Pi `find`.
 * - `exec_command` is already normalized by the engine to `bash`.
 * @param {string} name - DSH tool name.
 * @returns {string} Engine tool name.
 */
export function mapToolName(name) {
  if (typeof name !== 'string') return '';
  if (name === 'glob') return 'find';
  if (name === 'exec_command') return 'bash';
  return name;
}

/**
 * Extract the first production-like target path from a DSH `apply_patch` body.
 * The pre-edit matrix gate operates on one relative path, so pick the first
 * source file hunk that is not obviously a test file.
 * @param {unknown} patchInput - `apply_patch` `input` string.
 * @returns {string} Relative path, or empty string when none is found.
 */
export function extractPatchTarget(patchInput) {
  if (typeof patchInput !== 'string' || !patchInput) return '';
  const prodRe = /\.(?:mjs|cjs|js|ts|tsx|jsx|rs|ex|exs|py|go|rb|java|kt|c|cc|cpp|h|hpp|cs|php|swift|zig|svelte|vue)$/i;
  const testRe = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[A-Za-z0-9]+$|_test\.(?:go|rs|exs|py|mjs|js|ts|cjs)$|(?:^|\/)test_[^/]+\.py$/i;
  const firstAny = [];
  const re = /^\*\*\* (?:Add|Update|Delete|Move to) File: (.+?)\s*$/gm;
  let match;
  while ((match = re.exec(patchInput)) !== null) {
    const path = match[1].trim();
    if (!path) continue;
    if (firstAny.length === 0) firstAny.push(path);
    if (prodRe.test(path) && !testRe.test(path)) return path;
  }
  return firstAny[0] ?? '';
}

/**
 * Normalize DSH tool arguments into the field names the engine reads.
 * Never returns the caller's live arguments object for tools whose shape is
 * translated, so engine-internal mutation cannot rewrite DSH arguments.
 * @param {string} toolName - DSH tool name.
 * @param {unknown} rawArgs - Parsed DSH tool arguments.
 * @returns {Record<string, unknown>} Engine-facing input.
 */
export function normalizeToolInput(toolName, rawArgs) {
  const raw = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  switch (toolName) {
    case 'read': {
      const filePath = raw.file_path ?? raw.path;
      return {
        path: filePath,
        file_path: filePath,
        ...(raw.offset !== undefined ? { offset: raw.offset } : {}),
        ...(raw.limit !== undefined ? { limit: raw.limit } : {}),
      };
    }
    case 'edit': {
      const filePath = raw.file_path ?? raw.path;
      return {
        path: filePath,
        file_path: filePath,
        ...(raw.old_string !== undefined ? { oldText: raw.old_string } : {}),
        ...(raw.new_string !== undefined ? { newText: raw.new_string } : {}),
        ...(raw.replace_all !== undefined ? { replace_all: raw.replace_all } : {}),
      };
    }
    case 'write': {
      const filePath = raw.file_path ?? raw.path;
      return { path: filePath, file_path: filePath, content: raw.content };
    }
    case 'apply_patch': {
      const target = extractPatchTarget(raw.input);
      return { ...(target ? { path: target, file_path: target } : {}), input: raw.input };
    }
    case 'bash': {
      return { command: raw.command ?? raw.cmd ?? '' };
    }
    default:
      return raw;
  }
}

/**
 * Extract the text the engine sees from a DSH ContentBlock[] (or string).
 * Mirrors the vendored engine's own text extraction so result notes keep
 * working for array content while ignoring non-text blocks.
 * @param {unknown} content - DSH tool result content or string.
 * @returns {string} Concatenated text blocks.
 */
export function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter(block => block && block.type === 'text')
      .map(block => String(block.text ?? ''))
      .join('\n');
  }
  return content == null ? '' : String(content);
}

/**
 * Tag DSH filesystem error wording with the Pi-era markers the vendored
 * engine classifies on, without changing the model-visible tool result.
 *
 * DSH reports missing read/edit targets as `cannot read "<path>": not found`
 * (FS_NOT_FOUND) and edit mismatches as `old_string was not found in ...` or
 * `old_string matched N times ...`. The engine's guards look for ENOENT /
 * `Could not find` / `Found N occurrences`.
 * @param {string} text - Text extracted from the tool result.
 * @returns {string} Engine-classification text.
 */
export function adaptResultTextForEngine(text) {
  if (typeof text !== 'string' || !text) return '';
  if (/\bENOENT\b|No such file or directory/i.test(text)) return text;
  const markers = [];
  if (/cannot (?:read|edit|write|overwrite|patch|modify|delete|remove|open|copy|move)[^\n]*: not found\b/i.test(text)) {
    markers.push('ENOENT');
  }
  if (/old_string was not found\b/i.test(text)) {
    markers.push('Could not find exact text');
  } else {
    const ambiguous = /old_string matched (\d+) times\b/i.exec(text);
    if (ambiguous) markers.push(`Found ${ambiguous[1]} occurrences`);
  }
  if (/cannot patch ["'][^"']+["']: hunk at patch line \d+ \([^)]*\) does not match\b/i.test(text)) {
    markers.push('Could not find exact text');
  }
  return markers.length > 0 ? `${text}\n${markers.join(' ')}` : text;
}

/**
 * Reword Pi-specific tool syntax in model-facing engine text to DSH syntax.
 * Most rule templates are already tool-agnostic; the engine's built-in
 * fallback constants still teach the Pi `edits: [{ oldText, newText }]` shape.
 * @param {unknown} text - Engine note or template text.
 * @returns {string} DSH-facing text.
 */
export function rewriteModelFacingText(text) {
  if (typeof text !== 'string' || !text) return '';
  let out = text;
  out = out.replace(
    /edit\(\{ path, edits: \[\{ oldText, newText \}\] \}\)/g,
    'edit({ file_path, old_string, new_string }) or apply_patch({ input })',
  );
  out = out.replace(
    /edit\(\{ path, edits: \[\.\.\.\] \}\)/g,
    'edit({ file_path, old_string, new_string }) or apply_patch({ input })',
  );
  out = out.replace(/edit\(\{ path, edits: \[[^\]]*\] \}\)/g, 'edit({ file_path, old_string, new_string }) or apply_patch({ input })');
  out = out.replace(/write\(\{ path, content \}\)/g, 'write({ file_path, content })');
  out = out.replace(/edits\[i\]\.oldText/g, 'old_string');
  out = out.replace(/\boldText\b/g, 'old_string');
  out = out.replace(/\bnewText\b/g, 'new_string');
  out = out.replace(/\bls\/find\b/g, 'glob/grep');
  out = out.replace(/`find`/g, '`glob`');
  return out;
}

export const WIDEN_NOTE = '[read scope] This file is small; read it in one call (omit offset/limit or use a wider limit) instead of repeated narrow reads.';
