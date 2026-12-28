// The spec, build and review skills for hosts other than Pi.
// The files in `skills/` are the ones that were tested, so their text stays as it is. This changes only what
// another host does not have: Pi's command names, its tool names and Modulator's completion tools.
// A replacement that no longer matches throws, so an edited skill cannot silently lose one.
// Pure Node >=22.19 ESM, zero external dependencies.

import { readFileSync } from 'node:fs';
import { WORKFLOW_COMMANDS } from './commands.mjs';

const SKILLS_DIR = new URL('../../skills/', import.meta.url);
const TOOL_NAMES = Object.freeze({ read: 'read', edit: 'edit', write: 'write', bash: 'bash', grep: 'grep', find: 'find', oldText: 'the text to replace' });

const SPEC = () => [];

const BUILD = ({ hostName, tools }) => [
  ['verification commands, and modulator_complete_build.', 'verification commands, and a completion report.'],
  ['verify it with runnable commands, and finish via `modulator_complete_build`.', 'verify it with runnable commands, and finish with a completion report.'],
  ['submit a JSON **Requirements-to-Test Matrix** via `modulator_artifact({ kind: "matrix", payload })` where `payload` is a JSON string matching:',
    'give a JSON **Requirements-to-Test Matrix** in your reply, matching:'],
  ['An invalid matrix returns an error that says what to fix. Correct the payload and submit it again before you edit. Do not rely on Modulator to stop you if you skip this step: the default engine checks the matrix you submit, not whether you submitted one.',
    `Check the matrix against this shape before you edit. Do not rely on Modulator to stop you if you skip this step: it does not read the matrix in ${hostName}.`],
  ['**Use native `edit` and `write` tools exclusively**', tools.edit === tools.write
    ? `**Use the native \`${tools.edit}\` tool exclusively**` : `**Use native \`${tools.edit}\` and \`${tools.write}\` tools exclusively**`],
  ['through `bash` (', `through \`${tools.bash}\` (`],
  ['When calling `edit`, copy `oldText` verbatim', `When calling \`${tools.edit}\`, copy ${tools.oldText.includes(' ') ? tools.oldText : `\`${tools.oldText}\``} verbatim`],
  ['On complex specs where you submitted a pre-edit `matrix`, record your completion checklist via `modulator_artifact({ kind: "certification", payload })` (JSON string) after your final passing test run:',
    'On complex specs where you gave a pre-edit matrix, give your completion checklist in your reply after your final passing test run:'],
  ['The certification is rejected if an entry is missing, not verified, or has no passing command.', 'The certification is not valid if an entry is missing, not verified, or has no passing command.'],
  ['3. Call `modulator_complete_build` with:', '3. End your final reply with:'],
  ['4. If `modulator_complete_build` returns a refusal, read the refusal carefully, fix the exact gap (for example a hygiene issue, a regression, a review finding, or, with an archived v1 profile, a missing matrix or certification), re-run verification, and call `modulator_complete_build` again.',
    '4. If Modulator holds your finish, read the reason carefully, fix the exact gap (for example a hygiene issue, a regression, or a review finding), re-run verification, and finish again.'],
  ['5. Always finish by calling `modulator_complete_build`—do not stop with a prose-only reply.', '5. Always finish with this report.'],
  ['For each incorrect finding, include its number in `rejected_findings` and supply one of these fields alongside `finding`.',
    'For each incorrect finding, name its number in your report and give one of these.'],
];

const REVIEW = ({ tools }) => [
  ['and submitting findings via modulator_complete_review.', 'and reporting findings with a verdict.'],
  ['then submit structured findings and a verdict via `modulator_complete_review`.', 'then report structured findings and a verdict.'],
  ['(`read` with full coverage,', `(\`${tools.read}\` with full coverage,`],
  ['Use `grep` and `read` to inspect', `Use \`${tools.grep}\` and \`${tools.read}\` to inspect`],
  ['focused test/typecheck commands) via `bash`.', `focused test/typecheck commands) via \`${tools.bash}\`.`],
  ['## Phase 5: Submit Verdict via `modulator_complete_review`\n\nFinish by calling `modulator_complete_review`:', '## Phase 5: Report the Verdict\n\nEnd your final reply with:'],
  [/\n\nIf `modulator_complete_review` returns a refusal, [^\n]+/, '\n\nAlways finish with this verdict rather than a prose-only reply.'],
];

const CHANGES = Object.freeze({ spec: SPEC, build: BUILD, review: REVIEW });

/**
 * One skill as `{ name, description, argumentHint, body }`.
 *
 * @param {'spec' | 'build' | 'review'} name
 * @param {object} host
 * @param {string} host.hostName Name of the host in the text
 * @param {(name: string) => string} host.command How a user starts a skill, such as `/modulator:build`
 * @param {Partial<typeof TOOL_NAMES>} [host.tools] The host's names, where they differ from Pi's
 */
export function readSpecSkill(name, { hostName, command, tools: ownTools = {} }) {
  if (!WORKFLOW_COMMANDS.includes(name)) throw new Error(`Unknown skill "${name}". Use ${WORKFLOW_COMMANDS.join(', ')}.`);
  const tools = { ...TOOL_NAMES, ...ownTools };
  let text = readFileSync(new URL(`modulator-${name}/SKILL.md`, SKILLS_DIR), 'utf8').replaceAll('\r\n', '\n');
  const changes = CHANGES[name]({ hostName, tools });
  if (name === 'spec') changes.push(['using `find`, `grep`, and `read`.', `using \`${tools.find}\`, \`${tools.grep}\`, and \`${tools.read}\`.`]);
  for (const [from, to] of changes) {
    const next = text.replace(from, () => to);
    if (next === text && from !== to) throw new Error(`The ${name} skill no longer has the text that ${hostName} must replace: ${String(from).slice(0, 80)}`);
    text = next;
  }
  text = text.replace(/\/skill:modulator-(spec|build|review)/g, (_, skill) => command(skill));
  const left = /modulator_[a-z_]+|\/skill:/.exec(text);
  if (left) throw new Error(`The ${name} skill still names "${left[0]}", which ${hostName} does not have`);
  const [, head, body] = /^---\n([\s\S]*?)\n---\n+([\s\S]*)$/.exec(text);
  return {
    name: `modulator-${name}`,
    description: /^description: (.*)$/m.exec(head)[1],
    argumentHint: { spec: '<goal>', build: '<spec.md>', review: '<spec.md> [git range]' }[name],
    body,
  };
}

/** The skill as a `SKILL.md` file. Only the user starts it, as in Pi. */
export function renderSpecSkill(name, host) {
  const skill = readSpecSkill(name, host);
  return `---\nname: ${host.skillName?.(name) ?? skill.name}\ndescription: ${JSON.stringify(skill.description)}\nargument-hint: ${JSON.stringify(skill.argumentHint)}\ndisable-model-invocation: true\nlicense: Apache-2.0\n---\n\n${skill.body}`;
}
