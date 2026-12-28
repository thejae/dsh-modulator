// Barrel exports for the Claude Code Modulator v2 adapter.

import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLAUDE_CODE_TOOLS } from './observations.mjs';

export {
  buildClaudeCodeAdapterCapabilities,
  CLAUDE_CODE_ADAPTER_ID,
  CLAUDE_CODE_ADAPTER_VERSION,
  CLAUDE_CODE_BUILT_IN_RULES,
  CLAUDE_CODE_CAPABILITIES,
  claudeCodeDisabledRules,
  createClaudeCodeAdapter,
  createSessionStore,
  sessionFileName,
  toHookOutput,
} from './adapter.mjs';

export {
  CLAUDE_CODE_TOOLS,
  HOOK_EVENTS,
  normalizeClaudeToolName,
  normalizeSessionId,
  readClaudeCall,
  readClaudeResult,
  readTranscriptPrompts,
} from './observations.mjs';

export {
  createIsolatedWorkspace,
  isInsideReview,
  readReviewOutput,
  REVIEW_TIMEOUT_MS,
  reviewerArgs,
  reviewerEnv,
  runClaudeCodeReview,
} from './spawn-review.mjs';

export { resolveWitnessConfig } from './witness.mjs';

export { handleHook, resolveHookConfig, SECOND_LOOK_RULE_ID } from './hook.mjs';

/** The hook program of this checkout, for `buildClaudeSettingsSnippet`. */
export const HOOK_PATH = fileURLToPath(new URL('./hook.mjs', import.meta.url));

const HOOK_TIMEOUT_SECONDS = 60;
// Two reviews of 4 minutes each, and the time to copy the workspace.
const STOP_TIMEOUT_SECONDS = 600;

/** The hooks for settings or a plugin. With `args`, Claude Code starts the program without a shell, so a path needs no quoting. */
export function buildClaudeHooks(hookPath) {
  const entry = (timeout, matcher) => [{
    ...(matcher ? { matcher } : {}),
    hooks: [{ type: 'command', command: 'node', args: [hookPath], timeout }],
  }];
  const tools = Object.keys(CLAUDE_CODE_TOOLS).join('|');
  return {
    SessionStart: entry(HOOK_TIMEOUT_SECONDS),
    UserPromptSubmit: entry(HOOK_TIMEOUT_SECONDS),
    PreToolUse: entry(HOOK_TIMEOUT_SECONDS, tools),
    PostToolUse: entry(HOOK_TIMEOUT_SECONDS, tools),
    PostToolUseFailure: entry(HOOK_TIMEOUT_SECONDS, tools),
    Stop: entry(STOP_TIMEOUT_SECONDS),
  };
}

/**
 * Build the `hooks` and `env` blocks for `.claude/settings.json`.
 * @param {{ hookPath?: string, role?: 'chat' | 'build' }} [options]
 */
export function buildClaudeSettingsSnippet({ hookPath = HOOK_PATH, role = 'chat' } = {}) {
  if (typeof hookPath !== 'string' || !isAbsolute(hookPath)) throw new TypeError('hookPath must be an absolute path');
  if (!['chat', 'build'].includes(role)) throw new TypeError(`role must be chat or build (got "${role}")`);
  return { env: { MODULATOR_ROLE: role }, hooks: buildClaudeHooks(hookPath) };
}
