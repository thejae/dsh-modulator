// The spec, build and review commands of DeepSeek Harness.
// The host's command service passes the typed line to `handler`, which sends it on as a message of the user.
// The plugin reads the command from that message. Headless mode has no command service, and there the same
// line is the task itself, so both ways are one path.
// Pure Node >=22.19 ESM, zero external dependencies.

import { randomUUID } from 'node:crypto';
import { WORKFLOW_COMMANDS } from '../../workflow/commands.mjs';
import { readSpecSkill } from '../../workflow/spec-skills.mjs';
import { createDshUserMessage } from './adapter.mjs';

export const dshCommand = (name) => `/modulator-${name}`;

const HOST = Object.freeze({
  hostName: 'DeepSeek Harness',
  command: dshCommand,
  tools: { find: 'glob', oldText: 'old_string' },
});

const SUMMARY = Object.freeze({
  spec: 'Write a spec with requirements and checks',
  build: 'Build a spec and turn the finish checks on for this session',
  review: 'Review a change against its spec',
});

/** The skill of a command, for the model. */
export function skillMessage(name) {
  const { name: skill, body } = readSpecSkill(name, HOST);
  return createDshUserMessage(`<skill_content name="${skill}">\n${body.trim()}\n</skill_content>`, {
    form: 'instructions', summary: `Instructions of ${dshCommand(name)}`,
  });
}

/**
 * Register the commands where the host has the command service.
 * @param {(agent: object, name: string) => string | null} refuse Why a command cannot run in this session
 */
export function registerCommands(ctx, refuse) {
  ctx?.inject?.(['commands'], ({ commands }) => {
    for (const name of WORKFLOW_COMMANDS) {
      commands.register({
        name: dshCommand(name).slice(1),
        description: SUMMARY[name],
        input: { hint: readSpecSkill(name, HOST).argumentHint },
        handler({ agent, rawInput }) {
          const reason = refuse(agent, name);
          if (reason) return { kind: 'error', text: reason };
          agent.steer(Object.freeze({
            id: randomUUID(),
            role: 'user',
            content: Object.freeze([Object.freeze({ type: 'text', text: `${dshCommand(name)} ${rawInput.trim()}`.trim() })]),
            source: Object.freeze({ kind: 'user' }),
          }));
          return { kind: 'success' };
        },
      });
    }
  });
}
