// One local process per plugin. Only newline-delimited replies go to stdout.
import { createInterface } from 'node:readline';
import { createHermesHandler } from './index.mjs';

const handle = createHermesHandler();
// A stopped gateway can signal this process. Delete the copies of open reviews first.
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.once(signal, () => handle.close().finally(() => process.exit()));
}
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let request;
  try {
    request = JSON.parse(line);
    process.stdout.write(JSON.stringify(await handle(request)) + '\n');
  } catch {
    // Exceptions can contain private paths, tool arguments or output.
    const warning = 'Modulator could not process this hook. Check modulator explain --adapter hermes and the state directory.';
    const mode = (process.env.HERMES_MODULATOR_MODE ?? process.env.MODULATOR_MODE ?? '').trim().toLowerCase();
    const block = request?.event === 'tool_call' && mode !== 'silent' && mode !== 'off';
    process.stdout.write(JSON.stringify(block ? { warning, block, message: warning } : { warning }) + '\n');
  }
}
await handle.close();
