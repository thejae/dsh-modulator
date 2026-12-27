// DeepSeek Harness (`dsh` 0.3.0-rc.4) v2 Adapter core.
// Conforms to `assertImplementsAdapter` (`getCapabilities`, `applyDecision`) with
// empirically verified headless capabilities and strict Guarantee 2 fail-closed behavior.
// Pure Node >=22.19 ESM, zero external dependencies.

import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  canonicalJson,
  DEFAULT_BUDGETS,
  DEFAULT_CONFLICT_RESOLUTION,
  RUN_MODE_SET,
  SCHEMA_VERSIONS,
  validateAdapterCapabilities,
} from '../../contracts/index.mjs';
import {
  checkoutRoot,
  isPathOutsideCheckout,
  sha256Prefixed,
} from './observations.mjs';
import { normalizeWindowsStoredPathInMessage } from '../../transforms/store-and-reference.mjs';

export const DSH_ADAPTER_ID = 'dsh';
export const DSH_ADAPTER_VERSION = '0.3.0-rc.4';
export const DSH_DISPLAY_NAME = 'DeepSeek Harness (dsh 0.3.0-rc.4) Headless Adapter';
export const DSH_MESSAGE_SOURCE_KIND = 'modulator';

/**
 * Empirically verified headless capability flags for `@deepseek-ai/dsh@0.3.0-rc.4`.
 * `change_input` and `cancel_observation` are strictly `false`. The host has no review of its own: the
 * plugin runs `isolated_review` in a separate headless process (see `spawn-review.mjs`).
 */
export const DSH_VERIFIED_HEADLESS_CAPABILITIES = Object.freeze({
  tell: true,
  change_input: false,
  change_output: true,
  refuse_call: true,
  refuse_finish: true,
  isolated_review: true,
  cancel_observation: false,
});

const UNSUPPORTED_DSH_CAPABILITIES = Object.freeze([
  'change_input',
  'cancel_observation',
]);

/**
 * Bundled universal rule IDs that require capabilities absent on `dsh` headless
 * (the three time-limit rules require `change_input`).
 * The plugin leaves these rules of the shipped pack out itself. Disable them explicitly only when loading
 * the pack from another folder.
 */
export const DSH_COMPATIBLE_DISABLED_RULES = Object.freeze([
  'limit-command-time',
  'limit-root-search-time',
  'limit-test-time',
]);

const HAS_TIME_LIMIT = 'dsh already limits every foreground bash command to 120 seconds by default';
/** Rules the plugin turns off itself because `dsh` already does their job. */
export const DSH_BUILT_IN_RULES = Object.freeze({
  'limit-command-time': HAS_TIME_LIMIT,
  'limit-root-search-time': HAS_TIME_LIMIT,
  'limit-test-time': HAS_TIME_LIMIT,
});

function sanitizeFileSegment(raw, fallback = 'artifact') {
  const cleaned = String(raw ?? '').replace(/[^A-Za-z0-9._-]/g, '_');
  return cleaned.length > 0 ? cleaned.slice(0, 80) : fallback;
}

/**
 * Construct a DeepSeek Harness session format v4 user message with a producer-owned
 * `source.kind` (never `'plugin'`, which format v4 rejects at persistence time).
 * Pure zero-dependency equivalent of `@deepseek-ai/dsh-llm`'s `createUserMessage`.
 */
export function createDshUserMessage(
  text,
  { kind = DSH_MESSAGE_SOURCE_KIND, form = 'notice', summary = null } = {},
) {
  const sourceKind = typeof kind === 'string' ? kind.trim() : '';
  if (!sourceKind || sourceKind === 'plugin') {
    throw new Error(
      `dsh session format v4 requires a producer-owned source.kind (got ${JSON.stringify(kind)}; 'plugin' is forbidden)`,
    );
  }
  const body = String(text ?? '');
  const summaryText = typeof summary === 'string' && summary.trim().length > 0
    ? summary.trim().slice(0, 200)
    : body.slice(0, 200);

  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text: body })]),
    source: Object.freeze({
      kind: sourceKind,
      form: typeof form === 'string' && form.trim() ? form.trim() : 'notice',
      summary: summaryText,
    }),
  });
}

