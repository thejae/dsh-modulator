// Opt-in cross-model second look for `modulator-harness build --second-look`.
// After the self-review passes, one tool-less request to another model names the
// parts of the spec or task most likely to hide a remaining defect. The builder
// gets them as a targeted check, not as findings, and the build never waits on it.
import { spawnSync } from 'node:child_process';
import { clipText } from '../adapters/pi/isolated-review.mjs';
import { hangupStopsRun } from '../hangup.mjs';

// Larger specs and changes skip the second look cleanly.
export const SECOND_LOOK_MAX_CHARS = 600_000;
export const SECOND_LOOK_TIMEOUT_MS = 180_000;
// Marks the message in a saved session, so `continue` does not ask twice.
export const SECOND_LOOK_MARK = '[modulator second-look]';
const MAX_PICKS = 3;

/** Headings a second look may choose from: numbered ones when the spec has at least three. */
export function specSections(markdown) {
  if (typeof markdown !== 'string' || !markdown.trim()) return [];
  const headings = [];
  let fence = null;
  for (const line of markdown.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && (!fence || (marker[0] === fence[0] && marker.length >= fence.length))) {
      fence = fence ? null : marker;
    } else if (!fence) {
      const heading = /^#{2,4} +(.+?)\s*$/.exec(line)?.[1];
      if (heading) headings.push(heading);
    }
  }
  const numbered = headings.filter(heading => /^\d+(\.\d+)+\.? /.test(heading));
  return numbered.length >= 3 ? numbered : headings;
}

/**
 * Build the one prompt for the second look. A task with at least three section
 * headings is a spec, and the model names sections. Any other task is checked by
 * its requirements. Returns null for an empty change or one over the size limit.
 */
export function buildSecondLookPrompt({ task, diff }) {
  if (typeof diff !== 'string' || !diff.trim()) return null;
  task = typeof task === 'string' ? task : '';
  if (task.length + diff.length > SECOND_LOOK_MAX_CHARS) return null;
  const sections = specSections(task);
  if (sections.length >= 3) {
    return {
      mode: 'sections',
      prompt: [
        "Below are a specification and an engineer's change that implements it. The change has already passed initial checks, so focus only on subtle or combined requirements that may still be broken.",
        'You have no tools and cannot open files. Everything you need is below, so answer in this one reply.',
        'Choose the 3 sections of the specification whose rules this change most likely still breaks. Read the code carefully against the rules, including exact values, error paths, and how rules combine. Do not choose a section only because it is long or important. Copy each title exactly from this list:',
        sections.map(section => `- ${section}`).join('\n'),
        'Reply with JSON only, most likely first: {"sections":[{"title":"...","rule":"the rule most likely broken","why":"what in the code may break it"}]}',
        task,
        `<change>\n${diff}\n</change>`,
        'Now reply once with the JSON described at the top, and nothing after it.',
      ].filter(Boolean).join('\n\n'),
    };
  }
  return {
    mode: 'requirements',
    prompt: [
      "Below are a task and an engineer's change that implements it. The change has already passed initial checks, so focus only on subtle or combined requirements that may still be broken.",
      'You have no tools and cannot open files. Everything you need is below, so answer in this one reply.',
      'Choose the 1 to 3 requirements or behaviors in the task that this change most likely still breaks. Read the code carefully against the task, including exact values, error paths, and how requirements combine. Do not choose a requirement only because it is long or important. Quote each requirement from the task as closely as you can.',
      'Reply with JSON only, most likely first: {"requirements":[{"requirement":"...","why":"what in the code may break it"}]}',
      `<task>\n${task}\n</task>`,
      `<change>\n${diff}\n</change>`,
      'Now reply once with the JSON described at the top, and nothing after it.',
    ].join('\n\n'),
  };
}

/** Parse the first complete JSON object in `text`. Some models add notes or repeat it. */
function firstJsonObject(text) {
  const start = text.indexOf('{');
  let depth = 0;
  let quoted = false;
  for (let i = start; i >= 0 && i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '\\') i += 1;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{') depth += 1;
    else if (char === '}' && (depth -= 1) === 0) return JSON.parse(text.slice(start, i + 1));
  }
  throw new Error('No complete JSON object');
}

const FIELDS = {
  sections: { key: 'sections', fields: { title: 240, rule: 600, why: 1200 } },
  requirements: { key: 'requirements', fields: { requirement: 600, why: 1200 } },
};

/** Return up to three valid picks from a tool-less assistant reply, or null. */
export function parseSecondLookPicks(message, mode) {
  const shape = FIELDS[mode];
  if (!shape || message?.role !== 'assistant' || message.stopReason !== 'stop' || !Array.isArray(message.content)) return null;
  const text = message.content.filter(block => block?.type === 'text').map(block => block.text).join('\n');
  let picks;
  try {
    picks = firstJsonObject(text)[shape.key];
  } catch {
    return null;
  }
  if (!Array.isArray(picks)) return null;
  const names = Object.keys(shape.fields);
  const valid = picks
    .filter(pick => names.every(name => typeof pick?.[name] === 'string' && pick[name].trim()))
    .slice(0, MAX_PICKS)
    .map(pick => Object.fromEntries(names.map(name => [name, clipText(pick[name].trim(), shape.fields[name])])));
  return valid.length ? valid : null;
}

