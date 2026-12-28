// The adapter for omp (Oh My Pi). It runs the hook code of the Claude Code adapter with the settings below.
// Pure Node >=22.19 ESM, zero external dependencies.

import { buildClaudeCodeAdapterCapabilities } from '../claude-code/adapter.mjs';

export { readOmpToolEvent } from './observations.mjs';

const HAS_BACKGROUND = 'omp moves a long command to the background and returns to the model';
const HAS_OUTPUT_LIMIT = 'omp already limits command output and stores the rest';
/** Bundled rules that the adapter turns off, with the reason. */
export const OMP_BUILT_IN_RULES = Object.freeze({
  'limit-command-time': HAS_BACKGROUND,
  'limit-root-search-time': HAS_BACKGROUND,
  'limit-test-time': HAS_BACKGROUND,
  'offload-large-output': HAS_OUTPUT_LIMIT,
  'shell-output-compact': HAS_OUTPUT_LIMIT,
  'batch-calls': 'the adapter does not observe which calls ran in one batch',
});

export const OMP_HOST = Object.freeze({
  id: 'omp',
  name: 'omp',
  modelChecks: false,
  disabledAutomaticRules: OMP_BUILT_IN_RULES,
  projectDir: () => null, // The `cwd` of every event is the project.
  sessionCapabilities: () => ({}),
  workflowCommand: () => (name) => `/modulator-${name}`, // The extension registers the commands.
  activity: 'activityMessage', // The extension shows it to the user and never gives it to omp as a message.
  roleField: 'sessionRole', // The role of the session, for the status bar.
  /** The extension sends one payload for each omp event. An edit of several files is several events. */
  readEvents: ({ events = [{}], ...payload }) => events.map((event) => ({ ...payload, ...event })),
});

export const buildOmpAdapterCapabilities = (options = {}) =>
  buildClaudeCodeAdapterCapabilities({ ...options, host: OMP_HOST });
