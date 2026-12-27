// The adapter for Strix. It runs the hook code of the Claude Code adapter with the settings below.
// Pure Node >=22.19 ESM, zero external dependencies.

import { buildClaudeCodeAdapterCapabilities } from '../claude-code/adapter.mjs';

export { readStrixPayload, toStrixAnswer } from './observations.mjs';

const HAS_TIME_LIMIT = 'Strix returns to the model after 30 seconds at most';
const HAS_OUTPUT_LIMIT = 'Strix already limits command output and stores the rest in a file';
/** Bundled rules that the adapter turns off, with the reason. */
export const STRIX_BUILT_IN_RULES = Object.freeze({
  'limit-command-time': HAS_TIME_LIMIT,
  'limit-root-search-time': HAS_TIME_LIMIT,
  'limit-test-time': HAS_TIME_LIMIT,
  'offload-large-output': HAS_OUTPUT_LIMIT,
  'shell-output-compact': HAS_OUTPUT_LIMIT,
  'batch-calls': 'the adapter does not observe which calls ran in one batch',
  'fresh-self-review': 'Strix has no review through Modulator',
});

export const STRIX_HOST = Object.freeze({
  id: 'strix',
  name: 'Strix',
  envPrefix: 'STRIX_MODULATOR',
  modelChecks: false,
  disabledAutomaticRules: STRIX_BUILT_IN_RULES,
  projectDir: () => null, // The `cwd` of every payload is the project. That of an event is the folder of its command.
  sessionCapabilities: () => ({}),
  /** The launcher sends one payload for each call. A patch of several files is several events. */
  readEvents: ({ events = [{}], ...payload }) => events.map((event) => ({ ...payload, ...event })),
});

export const buildStrixAdapterCapabilities = (options = {}) =>
  buildClaudeCodeAdapterCapabilities({ ...options, host: STRIX_HOST });
