// Run one extra Pi conversation inside this process, next to the user's own session. It has its own
// history, model, thinking level, tools and folder, so it cannot change the conversation that started it,
// and it needs neither a `pi` on the PATH nor a second runtime.
import { join } from 'node:path';

/**
 * The model that `reference` (`provider/model`, without a thinking level) names, or an error.
 * `current` is the model of the calling session. It is used as it is when the name matches, so a
 * model that only an extension knows still works.
 */
export function resolveSessionModel({ piAgent, modelRuntime, reference, current = null }) {
  if (current && `${current.provider}/${current.id}` === reference) return { model: current };
  const { model, error } = piAgent.resolveCliModel({ cliModel: reference, modelRuntime });
  if (!model) return { error: error ?? `Model "${reference}" not found.` };
  // Pi can read the whole name as the model ID of another signed-in provider.
  const provider = reference.includes('/') ? reference.split('/', 1)[0] : null;
  if (provider && model.provider.toLowerCase() !== provider.toLowerCase()) {
    return { error: `Model "${reference}" is not available from provider "${provider}".` };
  }
  return { model };
}

/**
 * Add up the usage of assistant messages. `spend_usd` becomes null when a message has no price.
 * `add` returns the total so far, and `total()` is undefined before the first assistant message.
 */
export function createUsageCounter() {
  let usage;
  return {
    add(message) {
      const u = message.usage ?? {};
      usage ??= { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, spend_usd: 0 };
      usage.input_tokens += Number(u.input_tokens ?? u.input) || 0;
      usage.output_tokens += Number(u.output_tokens ?? u.output) || 0;
      usage.cache_read_tokens += Number(u.cache_read_tokens ?? u.cacheRead) || 0;
      usage.cache_write_tokens += Number(u.cache_write_tokens ?? u.cacheWrite) || 0;
      const spend = u.spend_usd ?? u.cost?.total;
      if (usage.spend_usd !== null && Number.isFinite(spend) && spend >= 0) usage.spend_usd += spend;
      else usage.spend_usd = null;
      return { ...usage };
    },
    total: () => usage && { ...usage },
  };
}

/** Model settings and logins as a new `pi` process would read them. The caller must dispose the runtime. */
export function createModelRuntime(piAgent, agentDir = piAgent.getAgentDir()) {
  return piAgent.ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'), modelsPath: join(agentDir, 'models.json'),
  });
}

/**
 * The model runtime of the calling session, so that its logins, `--api-key` values and extension
 * providers work. Pi's model registry holds it as `runtime`, which the types keep private. Without
 * it a new runtime is made, and `close` disposes only that one.
 */
export async function openModelRuntime(piAgent, modelRegistry) {
  if (modelRegistry?.runtime) return { modelRuntime: modelRegistry.runtime, close: async () => {} };
  const modelRuntime = await createModelRuntime(piAgent);
  return { modelRuntime, close: () => modelRuntime.dispose() };
}

/**
 * Send `input` to a new conversation in `cwd` and wait for its end. Each finished message goes to
 * `onMessage`, and `onUsage` receives the usage so far after each assistant message.
 * Resolves to `{ usage }`, or to `{ error, usage }` when the conversation could not start or its last
 * request failed. `failedMessage` is then the message of that request, if there was one.
 * Never rejects. After an abort it resolves without waiting for a tool that hangs.
 *
 * `piAgent` is the Pi package of the running host, or that of `loadHostPi`.
 * `modelRuntime` belongs to the caller and stays open. `model` is one of its models.
 * `tools` names every tool the conversation may use. `customTools` are added to Pi's own, or replace them.
 */
export async function runInProcessSession({
  piAgent, modelRuntime, cwd, model, thinking = null, tools, customTools = [], extensionFactories = [],
  input, signal = null, onMessage, onUsage,
}) {
  const usage = createUsageCounter();
  const finish = error => ({ ...(error ? { error } : {}), ...(usage.total() ? { usage: usage.total() } : {}) });
  let session = null;
  let unsubscribe = null;
  let last = null;
  let stop = null;
  const aborted = new Promise(resolve => {
    stop = () => resolve('aborted');
    signal?.addEventListener('abort', stop, { once: true });
  });

  async function run() {
    const agentDir = piAgent.getAgentDir();
    // The project under review must not choose providers or settings.
    const settingsManager = piAgent.SettingsManager.create(cwd, agentDir, { projectTrusted: false });
    const resourceLoader = new piAgent.DefaultResourceLoader({
      cwd, agentDir, settingsManager, extensionFactories, disabledBuiltinExtensions: ['mcp'],
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    });
    await resourceLoader.reload();
    const { errors } = resourceLoader.getExtensions();
    if (errors.length) throw new Error(errors.map(({ error }) => error).join('; '));
    if (signal?.aborted) return;
    ({ session } = await piAgent.createAgentSession({
      cwd, agentDir, modelRuntime, model, ...(thinking ? { thinkingLevel: thinking } : {}), tools, customTools,
      resourceLoader, settingsManager, sessionManager: piAgent.SessionManager.inMemory(cwd),
    }));
    if (signal?.aborted) return;
    unsubscribe = session.subscribe(event => {
      if (event.type !== 'message_end') return;
      const { message } = event;
      if (message?.role === 'assistant') {
        last = message;
        const total = usage.add(message);
        // A failed progress observer must not interrupt message delivery.
        try { onUsage?.(total); } catch {}
      }
      onMessage?.(message);
    });
    await session.bindExtensions({ mode: 'json', onError() {} });
    if (signal?.aborted) return;
    await session.prompt(input, { expandPromptTemplates: false });
  }

  try {
    if (signal?.aborted) return finish('aborted');
    const running = run();
    running.catch(() => {}); // Still running after an abort.
    if (await Promise.race([running, aborted]) === 'aborted') return finish('aborted');
    if (['error', 'aborted'].includes(last?.stopReason)) {
      return { ...finish(last.errorMessage || `Request ${last.stopReason}`), failedMessage: last };
    }
    return finish();
  } catch (error) {
    return finish(String(error?.message ?? error) || 'unknown error');
  } finally {
    signal?.removeEventListener('abort', stop);
    unsubscribe?.();
    // Pi sends this event when a program ends, but not from `dispose`. Extensions close their files on it.
    try { await session?.extensionRunner?.emit({ type: 'session_shutdown', reason: 'quit' }); } catch {}
    session?.dispose(); // Also stops the request in progress.
  }
}
