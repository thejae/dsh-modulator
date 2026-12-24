// Barrel exports for the DeepSeek Harness (`dsh`) v2 Adapter and Cordis plugin.
// Pure Node >=22.19 ESM, zero external dependencies.

export {
  DSH_ADAPTER_ID,
  DSH_ADAPTER_VERSION,
  DSH_BUILT_IN_RULES,
  DSH_COMPATIBLE_DISABLED_RULES,
  DSH_DISPLAY_NAME,
  DSH_MESSAGE_SOURCE_KIND,
  DSH_VERIFIED_HEADLESS_CAPABILITIES,
  buildDshAdapterCapabilities,
  createDshAdapter,
  createDshUserMessage,
} from './adapter.mjs';

export {
  annotateDshErrorExcerpt,
  captureDirectoryListing,
  captureFileExcerpt,
  captureGitObservation,
  captureObservationsForEvent,
  captureOutputSummary,
  checkoutRoot,
  extractCommandFromInput,
  extractDshErrorCode,
  extractDshExitCode,
  extractPathFromInput,
  extractTestRunObservation,
  isGitDiffCommand,
  isPathOutsideCheckout,
  normalizeDshToolName,
  resolveInsideCheckout,
  sha256Prefixed,
} from './observations.mjs';

export {
  apply,
  attachDshModulator,
  inject,
  name,
  resolveDshPluginConfig,
} from './plugin.mjs';
