#!/usr/bin/env node
// Codex hook command for Modulator. Codex starts it once per lifecycle event, with the event as JSON on
// stdin, and reads the answer as JSON from stdout.
// Pure Node >=22.19 ESM, zero external dependencies.

import { main } from '../claude-code/hook.mjs';
import { CODEX_HOST } from './index.mjs';

await main(CODEX_HOST);
