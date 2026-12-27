// The Cursor adapter. It runs the hook code of the Claude Code adapter with the settings below.
// Pure Node >=22.19 ESM, zero external dependencies.

import { readFileSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkStoreFile, isPathInsideDir, writeFileAtomic } from '../../packs/local-files.mjs';
import { buildClaudeCodeAdapterCapabilities } from '../claude-code/adapter.mjs';
import { CURSOR_TOOLS } from './observations.mjs';

export { readCursorPayload, toCursorOutput } from './observations.mjs';

const HAS_BACKGROUND = 'Cursor moves a long command to the background and returns to the model';
const HAS_OUTPUT_LIMIT = 'Cursor already limits command output and stores the rest in a file';
/** Bundled rules that the adapter turns off, with the reason. */
export const CURSOR_BUILT_IN_RULES = Object.freeze({
  'limit-command-time': HAS_BACKGROUND,
  'limit-root-search-time': HAS_BACKGROUND,
  'limit-test-time': HAS_BACKGROUND,
  'offload-large-output': HAS_OUTPUT_LIMIT,
  'shell-output-compact': HAS_OUTPUT_LIMIT,
  'batch-calls': 'Cursor hooks do not show which calls ran in one batch',
});

export const CURSOR_HOST = Object.freeze({
  id: 'cursor',
  name: 'Cursor',
  envPrefix: 'CURSOR_MODULATOR',
  modelChecks: false,
  disabledAutomaticRules: CURSOR_BUILT_IN_RULES,
  // The `cwd` of a command event is the folder of that command.
  projectDir: (env) => env.CURSOR_PROJECT_DIR,
  sessionCapabilities: () => ({}),
  readEvents: (event) => [event],
});

export const buildCursorAdapterCapabilities = (options = {}) =>
  buildClaudeCodeAdapterCapabilities({ ...options, host: CURSOR_HOST });

/** The hook program of this checkout. */
export const HOOK_PATH = fileURLToPath(new URL('./hook.mjs', import.meta.url));
const isOwn = ({ command } = {}) => /[\\/]adapters[\\/]cursor[\\/]hook\.mjs['"]/.test(command ?? '');

/**
 * Add the hooks of this checkout to a Cursor `hooks.json`, and keep the other hooks in the file. Cursor has
 * no option that adds hooks to one session, and its CLI ignores the `stop` hook of a plugin.
 */
export function writeCursorHooks(file, { hookPath = HOOK_PATH, platform = process.platform } = {}) {
  if (typeof file !== 'string' || !isAbsolute(file)) throw new TypeError('The path of hooks.json must be absolute');
  // The setup command targets .cursor/hooks.json under the chosen project or home directory.
  const dir = dirname(file);
  if (!isPathInsideDir(dir, dirname(dir))) throw new Error(`Refused to write hooks outside ${dirname(dir)}: ${file}`);
  checkStoreFile(file);
  let config = { version: 1, hooks: {} };
  try {
    config = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`Cannot read ${file}: ${error.message}`);
  }
  if (!config || typeof config.hooks !== 'object' || !config.hooks) throw new Error(`${file} has no "hooks" object`);
  const quoted = platform === 'win32' ? `"${hookPath}"` : `'${hookPath.replaceAll("'", `'\\''`)}'`;
  const hook = { command: `node ${quoted} build`, timeout: 60 };
  const tools = { ...hook, matcher: `^(${CURSOR_TOOLS.join('|')})$` };
  // Modulator limits the held finishes itself.
  const own = { sessionStart: hook, beforeSubmitPrompt: hook, preToolUse: tools, postToolUse: tools, postToolUseFailure: tools, stop: { ...hook, loop_limit: null } };
  const hooks = { ...config.hooks };
  for (const [event, entry] of Object.entries(own)) {
    hooks[event] = [...(hooks[event] ?? []).filter((item) => !isOwn(item)), entry];
  }
  writeFileAtomic(file, `${JSON.stringify({ ...config, hooks }, null, 2)}\n`);
}
