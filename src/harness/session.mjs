// A model, its tools and Modulator. The loop takes one task, accepts no input
// while it runs, and ends with a typed outcome.
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isPathOutsideCheckout } from '../adapters/pi/index.mjs';
import { listFindings } from '../adapters/pi/isolated-review.mjs';
import { captureGitObservation, isGitDiffCommand, resolveInsideCheckout } from '../adapters/pi/observations.mjs';
import { reviewFinishFields } from '../adapters/pi/spawn-review.mjs';
import { BASH_TOOL, killGroups, runBash } from './bash.mjs';
import { hangupStopsRun } from '../hangup.mjs';
import { buildProtocol } from './behavior-protocol.mjs';
import { changedFiles, compact, compactAt, estimateTokens, isTooLong, noteRequest, restoreLedger, savedLedger, worktreeHunks } from './compaction.mjs';
import { REMINDER_MESSAGE_TYPE } from '../adapters/pi/pi-hooks.mjs';
import { startModulator } from './modulator.mjs';
import { REVIEW_PROMPT, splitReport } from './review.mjs';
import { reminderKey, secondLookAbstention, SESSION_VERSION } from './saved-session.mjs';
import { SECOND_LOOK_MARK, runSecondLook } from './second-look.mjs';
import { WITNESS_REPAIR_MS, createWitnessCheck } from './witness.mjs';

const MAX_REFUSED_FINISHES = 8;

// Modulator accepts a check only when its own exit code is visible.
const CHECK_HINT = 'A check counts only when its exit code is the command\'s: run it alone or join checks with `&&`, without `;` or pipes.';

const ROLE_PROMPT = {
  build: `Implement the spec you are given. Leave your changes uncommitted in the working tree; they are compared with the starting commit. When the work is done and checked, reply with a short report: what changed, which checks you ran and their results, and anything incomplete.`,
  review: REVIEW_PROMPT,
};

