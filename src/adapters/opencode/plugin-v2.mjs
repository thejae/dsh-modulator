// OpenCode 2.x hook layer for Pi Modulator v2, and the default export that both generations load.
// It passes 2.x events to the 1.x hook controller in adapter.mjs, which holds the shared logic.
// Verified against OpenCode 2.6.7. Pure Node >=22.19 ESM, zero external dependencies.

import { dirname, resolve } from 'node:path';
import { formatUnsupportedRules } from '../../packs/index.mjs';
import {
  OPENCODE_VERIFIED_CAPABILITIES,
  buildOpenCodeAdapterCapabilities,
  createOpenCodePluginRuntime,
} from './adapter.mjs';
import { PiModulatorPlugin } from './plugin.mjs';

const HAS_TIME_LIMIT = 'OpenCode stops waiting for a shell command after 120 seconds by default';
export const OPENCODE_2_BUILT_IN_RULES = Object.freeze({
  'limit-command-time': HAS_TIME_LIMIT,
  'limit-root-search-time': HAS_TIME_LIMIT,
  'limit-test-time': HAS_TIME_LIMIT,
});

const OPENCODE_2_HOST = Object.freeze({
  adapter_id: 'opencode2',
  display_name: 'OpenCode 2 Adapter',
  capabilities: Object.freeze({ ...OPENCODE_VERIFIED_CAPABILITIES, change_output: true }),
  builtInRules: OPENCODE_2_BUILT_IN_RULES,
});

export function buildOpenCode2AdapterCapabilities(overrides = {}) {
  return buildOpenCodeAdapterCapabilities(overrides, OPENCODE_2_HOST);
}

/**
 * List what a tool call does, in the 1.x vocabulary: a tool name and its arguments. A patch counts as one edit for
 * each file it names, so that a rule about a path also applies to the second file of a patch.
 */
function readCalls(tool, input) {
  if (tool === 'shell') return [{ tool: 'bash', args: input }];
  if (tool !== 'patch') return [{ tool, args: input }];
  const patch = typeof input === 'string' ? input : input?.patchText;
  const paths = String(patch ?? '').split('\n')
    .map((line) => /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/s.exec(line.trim())?.[1].trim())
    .filter(Boolean);
  return paths.length === 0
    ? [{ tool: 'edit', args: input }]
    : [...new Set(paths)].map((path) => ({ tool: 'edit', args: { path } }));
}

function readContent(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content : [];
}

