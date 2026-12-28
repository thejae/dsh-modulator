// Claude Code v2 adapter core: the capability manifest, the translation of engine decisions into
// hook JSON, and the session state that short-lived hook processes share.
// Conforms to `assertImplementsAdapter` (`getCapabilities`, `applyDecision`).
// Pure Node >=22.19 ESM, zero external dependencies.

import { randomUUID } from 'node:crypto';
import {
  existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_BUDGETS,
  DEFAULT_CONFLICT_RESOLUTION,
  RUN_MODE_SET,
  SCHEMA_VERSIONS,
  validateAdapterCapabilities,
} from '../../contracts/index.mjs';
import { assertOutsideRepo, writeFileAtomic } from '../../packs/local-files.mjs';
import { sha256Prefixed } from '../pi/observations.mjs';

export const CLAUDE_CODE_ADAPTER_ID = 'claude-code';
export const CLAUDE_CODE_ADAPTER_VERSION = '1.0.0';
export const CLAUDE_CODE_DISPLAY_NAME = 'Claude Code Hook Adapter';
const CLAUDE_CODE = Object.freeze({ id: CLAUDE_CODE_ADAPTER_ID, name: 'Claude Code' });

/** What the lifecycle hooks can do. `isolated_review` is true only with a configured review command. */
export const CLAUDE_CODE_CAPABILITIES = Object.freeze({
  tell: true,
  change_input: false,
  change_output: false,
  refuse_call: true,
  refuse_finish: true,
  isolated_review: false,
  cancel_observation: false,
});

const UNSUPPORTED_CAPABILITIES = ['change_input', 'change_output', 'cancel_observation'];

const HAS_TIME_LIMIT = 'Claude Code already limits every foreground Bash command to 2 minutes by default';
/** Bundled rules that the adapter turns off because Claude Code already does their job. */
export const CLAUDE_CODE_BUILT_IN_RULES = Object.freeze({
  'limit-command-time': HAS_TIME_LIMIT,
  'limit-root-search-time': HAS_TIME_LIMIT,
  'limit-test-time': HAS_TIME_LIMIT,
  // Hooks cannot change output. Claude Code itself limits it and stores the rest in a file.
  'offload-large-output': 'Claude Code already limits command output and stores the rest in a file',
  'shell-output-compact': 'Claude Code already limits command output and stores the rest in a file',
  // This one is not built in: without the batches, the rule would warn about calls that did run together.
  'batch-calls': 'Claude Code hooks do not show which calls ran in one batch',
});

/** The bundled rules that this adapter turns off itself, with the reason. A second look alone does not turn on the first review. */
export const claudeCodeDisabledRules = ({ review }) => ({
  ...CLAUDE_CODE_BUILT_IN_RULES,
  ...(review ? {} : { 'fresh-self-review': 'no reviewer is set; "modulator config set review_model <provider/model>" turns it on' }),
});

// Claude Code replaces a hook text over 10,000 characters with a file reference.
export const MAX_CONTEXT_CHARS = 9500;

/**
 * Build a validated `AdapterCapabilities` manifest. Refuses a capability that hooks cannot provide,
 * so a rule that needs one fails activation instead of doing nothing.
 */
export function buildClaudeCodeAdapterCapabilities({ capabilities = {}, budgets = {}, display_name, host = CLAUDE_CODE } = {}) {
  const unsupported = host.modelChecks === false ? [...UNSUPPORTED_CAPABILITIES, 'isolated_review'] : UNSUPPORTED_CAPABILITIES;
  for (const flag of unsupported) {
    if (capabilities[flag] === true) {
      throw new Error(`${host.name} adapter cannot enable unsupported capability "${flag}" (Guarantee 2 fail-closed)`);
    }
  }
  const effective = { ...CLAUDE_CODE_CAPABILITIES, ...capabilities };
  const manifest = {
    schema_version: SCHEMA_VERSIONS.ADAPTER_CAPABILITIES,
    adapter_id: host.id,
    adapter_version: CLAUDE_CODE_ADAPTER_VERSION,
    display_name: display_name ?? (host.id === CLAUDE_CODE_ADAPTER_ID ? CLAUDE_CODE_DISPLAY_NAME : `${host.name} Hook Adapter`),
    capabilities: effective,
    storage: { artifact_dir_outside_checkout: true, local_records_default: true },
    budgets: {
      start: { ...DEFAULT_BUDGETS.start, ...budgets.start },
      mid_session: { ...DEFAULT_BUDGETS.mid_session, ...budgets.mid_session },
      retries: {
        ...DEFAULT_BUDGETS.retries,
        max_review_passes_per_session: effective.isolated_review ? 2 : 0,
        max_review_depth: effective.isolated_review ? 1 : 0,
        ...budgets.retries,
      },
      parent_task_limits: { ...DEFAULT_BUDGETS.parent_task_limits, ...budgets.parent_task_limits },
    },
    conflict_resolution: { ...DEFAULT_CONFLICT_RESOLUTION },
  };
  const check = validateAdapterCapabilities(manifest);
  if (!check.ok) throw new Error(`Invalid ${host.name} adapter capabilities:\n- ${check.errors.join('\n- ')}`);
  return manifest;
}

