// A model, its tools and Modulator. The loop takes one task, accepts no input
// while it runs, and ends with a typed outcome.
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isPathOutsideCheckout } from '../adapters/pi/index.mjs';
import { listFindings } from '../adapters/pi/isolated-review.mjs';
import { resolveInsideCheckout } from '../adapters/pi/observations.mjs';
import { reviewFinishFields } from '../adapters/pi/spawn-review.mjs';
import { BASH_TOOL, killGroups, runBash } from './bash.mjs';
import { hangupStopsRun } from '../hangup.mjs';
import { startModulator } from './modulator.mjs';
import { SESSION_VERSION } from './saved-session.mjs';

const MAX_REFUSED_FINISHES = 8;

// Modulator accepts a check only when its own exit code is visible.
const CHECK_HINT = 'A check counts only when its exit code is the command\'s: run it alone or join checks with `&&`, without `;` or pipes.';

const ROLE_PROMPT = {
  build: `Implement the spec you are given. Leave your changes uncommitted in the working tree; they are compared with the starting commit. When the work is done and checked, reply with a short report: what changed, which checks you ran and their results, and anything incomplete.`,
  review: `Review the uncommitted change in this disposable copy: \`git status --short\` and \`git diff HEAD\`. Judge whether it does what was asked and what it breaks. Read the surrounding code and run what you need to confirm a finding. Do not fix anything. Reply at the end with only this JSON:
{"verdict": "pass" | "needs-fix", "summary": "...", "findings": [{"severity": "blocking" | "minor" | "advisory", "summary": "...", "file": "...", "line": 1, "evidence": "...", "harm": "...", "correction": "..."}]}
Give the code or command output that shows the problem as "evidence", what goes wrong for a user or caller as "harm", and the smallest fix as "correction". Leave out what you do not know.
Use "needs-fix" when there is at least one blocking finding.`,
};

function systemPrompt({ role, cwd, transcriptPath, startText, fileTools }) {
  const names = fileTools.map(tool => tool.declaration.name);
  return [
    `You are working alone in ${cwd}. Nobody will answer questions or approve steps, so decide and continue.`,
    `${names.length ? `Your tools are bash, ${names.join(', ')}. Use ${names.join(', ')} for files in that directory and bash for anything else.` : 'Your only tool is bash.'} Each command starts in a fresh shell in that directory. Set timeout_s for slow commands, and redirect the output of anything you leave running in the background. Exit codes are reported for you. ${CHECK_HINT}`,
    `This conversation is stored in ${transcriptPath} and re-read after your commands run. You may edit it${names.length ? ' with bash' : ''} to shorten or remove old content you no longer need. Keep it a valid JSON array and keep every tool call paired with its result. The status line after each result shows the context size, cost and time used.`,
    `A reply without a tool call ends the task.`,
    ROLE_PROMPT[role],
    startText,
  ].filter(Boolean).join('\n\n');
}

/** Explain why an edited transcript cannot be sent, or return null when it can. */
export function transcriptProblem(messages, pendingCallIds = []) {
  if (!Array.isArray(messages) || messages[0]?.role !== 'user') return 'it must be an array that starts with a user message';
  let open = new Set();
  for (const message of messages) {
    const blocks = Array.isArray(message?.content);
    if (message?.role === 'toolResult') {
      if (!blocks || !open.delete(message.toolCallId)) return 'a tool result has no matching tool call';
      continue;
    }
    if (open.size) return 'a tool call has no result';
    if (message?.role === 'assistant' && blocks) {
      open = new Set(message.content.filter(block => block?.type === 'toolCall').map(block => block.id));
    } else if (message?.role !== 'user' || !(blocks || typeof message.content === 'string')) {
      return 'a message has an unknown role or no content';
    }
  }
  return open.size === pendingCallIds.length && pendingCallIds.every(id => open.has(id))
    ? null : 'the latest assistant message must stay last';
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, detached: !hangupStopsRun, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
}

