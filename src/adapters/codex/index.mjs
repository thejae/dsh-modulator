// The Codex adapter. It runs the hook code of the Claude Code adapter with the settings below.
// Pure Node >=22.19 ESM, zero external dependencies.

import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildClaudeCodeAdapterCapabilities } from '../claude-code/adapter.mjs';
import { readCodexEvents } from './observations.mjs';

export { readCodexEvents, readExitCode, readPatch } from './observations.mjs';

const HAS_YIELD = 'Codex returns to the model while a command still runs, after 10 seconds by default';
const HAS_OUTPUT_LIMIT = 'Codex already limits the command output that the model gets';
/** Bundled rules that the adapter turns off, with the reason. */
export const CODEX_BUILT_IN_RULES = Object.freeze({
  'limit-command-time': HAS_YIELD,
  'limit-root-search-time': HAS_YIELD,
  'limit-test-time': HAS_YIELD,
  'offload-large-output': HAS_OUTPUT_LIMIT,
  'shell-output-compact': HAS_OUTPUT_LIMIT,
  'batch-calls': 'Codex hooks do not show which calls ran in one batch',
  'use-edit-tools': 'Codex gives some models no edit tool',
});

export const CODEX_HOST = Object.freeze({
  id: 'codex',
  name: 'Codex',
  modelChecks: true,
  reviewer: 'codex',
  witnessCheck: false,
  disabledAutomaticRules: CODEX_BUILT_IN_RULES,
  // A second look has its own rule. It must not also enable an unrequested first review.
  disabledRules: ({ review, secondLook }) => secondLook && !review
    ? { 'fresh-self-review': 'only a second look is configured' } : {},
  // Codex starts hooks in the folder of the session. The `cwd` of a command event is the folder of that command.
  projectDir: () => process.cwd(),
  // Without a session file (`--ephemeral`), no check can be seen to pass, so nothing may wait for one.
  // A review could then not return its findings.
  sessionCapabilities: ({ transcript_path: file }) => typeof file === 'string' && file !== ''
    ? { refuse_finish: true } : { refuse_finish: false, isolated_review: false },
  readEvents: readCodexEvents,
  workflowCommand: (env) => env.PLUGIN_ROOT ? (name) => `$modulator:${name}` : null,
  activity: 'systemMessage', // Codex shows it as a warning and keeps it out of the conversation.
});

export const buildCodexAdapterCapabilities = (options = {}) =>
  buildClaudeCodeAdapterCapabilities({ ...options, host: CODEX_HOST });

// Two reviews of 4 minutes each, and the time to copy the workspace.
const STOP_TIMEOUT_SECONDS = 600;

const TOOLS = '^(Bash|apply_patch)$';
/** The events that Codex sends to the hook program, with the seconds that each may take. */
export const CODEX_HOOK_EVENTS = Object.freeze({
  SessionStart: { timeout: 60 },
  UserPromptSubmit: { timeout: 60 },
  PreToolUse: { matcher: TOOLS, timeout: 60 },
  PostToolUse: { matcher: TOOLS, timeout: 60 },
  Stop: { timeout: STOP_TIMEOUT_SECONDS },
});

/** The hook program of this checkout, for `buildCodexHooks`. */
export const HOOK_PATH = fileURLToPath(new URL('./hook.mjs', import.meta.url));

/**
 * Build the value of Codex's `hooks` setting as one line of TOML, for `codex -c "hooks=..."`. That turns
 * the hooks on for one session, next to the user's own. A Codex profile cannot do this: Codex 0.180
 * ignores the hooks of a profile in its terminal UI.
 */
export function buildCodexHooks({ hookPath = HOOK_PATH } = {}) {
  if (typeof hookPath !== 'string' || !isAbsolute(hookPath)) throw new TypeError('hookPath must be an absolute path');
  // A JSON string is also a valid TOML string.
  const command = JSON.stringify(`node '${hookPath.replaceAll("'", `'\\''`)}'`);
  const commandWindows = JSON.stringify(`node "${hookPath}"`);
  const entries = Object.entries(CODEX_HOOK_EVENTS).map(([event, { matcher, timeout }]) => `${event}=[{${
    matcher ? `matcher=${JSON.stringify(matcher)},` : ''}hooks=[{type="command",command=${command},commandWindows=${commandWindows},timeout=${timeout}}]}]`);
  return `{${entries.join(',')}}`;
}