/** Create the adapter. `applyDecision` is synchronous and only fills the delivery context. */
export function createClaudeCodeAdapter({ mode = 'active', capabilities, budgets, host = CLAUDE_CODE } = {}) {
  if (!RUN_MODE_SET.has(mode)) throw new Error(`Invalid mode "${mode}"; expected active, silent or off`);
  const manifest = buildClaudeCodeAdapterCapabilities({ capabilities, budgets, host });
  const caps = manifest.capabilities;

  function createDeliveryContext() {
    return { block: null, contexts: [], finishRefusal: null, review: null };
  }

  /**
   * Put the actions of a decision into `ctx` and return their delivery outcomes.
   * A review takes minutes, so this only selects it: `ctx.review` holds the action, without an
   * outcome. The caller runs it and reports the outcome afterwards.
   */
  function applyDecision(decision, event, ctx = createDeliveryContext()) {
    const actions = Array.isArray(decision?.actions) ? decision.actions : [];
    const passive = mode === 'off' ? { status: 'failed', failure_reason: 'Adapter is turned off' }
      : mode !== 'active' || decision?.mode !== 'active' ? { status: 'proposed' } : null;
    if (passive) {
      return actions.map(({ record_id, rule_id }) => ({ record_id, rule_id, injected_bytes: 0, ...passive }));
    }

    const outcomes = [];
    const refused = actions.some((action) => action.action_type === 'refuse');
    for (const action of actions) {
      const id = { record_id: action.record_id, rule_id: action.rule_id };
      const message = action.message ?? '';
      const delivered = () => outcomes.push({ ...id, status: 'delivered', injected_bytes: Buffer.byteLength(message) });
      const failed = (reason) => outcomes.push({ ...id, status: 'failed', injected_bytes: 0, failure_reason: reason });

      if (action.action_type === 'refuse' && event?.type === 'tool_call' && caps.refuse_call) {
        ctx.block = { reason: [ctx.block?.reason, message || 'Refused by Modulator.'].filter(Boolean).join('\n') };
        delivered();
      } else if (action.action_type === 'refuse' && event?.type === 'finish' && caps.refuse_finish) {
        ctx.finishRefusal = {
          reason: [ctx.finishRefusal?.reason, `[${action.rule_id}] ${message}`].filter(Boolean).join('\n'),
        };
        delivered();
      } else if (action.action_type === 'tell' && caps.tell) {
        if (refused) failed('The call was refused, so the reminder was not shown');
        else if (event?.type === 'finish') failed(`${host.name} shows no reminder at a finish`);
        else {
          ctx.contexts.push(message);
          delivered();
        }
      } else if (action.action_type === 'review' && caps.isolated_review) {
        if (event?.type === 'finish' && event.role === 'build' && !refused && !ctx.review) ctx.review = action;
        else failed('A review needs a build finish that is not refused');
      } else {
        failed(`Unsupported adapter capability: ${action.action_type} on ${event?.type}`);
      }
    }
    return outcomes;
  }

  return {
    getCapabilities: () => structuredClone(manifest),
    getMode: () => mode,
    createDeliveryContext,
    applyDecision,
  };
}

function clipContext(text) {
  return text.length <= MAX_CONTEXT_CHARS ? text : `${text.slice(0, MAX_CONTEXT_CHARS)}\n[cut by Modulator]`;
}

/**
 * Translate what a hook wants to say into Claude Code's hook JSON. `{}` means "no opinion", and
 * leaves the normal permission flow and the normal finish in place.
 */
export function toHookOutput(eventName, { contexts = [], block = null, finishRefusal = null, notice = null } = {}) {
  const output = notice ? { systemMessage: clipContext(notice) } : {};
  if (eventName === 'Stop') {
    return finishRefusal ? { ...output, decision: 'block', reason: clipContext(finishRefusal.reason) } : output;
  }
  if (block && eventName === 'PreToolUse') {
    output.hookSpecificOutput = {
      hookEventName: eventName,
      permissionDecision: 'deny',
      permissionDecisionReason: clipContext(block.reason),
    };
  } else if (block && eventName === 'UserPromptSubmit') {
    return { ...output, decision: 'block', reason: clipContext(block.reason) };
  } else {
    const text = contexts.filter(Boolean).join('\n\n');
    if (text) output.hookSpecificOutput = { hookEventName: eventName, additionalContext: clipContext(text) };
  }
  return output;
}

// ---------------- Session state ----------------

