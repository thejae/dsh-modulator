// The extra model calls of the Pi adapter. A review runs in this process as a second Pi session that
// loads only this package's extension and works in the isolated copy. It gets file inspection and a
// fixed Git query instead of an arbitrary shell. The second look runs in this process too. Only the witness
// check of dsh and Claude Code still starts `pi`, through `runPiOnce`.
import { spawn } from 'node:child_process';
import { createUsageCounter, openModelRuntime, resolveSessionModel, runInProcessSession } from './in-process-session.mjs';
import { clipFindingText, clipText, findingDetails } from './isolated-review.mjs';
import { isPathOutsideCheckout } from './observations.mjs';
import { spawnPi, stopPi } from './pi-process.mjs';
import { REVIEW_AUDIT_GUIDE } from '../../harness/review.mjs';
import {
  SECOND_LOOK_MAX_CHARS, SECOND_LOOK_TIMEOUT_MS, extractInterfaceCone, formatSecondLookMessage, parseSecondLookPicks, specSections,
} from '../../harness/second-look.mjs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolveWorkloadThinking } from '../../config/family-policy.mjs';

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
  // A parent's Git directory or index would redirect these reads to its checkout.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  env.GIT_OPTIONAL_LOCKS = '0';
  function git(...args) {
    return new Promise((resolve, reject) => {
      const child = spawn('git', args, { cwd, env, timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });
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
export function extraCheckModel(reference, buildThinking = null, { workload = null } = {}) {
  const { model, thinking } = splitThinking(reference);
  const resolved = workload
    ? resolveWorkloadThinking(model, workload, buildThinking, { explicitThinking: thinking }).thinking
    : (thinking ?? buildThinking);
  return { model, thinking: ['xhigh', 'max'].includes(resolved) ? 'high' : resolved };
}

/**
 * Run Pi once with `input` as its prompt, and pass each finished message to `onMessage`.
 * Resolves to `{ code, reason, stderr, usage }`, or to `{ launchError }`. Never rejects. The commands
 * that Pi started and left running are stopped when it exits.
 */
export function runPiOnce(args, { cwd, env, input, signal, onMessage }) {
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
    const usage = createUsageCounter();
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event?.type !== 'message_end') return;
      const msg = event.message;
      if (msg?.role === 'assistant') usage.add(msg);
      onMessage(msg);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-500); });
    child.once('error', error => {
      signal?.removeEventListener('abort', abort);
      resolve({ launchError: error.message });
    });
    child.once('exit', () => stopPi(child));
    child.once('close', (code, reason) => {
      signal?.removeEventListener('abort', abort);
      resolve({ code, reason, stderr: stderr.trim(), usage: usage.total() });
    });
  });
}

/**
 * Run an extra session with the model that `reference` names, on the model runtime of the calling
 * session. `host` has `piAgent`, the Pi package of that session, its `modelRegistry` and its
 * `currentModel`. Resolves as `runInProcessSession` does. Never rejects.
 */
async function runOnHost({ piAgent, modelRegistry, currentModel }, reference, options) {
  let runtime;
  try {
    runtime = await openModelRuntime(piAgent, modelRegistry);
    const { modelRuntime } = runtime;
    const { model, error } = resolveSessionModel({ piAgent, modelRuntime, reference, current: currentModel });
    if (error) return { error };
    return await runInProcessSession({ ...options, piAgent, modelRuntime, model });
  } catch (error) {
    return { error: error.message };
  } finally {
    await runtime?.close();
  }
}

/**
 * Review the isolated copy at `workspacePath` in a new session. `createExtension(options)` returns the
 * extension of that session, which takes its settings from `options` only. See `runOnHost` for the rest.
 *
 * After Pi finishes its own retries, restart a transiently failed review once if budget remains.
 */
