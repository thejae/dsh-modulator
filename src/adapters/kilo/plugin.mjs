// Kilo Code plugin entrypoint. Load it from `kilo.json`: `"plugin": ["file:///.../src/adapters/kilo/plugin.mjs"]`.
// It exports one function under two names, because Kilo calls every exported function as a plugin.
// Pure Node >=22.19 ESM, zero external dependencies.

import { createOpenCodePlugin } from '../opencode/adapter.mjs';
import { KILO_HOST } from './index.mjs';

export const ModulatorPlugin = createOpenCodePlugin(KILO_HOST);

export default ModulatorPlugin;
