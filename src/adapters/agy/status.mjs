#!/usr/bin/env node
// Status line command for the Antigravity CLI: prints the last thing that Modulator did in the conversation.
// `agy` shows the text of hooks only to the model, so this is the place where the user sees it.
// It starts at each change of state, with JSON on stdin. Any problem gives an empty line.
// Pure Node >=22.19 ESM, zero external dependencies.

import { readLine } from './session-files.mjs';

let line = '';
try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const { conversation_id: id, cwd } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (id) line = await readLine(id, cwd, process.env);
} catch { /* Nothing happened yet in this conversation. */ }
process.stdout.write(`${line}\n`);
