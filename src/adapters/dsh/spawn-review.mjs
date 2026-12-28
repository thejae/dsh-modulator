// Runs the isolated review and the optional second look of a `dsh` build in a separate
// `dsh --profile headless` process. The process works in a disposable copy of the project under the
// host's `read-only` permission preset, so it cannot change the project under review. The witness
// search (see `witness.mjs`) starts here too, and may write in its copy.
// Pure Node >=22.19 ESM, zero external dependencies.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { clipText, createIsolatedWorkspace } from '../pi/isolated-review.mjs';
import { spawnPi, stopPi } from '../pi/pi-process.mjs';
import { parseModelJson, parseReviewVerdict, splitThinking, THINKING_PREFIX } from '../pi/spawn-review.mjs';
import { editableCopyPaths } from '../pi/witness.mjs';

export const DSH_REVIEW_TIMEOUT_MS = 15 * 60_000;
export const DSH_SECOND_LOOK_TIMEOUT_MS = 10 * 60_000;
// The second look gets everything in one prompt. It is skipped when that is larger than this.
const SECOND_LOOK_MAX_CHARS = 600_000;
const MAX_PICKS = 3;

/** Asks for a complete audit, without a hint about where a defect is. */
export const REVIEW_AUDIT_GUIDE = [
  'Read every changed and added file in full before you decide. Keep checking the remaining files and requirements after the first finding.',
  'Compare each requirement with the code: exact literal values and names, error and refusal paths, and null, empty and missing values. A helper or a test of the builder that accepts something else does not settle a requirement.',
  'Do not treat a test that only checks a method or spy was called as proof; verify the production code actually produces the required observable state, side effect, or output.',
  'Trace changed values through their callers and producers, and check how rules behave in combination.',
  'Report only concrete defects and unmet explicit requirements as HIGH, each with its file, line and evidence. Do not ask for changes to code that already does what was asked.',
  'A defect that breaks required behavior is HIGH when input or configuration the request allows can reach it. Whether a test exercises it does not change its severity.',
].join('\n');

/** Split `provider/model`. A model without a provider uses the provider of the build. */
export function parseDshModel(value, builder = null) {
  const { model: text, thinking } = splitThinking(String(value ?? '').trim());
  const effort = thinking ? { reasoningEffort: thinking } : {};
  const slash = text.indexOf('/');
  if (slash > 0 && slash < text.length - 1) return { provider: text.slice(0, slash), model: text.slice(slash + 1), ...effort };
  return text && builder?.provider ? { provider: builder.provider, model: text, ...effort } : null;
}

/** What the user asked for: the attached spec and the user's own messages. */
export function describeTask({ spec = null, requests = [] }) {
  return [
    spec && `The spec the user attached, in full:\n<spec>\n${spec}\n</spec>`,
    requests.length > 0 && [
      "The user's messages in this session, oldest first. Later messages can change earlier ones.",
      ...requests.map(text => `<user_message>\n${text}\n</user_message>`),
    ].join('\n'),
  ].filter(Boolean).join('\n\n');
}

/** Read the spec the user named. Never throws, because a wrong path must not stop the build. */
export function readSpec(cwd, path) {
  if (!path) return { spec: null, error: null };
  try {
    const text = readFileSync(resolve(cwd, path), 'utf8');
    return text.trim() ? { spec: text, error: null } : { spec: null, error: 'the file is empty' };
  } catch (error) {
    return { spec: null, error: error.message };
  }
}

function childEnvironment(env, { workspacePath, stateDir, dshHome, mode, userConfig }) {
  // A parent's Git directory or index would redirect Git to the project under review.
  const child = Object.fromEntries(Object.entries(env)
    .filter(([key]) => !key.startsWith('GIT_') && !key.startsWith('MODULATOR_')));
  Object.assign(child, {
    PWD: workspacePath,
    GIT_OPTIONAL_LOCKS: '0',
    MODULATOR_MODE: mode,
    MODULATOR_REVIEW_DEPTH: '1', // Also gives the role: the plugin of this run reviews and never builds.
    ...(stateDir ? { MODULATOR_STATE_DIR: stateDir } : {}),
    MODULATOR_USER_CONFIG: userConfig ?? '', // An unset path would load the user's usual configuration.
    ...(dshHome ? { DSH_HOME: dshHome } : {}),
  });
  // A copied virtual environment would otherwise import the checkout's code (see editableCopyPaths).
  const python = editableCopyPaths(workspacePath);
  if (python.length) child.PYTHONPATH = [...python, child.PYTHONPATH].filter(Boolean).join(delimiter);
  return child;
}

