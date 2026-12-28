#!/usr/bin/env node
// Hook program of Modulator for Strix. The launcher starts it once for each event, with the event as JSON on
// stdin, and reads the answer as JSON from stdout. A scan builds unless a setting chooses chat: nobody starts the
// launcher for another reason.
// Pure Node >=22.19 ESM, zero external dependencies.

import { handleHook } from '../claude-code/hook.mjs';
import { STRIX_HOST, readStrixPayload, toStrixAnswer } from './index.mjs';

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const event = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const payload = readStrixPayload(event);
const answer = payload ? toStrixAnswer(event, await handleHook(payload, process.env, STRIX_HOST)) : {};
process.stdout.write(`${JSON.stringify(answer)}\n`);
