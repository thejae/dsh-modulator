// Translates the extension events of omp to the Claude Code events that the shared hook code reads.
// Keep this module and its imports compatible with Bun, which loads the extension.

import { patchPaths } from '../patch-paths.mjs';

/** A path without the line selector that omp's `read` accepts: `src/a.ts:10-20`, `src/a.ts:raw`. */
const RE_SELECTOR = /(?::(?:raw|img|conflicts|-?L?\d+(?:(?:-|\.\.|\+)L?\d*)?(?:,-?L?\d+(?:(?:-|\.\.|\+)L?\d*)?)*))+$/;
/** `proc://`, `agent://`, `https://` and the other sources that are not files of the project. */
const RE_URL = /^[a-z][a-z\d+.-]*:\/\//i;

/** Include move destinations as well as the files named by the edit sections. */
function editPaths(input) {
  const patch = typeof input.input === 'string' ? input.input : '';
  const sections = [...patch.matchAll(/^@@:open[ \t]+(.+?)[ \t]*$/gm)];
  if (sections.length) return [...new Set(sections.map(([, path]) => path))];
  if (Array.isArray(input.paths) && input.paths.length) {
    // omp supplies the hashline section paths, but an MV row names a separate destination.
    const paths = new Set(input.paths);
    for (const [, dest] of patch.matchAll(/^MV[ \t]+(.+?)[ \t]*$/gm)) paths.add(dest);
    return [...paths];
  }
  if (typeof input.path === 'string') {
    const paths = new Set([input.path]);
    if (Array.isArray(input.edits)) {
      for (const edit of input.edits) if (typeof edit?.rename === 'string') paths.add(edit.rename);
    }
    return [...paths];
  }
  return patchPaths(patch, { preserveUpdateContext: true });
}

/** The calls that Modulator observes, as Claude Code tool names and inputs. One edit can change several files. */
function readCalls(tool, input) {
  const path = typeof input.path === 'string' ? input.path : undefined;
  if (path && RE_URL.test(path)) return [];
  switch (tool) {
    case 'bash': return [['Bash', { command: input.command, timeout: input.timeout }]];
    case 'read': return [['Read', { file_path: path?.replace(RE_SELECTOR, '') }]];
    case 'write': return [['Write', { file_path: path, content: input.content }]];
    case 'grep': return [['Grep', { pattern: input.pattern, path }]];
    // The `path` of a glob is its pattern, unless the model also gives a pattern.
    case 'glob': return [['Glob', input.pattern === undefined ? { pattern: path } : { pattern: input.pattern, path }]];
    case 'edit': {
      const paths = editPaths(input);
      return (paths.length ? paths : [undefined]).map((file) => ['Edit', { file_path: file }]);
    }
    default: return [];
  }
}

const textOf = (content) => (Array.isArray(content) ? content : [])
  .filter((block) => typeof block?.text === 'string').map((block) => block.text).join('\n');

function readCommandResult({ content, details = {}, isError }) {
  const text = textOf(content);
  if (!isError) {
    return {
      hook_event_name: 'PostToolUse',
      tool_response: {
        stdout: text === '(no output)' ? '' : text,
        // A command that moved to the background has no result yet.
        ...(details.async ? { returnCodeInterpretation: 'still running' } : {}),
        ...(details.meta?.truncation || details.meta?.minimized ? { persistedOutputPath: 'cut by omp' } : {}),
      },
    };
  }
  const prefix = details.timedOut ? 'Command timed out\n' : Number.isInteger(details.exitCode) ? `Exit code ${details.exitCode}\n` : '';
  return { hook_event_name: 'PostToolUseFailure', error: `${prefix}${text}` };
}

/** The rules know a failed file call by these words. */
function readFileError({ toolName, content, details }) {
  const text = textOf(content);
  if (toolName === 'edit') {
    if (['no_match', 'stale_tag'].includes(details?.errorKind)) return `The edit did not match the file: ${text}`;
    return details?.errorKind === 'file_not_found' ? `File does not exist: ${text}` : text;
  }
  return /^Path '.*' not found/.test(text) ? `File does not exist: ${text}` : text;
}

/** A `tool_call` or `tool_result` event of omp as Claude Code events. A tool that no rule reads gives none. */
export function readOmpToolEvent(event) {
  const calls = readCalls(event.toolName, event.input ?? {});
  let outcome = { hook_event_name: 'PreToolUse' };
  if (event.type === 'tool_result') {
    outcome = event.toolName === 'bash' ? readCommandResult(event)
      : event.isError ? { hook_event_name: 'PostToolUseFailure', error: readFileError(event) }
        : { hook_event_name: 'PostToolUse', tool_response: textOf(event.content) };
  }
  return calls.map(([tool_name, tool_input], index) => ({
    ...outcome, tool_name, tool_input, tool_use_id: index ? `${event.toolCallId}:${index}` : event.toolCallId,
  }));
}