/** Word the picks as a targeted check that leaves conforming code alone. */
export function formatSecondLookMessage({ model, mode, picks }) {
  if (mode === 'sections') {
    return [
      `${SECOND_LOOK_MARK} A separate reviewer${model ? ` (${model})` : ''} read the specification and your current changes without running code, and chose the parts most likely to hide a remaining defect:`,
      ...picks.map((pick, i) => `${i + 1}. Section "${pick.title}"\n   Rule: ${pick.rule}\n   Why to check: ${pick.why}`),
      'For each part above, re-read that section of the specification, check every rule against your code (including exact values, error cases, and how rules combine), and fix anything that breaks the specification. Leave code that already follows the specification as it is, then finish.',
    ].join('\n');
  }
  return [
    `${SECOND_LOOK_MARK} A separate reviewer${model ? ` (${model})` : ''} read the task and your current changes without running code, and chose the requirements most likely to hide a remaining defect:`,
    ...picks.map((pick, i) => `${i + 1}. Requirement: ${pick.requirement}\n   Why to check: ${pick.why}`),
    'For each requirement above, re-read it in the task, check your code against it (including exact values, error cases, and how requirements combine), and fix anything that breaks it. Leave code that already follows the specification as it is, then finish.',
  ].join('\n');
}

/**
 * The change as one diff against HEAD, new untracked files included. It is read
 * once, so later edits do not change what the second look saw. Reading changes
 * neither the index nor the object store.
 */
export function changeSnapshot(cwd, { maxChars = SECOND_LOOK_MAX_CHARS, deadline = Infinity } = {}) {
  const parts = [];
  function append(text) {
    maxChars -= text.length;
    if (maxChars < 0) throw new Error('The task and change exceed the size limit.');
    parts.push(text);
  }
  const git = (args, codes = [0]) => {
    const remaining = Math.ceil(deadline - Date.now());
    if (remaining <= 0) throw new Error('The time limit for reading the change was reached.');
    const run = spawnSync('git', args, {
      cwd, encoding: 'utf8', timeout: Math.min(remaining, 10_000), maxBuffer: 8 * 1024 * 1024, detached: !hangupStopsRun,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (run.error) throw run.error;
    if (!codes.includes(run.status)) throw new Error(`git ${args[0]} exited with ${run.status ?? run.signal}`);
    return run.stdout;
  };
  const flags = ['--no-ext-diff', '--no-textconv', '--no-color'];
  append(git(['diff', ...flags, 'HEAD', '--']));
  for (const path of git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)) {
    const diff = git(['diff', ...flags, '--no-index', '--', '/dev/null', path], [0, 1]);
    append(diff);
  }
  return parts.join('');
}

/**
 * Ask `secondLook.complete` once, with no tools. Each provider attempt is charged
 * to `spend` before the next. Resolves to a record for result.json and events.jsonl;
 * `message` is set only when there is something for the builder to check.
 * Never throws: an error, a timeout, the spending limit or an empty answer skip it.
 */
export async function runSecondLook({ secondLook, task, cwd, spend, signal, remainingMs, sessionId }) {
  const startedAt = Date.now();
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };
  const record = {
    model: secondLook.model, ...(secondLook.thinking && { thinking: secondLook.thinking }),
    status: 'skipped', mode: null, picks: [], cost_usd: 0,
  };
  const done = (status, fields = {}) => ({
    ...record, status, ...fields, cost_usd: usage.cost.total, usage, elapsed_ms: Date.now() - startedAt,
  });

  const deadline = startedAt + Math.min(SECOND_LOOK_TIMEOUT_MS, remainingMs);
  let request;
  try {
    const maxChars = SECOND_LOOK_MAX_CHARS - (typeof task === 'string' ? task.length : 0);
    request = buildSecondLookPrompt({ task, diff: changeSnapshot(cwd, { maxChars, deadline }) });
  } catch (error) {
    return done('skipped', { reason: `The change could not be read: ${error.message}` });
  }
  if (!request) return done('skipped', { reason: 'The change is empty or the task and change exceed the size limit.' });
  record.mode = request.mode;

  const timeoutMs = Math.min(secondLook.timeoutMs ?? SECOND_LOOK_TIMEOUT_MS, Math.floor(deadline - Date.now()));
  if (!(timeoutMs > 0)) return done('skipped', { reason: 'The time limit leaves no time for a second look.' });
  const callSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const context = {
    systemPrompt: 'You check a code change against its requirements. You have no tools. Answer in one reply.',
    messages: [{ role: 'user', content: request.prompt, timestamp: Date.now() }],
  };
  async function attempt() {
    callSignal.throwIfAborted();
    if (spend.usd >= spend.limit) throw new Error('Spending limit reached before the second look.');
    const reply = await secondLook.complete(context, { signal: callSignal, sessionId });
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) usage[key] += reply?.usage?.[key] ?? 0;
    const cost = reply?.usage?.cost?.total ?? 0;
    usage.cost.total += cost;
    spend.usd += cost;
    return reply;
  }

  let reply;
  try {
    reply = await (secondLook.retry ?? (fn => fn()))(attempt, callSignal);
  } catch (error) {
    if (signal.aborted) return done('failed', { error: 'The run stopped during the second look.' });
    if (callSignal.aborted) return done('failed', { error: `The second look timed out after ${timeoutMs} ms.` });
    return done('failed', { error: error?.message ?? String(error) });
  }
  if (reply?.stopReason === 'error' || reply?.stopReason === 'aborted') {
    return done('failed', { error: reply.errorMessage ?? 'The second-look request failed.' });
  }
  if (spend.usd >= spend.limit) {
    return done('skipped', { reason: `The second look reached the spending limit of $${spend.limit.toFixed(2)}.` });
  }
  const picks = parseSecondLookPicks(reply, request.mode);
  if (!picks) return done('failed', { error: `The second look named no ${request.mode}.` });
  const message = formatSecondLookMessage({ model: secondLook.model, mode: request.mode, picks });
  return { ...done('delivered', { picks }), message };
}
