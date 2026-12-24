// OpenCode Plugin entrypoint for Pi Modulator v2.
// Loadable via `.opencode/plugins/` or `opencode.json` `plugin: [...]`.
// Exports ONLY `PiModulatorPlugin` and `default` (referencing the same function) because
// OpenCode iterates every exported function in a plugin module and invokes each one as a plugin.
// Pure Node >=22.19 ESM, zero external dependencies.

import {
  createOpenCodeFailClosedBarrierHooks,
  createOpenCodePluginRuntime,
} from './adapter.mjs';

/**
 * OpenCode Plugin entrypoint.
 * Load via `.opencode/plugins/` or `opencode.json` `plugin: ["file:///.../src/adapters/opencode/plugin.mjs"]`.
 * Catches activation failures to write a stderr diagnostic and install fail-closed
 * barrier hooks so OpenCode cannot silently drop the plugin and continue unmodulated.
 */
export const PiModulatorPlugin = async (ctx, options = {}) => {
  try {
    const runtime = await createOpenCodePluginRuntime(ctx, options, process.env);
    return runtime.hooks;
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    const reportError =
      typeof options?.onActivationError === 'function'
        ? options.onActivationError
        : (message) => process.stderr.write(`${message}\n`);
    reportError(err.message);
    return createOpenCodeFailClosedBarrierHooks(err);
  }
};

export default PiModulatorPlugin;
