// Run only this package's extension in the isolated copy. The child gets
// file inspection and a fixed Git query instead of an arbitrary shell.
import { spawn } from 'node:child_process';
import { clipFindingText, clipText, findingDetails } from './isolated-review.mjs';
import { isPathOutsideCheckout } from './observations.mjs';
import { spawnPi, stopPi } from './pi-process.mjs';
import {
  SECOND_LOOK_MAX_CHARS, SECOND_LOOK_TIMEOUT_MS, formatSecondLookMessage, parseSecondLookPicks, specSections,
} from '../../harness/second-look.mjs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolveWorkloadThinking } from '../../config/family-policy.mjs';

const extension = fileURLToPath(new URL('../../../extensions/modulator.ts', import.meta.url));
export const REVIEW_TOOLS = ['read', 'grep', 'find', 'ls', 'modulator_review_diff', 'modulator_complete_review'];

// Bounds one result, so that a very large diff cannot fill the reviewer's context.
const DIFF_PART_CHARS = 60_000;

/** Return status and diff from character `offset`, and say how to get the rest. */
export async function reviewDiff(cwd, offset = 0) {
  // Count the full text for the continuation notice, keeping only this page.
  let page = '';
  let length = 0;
  function append(chunk) {
    const start = Math.max(0, offset - length);
    if (start < chunk.length && page.length < DIFF_PART_CHARS) {
      page += chunk.slice(start, start + DIFF_PART_CHARS - page.length);
    }
    length += chunk.length;
  }
  function git(...args) {
    return new Promise((resolve, reject) => {
      const child = spawn('git', args, { cwd, timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });
      child.stdout.setEncoding('utf8').on('data', append);
      child.stdout.once('error', reject);
      child.once('error', reject);
      child.once('close', (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(`git ${args[0]} failed during review (${signal ?? code})`));
      });
    });
  }
  await git('status', '--short', '-uall');
  append('\n');
  await git('diff', '--no-ext-diff', '--no-textconv', '--no-color', 'HEAD', '--');
  if (offset > 0 && offset >= length) return `[Nothing at offset ${offset}. The diff has ${length} characters.]`;
  if (offset + page.length >= length) return page;
  // End at a line, unless one line fills the whole part. Never split a surrogate pair.
  const lineEnd = page.lastIndexOf('\n') + 1;
  if (lineEnd) page = page.slice(0, lineEnd);
  else if (/[\ud800-\udbff]$/.test(page)) page = page.slice(0, -1);
  const end = offset + page.length;
  return `${page}\n[Characters ${offset}-${end} of ${length}. The rest of the diff is not shown. Call modulator_review_diff with offset=${end} to see it.]`;
}

function mapReviewFindingSeverity(finding) {
  if (finding?.actionable === false) return 'advisory';
  const raw = String(finding?.severity ?? '').toUpperCase();
  if (raw === 'HIGH' || raw === 'BLOCKING' || finding?.actionable === true) return 'blocking';
  if (raw === 'MED' || raw === 'MEDIUM' || raw === 'MINOR') return 'minor';
  return 'advisory';
}

export function mapCompletionFindingsToV2(findings) {
  return (Array.isArray(findings) ? findings : []).map((f, idx) => {
    const path = f?.file ?? f?.path;
    const summary = clipFindingText(String(
      f?.summary ?? f?.title ?? f?.detail ?? f?.description ?? `Finding ${idx + 1}`,
    )) || `Finding ${idx + 1}`;
    return {
      ...(typeof f?.id === 'string' && f.id.trim() ? { id: f.id.trim().slice(0, 128) } : {}),
      severity: mapReviewFindingSeverity(f),
      summary,
      ...(typeof path === 'string' && path.trim() ? { path: path.trim().slice(0, 4096) } : {}),
      ...(typeof f?.line === 'number' && Number.isSafeInteger(f.line) && f.line >= 1 ? { line: f.line } : {}),
      ...findingDetails(f, summary),
    };
  });
}

/**
 * Parse JSON that a model wrote. Models quote code in it and escape characters that JSON does not let them escape,
 * such as \` or \d. Such a backslash stays in the text. Any other error throws.
 */
export function parseModelJson(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    const repaired = text.replace(/\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})|\\/g, (match) => match === '\\' ? '\\\\' : match);
    if (repaired === text) throw error;
    return JSON.parse(repaired);
  }
}

