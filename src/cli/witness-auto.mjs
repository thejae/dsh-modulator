// `modulator init --witness auto` and `modulator witness`: choose a witness among the models that this
// computer can already use, for `init` one of another family than the build's. Pi's files and the environment also hold credentials. Only names and the
// presence of a credential leave the functions that read them, never a value.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadHostPi } from '../adapters/pi/host-pi.mjs';
import { credentialNames } from '../adapters/pi/witness.mjs';
import { modelFamily, providerFamily } from '../config/model-family.mjs';
import { RE_MODEL_REFERENCE } from '../config/user-config.mjs';
import { redactText } from '../packs/index.mjs';

export { modelFamily };

const RE_PROVIDER = /^[A-Za-z0-9][\w.-]{0,63}$/;

// What to use from each provider of Pi, in order of preference: Pi's own default, or a mid-priced model where that
// default is the provider's most expensive class. A gateway has two families, so one always differs from the build.
// `auto` checks each name against the installed Pi and takes a newer version of the model if the name is gone.
const PROVIDER_MODELS = Object.entries({
  anthropic: ['claude-sonnet-5-5'],
  openai: ['gpt-6.2-sol'],
  'openai-codex': ['gpt-6.2-sol'],
  google: ['gemini-4-hydrogen'],
  deepseek: ['deepseek-v4-pro'],
  moonshotai: ['kimi-k2.7-code'],
  'moonshotai-cn': ['kimi-k2.7-code'],
  'kimi-coding': ['kimi-for-coding'],
  zai: ['glm-5.3'],
  'zai-coding-cn': ['glm-5.3'],
  'qwen-token-plan': ['qwen3.8-max'],
  mistral: ['mistral-medium-latest'],
  minimax: ['MiniMax-M3'],
  'minimax-cn': ['MiniMax-M3'],
  xai: ['grok-4.7'],
  meta: ['muse-spark-1.3'],
  xiaomi: ['mimo-v2.6-pro'],
  openrouter: ['moonshotai/kimi-k2.7-code', 'z-ai/glm-5.3'],
  'vercel-ai-gateway': ['moonshotai/kimi-k2.7-code', 'zai/glm-5.3'],
  opencode: ['kimi-k3.1-pro', 'glm-5.3'],
  'opencode-go': ['kimi-k3.1-pro', 'glm-5.3'],
  'github-copilot': ['gpt-6.2-sol', 'claude-sonnet-5.5'],
});

/** Read one of Pi's files and return only what `select` takes from it. */
function fromPiFile(env, file, select, fallback) {
  try {
    const dir = env.PI_CODING_AGENT_DIR || join(env.HOME || homedir(), '.pi', 'agent');
    return select(JSON.parse(readFileSync(join(dir, file), 'utf8'))) ?? fallback;
  } catch {
    return fallback; // The error is dropped because a JSON error quotes the text around it.
  }
}

// A credential that was pasted in the place of a name must not be shown.
const isSafe = (name, pattern) => typeof name === 'string' && pattern.test(name) && !redactText(name).redacted;
const isSafeProvider = (name) => isSafe(name, RE_PROVIDER) && name !== 'self';
const isSafeModel = (name) => isSafe(name, RE_MODEL_REFERENCE) && !name.startsWith('self/');

/** Names of the providers in Pi's configuration. The files also hold credentials, so nothing else leaves this function. */
export function listPiProviders(env = process.env) {
  const names = [...fromPiFile(env, 'auth.json', Object.keys, []), ...fromPiFile(env, 'models.json', ({ providers }) => Object.keys(providers ?? {}), [])];
  return [...new Set(names)].filter(isSafeProvider).sort();
}

