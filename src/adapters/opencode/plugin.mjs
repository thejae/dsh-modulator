// OpenCode Plugin entrypoint for Pi Modulator v2.
// Loadable via `.opencode/plugins/` or `opencode.json` `plugin: [...]`.
// Exports ONLY `PiModulatorPlugin` and `default` (referencing the same function) because
// OpenCode iterates every exported function in a plugin module and invokes each one as a plugin.
// Pure Node >=22.19 ESM, zero external dependencies.

import { isMainThread } from 'node:worker_threads';
import {
  createOpenCodeFailClosedBarrierHooks,
  createOpenCodePluginRuntime,
} from './adapter.mjs';
import { formatUnsupportedRules } from '../../packs/index.mjs';

/**
 * OpenCode Plugin entrypoint.
 * Load via `.opencode/plugins/` or `opencode.json` `plugin: ["file:///.../src/adapters/opencode/plugin.mjs"]`.
 * Catches activation failures to write a stderr diagnostic and install fail-closed
 * barrier hooks so OpenCode cannot silently drop the plugin and continue unmodulated.
 */
export const PiModulatorPlugin = async (ctx, options = {}) => {
  try {
    const runtime = await createOpenCodePluginRuntime(ctx, options, process.env);
    const notice = runtime.resolution &&
      formatUnsupportedRules(runtime.resolution, { host: 'OpenCode', adapter: 'opencode' });
    if (!notice) return runtime.hooks;
    if (isMainThread) {
      process.stderr.write(notice);
      return runtime.hooks;
    }
    // The terminal UI runs plugins in a worker and draws on the same terminal, so stderr would damage its screen.
    // It drops a toast sent before the screen is up, so the first message shows it.
    let shown = false;
    return {
      ...runtime.hooks,
      async 'chat.message'(...args) {
        if (!shown) {
          shown = true;
          const body = { title: 'Modulator', message: notice.trim(), variant: 'info', duration: 15_000 };
          ctx.client?.tui?.showToast({ body })?.catch(() => {});
        }
        return runtime.hooks['chat.message'](...args);
      },
    };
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
