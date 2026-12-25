// Run only this package's extension in the isolated copy. The child gets
// file inspection and a fixed Git query instead of an arbitrary shell.
import { spawn } from 'node:child_process';
import { clipFindingText, clipText, findingDetails } from './isolated-review.mjs';
import { isPathOutsideCheckout } from './observations.mjs';
import { spawnPi, stopPi } from './pi-process.mjs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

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

function parseFinalMessage(message) {
  if (message.stopReason !== 'stop' || !Array.isArray(message.content) ||
      message.content.some(b => b?.type === 'toolCall')) return null;
  const text = message.content.filter(b => b?.type === 'text').map(b => b.text).join('\n').trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  try {
    return JSON.parse(fence?.[1] ?? text);
  } catch {
    return null;
  }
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

export function runPiSubsessionReview(params) {
  const { signal, workspacePath, model, thinking, reviewDepth, task, reviewBrief, prompt } = params;
  const cancelled = { verdict: 'cancelled', findings: [], error: 'Isolated review cancelled' };
  if (signal?.aborted) return Promise.resolve(cancelled);
  if (!model || model === 'unknown-model') {
    return Promise.resolve({ verdict: 'failed', findings: [], error: 'Missing builder model' });
  }
  const args = [
    '--mode', 'json', '--no-session', '--no-approve', '--no-extensions', '-e', extension,
    '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
    '--tools', REVIEW_TOOLS.join(','), '--modulator-role', 'review', '--modulator-no-review',
    '--modulator-mode', 'active', '--model', model,
    ...(thinking ? ['--thinking', thinking] : []), '-p',
  ];
  const input = [
    'Review the changes in this isolated workspace. Use modulator_review_diff for status and diff, then inspect files and callers.',
    task && 'Judge whether the change does what the user asked, given below, and what it breaks. Do not ask for a change that contradicts it.',
    'Submit modulator_complete_review or return only JSON with verdict (pass or needs-fix), findings (array), and summary.',
    params.omittedLinks?.length &&
      `These untracked links lead outside the project or to a missing target, so this copy leaves them out: ${params.omittedLinks.map(path => JSON.stringify(path)).join(', ')}`,
    task, reviewBrief, prompt !== reviewBrief ? prompt : null,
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

  return new Promise(resolve => {
    let child;
    try {
      child = spawnPi('pi', args, {
        cwd: workspacePath, env, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      return resolve({ verdict: 'failed', findings: [], error: 'Failed to launch Pi review: ' + error.message });
    }
    // Pi reads its prompt from stdin. A spec can exceed the argument size limit,
    // and the reviewer cannot read files outside its copy.
    child.stdin.on('error', () => {}); // An early exit is reported on close.
    child.stdin.end(input);
    const abort = () => stopPi(child);
    signal?.addEventListener('abort', abort, { once: true });
    let stderr = '';
    let verdict = null;
    let usedTool = false;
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
      if (msg?.role === 'toolResult' && msg.toolName === 'modulator_complete_review') usedTool = true;
      // After a refused completion, only a successful resubmission may pass.
      verdict = usedTool && msg?.role !== 'toolResult' ? null : parseReviewVerdict(msg);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-500); });
    child.once('error', err => {
      signal?.removeEventListener('abort', abort);
      resolve({ verdict: 'failed', findings: [], error: 'Failed to launch Pi review: ' + err.message });
    });
    child.once('close', (code, reason) => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) return resolve(cancelled);
      const result = code === 0 && verdict ? verdict : {
        verdict: 'failed', findings: [],
        error: code === 0 ? 'Missing valid final review verdict' : `Pi review exited (${code ?? reason}) ${stderr.trim()}`,
      };
      resolve(usage ? { ...result, usage } : result);
    });
  });
}
