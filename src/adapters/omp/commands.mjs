// The spec, build and review commands of omp. omp also lists the Pi skills of this package as
// `/skill:modulator-*`. Their text names Pi's tools, so a typed one runs the command of the same name.
// Keep this module and its imports compatible with Bun, which loads the extension.

import { WORKFLOW_COMMANDS } from '../../workflow/commands.mjs';
import { readSpecSkill } from '../../workflow/spec-skills.mjs';

const SKILL_HOST = Object.freeze({ hostName: 'omp', command: (name) => `/modulator-${name}`, tools: { find: 'glob' } });
const RE_PI_SKILL = /^\/skill:modulator-(?:spec|build|review)(?![\w-])/;

/**
 * @param {object} pi The extension API of omp
 * @param {(prompt: string, ctx: object) => Promise<void>} startBuild Turns the finish checks on
 */
export function registerWorkflowCommands(pi, startBuild) {
  for (const name of WORKFLOW_COMMANDS) {
    pi.registerCommand(`modulator-${name}`, {
      description: readSpecSkill(name, SKILL_HOST).description,
      handler: async (args, ctx) => {
        // The hooks read the command as the user typed it. omp gives the model the skill text instead.
        if (name === 'build') await startBuild(`/modulator-build ${args}`, ctx);
        const { body } = readSpecSkill(name, SKILL_HOST);
        // `omp -p` ends when the command returns, so the command waits for the turn.
        await pi.sendUserMessage(args.trim() ? `${body}\n\nUser: ${args.trim()}` : body);
      },
    });
  }
  pi.on('input', ({ text }) => RE_PI_SKILL.test(text) ? { text: text.replace('/skill:', '/') } : undefined);
}