/** Connect a runtime to the hooks of OpenCode 2.x. Returns the cleanup function. */
async function attach(ctx, runtime) {
  const { hooks, mode } = runtime;
  const sessions = new Set();
  const storedOutputs = new Set();

  // Experimental hooks may change in any 2.x release, so no rule depends on one.
  await ctx.session.hook('context', async (event) => {
    sessions.add(event.sessionID);
    const output = { system: [] };
    await hooks['experimental.chat.system.transform'](event, output);
    event.system.push(...output.system.map((text) => ({ type: 'text', text })));
  });

  // Calls that a script makes through `execute` also arrive here, one by one, with `codemode` set.
  await ctx.tool.hook('execute.before', async (event) => {
    sessions.add(event.sessionID);
    for (const [index, { tool, args }] of readCalls(event.tool, event.input).entries()) {
      await hooks['tool.execute.before']({ sessionID: event.sessionID, callID: callId(event, index), tool }, { args });
    }
  });

  await ctx.tool.hook('execute.after', async (event) => {
    const failed = event.status === 'error';
    const content = failed ? [] : readContent(event.result.content);
    const original = failed
      ? String(event.error?.message ?? event.error)
      : content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
    const output = { output: original, metadata: failed ? { error: true } : event.result.metadata };
    for (const [index, { tool, args }] of readCalls(event.tool, event.input).entries()) {
      await hooks['tool.execute.after'](
        { sessionID: event.sessionID, callID: callId(event, index), tool, args, nested: event.codemode },
        output,
      );
    }
    if (output.storedPath) storedOutputs.add(dirname(output.storedPath));
    if (output.output === original) return;
    // OpenCode shortens a long output before this hook runs and names the file with all of it.
    const fullOutput = event.result?.output?.fullOutputPath;
    if (fullOutput && !output.output.includes(fullOutput)) {
      output.output += `\n\n[OpenCode shortened this output first. All of it is in ${fullOutput}]`;
    }
    if (failed) {
      event.error = { message: output.output, error: event.error?.error, metadata: event.error?.metadata };
    } else {
      event.result = {
        ...event.result,
        content: [{ type: 'text', text: output.output }, ...content.filter((part) => part.type !== 'text')],
      };
    }
  });

  // Without this, OpenCode asks the user before the model can read back an output that a rule moved to a file.
  await ctx.permission.hook('evaluate', (event) => {
    if (event.action !== 'external_directory' || event.effect !== 'ask' || event.resources.length === 0) return;
    if (event.resources.every((path) => path.endsWith('/*') && storedOutputs.has(resolve(path.slice(0, -2))))) {
      event.effect = 'allow';
    }
  });

  const stop = new AbortController();
  const events = ctx.event.subscribe({
    types: [
      'session.step.ended',
      'session.execution.succeeded',
      'session.execution.failed',
      'session.execution.interrupted',
    ],
    signal: stop.signal,
  });
  const reading = (async () => {
    for await (const { type, data } of events) {
      if (!sessions.has(data.sessionID)) continue;
      await hooks.event({
        event: type === 'session.step.ended'
          ? {
              type: 'message.updated',
              properties: {
                info: {
                  role: 'assistant',
                  sessionID: data.sessionID,
                  id: data.assistantMessageID,
                  tokens: data.tokens,
                  cost: data.cost,
                },
              },
            }
          : { type: 'session.idle', properties: { sessionID: data.sessionID } },
      });
    }
  })().catch(() => {});

  const notice = formatUnsupportedRules(runtime.resolution, { host: 'OpenCode 2', adapter: 'opencode2' }).trim();
  if (notice) {
    // OpenCode 2.x runs plugins in a server, and shows its stderr to nobody. This text goes to the server log.
    process.stderr.write(`${notice}\n`);
    // Only the description of a step message is visible to the user. The model reads the text.
    const told = new Set();
    if (mode === 'active') await ctx.session.hook('experimental.step', async (event) => {
      if (!event.first || told.has(event.sessionID)) return;
      told.add(event.sessionID);
      const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => null);
      if (!session?.parentID) event.messages.push({ text: 'Modulator is active.', description: notice });
    });
  }

  return async () => {
    stop.abort();
    await reading;
    await hooks.dispose();
  };
}

function callId(event, index) {
  return index === 0 ? event.id : `${event.id}:${index}`;
}

/**
 * Refuse every model request and tool call with the activation error. OpenCode 2.x only logs an error that `setup`
 * throws and then runs without the plugin, but it shows the user an error from the `context` hook.
 */
async function attachBarrier(ctx, error) {
  const fail = () => {
    throw error;
  };
  await ctx.session.hook('context', fail);
  await ctx.tool.hook('execute.before', fail);
  for (const name of ['title', 'compaction', 'generate']) await ctx.session.hook(name, fail);
}

export async function setupOpenCode2(ctx) {
  let runtime;
  try {
    runtime = await createOpenCodePluginRuntime(ctx.location, ctx.options, process.env, OPENCODE_2_HOST);
    if (runtime.mode === 'off') return undefined;
    return await attach(ctx, runtime);
  } catch (error) {
    await attachBarrier(ctx, error instanceof Error ? error : new Error(String(error)));
    return undefined;
  }
}

/** OpenCode 1.18.29 and later calls `server`. OpenCode 2.x calls `setup`. */
export default { id: 'modulator', server: PiModulatorPlugin, setup: setupOpenCode2 };
