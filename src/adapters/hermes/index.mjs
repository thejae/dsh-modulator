// Hermes provides tool and lifecycle hooks. The same host-independent controller
// as modulator-harness supplies observations, budgets, notes and refusals.
import { loadModelProfiles } from '../../config/model-profiles.mjs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { resolveSessionConfig } from '../../config/resolve-config.mjs';
import { createEngine } from '../../core/index.mjs';
import { createDefaultRegistry } from '../../detectors/index.mjs';
import {
  createTrustStore, defaultRecordsDir, defaultStateDir, discoverPacks, enginePackOptions,
  formatUnsupportedRules, resolvePacks,
} from '../../packs/index.mjs';
import { ruleDescriptions } from '../activity-line.mjs';
import { buildReviewPrompt, buildReviewTask, readReviewOutput, readSpec } from '../claude-code/spawn-review.mjs';
import {
  buildPiAdapterCapabilities, checkoutRoot, createPiAdapter, createPiHookController, isPathOutsideCheckout,
} from '../pi/index.mjs';
import { createIsolatedWorkspace } from '../pi/isolated-review.mjs';
import { captureGitObservation } from '../pi/observations.mjs';
import { captureBuildBaseline } from '../pi/session-commits.mjs';
import { createAdapterRecordStore } from '../records.mjs';
import { formatModulatorNotes } from '../reminder-format.mjs';
import { fileCheckRules, stackDigestRoles } from '../stack-session.mjs';
import { createActivity } from './activity.mjs';
import { commandName, readHermesCommand } from './commands.mjs';

/** A setting that the user must correct. Work stops until then, as in the other hosts. */
export class SettingError extends Error {}

/** Hermes stops a tool call after 420 seconds by default, and the review runs inside one. */
export const REVIEW_SECONDS = 360;
const REVIEW_TOOL = 'modulator_review';
// Hermes can hide plugin tools behind these three.
const TOOL_LOOKUPS = ['tool_search', 'tool_describe', 'tool_call'];
const REJECTION_HELP = `Call ${REVIEW_TOOL} with rejected_findings. For a requirement conflict, use { "finding": <number>, "requirement": "<exact words from the user>" }. For a factual error, use { "finding": <number>, "evidence": "<path>:<line>: <exact source text, 8+ characters>" }. The user must verify your interpretation.`;

export function buildHermesAdapterCapabilities({ canReview = true } = {}) {
  return buildPiAdapterCapabilities({
    adapter_id: 'hermes', display_name: 'Hermes Agent', adapter_version: '1.0.0',
    capabilities: { change_input: false, isolated_review: canReview, cancel_observation: false },
  });
}

