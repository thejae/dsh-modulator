// Pi Lifecycle Hook Binder for Pi Modulator v2.
// Observes Pi hooks (`session_start`, `model_select`, `input`, `before_agent_start`,
// `turn_start`, `turn_end`, `tool_call`, `tool_result`, finish/completion tool,
// `agent_before_settle`, cancellation/timeout), emits schema-validated v2 Events
// with adapter-captured observations, delivers Engine decisions through the Pi adapter,
// and reports actual delivery outcomes back to `engine.reportDelivery(...)`.

import { createHash } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { stackFileFacts } from '../stack-signals.mjs';
import { frameworkFacts } from '../framework-context.mjs';
import { canonicalizeRepoPath, withStoreLock } from '../../packs/local-files.mjs';
import {
  ISOLATED_REVIEW_PHASE,
  ROLE_SET,
  RUN_MODE_SET,
  SCHEMA_VERSIONS,
  validateEvent,
} from '../../contracts/index.mjs';
import { captureReviewScope, markHead } from './session-commits.mjs';
import {
  captureGitObservation,
  captureObservationsForEvent,
  captureOutputSummary,
  captureStackObservations,
  checkoutRoot,
  isGitDiffCommand,
  isPathOutsideCheckout,
  projectPath,
  resolveInsideCheckout,
  sha256Prefixed,
} from './observations.mjs';
import { citesSource, describeFinding, findingsToAnswer, quotesRequirement, REVIEW_OPT_OUT_REASON, withoutFindingDetails } from './isolated-review.mjs';
import { reviewFinishFields, splitThinking } from './spawn-review.mjs';
import { resolveWitnessModel } from '../../config/user-config.mjs';
import { formatReplayMessage, formatWitnessMessage, oneLine } from './witness.mjs';
import { isGuardEnabled } from '../../config/builtin-guards.mjs';

import { createStackSession, finishStackEvidence } from '../stack-session.mjs';
import { RE_SHELL_REWRITE, SHELL_TOOLS } from '../../detectors/helpers.mjs';
import { powerShellToPosix, readPowerShellResult, testCaseName } from '../../shell-command.mjs';
import { PARENT_LIMIT_REASONS, describeUnresolvedChecks } from '../unresolved-checks.mjs';
import { formatModulatorNotes } from '../reminder-format.mjs';
import {
  adjustReadWindowsAfterEdit,
  buildUnreadCoherenceNote,
  readBoundedCheckoutText,
  recordDeliveredRead,
} from './unread-coherence.mjs';
import { buildEsmLinkerFactsNote } from './esm-linker-facts.mjs';
import { GENERATED_EDIT_RULE_PACKS, resolveCodegenProvenance } from './codegen-provenance.mjs';
import { buildStage1ConflictNote } from './conflict-diff3.mjs';
import { buildNonVacuousTestNote } from './nonvacuous-test-guard.mjs';
import { buildExceptionContractNote } from './exception-contract-guard.mjs';
import { buildFisheyeOutlineNote, computeFisheyeReadSnap } from './fisheye-read.mjs';
import { buildJsonWireBoundaryNote } from './json-wire-guard.mjs';
import { buildHttpRouteContractNote } from './http-route-guard.mjs';
import { buildPubSubContractNote } from './pubsub-guard.mjs';
import { buildRetrySideEffectNote } from './retry-guard.mjs';
import { buildSchemaQueryCouplingNote } from './schema-query-guard.mjs';
import { buildAcquireReleaseExitNote } from './acquire-release-guard.mjs';
import { buildDimensionalSeamNote } from './dimensional-guard.mjs';
import { classifyVerifiedTestsFromCommand, evaluateRothermelVerifyGate } from './rothermel-verify.mjs';
import { buildHoareSharedMutableNote } from './hoare-shared-guard.mjs';
import { buildCrossFileSinkTaintNote } from './sink-taint-guard.mjs';
import { buildTraceTestFlawSliceNote, formatProductionCallChainSlices } from './trace-test-flaw-slicer.mjs';
import { buildGrayAsyncToctouNote } from './gray-toctou-guard.mjs';

const MAX_GUARD_NOTES = 4; // In a session, for each guard.
/** Built-in guards that compare the text before and after an edit, in the order of their notes. */
const EDIT_GUARDS = Object.entries({
  'exception-contract-guard': buildExceptionContractNote,
  'json-wire-guard': buildJsonWireBoundaryNote,
  'http-route-guard': buildHttpRouteContractNote,
  'pubsub-contract-guard': buildPubSubContractNote,
  'retry-idempotency-guard': buildRetrySideEffectNote,
  'schema-query-guard': buildSchemaQueryCouplingNote,
  'acquire-release-guard': (cwd, path, _, next) => buildAcquireReleaseExitNote(cwd, path, next),
  'dimensional-guard': buildDimensionalSeamNote,
  'hoare-shared-guard': (cwd, path, _, next) => buildHoareSharedMutableNote(cwd, path, next),
  'sink-taint-guard': buildCrossFileSinkTaintNote,
  'gray-async-toctou-guard': buildGrayAsyncToctouNote,
});
const NOT_AFTER_WRITE = new Set(['exception-contract-guard', 'json-wire-guard']);

const RE_VERIFY_CMD =
  /(?:^|[\s;&|])(?:node|tsx|ts-node|bun|deno|npm|pnpm|yarn|npx|vitest|jest|mocha|pytest|python3?|uv|go|cargo|mix|elixir|tsc|eslint|ruff|mypy|make)\b/i;
const RE_VERIFY_ERR =
  /\b(?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|ERR_ASSERTION|ERR_MODULE_NOT_FOUND|CompileError|UndefinedFunctionError|MatchError|FunctionClauseError|KeyError|ValueError|AttributeError|ImportError|FAIL|FAILED|TS\d{4,5})\b|\bpanic:|\berror\[E\d+\]|✖|not ok\s+\d+|---\s+FAIL:/i;

function firstErrorLine(rawText) {
  if (typeof rawText !== 'string') return '';
  for (const line of rawText.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/(?:error|fail|failed|assert|expected|actual|exception|panic|✖|not ok|--- FAIL)/i.test(trimmed)) {
      return trimmed.slice(0, 140);
    }
  }
  return '';
}

const RE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RE_PHASE = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const CUT_OFF_ENTRY = 'modulator-cut-off-reply';
export const REMINDER_MESSAGE_TYPE = 'modulator-reminder';
const MAX_CUT_OFF_CONTINUATIONS = 2; // Per session. Each one is an extra paid request.
// Pi reports a stopped command only as the last line of an error without an exit code.
const RE_COMMAND_TIMED_OUT = /(?:^|\n)Command timed out after [\d.]+ seconds(?:\. The shell exited with code [^\n]*)?$/;

/**
 * Compute a collision-free, cross-platform-safe filename for a session's live v2 events JSONL,
 * mirroring `safeSessionFileName` in `src/packs/record-store.mjs`.
 */
export function safeSessionEventsFileName(sessionId) {
  if (typeof sessionId !== 'string' || !RE_SESSION_ID.test(sessionId)) {
    throw new TypeError('Invalid sessionId');
  }
  const encode = /[A-Z:]/.test(sessionId) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/.test(sessionId);
  const base = encode ? `~${createHash('sha256').update(sessionId).digest('hex')}` : sessionId;
  return `${base}.events.jsonl`;
}

/**
 * Default live v2 events directory inside the out-of-repo state directory.
 */
export function defaultEventsDir(stateDir) {
  return join(resolve(stateDir), 'events');
}

function assertEventsDirOutsideCheckout(eventsDir, repoPath) {
  if (!repoPath) return;
  const absRepo = resolve(repoPath);
  const gitRoot = checkoutRoot(absRepo);
  if (!isPathOutsideCheckout(eventsDir, absRepo) || !isPathOutsideCheckout(eventsDir, gitRoot)) {
    throw new Error(`Refused event storage inside repository checkout (${gitRoot}): ${eventsDir}`);
  }
}

function checkPrivateRegularFile(targetPath) {
  const stat = lstatSync(targetPath, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid()))) {
    throw new Error(`Expected a regular event file without symlinks or additional hard links at ${targetPath}`);
  }
  return stat;
}

/**
 * Create a local JSONL store for live v2 `ModulatorEvent` objects strictly outside the
 * repository checkout (`<stateDir>/events/<safeSessionId>.events.jsonl`).
 * Rejects paths inside the repository checkout fail-closed.
 */
export function createPiEventStore({ stateDir, eventsDir = null, repoPath = process.cwd() } = {}) {
  const resolvedEventsDir = eventsDir
    ? resolve(eventsDir)
    : stateDir
      ? defaultEventsDir(stateDir)
      : null;
  if (!resolvedEventsDir) {
    throw new TypeError('createPiEventStore requires stateDir or eventsDir');
  }
  const resolvedStateDir = stateDir ? resolve(stateDir) : resolve(resolvedEventsDir, '..');
  assertEventsDirOutsideCheckout(resolvedEventsDir, repoPath);
  const location = canonicalizeRepoPath(resolvedEventsDir);
  const checkLocation = () => {
    const stat = lstatSync(resolvedEventsDir, { throwIfNoEntry: false });
    if (canonicalizeRepoPath(resolvedEventsDir) !== location ||
        (stat && (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))))) {
      throw new Error('Expected a private events directory without symlinks (mode 0700)');
    }
  };
  checkLocation();

  function filePathForSession(sessionId) {
    return join(resolvedEventsDir, safeSessionEventsFileName(sessionId));
  }

  function readFileEvents(filePath, expectedSessionId = null) {
    checkLocation();
    const stat = checkPrivateRegularFile(filePath);
    if (!stat) return [];
    const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let raw;
    try {
      const opened = fstatSync(fd);
      if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1 || !opened.isFile()) {
        throw new Error('Event file changed while opening');
      }
      raw = readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
    if (raw && !raw.endsWith('\n')) throw new Error('Incomplete event log');
    const out = [];
    for (const [idx, line] of raw.split('\n').entries()) {
      if (!line.trim()) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new Error(`Invalid JSON in event log ${filePath} line ${idx + 1}`);
      }
      const check = validateEvent(parsed);
      if (!check.ok) {
        throw new Error(`Invalid v2 event in ${filePath} line ${idx + 1}: ${check.errors.join('; ')}`);
      }
      if (expectedSessionId !== null && parsed.session_id !== expectedSessionId) {
        throw new Error(`Session mismatch in event log ${filePath} line ${idx + 1}`);
      }
      if (filePathForSession(parsed.session_id) !== filePath || (out.length && parsed.seq <= out.at(-1).seq)) {
        throw new Error('Invalid event session or sequence');
      }
      out.push(parsed);
    }
    return out;
  }

  const cursors = new Map();
  function nextSequence(sessionId) {
    checkLocation();
    const path = filePathForSession(sessionId);
    const stat = checkPrivateRegularFile(path);
    const cached = cursors.get(sessionId);
    if (stat && cached && stat.dev === cached.dev && stat.ino === cached.ino && stat.size === cached.size) {
      return cached.next;
    }
    return (readFileEvents(path, sessionId).at(-1)?.seq ?? -1) + 1;
  }

  return {
    stateDir: resolvedStateDir,
    eventsDir: resolvedEventsDir,
    filePathForSession,
    nextSequence,

    write(event) {
      checkLocation();
      const check = validateEvent(event);
      if (!check.ok) {
        throw new Error(`Refused to persist invalid v2 event:\n- ${check.errors.join('\n- ')}`);
      }
      mkdirSync(resolvedEventsDir, { recursive: true, mode: 0o700 });
      checkLocation();
      const target = filePathForSession(event.session_id);
      return withStoreLock(target + '.lock', () => {
        if (event.seq < nextSequence(event.session_id)) throw new Error('Stale event sequence');
        const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);
        const fd = openSync(target, flags, 0o600);
        try {
          const stat = fstatSync(fd);
          const current = checkPrivateRegularFile(target);
          if (!stat.isFile() || stat.nlink !== 1 || current?.dev !== stat.dev || current.ino !== stat.ino) {
            throw new Error(`Unsafe event file at ${target}`);
          }
          if (stat.mode & 0o077) fchmodSync(fd, 0o600);
          const line = JSON.stringify(event) + '\n';
          appendFileSync(fd, line);
          cursors.set(event.session_id, {
            next: event.seq + 1, dev: stat.dev, ino: stat.ino, size: stat.size + Buffer.byteLength(line),
          });
        } finally {
          closeSync(fd);
        }
        return target;
      });
    },

    readSession(sessionId) {
      return readFileEvents(filePathForSession(sessionId), sessionId);
    },

    readAll() {
      checkLocation();
      if (!existsSync(resolvedEventsDir)) return [];
      const files = readdirSync(resolvedEventsDir)
        .filter((f) => f.endsWith('.events.jsonl'))
        .sort()
        .map((f) => join(resolvedEventsDir, f));
      const all = [];
      for (const file of files) {
        for (const event of readFileEvents(file)) all.push(event);
      }
      return all;
    },
  };
}

const START_MESSAGE_TYPE = 'modulator-start';

/** Details of the messages with start rules in a list of Pi session entries. */
function startMessages(entries = []) {
  return entries.flatMap(entry =>
    entry.type === 'custom_message' && entry.customType === START_MESSAGE_TYPE && Array.isArray(entry.details?.rule_ids)
      ? [entry.details] : []);
}

/** What can hold a reminder in a list of Pi session entries: the tool results and the start messages. */
function reminderCarriers(entries) {
  return new Set([
    ...startMessages(entries).map(({ role }) => `start:${role}`),
    ...entries.flatMap(({ type, customType, details, message }) => {
      if (type === 'custom_message' && customType === REMINDER_MESSAGE_TYPE && Array.isArray(details?.call_ids)) {
        return details.call_ids.map((id) => `steer:${boundedCallId(id)}`);
      }
      return type === 'message' && message.role === 'toolResult' ? [`call:${boundedCallId(message.toolCallId)}`] : [];
    }),
  ]);
}

