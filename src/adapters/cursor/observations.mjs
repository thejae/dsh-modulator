// Maps Cursor hook payloads to the payloads of Claude Code, which the shared hook code reads.
// The same payload always gives the same result: no clock, no state, and no file contents.
// Pure Node >=22.19 ESM, zero external dependencies.

const EVENTS = Object.freeze({
  sessionStart: 'SessionStart',
  beforeSubmitPrompt: 'UserPromptSubmit',
  preToolUse: 'PreToolUse',
  postToolUse: 'PostToolUse',
  postToolUseFailure: 'PostToolUseFailure',
  stop: 'Stop',
});

/** Cursor tools that Modulator observes. `Write` also stands for every edit, with the full new text. */
const TOOLS = Object.freeze({ Shell: 'Bash', Read: 'Read', Write: 'Write', Grep: 'Grep', Delete: 'Edit' });
export const CURSOR_TOOLS = Object.freeze(Object.keys(TOOLS));

const parse = (text) => {
  try { return JSON.parse(text); } catch { return null; }
};

/** The outcome of a call in the format of Claude Code. */
function readOutcome(payload, shell) {
  if (payload.hook_event_name === 'postToolUseFailure') {
    const message = String(payload.error_message ?? '');
    return {
      // Cursor sends the output of a failed command without its exit code, unless there was no output.
      error: shell ? message.replace(/^Command failed with exit code (-?\d+)$/, 'Exit code $1')
        : message.replace(/^File not found: /, 'File does not exist: '),
      is_interrupt: payload.is_interrupt === true,
    };
  }
  if (!shell) return { tool_response: {} };
  const result = parse(payload.tool_output);
  const stdout = [result?.output ?? result?.stdout, result?.stderr].filter((text) => typeof text === 'string' && text).join('\n');
  const exitCode = result?.exitCode;
  if (Number.isInteger(exitCode) && exitCode !== 0) {
    return { hook_event_name: 'PostToolUseFailure', error: `Exit code ${exitCode}\n${stdout}` };
  }
  // Cursor moves a command to the background after `timeout` milliseconds, and then also reports exit code 0.
  const { timeout } = payload.tool_input ?? {};
  const stillRuns = timeout > 0 && payload.duration >= timeout;
  return { tool_response: { stdout, ...(exitCode === 0 && !stillRuns ? {} : { returnCodeInterpretation: 'not known' }) } };
}

/** The Claude Code payload for one Cursor payload, or null if no rule can use it. */
export function readCursorPayload(payload) {
  const name = EVENTS[payload?.hook_event_name];
  const id = payload?.conversation_id || payload?.session_id;
  if (!name || typeof id !== 'string') return null;
  const root = payload.workspace_roots?.[0];
  const event = { hook_event_name: name, session_id: id, cwd: root, model: payload.model };
  if (name === 'UserPromptSubmit') return { ...event, prompt: payload.prompt };
  if (name === 'Stop') {
    // A turn that failed or that the user stopped cannot continue.
    return payload.status === 'completed' ? { ...event, stop_hook_active: payload.loop_count > 0 } : null;
  }
  if (name === 'SessionStart') return { ...event, source: 'startup' };

  // Cursor also reports a call that a hook or the user refused, as a failure.
  if (!Object.hasOwn(TOOLS, payload.tool_name ?? '') || payload.failure_type === 'permission_denied') return null;
  const shell = payload.tool_name === 'Shell';
  const { command, cwd, working_directory: folder, file_path: path, pattern } = payload.tool_input ?? {};
  return {
    ...event,
    cwd: (shell && (cwd || folder || payload.cwd)) || root,
    tool_name: TOOLS[payload.tool_name],
    tool_use_id: payload.tool_use_id,
    tool_input: shell ? { command } : { file_path: path, pattern },
    ...(name === 'PreToolUse' ? {} : readOutcome(payload, shell)),
  };
}

/** Cursor drops a longer text. */
const MAX_CONTEXT_CHARS = 10_000;

/** The Cursor answer for what the shared hook code says. */
export function toCursorOutput(name, { decision, reason, systemMessage, hookSpecificOutput: said } = {}) {
  if (name === 'stop') return decision === 'block' ? { followup_message: reason } : {};
  if (name === 'beforeSubmitPrompt' && decision === 'block') return { continue: false, user_message: reason };
  if (said?.permissionDecision === 'deny') {
    // The model gets `user_message` as the result of the call.
    return { permission: 'deny', user_message: said.permissionDecisionReason, agent_message: said.permissionDecisionReason };
  }
  // Cursor has no message for the user here, so the model also gets the notices.
  const text = [said?.additionalContext, systemMessage].filter(Boolean).join('\n\n');
  return text ? { additional_context: text.slice(0, MAX_CONTEXT_CHARS) } : {};
}