/** Some providers leave a draft ending in `</think>` or `</think:id>` before the answer. */
export const THINKING_PREFIX = /^[\s\S]*<\/think(?::[^>]*)?>/;

function parseFinalMessage(message) {
  if (message.stopReason !== 'stop' || !Array.isArray(message.content) ||
      message.content.some(b => b?.type === 'toolCall')) return null;
  const text = message.content.filter(b => b?.type === 'text').map(b => b.text).join('\n').trim();
  for (const answer of [text, text.replace(THINKING_PREFIX, '').trim()]) {
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(answer);
    try {
      return parseModelJson(fence?.[1] ?? answer);
    } catch { /* Not JSON. */ }
  }
  return null;
}

export function parseReviewVerdict(message) {
  const result = message?.role === 'assistant' ? parseFinalMessage(message)
    : message?.role === 'toolResult' && message.toolName === 'modulator_complete_review' &&
      !message.isError && message.details?.ok === true ? message.details : null;
  if (!['pass', 'needs-fix'].includes(result?.verdict) || result.error ||
      !Array.isArray(result.findings) || !result.findings.every(f =>
        f && typeof f.severity === 'string' && /^(high|med|medium|low|blocking|minor|advisory)$/i.test(f.severity))) {
    return null;
  }
  return {
    verdict: result.verdict,
    findings: mapCompletionFindingsToV2(result.findings),
    summary: typeof result.summary === 'string' ? result.summary : '',
  };
}

/**
 * Return the verdict fields for a review's finish, or null without a valid verdict. The findings
 * keep the reviewer's details; remove them with `withoutFindingDetails` before validating an event.
 */
export function reviewFinishFields(message, reviewerSessionId) {
  const parsed = parseReviewVerdict(message);
  if (!parsed) return null;
  // A pass that lists a blocking finding contradicts itself and is not an approval.
  const verdict = parsed.findings.some(f => f.severity === 'blocking') ? 'needs-fix' : parsed.verdict;
  return {
    verdict,
    review_result: {
      reviewer_session_id: reviewerSessionId,
      verdict,
      findings: parsed.findings,
      summary: clipText(parsed.summary, 8000),
      error: null,
    },
  };
}

/**
 * Split `provider/model:thinking`. Pi reads the suffix as part of the model ID when it also
 * gets `--thinking`, so the two are always passed apart.
 */
export function splitThinking(reference) {
  const [, model, thinking = null] = /^(.*?)(?::(off|minimal|low|medium|high|xhigh|max))?$/s.exec(reference);
  return { model, thinking };
}

/** Model and thinking level of an extra check. Without its own level it uses the build's (adjusted by workload policy when set), and never more than `high`. */
export function extraCheckModel(reference, buildThinking = null, { workload = null, env = process.env } = {}) {
  const { model, thinking } = splitThinking(reference);
  const resolved = workload
    ? resolveWorkloadThinking(model, workload, buildThinking, { env, explicitThinking: thinking }).thinking
    : (thinking ?? buildThinking);
  return { model, thinking: ['xhigh', 'max'].includes(resolved) ? 'high' : resolved };
}

/**
 * Run Pi once with `input` as its prompt, and pass each finished message to `onMessage`.
 * Resolves to `{ code, reason, stderr, usage }`, or to `{ launchError }`. Never rejects.
 * `stopLeftovers` also ends the commands that Pi started and left running.
 */
