// Environment variable rules shared by the Pi, DSH and OpenCode adapters and the `modulator` CLI.

/** Name the variable that applies. A harness variable replaces the shared one, even when it is empty. */
function pickEnvName(env, primary, shared) {
  return env && Object.hasOwn(env, primary) ? primary : shared;
}

export function pickEnv(env, primary, shared) {
  return env?.[pickEnvName(env, primary, shared)];
}

export function parseCommaList(raw) {
  if (typeof raw !== 'string') return [];
  return [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))];
}

/** Read a stack flag or variable. `none` loads no stack; an empty value makes no choice, so detection applies. */
export function parseStackChoice(raw) {
  const names = parseCommaList(raw);
  if (names.length === 0) return null;
  return names.length === 1 && names[0].toLowerCase() === 'none' ? [] : names;
}

/** Build `resolvePacks` options that add the variable's rules to the repository config and name each rule's source. */
export function disabledRuleOptions(config, env, primary) {
  const configured = config?.disabled_rules ?? [];
  const envName = pickEnvName(env, primary, 'MODULATOR_DISABLE_RULES');
  return {
    disabledRules: [...new Set([...configured, ...parseCommaList(env?.[envName])])],
    disabledRulesSource: (id) => configured.includes(id) ? '.modulator/config.json' : envName,
  };
}
