// Maps the events of the Strix launcher to the payloads of Claude Code, which the shared hook code reads.
// Strix runs its tools in a container that has the project at `/workspace/<name>` (`mount`). Modulator reads the
// same files at their real place (`project`), so every path is translated in both directions.
// The same payload always gives the same result: no clock, no state, and no file contents.
// Pure Node >=22.19 ESM, zero external dependencies.

import { posix } from 'node:path';
import { patchPaths } from '../patch-paths.mjs';

const WORKSPACE = '/workspace';
const shellQuote = (text) => /^[\w./:@+-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`;
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A folder in a text, but not a longer name that starts with it. */
const folderPattern = (folder) => `${escapeRegExp(folder)}(?![\\w-]|\\.\\w)`;
const replaceFolder = (text, from, to) => text.replace(new RegExp(folderPattern(from), 'g'), () => to);

/** Replace the mount in a command. The project path stays one argument, also when it contains spaces. */
function translateCommand(command, { mount, project }) {
  let quote = '';
  return command.replace(new RegExp(`\\\\[^]|["']|${folderPattern(mount)}`, 'g'), (match) => {
    if (match.startsWith('\\')) {
      if (quote === "'" && match.endsWith("'")) quote = ''; // A backslash does not escape in single quotes.
      return match;
    }
    if (match === '"' || match === "'") {
      quote = quote ? (quote === match ? '' : quote) : match;
      return match;
    }
    if (quote === '"') return project.replace(/["$`\\]/g, '\\$&');
    return quote ? project.replaceAll("'", `'\\''`) : shellQuote(project);
  });
}

const parse = (text) => {
  try { return JSON.parse(text); } catch { return null; }
};

/** A path in the container as a path of this machine. A path outside the project stays as it is. */
function hostPath(path, folder, { mount, project }) {
  const full = posix.resolve(folder, path);
  return full === mount || full.startsWith(`${mount}/`) ? project + full.slice(mount.length) : full;
}

function readCommand({ cmd, workdir }, event) {
  if (typeof cmd !== 'string') return null;
  const folder = posix.resolve(WORKSPACE, workdir || '.');
  // Without a `workdir`, a command starts above the project and usually begins with `cd <project>`.
  const cd = /^(\s*cd\s+)(["']?)([^\s"';&|]+)\2(?=\s|[;&|]|$)/.exec(cmd);
  const target = cd && posix.resolve(folder, cd[3]);
  const directory = target && hostPath(target, folder, event);
  // A host parent folder can contain spaces even when the mount has none.
  const command = directory !== target
    ? cd[1] + shellQuote(directory) + translateCommand(cmd.slice(cd[0].length), event)
    : translateCommand(cmd, event);
  const cwd = folder === WORKSPACE && command !== cmd ? event.project : hostPath('.', folder, event);
  return { cwd, tool_name: 'Bash', tool_input: { command } };
}

/** The files of a patch: patch text, or operations as JSON. */
function readPatch(input, event) {
  const args = parse(input);
  const patch = args?.patch ?? args?.input ?? input;
  const operations = args && typeof patch !== 'string' ? args : typeof patch === 'string' && /^\s*[[{]/.test(patch) ? parse(patch) : null;
  const paths = operations
    ? [operations.operations ?? operations.operation ?? operations].flat().flatMap((operation) => [operation?.path, operation?.move_to])
    : patchPaths(patch);
  return [...new Set(paths.filter((path) => typeof path === 'string' && path))]
    .map((path) => ({ tool_name: 'Edit', tool_input: { file_path: hostPath(path, WORKSPACE, event) } }));
}

/** The outcome of a call in the format of Claude Code, or null if it did not run. */
function readOutcome({ tool, output }) {
  if (typeof output !== 'string') return null;
  if (tool === 'apply_patch') {
    if (/^(?:Updated|Created|Deleted|Moved) /.test(output)) return { hook_event_name: 'PostToolUse', tool_response: '' };
    const missing = /^apply_patch missing file: /.test(output);
    return { hook_event_name: 'PostToolUseFailure', error: `${missing ? 'File does not exist' : 'The edit did not match the file'}: ${output}` };
  }
  // Strix refuses some calls itself. Those have no such header.
  const [header, status, code] = /^Chunk ID: .*\nWall time: .*\n(?:Process (exited with code|running with session ID) (-?\d+)\n)?[\s\S]*?^Output:\n?/m.exec(output) ?? [];
  if (!header) return null;
  const text = output.slice(header.length);
  if (status === 'exited with code' && code !== '0') return { hook_event_name: 'PostToolUseFailure', error: `Exit code ${code}\n${text}` };
  return {
    hook_event_name: 'PostToolUse',
    tool_response: {
      stdout: text,
      ...(status === 'exited with code' ? {} : { returnCodeInterpretation: 'still running' }),
      ...(/tokens truncated|bytes\) truncated/.test(text) ? { persistedOutputPath: 'cut by Strix' } : {}),
    },
  };
}

const EVENTS = Object.freeze({ start: 'SessionStart', call: 'PreToolUse', result: 'PostToolUse', finish: 'Stop' });

/** The Claude Code payload for one event of the launcher, or null if no rule can use it. */
export function readStrixPayload(event) {
  const payload = {
    hook_event_name: EVENTS[event.event], session_id: event.session, cwd: event.project, model: event.model,
    ...(event.agent ? { agent_id: event.agent } : {}),
  };
  if (event.event === 'start') return { ...payload, source: 'startup' };
  if (event.event === 'finish') return { ...payload, stop_hook_active: event.again === true };

  const calls = event.tool === 'apply_patch' ? readPatch(event.input, event) : [readCommand(parse(event.input) ?? {}, event)].filter(Boolean);
  const outcome = event.event === 'call' ? {} : readOutcome(event);
  if (!outcome || !calls.length) return null;
  return {
    ...payload,
    events: calls.map((call, index) => ({ ...outcome, ...call, tool_use_id: index ? `${event.call_id}:${index}` : event.call_id })),
  };
}

/** The answer for the launcher: `text` for the model, and `block` with the reason of a refusal. */
export function toStrixAnswer({ mount, project }, { decision, reason, systemMessage, hookSpecificOutput: said } = {}) {
  const inContainer = (text) => text && replaceFolder(text, project, mount);
  const block = decision === 'block' ? reason : said?.permissionDecision === 'deny' ? said.permissionDecisionReason : null;
  // The first fact is the Node.js version of this machine, but the commands run in the container.
  const facts = said?.additionalContext?.replace(/^node v\S+?(?:; |\n|$)/, '');
  // Strix has no place for a message to the user, so the model also gets the notices.
  const text = [facts, systemMessage].filter(Boolean).join('\n\n')
    // Models try the path of this machine, because Strix names it in the task.
    .replace('Nearby entries: [unavailable]', `The project is at ${mount}.`);
  return { ...(text ? { text: inContainer(text) } : {}), ...(block ? { block: inContainer(block) } : {}) };
}