// A shared prefix must not merge two long provider call IDs.
export function boundedCallId(id) {
  const value = String(id);
  return value.length > 128 ? sha256Prefixed(value) : value;
}

function normalizeUsage(usage) {
  const result = {};
  if (!usage) return result;
  const fields = {
    input_tokens: usage.input_tokens ?? usage.input,
    output_tokens: usage.output_tokens ?? usage.output,
    cache_read_tokens: usage.cache_read_tokens ?? usage.cacheRead,
    cache_write_tokens: usage.cache_write_tokens ?? usage.cacheWrite,
    spend_usd: usage.spend_usd ?? usage.cost?.total,
    elapsed_ms: usage.elapsed_ms,
  };
  for (const [key, value] of Object.entries(fields)) {
    if (Number.isFinite(value) && value >= 0) result[key] = key === 'spend_usd' ? value : Math.floor(value);
  }
  return result;
}

function sanitizeSessionId(raw, fallback = 'pi-session') {
  const cleaned = String(raw ?? '').replace(/[^A-Za-z0-9._:-]/g, '-').replace(/^[^A-Za-z0-9]+/, '');
  const out = cleaned.slice(0, 128);
  return RE_SESSION_ID.test(out) ? out : fallback;
}

function sanitizePhase(raw, fallback = 'chat') {
  const cleaned = String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9._:-]/g, '-')
    .replace(/^[^a-z0-9]+/, '');
  const out = cleaned.slice(0, 64);
  return RE_PHASE.test(out) ? out : fallback;
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

export function extractPathFromInput(input, cwd = null) {
  if (!input || typeof input !== 'object') return undefined;
  const candidate = input.path ?? input.file ?? input.file_path ?? input.target;
  if (typeof candidate !== 'string' || !candidate.length) return undefined;
  return (cwd ? projectPath(cwd, candidate) : candidate).slice(0, 4096);
}

export function extractCommandFromInput(toolName, input) {
  if (!input || typeof input !== 'object') return undefined;
  if (toolName !== 'bash' && typeof input.command !== 'string') return undefined;
  return typeof input.command === 'string' && input.command.length > 0
    ? input.command.slice(0, 32768)
    : undefined;
}

// Rules and checks know one shell tool, `bash`. Pi's `powershell` takes the same input and returns
// the same result, so only its commands need another reading.
function shellToolName(hostTool) {
  return hostTool === 'powershell' ? 'bash' : hostTool;
}

/** The command in the syntax that the checks read, or null when its effect is not known. */
function readableCommand(hostTool, command) {
  return hostTool === 'powershell' && command ? powerShellToPosix(command) : command ?? null;
}

function syncMutatedInput(target, normalized) {
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(normalized, key)) {
      delete target[key];
    }
  }
  for (const [key, value] of Object.entries(normalized)) {
    target[key] = value;
  }
}

function formatModelLabel(model) {
  if (!model) return 'unknown-model';
  if (typeof model === 'string') return model.trim() || 'unknown-model';
  if (typeof model === 'object') {
    const provider = typeof model.provider === 'string' ? model.provider.trim() : '';
    const id = typeof model.id === 'string' ? model.id.trim() : '';
    if (provider && id) return `${provider}/${id}`;
    if (id) return id;
  }
  return 'unknown-model';
}

function defaultPhaseForRole(role, reviewDepth = 0) {
  if (role === 'build') return 'build-1';
  if (role === 'review') return reviewDepth > 0 ? ISOLATED_REVIEW_PHASE : 'review-1';
  return 'chat';
}

/** The role for the status line, with the phase only when it says more, such as `build/repair-1`. */
export function roleAndPhase(role, phase) {
  return phase === role || phase === defaultPhaseForRole(role) ? role : `${role}/${phase}`;
}

/**
 * Determine whether the engine currently has any open (unresolved) obligations
 * for `sessionId`. Used to gate ordinary `chat` replies without blocking normal chat.
 */
function detectOpenObligations(engine, sessionId) {
  if (typeof engine?.hasOpenObligations === 'function') {
    return Boolean(engine.hasOpenObligations(sessionId));
  }
  if (typeof engine?.getOpenObligations === 'function') {
    return engine.getOpenObligations(sessionId).length > 0;
  }
  if (typeof engine?.getRecords !== 'function') return false;
  const records = engine.getRecords();
  const latestByObligation = new Map();
  for (const rec of records) {
    if (rec.session_id !== sessionId) continue;
    if (!rec.opportunity?.obligation_armed) continue;
    const key = rec.opportunity.obligation_id || `${rec.opportunity.rule_id}:${rec.opportunity.seq}`;
    latestByObligation.set(key, rec);
  }
  for (const rec of latestByObligation.values()) {
    const status = rec.response?.status;
    const cleared = rec.response?.cleared_finish_gate === true;
    if (!cleared && status !== 'within_window' && status !== 'late_pass' && status !== 'none') {
      return true;
    }
  }
  return false;
}

/**
 * Create a Pi Modulator v2 hook session controller wired to an Engine and Pi Adapter.
 * Can be attached to a real Pi `ExtensionAPI` via `attachToPi(pi)` OR driven directly
 * by a scripted Pi session harness in tests.
 */