export function runPiOnce(args, { cwd, env, input, signal, onMessage, stopLeftovers = false }) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawnPi('pi', args, {
        cwd, env, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      return resolve({ launchError: error.message });
    }
    // Pi reads its prompt from stdin. A spec can exceed the argument size limit,
    // and the reviewer cannot read files outside its copy.
    child.stdin.on('error', () => {}); // An early exit is reported on close.
    child.stdin.end(input);
    const abort = () => stopPi(child);
    signal?.addEventListener('abort', abort, { once: true });
    let stderr = '';
    let usage;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event?.type !== 'message_end') return;
      const msg = event.message;
      if (msg?.role === 'assistant') {
        const u = msg.usage ?? {};
        usage ??= { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, spend_usd: 0 };
        usage.input_tokens += Number(u.input_tokens ?? u.input) || 0;
        usage.output_tokens += Number(u.output_tokens ?? u.output) || 0;
        usage.cache_read_tokens += Number(u.cache_read_tokens ?? u.cacheRead) || 0;
        usage.cache_write_tokens += Number(u.cache_write_tokens ?? u.cacheWrite) || 0;
        const spend = u.spend_usd ?? u.cost?.total;
        if (usage.spend_usd !== null && Number.isFinite(spend) && spend >= 0) usage.spend_usd += spend;
        else usage.spend_usd = null;
      }
      onMessage(msg);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-500); });
    child.once('error', error => {
      signal?.removeEventListener('abort', abort);
      resolve({ launchError: error.message });
    });
    if (stopLeftovers) child.once('exit', () => stopPi(child));
    child.once('close', (code, reason) => {
      signal?.removeEventListener('abort', abort);
      resolve({ code, reason, stderr: stderr.trim(), usage });
    });
  });
}

export async function runPiSubsessionReview(params) {
  const { signal, workspacePath, model, thinking, reviewDepth, task, reviewBrief, prompt } = params;
  const cancelled = { verdict: 'cancelled', findings: [], error: 'Isolated review cancelled' };
  if (signal?.aborted) return cancelled;
  if (!model || model === 'unknown-model') {
    return { verdict: 'failed', findings: [], error: 'Missing builder model' };
  }
  const args = [
    '--mode', 'json', '--no-session', '--no-approve', '--no-extensions', '-e', extension,
    '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
    '--tools', REVIEW_TOOLS.join(','), '--modulator-role', 'review', '--modulator-no-review',
    '--modulator-mode', 'active', '--model', model,
    ...(thinking ? ['--thinking', thinking] : []), '-p',
  ];
  const request = prompt === '[unavailable]' ? null : prompt; // The shipped rule without a build report.
  const input = [
    'Review the changes in this isolated workspace. Use modulator_review_diff for status and diff, then inspect files and callers.',
    task && 'Judge whether the change does what the user asked, given below, and what it breaks. Do not ask for a change that contradicts it.',
    'Submit modulator_complete_review or return only JSON with verdict (pass or needs-fix), findings (array), and summary.',
    params.omittedLinks?.length &&
      `These untracked links lead outside the project or to a missing target, so this copy leaves them out: ${params.omittedLinks.map(path => JSON.stringify(path)).join(', ')}`,
    task, reviewBrief, request !== reviewBrief ? request : null,
  ].filter(Boolean).join('\n\n');
  const env = { ...process.env };
  // A parent's Git directory or index would redirect probes to its checkout.
  // Rules the user turned off stay off in the review.
  for (const key of Object.keys(env)) {
    if (key === 'PI_MODULATOR_DISABLE_RULES') continue;
    if (key.startsWith('GIT_') || key.startsWith('PI_MODULATOR_') || key === 'MODULATOR_SHADOW') delete env[key];
  }
  // The reviewer checks these folders against its copy, so it would accept one
  // inside the project and change the project under review. Such a folder moves
  // next to the copy, which is deleted after the review.
  const outsideProject = (dir, name) =>
    isPathOutsideCheckout(dir, params.projectRoot) ? dir : join(params.containerPath, name);
  if (env.MODULATOR_EVENTS_DIR?.trim()) {
    env.MODULATOR_EVENTS_DIR = outsideProject(env.MODULATOR_EVENTS_DIR.trim(), 'events');
  }
  Object.assign(env, {
    PI_MODULATOR_ENGINE: 'v2', PI_MODULATOR_ROLE: 'review',
    PI_MODULATOR_NO_REVIEW: '1', PI_MODULATOR_REVIEW_DEPTH: String(reviewDepth),
    PI_MODULATOR_STATE_DIR: outsideProject(params.stateDir, 'state'),
    PI_MODULATOR_RECORDS_DIR: outsideProject(params.recordsDir, 'records'),
  });

  let verdict = null;
  let usedTool = false;
  const { launchError, code, reason, stderr, usage } = await runPiOnce(args, {
    cwd: workspacePath, env, input, signal,
    onMessage(msg) {
      if (msg?.role === 'toolResult' && msg.toolName === 'modulator_complete_review') usedTool = true;
      // After a refused completion, only a successful resubmission may pass.
      verdict = usedTool && msg?.role !== 'toolResult' ? null : parseReviewVerdict(msg);
    },
  });
  if (launchError !== undefined) {
    return { verdict: 'failed', findings: [], error: 'Failed to launch Pi review: ' + launchError };
  }
  if (signal?.aborted) return cancelled;
  const result = code === 0 && verdict ? verdict : {
    verdict: 'failed', findings: [],
    error: code === 0 ? 'Missing valid final review verdict' : `Pi review exited (${code ?? reason}) ${stderr}`,
  };
  return usage ? { ...result, usage } : result;
}