function defaultCompactOutput(text, isError, maxLines = 80) {
  const lines = String(text ?? '').split(/\r?\n/);
  if (lines.length <= maxLines) return String(text ?? '');
  const headCount = Math.max(10, Math.floor(maxLines * 0.4));
  const tailCount = Math.max(10, maxLines - headCount);
  const head = lines.slice(0, headCount);
  const tail = lines.slice(-tailCount);
  const omitted = lines.length - head.length - tail.length;
  const errorLines = isError
    ? lines
        .slice(headCount, lines.length - tailCount)
        .filter((l) => /\b(?:error|fail|exception|panic|assert|fatal)\b/i.test(l))
        .slice(0, 10)
    : [];
  const middle = [
    `... [${omitted} lines compacted] ...`,
    ...(errorLines.length > 0 ? ['[preserved error lines]', ...errorLines] : []),
  ];
  return [...head, ...middle, ...tail].join('\n');
}

function defaultStoreReferenceText(originalText, artifactPath, isError) {
  const lines = String(originalText ?? '').split(/\r?\n/);
  const totalBytes = Buffer.byteLength(String(originalText ?? ''), 'utf8');
  const previewLines = lines.slice(0, 20);
  const errorTail = isError
    ? lines.filter((l) => /\b(?:error|fail|exception|panic|assert|fatal)\b/i.test(l)).slice(-8)
    : [];
  const sections = [
    `[modulator: output stored outside checkout at ${artifactPath} (${totalBytes} bytes, ${lines.length} lines${isError ? ', error preserved' : ''})]`,
    previewLines.join('\n'),
  ];
  if (errorTail.length > 0) {
    sections.push('[error summary]\n' + errorTail.join('\n'));
  }
  return sections.join('\n');
}

