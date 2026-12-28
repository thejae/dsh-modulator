// The adapter for the Antigravity CLI (`agy`). It runs the hook code of the Claude Code adapter with the
// settings below.
// Pure Node >=22.19 ESM, zero external dependencies.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildClaudeCodeAdapterCapabilities } from '../claude-code/adapter.mjs';
import { AGY_TOOLS } from './observations.mjs';

export { readAgyPayload } from './observations.mjs';

const HAS_BACKGROUND = 'agy moves a long command to the background and returns to the model';
const HAS_OUTPUT_LIMIT = 'agy already limits command output and stores the rest in a file';
/** Bundled rules that the adapter turns off, with the reason. */
export const AGY_BUILT_IN_RULES = Object.freeze({
  'limit-command-time': HAS_BACKGROUND,
  'limit-root-search-time': HAS_BACKGROUND,
  'limit-test-time': HAS_BACKGROUND,
  'offload-large-output': HAS_OUTPUT_LIMIT,
  'shell-output-compact': HAS_OUTPUT_LIMIT,
  'batch-calls': 'the adapter does not observe which calls ran in one batch',
  'fresh-self-review': 'the Antigravity CLI has no review through Modulator',
});

export const AGY_HOST = Object.freeze({
  id: 'agy',
  name: 'Antigravity CLI',
  modelChecks: false,
  disabledAutomaticRules: AGY_BUILT_IN_RULES,
  projectDir: () => null, // The `cwd` of every event is the project.
  sessionCapabilities: () => ({}),
  readEvents: (event) => [event],
  // Only the plugin with the skills has the commands.
  workflowCommand: ({ PLUGIN_ROOT: root }) => root && existsSync(join(root, 'skills/build/SKILL.md')) ? (name) => `/modulator:${name}` : null,
  activity: 'activity', // Not a field of `agy`, whose hook texts all go to the model. The status line shows it.
});

export const buildAgyAdapterCapabilities = (options = {}) =>
  buildClaudeCodeAdapterCapabilities({ ...options, host: AGY_HOST });

/** The hook program of this checkout. */
export const HOOK_PATH = fileURLToPath(new URL('./hook.mjs', import.meta.url));

/** The content of a plugin's `hooks.json`. */
export function buildAgyHooks(command) {
  const run = [{ type: 'command', command, timeout: 60 }];
  const tools = [{ matcher: `^(${AGY_TOOLS.join('|')})$`, hooks: run }];
  return { modulator: { SessionStart: run, PreInvocation: run, PreToolUse: tools, PostToolUse: tools, Stop: run } };
}
