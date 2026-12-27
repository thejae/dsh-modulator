#!/usr/bin/env node
// Hook program of Modulator for Cline. The plugin starts it once for each event, with the event as JSON on
// stdin, and reads the answer as JSON from stdout.
// Pure Node >=22.19 ESM, zero external dependencies.

import { main } from '../claude-code/hook.mjs';
import { CLINE_HOST } from './index.mjs';

await main(CLINE_HOST);
