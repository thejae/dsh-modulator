// The spec, build and review commands in Hermes. Each one is a skill of the plugin, so Hermes runs it as
// `/modulator:<name>` and starts a turn with its text.
// Run this file to write the skills again after a change in `skills/`.
// Pure Node >=22.19 ESM, zero external dependencies.

import { mkdirSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { WORKFLOW_COMMANDS, readSpecPath } from '../../workflow/commands.mjs';
import { renderSpecSkill } from '../../workflow/spec-skills.mjs';

export const commandName = name => `/modulator:${name}`;

const TOOLS = {
  read: 'read_file', edit: 'patch', write: 'write_file', bash: 'terminal', grep: 'search_files',
  find: 'search_files` with target `files', oldText: 'old_string',
};
// Hermes offers every plugin skill to the model. Only the user starts these, so they ask for a tool that no session
// has: Hermes then leaves them out of the model's list and keeps the command.
const ONLY_FOR_USERS = 'metadata:\n  hermes:\n    requires_tools: [modulator_started_by_user]\n';

/** The `SKILL.md` of one command. */
export function renderHermesSkill(name) {
  const text = renderSpecSkill(name, { hostName: 'Hermes', command: commandName, tools: TOOLS, skillName: skill => skill });
  return text.replace('\n---\n\n', () => `\n${ONLY_FOR_USERS}---\n\n`);
}

const RE_SKILL = /^\[IMPORTANT: The user has invoked the "modulator:(spec|build|review)" skill,/;
const INSTRUCTION = 'The user has provided the following instruction alongside the skill invocation: ';

/** The command that started this turn as `{ command, args, specPath }`, or null. The prompt holds the whole skill. */
export function readHermesCommand(prompt) {
  const match = RE_SKILL.exec(prompt ?? '');
  if (!match) return null;
  const at = prompt.lastIndexOf(INSTRUCTION);
  const args = at < 0 ? '' : prompt.slice(at + INSTRUCTION.length).split('\n\n[Runtime note:')[0].trim();
  return { command: match[1], args, specPath: match[1] === 'spec' ? null : readSpecPath(args) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const name of WORKFLOW_COMMANDS) {
    const folder = new URL(`commands/${name}/`, import.meta.url);
    mkdirSync(folder, { recursive: true });
    writeFileSync(new URL('SKILL.md', folder), renderHermesSkill(name));
  }
}
