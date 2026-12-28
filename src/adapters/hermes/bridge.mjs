// One local process per project. Only newline-delimited replies go to stdout.
import { createInterface } from 'node:readline';

// Read by the Python side, which then lets the work continue without checks.
const NODE_IS_TOO_OLD = 3;
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 19)) process.exit(NODE_IS_TOO_OLD);

// An older Node.js cannot load these files.
const { SettingError, createHermesHandler } = await import('./index.mjs');
const handle = createHermesHandler(process.env, JSON.parse(process.argv[2] ?? '{}'));
// A stopped gateway can signal this process. Delete the copies of open reviews first.
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.once(signal, () => handle.close().finally(() => process.exit()));
}
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let request;
  let reply;
  try {
    request = JSON.parse(line);
    reply = await handle(request);
  } catch (error) {
    if (error instanceof SettingError) {
      const mode = (process.env.MODULATOR_MODE ?? '').trim().toLowerCase();
      const message = `Modulator could not start, so its checks are not in force: ${error.message} ` +
        'Correct the setting, or set the mode of the plugin to off to work without Modulator.';
      reply = { warning: message, problem: `Modulator · tool calls are refused: ${error.message}`, ...(request.event === 'tool_call' && mode !== 'silent' ? { block: true, message } : {}) };
    } else {
      // Exceptions can contain private paths, tool arguments or output.
      reply = { failed: true };
    }
  }
  process.stdout.write(JSON.stringify(reply) + '\n');
}
await handle.close();
