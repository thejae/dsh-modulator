#!/usr/bin/env node
// Hook program of Modulator for omp. The extension starts it once for each event, with the event as JSON on
// stdin, and reads the answer as JSON from stdout.
// Pure Node >=22.19 ESM, zero external dependencies.

import { main } from '../claude-code/hook.mjs';
import { OMP_HOST } from './index.mjs';

await main(OMP_HOST);