// The builder has no completion tool here, so it rejects findings in its reply.
function splitReport(report) {
  const rejections = [];
  const brief = report.replace(/^[ \t*-]*Rejected (\d+)( evidence)?[ \t*-]*:(.*)$/gim, (_, finding, factual, text) => {
    rejections.push({ finding: Number(finding), [factual ? 'evidence' : 'requirement']: text.trim() });
    return '';
  });
  return { brief: brief.trim().slice(0, 4000), rejections };
}

const textOf = message => message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim();

/**
 * Run one build or review.
 *
 * `complete(context, { signal, sessionId })` returns a Pi AssistantMessage.
 * `retry(request, signal)` applies the model's retry policy to individual requests.
 * `reviewer` is the `{ complete, retry, model, contextWindow }` used for self-reviews.
 * `createFileTools(cwd)` adds Pi's file tools to bash. A review gets only `read`, as in Pi.
 * `spend` is shared with self-reviews, so one limit covers the whole run.
 * `saved` is a session from `readSession` to continue instead of starting `task`.
 * `maxTurns` stops the run after that many new turns. Self-review turns do not count.
 */
export async function runSession({
  role, task, cwd, repoPath = cwd, complete, model, contextWindow = null, mode = 'active', stacks = [],
  retry = request => request(), reviewer = { complete, retry, model, contextWindow }, createFileTools = null,
  stateDir, runDir, signal, spend, startedAt = Date.now(), minutes, reviewDepth = 0, onWarning = () => {},
  saved = null, maxTurns = Infinity,
}) {
  if (saved) ({ task } = saved);
  if (!isPathOutsideCheckout(runDir, cwd)) throw new Error(`Run directory must be outside the checkout: ${runDir}`);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const sessionId = `${role}-${basename(runDir)}`;
  const transcriptPath = join(runDir, 'transcript.json');
  // Pi's `--mode json` events, so tools that read Pi transcripts read these too.
  // Only `modulator`, `harness_start` and `harness_end` are not Pi events.
  const log = event => appendFileSync(join(runDir, 'events.jsonl'), JSON.stringify(event) + '\n', { mode: 0o600 });
  const logMessage = message => log({ type: 'message_end', message });
  const now = () => new Date().toISOString();
  const baseSha = role === 'build' ? git(cwd, 'rev-parse', 'HEAD') : null;
  if (saved && saved.startCommit !== baseSha) throw new Error('The saved starting commit does not match HEAD.');
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };
  const groups = new Set();
  const fileTools = createFileTools?.(cwd).filter(tool => role === 'build' || tool.declaration.name === 'read') ?? [];
  let reviews = 0;

  async function reviewRunner({ workspacePath, signal: reviewSignal, reviewDepth: depth, reviewBrief }) {
    const result = await runSession({
      role: 'review', cwd: workspacePath, repoPath, ...reviewer, mode, stacks, stateDir, spend,
      startedAt, minutes, onWarning, createFileTools, signal: reviewSignal, reviewDepth: depth,
      runDir: join(runDir, `review-${++reviews}`),
      task: [task, reviewBrief && `The builder's own report, not verified:\n\n${reviewBrief}`].filter(Boolean).join('\n\n'),
    });
    const decided = result.outcome === 'pass' || result.outcome === 'needs-fix';
    return {
      verdict: decided ? result.outcome : 'failed', findings: result.findings ?? [], summary: result.report,
      ...(decided ? {} : { error: result.reason ?? result.outcome }), usage: result.usage,
    };
  }

  log({ type: 'session', version: 3, id: sessionId, timestamp: now(), cwd });
  const { controller, startText, openGates, reviewRequired, parentLimits, events, unrestoredChecks, lastReview: restoredReview } = await startModulator({
    role, mode, cwd, repoPath, stacks, stateDir, scratchDir: join(runDir, 'scratch'), model, sessionId, reviewDepth, reviewRunner, onWarning,
    fileTools: fileTools.length > 0, saved,
    onDelivery: (event, actions, outcomes) => log({ type: 'modulator', timestamp: now(), event: event.type, actions, outcomes }),
  });
  if (parentLimits.max_spend_usd != null) spend.limit = Math.min(spend.limit, parentLimits.max_spend_usd);
  if (parentLimits.max_elapsed_ms != null && parentLimits.max_elapsed_ms < minutes * 60_000) {
    minutes = parentLimits.max_elapsed_ms / 60_000;
    const remaining = Math.max(0, parentLimits.max_elapsed_ms - (Date.now() - startedAt));
    signal = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
  }
  const system = systemPrompt({ role, cwd, transcriptPath, startText, fileTools });
  let messages = saved?.messages ?? [{ role: 'user', content: task, timestamp: Date.now() }];
  const earlierTurns = saved?.turns ?? 0;
  let turn = earlierTurns;
  const withFindings = review => review?.verdict === 'needs-fix' ? { ...review, findings: listFindings(review) } : review;
  // Only an active run gates on a review.
  let lastReview = mode === 'active' ? withFindings(restoredReview) : null;
  let refused = 0;
  let context = 0;
  let report = '';
  log({ type: 'harness_start', timestamp: now(), run: { role, model, mode, baseSha, system, ...(saved && { earlierTurns }) } });
  log({ type: 'agent_start' });
  if (!saved) logMessage(messages[0]);

  function save() {
    const text = JSON.stringify(messages, null, 1);
    writeFileSync(transcriptPath, text, { mode: 0o600 });
    return text;
  }

  /** Save what `modulator-harness continue` needs. */
  function saveSession(outcome) {
    // A stopped run can end with a reply that nothing answered. The model can repeat it.
    const unanswered = messages.at(-1).role === 'assistant' && !['finished', 'blocked'].includes(outcome);
    const complete = unanswered ? messages.slice(0, -1) : messages;
    writeFileSync(join(runDir, 'session.json'), JSON.stringify({
      version: SESSION_VERSION, startCommit: baseSha, task, messages: complete, ...(events && { events }),
    }), { mode: 0o600 });
  }

  function say(text) {
    messages.push({ role: 'user', content: text, timestamp: Date.now() });
    logMessage(messages.at(-1));
  }

  async function end(outcome, { reason = null, ...rest } = {}) {
    if (outcome === 'out-of-budget' || outcome === 'cancelled') {
      await controller.onCancelOrTimeout({ kind: outcome === 'cancelled' ? 'cancelled' : 'timeout', reason });
    }
    save();
    if (role === 'build') saveSession(outcome);
    const result = {
      outcome, reason, report, turns: turn - earlierTurns, usage, ...(saved && { unrestored_checks: unrestoredChecks }), ...rest,
    };
    log({ type: 'agent_settled', aborted: signal.aborted });
    log({ type: 'harness_end', timestamp: now(), result });
    return result;
  }

  // Pi's tools report failure by throwing, and Pi shows the model the message.
  async function runFileCall(tool, call) {
    const failed = error => ({ content: [{ type: 'text', text: error.message }], isError: true });
    let input;
    try {
      input = tool.parse(call);
    } catch (error) {
      return failed(error);
    }
    const event = { toolCallId: call.id, toolName: call.name, input };
    const block = await controller.onToolCall(event);
    if (block?.block) return failed({ message: block.reason });
    let result;
    try {
      // Opening a pipe or a device can wait forever, past the time limit.
      const { absPath } = resolveInsideCheckout(cwd, input.path);
      const stat = absPath && statSync(absPath, { throwIfNoEntry: false });
      // Pi may substitute a similar filename for a missing read path.
      // Only let it open the file we checked here.
      if (call.name === 'read' && !stat) throw new Error(`File not found: ${input.path}`);
      if (stat && !stat.isFile() && !stat.isDirectory()) throw new Error(`${input.path} is not a regular file. Use bash.`);
      const { content, details, isError = false } = await tool.execute(call.id, input, signal);
      result = { content, details, isError };
    } catch (error) {
      result = failed(error);
    }
    return { ...result, ...await controller.onToolResult({ ...event, ...result }) };
  }

  async function runCall(call, truncatedReply) {
    const reject = text => ({ content: [{ type: 'text', text }], isError: true });
    if (truncatedReply) return reject('Your reply was cut off, so this command was not run. Send it again in smaller parts.');
    const fileTool = fileTools.find(tool => tool.declaration.name === call.name);
    if (fileTool) return runFileCall(fileTool, call);
    const input = { ...call.arguments };
    if (call.name !== 'bash' || typeof input.command !== 'string' || !input.command.trim()) {
      return reject('Not run. Call bash with a non-empty "command" string.');
    }
    const event = { toolCallId: call.id, toolName: 'bash', input };
    const block = await controller.onToolCall(event);
    if (block?.block) return reject(block.reason);
    const timeoutS = Number.isFinite(input.timeout_s) ? Math.min(86400, Math.max(1, input.timeout_s)) : 120;
    const run = await runBash({ command: input.command, timeoutS, cwd, signal, groups });
    const isError = run.exitCode !== 0;
    const content = [{ type: 'text', text: run.text }];
    const changed = await controller.onToolResult({
      ...event, content, isError, exitCode: run.exitCode, timedOut: run.timedOut, cancelled: run.cancelled,
      details: { truncation: { truncated: run.truncated } },
    });
    // Added last so rules see only what the command printed.
    return {
      content: [...(changed?.content ?? content), ...(isError ? [] : [{ type: 'text', text: 'Exit code 0' }])],
      isError, details: { exitCode: run.exitCode },
    };
  }

  async function runCalls(reply, calls) {
    const written = save();
    const results = [];
    const logTurn = () => {
      results.forEach(logMessage);
      log({ type: 'turn_end', message: reply, toolResults: results });
    };
    for (const call of calls) {
      const result = await runCall(call, reply.stopReason === 'length');
      results.push({ role: 'toolResult', toolCallId: call.id, toolName: call.name, ...result, timestamp: Date.now() });
      if (signal.aborted) return logTurn();
    }
    let note = '';
    try {
      const text = readFileSync(transcriptPath, 'utf8');
      if (text !== written) {
        const edited = JSON.parse(text);
        const problem = transcriptProblem(edited, calls.map(call => call.id));
        if (problem) throw new Error(problem);
        messages = edited;
        note = ' | transcript edit applied';
      }
    } catch (error) {
      note = ` | transcript edit ignored: ${error.message}`;
    }
    const elapsed = Math.floor((Date.now() - startedAt) / 60000);
    results.at(-1).content.push({
      type: 'text',
      text: `[harness] turn ${turn} | context ${context}${contextWindow ? ` of ${contextWindow}` : ''} tokens | $${spend.usd.toFixed(2)} of $${spend.limit.toFixed(2)} | ${elapsed} of ${minutes} min${note}`,
    });
    messages.push(...results);
    logTurn();
  }

  /** Return a final result, or null after telling the model why it is not finished. */
  async function tryFinish(reply) {
    report = textOf(reply);
    const refuse = text => {
      if (++refused >= MAX_REFUSED_FINISHES) return end('blocked', { reason: text, findings: lastReview?.findings });
      say(text);
      return null;
    };
    if (reply.stopReason === 'length') return refuse('Your reply was cut off. Continue.');

    if (role === 'review') {
      const review = reviewFinishFields(reply, sessionId);
      if (!review) return refuse('Reply with only the JSON verdict described in your instructions.');
      const attempt = await controller.onFinishAttempt({ finish_kind: 'review_verdict', signal, ...review });
      if (attempt.refused) return refuse(attempt.reason);
      report = review.review_result.summary;
      return end(review.verdict, { findings: review.review_result.findings });
    }

    // A commit would leave Modulator and the reviewer with an empty diff.
    if (git(cwd, 'rev-parse', 'HEAD') !== baseSha) {
      return refuse(`HEAD moved from the starting commit. Run \`git reset --soft ${baseSha}\` so your changes are uncommitted, then finish.`);
    }
    if (!git(cwd, 'status', '--porcelain')) return end('blocked', { reason: 'The model finished without changing anything.' });

    const { brief, rejections } = splitReport(report);
    const attempt = await controller.onFinishAttempt({
      finish_kind: 'stop', signal, review_brief: brief,
      rejected_findings: rejections, requirements: task,
    });
    if (attempt.reviewResult) {
      const review = attempt.reviewResult;
      lastReview = withFindings(review);
    }
    if (signal.aborted) return null;
    if (attempt.refused) {
      if (spend.usd >= spend.limit) return null;
      if (attempt.reviewBlocked || (attempt.reviewResult && !['pass', 'needs-fix'].includes(attempt.reviewResult.verdict))) {
        return end('blocked', { reason: `Self-review did not complete: ${attempt.reviewResult?.error ?? attempt.reason}` });
      }
      if (attempt.stopped) return end('blocked', { reason: attempt.reason, findings: lastReview.findings });
      return refuse(attempt.ruleIds?.length ? `${attempt.reason}\n${CHECK_HINT}` : attempt.reason);
    }
    const skipped = attempt.reviewSkipReason ? ` Self-review skipped: ${attempt.reviewSkipReason}.` : '';
    const gates = openGates();
    if (gates.length) {
      return end('blocked', { reason: `Finish checks still open: ${gates.join(', ')}.${skipped}`, findings: lastReview?.findings });
    }
    // Rejecting every open finding settles the review only for the code it covered.
    if (attempt.rejectedFindings?.length && !attempt.changedSinceReview) {
      return end('finished', { reviewed: false, findings: lastReview.findings, rejected_findings: attempt.rejectedFindings });
    }
    if (lastReview && lastReview.verdict !== 'pass') {
      return end('blocked', { reason: `The last self-review asked for fixes and no later review passed.${skipped}`, findings: lastReview.findings });
    }
    if (reviewRequired && !attempt.reviewResult && !attempt.alreadyReviewed) {
      return end('blocked', { reason: `The current changes did not receive the required self-review.${skipped}` });
    }
    const reviewed = lastReview?.verdict === 'pass' && Boolean(attempt.reviewResult || attempt.alreadyReviewed);
    return end('finished', { reviewed, findings: lastReview?.findings ?? [] });
  }

  // Pi returns only the last response. Charge and record each provider attempt
  // here so a paid transient failure counts before the next request.
  async function request() {
    signal.throwIfAborted();
    if (spend.usd >= spend.limit) throw new Error('Spending limit reached before retry.');
    const reply = await complete({ systemPrompt: system, messages, tools: [BASH_TOOL, ...fileTools.map(tool => tool.declaration)] }, { signal, sessionId });
    logMessage(reply);
    controller.onMessageEnd({ message: reply });
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) usage[key] += reply.usage?.[key] ?? 0;
    const cost = reply.usage?.cost?.total ?? 0;
    usage.cost.total += cost;
    spend.usd += cost;
    return reply;
  }

  try {
    for (;;) {
      if (signal.aborted && signal.reason?.name !== 'TimeoutError') {
        return await end('cancelled', { reason: 'The run was cancelled.' });
      }
      if (signal.aborted || Date.now() - startedAt >= minutes * 60_000) {
        return await end('out-of-budget', { reason: `Time limit of ${minutes} minutes reached.` });
      }
      if (spend.usd >= spend.limit) return await end('out-of-budget', { reason: `Spending limit of $${spend.limit.toFixed(2)} reached.` });
      if (turn - earlierTurns >= maxTurns) return await end('turn-limit', { reason: `Turn limit reached. New turns: ${maxTurns}.` });

      turn += 1;
      log({ type: 'turn_start' });
      await controller.onTurnStart();
      let reply;
      try {
        reply = await retry(request, signal);
      } catch (error) {
        if (signal.aborted || spend.usd >= spend.limit) continue;
        return await end('error', { reason: error?.message ?? String(error) });
      }
      context = ['input', 'output', 'cacheRead', 'cacheWrite'].reduce((sum, key) => sum + (reply.usage?.[key] ?? 0), 0);
      if (signal.aborted) continue;
      if (reply.stopReason === 'error' || reply.stopReason === 'aborted') {
        return await end('error', { reason: reply.errorMessage ?? 'The model request failed.' });
      }

      messages.push(reply);
      const calls = reply.content.filter(block => block.type === 'toolCall');
      if (calls.length) await runCalls(reply, calls);
      else {
        log({ type: 'turn_end', message: reply, toolResults: [] });
        const result = await tryFinish(reply);
        if (result) return result;
      }
      controller.onTurnEnd();
    }
  } finally {
    killGroups(groups);
  }
}
