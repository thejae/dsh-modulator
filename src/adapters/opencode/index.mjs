// Barrel exports for the OpenCode Modulator v2 Adapter and Plugin.

export {
  OPENCODE_BUILT_IN_RULES,
  OPENCODE_VERIFIED_CAPABILITIES,
  buildOpenCodeAdapterCapabilities,
  computeOpenCodeCompatibleDisables,
  createOpenCodeAdapter,
  createOpenCodeFailClosedBarrierHooks,
  createOpenCodeHookController,
  createOpenCodePluginRuntime,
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