// Check Pi's variable references without expanding the key or running a credential command.
function hasKey(value, env, scoped) {
  if (typeof value !== 'string' || !value.trim()) return false;
  if (value.startsWith('!')) return Boolean(value.slice(1).trim());
  for (const [, bare, braced] of value.matchAll(/\$(?:[$!]|([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})/g)) {
    const name = bare ?? braced;
    if (!name) continue; // Escaped dollar or exclamation mark.
    const supplied = scoped?.[name] || env[name];
    if (typeof supplied !== 'string' || !supplied.trim()) return false;
  }
  return true;
}

/** Providers that have a credential, with the models that the user listed for each. Preferred providers come first. */
function listConfigured(env) {
  const custom = fromPiFile(env, 'models.json', ({ providers }) => Object.entries(providers ?? {}).map(([name, provider]) => ({
    name, hasKey: hasKey(provider?.apiKey, env),
    models: (Array.isArray(provider?.models) ? provider.models : []).map((model) => `${name}/${model?.id}`).filter(isSafeModel),
  })), []);
  const signedIn = fromPiFile(env, 'auth.json', auth => Object.entries(auth)
    .filter(([, entry]) => entry?.type === 'oauth'
      ? [entry.access, entry.refresh].some(token => typeof token === 'string' && token.trim())
      : hasKey(entry?.key, env, entry?.env))
    .map(([name]) => name), []);
  const fromEnv = PROVIDER_MODELS.map(([name]) => name).filter((name) => credentialNames(name).some((key) => env[key]?.trim()));
  const configured = new Set([...signedIn, ...custom.filter(({ hasKey }) => hasKey).map(({ name }) => name), ...fromEnv].filter(isSafeProvider));
  const known = PROVIDER_MODELS.filter(([name]) => configured.has(name));
  const others = [...configured].filter((name) => !known.some(([other]) => other === name));
  return [...known, ...others.map((name) => [name, []])].map(([name, preferred]) => ({
    name, preferred, listed: custom.find((provider) => provider.name === name)?.models ?? [],
  }));
}

/** Names of the models built into the installed Pi, or null. Pi gets no credentials here and sends no request. */
export async function loadPiCatalog() {
  try {
    const { piAgent, piAi } = await loadHostPi();
    const runtime = await piAgent.ModelRuntime.create({
      refreshOnCreate: false, modelsPath: null,
      credentials: new piAi.InMemoryCredentialStore(), modelsStore: new piAi.InMemoryModelsStore(),
    });
    const names = runtime.getModels().map(({ provider, id }) => `${provider}/${id}`);
    return names.length ? names : null;
  } catch {
    return null;
  }
}

/** `name` if Pi has it, else the same model in its newest version. Without a catalog the name stays as it is. */
function inCatalog(name, catalog) {
  if (!catalog || catalog.includes(name)) return name;
  const pattern = new RegExp(`^${name.split(/\d+(?:[.-]\d+)*/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\d+(?:[.-]\\d+)*')}$`);
  return catalog.filter((other) => pattern.test(other)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1) ?? null;
}

/** The models to try from one provider, the preferred ones first. */
const candidatesOf = ({ name, preferred, listed }, catalog) =>
  [...preferred.map((id) => inCatalog(`${name}/${id}`, catalog)), ...listed].filter(Boolean);

/** The model that builds use, as far as the configuration tells. */
function findBuildModel(env, configured, harnesses) {
  const settings = fromPiFile(env, 'settings.json', ({ defaultProvider, defaultModel }) => ({ provider: defaultProvider, model: defaultModel }), {});
  if (harnesses.includes('pi') || !harnesses.length) {
    const model = `${settings.provider}/${settings.model}`;
    if (settings.provider && settings.model && isSafeModel(model)) return { model, family: modelFamily(model), source: "Pi's default model" };
    const family = isSafeProvider(settings.provider) && providerFamily(settings.provider);
    if (family) return { model: null, family, source: "Pi's default provider" };
  } else if (harnesses.includes('dsh')) return { model: null, family: 'DeepSeek', source: 'the usual dsh model' };
  else if (harnesses.includes('claude')) return { model: null, family: 'Claude', source: 'Claude Code' };
  const [first] = configured;
  const model = first && [...first.preferred.map((id) => `${first.name}/${id}`), ...first.listed][0];
  return model ? { model, family: modelFamily(model), source: 'the first provider with a credential, because Pi has no default model' }
    : { model: null, family: null, source: null };
}

/**
 * Choose the witness for `--witness auto`: a model of another family than the build's from a provider that has a
 * credential, else `self`. `harnesses` are the IDs of the harnesses on PATH. The result names no credential.
 */
export async function chooseWitness({ env = process.env, harnesses, loadCatalog = loadPiCatalog }) {
  const configured = listConfigured(env);
  const build = findBuildModel(env, configured, harnesses);
  const choice = (model, reason, checked = null) => ({
    model, fallback: model === 'self', family: model === 'self' ? build.family : modelFamily(model), verified: checked,
    build_model: build.model, build_family: build.family, build_source: build.source, providers: configured.map(({ name }) => name), reason,
  });
  const own = 'so the build\'s own model checks the build';
  // Claude Code and modulator-harness start other providers' models through Pi.
  if (!harnesses.includes('pi') && !harnesses.includes('dsh')) {
    return choice('self', `Neither Pi nor dsh is on PATH to run a model of another provider, ${own}. Install Pi and add a second model family for a stronger check.`);
  }
  if (!configured.length) {
    return choice('self', `No provider with a credential was found in Pi's configuration or the environment, ${own}. Add a second model family for a stronger check.`);
  }

  const catalog = harnesses.includes('pi') ? await loadCatalog() : null;
  for (const provider of configured) {
    const { name, listed } = provider;
    const model = candidatesOf(provider, catalog).find((candidate) => {
      const family = modelFamily(candidate);
      return family && family !== build.family && candidate !== build.model;
    });
    if (!model) continue;
    const checked = listed.includes(model) || Boolean(catalog?.includes(model));
    return choice(model, [
      build.family ? `It is a ${modelFamily(model)} model, and builds use ${build.family} (${build.model ? `${build.model}, ` : ''}${build.source}).`
        : `It is a ${modelFamily(model)} model. The family of the build's model is not known${build.model ? ` (${build.model})` : ''}, so check that it differs.`,
      `${name} has a credential.`,
      !checked && 'The name could not be checked against the models of an installed Pi.',
    ].filter(Boolean).join(' '), checked);
  }
  return choice('self', `The providers with a credential (${configured.map(({ name }) => name).join(', ')}) offer no known model of another family than ${build.family ?? 'the build\'s'}, ${own}. Add a second model family for a stronger check.`);
}

/**
 * Choose the model for `modulator witness`, which does not know what model made the change. It is the first one from
 * a provider that has a credential, or null. The result names no credential.
 */
export async function chooseStandaloneWitness({ env = process.env, loadCatalog = loadPiCatalog }) {
  const configured = listConfigured(env);
  if (!configured.length) return { model: null, reason: "No provider with a credential was found in Pi's configuration or the environment." };
  const catalog = await loadCatalog();
  for (const provider of configured) {
    const [model] = candidatesOf(provider, catalog);
    if (model) return { model, reason: `${provider.name} has a credential. A model of another family than the one that made the change gives a stronger check.` };
  }
  return { model: null, reason: `The providers with a credential (${configured.map(({ name }) => name).join(', ')}) have no model that Modulator knows.` };
}
