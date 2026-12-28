// Model family classification shared across runtime policy resolution and CLI model selection.
// Pure Node >=22.19 ESM, zero external dependencies.

// The first match counts, so names of a host or tuning come after the names of models.
const FAMILIES = [
  ['Claude', /claude/],
  ['Gemini', /gemini|gemma/],
  ['DeepSeek', /deepseek/],
  ['Kimi', /kimi|moonshot/],
  ['GLM', /(?:^|[^a-z])(?:chat)?glm/],
  ['Qwen', /qwen|qwq/],
  ['MiniMax', /minimax/],
  ['Mistral', /mistral|ministral|mixtral|magistral|codestral|devstral/],
  ['Meta', /llama|(?:^|[^a-z])muse-/],
  ['Hy', /hunyuan|(?:^|[^a-z])hy\d/],
  ['Grok', /grok/],
  ['MiMo', /(?:^|[^a-z])mimo/],
  ['SubQ', /(?:^|[^a-z])subq-|savant-/],
  ['GPT', /(?:^|[^a-z])(?:gpt|codex|o[1-9](?![a-z\d]))/],
];

// For a build model whose own name says nothing, and for harnesses with a fixed default.
const PROVIDER_FAMILIES = Object.freeze({
  anthropic: 'Claude',
  openai: 'GPT',
  'openai-codex': 'GPT',
  google: 'Gemini',
  deepseek: 'DeepSeek',
  moonshotai: 'Kimi',
  'moonshotai-cn': 'Kimi',
  'kimi-coding': 'Kimi',
  zai: 'GLM',
  'zai-coding-cn': 'GLM',
  'qwen-token-plan': 'Qwen',
  mistral: 'Mistral',
  minimax: 'MiniMax',
  'minimax-cn': 'MiniMax',
  xai: 'Grok',
  meta: 'Meta',
  xiaomi: 'MiMo',
  subq: 'SubQ',
});

/** The default family when only the provider is known. */
export function providerFamily(provider) {
  const name = provider.toLowerCase();
  return Object.hasOwn(PROVIDER_FAMILIES, name) ? PROVIDER_FAMILIES[name] : null;
}

/** Return the normalized model family name (e.g. "Hy", "DeepSeek", "Meta", "Mistral"), or null. */
export function modelFamily(reference) {
  if (typeof reference !== 'string') return null;
  const trimmed = reference.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf('/');
  const id = trimmed.slice(slash + 1).toLowerCase();
  const provider = slash > 0 ? trimmed.slice(0, slash) : '';
  return FAMILIES.find(([, pattern]) => pattern.test(id))?.[0] ?? providerFamily(provider);
}