/**
 * True if the working tree differs from `baseSha` (default: HEAD), including untracked files,
 * without reading full diffs into memory or refreshing the Git index.
 */
export async function hasChange(root, { baseSha = null, signal } = {}) {
  const git = (args, { matchLine }) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const child = spawn('git', args, {
      cwd: root, signal, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    const sep = args.includes('-z') ? '\0' : '\n';
    let buf = '';
    let found = false;
    child.once('error', reject);
    child.stdout.once('error', reject);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (found) return;
      buf += chunk;
      const parts = buf.split(sep);
      buf = parts.pop() ?? '';
      if (parts.some(matchLine)) {
        found = true;
        child.kill('SIGKILL');
      }
    });
    child.once('close', (code, reason) => {
      if (signal?.aborted) return reject(signal.reason);
      if (found) return resolve(true);
      if (code === 0) return resolve(matchLine(buf));
      reject(new Error(`git ${args.includes('ls-files') ? 'ls-files' : 'diff'} failed (${code ?? reason})`));
    });
  });
  // `--quiet` reports stat-dirty identical files when `diff.autoRefreshIndex=false`; `--numstat --summary`
  // emits output only for actual content, binary, mode, or file-lifecycle changes.
  if (await git(
    ['-c', 'diff.autoRefreshIndex=false', 'diff', '--no-ext-diff', '--no-textconv', '--numstat', '--summary', baseSha ?? 'HEAD', '--'],
    { matchLine: line => line.trim().length > 0 },
  )) return true;
  return git(
    ['ls-files', '--others', '--exclude-standard', '-z'],
    { matchLine: entry => Boolean(entry && !entry.endsWith('/')) },
  );
}

/**
 * Everything the build changed since `baseSha` (default: HEAD), new files included, as one diff.
 * Reading stops as soon as there are more than `maxChars` characters, so a large generated
 * folder is never read in full. Changes nothing in the checkout, its index or its objects.
 */
export async function readChange(root, { baseSha = null, maxChars = SECOND_LOOK_MAX_CHARS, signal } = {}) {
  const flags = ['--no-ext-diff', '--no-textconv', '--no-color'];
  let left = maxChars;
  function git(args, okCodes = [0]) {
    return new Promise((resolve, reject) => {
      const child = spawn('git', args, {
        cwd: root, signal, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      });
      let text = '';
      child.once('error', reject);
      child.stdout.once('error', reject);
      child.stdout.setEncoding('utf8').on('data', chunk => {
        text += chunk;
        if (text.length <= left) return;
        child.kill('SIGKILL');
        reject(new Error('the task and the change are too large for one request'));
      });
      child.once('close', (code, reason) => {
        if (okCodes.includes(code)) resolve(text);
        else reject(new Error(`git ${args.includes('ls-files') ? 'ls-files' : 'diff'} failed (${code ?? reason})`));
      });
    });
  }
  // Without this setting, `git diff` writes refreshed file times to the index. With it, a file
  // that was only touched gets a header without a change, which is removed here.
  const tracked = (await git(['-c', 'diff.autoRefreshIndex=false', 'diff', ...flags, baseSha ?? 'HEAD', '--']))
    .replace(/^diff --git .*\n(?=diff --git |(?![^]))/gm, '');
  const parts = [tracked];
  left -= tracked.length;
  // Each new file adds its path to the diff more than once, so a list over the limit is already too much.
  const untracked = await git(['ls-files', '--others', '--exclude-standard', '-z']);
  for (const path of untracked.split('\0')) {
    if (!path || path.endsWith('/')) continue; // Another checkout inside this one.
    const diff = await git(['diff', ...flags, '--no-index', '--', '/dev/null', path], [0, 1]);
    left -= diff.length;
    parts.push(diff);
  }
  return parts.join('');
}

