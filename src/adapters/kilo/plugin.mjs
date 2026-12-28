// Kilo Code plugin entrypoint for direct file configuration and existing package imports.
// Pure Node >=22.19 ESM, zero external dependencies.

import { createOpenCodePlugin } from '../opencode/adapter.mjs';
import { KILO_HOST } from './index.mjs';

export const ModulatorPlugin = createOpenCodePlugin(KILO_HOST);

export default ModulatorPlugin;