export async function runPiSubsessionReview(params) {
  const { signal, piAi, maxSpendUsd, retryDelayMs = 10_000 } = params;
  const first = await reviewOnce(params);
  const { failedMessage, ...result } = first;
  if (!failedMessage || signal?.aborted || !piAi) return result;
  if (Number.isFinite(maxSpendUsd) && result.usage?.spend_usd >= maxSpendUsd) return result;
  // Pi handles context overflow separately, even when the error also matches a transient pattern.
  if (piAi.isContextOverflow(failedMessage) || !piAi.isRetryableAssistantError(failedMessage)) return result;
  const cancelled = await sleep(retryDelayMs, false, { signal }).catch(() => true);
  if (cancelled) return { ...result, verdict: 'cancelled', error: 'Isolated review cancelled' };
  const { failedMessage: _, ...second } = await reviewOnce({
    ...params, onUsage: usage => params.onUsage?.(addUsage(result.usage, usage)),
  });
  const usage = addUsage(result.usage, second.usage);
  return usage ? { ...second, usage } : second;
}

/** The usage of both. A price that one of them does not know makes the total unknown. */
function addUsage(a, b) {
  if (!a || !b) return a ?? b;
  return Object.fromEntries(Object.keys(a).map(key => [key, a[key] === null || b[key] === null ? null : a[key] + b[key]]));
}