// Only this adapter-owned writer may publish offloaded artifacts, strictly outside the checkout.
export function transformOutput({ action, transformDef, cwd, scratchDir, event, originalText, originalIsError, content }) {
  const repoRoot = checkoutRoot(cwd);
  const dir = join(scratchDir, 'artifacts', sanitizeFileSegment(event.session_id) + '-' + randomUUID());
  let storedPath = null;

  function writeArtifact(relativePath, data) {
    if (!isPathOutsideCheckout(scratchDir, repoRoot) || !isPathOutsideCheckout(dir, repoRoot)) {
      throw new Error('Artifact scratch directory must be strictly outside repository checkout');
    }
    if (
      typeof relativePath !== 'string' ||
      relativePath.split('/').some((part) => !/^[a-zA-Z0-9._-]+$/.test(part) || part === '.' || part === '..')
    ) {
      throw new Error('Invalid artifact path');
    }
    const targetPath = join(dir, relativePath);
    if (targetPath.length > 4096 || !isPathOutsideCheckout(targetPath, repoRoot)) {
      throw new Error('Unsafe artifact location');
    }
    mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
    writeFileSync(targetPath, data, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    storedPath = targetPath;
    return targetPath;
  }

  const transformed = transformDef.apply(
    {
      text: originalText,
      content: structuredClone(content ?? [{ type: 'text', text: originalText }]),
      is_error: originalIsError,
      exit_code: event.exit_code ?? null,
      session_id: event.session_id,
      call_id: event.call_id,
      tool: event.tool,
      isError: originalIsError,
      exitCode: event.exit_code ?? null,
      callId: event.call_id,
      outputBytes: event.output_bytes ?? Buffer.byteLength(originalText, 'utf8'),
      outputLines: event.output_lines ?? (originalText ? originalText.split(/\r?\n/).length : 0),
    },
    action.transform_params,
    {
      event,
      cwd,
      repoRoot,
      scratchDir: dir,
      externalArtifactDir: dir,
      writeExternalArtifact: (name, data) => writeArtifact(sanitizeFileSegment(name, 'output.txt'), String(data ?? '')),
    },
  );
  if (transformed?.changed === false) throw new Error('Output unchanged');

  const instruction = transformed?.storage_instruction;
  if (instruction) {
    const { relative_artifact_path: relPath, suggested_external_path: suggested } = instruction;
    if (
      instruction.outside_repo_checkout !== true ||
      instruction.content !== originalText ||
      (instruction.content_sha256 && instruction.content_sha256 !== sha256Prefixed(originalText)) ||
      typeof relPath !== 'string' ||
      typeof suggested !== 'string' ||
      resolve(suggested) !== join(dir, relPath)
    ) {
      throw new Error('Invalid external storage instruction');
    }
    writeArtifact(relPath, originalText);
  }

  const reported = transformed?.stored_artifact_path ?? transformed?.storedArtifactPath;
  if (reported && reported !== storedPath) throw new Error('Unverified artifact path');

  const store = action.transform === 'store_and_reference' || transformed?.stored === true;
  if (store && !storedPath) {
    writeArtifact(sanitizeFileSegment(event.call_id, 'call') + '.txt', originalText);
  }

  let finalText = typeof transformed === 'string' ? transformed : transformed?.text;
  if (store && storedPath) {
    finalText = normalizeWindowsStoredPathInMessage(finalText, storedPath);
  }
  if (store && !finalText?.includes(storedPath)) {
    finalText = defaultStoreReferenceText(originalText, storedPath, originalIsError);
  } else if (transformed?.compacted && finalText === originalText) {
    finalText = defaultCompactOutput(originalText, originalIsError, action.transform_params?.max_lines);
  }
  if (typeof finalText !== 'string' || finalText === originalText) throw new Error('No output change');
  return { finalText, storedPath };
}

/**
 * Build a validated `AdapterCapabilities` manifest for DeepSeek Harness (`dsh` 0.3.0-rc.4).
 * Enforces Guarantee 2: refuses to advertise unsupported `dsh` capabilities
 * (`change_input`, `cancel_observation`).
 */
export function buildDshAdapterCapabilities(overrides = {}) {
  const requestedCaps = overrides.capabilities ?? {};
  for (const unsupportedFlag of UNSUPPORTED_DSH_CAPABILITIES) {
    if (requestedCaps[unsupportedFlag] === true) {
      throw new Error(
        `DeepSeek Harness (dsh) adapter cannot enable unsupported capability "${unsupportedFlag}" (Guarantee 2 fail-closed)`,
      );
    }
  }

  const caps = {
    schema_version: SCHEMA_VERSIONS.ADAPTER_CAPABILITIES,
    adapter_id: overrides.adapter_id ?? DSH_ADAPTER_ID,
    adapter_version: overrides.adapter_version ?? DSH_ADAPTER_VERSION,
    display_name: overrides.display_name ?? DSH_DISPLAY_NAME,
    capabilities: {
      ...DSH_VERIFIED_HEADLESS_CAPABILITIES,
      ...requestedCaps,
      change_input: false,
      cancel_observation: false,
    },
    storage: {
      artifact_dir_outside_checkout: true,
      local_records_default: true,
      ...(overrides.storage ?? {}),
    },
    budgets: {
      start: {
        ...DEFAULT_BUDGETS.start,
        max_bytes: 4096,
        max_tokens: 1000,
        max_messages: 4,
        stable_prefix: true,
        ...(overrides.budgets?.start ?? {}),
      },
      mid_session: {
        ...DEFAULT_BUDGETS.mid_session,
        max_messages_per_turn: 2,
        max_bytes_per_turn: 2048,
        default_cooldown_turns: 5,
        append_at_turn_tail: true,
        ...(overrides.budgets?.mid_session ?? {}),
      },
      retries: {
        ...DEFAULT_BUDGETS.retries,
        max_tool_refusals_per_session: 5,
        max_finish_refusals_per_session: 3,
        max_refusals_per_unresolved_state: 1,
        max_review_passes_per_session: 1,
        max_review_depth: 1,
        ...(overrides.budgets?.retries ?? {}),
      },
      parent_task_limits: {
        ...DEFAULT_BUDGETS.parent_task_limits,
        ...(overrides.budgets?.parent_task_limits ?? {}),
      },
    },
    conflict_resolution: {
      ...DEFAULT_CONFLICT_RESOLUTION,
      ...(overrides.conflict_resolution ?? {}),
    },
  };

  const check = validateAdapterCapabilities(caps);
  if (!check.ok) {
    throw new Error(`Invalid dsh adapter capabilities:\n- ${check.errors.join('\n- ')}`);
  }
  return caps;
}

/**
 * Create the DeepSeek Harness (`dsh`) v2 Adapter conforming to `assertImplementsAdapter`.
 * `applyDecision` is synchronous so it can execute cleanly inside both async Cordis hooks
 * and synchronous hooks (`ctx.systemPrompt.section` text callbacks and `ctx.tools.guard`).
 */
export function createDshAdapter(options = {}) {
  const defaultCwd = resolve(options.cwd ?? process.cwd());
  const scratchDir = options.scratchDir
    ? resolve(options.scratchDir)
    : join(tmpdir(), 'dsh-modulator-v2-scratch');
  const registry = options.registry ?? null;
  let mode = RUN_MODE_SET.has(options.mode) ? options.mode : 'active';

  const supportsOutputTransform =
    registry?.listTransforms?.().some((name) => {
      const def = registry.getTransform(name);
      return typeof def?.apply === 'function' && def.targets.includes('output');
    }) ?? false;

  const adapterCapabilities = buildDshAdapterCapabilities({
    adapter_id: options.adapter_id,
    adapter_version: options.adapter_version,
    display_name: options.display_name,
    capabilities: {
      ...(options.capabilities ?? {}),
      change_output:
        (registry ? supportsOutputTransform : true) && options.capabilities?.change_output !== false,
    },
    storage: options.storage,
    budgets: options.budgets,
    conflict_resolution: options.conflict_resolution,
  });

  const sessions = new Map();
  let lastEffects = null;

  function ensureSessionState(sessionId) {
    const key = sessionId || 'default';
    if (!sessions.has(key)) {
      sessions.set(key, {
        cwd: defaultCwd,
        startSections: {},
        startBytes: 0,
        startTokens: 0,
        startMessages: 0,
        startFrozen: false,
        promptPrefixSha256: sha256Prefixed('{}'),
        pendingTells: new Map(),
      });
    }
    return sessions.get(key);
  }

  function queueTell(state, callId, id, message, bytes) {
    const list = state.pendingTells.get(callId) ?? [];
    list.push({ id, message, bytes });
    state.pendingTells.set(callId, list);
    return { ...id, status: 'proposed', injected_bytes: 0 };
  }

  function settleTells(sessionId, callId, reason = null) {
    const state = ensureSessionState(sessionId);
    const pending = state.pendingTells.get(callId) ?? [];
    state.pendingTells.delete(callId);
    if (reason && callId === null && pending.length > 0) {
      state.startSections = {};
      state.promptPrefixSha256 = sha256Prefixed('{}');
    }
    return {
      messages: pending.map((item) => item.message),
      outcomes: pending.map(({ id, bytes }) =>
        reason
          ? { ...id, status: 'failed', injected_bytes: 0, failure_reason: String(reason).slice(0, 1000) }
          : { ...id, status: 'delivered', injected_bytes: bytes },
      ),
    };
  }

  function createDeliveryContext(overrides = {}) {
    return {
      systemSections: {},
      block: null,
      toolResult: overrides.toolResult ?? null,
      additionalContexts: [],
      finishRefusal: null,
      review: null,
      ...overrides,
    };
  }

  function applyDecision(decision, event, deliveryContext = null) {
    const ctx = deliveryContext ?? createDeliveryContext();
    const actions = Array.isArray(decision?.actions) ? decision.actions : [];
    const sessionId = event?.session_id ?? decision?.session_id ?? 'default';
    const sessionState = ensureSessionState(sessionId);
    const { cwd } = sessionState;

    // Silent or replay mode: strict zero-mutation guarantee.
    if (decision?.mode === 'silent' || decision?.mode === 'replay' || mode === 'silent') {
      const outcomes = actions.map((action) => ({
        record_id: action.record_id,
        rule_id: action.rule_id,
        status: 'proposed',
        injected_bytes: 0,
      }));
      lastEffects = { mode: 'silent', outcomes, ctx };
      return outcomes;
    }

    // Visible off switch: never mutate agent state.
    if (mode === 'off') {
      const outcomes = actions.map((action) => ({
        record_id: action.record_id,
        rule_id: action.rule_id,
        status: 'failed',
        injected_bytes: 0,
        failure_reason: 'Adapter is turned off',
      }));
      lastEffects = { mode: 'off', outcomes, ctx };
      return outcomes;
    }

    const outcomes = [];
    const caps = adapterCapabilities.capabilities;
    const budgets = adapterCapabilities.budgets;

    const hasToolRefusal =
      event?.type === 'tool_call' &&
      actions.some((a) => a.action_type === 'refuse' && a.target === 'call');
    const finishRefusalActions =
      event?.type === 'finish'
        ? actions.filter((a) => a.action_type === 'refuse' && a.target === 'finish')
        : [];
    const hasFinishRefusal = finishRefusalActions.length > 0;

    let combinedFinishReason = null;
    if (hasFinishRefusal && caps.refuse_finish) {
      const parts = [];
      const ruleIds = [];
      for (const a of finishRefusalActions) {
        if (a.message) parts.push(`[${a.rule_id}] ${a.message}`);
        ruleIds.push(a.rule_id);
        if (Array.isArray(a.combined_rule_ids)) {
          for (const cid of a.combined_rule_ids) {
            if (!ruleIds.includes(cid)) ruleIds.push(cid);
          }
        }
      }
      combinedFinishReason = parts.length > 0 ? parts.join('\n') : 'Finish attempt refused by modulator.';
      ctx.finishRefusal = {
        refused: true,
        reason: combinedFinishReason,
        ruleIds,
      };
    }

    let outputChanged = false;
    const actionOrder = new Map(
      adapterCapabilities.conflict_resolution.action_precedence.map((t, i) => [t, i]),
    );
    const orderedActions = [...actions].sort(
      (a, b) => (actionOrder.get(a.action_type) ?? 99) - (actionOrder.get(b.action_type) ?? 99),
    );

    for (const action of orderedActions) {
      const id = { record_id: action.record_id, rule_id: action.rule_id };

      // ---------------- REFUSE ----------------
      if (action.action_type === 'refuse') {
        if (event?.type === 'tool_call') {
          if (!caps.refuse_call) {
            outcomes.push({
              ...id,
              status: 'failed',
              injected_bytes: 0,
              failure_reason: 'Unsupported adapter capability: refuse_call',
            });
            continue;
          }
          const reason = action.message || 'Tool call refused by modulator.';
          if (!ctx.block) {
            ctx.block = { block: true, reason, ruleIds: [action.rule_id] };
          } else {
            ctx.block.reason = `${ctx.block.reason}\n${reason}`;
            ctx.block.ruleIds = [...(ctx.block.ruleIds ?? []), action.rule_id];
          }
          outcomes.push({
            ...id,
            status: 'delivered',
            injected_bytes: Buffer.byteLength(reason, 'utf8'),
          });
          continue;
        }

        if (event?.type === 'finish') {
          if (!caps.refuse_finish) {
            outcomes.push({
              ...id,
              status: 'failed',
              injected_bytes: 0,
              failure_reason: 'Unsupported adapter capability: refuse_finish',
            });
            continue;
          }
          const msg = action.message || combinedFinishReason || 'Finish refused by modulator.';
          outcomes.push({
            ...id,
            status: 'delivered',
            injected_bytes: Buffer.byteLength(msg, 'utf8'),
          });
          continue;
        }

        outcomes.push({
          ...id,
          status: 'failed',
          injected_bytes: 0,
          failure_reason: `Refuse action not supported on event type "${event?.type}"`,
        });
        continue;
      }

      // ---------------- TELL ----------------
      if (action.action_type === 'tell') {
        if (!caps.tell) {
          outcomes.push({
            ...id,
            status: 'failed',
            injected_bytes: 0,
            failure_reason: 'Unsupported adapter capability: tell',
          });
          continue;
        }
        const message = typeof action.message === 'string' ? action.message : '';
        const bytes = Buffer.byteLength(message, 'utf8');

        if (event?.type === 'start') {
          if (sessionState.startFrozen || event.turn > 0) {
            outcomes.push({
              ...id,
              status: 'failed',
              injected_bytes: 0,
              failure_reason: 'Start prompt prefix is frozen to preserve KV prompt cache',
            });
            continue;
          }
          const separator = sessionState.startMessages ? '\n\n' : '';
          const addedBytes = bytes + separator.length;
          const tokens = Math.ceil(addedBytes / 4);
          const maxBytes = budgets.start.max_bytes;
          const maxMessages = budgets.start.max_messages ?? Infinity;
          if (
            sessionState.startBytes + addedBytes > maxBytes ||
            sessionState.startTokens + tokens > (budgets.start.max_tokens ?? Infinity) ||
            sessionState.startMessages + 1 > maxMessages
          ) {
            outcomes.push({
              ...id,
              status: 'failed',
              injected_bytes: 0,
              failure_reason: `Start prompt budget exceeded (used ${sessionState.startBytes}+${addedBytes}/${maxBytes} bytes, ${sessionState.startMessages + 1}/${maxMessages} messages)`,
            });
            continue;
          }
          sessionState.startSections.modulator_start =
            (sessionState.startSections.modulator_start ?? '') + separator + message;
          sessionState.startBytes += addedBytes;
          sessionState.startTokens += tokens;
          sessionState.startMessages += 1;
          sessionState.promptPrefixSha256 = sha256Prefixed(canonicalJson(sessionState.startSections));
          ctx.systemSections = { ...sessionState.startSections };
          outcomes.push(queueTell(sessionState, null, id, message, addedBytes));
          continue;
        }

        if (event?.type === 'tool_call') {
          if (hasToolRefusal || ctx.block?.block) {
            outcomes.push({
              ...id,
              status: 'failed',
              injected_bytes: 0,
              failure_reason: 'Tool call refused before execution; tell not attached to result',
            });
            continue;
          }
          // Queue allowed-call tell; delivered in tools/post-execute only if tools/execute confirms dispatch.
          outcomes.push(queueTell(sessionState, event.call_id, id, message, bytes));
          continue;
        }

        if (event?.type === 'tool_result') {
          ctx.additionalContexts.push(message);
          outcomes.push({
            ...id,
            status: 'delivered',
            injected_bytes: bytes,
          });
          continue;
        }

        ctx.additionalContexts.push(message);
        outcomes.push({
          ...id,
          status: 'delivered',
          injected_bytes: bytes,
        });
        continue;
      }

      // ---------------- CHANGE ----------------
      if (action.action_type === 'change') {
        if (action.target === 'input' || event?.type === 'tool_call') {
          outcomes.push({
            ...id,
            status: 'failed',
            injected_bytes: 0,
            failure_reason: 'Unsupported adapter capability: change_input',
          });
          continue;
        }

        if (action.target === 'output' && event?.type === 'tool_result') {
          if (!caps.change_output) {
            outcomes.push({
              ...id,
              status: 'failed',
              injected_bytes: 0,
              failure_reason: 'Unsupported adapter capability: change_output',
            });
            continue;
          }
          if (outputChanged) {
            outcomes.push({
              ...id,
              status: 'failed',
              injected_bytes: 0,
              failure_reason: 'At most one output transform may be applied per tool result',
            });
            continue;
          }
          const transformDef = registry?.getTransform?.(action.transform);
          if (
            !transformDef ||
            typeof transformDef.apply !== 'function' ||
            !transformDef.targets.includes('output')
          ) {
            outcomes.push({
              ...id,
              status: 'failed',
              injected_bytes: 0,
              failure_reason: `Unknown or incompatible output transform "${action.transform}"`,
            });
            continue;
          }

          const originalText =
            typeof ctx.toolResult?.text === 'string'
              ? ctx.toolResult.text
              : typeof event?.output_excerpt === 'string'
                ? event.output_excerpt
                : '';
          const originalIsError = Boolean(ctx.toolResult?.isError ?? event?.is_error);

          let finalText;
          let storedPath;
          try {
            ({ finalText, storedPath } = transformOutput({
              action,
              transformDef,
              cwd,
              scratchDir,
              event,
              originalText,
              originalIsError,
              content: ctx.toolResult?.content,
            }));
          } catch (err) {
            outcomes.push({
              ...id,
              status: 'failed',
              injected_bytes: 0,
              failure_reason: ('Output transform failed: ' + String(err?.message ?? err)).slice(0, 1000),
            });
            continue;
          }

          outputChanged = true;
          ctx.toolResult = {
            text: finalText,
            content: [
              { type: 'text', text: finalText },
              ...(ctx.toolResult?.content ?? []).filter((block) => block.type !== 'text'),
            ],
            isError: originalIsError,
            storedArtifactPath: storedPath,
            transformed: true,
          };

          outcomes.push({
            ...id,
            status: 'delivered',
            injected_bytes: Buffer.byteLength(finalText, 'utf8'),
            ...(storedPath ? { stored_artifact_path: storedPath } : {}),
          });
          continue;
        }
      }

      // ---------------- REVIEW ----------------
      if (action.action_type === 'review') {
        const problem = !caps.isolated_review ? 'Unsupported adapter capability: isolated_review'
          : event?.type !== 'finish' || event.finish_status !== 'attempt' || event.role !== 'build'
            ? 'A review needs a finish attempt of a build'
            : hasFinishRefusal ? 'The finish was refused, so the change is not ready for review'
              : ctx.review ? 'Another rule already asked for a review of this change' : null;
        if (problem) {
          outcomes.push({ ...id, status: 'failed', injected_bytes: 0, failure_reason: problem });
          continue;
        }
        // The plugin runs the review and reports its delivery, because this method is synchronous.
        ctx.review = action;
        outcomes.push({ ...id, status: 'proposed', injected_bytes: 0 });
        continue;
      }

      outcomes.push({
        ...id,
        status: 'failed',
        injected_bytes: 0,
        failure_reason: `Unsupported action type "${action.action_type}"`,
      });
    }

    if (event?.type === 'start') {
      sessionState.startFrozen = true;
    }

    lastEffects = { mode, outcomes, ctx };
    return outcomes;
  }

  return {
    getCapabilities() {
      return structuredClone(adapterCapabilities);
    },

    applyDecision,

    getMode() {
      return mode;
    },

    setMode(nextMode) {
      if (!RUN_MODE_SET.has(nextMode)) {
        throw new Error(`Invalid dsh adapter mode "${nextMode}"; expected active, silent, or off`);
      }
      mode = nextMode;
    },

    getStartPrefixSections(sessionId) {
      return { ...ensureSessionState(sessionId).startSections };
    },

    getStartPrefixText(sessionId) {
      return ensureSessionState(sessionId).startSections.modulator_start ?? '';
    },

    getPromptPrefixSha256(sessionId) {
      return ensureSessionState(sessionId).promptPrefixSha256;
    },

    getCwd() {
      return defaultCwd;
    },

    getScratchDir() {
      return scratchDir;
    },

    settleTells,

    failPendingTells(sessionId, reason) {
      const state = ensureSessionState(sessionId);
      return [...state.pendingTells.keys()].flatMap((id) => settleTells(sessionId, id, reason).outcomes);
    },

    createDeliveryContext,

    resetSession(sessionId, cwd = defaultCwd) {
      if (sessionId) {
        sessions.delete(sessionId);
        ensureSessionState(sessionId).cwd = resolve(cwd);
      } else {
        sessions.clear();
      }
    },

    getLastEffects() {
      return lastEffects;
    },
  };
}