function systemPrompt({ role, cwd, transcriptPath, startText, fileTools, protocol }) {
  const names = fileTools.map(tool => tool.declaration.name);
  return [
    `You are working alone in ${cwd}. Nobody will answer questions or approve steps, so decide and continue.`,
    `${names.length ? `Your tools are bash, ${names.join(', ')}. Use ${names.join(', ')} for files in that directory and bash for anything else.` : 'Your only tool is bash.'} Each command starts in a fresh shell in that directory. Set timeout_s for slow commands, and redirect the output of anything you leave running in the background. Exit codes are reported for you. ${CHECK_HINT}`,
    `This conversation is stored in ${transcriptPath} and re-read after your commands run. You may edit it${names.length ? ' with bash' : ''} to shorten or remove old content you no longer need. Keep it a valid JSON array and keep every tool call paired with its result. The status line after each result shows the context size, cost and time used.`,
    protocol?.planning ? `After the plan is accepted, a reply without a tool call ends the task.` : `A reply without a tool call ends the task.`,
    ROLE_PROMPT[role],
    protocol?.instructions,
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

const textOf = message => message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim();

/**
 * Run one build or review.
 *
 * `complete(context, { signal, sessionId })` returns a Pi AssistantMessage.
 * `retry(request, signal)` applies the model's retry policy to individual requests.
 * `repairComplete` uses the build model at the repair level after a rejected review.
 * `reviewer` is the `{ complete, retry, model, contextWindow }` used for self-reviews.
 * `createFileTools(cwd)` adds Pi's file tools to bash. A review gets only `read`, as in Pi.
 * `spend` is shared with self-reviews, so one limit covers the whole run.
 * `saved` is a session from `readSession` to continue instead of starting `task`.
 * `maxTurns` stops the run after that many new turns. Self-review turns do not count.
 * `secondLook` is the `{ complete, retry, model, thinking }` for one tool-less check by
 * another model after the self-review passes. Its cost counts toward `spend`.
 * `witness` is `{ models, replacesReview, timeoutMs }` for an executable check by one or two other
 * models after the finish gates pass. With `replacesReview` an active build has no self-review.
 * `timeoutMs` limits one search and has a default.
 * `opinions` names opinion packs. `disabledRules` adds to the project's. `useUserConfig` applies the
 * model profiles that the user config names.
 */
export async function runSession({
  role, task, cwd, repoPath = cwd, complete, repairComplete = complete, model, contextWindow = null, mode = 'active', stacks = [],
  retry = request => request(), reviewer = { complete, retry, model, contextWindow }, createFileTools = null,
  stateDir, runDir, signal, spend, startedAt = Date.now(), minutes, reviewDepth = 0, onWarning = () => {},
  saved = null, maxTurns = Infinity, protocol: enableProtocol = false, secondLook = null, witness = null,
  opinions = [], disabledRules = [], useUserConfig = false,
}) {
  if (saved) ({ task } = saved);
  if (!isPathOutsideCheckout(runDir, cwd)) throw new Error(`Run directory must be outside the checkout: ${runDir}`);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const sessionId = `${role}-${basename(runDir)}`;
  const transcriptPath = join(runDir, 'transcript.json');
  // Pi's `--mode json` events, so tools that read Pi transcripts read these too.
  // Only `modulator`, `compaction`, `second_look`, `witness`, `harness_start` and `harness_end` are not Pi events.
  const log = event => appendFileSync(join(runDir, 'events.jsonl'), JSON.stringify(event) + '\n', { mode: 0o600 });
  const logMessage = message => log({ type: 'message_end', message });
  const now = () => new Date().toISOString();
  const baseSha = role === 'build' ? git(cwd, 'rev-parse', 'HEAD') : null;
  if (saved && saved.startCommit !== baseSha) throw new Error('The saved starting commit does not match HEAD.');
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };
  const groups = new Set();
  const fileTools = createFileTools?.(cwd).filter(tool => role === 'build' || tool.declaration.name === 'read') ?? [];
  let reviews = 0;
  let secondLookRecord = null;
  if (role !== 'build') witness = null;
  const reviewReplaced = mode === 'active' && Boolean(witness?.replacesReview);
  let settled = null; // The accepted finish that a second look or witness reopened.
  let secondLookAbstainedAt = saved?.secondLookAbstainedAt;
  const earlierSecondLook = secondLookAbstainedAt != null || saved?.messages.some(({ role: from, content }) => from === 'user' &&
    // Shortening the conversation makes it one of several blocks.
    [content].flat().some(block => (block.text ?? block).startsWith?.(SECOND_LOOK_MARK)));

  async function reviewRunner({ workspacePath, signal: reviewSignal, reviewDepth: depth, reviewBrief }) {
    const result = await runSession({
      role: 'review', cwd: workspacePath, repoPath, ...reviewer, mode, stacks, opinions, disabledRules, useUserConfig, stateDir, spend,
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

  const reminderCalls = { ...saved?.reminderCalls };
  log({ type: 'session', version: 3, id: sessionId, timestamp: now(), cwd });
  const { controller, startText, openGates, reviewRequired, canReviewAgain, parentLimits, events, unrestoredChecks, lastReview: restoredReview, disabledRules: activeDisabledRules } = await startModulator({
    role, mode, cwd, repoPath, stacks, opinions, disabledRules, useUserConfig, stateDir, scratchDir: join(runDir, 'scratch'), model, sessionId, reviewDepth, reviewRunner, onWarning,
    fileTools: fileTools.length > 0, saved, selfReview: !reviewReplaced,
    onUserSteer: (text, details) => {
      const message = { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() };
      const key = reminderKey(message, messages.at(-1));
      if (key && details?.call_ids?.length) reminderCalls[key] = details.call_ids;
      messages.push(message);
      logMessage(message);
    },
    onDelivery: (event, actions, outcomes) => log({ type: 'modulator', timestamp: now(), event: event.type, actions, outcomes }),
  });
  if (parentLimits.max_spend_usd != null) spend.limit = Math.min(spend.limit, parentLimits.max_spend_usd);
  if (parentLimits.max_elapsed_ms != null && parentLimits.max_elapsed_ms < minutes * 60_000) {
    minutes = parentLimits.max_elapsed_ms / 60_000;
    const remaining = Math.max(0, parentLimits.max_elapsed_ms - (Date.now() - startedAt));
    signal = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
  }
  const protocol = enableProtocol && role === 'build' && mode === 'active' ? buildProtocol(task, cwd) : null;
  const remainingMs = () => minutes * 60_000 - (Date.now() - startedAt);
  const witnessCheck = witness && createWitnessCheck({
    models: witness.models, timeoutMs: witness.timeoutMs, task, cwd, scratchDir: join(runDir, 'witness'), spend, signal, remainingMs, onWarning,
    log: entry => log({ type: 'witness', timestamp: now(), ...entry }),
    whyNotNow() {
      if (mode !== 'active') return `Modulator is in ${mode} mode.`;
      if (maxTurns - (turn - earlierTurns) < 2) return 'The turn limit leaves too few turns to edit and report.';
      if (reviewRequired && !canReviewAgain()) return 'The review limit leaves no review for another edit.';
      if (spend.usd >= spend.limit) return `The spending limit of $${spend.limit.toFixed(2)} was reached.`;
      if (remainingMs() < WITNESS_REPAIR_MS) return 'The time limit leaves too little time for a repair.';
      return null;
    },
  });
  const system = systemPrompt({ role, cwd, transcriptPath, startText, fileTools, protocol });
  let messages = saved?.messages ?? [{ role: 'user', content: task, timestamp: Date.now() }];
  const earlierTurns = saved?.turns ?? 0;
  let turn = earlierTurns;
  let compactedTurns = saved?.compactedTurns ?? 0;
  const withFindings = review => review?.verdict === 'needs-fix' ? { ...review, findings: listFindings(review) } : review;
  // Only an active run gates on a review.
  let lastReview = mode === 'active' ? withFindings(restoredReview) : null;
  let refused = 0;
  // Results and reminders after the last reply are counted separately by contextNow.
  const endOfLastReply = () => messages.findLastIndex(message => message.role === 'assistant') + 1;
  let context = saved ? estimateTokens(messages.slice(0, endOfLastReply())) : 0;
  let shortenAt = compactAt(contextWindow);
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
      secondLookAbstention: secondLookAbstention(baseSha, task, events, secondLookAbstainedAt),
      ledger: savedLedger(complete[1]),
      ...(Object.keys(reminderCalls).length && { reminderCalls }),
      ...(events && compactedTurns && { compactedTurns }),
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
      ...(protocol && { protocol: protocol.summary }),
      outcome, reason, report, turns: turn - earlierTurns, usage, ...(saved && { unrestored_checks: unrestoredChecks }),
      ...(secondLookRecord && { second_look: secondLookRecord }),
      ...(witnessCheck && { witness: witnessCheck.record }), ...rest,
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
    if (protocol?.planning && call.name !== 'read') return reject('Submit your JSON plan before using bash or editing files.');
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
    const before = protocol?.before(input.command);
    const run = await runBash({ command: input.command, timeoutS, cwd, signal, groups });
    const isError = run.exitCode !== 0;
    const content = [{ type: 'text', text: run.text }];
    const changed = await controller.onToolResult({
      ...event, content, isError, exitCode: run.exitCode, timedOut: run.timedOut, cancelled: run.cancelled,
      details: { truncation: { truncated: run.truncated }, retainedFailures: run.retainedFailures },
      // The protocol credits only a diff that the builder saw in full.
      keepText: Boolean(protocol && !isError && !run.truncated && isGitDiffCommand(input.command)),
    });
    const delivered = changed?.content ?? content;
    protocol?.after(input.command, before, events.at(-1), {
      text: run.text, truncated: run.truncated || delivered[0]?.text !== run.text,
    });
    // Added last so rules see only what the command printed.
    return {
      content: [...delivered, ...(isError ? [] : [{ type: 'text', text: 'Exit code 0' }])],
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
        restoreLedger(edited[1], savedLedger(messages[1]));
        messages = edited;
        context = estimateTokens(messages);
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

  /**
   * Finish a build that passed its checks, unless the second look first names
   * parts to check, or a witness shows a failure. Neither stops the build if it fails.
   */
  async function finish(fields, reviewSettled) {
    if (!secondLook && !witnessCheck) return end('finished', fields);
    const change = captureGitObservation(cwd).git?.diff_sha256;
    const reopen = message => {
      settled = { fields, reviewSettled, change };
      say(message);
      return null;
    };
    const cancelled = () => signal.aborted && signal.reason?.name !== 'TimeoutError';
    if (secondLook && !secondLookRecord) {
      let skipReason;
      if (mode !== 'active') skipReason = `Modulator is in ${mode} mode.`;
      else if (!reviewReplaced && (!lastReview || !reviewSettled)) skipReason = 'No self-review passed for the current changes.';
      else if (earlierSecondLook) skipReason = 'The saved session already had a second look.';
      else if (maxTurns - (turn - earlierTurns) < 2) skipReason = 'The turn limit leaves too few turns to edit and report.';
      else if (!reviewReplaced && !canReviewAgain()) skipReason = 'The review limit leaves no review for another edit.';
      else if (spend.usd >= spend.limit) skipReason = `The spending limit of $${spend.limit.toFixed(2)} was reached.`;
      const { message, ...record } = skipReason
        ? { model: secondLook.model, status: 'skipped', reason: skipReason, cost_usd: 0 }
        : await runSecondLook({
          secondLook, task, cwd, spend, signal, sessionId: `${sessionId}-second-look`,
          remainingMs: remainingMs(), disabledRules: activeDisabledRules,
        });
      secondLookRecord = record;
      if (record.status === 'abstained') secondLookAbstainedAt = turn;
      log({ type: 'second_look', timestamp: now(), ...record });
      if (!message && record.status !== 'abstained') onWarning(`Second look ${record.status}: ${record.reason ?? record.error}`);
      if (cancelled()) return null;
      if (message) return reopen(message);
    }
    const observed = await witnessCheck?.check(change);
    if (cancelled()) return null;
    if (observed) return reopen(observed);
    return end('finished', fields);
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

    if (protocol && /^[ \t]*Unverified:[ \t]*\S/im.test(report)) {
      return end('blocked', { reason: 'The builder reported incomplete verification.' });
    }
    if (protocol?.planning) {
      const problem = protocol.submit(report);
      report = '';
      if (problem) return refuse(problem);
      say('Plan accepted. Proceed with the build and run the checks for your final changes.');
      return null;
    }

    // A commit would leave Modulator and the reviewer with an empty diff.
    if (git(cwd, 'rev-parse', 'HEAD') !== baseSha) {
      return refuse(`HEAD moved from the starting commit. Run \`git reset --soft ${baseSha}\` so your changes are uncommitted, then finish.`);
    }
    if (!git(cwd, 'status', '--porcelain')) return end('blocked', { reason: 'The model finished without changing anything.' });

    const evidence = protocol?.assess(report);
    if (evidence?.problem) return refuse(evidence.problem);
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
      const reason = attempt.ruleIds?.length ? `${attempt.reason}\n${CHECK_HINT}` : attempt.reason;
      if (spend.usd >= spend.limit) {
        // A completed review answered this report. Without its repair prompt,
        // saveSession drops the report and continue loses the verdict with it.
        if (attempt.reviewResult?.verdict === 'needs-fix') say(reason);
        return null;
      }
      if (attempt.reviewBlocked || (attempt.reviewResult && !['pass', 'needs-fix'].includes(attempt.reviewResult.verdict))) {
        return end('blocked', { reason: `Self-review did not complete: ${attempt.reviewResult?.error ?? attempt.reason}` });
      }
      if (attempt.stopped) return end('blocked', { reason: attempt.reason, findings: lastReview.findings });
      return refuse(reason);
    }
    const skipped = attempt.reviewSkipReason ? ` Self-review skipped: ${attempt.reviewSkipReason}.` : '';
    const gates = openGates();
    if (gates.length) {
      return end('blocked', { reason: `Finish checks still open: ${gates.join(', ')}.${skipped}`, findings: lastReview?.findings });
    }
    if (protocol && protocol.currentRevision() !== evidence.revision) {
      return end('blocked', { reason: 'The diff changed or became unreadable during the finish check.' });
    }
    const proof = protocol ? { protocol: { ...protocol.summary, ...evidence } } : {};
    if (settled?.change && captureGitObservation(cwd).git?.diff_sha256 === settled.change) {
      return finish({ ...settled.fields, ...proof }, settled.reviewSettled);
    }
    // The saved session had a self-review. This run checks the repair with witnesses instead.
    if (reviewReplaced && (settled || attempt.changedSinceReview)) lastReview = null;
    // Rejecting every open finding settles the review only for the code it covered.
    if (attempt.rejectedFindings?.length && !attempt.changedSinceReview) {
      return finish({ ...proof, reviewed: false, findings: lastReview.findings, rejected_findings: attempt.rejectedFindings }, false);
    }
    if (lastReview && lastReview.verdict !== 'pass') {
      return end('blocked', { reason: `The last self-review asked for fixes and no later review passed.${skipped}`, findings: lastReview.findings });
    }
    if (reviewRequired && !attempt.reviewResult && !attempt.alreadyReviewed) {
      return end('blocked', { reason: `The current changes did not receive the required self-review.${skipped}` });
    }
    const reviewed = lastReview?.verdict === 'pass' && Boolean(attempt.reviewResult || attempt.alreadyReviewed);
    return finish({ ...proof, reviewed, findings: lastReview?.findings ?? [] }, reviewed);
  }

  // Pi returns only the last response. Charge and record each provider attempt
  // here so a paid transient failure counts before the next request.
  async function send(conversation) {
    signal.throwIfAborted();
    if (spend.usd >= spend.limit) throw new Error('Spending limit reached before retry.');
    const request = lastReview?.verdict === 'needs-fix' ? repairComplete : complete;
    const reply = await request({ systemPrompt: system, messages: conversation, tools: [BASH_TOOL, ...fileTools.map(tool => tool.declaration)] }, { signal, sessionId });
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) usage[key] += reply.usage?.[key] ?? 0;
    const cost = reply.usage?.cost?.total ?? 0;
    usage.cost.total += cost;
    spend.usd += cost;
    return reply;
  }

  async function request() {
    const reply = await send(messages);
    logMessage(reply);
    controller.onMessageEnd({ message: reply });
    return reply;
  }

  const contextNow = () => context + estimateTokens(messages.slice(endOfLastReply()));

  /** Replace older steps with a record of them. Returns whether the conversation is shorter now. */
  async function shorten(reason) {
    const before = messages;
    const tokensBefore = contextNow();
    const spent = spend.usd;
    let note = '';
    // Without a reply there is nothing to note. After a refusal there is no room to ask.
    if (reason === 'threshold' && messages.some(message => message.role === 'assistant')) {
      const question = { role: 'user', content: noteRequest(role), timestamp: Date.now() };
      try {
        const reply = await retry(() => send([...messages, question]), signal);
        if (!['error', 'aborted'].includes(reply.stopReason)) note = textOf(reply);
      } catch { /* The record is useful without the note. */ }
      if (signal.aborted) return false;
    }
    // A refusal shows that the real limit is lower than this conversation.
    const window = reason === 'refused' ? Math.min(contextWindow || Infinity, tokensBefore) : contextWindow;
    const steerDetails = new WeakMap();
    for (const [index, message] of messages.entries()) {
      const key = reminderKey(message, messages[index - 1]);
      if (key && reminderCalls[key]) steerDetails.set(message, { call_ids: reminderCalls[key] });
    }
    const result = compact(messages, {
      window, role, note, reminders: steerDetails,
      changed: changedFiles(cwd, baseSha ?? 'HEAD'),
      hunks: worktreeHunks(cwd, baseSha ?? 'HEAD'),
    });
    if (result) {
      ({ messages, tokens: context } = result);
      // A refused request has already started a turn but added no reply.
      const completed = reason === 'refused' ? turn - 1 : turn;
      compactedTurns = completed - messages.filter(message => message.role === 'assistant').length;
      const entries = list => () => list.map(message => steerDetails.has(message)
        ? { type: 'custom_message', customType: REMINDER_MESSAGE_TYPE, details: steerDetails.get(message), message }
        : { type: 'message', message });
      // Rules may repeat the reminders that are gone.
      controller.onSessionCompact({}, { sessionManager: { getEntries: entries(before), buildContextEntries: entries(messages) } });
      save();
    }
    shortenAt = compactAt(contextWindow, contextNow());
    log({
      type: 'compaction', timestamp: now(), reason, shortened: Boolean(result), tokens_before: tokensBefore, tokens_after: contextNow(),
      steps: result?.steps, left_out: result?.leftOut, note, cost_usd: spend.usd - spent,
    });
    return Boolean(result);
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
      if (contextNow() >= shortenAt) {
        await shorten('threshold');
        continue; // The note may have reached a limit.
      }

      turn += 1;
      log({ type: 'turn_start' });
      await controller.onTurnStart();
      let reply;
      try {
        reply = await retry(request, signal);
        if (reply.stopReason === 'error' && isTooLong(reply.errorMessage ?? '') && await shorten('refused')) {
          reply = await retry(request, signal);
        }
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
      if (calls.length) {
        await runCalls(reply, calls);
        // An interrupted batch has no results. Leave its unanswered reply last
        // so saveSession can remove it before the next run.
        if (signal.aborted) continue;
      } else {
        log({ type: 'turn_end', message: reply, toolResults: [] });
        const result = await tryFinish(reply);
        if (result) return result;
      }
      controller.onTurnEnd();
    }
  } finally {
    killGroups(groups);
    witnessCheck?.dispose();
  }
}
