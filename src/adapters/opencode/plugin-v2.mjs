// OpenCode 2.x hook layer for Pi Modulator v2, and the default export that both generations load.
// It passes 2.x events to the 1.x hook controller in adapter.mjs, which holds the shared logic.
// Verified against OpenCode 2.6.7. Pure Node >=22.19 ESM, zero external dependencies.

import { dirname, resolve } from 'node:path';
import { patchPaths } from '../patch-paths.mjs';
import { formatModulatorNotes } from '../reminder-format.mjs';
import {
  OPENCODE_VERIFIED_CAPABILITIES,
  buildOpenCodeAdapterCapabilities,
  createOpenCodePluginRuntime,
  formatStartNotice,
} from './adapter.mjs';
import { PiModulatorPlugin } from './plugin.mjs';
import { ACTIVITY_RPC } from './tui.mjs';
import { createWorkflow } from './workflow.mjs';

const HAS_TIME_LIMIT = 'OpenCode stops waiting for a shell command after 120 seconds by default';
export const OPENCODE_2_BUILT_IN_RULES = Object.freeze({
  'limit-command-time': HAS_TIME_LIMIT,
  'limit-root-search-time': HAS_TIME_LIMIT,
  'limit-test-time': HAS_TIME_LIMIT,
});

const OPENCODE_2_HOST = Object.freeze({
  name: 'OpenCode',
  adapter_id: 'opencode2',
  display_name: 'OpenCode 2 Adapter',
  capabilities: Object.freeze({ ...OPENCODE_VERIFIED_CAPABILITIES, change_output: true, refuse_finish: true }),
  builtInRules: OPENCODE_2_BUILT_IN_RULES,
  tools: { bash: 'shell' },
});

// OpenCode accepts a hook name that it does not know, so only the version shows that the finish hook exists.
const FINISH_HOOK_SINCE = [2, 6, 7];

function hasFinishHook(version) {
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(version ?? '')?.slice(1).map(Number);
  if (parts?.[0] !== FINISH_HOOK_SINCE[0]) return false;
  return (parts[1] - FINISH_HOOK_SINCE[1] || parts[2] - FINISH_HOOK_SINCE[2]) >= 0;
}

const hostFor = (version) => hasFinishHook(version) ? OPENCODE_2_HOST
  : { ...OPENCODE_2_HOST, capabilities: { ...OPENCODE_2_HOST.capabilities, refuse_finish: false } };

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
  const paths = patchPaths(typeof input === 'string' ? input : input?.patchText);
  return paths.length === 0
    ? [{ tool: 'edit', args: input }]
    : paths.map((path) => ({ tool: 'edit', args: { path } }));
}

function readContent(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content : [];
}