/**
 * The command that starts the `dsh` that runs now, as `{ bin, args }`, or null if this program is not
 * recognisably `dsh`. Its package is a Node script, and `argv[1]` is the name that started it: the
 * script or a link to it. That `dsh` need not be on the PATH.
 */
export function runningDsh({ argv = process.argv, execPath = process.execPath } = {}) {
  try {
    const entry = realpathSync(argv[1]);
    let dir = dirname(entry);
    while (!existsSync(join(dir, 'package.json')) && dir !== dirname(dir)) dir = dirname(dir);
    const { name, bin } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    // An update can remove the folder of the Node.js that runs.
    if (name !== '@deepseek-ai/dsh' || resolve(dir, bin.dsh) !== entry || !statSync(execPath).isFile()) return null;
    return { bin: execPath, args: [entry] };
  } catch {
    return null; // No script, a deleted one, or no readable package.
  }
}

/**
 * Give `input` to one headless `dsh` run. Resolves to `{ text, usage }` for a completed run and to
 * `{ error, usage }` for any other. `host` is `{ bin, args, env, disabledRules, overlays, providers, stateDir, dshHome }`,
 * where the optional `args` go before those of the run, and `disabledRules` of the build also apply to this run.
 * With `writableDir`, the run may write there and in its workspace. Otherwise it may not write.
 */
export function runDsh({ host, input, workspacePath, containerPath, selection, mode, signal, writableDir = null }) {
  // The host has no model option. Its `--patch` files are YAML, and JSON is valid YAML.
  const patchPath = join(containerPath, 'review-patch.yml');
  writeFileSync(patchPath, JSON.stringify([
    { id: 'session-title-llm', disabled: true }, // Would send the prompt once more, for a title.
    ...(host.providers ?? []),
    ...(selection ? [{ id: 'agent-default-model', config: selection }] : []),
  ]), { mode: 0o600 });
  // A config of this run only, beside the copy and not inside the project.
  let userConfig = null;
  if (host.disabledRules?.length) {
    userConfig = join(containerPath, 'review-config.json');
    writeFileSync(userConfig, JSON.stringify({ disabled_rules: host.disabledRules }), { mode: 0o600 });
  }
  const args = [
    '--profile', 'headless',
    ...[...(host.overlays ?? []), patchPath].flatMap(path => ['--patch', path]),
    ...(writableDir ? ['--permission-mode', 'workspace-write', '--add-dir', writableDir] : ['--permission-mode', 'read-only']),
    '--approval-policy', 'never', '--json', '-',
  ];
  const program = host.args?.[0] ?? host.bin; // The name in error messages: `dsh`, not Node.js.
  return new Promise(done => {
    if (signal?.aborted) return done({ error: 'cancelled' });
    let child;
    try {
      child = spawnPi(host.bin, [...(host.args ?? []), ...args], {
        cwd: workspacePath,
        env: childEnvironment(host.env, { workspacePath, stateDir: host.stateDir, dshHome: host.dshHome, mode, userConfig }),
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      return done({ error: `${program} did not start: ${error.message}` });
    }
    const abort = () => stopPi(child);
    signal?.addEventListener('abort', abort, { once: true });
    const finish = result => {
      signal?.removeEventListener('abort', abort);
      done(result);
    };
    // The prompt can exceed the limit on argument size, so it goes through stdin.
    child.stdin.on('error', () => {}); // An early exit is reported on close.
    child.stdin.end(input);

    let final = null;
    let hostError = null;
    let stderr = '';
    let usage;
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event?.type === 'final') final = event;
      if (event?.type === 'error') hostError = String(event.message ?? '');
      if (event?.type === 'status' && event.usage) {
        // The host reports no price.
        usage ??= { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, spend_usd: null };
        usage.input_tokens += Number(event.usage.inputTokens) || 0;
        usage.output_tokens += Number(event.usage.outputTokens) || 0;
        usage.cache_read_tokens += Number(event.usage.cacheReadTokens) || 0;
        usage.cache_write_tokens += Number(event.usage.cacheWriteTokens) || 0;
      }
    });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-500); });
    child.once('error', error => finish({ error: `${program} did not start: ${error.message}` }));
    // A server that a probe left running would keep the output open.
    if (writableDir) child.once('exit', () => stopPi(child));
    child.once('close', (code, killedBy) => {
      if (signal?.aborted) return finish({ error: 'cancelled', usage });
      // The host can exit with 0 after an interruption, so the final event decides.
      if (code === 0 && final?.reason?.kind === 'completed') return finish({ text: String(final.text ?? ''), usage });
      const reason = final?.reason?.kind && final.reason.kind !== 'completed' ? `ended with "${final.reason.kind}"`
        : `exited with ${code ?? killedBy}`;
      finish({ error: `${program} ${reason}. ${hostError ?? stderr.trim()}`.trim(), usage });
    });
  });
}

