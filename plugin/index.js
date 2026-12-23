// Host-only DSH bundle entry for the modulator plugin.
//
// The vendored engine under ../src is Pi-free and unchanged; this module owns
// the DSH bundle surface: Config validation, shared profile cache, one global
// agent/created listener, per-agent hooks on agent.ctx, the /modulator command,
// and bundled skill registration.

import { homedir } from 'node:os';
import { join } from 'node:path';
import { createModulatorPlugin } from './lib/adapter.js';
import { Config, normalizeConfig } from './lib/config.js';
import { createProfileStore } from './lib/profile-store.js';
import { loadBundledSkills } from './lib/skills.js';

export const name = 'modulator';
export const inject = ['agents', 'tools', 'systemPrompt', 'commands', 'skills'];
export { Config };

function dshHomeDir() {
  return process.env.DSH_HOME && process.env.DSH_HOME.trim()
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh');
}

/**
 * @param {object} ctx - Host plugin context.
 * @param {object} [rawConfig] - Loader row config.
 */
export async function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig);
  const dshHome = dshHomeDir();
  const store = createProfileStore({
    cacheDir: join(dshHome, 'modulator-cache'),
    offline: config.offline === true,
  });

  // Cache the configured profile once for all agents; failures are retained
  // as a fail-closed entry so agent creation stays synchronous and cheap.
  if (config.profileSource !== 'off') {
    try {
      await store.load(config.profileSource, config.profileSha256);
    } catch {
      // createProfileStore stores load failures as entries; never block boot.
    }
  }

  const plugin = createModulatorPlugin(ctx, config, { store, dshHome });

  for (const skill of loadBundledSkills()) {
    try {
      ctx.effect(() => ctx.skills.register(skill), `dsh-modulator: skill ${skill.name}`);
    } catch (error) {
      ctx.logger?.warn?.('dsh-modulator: failed to register skill %s: %o', skill.name, error);
    }
  }

  ctx.effect(() => ctx.commands.register({
    name: 'modulator',
    description: 'Inspect or control the modulator: /modulator [status|load <id|path|url> [sha256]|spec <path>|build [spec]|review [spec]|ambient|off]',
    input: {
      hint: '[status|load <id|path|url> [sha256]|spec <path>|build [spec]|review [spec]|ambient|off]',
    },
    handler: invocation => plugin.handleCommand(invocation),
  }), 'dsh-modulator: command');

  // Exactly one global agent/created listener. Every hook it installs is
  // registered on that agent's own context, isolating concurrent agents.
  ctx.on('agent/created', async ({ agent }) => {
    await plugin.agentCreated(agent);
  });
  ctx.on('agent/disposed', ({ agent }) => {
    plugin.agentDisposed(agent);
  });

  // Agents that were already live before this plugin instance activated
  // (enable/reload mid-session) get per-agent hooks too. agentCreated and
  // ensureState are idempotent, so a later agent/created for the same agent
  // never double-registers hooks.
  const existingAgents = typeof ctx.agents?.list === 'function' ? ctx.agents.list() : [];
  for (const agent of existingAgents) {
    try {
      await plugin.agentCreated(agent);
    } catch (error) {
      ctx.logger?.warn?.('dsh-modulator: failed to attach existing agent: %o', error);
    }
  }

  // Unloading the plugin must also tear down registrations it added to agent
  // contexts (agent.ctx disposal does not happen when the plugin unloads).
  ctx.effect(() => () => {
    plugin.disposeAll();
  }, 'dsh-modulator: dispose agent hooks');
}