export function createPiHookController({
  adapter,
  engine,
  cwd = adapter?.getCwd?.() ?? process.cwd(),
  role: initialRole = 'chat',
  mode: initialMode = null,
  taskId = null,
  parentSessionId = null,
  reviewDepth = 0,
  clock = () => Date.now(),
  eventSink = null,
  onEventError = null,
  retainEvents = true,
  observeTypeScript = true,
  observeElixir = true,
  fileRules = [], // Active rules with `files_edited`.
  stackRoles = null, // Roles that need stack digests. Null means every role.
  initialSeq = 0,
  baselineTree = null, // The Git tree at the start of a build that began with uncommitted changes.
  getActiveTools = null, // Names of the tools the model can call now. Omit when unknown.
  reviewBrief = null, // Describes the change for a review the user starts. Omit for other reviews.
  onEvent = null,
  onDelivery = null,
  // For a host that shows the user what Modulator does. An outcome can come with a later event than its decision.
  onDecision = null, // (event, decision), before anything is delivered.
  onOutcomes = null, // (outcomes)
  onToolResultActivity = null, // (outcomes, tool with a built-in note or null), after handing off the result or steer.
  onFinishResult = null,
  onExtraCheck = null, // (name, result) after a second look, witness check or witness replay, also if it was skipped.
  onUserSteer = null,
  rejectionHelp = 'Call modulator_complete_build with rejected_findings. For a requirement conflict, use { "finding": <number>, "requirement": "<exact words from the spec or the user>" }. For a factual error, use { "finding": <number>, "evidence": "<path>:<line>: <exact source text, 8+ characters>" }. The user must verify your interpretation.',
  // Null where every repair is reviewed again, so that the builder need not list its fixes.
  fixHelp = 'If you had several findings to answer, list the numbers of the ones you fixed in fixed_findings when you call modulator_complete_build.',
  secondLookModel = null,
  secondLookRunner = null, // Asks another model once where a reviewed build may still be wrong.
  // Runs executable checks by other models: { models, replacesReview, search(params), replay(found, params) }.
  witness = null,
  disabledRules = [], // Also turns off built-in guards, see `config/builtin-guards.mjs`.
  onReviewSkipped = (message) => process.stderr.write(`modulator: ${message}\n`),
  onWarning = onReviewSkipped,
} = {}) {
  if (!adapter || typeof adapter.getCapabilities !== 'function' || typeof adapter.applyDecision !== 'function') {
    throw new TypeError('createPiHookController requires a valid Pi adapter');
  }
  if (!engine || typeof engine.evaluate !== 'function' || typeof engine.reportDelivery !== 'function') {
    throw new TypeError('createPiHookController requires a valid Engine');
  }

  if (initialMode && RUN_MODE_SET.has(initialMode)) {
    adapter.setMode(initialMode);
  }

  const caps = adapter.getCapabilities();
  const trackShellEdits = engine.usesDetector?.('edits_unchecked') ?? true;
  const maxElapsedMs = caps.budgets?.parent_task_limits?.max_elapsed_ms ?? null;

  let sessionCwd = cwd;
  let sessionId = sanitizeSessionId('pi-session');
  let role = ROLE_SET.has(initialRole) ? initialRole : 'chat';
  let phase = defaultPhaseForRole(role, reviewDepth);
  let model = 'unknown-model';
  let startedAtMs = clock();
  let turn = 0;
  let seq = Number.isSafeInteger(initialSeq) && initialSeq >= 0 ? initialSeq : 0;
  let started = false;
  let repairRound = 0;
  let reviewRound = 0;
  let diffReads = new Map();
  let buildStart = null; // Where HEAD was before the commits a review must still cover.
  let pausedAt = null;
  let reviewScope = null; // What the review of the current finish attempt must cover.
  const reviewedRevisions = new Set();
  let stackSession;
  let watchingStacks = false;
  const untrackedStacks = new Map(); // Stack name to the reason its checks are off.
  let turnCallIndex = 0;
  let plannedTurnCallCount = 1;
  let pendingTurnTailMessages = [];
  const pendingUserSteers = [];
  // Role to the IDs of its start rules in the system prompt.
  let systemPromptRules = new Map();
  // The start event of a reload or resume that found this role's start rules in an earlier message.
  let inheritedStart = null;
  // Roles that need no message with start rules, for example because they have none.
  let startedRoles = new Set();
  let pendingUsage = {};
  let compactedReminders = []; // Events whose reminders a compaction removed. The next event reports them.
  let startMetadata = {};
  let engineMode = null;
  let cancellationRecorded = false;
  // The review whose findings the builder has not answered yet.
  let openReview = null;
  let answeredReview = null; // How the builder answered a review, kept while a second look is open.
  let secondLookUsed = false; // Once per session, whatever came of it.
  let extraCheckAbort = null; // Stops the second look or witness check that is running.
  let nextWitnessModel = 0; // Each model looks for witnesses once per session.
  let openWitnesses = null; // Keep all frozen probes for replay and the latest failures for an unchanged finish.
  let witnessSearched = false; // A search ran since the last accepted finish.
  let witnessedChange; // The change that finish accepted.
  let lastReviewFailure = null;
  let lastReviewFailureRevision = null;
  let finalMessage = null; // The last assistant message. Settling does not receive it.
  let verdictRefused = false; // The completion tool refused a verdict and has not accepted one since.
  let settleContinued = false; // Settling already asked for one more reply in this run.
  const reviewSkipsTold = new Set();
  let unresolvedTold = null; // The unresolved checks of the last finish, if the user was warned.
  let lastObservedRevision = null;
  const nextSessionSeq = new Map();
  const openCalls = new Map();
  const emittedEvents = [];

  // $0-LLM stuck-repair Tabu ledger state (active for configured model families / env opt-in).
  const editedFilesSinceLastVerify = new Set();
  const passedCaseHistory = new Set();
  const failedVerifyAttempts = [];
  let attemptCount = 0;
  let tabuDeliveries = 0;
  let lastTabuTurn = -10;

  // $0-LLM partial-read state coherence radar state (universal in active build mode).
  const readDirectory = new Map();
  const storedReads = new Map();

  const fisheyeOutlinesSeen = new Set(); // Once per file revision.
  const guardKeysSeen = new Map(); // What each built-in guard already reported.
  const packCoveredBanners = new Set();

  // $0-LLM Rothermel scoped verify-after-edit & RDEPS affected test cone state (1-shot finish gate).
  const rothermelEditedSinceCheck = new Set();
  const rothermelAllEditedSources = new Set();
  const rothermelLastCheckedContent = new Map();
  const rothermelVerifiedTests = new Set();
  let rothermelRefusals = 0;

  const guardOn = (id) => isGuardEnabled(id, { model, disabledRules });

  /** Add the note of a built-in guard, unless it is off, already reported this or reached its limit. */
  function addGuardNote(notes, id, build) {
    const seen = guardKeysSeen.get(id) ?? new Set();
    if (seen.size >= MAX_GUARD_NOTES || !guardOn(id)) return;
    const hit = build();
    if (!hit || seen.has(hit.key)) return;
    guardKeysSeen.set(id, seen.add(hit.key));
    notes.push(hit.text);
  }

  function stopCapture(error) {
    eventSink = null;
    if (!onEventError) throw error;
    onEventError(error);
  }

  function elapsedMs() {
    return Math.max(0, Math.floor(clock() - startedAtMs));
  }

  function shellFact() {
    return getActiveTools && { has_shell: getActiveTools().some((name) => SHELL_TOOLS.has(shellToolName(name))) };
  }

  function nextSeq() {
    nextSessionSeq.set(sessionId, seq + 1);
    return seq++;
  }

  function makeTimestamp() {
    return new Date(clock()).toISOString();
  }

  function addUsage(usage) {
    for (const [key, value] of Object.entries(normalizeUsage(usage))) {
      pendingUsage[key] = (pendingUsage[key] ?? 0) + value;
    }
  }

  function recordAndValidateEvent(event) {
    // Attach assistant usage to the next engine event exactly once.
    addUsage(event.usage);
    if (Object.keys(pendingUsage).length) event.usage = pendingUsage;
    else delete event.usage;
    pendingUsage = {};
    if (compactedReminders.length) event.compacted_reminders = compactedReminders;
    compactedReminders = [];
    if (event.review_result) event.review_result = withoutFindingDetails(event.review_result);
    const check = validateEvent(event);
    if (!check.ok) {
      throw new Error(`Pi adapter built invalid v2 event (${event?.type}):\n- ${check.errors.join('\n- ')}`);
    }
    // Without a current digest, deduplicate by the last observed change. A
    // successful native edit still identifies a new revision when Git fails.
    const git = event.observations?.git;
    if (git?.review_sha256) lastObservedRevision = git.review_sha256;
    else if (git?.dirty === false) lastObservedRevision = null;
    else if (git?.diff_sha256) lastObservedRevision = git.diff_sha256;
    else if (event.type === 'tool_result' && ['edit', 'write'].includes(event.tool) &&
        !event.is_error && !event.timed_out && !event.cancelled) lastObservedRevision = event.seq;
    noteUntrackedStacks(event.observations?.facts);
    if (retainEvents) emittedEvents.push(structuredClone(event));
    if (eventSink?.write) {
      try {
        eventSink.write(structuredClone(event));
      } catch (error) {
        stopCapture(error);
      }
    }
    if (typeof onEvent === 'function') onEvent(event);
    return event;
  }

  async function evaluateAndDeliver(event, deliveryCtx, reportActivity = true) {
    const decision = engine.evaluate(event);
    onDecision?.(event, decision);
    const outcomes = await adapter.applyDecision(decision, event, deliveryCtx);
    if (outcomes.length > 0) {
      engine.reportDelivery(outcomes);
      onDelivery?.(event, decision.actions, outcomes);
      if (reportActivity) onOutcomes?.(outcomes);
    }
    return { decision, outcomes };
  }

  function settleTells(callId, reason, reportActivity = true) {
    const { messages, outcomes } = adapter.settleTells(sessionId, callId, reason);
    if (outcomes.length) {
      engine.reportDelivery(outcomes);
      if (reportActivity) onOutcomes?.(outcomes);
    }
    return { messages, outcomes };
  }

  function abandonPending(reason) {
    const outcomes = adapter.failPendingTells(sessionId, reason);
    if (outcomes.length) engine.reportDelivery(outcomes);
    // Start rules that no prompt has carried yet were taken out again.
    if (!Object.keys(adapter.getStartPrefixSections(sessionId)).length) systemPromptRules.clear();
    pendingTurnTailMessages = [];
    adapter.abortInFlightReviews(sessionId, new Error(reason));
    extraCheckAbort?.abort();
  }

  /** Delete the probes of the open witness check. */
  function dropWitnesses() {
    openWitnesses?.found.dispose();
    openWitnesses = null;
  }

  /** Stop a running second look or witness check, and delete its files. */
  function endExtraChecks() {
    extraCheckAbort?.abort();
    dropWitnesses();
  }

  /** Extra checks by other models run only in an active build that is not itself a review. */
  function allowsExtraChecks() {
    return role === 'build' && adapter.getMode() === 'active' && adapter.getAllowReviewCalls() && !(startMetadata.review_depth > 0);
  }

  function formatStatusLine() {
    const currentMode = adapter.getMode();
    if (currentMode === 'off') return 'modulator: off';
    const modeTag = currentMode === 'silent' ? ' [silent]' : '';
    const reviewTag = adapter.getAllowReviewCalls() ? '' : ' [no-review]';
    return `modulator: ${roleAndPhase(role, phase)}${modeTag}${reviewTag}`;
  }

  function updateUiStatus(ctx) {
    if (ctx?.hasUI && typeof ctx?.ui?.setStatus === 'function') {
      ctx.ui.setStatus('modulator', formatStatusLine());
    }
  }

  function isSuppressedReview(rec) {
    return rec.mode === 'active' && rec.opportunity.action_type === 'review' && rec.decision.status === 'suppressed';
  }

  /** Explain why a build finished without a due review when automatic reviews were enabled. */
  function describeSkippedReview(decision) {
    if (role !== 'build') return null;
    const skipped = decision.records?.find(isSuppressedReview);
    if (!skipped) {
      return decision.review_undetermined && !reviewScope?.problem
        ? 'Git could not provide a complete diff of the changes' : null;
    }
    const reason = skipped.decision.suppression_reason;
    if (PARENT_LIMIT_REASONS[reason]) return PARENT_LIMIT_REASONS[reason];
    const checks = [...new Set((decision.remaining_gaps ?? []).filter(gap => gap.blocks_review).map(gap => gap.rule_id))];
    if (checks.length) return `finish checks are still unresolved (${checks.join(', ')})`;
    if (lastReviewFailure) return `the last review attempt did not complete (${lastReviewFailure})`;
    if (reason === 'cooldown') return 'the review rule is waiting for its cooldown to end';
    if (reason === 'conflict_recursive_review') return 'the review depth limit does not allow a review here';
    return 'the limit on automatic reviews for this session was reached';
  }

  /** Tell the user once per revision that it was accepted without a review. */
  function tellReviewSkipped(reason, ctx) {
    if (reviewSkipsTold.has(lastObservedRevision)) return;
    reviewSkipsTold.add(lastObservedRevision);
    warnUser(`The current changes did not get a self-review: ${reason}.`, ctx);
  }

  /** List the checks that a finish left open in its result, and warn the user once about them. */
  function reportUnresolvedChecks(result, ctx) {
    const { decision, reviewSkipReason } = result;
    if (adapter.getMode() !== 'active' || !(result.accepted || result.stopped)) return;
    const gaps = decision?.remaining_gaps ?? [];
    result.unresolvedChecks = gaps.map(gap => ({
      ruleId: gap.rule_id, reason: gap.reason, message: gap.message, blocksReview: gap.blocks_review,
    }));
    const unresolved = describeUnresolvedChecks(gaps, lastObservedRevision);
    if (!unresolved) {
      unresolvedTold = null;
      if (reviewSkipReason) tellReviewSkipped(reviewSkipReason, ctx);
      return;
    }
    result.incompleteVerification = [
      unresolved.message,
      ...(reviewSkipReason ? ['The current changes did not get a self-review.'] : []),
    ].join('\n');
    if (reviewSkipReason) reviewSkipsTold.add(lastObservedRevision);
    if (unresolved.key !== unresolvedTold) warnUser(result.incompleteVerification, ctx);
    unresolvedTold = unresolved.key;
  }

  function warnUser(message, ctx) {
    if (ctx?.hasUI) ctx.ui?.notify?.(`modulator: ${message}`, 'warning');
    else onWarning(message);
  }

  /** Commits made while HEAD moves on from here belong to the build. */
  function trackCommits() {
    if (started && role === 'build') buildStart ??= markHead(sessionCwd);
  }

  // A role that needs no digest does not pay for it. Once a role does, keep watching: a check
  // that runs in a later role still answers an open obligation.
  function watchStacks() {
    untrackedStacks.clear();
    watchingStacks = !stackRoles || stackRoles.has(role);
    stackSession = createStackSession(watchingStacks ? { observeTypeScript, observeElixir, fileRules } : {});
  }

  function noteUntrackedStacks(facts = {}) {
    const files = stackSession.fileChecks.map(({ ruleId, prefix }) => [ruleId, prefix]);
    for (const [stack, prefix] of [['TypeScript', 'ts'], ['Elixir', 'elixir'], ...files]) {
      const reason = facts[`${prefix}_inputs_untracked`] ?? facts[`${prefix}_checker_missing`];
      if (reason) untrackedStacks.set(stack, reason);
      else if (facts[`${prefix}_input_digest`]) untrackedStacks.delete(stack);
    }
  }

  function switchRole(next) {
    if (role === 'build' && next !== 'build' && buildStart) {
      // Remember pending changes before another role can mix them with its own commits.
      const { git } = captureGitObservation(sessionCwd);
      const scope = git && captureReviewScope(sessionCwd, buildStart, git);
      pausedAt = {
        head: git?.head_sha,
        pending: scope?.revision ?? scope?.commits ?? buildStart.interrupted?.pending,
        uncertain: !scope || Boolean(scope.problem || buildStart.interrupted?.uncertain),
      };
    }
    role = next;
    phase = defaultPhaseForRole(role, reviewDepth);
    verdictRefused = false;
    if (role === 'build' && pausedAt) {
      const now = markHead(sessionCwd);
      if (now.head !== pausedAt.head) {
        buildStart = now;
        if (pausedAt.pending || pausedAt.uncertain) buildStart.interrupted = pausedAt;
      }
      pausedAt = null;
    }
    trackCommits();
    if (started && !watchingStacks) {
      watchStacks();
      const facts = {};
      captureStackObservations({
        cwd: sessionCwd, eventType: 'start', ...stackSession.contexts(), facts, missing: [], testRuns: [],
      });
      noteUntrackedStacks(facts);
    }
  }

  // ---------------- Lifecycle Handlers ----------------

  async function onSessionStart(event = {}, ctx = {}) {
    if (started) abandonPending('Session changed before delivery');
    sessionCwd = ctx.cwd ?? cwd;
    const rawSessionId =
      event.session_id ??
      ctx.sessionManager?.getSessionId?.() ??
      sessionId;
    sessionId = sanitizeSessionId(rawSessionId);

    if (event.role && ROLE_SET.has(event.role)) {
      role = event.role;
      phase = defaultPhaseForRole(role, reviewDepth);
    }
    if (event.phase) phase = sanitizePhase(event.phase, phase);
    if (event.mode && RUN_MODE_SET.has(event.mode)) {
      adapter.setMode(event.mode);
    }
    if (typeof event.allowReviewCalls === 'boolean') {
      adapter.setAllowReviewCalls(event.allowReviewCalls);
    }

    model = formatModelLabel(event.model ?? ctx.model ?? model);
    startedAtMs = clock();
    turn = 0;
    seq = Math.max(nextSessionSeq.get(sessionId) ?? 0, started ? 0 : (Number.isSafeInteger(initialSeq) && initialSeq >= 0 ? initialSeq : 0));
    pendingUsage = {};
    compactedReminders = [];
    cancellationRecorded = false;
    repairRound = 0;
    reviewRound = 0;
    openReview = null;
    answeredReview = null;
    secondLookUsed = false;
    dropWitnesses();
    nextWitnessModel = 0;
    witnessSearched = false;
    witnessedChange = undefined;
    lastReviewFailure = null;
    lastReviewFailureRevision = null;
    finalMessage = null;
    verdictRefused = false;
    settleContinued = false;
    reviewSkipsTold.clear();
    lastObservedRevision = null;
    diffReads = new Map();
    buildStart = null;
    pausedAt = null;
    reviewedRevisions.clear();
    watchStacks();
    turnCallIndex = 0;
    plannedTurnCallCount = 1;
    pendingTurnTailMessages = [];
    startedRoles = new Set();
    inheritedStart = null;
    systemPromptRules = new Map(adapter.getMode() === 'active' ? [[role, new Set()]] : []);
    openCalls.clear();
    pendingUserSteers.length = 0;
    editedFilesSinceLastVerify.clear();
    passedCaseHistory.clear();
    failedVerifyAttempts.length = 0;
    attemptCount = 0;
    tabuDeliveries = 0;
    lastTabuTurn = -10;
    readDirectory.clear();
    storedReads.clear();
    fisheyeOutlinesSeen.clear();
    guardKeysSeen.clear();
    packCoveredBanners.clear();
    rothermelEditedSinceCheck.clear();
    rothermelAllEditedSources.clear();
    rothermelLastCheckedContent.clear();
    rothermelVerifiedTests.clear();
    rothermelRefusals = 0;
    adapter.resetSession(sessionId, sessionCwd);
    started = true;
    engineMode = null;
    startMetadata = {
      ...(taskId || event.task_id ? { task_id: String(taskId ?? event.task_id).slice(0, 128) } : {}),
      parent_session_id: parentSessionId ?? event.parent_session_id ?? null,
      review_depth: event.review_depth ?? reviewDepth,
    };

    const currentMode = adapter.getMode();
    if (currentMode === 'off') {
      updateUiStatus(ctx);
      return { started: true, mode: 'off', event: null, decision: null, outcomes: [] };
    }

    return emitSessionStart(currentMode, ctx, event.facts);
  }

  /** Emit the start of the session or of a new mode, without rules that a visible start message already has. */
  async function emitSessionStart(currentMode, ctx, facts) {
    // The start message of an earlier run or pack reload can still be in the conversation.
    const sent = startMessages(ctx?.sessionManager?.buildContextEntries?.()).filter(message => message.role === role);
    const result = await emitStart(currentMode, ctx, {
      facts, delivery: { sentStartRules: new Set(sent.flatMap(message => message.rule_ids)) },
    });
    if (sent.length) inheritedStart = { role, seq: result.event.seq };
    return result;
  }

  // The v2 event contract carries mode only on start. Re-entering a mode
  // keeps the session ID, sequence, accounting and original review depth.
  async function emitStart(currentMode, ctx, { facts = null, delivery = {} } = {}) {
    trackCommits();
    if (eventSink?.nextSequence) {
      try {
        seq = Math.max(seq, eventSink.nextSequence(sessionId));
      } catch (error) {
        stopCapture(error);
      }
    }
    const observations = captureObservationsForEvent({
      cwd: sessionCwd,
      eventType: 'start',
      disabledRules,
      role,
      elapsedMs: elapsedMs(),
      maxElapsedMs,
      extraFacts: facts,
      // A role switch has already started watching the stack inputs.
      ...(delivery.startAsMessage ? { tsContext: null, elixirContext: null, fileChecks: [] } : stackSession.contexts()),
    });

    const startEvent = recordAndValidateEvent({
      schema_version: SCHEMA_VERSIONS.EVENT,
      session_id: sessionId,
      phase,
      role,
      turn,
      seq: nextSeq(),
      type: 'start',
      model,
      call_id: null,
      start: {
        mode: currentMode,
        ...startMetadata,
        prompt_prefix_sha256: adapter.getPromptPrefixSha256(sessionId),
      },
      observations,
      timestamp: makeTimestamp(),
    });

    const deliveryCtx = adapter.createDeliveryContext(delivery);
    const { decision, outcomes } = await evaluateAndDeliver(startEvent, deliveryCtx);
    if (currentMode === 'active' && !delivery.startAsMessage) {
      const queued = outcomes.filter(({ status }) => status === 'proposed').map(({ rule_id }) => rule_id);
      if (queued.length) systemPromptRules.set(role, new Set(queued));
    }
    engineMode = currentMode;
    updateUiStatus(ctx);
    return { started: true, mode: currentMode, event: startEvent, decision, outcomes, messages: deliveryCtx.turnTailMessages };
  }

  /**
   * Start rules of a role the user switched to, once per role. They go in a message after the prompt:
   * for providers that take one system prompt, a new section would change the cached start of the conversation.
   * The review brief always goes here, also after a start in `review`: the checkout can change before the first
   * prompt, and a resumed session would get a different system prompt.
   */
  async function startSwitchedRole(ctx) {
    const brief = role === 'review' ? reviewBrief : null;
    const inSystemPrompt = systemPromptRules.has(role) && inheritedStart?.role !== role;
    if (!started || role === 'chat' || startedRoles.has(role) || (inSystemPrompt && !brief)) return null;
    const context = ctx.sessionManager?.buildContextEntries?.();
    if (startMessages(context).some(message => message.role === role)) return null;
    const { outcomes, messages } = await emitStart(adapter.getMode(), ctx, {
      facts: brief ? { review_brief: brief() } : null,
      delivery: { startAsMessage: true, sentStartRules: systemPromptRules.get(role) },
    });
    // Pi saves the message only when the run starts, so with a session an aborted run gets it again.
    if (!messages.length || !context) startedRoles.add(role);
    if (!messages.length) return null;
    return {
      customType: START_MESSAGE_TYPE,
      content: messages.join('\n\n'),
      display: false,
      details: { role, rule_ids: outcomes.filter(({ status }) => status === 'delivered').map(({ rule_id }) => rule_id) },
    };
  }

  /**
   * Find the reminders that a compaction removed from the context. The rules can send them again at their
   * next trigger. A copy that Pi has not saved, for example because the call still runs, is not lost.
   * Reminders in the system prompt survive a compaction.
   */
  function onSessionCompact(_event = {}, { sessionManager } = {}) {
    if (!started || !sessionManager?.buildContextEntries) return;
    const saved = reminderCarriers(sessionManager.getEntries());
    const inContext = reminderCarriers(sessionManager.buildContextEntries());
    const isLost = carrier => saved.has(carrier) && !inContext.has(carrier);
    const lost = engine.getRecords().filter(({ session_id, role: from, opportunity, delivery }) => {
      if (session_id !== sessionId || opportunity.action_type !== 'tell' || delivery.prompt_position === 'start_prefix' ||
          !['proposed', 'delivered'].includes(delivery.status)) return false;
      const callCarrier = typeof onUserSteer === 'function' ? `steer:${opportunity.call_id}` : `call:${opportunity.call_id}`;
      return isLost(opportunity.event_type === 'start' ? `start:${from}` : callCarrier);
    });
    const seqs = lost.map(({ opportunity }) => opportunity.seq);
    if (inheritedStart && isLost(`start:${inheritedStart.role}`)) seqs.push(inheritedStart.seq);
    compactedReminders = [...new Set(seqs)];
    adapter.forgetStartRules(sessionId, compactedReminders);
    startedRoles.clear();
  }

  /**
   * Continue an earlier build at `turns`: rebuild limits, cooldowns, open checks and
   * the last review from its events. Nothing is delivered and no tool runs again.
   * Returns the last review whose verdict still applies, or null.
   */
  function restore(events, turns) {
    turn = turns;
    if (adapter.getMode() === 'off') return null;
    let lastReview = null;
    const { git: current } = captureGitObservation(sessionCwd);
    // The last call that could change files stands for changes that no event recorded.
    const unrecorded = stackSession.restore(events, [...(current?.changed_files ?? []), ...(current?.untracked_files ?? [])]);
    const lastChange = events.findLast(event => event.type === 'tool_result' && ['bash', 'edit', 'write'].includes(event.tool));
    const history = events.filter(event => event.type !== 'start');
    const lastChangeIndex = history.lastIndexOf(lastChange);
    const diffs = [];
    const seqs = new Map(); // Saved sequence number to the one in this run.
    let readCurrentDiff = false;
    for (const [index, saved] of history.entries()) {
      // Earlier cost and time do not count toward this run's limits.
      const { usage, ...event } = structuredClone(saved);
      if (event.observations) delete event.observations.elapsed_ms;
      if (event.review_result) delete event.review_result.usage;
      if (event.model) event.model = model;
      if (event.path) {
        // An older session, or one without events, has the path as the model wrote it.
        const path = projectPath(sessionCwd, event.path);
        for (const file of event.observations?.file_excerpts ?? []) if (file.path === event.path) file.path = path;
        event.path = path;
      }
      if (lastChangeIndex >= 0 && index >= lastChangeIndex && Object.keys(unrecorded).length) {
        if (saved === lastChange) {
          event.observations = { ...event.observations, facts: { ...event.observations?.facts, ...unrecorded } };
        }
        // A saved result or finish must not disable a check restored from readable inputs.
        for (const stack of ['ts', 'elixir', ...stackSession.fileChecks.map(({ prefix }) => prefix)]) {
          if (unrecorded[`${stack}_input_digest`]) delete event.observations?.facts?.[`${stack}_inputs_untracked`];
        }
      }
      event.session_id = sessionId;
      event.seq = nextSeq();
      seqs.set(saved.seq, event.seq);
      if (event.compacted_reminders) {
        event.compacted_reminders = event.compacted_reminders.flatMap(seq => seqs.get(seq) ?? []);
      }
      recordAndValidateEvent(event);
      const { actions } = engine.evaluate(event);
      const reviewRan = history[index + 1]?.review_result;
      if (actions.length) {
        engine.reportDelivery(actions.map(({ record_id, rule_id, action_type }) => ({
          record_id, rule_id, injected_bytes: 0,
          ...(action_type === 'review' && !reviewRan
            ? { status: 'failed', failure_reason: 'The saved session has no result for this review' }
            : { status: 'delivered' }),
        })));
      }

      const { git } = event.observations ?? {};
      if (git?.diff_sha256 && git.diff_read_sha256 === git.diff_sha256 && git.diff_sha256 === current?.diff_sha256) {
        readCurrentDiff = true;
      }
      if (event.type === 'tool_result' && event.exit_code === 0 && !event.truncated && isGitDiffCommand(event.command)) {
        diffs.push(event.output_excerpt);
      }
      if (event.review_result) {
        reviewRound += 1;
        const { verdict } = event.review_result;
        if (verdict !== 'pass') repairRound += 1;
        if (verdict === 'pass' || verdict === 'needs-fix') {
          lastReview = event.review_result;
          if (git?.review_sha256) reviewedRevisions.add(git.review_sha256);
        }
        if (verdict === 'needs-fix') openReview = unanswered(event.review_result, currentChange(git));
      } else if (event.type === 'finish' && event.finish_status === 'accepted') {
        openReview = null;
        if (lastReview?.verdict !== 'pass') lastReview = null;
      }
    }
    if (repairRound) phase = sanitizePhase(`repair-${repairRound}`);

    captureGitObservation(sessionCwd, { diffReads, diffOutput: diffs.join('\n'), diffTruncated: readCurrentDiff });
    // A diff never prints untracked files. Whether they existed when it was read is
    // known only when a saved observation matches the current changes.
    if (!readCurrentDiff) for (const path of current?.untracked_files ?? []) diffReads.delete(path);
    return lastReview;
  }

  async function onModelSelect(event = {}, ctx = {}) {
    model = formatModelLabel(event.model ?? ctx.model ?? model);
    updateUiStatus(ctx);
    return { model };
  }

  async function onInput(event = {}, ctx = {}) {
    const text = typeof event.text === 'string' ? event.text.trim() : '';
    const skillMatch = /^\/skill:modulator-(build|review)\b/.exec(text);
    if (skillMatch) {
      switchRole(skillMatch[1]);
      updateUiStatus(ctx);
      return { action: 'continue' };
    }

    const cmdMatch = /^\/modulator(?:\s+(.+))?$/.exec(text);
    if (cmdMatch) {
      await handleCommand(cmdMatch[1] ?? 'status', ctx);
    }
    return { action: 'continue' };
  }

  async function handleCommand(args = '', ctx = {}) {
    const [verb = 'status'] = String(args).trim().split(/\s+/).filter(Boolean);
    if (verb === 'off' || verb === 'silent' || verb === 'active') {
      if (verb !== 'active') {
        abandonPending('Adapter disabled before delivery');
        pendingUserSteers.length = 0;
        if (verb === 'off') openCalls.clear();
      }
      adapter.setMode(verb);
      if (started && verb !== 'off' && engineMode !== verb) {
        await emitSessionStart(verb, ctx);
      }
      updateUiStatus(ctx);
      ctx?.ui?.notify?.(`modulator: mode set to ${verb}`, 'info');
      return { ok: true, status: formatStatusLine() };
    }
    if (verb === 'chat' || verb === 'build' || verb === 'review') {
      switchRole(verb);
      updateUiStatus(ctx);
      ctx?.ui?.notify?.(`modulator: role set to ${verb}`, 'info');
      return { ok: true, status: formatStatusLine() };
    }
    if (verb === 'review-off' || verb === 'no-review') {
      adapter.setAllowReviewCalls(false);
      updateUiStatus(ctx);
      ctx?.ui?.notify?.('modulator: extra Review calls disabled', 'info');
      return { ok: true, status: formatStatusLine() };
    }
    if (verb === 'review-on') {
      adapter.setAllowReviewCalls(true);
      updateUiStatus(ctx);
      ctx?.ui?.notify?.('modulator: extra Review calls enabled', 'info');
      return { ok: true, status: formatStatusLine() };
    }
    if (verb === 'status') {
      ctx?.ui?.notify?.(formatStatusLine(), 'info');
      return { ok: true, status: formatStatusLine() };
    }
    ctx?.ui?.notify?.(
      `Unknown /modulator command "${verb}". Use: status, off, silent, active, chat, build, review, review-off, review-on`,
      'warning',
    );
    return { ok: false, status: formatStatusLine() };
  }

  async function onBeforeAgentStart(event = {}, ctx = {}) {
    cancellationRecorded = false;
    settleContinued = false;
    const currentMode = adapter.getMode();
    // Silent and off modes MUST NEVER mutate prompts or inject messages.
    if (currentMode === 'off' || currentMode === 'silent') {
      return undefined;
    }

    const startSections = adapter.getStartPrefixSections(sessionId);
    if (Object.keys(startSections).length > 0) {
      if (!event.systemPromptOptions) event.systemPromptOptions = {};
      // Patch ONLY systemPromptOptions.sections with the frozen start prefix;
      // NEVER replace raw systemPrompt string or alter start prefix mid-session.
      event.systemPromptOptions.sections = {
        ...(event.systemPromptOptions.sections ?? {}),
        ...startSections,
      };
      settleTells(null);
    }

    const start = await startSwitchedRole(ctx);
    const tail = pendingTurnTailMessages.splice(0);
    if (!start && !tail.length) return undefined;
    return {
      message: {
        ...(start ?? { customType: 'modulator-turn-tail', display: false }),
        content: [...(start ? [start.content] : []), ...tail].join('\n\n'),
      },
    };
  }

  async function onTurnStart(event = {}) {
    turn += 1;
    turnCallIndex = 0;
    plannedTurnCallCount =
      typeof event.turnCallCount === 'number' && event.turnCallCount >= 1
        ? Math.floor(event.turnCallCount)
        : 1;
  }

  function onMessageEnd({ message } = {}) {
    if (message?.role !== 'assistant' || adapter.getMode() === 'off') return;
    finalMessage = message;
    // Pi sends the completed assistant message before the tool batch. The
    // turn_end boundary is too late to annotate calls or budget their cost.
    addUsage(message.usage);
    const content = Array.isArray(message.content) ? message.content : [];
    const count = content.filter(block => block?.type === 'toolCall').length;
    if (count) plannedTurnCallCount = count;
  }

  function onTurnEnd() {
    plannedTurnCallCount = 1;
    const queued = pendingUserSteers.splice(0);
    if (!queued.length || adapter.getMode() !== 'active' || cancellationRecorded) return;
    const content = formatModulatorNotes(queued.flatMap(({ notes }) => notes));
    const callIds = [...new Set(queued.map(({ callId }) => callId).filter(Boolean))];
    onUserSteer(content, { call_ids: callIds });
    for (const { outcomes, noteTool } of queued) onToolResultActivity?.(outcomes, noteTool);
  }

  // Pi returns a blocked call as an immediate error and skips tool_result.
  // Close the event pair for replay without treating it as tool execution.
  function blockCall(call, reason) {
    const { call_id, tool, call_index, turn_call_count } = call;
    settleTells(call_id, 'Tool call blocked before delivery');
    openCalls.delete(call_id);
    const denied = recordAndValidateEvent({
      schema_version: SCHEMA_VERSIONS.EVENT,
      session_id: call.session_id, phase: call.phase, role: call.role, turn: call.turn,
      seq: nextSeq(), type: 'tool_result', model: call.model,
      call_id, tool, call_index, turn_call_count,
      ...(call.path ? { path: call.path } : {}),
      ...(call.command ? { command: call.command } : {}),
      is_error: true, exit_code: null,
      ...captureOutputSummary(reason),
      observations: { elapsed_ms: elapsedMs(), facts: { tool_blocked: true } },
      timestamp: makeTimestamp(),
    });
    const decision = engine.evaluate(denied);
    if (decision.mode === 'active' && decision.actions.length) {
      engine.reportDelivery(decision.actions.map(({ record_id, rule_id }) => ({
        record_id, rule_id, status: 'failed', injected_bytes: 0,
        failure_reason: 'Blocked calls have no executable tool result',
      })));
    }
    return { block: true, reason };
  }

  async function onToolCall(event = {}) {
    const currentMode = adapter.getMode();
    if (currentMode === 'off') return undefined;

    if (!started) {
      await onSessionStart({}, {});
    }
    if (turn === 0) turn = 1;

    const callId = boundedCallId(event.toolCallId ?? `call-${seq + 1}`);
    const hostTool = String(event.toolName ?? 'unknown').slice(0, 128);
    const toolName = shellToolName(hostTool);
    const inputObj = event.input && typeof event.input === 'object' && !Array.isArray(event.input)
      ? event.input
      : {};
    const callIdx = typeof event.callIndex === 'number' ? event.callIndex : turnCallIndex++;
    const turnCount = Math.max(
      1,
      typeof event.turnCallCount === 'number' ? event.turnCallCount : Math.max(plannedTurnCallCount, callIdx + 1),
    );
    const pathVal = extractPathFromInput(inputObj, sessionCwd);
    const rawCommand = extractCommandFromInput(toolName, inputObj);
    const readable = readableCommand(hostTool, rawCommand);
    const commandVal = readable ?? rawCommand;

    const prevEditContent =
      role === 'build' &&
      currentMode === 'active' &&
      (toolName === 'edit' || toolName === 'write') &&
      Boolean(pathVal) &&
      ['unread-coherence', 'codegen-provenance', ...EDIT_GUARDS.map(([id]) => id)].some(guardOn)
        ? readBoundedCheckoutText(sessionCwd, pathVal)
        : null;

    openCalls.set(callId, {
      hostTool,
      input: structuredClone(inputObj),
      path: pathVal,
      command: commandVal,
      callIndex: callIdx,
      turnCallCount: turnCount,
      startedAtMs: clock(),
      startDigests: stackSession.beforeCall(sessionCwd, toolName, readable, hostTool === 'powershell'),
      prevEditContent,
    });

    const observations = captureObservationsForEvent({
      cwd: sessionCwd,
      eventType: 'tool_call',
      role,
      tool: toolName,
      path: pathVal ?? null,
      command: readable,
      elapsedMs: elapsedMs(),
      maxElapsedMs,
    });

    const v2Event = recordAndValidateEvent({
      schema_version: SCHEMA_VERSIONS.EVENT,
      session_id: sessionId,
      phase,
      role,
      turn,
      seq: nextSeq(),
      type: 'tool_call',
      model,
      call_id: callId,
      tool: toolName,
      input: structuredClone(inputObj),
      ...(pathVal ? { path: pathVal } : {}),
      ...(commandVal ? { command: commandVal } : {}),
      call_index: callIdx,
      turn_call_count: turnCount,
      observations,
      timestamp: makeTimestamp(),
    });

    const deliveryCtx = adapter.createDeliveryContext({ toolInput: structuredClone(inputObj) });
    await evaluateAndDeliver(v2Event, deliveryCtx);

    // Silent mode: strictly zero changes to tool input or execution.
    if (currentMode === 'silent') {
      return undefined;
    }

    if (deliveryCtx.block?.block) {
      return blockCall(v2Event, deliveryCtx.block.reason);
    }

    if (deliveryCtx.inputRewrite && deliveryCtx.toolInput) {
      syncMutatedInput(inputObj, deliveryCtx.toolInput);
      const tracked = openCalls.get(callId);
      if (tracked) {
        tracked.input = structuredClone(deliveryCtx.toolInput);
        tracked.path = extractPathFromInput(deliveryCtx.toolInput, sessionCwd);
        tracked.command = extractCommandFromInput(toolName, deliveryCtx.toolInput);
        const updated = readableCommand(hostTool, tracked.command);
        tracked.startDigests = stackSession.beforeCall(sessionCwd, toolName, updated, hostTool === 'powershell');
      }
      // Transformed input already passed adapter.runApprovalCheck inside applyDecision.
      return undefined;
    }

    if (
      guardOn('fisheye-read') &&
      role === 'build' &&
      currentMode === 'active' &&
      toolName === 'read' &&
      pathVal
    ) {
      const snap = computeFisheyeReadSnap(sessionCwd, pathVal, inputObj.offset, inputObj.limit);
      if (snap) {
        const nextInput = { ...inputObj, offset: snap.offset, limit: snap.limit };
        syncMutatedInput(inputObj, nextInput);
        const tracked = openCalls.get(callId);
        if (tracked) tracked.input = structuredClone(nextInput);
      }
    }

    // Run the same adapter safety/approval check on direct calls before execution.
    const directApproval = await adapter.runApprovalCheck({
      tool: toolName,
      input: inputObj,
      isTransformed: false,
      event: v2Event,
    });
    if (!directApproval.approved) {
      return blockCall(v2Event, directApproval.reason || 'Tool call rejected by adapter safety check');
    }

    return undefined;
  }

  async function onToolResult(event = {}) {
    const currentMode = adapter.getMode();
    if (currentMode === 'off') {
      if (event.toolCallId) {
        const id = boundedCallId(event.toolCallId);
        openCalls.delete(id);
        settleTells(id, 'Adapter disabled before delivery');
      }
      return undefined;
    }

    if (!started) {
      await onSessionStart({}, {});
    }
    if (turn === 0) turn = 1;

    const callId = boundedCallId(event.toolCallId ?? `call-${seq + 1}`);
    const tracked = openCalls.get(callId) ?? null;
    openCalls.delete(callId);

    const hostTool = String(event.toolName ?? tracked?.hostTool ?? 'unknown').slice(0, 128);
    const toolName = shellToolName(hostTool);
    const inputObj = event.input && typeof event.input === 'object' ? event.input : tracked?.input ?? {};
    const pathVal = extractPathFromInput(inputObj, sessionCwd) ?? tracked?.path;
    const rawCommand = extractCommandFromInput(toolName, inputObj) ?? tracked?.command;
    const readable = readableCommand(hostTool, rawCommand);
    const commandVal = readable ?? rawCommand;
    const rawText = extractTextFromContent(event.content);
    const isError = Boolean(event.isError);
    const cancelled = Boolean(event.cancelled);
    // Pi drops `structuredContent`, and with it the exit code, when another extension replaces the
    // output. A shell result that is not an error exited with 0: Pi reports every failed, stopped
    // or timed-out command as an error.
    const rawExit = event.exitCode ?? event.details?.exitCode ?? event.structuredContent?.exit_code ??
      (toolName === 'bash' && !isError && !cancelled && !event.timedOut ? 0 : null);
    const exitCode = Number.isSafeInteger(rawExit) ? rawExit : null;
    const timedOut = Boolean(event.timedOut) ||
      (toolName === 'bash' && isError && exitCode === null && RE_COMMAND_TIMED_OUT.test(rawText));
    const outputSummary = captureOutputSummary(rawText);
    const checked = hostTool === 'powershell'
      ? readPowerShellResult(readable, exitCode, rawText, isError)
      : { command: readable, exitCode };

    const observations = captureObservationsForEvent({
      cwd: sessionCwd,
      eventType: 'tool_result',
      role,
      tool: toolName,
      path: pathVal ?? null,
      writtenContent: inputObj.content,
      command: checked.command,
      commandUnreadable: Boolean(commandVal) && !checked.command,
      isError,
      exitCode: checked.exitCode,
      outputExcerpt: outputSummary.output_excerpt,
      outputText: rawText,
      toolInput: inputObj,
      cancelled,
      timedOut,
      elapsedMs: elapsedMs(),
      maxElapsedMs,
      diffReads,
      diffOutput: rawText,
      diffTruncated: Boolean(event.details?.truncation?.truncated),
      // A later commit removes these paths from the working tree diff at finish.
      includeGit: trackShellEdits && role === 'build' && SHELL_TOOLS.has(toolName) &&
        !isError && !cancelled && RE_SHELL_REWRITE.test(checked.command ?? ''),
      extraFacts: {
        ...shellFact(),
        ...frameworkFacts(engine, sessionCwd, role, toolName, pathVal, model),
        ...stackFileFacts(engine, sessionCwd, role, toolName, pathVal, inputObj, model),
      },
      ...stackSession.contexts(tracked?.startDigests, exitCode, checked.exitCode),
    });

    const v2Event = recordAndValidateEvent({
      schema_version: SCHEMA_VERSIONS.EVENT,
      session_id: sessionId,
      phase,
      role,
      turn,
      seq: nextSeq(),
      type: 'tool_result',
      model,
      call_id: callId,
      tool: toolName,
      ...(pathVal ? { path: pathVal } : {}),
      ...(commandVal ? { command: commandVal } : {}),
      call_index: tracked?.callIndex ?? 0,
      turn_call_count: tracked?.turnCallCount ?? Math.max(1, plannedTurnCallCount),
      is_error: isError,
      exit_code: checked.exitCode,
      output_excerpt: outputSummary.output_excerpt,
      output_bytes: outputSummary.output_bytes,
      output_lines: outputSummary.output_lines,
      truncated: outputSummary.truncated,
      ...(cancelled ? { cancelled: true } : {}),
      ...(timedOut ? { timed_out: true } : {}),
      observations,
      ...(event.usage ? { usage: event.usage } : {}),
      timestamp: makeTimestamp(),
    });

    const originalContent = Array.isArray(event.content)
      ? event.content.map((b) => structuredClone(b))
      : [{ type: 'text', text: rawText }];

    const deliveryCtx = adapter.createDeliveryContext({
      toolResult: {
        text: rawText,
        content: originalContent,
        isError,
        keepText: event.keepText === true,
        // The test observer above sees only the original shell capture.
        retainedFailures: toolName === 'bash' && isError && exitCode > 0 && !cancelled && !timedOut &&
          event.details?.truncation?.truncated
          ? event.details.retainedFailures : undefined,
      },
    });

    const { decision, outcomes } = await evaluateAndDeliver(v2Event, deliveryCtx, false);

    // Silent mode: strictly zero mutations to tool result content, isError, or details.
    if (currentMode === 'silent') {
      settleTells(callId, 'Adapter disabled before delivery');
      return undefined;
    }

    const settledTells = settleTells(callId, null, false);
    const allNotes = [...settledTells.messages, ...deliveryCtx.appendedToolNotes];
    const initialNoteCount = allNotes.length;
    const wasTransformed = Boolean(deliveryCtx.toolResult?.transformed);

    if (
      role === 'build' &&
      currentMode === 'active' &&
      !cancelled &&
      !timedOut &&
      guardOn('stuck-repair-tabu-ledger')
    ) {
      if ((toolName === 'edit' || toolName === 'write') && !isError && pathVal) {
        editedFilesSinceLastVerify.add(pathVal);
      }
      if (toolName === 'bash') {
        const testRuns = Array.isArray(observations.test_runs) ? observations.test_runs : [];
        const failedRuns = testRuns.filter((tr) => tr.passed === false);
        const inlineVerifyFailure =
          failedRuns.length === 0 &&
          isError &&
          RE_VERIFY_CMD.test(checked.command ?? commandVal ?? '') &&
          RE_VERIFY_ERR.test(rawText);

        // Baseline checks teach us which cases passed. Only a new edit starts an attempt.
        if (editedFilesSinceLastVerify.size && (failedRuns.length > 0 || inlineVerifyFailure)) {
          const labels = [...new Set(failedRuns.flatMap((tr) => tr.failed_cases ?? []).map(testCaseName).filter(Boolean))];
          const regressed = labels.filter((label) => passedCaseHistory.has(label));
          const err = firstErrorLine(rawText);
          const sig = labels.length ? JSON.stringify(labels) : err || failedRuns[0]?.command || checked.command;
          const repeated = sig && failedVerifyAttempts.some((a) => a.sig === sig);
          failedVerifyAttempts.push({
            attempt: ++attemptCount,
            files: [...editedFilesSinceLastVerify].slice(0, 6),
            failed: labels.slice(0, 5),
            regressed: regressed.slice(0, 4),
            err,
            sig,
          });
          if (failedVerifyAttempts.length > 6) failedVerifyAttempts.shift();

          const stuck = regressed.length > 0 || repeated || attemptCount >= 3;
          if (turn > 1 && stuck && tabuDeliveries < 3 && turn - lastTabuTurn >= 2) {
            tabuDeliveries += 1;
            lastTabuTurn = turn;
            const rows = failedVerifyAttempts.map((a) => {
              const failPart = a.failed.length > 0 ? a.failed.join(', ') : (a.err || 'verification failed');
              const regPart = a.regressed.length > 0 ? ` [REGRESSED: ${a.regressed.join(', ')}]` : '';
              return `- Attempt ${a.attempt} (files: ${a.files.join(', ')}): FAIL ${failPart}${regPart}`;
            });
            allNotes.push(
              [
                'Stuck-repair tabu ledger (do not repeat falsified attempts or re-break passing checks):',
                ...rows,
                'Stop patching incrementally around your previous hypothesis. Re-read the relevant specification clauses directly, check what invariant all failing and previously passing tests must satisfy together, and try a genuinely different fix.',
              ].join('\n'),
            );
          }
        }
        if (testRuns.length > 0 || inlineVerifyFailure) editedFilesSinceLastVerify.clear();
        for (const tr of testRuns) {
          if (Array.isArray(tr.passed_cases)) {
            for (const c of tr.passed_cases) {
              const key = testCaseName(c);
              if (key && passedCaseHistory.size < 500) passedCaseHistory.add(key);
            }
          }
        }
      }
    }

    if (
      role === 'build' &&
      currentMode === 'active' &&
      !cancelled &&
      !timedOut &&
      !isError &&
      pathVal
    ) {
      if (toolName === 'read') {
        const startLine = Number.isInteger(inputObj.offset) && inputObj.offset >= 1 ? inputObj.offset : 1;
        const returnedLines = recordDeliveredRead(readDirectory, storedReads, {
          cwd: sessionCwd, path: pathVal, startLine, limit: inputObj.limit, rawText,
          truncation: event.details?.truncation, result: deliveryCtx.toolResult,
        });
        if (returnedLines > 0 && guardOn('fisheye-read')) {
          const outline = buildFisheyeOutlineNote(
            sessionCwd,
            pathVal,
            startLine,
            startLine + returnedLines - 1,
            fisheyeOutlinesSeen,
          );
          if (outline) allNotes.push(outline);
        }
        if (rawText) addGuardNote(allNotes, 'diff3-conflict', () => buildStage1ConflictNote(sessionCwd, pathVal, rawText));
      } else if ((toolName === 'edit' || toolName === 'write') && tracked?.prevEditContent != null) {
        const before = tracked.prevEditContent;
        const nextText = readBoundedCheckoutText(sessionCwd, pathVal);
        if (nextText != null) {
          if (toolName === 'edit') {
            adjustReadWindowsAfterEdit(readDirectory, pathVal, before, nextText);
            addGuardNote(allNotes, 'unread-coherence', () => buildUnreadCoherenceNote(pathVal, before, nextText, readDirectory));
          }
          for (const [id, build] of EDIT_GUARDS) {
            if (toolName === 'write' && NOT_AFTER_WRITE.has(id)) continue;
            addGuardNote(allNotes, id, () => build(sessionCwd, pathVal, before, nextText));
          }
        }
      }
    }

    if (
      role === 'build' &&
      currentMode === 'active' &&
      SHELL_TOOLS.has(toolName) &&
      isError &&
      !cancelled &&
      !timedOut &&
      rawText
    ) {
      addGuardNote(allNotes, 'esm-linker-facts', () => buildEsmLinkerFactsNote(sessionCwd, rawText));
    }

    if (
      role === 'build' &&
      currentMode === 'active' &&
      !cancelled &&
      !timedOut &&
      !isError &&
      (toolName === 'edit' || toolName === 'write') &&
      pathVal
    ) {
      addGuardNote(allNotes, 'codegen-provenance', () => {
        const hit = resolveCodegenProvenance(sessionCwd, pathVal, tracked?.prevEditContent ?? null);
        if (!hit?.bannerOnly) return hit;
        if (packCoveredBanners.has(hit.key)) return null;

        const saidByPack = decision.actions.some(action =>
          action.action_type === 'tell' &&
          action.pack_layer === 'stack' &&
          GENERATED_EDIT_RULE_PACKS.get(action.rule_id) === action.pack_id &&
          outcomes.some(outcome => outcome.record_id === action.record_id && outcome.status === 'delivered'));
        if (!saidByPack) return hit;

        // Remember the coverage across edits without spending a provenance note slot.
        packCoveredBanners.add(hit.key);
        return null;
      });
    }

    if (
      role === 'build' &&
      currentMode === 'active' &&
      SHELL_TOOLS.has(toolName) &&
      !isError &&
      !cancelled &&
      !timedOut &&
      commandVal
    ) {
      addGuardNote(allNotes, 'nonvacuous-test-guard', () => buildNonVacuousTestNote(commandVal, rawText));
    }

    if (
      guardOn('rothermel-verify') &&
      role === 'build' &&
      currentMode === 'active' &&
      !cancelled &&
      !timedOut
    ) {
      if ((toolName === 'edit' || toolName === 'write') && !isError && pathVal) {
        rothermelEditedSinceCheck.add(pathVal);
        rothermelAllEditedSources.add(pathVal);
        rothermelVerifiedTests.clear();
      } else if (SHELL_TOOLS.has(toolName) && !isError && commandVal) {
        const cls = classifyVerifiedTestsFromCommand(commandVal);
        if (cls.isTestRun) {
          for (const rel of rothermelEditedSinceCheck) {
            const snap = readBoundedCheckoutText(sessionCwd, rel);
            if (snap != null) rothermelLastCheckedContent.set(rel, snap);
          }
          rothermelEditedSinceCheck.clear();
          if (cls.isFullSuite) rothermelVerifiedTests.add('__FULL__');
          else for (const tp of cls.testPaths) rothermelVerifiedTests.add(tp);
        }
      }
    }

    const noteTool = allNotes.length > initialNoteCount ? toolName : null;
    const resultOutcomes = [...outcomes, ...settledTells.outcomes];
    const deliverViaSteer = typeof onUserSteer === 'function';
    const toolNotes = deliverViaSteer ? [] : allNotes;

    if (deliverViaSteer && allNotes.length > 0) {
      pendingUserSteers.push({ notes: allNotes, callId, outcomes: resultOutcomes, noteTool });
    } else {
      onToolResultActivity?.(resultOutcomes, noteTool);
    }

    if (!wasTransformed && toolNotes.length === 0) {
      return undefined;
    }

    const baseContent = wasTransformed
      ? deliveryCtx.toolResult.content
      : originalContent;

    const finalContent = [
      ...baseContent,
      ...toolNotes.map((text) => ({ type: 'text', text })),
    ];

    const existingDetails =
      event.details && typeof event.details === 'object' ? { ...event.details } : {};
    if (deliveryCtx.toolResult?.storedArtifactPath) {
      existingDetails.storedArtifactPath = deliveryCtx.toolResult.storedArtifactPath;
    }

    return {
      content: finalContent,
      isError, // Strictly preserved!
      details: existingDetails,
      ...(!wasTransformed && event.structuredContent !== undefined
        ? { structuredContent: event.structuredContent } : {}),
    };
  }

  async function onFinishAttempt(event = {}, ctx = {}) {
    const result = await finishWithReviewScope(event, ctx);
    if (event.verdict) verdictRefused = result.refused;
    onFinishResult?.(result);
    return result;
  }

  async function finishWithReviewScope(event, ctx) {
    reviewScope = null;
    const result = await attemptFinish(event, ctx);
    reportUnresolvedChecks(result, ctx);
    const scope = reviewScope;
    if (!scope) return result;
    // An earlier review can cover these changes when a session continues after it.
    if (reviewedRevisions.has(scope.revision)) result.alreadyReviewed = true;
    if (scope.revision && ['pass', 'needs-fix'].includes(result.reviewResult?.verdict)) reviewedRevisions.add(scope.revision);
    if (!result.accepted || result.mode === 'silent') return result;

    const { decision } = result;
    const reviewApplies = adapter.getAllowReviewCalls() && (decision.review_undetermined ||
      decision.records?.some(rec => rec.mode === 'active' && rec.opportunity.action_type === 'review'));
    const commitReason = scope.problem && reviewApplies ? scope.problem : null;
    if (commitReason) warnUser(`Commits made during this build did not get a self-review: ${commitReason}.`, ctx);
    // A commit arriving during verdict delivery still needs a review.
    if (scope.end && (scope.problem || !result.reviewSkipReason)) buildStart = scope.end;
    return commitReason ? { ...result, reviewSkipReason: result.reviewSkipReason ?? commitReason } : result;
  }

  /**
   * Handle a finish attempt (from explicit completion tool OR `agent_before_settle`).
   * Enforces `chat` vs `build`/`review` gating, combined finish refusals,
   * isolated-worktree same-model `Review`, review-result event recording, and repair return.
   */
  async function attemptFinish(event, ctx) {
    const currentMode = adapter.getMode();
    if (currentMode === 'off') {
      return { accepted: true, refused: false, mode: 'off' };
    }

    if (!started) {
      await onSessionStart({}, ctx);
    }
    if (turn === 0) turn = 1;

    const finishKind = event.finish_kind ?? (role === 'chat' ? 'reply' : role === 'review' ? 'review_verdict' : 'completion_tool');
    // Review verdicts and acceptance both evaluate pending obligations. Reuse the
    // attempt snapshot without forwarding the review brief or inventing a chat snapshot.
    const finishEvidence = finishStackEvidence;

    function recordAccepted(attempt, reason) {
      if (role === 'build') {
        openReview = null;
        dropWitnesses();
      }
      const accepted = recordAndValidateEvent({
        schema_version: SCHEMA_VERSIONS.EVENT,
        session_id: sessionId, phase, role, turn, seq: nextSeq(),
        type: 'finish', call_id: null, finish_status: 'accepted', finish_kind: finishKind,
        ...(reason ? { reason } : {}),
        observations: {
          ...captureObservationsForEvent({
            cwd: sessionCwd, eventType: 'finish', role, finishStatus: 'accepted',
            elapsedMs: elapsedMs(), maxElapsedMs,
          }),
          ...finishEvidence(attempt),
        },
        timestamp: makeTimestamp(),
      });
      engine.evaluate(accepted);
      return accepted;
    }

    const openObligations = role === 'chat' && detectOpenObligations(engine, sessionId);

    // Ordinary `chat` replies never trigger `Review` or heavy `build` finish gates
    // unless an open obligation exists.
    if (role === 'chat' && finishKind === 'reply' && !openObligations) {
      const acceptedEvent = recordAccepted(null, 'Ordinary chat reply completed with no open obligations');
      return { accepted: true, refused: false, chatBypass: true, event: acceptedEvent };
    }

    // Review selection consumes the session's allowance. Defer it for this
    // attempt only, while still evaluating the ordinary finish gates first.
    let rothermelReason;
    if (
      guardOn('rothermel-verify') &&
      role === 'build' &&
      currentMode === 'active' &&
      finishKind !== 'review_verdict' &&
      rothermelRefusals < 1
    ) {
      rothermelReason = evaluateRothermelVerifyGate({
        cwd: sessionCwd,
        editedSinceCheck: rothermelEditedSinceCheck,
        lastCheckedContent: rothermelLastCheckedContent,
        allEditedSources: rothermelAllEditedSources,
        verifiedTestFiles: rothermelVerifiedTests,
      });
    }

    // Witnesses come from another model and from running code, so a review by the build's own model adds little.
    const witnessReplacesReview = Boolean(witness?.replacesReview) && allowsExtraChecks();
    const observations = captureObservationsForEvent({
      cwd: sessionCwd,
      eventType: 'finish',
      role,
      finishStatus: 'attempt',
      elapsedMs: elapsedMs(),
      maxElapsedMs,
      diffReads,
      extraFacts: {
        ...(event.review_brief ? { review_brief: event.review_brief } : {}),
        ...(!adapter.getAllowReviewCalls() || witnessReplacesReview || rothermelReason ? { reviews_disabled: true } : {}),
        session_folder: resolveInsideCheckout(checkoutRoot(sessionCwd), sessionCwd, { literal: true }).relPath,
        ...shellFact(),
      },
      ...stackSession.contexts(),
    });
    const { git } = observations;
    // Without a complete diff the review is already reported as undetermined.
    if (role === 'build' && buildStart && git && (git.dirty === false || git.diff_sha256)) {
      reviewScope = captureReviewScope(sessionCwd, buildStart, git, baselineTree);
      if (reviewScope) {
        if (buildStart.interrupted && !reviewScope.problem) {
          reviewScope.problem = 'HEAD moved while another role was active';
          reviewScope.commits = buildStart.interrupted.pending;
        }
        if (reviewedRevisions.has(reviewScope.commits)) reviewScope.problem = null;
        if (reviewScope.problem || !git.dirty) {
          const end = markHead(sessionCwd);
          if (end.head === git.head_sha && (!end.entry || end.entry.startsWith(end.head))) reviewScope.end = end;
        }
        if (reviewScope.base) git.review_base_sha = reviewScope.base;
        if (reviewScope.revision) git.review_sha256 = reviewScope.revision;
        if (reviewScope.problem) git.unreviewable_commits = true;
      }
    }

    const activeRevision = currentChange(git);
    const sameFailedReview = Boolean(
      role === 'build' &&
      currentMode === 'active' &&
      lastReviewFailure &&
      activeRevision !== undefined &&
      activeRevision === lastReviewFailureRevision,
    );
    // Preview answers to reserve the next pass. A finish gate can still reject this edit.
    const pendingReview = openReview && role === 'build' && currentMode === 'active'
      ? structuredClone(openReview) : null;
    let reviewNotice;
    const answer = pendingReview
      ? answerOpenReview(pendingReview, event, git, message => { reviewNotice = message; })
      : null;
    if (sameFailedReview || answer?.refused) {
      observations.facts = { ...(observations.facts ?? {}), reviews_disabled: true };
    }

    const attemptEvent = recordAndValidateEvent({
      schema_version: SCHEMA_VERSIONS.EVENT,
      session_id: sessionId,
      phase,
      role,
      turn,
      seq: nextSeq(),
      type: 'finish',
      model,
      call_id: null,
      finish_status: 'attempt',
      finish_kind: finishKind,
      ...(event.verdict ? { verdict: event.verdict } : {}),
      ...(event.review_result ? { review_result: event.review_result } : {}),
      ...(event.reason ? { reason: String(event.reason).slice(0, 4000) } : {}),
      observations,
      ...(event.usage ? { usage: event.usage } : {}),
      timestamp: makeTimestamp(),
    });

    const attemptSession = sessionId;
    const deliveryCtx = adapter.createDeliveryContext({
      signal: event.signal ?? ctx.signal ?? null,
      finishEnds: event.finish_ends === true,
    });
    const { decision, outcomes } = await evaluateAndDeliver(attemptEvent, deliveryCtx);

    if (sessionId !== attemptSession) {
      return { accepted: false, refused: true, reason: 'Session changed during review' };
    }

    // Silent mode records the same terminal event without blocking completion.
    if (currentMode === 'silent') {
      recordAccepted(observations);
      return {
        accepted: true,
        refused: false,
        mode: 'silent',
        decision,
        outcomes,
      };
    }

    if (deliveryCtx.finishRefusal?.refused) {
      let refusalReason = deliveryCtx.finishRefusal.reason;
      if (
        guardOn('trace-test-flaw-slicer') &&
        role === 'review' &&
        currentMode === 'active' &&
        Array.isArray(deliveryCtx.finishRefusal.ruleIds) &&
        deliveryCtx.finishRefusal.ruleIds.includes('trace-test-flaw') &&
        event.review_result
      ) {
        const sliceSpec =
          typeof event.review_brief === 'string' && event.review_brief
            ? event.review_brief
            : typeof reviewBrief === 'function'
              ? String(reviewBrief() ?? '')
              : '';
        const sliceNote = buildTraceTestFlawSliceNote(sessionCwd, event.review_result, sliceSpec);
        if (sliceNote?.text) {
          refusalReason = [refusalReason, sliceNote.text].filter(Boolean).join('\n\n');
        }
      }
      return {
        accepted: false,
        refused: true,
        reason: refusalReason,
        ruleIds: deliveryCtx.finishRefusal.ruleIds,
        decision,
        outcomes,
      };
    }

    if (rothermelReason) {
      rothermelRefusals += 1;
      return { accepted: false, refused: true, hold: 'verify', reason: rothermelReason, decision, outcomes };
    }

    if (answer) {
      openReview = answer.refused ? pendingReview : null;
      if (reviewNotice) tellUser(ctx, reviewNotice);
      if (answer.refused) return { ...answer, decision, outcomes };
    }

    if (deliveryCtx.reviewOutcome) {
      const reviewOut = deliveryCtx.reviewOutcome;
      lastReviewFailure = reviewOut.ok
        ? null : String(reviewOut.failure_reason ?? 'unknown error').replace(/\s+/g, ' ').trim().slice(0, 300);
      lastReviewFailureRevision = reviewOut.ok ? null : activeRevision ?? null;
      if (reviewOut.review_result) {
        reviewRound += 1;
        const rr = reviewOut.review_result;
        const isTerminalVerdict = rr.verdict === 'pass' || rr.verdict === 'needs-fix';

        // Record structured `review_result` as an input event for deterministic replay.
        const reviewEvent = recordAndValidateEvent({
          schema_version: SCHEMA_VERSIONS.EVENT,
          session_id: sessionId,
          phase: sanitizePhase(`review-${reviewRound}`),
          role: 'review',
          turn,
          seq: nextSeq(),
          type: 'finish',
          call_id: null,
          finish_status: rr.verdict === 'cancelled'
            ? 'cancelled'
            : rr.verdict === 'timeout'
              ? 'timeout'
              : 'attempt',
          finish_kind: 'review_verdict',
          ...(isTerminalVerdict ? { verdict: rr.verdict } : {}),
          review_result: rr,
          ...(rr.error ? { reason: rr.error.slice(0, 4000) } : {}),
          ...(!isTerminalVerdict ? { incomplete_reason: `Isolated review ended with verdict "${rr.verdict}"` } : {}),
          observations: {
            elapsed_ms: elapsedMs(),
            ...(observations.git ? { git: observations.git } : {}),
            ...finishEvidence(observations),
          },
          timestamp: makeTimestamp(),
        });
        const verdictCtx = adapter.createDeliveryContext();
        await evaluateAndDeliver(reviewEvent, verdictCtx);

        if (!verdictCtx.finishRefusal && !reviewOut.needsRepair && rr.verdict === 'pass') {
          const reviewAnswer = answer ?? answeredReview;
          const rejected = event.rejected_findings?.length || reviewAnswer?.rejectedFindings?.length;
          const held = (rejected ? null : await takeSecondLook(event, ctx, decision, observations.git)) ??
            await takeWitnesses(event, ctx, decision, observations.git);
          if (held) {
            answeredReview = reviewAnswer;
            return { ...held, reviewResult: rr, decision, outcomes };
          }
          answeredReview = null;
          recordAccepted(observations);
          return {
            accepted: true,
            refused: false,
            reviewResult: rr,
            ...reviewAnswer,
            decision,
            outcomes,
          };
        }

        if (rr.verdict === 'needs-fix') {
          openReview = unanswered(rr, currentChange(observations.git));
        }
        // Return to builder for repair (needs-fix, failed, timeout, cancelled NEVER count as pass).
        if (rr.verdict === 'cancelled' && (cancellationRecorded || deliveryCtx.signal?.aborted)) {
          return { accepted: false, refused: true, reviewResult: rr, decision, outcomes };
        }
        repairRound += 1;
        phase = sanitizePhase(`repair-${repairRound}`);
        updateUiStatus(ctx);
        let verdictRefusalReason = verdictCtx.finishRefusal?.reason;
        if (
          guardOn('trace-test-flaw-slicer') &&
          currentMode === 'active' &&
          Array.isArray(verdictCtx.finishRefusal?.ruleIds) &&
          verdictCtx.finishRefusal.ruleIds.includes('trace-test-flaw')
        ) {
          const sliceNote = buildTraceTestFlawSliceNote(sessionCwd, rr, '');
          if (sliceNote?.slices?.length > 0) {
            verdictRefusalReason = [verdictRefusalReason, formatProductionCallChainSlices(sliceNote.slices)]
              .filter(Boolean)
              .join('\n\n');
          }
        }
        return {
          accepted: false,
          refused: true,
          reason: [
            verdictRefusalReason, reviewOut.repairPrompt,
            rr.verdict === 'needs-fix' && [fixHelp, `Reject incorrect findings with evidence. ${rejectionHelp}`].filter(Boolean).join(' '),
          ].filter(Boolean).join('\n') ||
            reviewOut.failure_reason || 'Isolated review did not pass.',
          reviewResult: rr,
          enteredRepairPhase: phase,
          decision,
          outcomes,
        };
      }

      // Explicit user opt-out for extra Review calls: record failed delivery, do not trap finish.
      if (reviewOut.optOut) {
        recordAccepted(observations, reviewOut.failure_reason);
        return {
          accepted: true,
          refused: false,
          reviewSkipped: true,
          reason: reviewOut.failure_reason,
          reviewResult: null,
          decision,
          outcomes,
        };
      }

      // Review could not launch (e.g. budget exhausted, recursive guard, no runner).
      return {
        accepted: false,
        refused: true,
        reason: reviewOut.failure_reason ?? 'Isolated review failed to launch.',
        reviewResult: null,
        reviewBlocked: true,
        decision,
        outcomes,
      };
    }

    if (deliveryCtx.turnTailMessages.length > 0) {
      pendingTurnTailMessages.push(...deliveryCtx.turnTailMessages);
    }

    const lookDue = witnessReplacesReview ? currentChange(observations.git) !== null
      : answer?.changedSinceReview && !answer.rejectedFindings.length;
    const reviewAnswer = answer ?? answeredReview;
    const held = (lookDue ? await takeSecondLook(event, ctx, decision, observations.git) : null) ??
      await takeWitnesses(event, ctx, decision, observations.git);
    if (held) {
      answeredReview = reviewAnswer;
      return { ...held, decision, outcomes };
    }
    answeredReview = null;

    // One rule may have hit its own limit while another was still eligible.
    const reviewsDisabled = observations.facts?.reviews_disabled === true && !witnessReplacesReview && !sameFailedReview;
    const optedOut = role === 'build' && reviewsDisabled && decision.records?.some(rec =>
      isSuppressedReview(rec) && rec.decision.suppression_reason === 'rule_disabled');
    // The quoted requirements stay out of the event log, like the spec itself.
    recordAccepted(observations, answer?.rejectedFindings.length
      ? `Builder rejected review findings: ${answer.rejectedFindings.map(r => r.number).join(', ')}`
      : optedOut ? REVIEW_OPT_OUT_REASON : undefined);
    const reviewSkipReason = witnessReplacesReview ? describeSkippedWitnesses(decision, observations.git)
      : sameFailedReview ? `the last review attempt did not complete (${lastReviewFailure})`
      : reviewsDisabled ? null : describeSkippedReview(decision);
    return {
      accepted: true,
      refused: false,
      ...(optedOut ? { reviewSkipped: true, reason: REVIEW_OPT_OUT_REASON, reviewResult: null } : {}),
      ...(reviewSkipReason ? { reviewSkipReason } : {}),
      ...reviewAnswer,
      decision,
      outcomes,
    };
  }

  /**
   * Run a check by another model within the limits of the build. `run` gets the project, the time left and
   * a signal, and resolves to a result or to `{ skipped }`. Returns that, or `{ stop }` with the finish
   * result if the build was cancelled, or `{ ended: true }` if the check no longer applies.
   */
  async function runExtraCheck(name, event, ctx, git, run, reference = null) {
    // A paid result can be withheld from the builder. Keep its usage and findings in
    // the study alongside the final skip reason. A null result is a duplicate.
    function finish(outcome, checked = outcome) {
      if (checked) onExtraCheck?.(name, {
        ...checked,
        model: checked.model ?? (reference ? splitThinking(reference).model : null),
        skipped: outcome.skipped ?? checked.skipped,
      });
      return outcome;
    }

    const limits = caps.budgets?.parent_task_limits ?? {};
    const maxSpendUsd = limits.max_spend_usd ?? Infinity;
    const accounting = adapter.getSessionAccounting(sessionId);
    const spentUsd = accounting.spentUsd + (pendingUsage.spend_usd ?? 0);
    if (spentUsd >= maxSpendUsd) return finish({ skipped: 'the spending limit was reached' });

    const session = sessionId;
    const finishSignal = event.signal ?? ctx.signal ?? null;
    const ownAbort = new AbortController();
    extraCheckAbort = ownAbort;
    let result;
    try {
      result = await run({
        root: checkoutRoot(sessionCwd),
        baseSha: git?.review_base_sha ?? null,
        buildModel: model,
        remainingMs: (maxElapsedMs ?? Infinity) - Math.max(elapsedMs(), accounting.spentMs),
        signal: finishSignal ? AbortSignal.any([finishSignal, ownAbort.signal]) : ownAbort.signal,
      });
    } catch (error) {
      result = { skipped: String(error?.message ?? error) };
    } finally {
      extraCheckAbort = null;
    }
    if (sessionId !== session) return finish({ stop: { accepted: false, refused: true, reason: `Session changed during the ${name}` } }, result);
    // Charged to the build with its next event.
    if (limits.charge_reviews_and_retries !== false) addUsage(result?.usage);
    if (cancellationRecorded || finishSignal?.aborted) {
      return finish({ stop: { accepted: false, refused: true, reason: `Cancelled during the ${name}` } }, result);
    }
    if (!result || ownAbort.signal.aborted || adapter.getMode() !== 'active' || role !== 'build') return finish({ ended: true }, result);
    if (!result.skipped && spentUsd + (result.usage?.spend_usd ?? 0) >= maxSpendUsd) return finish({ skipped: 'it reached the spending limit' }, result);
    return finish(result);
  }

  function tellCheckSkipped(name, reason, ctx) {
    warnUser(`The ${name} was skipped: ${reason.replace(/\s+/g, ' ').slice(0, 500)}.`, ctx);
  }

  /**
   * Ask the second model once where the reviewed change may still be wrong. Resolves to a result
   * that sends its picks to the builder, or to null when the build can end. A second look that
   * fails or finds nothing never holds a build that passed.
   */
  async function takeSecondLook(event, ctx, decision, git) {
    if (!secondLookRunner || secondLookUsed || !allowsExtraChecks() || decision.remaining_gaps?.length) return null;
    secondLookUsed = true;
    const look = await runExtraCheck('second look', event, ctx, git, secondLookRunner, secondLookModel);
    if (look.stop) return look.stop;
    if (look.ended) return null;
    if (!look.message) {
      if (!look.abstained) tellCheckSkipped('second look', look.skipped ?? 'it gave no answer', ctx);
      return null;
    }

    openReview = null;
    phase = 'second-look';
    updateUiStatus(ctx);
    return {
      accepted: false, refused: true, reason: look.message,
      secondLook: { model: look.model, mode: look.mode, picks: look.picks },
    };
  }

  /**
   * Give the builder the counterexamples that other models found and Modulator confirmed. After its
   * repair, run the same probes again: one that still fails holds the build once more, and only once.
   * Then the next model looks at the result. Resolves to a result that holds the build, or to null
   * when it can end. A search that fails or finds nothing never holds a build that passed.
   */
  async function takeWitnesses(event, ctx, decision, git) {
    if (!witness || !allowsExtraChecks() || decision.remaining_gaps?.length) return null;
    const change = currentChange(git);
    const hold = (reason, { model: by, witnesses }, replay) => {
      openReview = null;
      phase = 'witness';
      updateUiStatus(ctx);
      return {
        accepted: false, refused: true, reason,
        witness: {
          model: by, replay,
          witnesses: witnesses.map(({ section, quote, summary, runCmd, run }) => ({ section, quote, summary, command: runCmd, status: run.status })),
        },
      };
    };

    if (openWitnesses) {
      const { found, retried } = openWitnesses;
      let failing = openWitnesses.failing;
      // Without a change since the last message, the result is known and the builder made its decision.
      if (change !== openWitnesses.change) {
        const replay = await runExtraCheck('witness replay', event, ctx, git, params => witness.replay(found, params));
        if (replay.stop) return replay.stop;
        if (replay.skipped) tellCheckSkipped('witness replay', replay.skipped, ctx);
        failing = replay.witnesses ?? [];
        if (failing.length && !retried) {
          openWitnesses.retried = true;
          openWitnesses.change = change;
          openWitnesses.failing = failing;
          return hold(formatReplayMessage({ witnesses: failing }, found.witnesses.length, { cwd: sessionCwd }), { model: found.model, witnesses: failing }, true);
        }
      }
      if (failing.length) {
        warnUser(`These probes of ${found.model} still fail on the version checked. Check whether the task requires what they expect: ${
          failing.map(({ summary, runCmd }) => oneLine(summary || runCmd, 300)).join(' | ')}`, ctx);
      }
      dropWitnesses();
    }

    while (change !== null && allowsExtraChecks() && nextWitnessModel < witness.models.length) {
      const reference = witness.models[nextWitnessModel++];
      let found;
      const result = await runExtraCheck('witness check', event, ctx, git, async params => {
        found = await witness.search({ ...params, model: reference });
        return found;
      }, resolveWitnessModel(reference, model));
      // A duplicate returns null. It cannot cover a later build after a session reload.
      if (found !== null) witnessSearched = true;
      if (result.witnesses?.length) {
        openWitnesses = { found: result, failing: result.witnesses, change, retried: false };
        return hold(formatWitnessMessage(result, { cwd: sessionCwd }), result, false);
      }
      found?.dispose?.();
      if (result.stop) return result.stop;
      if (result.skipped) tellCheckSkipped(`witness check by ${reference}`, result.skipped, ctx);
    }
    return null;
  }

  /** Explain why an accepted change got neither a witness check nor the review that it replaces. */
  function describeSkippedWitnesses(decision, git) {
    const change = currentChange(git);
    const covered = witnessSearched || change === null || change === witnessedChange;
    witnessSearched = false;
    if (decision.remaining_gaps?.length && !covered) return 'finish checks are still unresolved';
    witnessedChange = change;
    return covered ? null : 'each witness model checks only one build per session';
  }

  function unanswered(result, reviewedDiff) {
    return {
      result, reviewedDiff, lastDiff: reviewedDiff,
      open: findingsToAnswer(result), rejected: [], fixed: [], refused: false, stopped: false,
    };
  }

  /** Identify the build's work. Committing or rebasing it without edits is not a repair. */
  function currentChange(git) {
    // A clean checkout has no diff. Missing or incomplete Git data cannot prove a repair.
    return reviewScope?.revision ?? reviewScope?.commits ?? git?.review_sha256 ?? (git?.dirty === false ? null : git?.diff_sha256);
  }

  /**
   * Check that each finding of the last review was answered.
   * A changed diff answers the last open finding, but with several
   * open it does not show which ones it fixes, so the builder must say. Refuses
   * once, then stops without accepting: a builder that cannot answer must not
   * loop, and must not finish either.
   */
  function answerOpenReview(review, { rejected_findings: rejections = [], fixed_findings: fixes = [], requirements = '' }, git, notify) {
    const diffSha256 = currentChange(git);
    const changed = diffSha256 !== undefined && diffSha256 !== review.lastDiff;
    const isRejected = number => review.rejected.some(r => r.number === number);
    // Undoing a partial repair invalidates its fixes, but not the builder's rejections.
    const repaired = diffSha256 !== undefined && diffSha256 !== review.reviewedDiff;
    if (!repaired && review.fixed.length) {
      review.open = findingsToAnswer(review.result).filter(number => !isRejected(number));
      review.fixed = [];
    }
    const problems = [];
    for (const { finding: number, requirement, evidence } of rejections) {
      if (!review.open.includes(number) || isRejected(number)) continue;
      if (evidence !== undefined) {
        if (requirement !== undefined) {
          problems.push(`Finding ${number}: give either a requirement or factual evidence, not both.`);
        } else if (citesSource(checkoutRoot(sessionCwd), evidence)) {
          review.rejected.push({ number, evidence, verified: false });
        } else {
          problems.push(`Finding ${number}: cite a repository-relative path, line number and at least 8 exact characters from that line.`);
        }
      } else if (quotesRequirement(requirement, requirements)) {
        review.rejected.push({ number, requirement: String(requirement) });
      } else {
        problems.push(`Finding ${number} was not rejected: "${requirement}" is not in the spec or the user's messages. Quote the requirement's own words, not only its ID.`);
      }
    }
    const failedRejection = number => rejections.some(r => r.finding === number);
    const unrejected = review.open.filter(number => !isRejected(number));
    const changeAnswersAll = changed && (fixHelp === null || unrejected.length === 1);
    const open = unrejected.filter(number => failedRejection(number) ||
      !repaired || !(changeAnswersAll || fixes.includes(number)));
    review.fixed.push(...unrejected.filter(number => !open.includes(number)));

    if (open.length === 0) {
      const { result, rejected } = review;
      if (rejected.length) {
        const details = rejected.map(r => {
          const reason = r.evidence ? `Factual rejection (unverified): ${r.evidence}` : `Requirement quoted: "${r.requirement}"`;
          return `${describeFinding(result, r.number)}\n${reason}`;
        });
        notify(`modulator: the builder rejected these review findings. Check each rejection.\n${details.join('\n')}`);
      }
      return { rejectedFindings: rejected, reportedFixes: review.fixed, changedSinceReview: diffSha256 !== review.reviewedDiff };
    }

    // A later attempt must answer what is still open, not repeat this change.
    review.open = open;
    if (changed) review.lastDiff = diffSha256;
    const list = open.map(number => describeFinding(review.result, number)).join('\n');
    if (!review.refused) {
      review.refused = true;
      return {
        accepted: false, refused: true, hold: 'findings',
        reason: [
          'Cannot finish yet. These review findings are neither fixed nor rejected:', list, ...problems,
          ['Fix each correct finding.', fixHelp, rejectionHelp].filter(Boolean).join(' '),
          'If you finish again without doing either, the build stops and the user is told that these findings are open.',
        ].join('\n'),
      };
    }
    if (!review.stopped) {
      review.stopped = true;
      notify(`modulator: the build stopped and was not accepted. These review findings are still open:\n${list}\nTell the agent to fix them, or which ones to skip.`);
    }
    return {
      accepted: false, refused: true, stopped: true,
      reason: ['Build stopped, not accepted. These review findings are still open:', list, ...problems].join('\n'),
    };
  }

  function tellUser(ctx, message) {
    if (ctx?.hasUI) ctx.ui.notify(message, 'warning');
    else if (ctx?.hasUI === false) process.stderr.write(message + '\n');
  }

  /**
   * Ask for one more reply after the output limit cut one off. Pi has already retried where it
   * can. The agent did not choose to stop, so this is not a finish attempt: finish checks and
   * a paid self-review would judge unfinished work.
   */
  function continueCutOffReply(event, ctx) {
    if (adapter.getMode() !== 'active') return undefined;
    const limits = caps.budgets?.parent_task_limits;
    const spentUsd = adapter.getSessionAccounting(sessionId).spentUsd + (pendingUsage.spend_usd ?? 0);
    // Counted in the session's own entries, so reloading or resuming it does not reset the limit.
    const used = ctx.sessionManager.getEntries().filter(entry => entry.customType === CUT_OFF_ENTRY).length;
    // Without any output the context is full, and another request cannot help.
    const noOutput = !finalMessage.content?.length && !finalMessage.usage?.output;
    if (used >= MAX_CUT_OFF_CONTINUATIONS || noOutput || spentUsd >= (limits?.max_spend_usd ?? Infinity) ||
        elapsedMs() >= (maxElapsedMs ?? Infinity)) {
      warnUser(`The ${role} stopped before it finished, because the last reply reached the model's output limit.`, ctx);
      return undefined;
    }
    return {
      entries: [...(Array.isArray(event.entries) ? event.entries : []), {
        type: 'custom_message',
        customType: CUT_OFF_ENTRY,
        content: 'Your last reply reached the output limit before it called a tool or finished. Keep your reasoning short. Make the next tool call now, or give your final answer if the work is done.',
        display: false,
      }],
      continue: true,
    };
  }

  /**
   * Pi `agent_before_settle` hook: translates an agent settle into a finish attempt.
   */
  async function onAgentBeforeSettle(event = {}, ctx = {}) {
    const currentMode = adapter.getMode();
    if (currentMode === 'off') return undefined;

    if (event.outcome === 'aborted' || event.outcome === 'error' || ctx.signal?.aborted) {
      if (!cancellationRecorded) {
        await onCancelOrTimeout({
          kind: ctx.signal?.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled',
          reason: event.outcome === 'error' ? 'Agent ended with an error' : 'Agent aborted',
        });
      }
      return undefined;
    }
    if (role !== 'chat' && finalMessage?.stopReason === 'length') return continueCutOffReply(event, ctx);

    const entries = Array.isArray(event.entries) ? event.entries : [];
    const continueWith = content => {
      settleContinued = true;
      return {
        entries: [
          ...entries,
          { type: 'custom_message', customType: 'modulator-finish-refusal', content, display: false },
        ],
        continue: true,
      };
    };

    // The build that starts an isolated review checks its verdict, so only a review without a parent is checked here.
    let review = role === 'review' && !startMetadata.review_depth ? reviewFinishFields(finalMessage, sessionId) : null;
    if (review && verdictRefused) {
      if (currentMode === 'active' && !settleContinued) {
        return continueWith('Modulator refused your last verdict, and a verdict in a reply does not replace it. Submit your complete verdict with modulator_complete_review.');
      }
      review = null;
    }

    const finish = review
      ? { finish_kind: 'review_verdict', ...review, finish_ends: settleContinued }
      : { finish_kind: role === 'chat' ? 'reply' : 'stop' };
    const result = await onFinishAttempt(finish, ctx);
    if (review) verdictRefused = false; // Another reply can correct a verdict given in a reply.
    if (currentMode === 'silent' || adapter.getMode() !== 'active' || cancellationRecorded ||
        ctx.signal?.aborted) return undefined;
    if (finish.finish_ends) {
      const open = (result.decision?.actions ?? []).filter(action => action.action_type === 'refuse').map(action => action.message);
      if (open.length) warnUser(`The review ended with an unresolved check of its verdict: ${open.join('\n')}`, ctx);
    }
    if (result.accepted || result.stopped) {
      if (!result.unresolvedChecks?.length) return undefined;
      // A custom entry is saved and appears in JSON output, but is never sent to the model.
      return {
        entries: [...entries, {
          type: 'custom', customType: 'modulator-unresolved-checks', data: { checks: result.unresolvedChecks },
        }],
      };
    }
    return continueWith(review
      ? `${result.reason}\nThen give your complete verdict again: call modulator_complete_review, or reply with only the JSON.`
      : result.reason);
  }

  /**
   * Observe session cancellation or timeout distinctly from an accepted finish.
   * Aborts any in-flight isolated review so its worktree is immediately cleaned up.
   */
  async function onCancelOrTimeout({
    kind = 'cancelled',
    reason = null,
    missingObservations = [],
    incompleteReason = null,
  } = {}) {
    const currentMode = adapter.getMode();
    const finishStatus = kind === 'timeout' ? 'timeout' : 'cancelled';
    cancellationRecorded = true;
    abandonPending(reason || ('Session ' + finishStatus));
    pendingUserSteers.length = 0;

    if (currentMode === 'off') {
      openCalls.clear();
      return { event: null, mode: 'off' };
    }

    const unclosed = [...openCalls.keys()];
    openCalls.clear();

    const missing = missingObservations.filter(Boolean).map(item => String(item).slice(0, 256));
    if (unclosed.length > 0) {
      for (const id of unclosed) missing.push('unclosed_tool_calls:' + id);
    }

    const ev = recordAndValidateEvent({
      schema_version: SCHEMA_VERSIONS.EVENT,
      session_id: sessionId,
      phase,
      role,
      turn,
      seq: nextSeq(),
      type: 'finish',
      call_id: null,
      finish_status: finishStatus,
      finish_kind: 'stop',
      reason: String(reason ?? `Session ended by ${finishStatus}`).slice(0, 4000),
      incomplete_reason: String(
        incompleteReason ??
          (unclosed.length > 0
            ? `Session ${finishStatus} with ${unclosed.length} unclosed tool call(s)`
            : `Session ${finishStatus} before completion`),
      ).slice(0, 500),
      observations: {
        elapsed_ms: elapsedMs(),
        ...(maxElapsedMs > 0 ? { budget_elapsed_share: Number((elapsedMs() / maxElapsedMs).toFixed(6)) } : {}),
        ...(missing.length > 0 ? { missing_observations: [...new Set(missing)] } : {}),
      },
      timestamp: makeTimestamp(),
    });

    const decision = engine.evaluate(ev);
    return { event: ev, decision, unclosedCalls: unclosed };
  }

  /**
   * Attach all lifecycle hooks and the `/modulator` command onto a Pi `ExtensionAPI` object.
   */
  function attachToPi(pi) {
    pi.on('session_start', (event, ctx) => onSessionStart(event, ctx));
    pi.on('session_shutdown', () => {
      abandonPending('Session ended before delivery');
      endExtraChecks();
      pendingUserSteers.length = 0;
      openCalls.clear();
      started = false;
    });
    pi.on('session_compact', (event, ctx) => onSessionCompact(event, ctx));
    pi.on('model_select', (event, ctx) => onModelSelect(event, ctx));
    pi.on('input', (event, ctx) => onInput(event, ctx));
    pi.on('before_agent_start', (event, ctx) => onBeforeAgentStart(event, ctx));
    pi.on('turn_start', (event) => onTurnStart(event));
    pi.on('message_end', onMessageEnd);
    pi.on('agent_settled', async (event) => {
      if (event.aborted && !cancellationRecorded) await onCancelOrTimeout({ reason: 'Agent aborted' });
    });
    pi.on('turn_end', (event) => onTurnEnd(event));
    pi.on('tool_call', (event) => onToolCall(event));
    pi.on('tool_result', (event) => onToolResult(event));
    pi.on('agent_before_settle', (event, ctx) => onAgentBeforeSettle(event, ctx));
    pi.on('session_cancel', (event) =>
      onCancelOrTimeout({ kind: 'cancelled', reason: event?.reason ?? 'Session cancelled' }),
    );
    pi.on('session_timeout', (event) =>
      onCancelOrTimeout({ kind: 'timeout', reason: event?.reason ?? 'Session timed out' }),
    );

    if (typeof pi.registerCommand === 'function') {
      pi.registerCommand('modulator', {
        description:
          'Control Pi Modulator v2: /modulator [status|off|silent|active|chat|build|review|review-off|review-on]',
        handler: async (args, ctx) => {
          await handleCommand(args, ctx);
        },
      });
    }
  }

  return {
    attachToPi,
    onSessionStart,
    onSessionCompact,
    restore,
    onModelSelect,
    onInput,
    onBeforeAgentStart,
    onTurnStart,
    onTurnEnd,
    onMessageEnd,
    onToolCall,
    onToolResult,
    onFinishAttempt,
    onAgentBeforeSettle,
    onCancelOrTimeout,
    handleCommand,
    endExtraChecks,
    getState() {
      return {
        sessionId,
        cwd: sessionCwd,
        role,
        phase,
        model,
        turn,
        seq,
        mode: adapter.getMode(),
        allowReviewCalls: adapter.getAllowReviewCalls(),
        statusLine: formatStatusLine(),
        untrackedStacks: Object.fromEntries(untrackedStacks),
        openCalls: [...openCalls.keys()],
        promptPrefixSha256: adapter.getPromptPrefixSha256(sessionId),
      };
    },
    getEmittedEvents() {
      return structuredClone(emittedEvents);
    },
  };
}
