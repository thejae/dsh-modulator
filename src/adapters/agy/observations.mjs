// Translates the hook payloads of the Antigravity CLI (`agy`) to the Claude Code events that the shared
// hook code reads, and its answers back.
// Pure Node >=22.19 ESM, zero external dependencies.

const RE_CUT = /^The tool's output was truncated\b[^\n]*\n\n[^\n]*\n/;
const RE_EXIT = /^(?:Duration: [^\n]*\n)?Command exited with code (-?\d+)\.\n*(?:Command output:\n|No output from the command\.)?/;
const RE_STOPPED = /^Command was terminated by signal or canceled\./;

/** The tools that Modulator observes, as Claude Code calls. `agy` gives absolute paths. */
const TOOLS = {
  run_command: ({ CommandLine }) => ['Bash', { command: CommandLine }],
  read_file: ({ Path, StartLine, EndLine }) => ['Read', {
    file_path: Path,
    ...(StartLine > 0 ? { offset: StartLine } : {}),
    ...(EndLine > 0 ? { limit: EndLine - (StartLine > 0 ? StartLine : 1) + 1 } : {}),
  }],
  edit_file: ({ Path, Target, Replacement }) => ['Edit', { file_path: Path, old_string: Target, new_string: Replacement }],
  // Added text is not the content of the whole file.
  write_file: ({ Path, Content, Append }) => Append
    ? ['Edit', { file_path: Path, old_string: '', new_string: Content }]
    : ['Write', { file_path: Path, content: Content }],
};
export const AGY_TOOLS = Object.freeze(Object.keys(TOOLS));

function readCommandResult(result) {
  const raw = String(result ?? '').replace(/\r\n/g, '\n');
  const whole = raw.replace(RE_CUT, '');
  const [prefix, code] = RE_EXIT.exec(whole) ?? [];
  if (code === undefined) {
    return {
      tool_response: { stdout: whole, interrupted: RE_STOPPED.test(whole), returnCodeInterpretation: 'unknown' },
      ...(RE_STOPPED.test(whole) ? {} : {
        problem: 'agy gave no exit code for a command, so Modulator cannot see that a check passed. This version of agy may report it in another format.',
      }),
    };
  }
  const text = whole.slice(prefix.length);
  if (Number(code) !== 0) return { hook_event_name: 'PostToolUseFailure', error: `Exit code ${code}\n${text}` };
  return { tool_response: { stdout: text, ...(raw === whole ? {} : { persistedOutputPath: 'cut by agy' }) } };
}

/** An `agy` payload as a Claude Code event, or null for an event that changes nothing. */
export function readAgyPayload(payload) {
  const { hookEventName: name, conversationId: id, rootConversationId: root, toolCall } = payload ?? {};
  // A subagent has a conversation of its own. Its calls count toward the session that started it.
  const subagent = Boolean(root) && root !== id;
  const event = {
    hook_event_name: name, session_id: root || id, cwd: payload?.cwd, model: payload?.modelName,
    ...(subagent ? { agent_id: id } : {}),
  };
  if (name === 'SessionStart') return subagent ? null : event;
  if (name === 'PreInvocation') return subagent ? null : { ...event, hook_event_name: 'UserPromptSubmit', prompt: payload.lastUserInput };
  if (name === 'Stop') {
    // While a command runs in the background, `agy` continues when it ends and stops again. A server
    // that the model started as a daemon does not count as running.
    return subagent || payload.terminationReason !== 'NO_TOOL_CALL' || payload.fullyIdle === false
      ? null : { ...event, stop_hook_active: payload.continuationActive === true };
  }
  if (!['PreToolUse', 'PostToolUse'].includes(name) || !Object.hasOwn(TOOLS, toolCall?.name ?? '')) return null;
  const [tool_name, tool_input] = TOOLS[toolCall.name](toolCall.args ?? {});
  Object.assign(event, { tool_name, tool_input, tool_use_id: toolCall.id });
  if (name === 'PreToolUse') return event;
  if (tool_name === 'Bash') {
    // An earlier hook can replace the result text even when the command failed.
    if (payload.error) {
      const error = String(payload.error);
      const failure = readCommandResult(error);
      if (failure.hook_event_name === 'PostToolUseFailure') return { ...event, ...failure };
      return { ...event, hook_event_name: 'PostToolUseFailure', error, is_interrupt: RE_STOPPED.test(error) };
    }
    return { ...event, ...readCommandResult(payload.result) };
  }
  // The rules know a failed edit by these words.
  const error = payload.error && String(payload.error).replace(/^(?=target content not found\b)/, 'The edit did not match the file: ');
  return error ? { ...event, hook_event_name: 'PostToolUseFailure', error }
    : { ...event, tool_response: String(payload.result ?? '') };
}

/** Messages for the model, in the form that `SessionStart` and `PreInvocation` hooks return. */
export const injectText = (texts) => texts.length
  ? { injectSteps: texts.map((text) => ({ systemMessage: { systemMessage: text } })) } : {};