const shellQuote = text => `'${text.replaceAll("'", `'\\''`)}'`;

/** Name the call as the shared controller knows it. `folder` is where Hermes resolves relative paths now. */
function toolEvent({ tool_name, tool_call_id, args = {} }, { cwd, folder }) {
  const event = { toolCallId: tool_call_id || undefined, input: args };
  const inFolder = path => resolve(folder, path.replace(/^~(?=\/|$)/, homedir()));
  const input = typeof args.path === 'string' && folder !== cwd ? { ...args, path: inFolder(args.path) } : args;
  switch (tool_name) {
    case 'terminal': {
      // A check that ran in another folder proves nothing about this project, so show where it ran.
      const ranIn = typeof args.workdir === 'string' && args.workdir ? inFolder(args.workdir) : folder;
      const moved = ranIn !== cwd && typeof args.command === 'string';
      return { ...event, toolName: 'bash', input: moved ? { ...args, command: `cd ${shellQuote(ranIn)} && ${args.command}` } : args };
    }
    case 'read_file': return { ...event, toolName: 'read', input };
    case 'write_file': return { ...event, toolName: 'write', input };
    // Without a path, `target` ("files" or "content") would be read as one.
    case 'search_files': return {
      ...event, toolName: args.target === 'files' ? 'find' : 'grep', input: { ...input, path: input.path ?? (folder === cwd ? '.' : folder) },
    };
    case 'patch': return {
      ...event, toolName: 'edit',
      input: { ...input, oldText: args.old_string, newText: args.new_string },
    };
    default: return { ...event, toolName: tool_name };
  }
}

async function toolResult(session, request) {
  const { controller } = session;
  const event = toolEvent(request, session);
  const raw = request.result;
  let data;
  try { data = JSON.parse(raw); } catch { /* Some tools return plain text. */ }
  // A failed read can have an empty content field and a useful error string.
  const field = ['output', 'content', 'diff'].find(key => typeof data?.[key] === 'string' && data[key]);
  const text = field ? data[field] : raw;
  const shell = event.toolName === 'bash';
  const exitCode = data?.exit_code;
  const failed = request.status === 'error' || Boolean(data?.error) || data?.success === false;
  const timedOut = shell && exitCode === 124 && /Command timed out after \d+ ?s/.test(`${text}\n${data?.error ?? ''}`);
  // Hermes adds a `status` only to a command that it refused, could not start or moved to the background. Such
  // a command, or an interrupted one, neither passed nor failed.
  const cancelled = shell && (event.input.background === true || typeof data?.status === 'string' || exitCode === -1 ||
    (exitCode === 130 && text.includes('[Command interrupted]')) || (exitCode == null && !failed));
  const changed = await controller.onToolResult({
    ...event, cancelled, timedOut, content: [{ type: 'text', text }],
    isError: !cancelled && (failed || (shell && exitCode !== 0)), exitCode: cancelled || timedOut ? null : exitCode,
  });
  // Hermes reports a `cd` that stays in force for later commands and relative paths.
  if (shell && !event.input.workdir && typeof data?.cwd === 'string' && isAbsolute(data.cwd)) session.folder = data.cwd;
  if (!changed) return {};
  const [first, ...notes] = changed.content.map(part => part.text);
  if (notes.length && request.tool_call_id) session.noted.add(request.tool_call_id);
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    // Keep guidance separate from file contents, diffs and command output.
    if (field) data[field] = first;
    if (field || first === raw) {
      if (notes.length) data.modulator_note = notes.join('\n\n');
      return { result: JSON.stringify(data) };
    }
  }
  const formattedNotes = formatModulatorNotes(notes);
  return { result: [first, formattedNotes].filter((part) => part.length > 0).join('\n\n') };
}

function readSettings(cwd, env, { stacks, opinions, disabledRules }) {
  try {
    return resolveSessionConfig({
      adapterId: 'hermes', cwd, env, cliFlags: { stacks, opinions, disabledRules }, flagSource: 'plugin settings',
    });
  } catch (error) {
    throw new SettingError(error.message);
  }
}

/** The files as they are when the build command runs. A review compares with these, not with the last commit. */
function captureBaseline(cwd, repoPath, scratchDir, warn) {
  const { git } = captureGitObservation(cwd);
  if (!git?.dirty || !git.head_sha) return null;
  try {
    mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
    const repo = join(mkdtempSync(join(scratchDir, 'baseline-')), 'repo');
    return { ...captureBuildBaseline(repoPath, git.head_sha, repo), repo, head: git.head_sha };
  } catch {
    warn('Modulator could not save the changes from before the build, so a review can include them.');
    return null;
  }
}

async function openSession({ cwd, session_id, model, build = false, can_review: canReview = false }, env, settings, session) {
  const warn = message => session.warnings.push(message);
  if (env.MODULATOR_MODE?.trim().toLowerCase() === 'off') return null;
  const repoPath = checkoutRoot(cwd);
  const registry = createDefaultRegistry();
  const config = readSettings(repoPath, env, settings);
  const { mode, stacks, opinions, disabledRules, disabledRulesSource, warnings } = config;
  session.mode = mode;
  if (mode === 'off') return null;
  if (!['build', 'chat'].includes(config.role)) throw new SettingError('Set the role of the plugin, or MODULATOR_ROLE, to chat or build.');
  const role = build ? 'build' : config.role;
  for (const warning of warnings) warn(`${warning}.`);
  const discovery = discoverPacks({
    repoPath, registry, stacks, detectStacks: stacks === null, includeFailedTeamPacks: true, opinions,
  });
  const stateDir = resolve(env.MODULATOR_STATE_DIR?.trim() || defaultStateDir());
  const scratchDir = join(stateDir, 'scratch');
  const storage = [stateDir, scratchDir, defaultRecordsDir(stateDir), join(stateDir, 'trust-store.json')];
  if (storage.some(path => !isPathOutsideCheckout(path, repoPath))) {
    throw new SettingError('Set the records folder of the plugin, or MODULATOR_STATE_DIR, to a folder outside the checkout.');
  }
  const capabilities = buildHermesAdapterCapabilities({ canReview });
  const resolution = resolvePacks(discovery.packs, {
    registry, capabilities, trustStore: createTrustStore({ stateDir }), repoPath, interactive: false,
    disabledRules, disabledRulesSource, model, repoBudgets: discovery.config?.budgets ?? null, sessionId: session_id,
  });
  const recordSink = createAdapterRecordStore({
    stateDir, repoPath, mode, localOnly: Boolean(discovery.config?.local_only),
  });
  for (const record of resolution.auditRecords) recordSink.write({ ...record, mode, role });
  if (!discovery.ok || !resolution.ok) {
    throw new SettingError('Pack activation failed. Run modulator explain --adapter hermes in the project.');
  }
  for (const warning of resolution.warnings) warn(warning);
  const unsupported = formatUnsupportedRules(resolution, { host: 'Hermes', adapter: 'hermes' });
  if (unsupported) warn(unsupported.trim());
  const budgets = resolution.effectiveBudgets.effective;
  const allowReviewCalls = canReview &&
    (session.accounting?.reviewPasses ?? 0) < budgets.retries.max_review_passes_per_session;
  const adapter = createPiAdapter({
    ...capabilities, cwd, scratchDir, registry, mode, allowReviewCalls,
    initialAccounting: session.accounting,
    ...(canReview ? {
      reviewRunner: params => requestReview(session, params), reviewTimeoutMs: (REVIEW_SECONDS + 60) * 1000,
      createReviewWorkspace: options => createIsolatedWorkspace({
        ...options, baseline: session.baseline?.head === options.baseSha ? session.baseline : null,
      }),
    } : {}),
    budgets,
  });
  const engine = createEngine({
    modelProfiles: loadModelProfiles('hermes', repoPath, registry, env, warn),
    ...enginePackOptions(discovery, resolution), registry, capabilities: adapter.getCapabilities(), mode, recordSink,
    disabledRules: [...disabledRules, ...resolution.builtInRules],
  });
  const roles = stackDigestRoles(resolution.activeRules);
  const activity = createActivity({
    mode, notices: settings.notices ?? config.notices, describeRule: ruleDescriptions(resolution.activeRules),
    counts: session.counts,
    startsReviews: allowReviewCalls && resolution.activeRules.some(({ rule }) => rule.id === 'fresh-self-review'),
  });
  if (build && canReview && mode === 'active') session.baseline = captureBaseline(cwd, repoPath, scratchDir, warn);
  const controller = createPiHookController({
    adapter, engine, cwd, role, mode, disabledRules, onWarning: warn, retainEvents: false,
    fixHelp: null, rejectionHelp: REJECTION_HELP,
    observeElixir: roles.elixir.has(role), observeTypeScript: roles.typescript.has(role),
    fileRules: roles.files.has(role) ? fileCheckRules(resolution.activeRules) : [],
    initialSeq: session.nextSeq,
    baselineTree: session.baseline?.tree ?? null,
    onDecision(event, decision) {
      session.nextSeq = event.seq + 1;
      activity.decide(event, decision);
    },
    onOutcomes: activity.report,
    onToolResultActivity: activity.reportResult,
  });
  await controller.onSessionStart({ session_id, role, mode, model }, { cwd });
  return { controller, activity, role, getAccounting: () => adapter.getSessionAccounting(session_id) };
}

/** `settings` are the plugin's own: `stacks`, `opinions`, `disabledRules` and `notices`, each only if it is set. */
export function createHermesHandler(env = process.env, settings = {}) {
  const sessions = new Map();
  async function handle(request) {
    const { event, session_id: id, cwd } = request;
    if (!id) return {};
    if (event === 'end') {
      const ended = sessions.get(id);
      sessions.delete(id);
      await closeSession(ended);
      return {};
    }
    if (event === 'compact') return compact(sessions, request);
    let session = sessions.get(id);
    if (event === 'review_task' || event === 'review_result') {
      const reply = session?.controller ? await answerReviewTool(session, request) : { message: 'Modulator has no open review for this session.' };
      return withWarnings(reply, session);
    }
    try {
      // The build command starts again from the files as they are now: earlier edits are not part of the build.
      const startsBuild = session?.cwd === cwd && event === 'start' && readHermesCommand(request.prompt)?.command === 'build';
      if (!session || session.cwd !== cwd || startsBuild) {
        await closeSession(session);
        const kept = startsBuild && session ? {
          folder: session.folder, prompts: session.prompts, nextSeq: session.nextSeq,
          counts: session.activity?.counts, accounting: session.getAccounting?.(),
        } : {};
        session = {
          cwd, folder: cwd, warnings: [], noted: new Set(), startSent: false, prompts: [], spec: null, rejected: [],
          review: null, baseline: null, nextSeq: 0, ...kept,
        };
        Object.assign(session, await openSession(request, env, settings, session));
        sessions.set(id, session);
      }
      if (!session.controller) return event === 'status' ? { message: 'Modulator is off in this project.' } : {};
      if (event === 'status') return withWarnings({ message: describeSession(session) }, session);
      return withWarnings(await holdForReview(session, request) ?? await dispatch(session, request), session);
    } catch (error) {
      // A repository can select silent mode even with no environment settings.
      if (session.mode !== 'silent') throw error;
      return { warning: 'Modulator could not record this hook in silent mode.' };
    }
  }
  /** Stop open reviews and delete the copies of the project. */
  handle.close = () => Promise.all([...sessions.values()].map(closeSession));
  return handle;
}

function withWarnings(reply, session) {
  return session?.warnings.length ? { ...reply, warning: session.warnings.splice(0).join('\n') } : reply;
}

/** What `/modulator status` shows. */
function describeSession({ mode, role, spec, activity: { counts } }) {
  const checks = role === 'build' ? `Build checks are on${spec ? ` for ${spec.path}` : ''}.`
    : `Build checks are off. Use ${commandName('build')} <spec.md> to turn them on.`;
  return [
    mode === 'silent' ? 'Modulator only records in this session (silent mode).' : `Modulator is on in this session. ${checks}`,
    ...[...counts].map(([text, count]) => `${count}x ${text.replace(/^Modulator · /, '')}`),
  ].join('\n');
}

/**
 * Hermes gives a hook 30 seconds and a review needs minutes. So the finish hook only asks the agent to call the
 * review tool. The Python side then runs the reviewer inside that call, and this promise waits for its answer.
 */
function requestReview({ review, prompts, spec }, { workspacePath, containerPath, omittedLinks }) {
  const file = join(containerPath, 'review.md');
  writeFileSync(file, [
    `"The current folder" is ${workspacePath}. Start every path with it.`,
    buildReviewPrompt({ task: buildReviewTask({ spec: spec?.text, prompts }), workspacePath, omittedLinks }),
  ].join('\n\n'));
  return new Promise(answer => {
    review.answer = answer;
    review.copy = { workspacePath, containerPath };
    review.task = {
      id: basename(containerPath), folder: containerPath, seconds: REVIEW_SECONDS,
      goal: `Review a code change. First read all of ${file}, which has the task, the change and the format of your answer. ` +
        `You can only use read_file and search_files, with absolute paths inside ${workspacePath}.`,
    };
    review.requested();
  });
}

/** Findings name files by their path in the copy, which is deleted. Make those relative to the session's folder. */
function projectPaths(answer, { workspacePath, containerPath }) {
  const [copy, ...folders] = relative(containerPath, workspacePath).split(sep);
  const inJson = path => JSON.stringify(path + sep).slice(1, -1);
  return answer.replaceAll(inJson(workspacePath), '')
    .replaceAll(inJson(join(containerPath, copy)), '../'.repeat(folders.length));
}

async function attemptFinish(session) {
  const { controller, role, rejected, prompts, spec, activity } = session;
  const abort = new AbortController();
  const review = { abort, task: null, claimed: false, reminded: false, settled: false };
  const requested = new Promise(resolve => { review.requested = resolve; });
  session.review = review;
  review.done = controller.onFinishAttempt({
    finish_kind: role === 'build' ? 'stop' : 'reply', signal: abort.signal,
    rejected_findings: rejected, requirements: [spec?.text, ...prompts].filter(Boolean).join('\n'),
  }).finally(() => { review.settled = true; });
  // It is awaited again after the reviewer answers.
  review.done.catch(() => {});
  await Promise.race([review.done, requested]);
  if (review.task) {
    // The next verdict numbers its own findings from 1.
    rejected.length = 0;
    // A tool that appears after the session started is not in its list of tools.
    const how = session.command ? ` Without a tool of that name, use tool_call with { "calls": [{ "name": "${REVIEW_TOOL}", "arguments": {} }] }.` : '';
    return {
      block: true, notice: activity.reviewStarted(),
      message: `Your changes need an independent review before you finish. Call ${REVIEW_TOOL} now and wait for its result. Do not change files first.${how}`,
    };
  }
  session.review = null;
  const attempt = await review.done;
  // A rule can refuse the finish before the controller checks the citations.
  // Once checked, a failed citation must not override a later repair.
  if (!attempt.ruleIds) rejected.length = 0;
  if (attempt.stopped) session.warnings.push(attempt.reason);
  const notice = activity.finished(attempt);
  if (!attempt.refused || attempt.stopped || !attempt.reason) return { notice };
  return { block: true, message: attempt.reason, notice };
}

/** Cancel an open review and wait until its copy of the project is deleted. */
async function dropReview(session) {
  const review = session?.review;
  if (!review) return;
  session.review = null;
  review.abort.abort();
  await review.done.catch(() => {});
}

async function closeSession(session) {
  await dropReview(session);
  if (session?.baseline) rmSync(dirname(session.baseline.repo), { recursive: true, force: true });
}

/** While a review is open the project must stay as it is. Returns nothing when the hook can go ahead. */
async function holdForReview(session, { event, tool_name: tool }) {
  if ((event === 'tool_call' || event === 'tool_result') && tool === REVIEW_TOOL) return {};
  const { review } = session;
  if (!review?.task) return null;
  if (event === 'tool_result' || TOOL_LOOKUPS.includes(tool)) return {};
  // A new message from the user ends the review. So does an agent that ignored the reminder, because
  // it may not have the tool.
  if (event !== 'start' && !review.settled && (review.claimed || !review.reminded)) {
    review.reminded = true;
    return { block: true, message: `A review of your changes is open. Call ${REVIEW_TOOL} and wait for its result before you do anything else.` };
  }
  await dropReview(session);
  return null; // The next finish warns that these changes were not reviewed.
}

async function answerReviewTool(session, { event, review_id: id, answer, error, cancelled, rejected_findings: rejected }) {
  const { review } = session;
  if (event === 'review_task') {
    if (Array.isArray(rejected) && rejected.length) {
      session.rejected.push(...rejected.filter(finding => finding && typeof finding === 'object'));
      return { message: 'Recorded. Give your final answer, which checks these rejections.' };
    }
    if (!review?.task || review.settled) return { message: 'No review is open. Finish your work. Modulator asks for a review if one is needed.' };
    if (review.claimed) return { message: `The review is still running. Call ${REVIEW_TOOL} again later.` };
    review.claimed = true;
    return { task: review.task };
  }
  if (review?.task?.id !== id) return { message: 'This review was cancelled.' };
  if (cancelled) {
    await dropReview(session);
    return { message: 'The review was cancelled.' };
  }
  const failed = reason => ({ verdict: 'failed', findings: [], error: reason });
  review.answer(error ? failed(error) : readReviewOutput(projectPaths(answer ?? '', review.copy)) ?? failed('The reviewer gave no valid verdict'));
  const attempt = await review.done;
  session.review = null;
  if (attempt.accepted) return { message: 'The review found no problem that you must fix. Give your final answer.', notice: session.activity.reviewed(true) };
  if (attempt.reviewResult?.verdict === 'needs-fix') return { message: attempt.reason, notice: session.activity.finished(attempt) };
  const reason = String(attempt.reviewResult?.error ?? attempt.reason ?? 'unknown error').replace(/\s+/g, ' ').slice(0, 300);
  return { message: `The review did not complete: ${reason}. Do not call ${REVIEW_TOOL} again. Tell the user that these changes were not reviewed, and give your final answer.`, notice: session.activity.reviewed(false) };
}

/**
 * A compaction summarizes the start text and earlier reminders away, so allow both again. It can also give
 * the conversation a new ID, which must keep its open checks.
 */
async function compact(sessions, { session_id: id, old_session_id: oldId, kind }) {
  const session = sessions.get(oldId || id);
  if (!session) return {};
  if (oldId) sessions.delete(oldId);
  sessions.set(id, session);
  // These two shorten old tool results only. The rest of the conversation stays.
  if (!session.controller || ['micro_summarize', 'prune_tool_results'].includes(kind)) return {};
  const lost = [...session.noted].map(toolCallId => ({ type: 'message', message: { role: 'toolResult', toolCallId } }));
  session.controller.onSessionCompact({}, { sessionManager: { getEntries: () => lost, buildContextEntries: () => [] } });
  session.noted.clear();
  session.startSent = false;
  return {};
}

/** The text for the model at the start of a turn, and what the user sees. */
async function startTurn(session, { model, prompt, is_new: isNew = false }) {
  const { controller, activity } = session;
  if (model) await controller.onModelSelect({ model });
  const command = readHermesCommand(prompt);
  if (command) {
    session.command = command.command;
    session.prompts.push(`${commandName(command.command)} ${command.args}`.trim());
  } else if (typeof prompt === 'string' && prompt.trim()) {
    session.prompts.push(prompt);
  }
  const isBuild = command?.command === 'build';
  if (isBuild) {
    session.spec = command.specPath && { path: command.specPath, ...readSpec(session.cwd, command.specPath) };
    if (session.spec?.problem) session.warnings.push(`The spec ${command.specPath} ${session.spec.problem}, so a review will not have it.`);
  }
  const notice = activity.started({ isNew, role: session.role, command: command?.command });
  // Hermes saves this text with the user's message and sends it again on each later turn.
  const reply = { notice, starts_reviews: session.role === 'build' && session.mode === 'active' };
  if (session.startSent) return reply;
  session.startSent = true;
  const start = {};
  await controller.onBeforeAgentStart(start);
  const message = Object.values(start.systemPromptOptions?.sections ?? {}).join('\n\n');
  return message ? { ...reply, message } : reply;
}

async function dispatch(session, request) {
  const { controller, activity } = session;
  switch (request.event) {
    case 'start': return startTurn(session, request);
    case 'tool_call': {
      await controller.onTurnStart();
      const block = await controller.onToolCall(toolEvent(request, session));
      return { ...(block?.block ? { block: true, message: block.reason } : {}), notice: activity.take() };
    }
    case 'tool_result': {
      const reply = await toolResult(session, request);
      const edited = session.role !== 'build' && ['write_file', 'patch'].includes(request.tool_name) && request.status !== 'error';
      return { ...reply, notice: activity.take() ?? (edited ? activity.edited(request.args?.path) : null) };
    }
    case 'finish': return attemptFinish(session);
    default: return {};
  }
}
