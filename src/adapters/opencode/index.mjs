// Barrel exports for the OpenCode Modulator v2 Adapter and Plugin. The default export is the plugin for a config that
// names this folder; OpenCode ignores the other exports then.

export {
  OPENCODE_BUILT_IN_RULES,
  OPENCODE_VERIFIED_CAPABILITIES,
  buildOpenCodeAdapterCapabilities,
  computeOpenCodeCompatibleDisables,
  createOpenCodeAdapter,
  createOpenCodeFailClosedBarrierHooks,
  createOpenCodeHookController,
  createOpenCodePluginRuntime,
  optionalShippedStacks,
  resolveOpenCodePluginConfig,
} from './adapter.mjs';

export {
  captureDirectoryListing,
  captureFileExcerpt,
  captureGitObservation,
  captureObservationsForEvent,
  captureOutputSummary,
  checkoutRoot,
  extractOpenCodeCommand,
  extractOpenCodePath,
  extractTestRunObservation,
  isGitDiffCommand,
  isPathOutsideCheckout,
  normalizeOpenCodeToolName,
  resolveInsideCheckout,
  sha256Prefixed,
} from './observations.mjs';

export { PiModulatorPlugin, PiModulatorPlugin as ModulatorPlugin } from './plugin.mjs';

export { OPENCODE_2_BUILT_IN_RULES, buildOpenCode2AdapterCapabilities, default } from './plugin-v2.mjs';
