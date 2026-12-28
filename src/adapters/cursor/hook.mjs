#!/usr/bin/env node
// Hook command of Modulator for Cursor. Cursor starts it once per lifecycle event, with the event as JSON on
// stdin, and reads the answer as JSON from stdout. It always exits 0: `{}` changes nothing.
// The first argument is the role for sessions that set none: Cursor often starts without your shell variables.
// Pure Node >=22.19 ESM, zero external dependencies.

import { homedir } from 'node:os';
import { handleHook } from '../claude-code/hook.mjs';
import { CURSOR_HOST, hasOwnHooks, readCursorPayload, toCursorOutput } from './index.mjs';

let output = {};
try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const event = readCursorPayload(payload);
  const env = process.env;
  if (event) {
    const folders = [env.CURSOR_PROJECT_DIR || payload.workspace_roots?.[0], homedir()];
    const isSecondCopy = env.CURSOR_PLUGIN_ROOT && hasOwnHooks(folders, payload.hook_event_name, payload.tool_name ?? event.hook_event_name);
    if (!isSecondCopy) output = toCursorOutput(payload.hook_event_name, await handleHook(event, env, CURSOR_HOST, process.argv[2]));
  }
} catch (error) {
  process.stderr.write(`modulator: the hook failed and changed nothing (${error?.stack ?? error})\n`);
}
process.stdout.write(`${JSON.stringify(output)}\n`);
