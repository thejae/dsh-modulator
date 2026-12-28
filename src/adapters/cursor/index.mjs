// The Cursor adapter. It runs the hook code of the Claude Code adapter with the settings below.
// Pure Node >=22.19 ESM, zero external dependencies.

import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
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
 * Whether a native `hooks.json` already runs this adapter for this event and matcher value.
 * A partial configuration can add the Cursor CLI's stop hook while the plugin still observes tools.
 */
export function hasOwnHooks(folders, event, value) {
  return folders.some((folder) => {
    if (!folder || !isAbsolute(folder)) return false;
    try {
      const { hooks } = JSON.parse(readFileSync(join(folder, '.cursor', 'hooks.json'), 'utf8'));
      return hooks?.[event]?.some((entry) => {
        if (!entry || (entry.type && entry.type !== 'command') || !isOwn(entry)) return false;
        const { matcher } = entry;
        if (!matcher || matcher === '*') return true;
        try { return new RegExp(matcher).test(value); } catch { return false; }
      }) ?? false;
    } catch {
      return false;
    }
  });
}

/** The `hooks` of a Cursor `hooks.json` or plugin. `program` is the quoted path of the hook program. */
export function buildCursorHooks(program) {
  const hook = { command: `node ${program} build`, timeout: 60 };
  const tools = { ...hook, matcher: `^(${CURSOR_TOOLS.join('|')})$` };
  // Modulator limits the held finishes itself.
  return { sessionStart: hook, beforeSubmitPrompt: hook, preToolUse: tools, postToolUse: tools, postToolUseFailure: tools, stop: { ...hook, loop_limit: null } };
}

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
  const hooks = { ...config.hooks };
  for (const [event, entry] of Object.entries(buildCursorHooks(quoted))) {
    hooks[event] = [...(hooks[event] ?? []).filter((item) => !isOwn(item)), entry];
  }
  writeFileAtomic(file, `${JSON.stringify({ ...config, hooks }, null, 2)}\n`);
}
