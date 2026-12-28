// The spec, build and review commands of the plugin.
// The terminal UI runs a command and submits what it returns. A prompt on the command line runs none: the model
// gets the typed line, so the plugin adds the skill to it.
// Keep this module and its imports compatible with Bun, which runs the plugin.

import { parseWorkflowCommand, WORKFLOW_COMMANDS } from '../../workflow/commands.mjs';
import { readSpecSkill } from '../../workflow/spec-skills.mjs';

const DESCRIPTIONS = Object.freeze({
  spec: 'Write a spec.md for a goal',
  build: 'Implement a spec with the finish checks on',
  review: 'Review the changes against a spec',
});

export const commandName = (name) => `/modulator-${name}`;

/** The names that the skills use for what Cline has. A model gets `editor` or `apply_patch`. */
const SKILL_HOST = Object.freeze({
  hostName: 'Cline',
  command: commandName,
  tools: Object.freeze({
    read: 'read_files', edit: 'editor', write: 'apply_patch', bash: 'run_commands',
    grep: 'search_codebase', find: 'run_commands', oldText: 'old_text',
  }),
});

function loadSkill(name) {
  try {
    return { body: readSpecSkill(name, SKILL_HOST).body.trim() };
  } catch (error) {
    return { warning: `modulator: the ${name} skill cannot be loaded (${error.message}). Tell the user.` };
  }
}

/** The commands for `registerCommand`. The hook code reads the command in the first line of the prompt. */
export const clineCommands = () => WORKFLOW_COMMANDS.map((name) => ({
  name: commandName(name).slice(1),
  description: DESCRIPTIONS[name],
  handler: (args = '') => ({
    submitPrompt: [`${commandName(name)} ${args}`.trim(), loadSkill(name).body].filter(Boolean).join('\n\n'),
  }),
}));

/** The skill, or why it is missing, for a command that reached the prompt as typed. Null for any other prompt. */
export function skillFor(prompt) {
  const typed = parseWorkflowCommand(prompt);
  if (!typed) return null;
  const { body, warning } = loadSkill(typed.command);
  if (warning) return warning;
  return prompt.includes(body) ? null : body;
}