async function reviewOnce(params) {
  const { signal, workspacePath, model, thinking, reviewDepth, task, reviewBrief, prompt } = params;
  const cancelled = { verdict: 'cancelled', findings: [], error: 'Isolated review cancelled' };
  if (signal?.aborted) return cancelled;
  if (!model || model === 'unknown-model') {
    return { verdict: 'failed', findings: [], error: 'Missing builder model' };
  }
  const request = prompt === '[unavailable]' ? null : prompt; // The shipped rule without a build report.
  const input = [
    'Review the changes in this isolated workspace. Use modulator_review_diff for status and diff, then inspect files and callers.',
    task && 'Judge whether the change does what the user asked, given below, and what it breaks. Do not ask for a change that contradicts it.',
    REVIEW_AUDIT_GUIDE,
    'Submit modulator_complete_review or return only JSON with verdict (pass or needs-fix), findings (array), and summary.',
    params.omittedLinks?.length &&
      `These untracked links lead outside the project or to a missing target, so this copy leaves them out: ${params.omittedLinks.map(path => JSON.stringify(path)).join(', ')}`,
    task, reviewBrief, request !== reviewBrief ? request : null,
  ].filter(Boolean).join('\n\n');
  // The reviewer's settings. The builder shares this process, so process.env stays as it is.
  // A parent's Git directory or index would redirect probes to its checkout, and a study
  // variable would make the review a part of the study.
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !key.startsWith('GIT_') && !key.startsWith('PI_MODULATOR_')));
  Object.assign(env, {
    MODULATOR_ROLE: 'review', MODULATOR_MODE: 'active', MODULATOR_REVIEW_DEPTH: String(reviewDepth),
    // It does not read the user config again, because the check that this file is outside the
    // project would look at the copy instead. What the build read from it is passed below.
    MODULATOR_USER_CONFIG: '',
  });
  // The reviewer checks these folders against its copy, so it would accept one
  // inside the project and change the project under review. Such a folder moves
  // next to the copy, which is deleted after the review.
  const outsideProject = (dir, name) =>
    isPathOutsideCheckout(dir, params.projectRoot) ? dir : join(params.containerPath, name);
  const options = {
    env,
    noReview: true,
    // Rules the user turned off stay off in the review.
    disabledRules: params.disabledRules ?? [],
    modelProfiles: params.modelProfiles ?? [],
    stateDir: outsideProject(params.stateDir, 'state'),
    recordsDir: outsideProject(params.recordsDir, 'records'),
    eventsDir: params.eventsDir ? outsideProject(params.eventsDir, 'events') : null,
  };

  let verdict = null;
  let usedTool = false;
  const { error, usage, failedMessage } = await runOnHost(params, model, {
    cwd: workspacePath, thinking, tools: REVIEW_TOOLS, extensionFactories: [params.createExtension(options)],
    input, signal, onUsage: params.onUsage,
    onMessage(msg) {
      // A failed request is not a reply, so it does not take back an accepted verdict.
      if (verdict && msg?.role === 'assistant' && ['error', 'aborted'].includes(msg.stopReason)) return;
      if (msg?.role === 'toolResult' && msg.toolName === 'modulator_complete_review') usedTool = true;
      // After a refused completion, only a successful resubmission may pass.
      verdict = usedTool && msg?.role !== 'toolResult' ? null : parseReviewVerdict(msg);
    },
  });
  if (signal?.aborted) return usage ? { ...cancelled, usage } : cancelled;
  const result = verdict ?? {
    verdict: 'failed', findings: [],
    error: error ? `Pi review failed: ${error}` : 'Missing valid final review verdict',
    ...(failedMessage && { failedMessage }),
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
function secondLookPrompt({ spec, task, diff, interfaceCone = '' }) {
  const sections = specSections(spec);
  const bySection = sections.length >= 3;
  const source = bySection ? 'specification' : 'task';
  const cone = typeof interfaceCone === 'string' ? interfaceCone.trim() : '';
  const coneNote = cone
    ? ' A deterministic 1-hop `<interface_cone>` slice of untouched callers and imported helpers is included after `<change>`; audit `<change>` against both the rules and those caller/dependency contracts.'
    : '';
  return {
    mode: bySection ? 'sections' : 'requirements',
    prompt: [
      `Below are a ${source} and an engineer's change that implements it. The change has already passed initial checks, so focus only on subtle or combined requirements that may still be broken.${coneNote}`,
      'You have no tools and cannot open files. Everything you need is below, so answer in this one reply.',
      ...(bySection ? [
        'Choose 0 to 3 sections of the specification whose rules this change clearly still breaks. Read the code carefully against the rules, including exact values, error paths, caller/dependency contracts, and how rules combine. Do not choose a section only because it is long or important. If no rule violation is evidenced by the code below, abstain with {"sections":[]} rather than guessing. Copy each title exactly from this list:',
        sections.map(section => `- ${section}`).join('\n'),
        'Reply with JSON only, most likely first: {"sections":[{"title":"...","rule":"the rule most likely broken","why":"what in the code may break it"}]} or {"sections":[]}',
      ] : [
        'Choose 0 to 3 requirements or behaviors in the task that this change clearly still breaks. Read the code carefully against the task, including exact values, error paths, caller/dependency contracts, and how requirements combine. Do not choose a requirement only because it is long or important. If no requirement violation is evidenced by the code below, abstain with {"requirements":[]} rather than guessing. Quote each requirement from the task as closely as you can.',
        'Reply with JSON only, most likely first: {"requirements":[{"requirement":"...","why":"what in the code may break it"}]} or {"requirements":[]}',
      ]),
      `<task>\n${task}\n</task>`,
      `<change>\n${diff}\n</change>`,
      cone ? `<interface_cone>\n${cone}\n</interface_cone>` : '',
      'Now reply once with the JSON described at the top, and nothing after it.',
    ].filter(Boolean).join('\n\n'),
  };
}

/**
 * Ask another model once, without tools, where a change that passed its review most likely still
 * breaks the task. Resolves to `{ message, picks }` for the builder or to `{ skipped }` with the
 * reason, both with `usage` if a request was made. Never rejects. See `runOnHost` for `host`.
 */
export async function runPiSecondLook({
  root, baseSha = null, model: reference, thinking: buildThinking = null, spec = null, task = '',
  remainingMs = Infinity, signal = null, disabledRules = [], ...host
}) {
  const { model, thinking } = extraCheckModel(reference, buildThinking, { workload: 'second_look' });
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
    const interfaceCone = extractInterfaceCone(root, diff, { disabledRules });
    request = secondLookPrompt({ spec, task, diff, interfaceCone });
  } catch (error) {
    return { skipped: limit.aborted ? stopped() : error.message };
  }

  let picks = null;
  // A session without tools keeps Pi's system prompt and retries a failed request.
  const { error, usage } = await runOnHost(host, model, {
    cwd: root, thinking, tools: [], input: request.prompt, signal: limit,
    onMessage(message) {
      if (message?.role === 'assistant') picks = parseSecondLookPicks(message, request.mode);
    },
  });
  const spent = usage ? { usage } : {};
  if (limit.aborted) return { skipped: stopped(), ...spent };
  if (picks === null && error) return { skipped: `the request failed: ${error}`, ...spent };
  if (picks === null) return { skipped: `the reply named no ${request.mode}`, ...spent };
  if (picks.length === 0) return { model, mode: request.mode, picks: [], abstained: true, ...spent };
  return { model, mode: request.mode, picks, message: formatSecondLookMessage({ model, mode: request.mode, picks }), ...spent };
}