/** Connect a runtime to the hooks of OpenCode 2.x. Returns the cleanup function. */
async function attach(ctx, runtime, host) {
  const { hooks, mode } = runtime;
  const sessions = new Set();
  const storedOutputs = new Set();
  const parentOf = async (sessionID) =>
    (await ctx.session.get({ sessionID }).catch(() => null))?.parentID ?? null;

  // The server cannot draw on the screen. The part in tui.mjs shows these lines in the terminal UI.
  const lines = await ctx.rpc?.register(ACTIVITY_RPC, {}).catch(() => null);
  const workflow = createWorkflow({
    host, runtime, show: (text, sessionID) => { lines?.events.emit('activity', { sessionID, text }).catch(() => {}); },
  });
  await ctx.command?.transform((editor) => {
    // OpenCode adds the user's own commands later, so one with the same name wins.
    for (const { step, name, description, template } of workflow.commands) {
      editor.add({
        name,
        description,
        async execute({ sessionID, prompt, delivery }) {
          workflow.run(step, sessionID);
          await ctx.session.prompt({ ...prompt, sessionID, delivery, text: `${template}\n\n${prompt.text}`.trim() });
        },
      });
    }
  });
  const isBuildCommand = ({ name, description }) =>
    workflow.commands.some((own) => own.step === 'build' && own.name === name && own.description === description);

  /** Runs before the first event of a session. `messages` is its conversation, when the hook has it. */
  const open = async (sessionID, messages) => {
    if (sessions.has(sessionID)) return;
    sessions.add(sessionID);
    const parentID = await parentOf(sessionID);
    if ((await ctx.command?.list().catch(() => null))?.data.some(isBuildCommand)) workflow.registered();
    if (parentID) runtime.controller.linkSession(sessionID, parentID);
    else if (messages && !messages.some(({ role }) => role === 'assistant')) workflow.started(sessionID);
  };

  await ctx.session.hook('context', async (event) => {
    await open(event.sessionID, event.messages);
    const output = { system: [] };
    await hooks['experimental.chat.system.transform'](event, output);
    event.system.push(...output.system.map((text) => ({ type: 'text', text })));
  });

  // Calls that a script makes through `execute` also arrive here, one by one, with `codemode` set.
  await ctx.tool.hook('execute.before', async (event) => {
    await open(event.sessionID);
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
    const output = { output: original, metadata: failed ? { error: true } : event.result.metadata, modulatorNotes: [] };
    for (const [index, { tool, args }] of readCalls(event.tool, event.input).entries()) {
      await hooks['tool.execute.after'](
        { sessionID: event.sessionID, callID: callId(event, index), tool, args, nested: event.codemode, separateNotes: true },
        output,
      );
    }
    if (output.storedPath) storedOutputs.add(dirname(output.storedPath));
    const formattedNotes = formatModulatorNotes(output.modulatorNotes);
    const textChanged = output.output !== original;
    if (!textChanged && !formattedNotes) return;
    // OpenCode shortens a long output before this hook runs and names the file with all of it.
    const fullOutput = event.result?.output?.fullOutputPath;
    if (textChanged && fullOutput && !output.output.includes(fullOutput)) {
      output.output += `\n\n[OpenCode shortened this output first. All of it is in ${fullOutput}]`;
    }
    if (failed) {
      const message = [output.output, formattedNotes].filter((part) => part.length > 0).join('\n\n');
      event.error = { message, error: event.error?.error, metadata: event.error?.metadata };
    } else {
      const baseParts = textChanged
        ? [{ type: 'text', text: output.output }, ...content.filter((part) => part.type !== 'text')]
        : [...content];
      event.result = {
        ...event.result,
        content: formattedNotes ? [...baseParts, { type: 'text', text: formattedNotes }] : baseParts,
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
      'session.compaction.ended',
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
          : {
              type: type === 'session.compaction.ended' ? 'session.compacted' : 'session.idle',
              properties: { sessionID: data.sessionID },
            },
      });
    }
  })().catch(() => {});

  // What the user must read with the next step of a session. OpenCode 2.x runs plugins in a server, and shows its
  // stderr to nobody, so the same text also goes to the server log.
  const notices = new Map();
  const checksFinish = runtime.adapter.getCapabilities().capabilities.refuse_finish;
  if (checksFinish) await ctx.session.hook('experimental.idle', async ({ sessionID }) => {
    if (!sessions.has(sessionID)) return;
    try {
      const { refusal, unresolved } = await runtime.controller.finish({
        sessionID,
        parentID: await parentOf(sessionID),
        finalMessage: runtime.role === 'review' ? await readFinalMessage(ctx, sessionID) : null,
      });
      if (refusal) {
        await ctx.session.synthetic({ sessionID, text: refusal, description: 'Modulator: open checks before the end' });
      } else if (unresolved) {
        process.stderr.write(`modulator: ${unresolved}\n`);
        notices.set(sessionID, unresolved);
      }
    } catch (error) {
      process.stderr.write(`modulator: the finish checks failed: ${error?.message ?? error}\n`);
    }
  });

  const notice = formatStartNotice(runtime, { host: 'OpenCode 2', adapter: 'opencode2' }).trim();
  if (notice) process.stderr.write(`${notice}\n`);
  // Only the description of a step message is visible to the user. The model reads the text.
  const told = new Set();
  if (mode === 'active' && (notice || checksFinish)) await ctx.session.hook('experimental.step', async (event) => {
    const { sessionID } = event;
    if (!event.first) return;
    if (notices.has(sessionID)) {
      event.messages.push({ text: 'The last turn ended with unresolved checks.', description: notices.get(sessionID) });
      notices.delete(sessionID);
    }
    if (!notice || told.has(sessionID)) return;
    told.add(sessionID);
    if (!await parentOf(sessionID)) event.messages.push({ text: 'Modulator is active.', description: notice });
  });

  return async () => {
    stop.abort();
    await reading;
    await hooks.dispose();
  };
}

/** The last answer, which holds the verdict of a review. */
async function readFinalMessage(ctx, sessionID) {
  const last = (await ctx.session.context({ sessionID })).findLast(({ type }) => type === 'assistant');
  if (!last) return null;
  return { role: 'assistant', stopReason: last.finish, content: last.content.filter(({ type }) => type === 'text') };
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
  const host = hostFor(ctx.app?.version);
  try {
    runtime = await createOpenCodePluginRuntime(ctx.location, ctx.options, process.env, host);
    if (runtime.mode === 'off') return undefined;
    return await attach(ctx, runtime, host);
  } catch (error) {
    await attachBarrier(ctx, error instanceof Error ? error : new Error(String(error)));
    return undefined;
  }
}

/** OpenCode 1.18.29 and later calls `server`. OpenCode 2.x calls `setup`. */
export default { id: 'modulator', server: PiModulatorPlugin, setup: setupOpenCode2 };