/** Index of the brace that closes the object at `start`, or -1. */
function closingBrace(text, start) {
  let depth = 0;
  let quoted = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '\\') i++;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return i;
  }
  return -1;
}

/** Every JSON object in a reply. Models add prose, code or a code fence around their answer. */
function jsonObjects(text) {
  const found = [];
  let start = text.indexOf('{');
  while (start >= 0) {
    const end = closingBrace(text, start);
    let next = start + 1;
    if (end > 0) {
      try {
        found.push({ object: parseModelJson(text.slice(start, end + 1)), start, end });
        next = end + 1;
      } catch { /* Not JSON, for example quoted code. */ }
    }
    start = text.indexOf('{', next);
  }
  return found;
}

/** Read the verdict of a reply. Two different verdicts, or none, leave the review without a result. */
export function parseDshVerdict(text) {
  const objects = jsonObjects(text);
  const verdict = onlyVerdict(objects);
  if (verdict) return verdict;

  // Search the gaps from the end so a quoted tag cannot discard a conflicting finding.
  let right = text.length;
  for (let i = objects.length - 1; i >= 0; i--) {
    if (THINKING_PREFIX.test(text.slice(objects[i].end + 1, right))) {
      return onlyVerdict(objects.slice(i + 1));
    }
    right = objects[i].start;
  }
  return null;
}

function onlyVerdict(objects) {
  const verdicts = objects.map(({ object }) => parseReviewVerdict({
    role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify(object) }],
  })).filter(Boolean);
  return new Set(verdicts.map(verdict => JSON.stringify(verdict))).size === 1 ? verdicts[0] : null;
}

function reviewPrompt({ isolationKind, omittedLinks, task, prompt }) {
  return [
    `Review the change in this copy of a project. You cannot change files. ${isolationKind === 'git_worktree'
      ? 'Use `git status --short -uall` and `git diff HEAD` to see the whole change, then read the files and their callers.'
      : 'The copy has no Git history, so treat every file as changed.'}`,
    task && 'Judge whether the change does what the user asked, given below, and what it breaks. Do not ask for a change that contradicts it.',
    REVIEW_AUDIT_GUIDE,
    'End with one JSON object and no other text: {"verdict":"pass" or "needs-fix","findings":[{"severity":"HIGH","MED" or "LOW","file":"...","line":1,"summary":"...","evidence":"...","correction":"..."}],"summary":"..."}. Use needs-fix only with at least one HIGH finding.',
    omittedLinks?.length &&
      `These untracked links lead outside the project or to a missing target, so this copy leaves them out: ${omittedLinks.map(path => JSON.stringify(path)).join(', ')}`,
    task,
    prompt,
  ].filter(Boolean).join('\n\n');
}

/** `reviewRunner` of `runIsolatedReview`, which owns the copy, the time limit and the cleanup. */
export async function runDshReview({ host, selection, task, ...params }) {
  const { text, usage, error } = await runDsh({
    host, selection, mode: 'active', input: reviewPrompt({ ...params, task }),
    workspacePath: params.workspacePath, containerPath: params.containerPath, signal: params.signal,
  });
  const result = error === undefined ? parseDshVerdict(text) : null;
  return {
    ...(result ?? { verdict: 'failed', findings: [], error: error ?? 'The reviewer gave no valid verdict' }),
    ...(usage ? { usage } : {}),
  };
}

