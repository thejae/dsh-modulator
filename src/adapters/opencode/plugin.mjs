// OpenCode Plugin entrypoint for Pi Modulator v2.
// Loadable via `.opencode/plugins/` or `opencode.json` `plugin: ["file:///.../src/adapters/opencode/plugin.mjs"]`.
// Exports ONLY `PiModulatorPlugin` and `default` (referencing the same function) because
// OpenCode iterates every exported function in a plugin module and invokes each one as a plugin.
// Pure Node >=22.19 ESM, zero external dependencies.

import { createOpenCodePlugin } from './adapter.mjs';

export const PiModulatorPlugin = createOpenCodePlugin();

export default PiModulatorPlugin;