const LOCK_WAIT_MS = 20_000;
const LOCK_STALE_MS = 5 * 60_000; // A lock is held for seconds. An older one belongs to a reused PID.
const RETENTION_MS = 30 * 24 * 60 * 60_000;

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** A file name for any session ID. IDs that differ only by case or that name a path get a digest. */
export function sessionFileName(sessionId) {
  const id = String(sessionId);
  return (/^[a-z0-9][a-z0-9_-]{0,99}$/.test(id) ? id : `~${sha256Prefixed(id).slice('sha256:'.length)}`) + '.json';
}

/** Read a saved session without its lock, or null. Files are replaced whole, so this never sees half of one. */
export function readSessionState({ stateDir, host = CLAUDE_CODE, sessionId }) {
  try {
    const state = JSON.parse(readFileSync(join(stateDir, `${host.id}-sessions`, sessionFileName(sessionId)), 'utf8'));
    return state?.version === 1 ? state : null;
  } catch {
    return null; // A new session, or a file that `update` replaces.
  }
}

/**
 * Store one JSON file per session in a folder of the host, such as `<stateDir>/claude-code-sessions/`. Each hook is a process of its
 * own, and parallel calls run hooks at the same time, so every change happens under a lock per session.
 */
export function createSessionStore({ stateDir, repoRoot, host = CLAUDE_CODE }) {
  assertOutsideRepo(stateDir, repoRoot);
  const dir = join(stateDir, `${host.id}-sessions`);
  // `stateDir` can hold a link that leads back into the project.
  assertOutsideRepo(dir, repoRoot);
  const fileOf = (sessionId) => join(dir, sessionFileName(sessionId));

  function lock(sessionId) {
    const path = `${fileOf(sessionId)}.lock`;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const own = join(dir, `.${randomUUID()}.tmp`);
    writeFileSync(own, String(process.pid), { mode: 0o600, flag: 'wx' });
    const deadline = Date.now() + LOCK_WAIT_MS;
    try {
      for (;;) {
        try {
          linkSync(own, path); // The lock appears together with the PID in it.
          return () => rmSync(path, { force: true });
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
        removeStaleLock(path);
        if (Date.now() > deadline) throw new Error(`Timed out waiting for the session lock ${path}`);
        sleep(20);
      }
    } finally {
      rmSync(own, { force: true });
    }
  }

  // Claude Code kills a hook that exceeds its timeout, and the lock of that hook stays behind.
  function removeStaleLock(path) {
    const isStale = (file) => {
      const pid = Number(readFileSync(file, 'utf8'));
      return !isProcessAlive(pid) || Date.now() - statSync(file).mtimeMs > LOCK_STALE_MS;
    };
    try {
      if (!isStale(path)) return;
      const moved = join(dir, `.${randomUUID()}.tmp`);
      renameSync(path, moved);
      // Another process may have replaced the stale lock just before the rename. Give that one back.
      if (!isStale(moved)) linkSync(moved, path);
      rmSync(moved, { force: true });
    } catch (error) {
      if (!['ENOENT', 'EEXIST'].includes(error.code)) throw error;
    }
  }

  return {
    dir,
    fileOf,
    baselineDir(sessionId, activationId, { create = false } = {}) {
      if (!/^[a-f0-9-]{36}$/.test(activationId)) throw new Error('Invalid session activation ID');
      const parent = `${fileOf(sessionId)}.baselines`;
      assertOutsideRepo(parent, repoRoot);
      if (create) mkdirSync(parent, { recursive: true, mode: 0o700 });
      const path = join(parent, activationId);
      assertOutsideRepo(path, repoRoot);
      return path;
    },
    /** Run `change(state)` under the lock. `state` is null for a new session. Saves what `change` returns as `state`. */
    update(sessionId, change) {
      const unlock = lock(sessionId);
      try {
        let state = null;
        try {
          state = JSON.parse(readFileSync(fileOf(sessionId), 'utf8'));
        } catch (error) {
          // Without a readable file the session starts again. It must not stop Claude Code.
          if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
        }
        const result = change(state?.version === 1 ? state : null);
        if (result.state) writeFileAtomic(fileOf(sessionId), JSON.stringify(result.state));
        return result.value;
      } finally {
        unlock();
      }
    },
    /** Delete files of sessions that nobody used for 30 days. */
    prune(now = Date.now()) {
      let names = [];
      try { names = readdirSync(dir); } catch { return; }
      for (const name of names) {
        const file = join(dir, name);
        try {
          if (name.endsWith('.json.baselines')) {
            const state = file.slice(0, -'.baselines'.length);
            if (now - statSync(existsSync(state) ? state : file).mtimeMs > RETENTION_MS) {
              rmSync(file, { recursive: true, force: true });
            }
          } else if (now - statSync(file).mtimeMs > RETENTION_MS) rmSync(file, { force: true });
        } catch { /* Another process removed it. */ }
      }
    },
  };
}