/** Headings a second look can choose from: the numbered ones if there are at least three. */
export function specSections(markdown) {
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

// What the second look chooses from: the sections of a spec, or the requirements of any other task.
const SECOND_LOOK = {
  sections: {
    fields: { title: 240, rule: 600, why: 1200 },
    ask: sections => `Choose the ${MAX_PICKS} sections whose rules this change most likely still breaks. Copy each title exactly from this list:\n${sections.map(title => `- ${title}`).join('\n')}`,
    format: '{"sections":[{"title":"...","rule":"the rule most likely broken","why":"what in the code may break it"}]}',
    describe: pick => `Section "${pick.title}"\n   Rule: ${pick.rule}\n   Why to check: ${pick.why}`,
    check: 'Read each section above again',
  },
  requirements: {
    fields: { requirement: 600, why: 1200 },
    ask: () => `Choose the 1 to ${MAX_PICKS} requirements that this change most likely still breaks. Quote each one from the task.`,
    format: '{"requirements":[{"requirement":"...","why":"what in the code may break it"}]}',
    describe: pick => `Requirement: ${pick.requirement}\n   Why to check: ${pick.why}`,
    check: 'Read each requirement above again',
  },
};

function secondLookPrompt({ kind, sections, task, diff }) {
  return [
    "Below are a task and an engineer's change for it. The change has already passed a review, so look only for subtle or combined requirements that it may still break.",
    'Everything you need is below. Do not use tools. Answer in this one reply.',
    `${SECOND_LOOK[kind].ask(sections)}\nCompare the code with the rules, including exact values, error paths and how rules combine. Do not choose something only because it is long or important.`,
    `Reply with JSON only, most likely first: ${SECOND_LOOK[kind].format}`,
    task,
    `<change>\n${diff}\n</change>`,
    'Now reply once with the JSON described at the top.',
  ].join('\n\n');
}

/** Up to three complete picks of a second look, or null. */
export function parseSecondLook(text, kind) {
  const names = Object.entries(SECOND_LOOK[kind].fields);
  const picks = jsonObjects(text).map(({ object }) => object[kind]).find(Array.isArray) ?? [];
  // The other model's text is not trusted. On one line it cannot pass for another message.
  const valid = picks
    .filter(pick => names.every(([name]) => typeof pick?.[name] === 'string' && pick[name].trim()))
    .slice(0, MAX_PICKS)
    .map(pick => Object.fromEntries(names.map(([name, max]) => [name, clipText(pick[name].replace(/\s+/g, ' ').trim(), max)])));
  return valid.length ? valid : null;
}

/** Word the picks as something to check, not as findings, so that correct code stays as it is. */
export function formatSecondLook({ kind, picks, model }) {
  return [
    `[modulator second-look] Another model (${model}) read the task and your current changes without running code. It chose what is most likely to hide a remaining defect. These are places to check, not findings:`,
    ...picks.map((pick, i) => `${i + 1}. ${SECOND_LOOK[kind].describe(pick)}`),
    `${SECOND_LOOK[kind].check} and compare it with your code, including exact values, error cases and how rules combine. Fix what breaks it. Leave code that already follows the specification as it is, then finish.`,
  ].join('\n');
}

function readChange(workspacePath) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', '--no-color', 'HEAD', '--'], {
    cwd: workspacePath, env, encoding: 'utf8', timeout: 10_000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/**
 * Ask another model once where the change most likely still breaks the task.
 * Resolves to `{ message }` for the builder, or to `{ skipped }` with the reason. Never throws.
 */
export async function runDshSecondLook({
  host, selection, spec = null, requests = [], cwd, scratchDir, sessionId, baseSha = null, baseline = null, timeoutMs, signal = null,
}) {
  let workspace;
  try {
    const task = describeTask({ spec, requests });
    if (!task) return { skipped: 'there is no spec and no message of the user to compare the change with' };
    if (!selection) return { skipped: 'its model must have the form provider/model' };
    if (!(timeoutMs > 0)) return { skipped: 'the time limit for this task was reached' };
    workspace = createIsolatedWorkspace({ cwd, scratchDir, sessionId: `${sessionId}-second-look`, baseSha, baseline });
    if (workspace.kind !== 'git_worktree') return { skipped: 'the project has no commit to compare the change with' };
    const diff = readChange(workspace.workspacePath);
    if (!diff.trim()) return { skipped: 'there is no change to look at' };
    if (task.length + diff.length > SECOND_LOOK_MAX_CHARS) return { skipped: 'the task and the change are too large for one request' };

    const sections = specSections(spec ?? requests.join('\n\n'));
    const kind = sections.length >= MAX_PICKS ? 'sections' : 'requirements';
    const limit = AbortSignal.timeout(timeoutMs);
    const { text, error } = await runDsh({
      host, selection, mode: 'off', input: secondLookPrompt({ kind, sections, task, diff }),
      workspacePath: workspace.workspacePath, containerPath: workspace.containerPath,
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    });
    if (limit.aborted && !signal?.aborted) return { skipped: `it took more than ${timeoutMs} ms` };
    if (error !== undefined) return { skipped: error };
    const picks = parseSecondLook(text, kind);
    if (!picks) return { skipped: `the reply named no ${kind}` };
    return { message: formatSecondLook({ kind, picks, model: `${selection.provider}/${selection.model}` }) };
  } catch (error) {
    return { skipped: error.message };
  } finally {
    workspace?.cleanup();
  }
}
