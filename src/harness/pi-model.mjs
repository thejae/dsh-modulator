// Use the models, keys and logins already configured for Pi
// (`~/.pi/agent/auth.json`, `models.json`, `settings.json`).
import { loadHostPi } from '../adapters/pi/host-pi.mjs';
import { splitThinking } from '../adapters/pi/spawn-review.mjs';
import { resolveWorkloadThinking } from '../config/family-policy.mjs';

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** Lower a Pi thinking level to `cap`, such as `max` or `xhigh` to `high`. */
export function capThinkingLevel(level, cap) {
  if (!cap || !THINKING_LEVELS.includes(cap)) return level;
  return THINKING_LEVELS.indexOf(level) > THINKING_LEVELS.indexOf(cap) ? cap : level;
}

// Pi's CLI resolver can invent a custom ID or choose a gateway when the named provider lacks
// credentials. A witness must be known on the requested provider before the builder starts.
export function resolveRegisteredModel(reference, models) {
  const find = name => models.find(({ provider, id }) =>
    `${provider}/${id}`.toLowerCase() === name.toLowerCase());
  // A registered ID can itself contain a colon. Prefer the literal ID, as Pi does.
  const literal = find(reference);
  if (literal) return { model: literal };
  const { model, thinking } = splitThinking(reference);
  return { model: thinking ? find(model) : undefined, thinkingLevel: thinking };
}

/** `thinkingCap` sets the highest thinking level used, whatever the reference or settings ask for. */
export async function openPiModel(
  reference,
  cwd,
  { thinkingCap = null, requireRegistered = false, workload = null, env = process.env } = {},
) {
  const { piAgent, piAi } = await loadHostPi();
  const runtime = await piAgent.ModelRuntime.create({ refreshOnCreate: false });
  // The checkout must not choose the model or endpoint for an unattended run.
  const settings = piAgent.SettingsManager.create(cwd, undefined, { projectTrusted: false });
  const fallback = [settings.getDefaultProvider(), settings.getDefaultModel()];
  const wanted = reference ?? (fallback.every(Boolean) ? fallback.join('/') : null);
  if (!wanted) throw new Error('Pi has no default model. Pass --model <provider/model>.');

  const { model, thinkingLevel, warning, error } = requireRegistered
    ? resolveRegisteredModel(wanted, runtime.getModels())
    : piAgent.resolveCliModel({ cliModel: wanted, modelRuntime: runtime });
  if (!model) throw new Error(error ?? `Model "${wanted}" not found.`);
  if (!await runtime.checkAuth(model.provider)) throw new Error(`Pi has no credentials for provider "${model.provider}".`);

  const label = `${model.provider}/${model.id}`;
  const baseLevel = piAi.clampThinkingLevel(model, thinkingLevel ??
    settings.getModelThinkingLevel(model.provider, model.id) ?? settings.getDefaultThinkingLevel() ?? 'medium');
  const resolvedLevel = workload
    ? resolveWorkloadThinking(label, workload, baseLevel, { env, explicitThinking: thinkingLevel }).thinking ?? baseLevel
    : baseLevel;
  const clampForModel = candidate => capThinkingLevel(piAi.clampThinkingLevel(model, candidate), thinkingCap);
  const level = clampForModel(resolvedLevel);
  const retry = settings.getRetrySettings();
  const makeHandle = activeLevel => {
    const handle = {
      label,
      contextWindow: model.contextWindow,
      thinking: activeLevel,
      priced: Boolean(model.cost?.input || model.cost?.output),
      warning,
      retry: (request, signal) => piAi.retryAssistantCall(request, retry, signal),
      complete: (context, { signal, sessionId }) => runtime.completeSimple(model, context, {
        signal, sessionId, ...(activeLevel === 'off' ? {} : { reasoning: activeLevel }),
      }),
      withThinking: nextLevel => {
        const clamped = clampForModel(nextLevel);
        return clamped === activeLevel ? handle : makeHandle(clamped);
      },
      close: () => runtime.settleCredentialWrites(),
    };
    return handle;
  };
  return makeHandle(level);
}

/**
 * Pi's own `read`, `edit` and `write`, so descriptions, limits and error messages
 * match Pi. Returns a function that creates them for one working directory.
 * `parse` repairs and validates the arguments of a call as Pi does, or throws.
 */
export async function openPiFileTools() {
  const { piAgent, piAi } = await loadHostPi();
  const create = [piAgent.createReadTool, piAgent.createEditTool, piAgent.createWriteTool];
  if (![...create, piAi.validateToolArguments].every(fn => typeof fn === 'function')) {
    throw new Error('The installed Pi does not provide its read, edit and write tools. Update Pi, or omit --pi-tools.');
  }
  return cwd => create.map(createTool => {
    const tool = createTool(cwd);
    const { name, description, parameters, constrainedSampling } = tool;
    return {
      declaration: { name, description, parameters, ...(constrainedSampling && { constrainedSampling }) },
      parse(call) {
        const args = structuredClone(call.arguments);
        return piAi.validateToolArguments(tool, { ...call, arguments: tool.prepareArguments?.(args) ?? args });
      },
      execute: (id, input, signal) => tool.execute(id, input, signal),
    };
  });
}
