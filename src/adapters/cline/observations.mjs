// Translates the tool calls of Cline to the Claude Code events that the shared hook code reads.
// One Cline call can hold several commands, files or searches. Each gives its own event.
// Keep this module and its imports compatible with Bun, which runs the plugin.

import { patchPaths } from '../patch-paths.mjs';

const list = (value) => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);
/** A command is a text, or a program with its arguments. */
const commandText = (entry) => (typeof entry === 'string' ? entry : [entry?.command, ...list(entry?.args)].join(' '));

/** The parts of a call, as Claude Code tool names and inputs. Cline accepts several forms of each input. */
function readParts(tool, input) {
  switch (tool) {
    case 'run_commands':
      return list(input?.commands ?? input?.cmd ?? input).map((entry) => ['Bash', { command: commandText(entry) }]);
    case 'read_files':
      return list(input?.files ?? input?.file_paths ?? input?.paths ?? input)
        .map((file) => ['Read', { file_path: typeof file === 'string' ? file : file?.path }]);
    case 'search_codebase':
      return list(input?.queries ?? input).map((pattern) => ['Grep', { pattern }]);
    case 'editor': return [['Edit', { file_path: input?.path }]];
    case 'apply_patch': return patchPaths(input?.input ?? input).map((path) => ['Edit', { file_path: path }]);
    default: return [];
  }
}

function readOutcome(tool, { result, error, success }) {
  const text = typeof result === 'string' ? result : '';
  if (tool === 'run_commands') {
    if (!success) {
      const failure = String(error).replace(/^Command exited with code (-?\d+)$/, 'Exit code $1');
      return { hook_event_name: 'PostToolUseFailure', error: `${failure}\n${text}` };
    }
    return {
      hook_event_name: 'PostToolUse',
      tool_response: {
        stdout: text,
        // The user moved the command to the background, so it has no result yet.
        ...(text.startsWith('[Command is still running.') ? { returnCodeInterpretation: 'still running' } : {}),
        ...(text.includes('[... output truncated: ') ? { persistedOutputPath: 'cut by Cline' } : {}),
      },
    };
  }
  if (success) return { hook_event_name: 'PostToolUse', tool_response: text };
  // The rules know a failed edit by these words.
  return { hook_event_name: 'PostToolUseFailure', error: String(error).replace(/: text not found in /, ': the edit did not match ') };
}

/**
 * A Cline tool call as Claude Code events. `output` is the output of a finished call. A tool that no rule reads
 * gives no events, and neither does a call that did not run, because the user or a hook refused it.
 */
export function readClineToolEvents({ toolName, toolCallId }, input, output) {
  let parts = readParts(toolName, input);
  let outcomes = parts.map(() => ({ hook_event_name: 'PreToolUse' }));
  if (output !== undefined) {
    const results = list(output).filter((result) => typeof result?.query === 'string');
    if (!results.length) return [];
    if (toolName === 'run_commands' && results.length !== parts.length) {
      parts = results.map(({ query }) => ['Bash', { command: query }]); // Cline joined the lines of a heredoc.
    }
    outcomes = parts.map((_, index) => readOutcome(toolName, results[index] ?? results[0]));
  }
  return parts.map(([tool_name, tool_input], index) => ({
    ...outcomes[index], tool_name, tool_input, tool_use_id: index ? `${toolCallId}:${index}` : toolCallId,
  }));
}
