// The adapter for Cline. It runs the hook code of the Claude Code adapter with the settings below.
// Pure Node >=22.19 ESM, zero external dependencies.

import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkStoreFile, isPathInsideDir, writeFileAtomic } from '../../packs/local-files.mjs';
import { buildClaudeCodeAdapterCapabilities } from '../claude-code/adapter.mjs';

export { readClineToolEvents } from './observations.mjs';

const HAS_TIME_LIMIT = 'Cline already stops a command after 30 seconds';
const HAS_OUTPUT_LIMIT = 'Cline already limits command output';
/** Bundled rules that the adapter turns off, with the reason. */
export const CLINE_BUILT_IN_RULES = Object.freeze({
  'limit-command-time': HAS_TIME_LIMIT,
  'limit-root-search-time': HAS_TIME_LIMIT,
  'limit-test-time': HAS_TIME_LIMIT,
  'offload-large-output': HAS_OUTPUT_LIMIT,
  'shell-output-compact': HAS_OUTPUT_LIMIT,
  'batch-calls': 'the adapter does not observe which calls ran in one batch',
  'fresh-self-review': 'Cline has no review through Modulator',
});

export const CLINE_HOST = Object.freeze({
  id: 'cline',
  name: 'Cline',
  envPrefix: 'CLINE_MODULATOR',
  modelChecks: false,
  disabledAutomaticRules: CLINE_BUILT_IN_RULES,
  projectDir: () => null, // The `cwd` of every event is the project.
  sessionCapabilities: () => ({}),
  /** The plugin sends one payload for each Cline event. A call with several commands is several events. */
  readEvents: ({ events = [{}], ...payload }) => events.map((event) => ({ ...payload, ...event })),
});

export const buildClineAdapterCapabilities = (options = {}) =>
  buildClaudeCodeAdapterCapabilities({ ...options, host: CLINE_HOST });

/**
 * Write `.cline/plugins/modulator.js` in a project or home folder. The file loads the plugin of this installation.
 * It uses the named export, because Cline does not find a default export that comes from another file.
 */
export function writeClinePlugin(root) {
  if (typeof root !== 'string' || !isAbsolute(root)) throw new TypeError('The folder must be an absolute path');
  const file = join(root, '.cline', 'plugins', 'modulator.js');
  if (!isPathInsideDir(file, root)) throw new Error(`Refused to write a plugin outside ${root}: ${file}`);
  checkStoreFile(file);
  const plugin = fileURLToPath(new URL('./plugin.js', import.meta.url));
  writeFileAtomic(file, `// Loads Modulator. Written by the command from \`modulator init\`.\nexport { modulator as default } from ${JSON.stringify(plugin)};\n`);
}