/**
 * The one prompt of a second look. With at least three headings in the attached spec, the model
 * names sections of it. Otherwise it names requirements from the task, which holds the user's messages.
 */
function secondLookPrompt({ spec, task, diff }) {
  const sections = specSections(spec);
  const bySection = sections.length >= 3;
  const source = bySection ? 'specification' : 'task';
  return {
    mode: bySection ? 'sections' : 'requirements',
    prompt: [
      `Below are a ${source} and an engineer's change that implements it. The change has already passed initial checks, so focus only on subtle or combined requirements that may still be broken.`,
      'You have no tools and cannot open files. Everything you need is below, so answer in this one reply.',
      ...(bySection ? [
        'Choose the 3 sections of the specification whose rules this change most likely still breaks. Read the code carefully against the rules, including exact values, error paths, and how rules combine. Do not choose a section only because it is long or important. Copy each title exactly from this list:',
        sections.map(section => `- ${section}`).join('\n'),
        'Reply with JSON only, most likely first: {"sections":[{"title":"...","rule":"the rule most likely broken","why":"what in the code may break it"}]}',
      ] : [
        'Choose the 1 to 3 requirements or behaviors in the task that this change most likely still breaks. Read the code carefully against the task, including exact values, error paths, and how requirements combine. Do not choose a requirement only because it is long or important. Quote each requirement from the task as closely as you can.',
        'Reply with JSON only, most likely first: {"requirements":[{"requirement":"...","why":"what in the code may break it"}]}',
      ]),
      `<task>\n${task}\n</task>`,
      `<change>\n${diff}\n</change>`,
      'Now reply once with the JSON described at the top, and nothing after it.',
    ].join('\n\n'),
  };
}

/**
 * Ask another model once, without tools, where a change that passed its review most likely still
 * breaks the task. Resolves to `{ message, picks }` for the builder or to `{ skipped }` with the
 * reason, both with `usage` if a request was made. Never rejects.
 */
export async function runPiSecondLook({
  root, baseSha = null, model: reference, thinking: buildThinking = null, spec = null, task = '',
  remainingMs = Infinity, signal = null, env = process.env,
}) {
  const { model, thinking } = extraCheckModel(reference, buildThinking, { workload: 'second_look', env });
  if (!task.trim()) return { skipped: 'there is no spec and no user message to compare the change with' };
  const timeoutMs = Math.floor(Math.min(SECOND_LOOK_TIMEOUT_MS, remainingMs));
  if (!(timeoutMs > 0)) return { skipped: 'the time limit was reached' };
  const timeout = AbortSignal.timeout(timeoutMs);
  const limit = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const stopped = () => signal?.aborted ? 'it was cancelled' : `it took more than ${timeoutMs} ms`;

  let request;
  try {
    limit.throwIfAborted();
    const diff = await readChange(root, { baseSha, maxChars: SECOND_LOOK_MAX_CHARS - task.length, signal: limit });
    if (!diff.trim()) return { skipped: 'there is no change to look at' };
    request = secondLookPrompt({ spec, task, diff });
  } catch (error) {
    return { skipped: limit.aborted ? stopped() : error.message };
  }

  let picks = null;
  const { launchError, code, reason, stderr, usage } = await runPiOnce([
    '--mode', 'json', '--no-session', '--no-approve', '--no-extensions', '--no-mcp', '--no-skills',
    '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-tools', '--model', model,
    ...(thinking ? ['--thinking', thinking] : []), '-p',
  ], {
    cwd: root, input: request.prompt, signal: limit,
    onMessage(message) {
      if (message?.role === 'assistant') picks = parseSecondLookPicks(message, request.mode);
    },
  });
  const spent = usage ? { usage } : {};
  if (limit.aborted) return { skipped: stopped(), ...spent };
  if (launchError !== undefined) return { skipped: `Pi did not start: ${launchError}`, ...spent };
  if (code !== 0) return { skipped: `Pi exited (${code ?? reason}) ${stderr}`.trim(), ...spent };
  if (!picks) return { skipped: `the reply named no ${request.mode}`, ...spent };
  return { model, mode: request.mode, picks, message: formatSecondLookMessage({ model, mode: request.mode, picks }), ...spent };
}
