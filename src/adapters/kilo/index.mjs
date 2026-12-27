// The adapter for Kilo Code. Its CLI is built on OpenCode 1.x and keeps that plugin interface, so this
// adapter runs the OpenCode plugin code with the settings below.
// Pure Node >=22.19 ESM, zero external dependencies.

import {
  OPENCODE_BUILT_IN_RULES, OPENCODE_VERIFIED_CAPABILITIES, buildOpenCodeAdapterCapabilities,
} from '../opencode/adapter.mjs';

/** Bundled rules that the plugin turns off, with the reason. */
export const KILO_BUILT_IN_RULES = Object.freeze(Object.fromEntries(Object.keys(OPENCODE_BUILT_IN_RULES)
  .map((id) => [id, 'Kilo Code already limits every bash command to 120 seconds by default'])));

export const KILO_HOST = Object.freeze({
  name: 'Kilo Code',
  envPrefix: 'KILO_MODULATOR',
  adapter_id: 'kilo',
  display_name: 'Kilo Code Adapter',
  capabilities: OPENCODE_VERIFIED_CAPABILITIES,
  builtInRules: KILO_BUILT_IN_RULES,
});

export const buildKiloAdapterCapabilities = (overrides = {}) => buildOpenCodeAdapterCapabilities(overrides, KILO_HOST);
