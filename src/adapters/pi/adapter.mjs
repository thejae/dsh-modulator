// Pi Modulator v2 Adapter core.
// Implements the frozen AdapterInterface (`getCapabilities`, `applyDecision`)
// with truthful capabilities, prompt-cache-safe Tell delivery, approval-checked
// input transforms, error-preserving external-scratch output transforms,
// tool/finish Refusals, isolated-worktree same-model Reviews, and strict silent/off modes.

import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  canonicalJson,
  DEFAULT_BUDGETS,
  DEFAULT_CAPABILITIES,
  DEFAULT_CONFLICT_RESOLUTION,
  RUN_MODE_SET,
  SCHEMA_VERSIONS,
  validateAdapterCapabilities,
} from '../../contracts/index.mjs';
import {
  formatReviewFindingsForBuilder,
  runIsolatedReview,
} from './isolated-review.mjs';
import {
  checkoutRoot,
  isPathOutsideCheckout,
  resolveInsideCheckout,
  sha256Prefixed,
} from './observations.mjs';
import { normalizeWindowsStoredPathInMessage } from '../../transforms/store-and-reference.mjs';

const FILE_PATH_TOOLS = new Set(['read', 'edit', 'write', 'find', 'ls', 'grep']);

function isPlainObject(val) {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function sanitizeFileSegment(raw, fallback = 'artifact') {
  const cleaned = String(raw ?? '').replace(/[^A-Za-z0-9._-]/g, '_');
  return cleaned.length > 0 ? cleaned.slice(0, 80) : fallback;
}

function smallFileLines(cwd, path) {
  const resolved = resolveInsideCheckout(cwd, path);
  if (!resolved.ok) return null;
  try {
    const stat = lstatSync(resolved.absPath);
    if (!stat.isFile() || stat.size > 1024 * 1024) return null;
    const text = readFileSync(resolved.absPath, 'utf8');
    return text ? text.split('\n').length - Number(text.endsWith('\n')) : 0;
  } catch {
    return null;
  }
}

function summarizeInputDiff(beforeObj, afterObj) {
  const keys = new Set([...Object.keys(beforeObj ?? {}), ...Object.keys(afterObj ?? {})]);
  const changed = [];
  for (const key of [...keys].sort()) {
    const bVal = canonicalJson(beforeObj?.[key] ?? null);
    const aVal = canonicalJson(afterObj?.[key] ?? null);
    if (bVal !== aVal) {
      if (!Object.hasOwn(beforeObj ?? {}, key)) changed.push(`+${key}`);
      else if (!Object.hasOwn(afterObj ?? {}, key)) changed.push(`-${key}`);
      else changed.push(`~${key}`);
    }
  }
  if (changed.length === 0) return 'No input fields changed';
  return `Rewrote fields: ${changed.join(', ')}`.slice(0, 1000);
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

// The transform describes the output. Only this writer may publish its
// artifact. Each result has a private namespace, even if call IDs collide.
function transformOutput({ action, transformDef, cwd, scratchDir, event, retainedFailures, originalText, originalIsError, content }) {
  // Append only at the storage boundary. Keep the existing line numbers,
  // and validate the entire file through the normal storage instruction.
  const captureChars = originalText.length;
  if (action.transform === 'store_and_reference' && Array.isArray(retainedFailures) && retainedFailures.length) {
    originalText += '\n[harness retained earlier failure records from omitted output]\n' + retainedFailures.join('\n\n');
  }
  const repoRoot = checkoutRoot(cwd);
  const dir = join(scratchDir, 'artifacts', sanitizeFileSegment(event.session_id) + '-' + randomUUID());
  let storedPath = null;
  function writeArtifact(relativePath, data) {
    if (!isPathOutsideCheckout(scratchDir, repoRoot) || !isPathOutsideCheckout(dir, repoRoot)) {
      throw new Error('Artifact scratch directory must be strictly outside repository checkout');
    }
    if (typeof relativePath !== 'string' || relativePath.split('/').some(
      part => !/^[a-zA-Z0-9._-]+$/.test(part) || part === '.' || part === '..',
    )) throw new Error('Invalid artifact path');
    const path = join(dir, relativePath);
    if (path.length > 4096 || !isPathOutsideCheckout(path, repoRoot)) {
      throw new Error('Unsafe artifact location');
    }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, data, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    storedPath = path;
    return path;
  }

  const transformed = transformDef.apply(
    {
      text: originalText,
      ...(captureChars < originalText.length ? { captureChars } : {}),
      content: structuredClone(content ?? [{ type: 'text', text: originalText }]),
      is_error: originalIsError,
      exit_code: event.exit_code ?? null,
      session_id: event.session_id,
      call_id: event.call_id,
      tool: event.tool,
      isError: originalIsError,
      exitCode: event.exit_code ?? null,
      callId: event.call_id,
      outputBytes: event.output_bytes ?? Buffer.byteLength(originalText),
      outputLines: event.output_lines ?? (originalText ? originalText.split(/\r?\n/).length : 0),
    },
    action.transform_params,
    {
      event, cwd, repoRoot, scratchDir: dir, externalArtifactDir: dir,
      writeExternalArtifact: (name, data) => writeArtifact(sanitizeFileSegment(name, 'output.txt'), String(data ?? '')),
    },
  );
  if (transformed?.changed === false) throw new Error('Output unchanged');

  const instruction = transformed?.storage_instruction;
  if (instruction) {
    const { relative_artifact_path: path, suggested_external_path: suggested } = instruction;
    if (instruction.outside_repo_checkout !== true || instruction.content !== originalText ||
        (instruction.content_sha256 && instruction.content_sha256 !== sha256Prefixed(originalText)) ||
        typeof path !== 'string' || typeof suggested !== 'string' || resolve(suggested) !== join(dir, path)) {
      throw new Error('Invalid external storage instruction');
    }
    writeArtifact(path, originalText);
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
  return { finalText, storedPath, retainedReadLines: transformed?.retained_read_lines };
}

// Reviews judge the text that was attached. A file with other text, or a link in its place, is not
// the spec the user chose.
function holdsAttachedSpec(spec, absPath) {
  if (!spec?.realPath || absPath !== spec.realPath) return false;
  try {
    return lstatSync(absPath).isFile() && readFileSync(absPath, 'utf8') === spec.markdown;
  } catch {
    return false;
  }
}

/**
 * Built-in adapter safety check for direct and transformed tool inputs.
 * `storedOutputs` holds the real paths of output files the session may read outside the checkout.
 * `attachedSpec` is the spec it may read there: its `realPath` and `markdown` when it was attached.
 */
export function defaultSafetyApprovalCheck({
  tool, input, cwd, enforceCheckoutBoundary = true, storedOutputs = null, attachedSpec = null,
}) {
  if (!isPlainObject(input)) {
    return { approved: false, reason: 'Tool input must be a plain object' };
  }
  if (enforceCheckoutBoundary && cwd && FILE_PATH_TOOLS.has(tool)) {
    const rawPath = typeof input.path === 'string' ? input.path : typeof input.file === 'string' ? input.file : null;
    if (rawPath) {
      const check = resolveInsideCheckout(cwd, rawPath);
      const readable = tool === 'read' &&
        (storedOutputs?.has(check.absPath) || holdsAttachedSpec(attachedSpec, check.absPath));
      if (!check.ok && !readable) {
        const specChanged = tool === 'read' && check.absPath && check.absPath === attachedSpec?.realPath;
        return {
          approved: false,
          reason: specChanged
            ? `The file "${rawPath}" no longer holds the spec text that was attached, which reviews use. ` +
              'Ask the user to attach it again with /modulator spec <path>.'
            : `Path "${rawPath}" escapes repository checkout (${check.reason})`,
        };
      }
    }
  }
  return { approved: true, reason: null };
}

/**
 * Build a validated `AdapterCapabilities` object for the Pi v2 adapter.
 */
export function buildPiAdapterCapabilities(overrides = {}) {
  const caps = {
    schema_version: SCHEMA_VERSIONS.ADAPTER_CAPABILITIES,
    adapter_id: overrides.adapter_id ?? 'pi',
    adapter_version: overrides.adapter_version ?? '2.0.0',
    display_name: overrides.display_name ?? 'Pi Coding Agent Adapter',
    capabilities: {
      ...DEFAULT_CAPABILITIES,
      ...(overrides.capabilities ?? {}),
    },
    storage: {
      artifact_dir_outside_checkout: true,
      local_records_default: true,
      ...(overrides.storage ?? {}),
    },
    budgets: {
      start: {
        ...DEFAULT_BUDGETS.start,
        ...(overrides.budgets?.start ?? {}),
      },
      mid_session: {
        ...DEFAULT_BUDGETS.mid_session,
        ...(overrides.budgets?.mid_session ?? {}),
      },
      retries: {
        ...DEFAULT_BUDGETS.retries,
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
    throw new Error(`Invalid Pi adapter capabilities:\n- ${check.errors.join('\n- ')}`);
  }
  return caps;
}

/**
 * Create the Pi Modulator v2 Adapter conforming to `assertImplementsAdapter`.
 */
export function createPiAdapter(options = {}) {
  const defaultCwd = resolve(options.cwd ?? process.cwd());
  const scratchDir = options.scratchDir
    ? resolve(options.scratchDir)
    : join(tmpdir(), 'pi-modulator-v2-scratch');
  const registry = options.registry ?? null;
  const clock = typeof options.clock === 'function' ? options.clock : () => Date.now();
  const enforceCheckoutBoundary = options.enforceCheckoutBoundary !== false;
  const preferWorktree = options.preferWorktree !== false;
  const customApprovalCheck = typeof options.approvalCheck === 'function' ? options.approvalCheck : null;
  const reviewRunner = typeof options.reviewRunner === 'function' ? options.reviewRunner : null;
  const reviewTimeoutMs = options.reviewTimeoutMs ?? null;

  let mode = RUN_MODE_SET.has(options.mode) ? options.mode : 'active';
  let allowReviewCalls = options.allowReviewCalls !== false;

  const supportsTransform = (target) => registry?.listTransforms?.().some((name) => {
    const def = registry.getTransform(name);
    return typeof def?.apply === 'function' && def.targets.includes(target);
  }) ?? false;
  const adapterCapabilities = buildPiAdapterCapabilities({
    adapter_id: options.adapter_id,
    adapter_version: options.adapter_version,
    display_name: options.display_name,
    capabilities: {
      ...options.capabilities,
      isolated_review: Boolean(reviewRunner) && options.capabilities?.isolated_review !== false,
      change_input: supportsTransform('input') && options.capabilities?.change_input !== false,
      change_output: supportsTransform('output') && options.capabilities?.change_output !== false,
    },
    storage: options.storage,
    budgets: options.budgets,
    conflict_resolution: options.conflict_resolution,
  });

  // Per-session mutable runtime state (strictly outside engine).
  const sessions = new Map();
  // Real paths of the files stored for each session. The extension passes its
  // own map, so that a pack reload keeps the files the model was told about.
  const storedOutputs = options.storedOutputs ?? new Map();
  // A function, because the user can attach, replace or clear the spec at any time.
  const attachedSpec = options.attachedSpec ?? (() => null);
  let lastEffects = null;

  function ensureSessionState(sessionId) {
    const key = sessionId || 'default';
    if (!sessions.has(key)) {
      sessions.set(key, {
        cwd: defaultCwd,
        startSections: {},
        startFrozen: false,
        startSent: [], // The start rules in the context, which share one budget.
        promptPrefixSha256: sha256Prefixed('{}'),
        pendingTells: new Map(),
        spentMs: options.initialAccounting?.spentMs ?? 0,
        spentUsd: options.initialAccounting?.spentUsd ?? 0,
        reviewPasses: options.initialAccounting?.reviewPasses ?? 0,
        reviewDepth: 0,
        model: null,
        approvalChecks: [],
        activeReviewControllers: new Set(),
      });
    }
    return sessions.get(key);
  }

  function storedOutputsFor(sessionId) {
    const key = sessionId || 'default';
    if (!storedOutputs.has(key)) storedOutputs.set(key, new Set());
    return storedOutputs.get(key);
  }

  // These results are the attached spec, or parts of a longer text, that the model asked for.
  // Storing one would give the model a reference instead of the text.
  function isRequestedText(event, cwd) {
    if (event.tool !== 'read') return event.tool === 'modulator_review_diff';
    const { absPath } = resolveInsideCheckout(cwd, event.path);
    return storedOutputsFor(event.session_id).has(absPath) || holdsAttachedSpec(attachedSpec(), absPath);
  }

  async function runApprovalCheck({ tool, input, originalInput = null, isTransformed = false, transform = null, event = null }) {
    const sessionState = ensureSessionState(event?.session_id);
    const { cwd } = sessionState;
    const builtIn = defaultSafetyApprovalCheck({
      tool, input, cwd, enforceCheckoutBoundary,
      storedOutputs: storedOutputsFor(event?.session_id), attachedSpec: attachedSpec(),
    });
    let result = builtIn;
    if (builtIn.approved && customApprovalCheck) {
      let custom;
      try {
        custom = await customApprovalCheck({
          tool,
          input: structuredClone(input),
          originalInput: originalInput ? structuredClone(originalInput) : null,
          isTransformed,
          transform,
          event,
          cwd,
        });
      } catch {
        custom = { approved: false, reason: 'Adapter approval check failed' };
      }
      if (typeof custom === 'boolean') {
        result = { approved: custom, reason: custom ? null : 'Rejected by adapter approval check' };
      } else if (custom && typeof custom === 'object') {
        result = {
          approved: custom.approved === true,
          reason: custom.approved === true ? null : String(custom.reason ?? 'Rejected by adapter approval check'),
        };
      } else {
        result = { approved: false, reason: 'Invalid approval check result (fail-closed)' };
      }
    }
    sessionState.approvalChecks.push({
      tool,
      isTransformed,
      transform,
      approved: result.approved,
      reason: result.reason,
      call_id: event?.call_id ?? null,
    });
    return result;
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
    if (reason && callId === null && pending.length) {
      state.startSections = {};
      state.promptPrefixSha256 = sha256Prefixed('{}');
    }
    return {
      messages: pending.map(item => item.message),
      outcomes: pending.map(({ id, bytes }) => reason
        ? { ...id, status: 'failed', injected_bytes: 0, failure_reason: reason.slice(0, 1000) }
        : { ...id, status: 'delivered', injected_bytes: bytes }),
    };
  }

  function createEmptyDeliveryContext(overrides = {}) {
    return {
      systemSections: {},
      toolInput: overrides.toolInput ?? null,
      inputRewrite: null,
      block: null,
      toolResult: overrides.toolResult ?? null,
      appendedToolNotes: [],
      turnTailMessages: [],
      finishRefusal: null,
      finishEnds: false, // The run ends whatever the decision is, so a refusal cannot reach the model.
      reviewOutcome: null,
      signal: overrides.signal ?? null,
      ...overrides,
    };
  }

  async function applyDecision(decision, event, deliveryContext = null) {
    const ctx = deliveryContext ?? createEmptyDeliveryContext();
    const actions = Array.isArray(decision?.actions) ? decision.actions : [];
    const sessionState = ensureSessionState(event?.session_id ?? decision?.session_id);

    const { cwd } = sessionState;
    if (event?.model) sessionState.model = event.model;
    if (event?.type === 'start' && typeof event.start?.review_depth === 'number') {
      sessionState.reviewDepth = event.start.review_depth;
    }
    if (typeof event?.observations?.elapsed_ms === 'number') {
      sessionState.spentMs = Math.max(sessionState.spentMs, event.observations.elapsed_ms);
    }
    if (typeof event?.usage?.spend_usd === 'number') {
      sessionState.spentUsd += event.usage.spend_usd;
    }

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

    // Pre-combine finish refusals when multiple finish refusals are present.
    let combinedFinishReason = null;
    if (hasFinishRefusal && caps.refuse_finish && !ctx.finishEnds) {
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

    let inputChanged = false;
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
          if (ctx.finishEnds) {
            outcomes.push({
              ...id,
              status: 'failed',
              injected_bytes: 0,
              failure_reason: 'The run ended before the refusal could be delivered',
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
          const alreadySent = ctx.sentStartRules?.has(action.rule_id);
          if (alreadySent || (!ctx.startAsMessage && (sessionState.startFrozen || event.turn > 0))) {
            outcomes.push({
              ...id,
              status: 'failed',
              injected_bytes: 0,
              failure_reason: alreadySent
                ? 'An earlier message in this conversation already has it'
                : 'Start prompt prefix is frozen to preserve KV prompt cache',
            });
            continue;
          }
          const separator = (ctx.startAsMessage ? ctx.turnTailMessages.length : sessionState.startSent.length) ? '\n\n' : '';
          const addedBytes = bytes + separator.length;
          const tokens = Math.ceil(addedBytes / 4);
          const maxBytes = budgets.start.max_bytes;
          const maxMessages = budgets.start.max_messages ?? Infinity;
          const usedBytes = sessionState.startSent.reduce((sum, sent) => sum + sent.bytes, 0);
          const usedTokens = sessionState.startSent.reduce((sum, sent) => sum + sent.tokens, 0);
          const nextMessage = sessionState.startSent.length + 1;
          if (
            usedBytes + addedBytes > maxBytes ||
            usedTokens + tokens > (budgets.start.max_tokens ?? Infinity) ||
            nextMessage > maxMessages
          ) {
            outcomes.push({
              ...id,
              status: 'failed',
              injected_bytes: 0,
              failure_reason: `Start prompt budget exceeded (used ${usedBytes}+${addedBytes}/${maxBytes} bytes, ${nextMessage}/${maxMessages} messages)`,
            });
            continue;
          }
          // A compaction can remove a message, but not the system prompt.
          sessionState.startSent.push({ seq: ctx.startAsMessage ? event.seq : null, bytes: addedBytes, tokens });
          if (ctx.startAsMessage) {
            ctx.turnTailMessages.push(message);
            outcomes.push({ ...id, status: 'delivered', injected_bytes: addedBytes, prompt_position: 'turn_tail' });
            continue;
          }
          sessionState.startSections.modulator_start =
            (sessionState.startSections.modulator_start ?? '') + separator + message;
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
          // Attach to allowed tool call's result (preserving prompt cache).
          outcomes.push(queueTell(sessionState, event.call_id, id, message, bytes));
          continue;
        }

        if (event?.type === 'tool_result') {
          ctx.appendedToolNotes.push(message);
          outcomes.push({
            ...id,
            status: 'delivered',
            injected_bytes: bytes,
          });
          continue;
        }

        // Mid-session turn tail fallback (never mutates start prefix).
        ctx.turnTailMessages.push(message);
        outcomes.push({
          ...id,
          status: 'delivered',
          injected_bytes: bytes,
        });
        continue;
      }

      // ---------------- CHANGE ----------------
      if (action.action_type === 'change') {
        if (action.target === 'input' && event?.type === 'tool_call') {
          if (!caps.change_input) {
            outcomes.push({
              ...id,
              status: 'failed',
              injected_bytes: 0,
              failure_reason: 'Unsupported adapter capability: change_input',
            });
            continue;
          }
          if (hasToolRefusal || ctx.block?.block) {
            outcomes.push({
              ...id,
              status: 'failed',
              injected_bytes: 0,
              failure_reason: 'Tool call refused before execution; input transform skipped',
            });
            continue;
          }
          if (inputChanged) {
            outcomes.push({
              ...id,
              status: 'failed',
              injected_bytes: 0,
              failure_reason: 'At most one input transform may be applied per tool call',
            });
            continue;
          }
          const transformDef = registry?.getTransform?.(action.transform);
          if (
            !transformDef ||
            typeof transformDef.apply !== 'function' ||
            !transformDef.targets.includes('input')
          ) {
            outcomes.push({
              ...id,
              status: 'failed',
              injected_bytes: 0,
              failure_reason: `Unknown or incompatible input transform "${action.transform}"`,
            });
            continue;
          }

          const originalInput = isPlainObject(ctx.toolInput)
            ? ctx.toolInput
            : isPlainObject(event?.input)
              ? event.input
              : {};
          const beforeSha = sha256Prefixed(canonicalJson(originalInput));

          let transformed;
          try {
            transformed = transformDef.apply(
              structuredClone(originalInput),
              action.transform_params,
              {
                event, cwd, scratchDir,
                ...(action.transform === 'widen_small_read' && event.tool === 'read'
                  ? { file_lines: smallFileLines(cwd, originalInput.path) }
                  : {}),
              },
            );
            // A descriptor carries the proposed arguments in after. The
            // built-in registry wrappers return the arguments directly.
            if (transformed?.target === 'input' && Object.hasOwn(transformed, 'changed')) {
              if (transformed.rejected_fields?.length) {
                const reason = 'Input transform rejected unsafe tool arguments';
                ctx.block = { block: true, reason, ruleIds: [action.rule_id] };
                outcomes.push({ ...id, status: 'failed', injected_bytes: 0, failure_reason: reason });
                continue;
              }
              transformed = transformed.changed === true ? transformed.after : originalInput;
            }
          } catch (err) {
            ctx.block = { block: true, reason: 'Input transform failed', ruleIds: [action.rule_id] };
            outcomes.push({
              ...id,
              status: 'failed',
              injected_bytes: 0,
              failure_reason: `Input transform "${action.transform}" threw: ${String(err?.message ?? err)}`.slice(0, 1000),
            });
            continue;
          }

          if (!isPlainObject(transformed)) {
            ctx.block = { block: true, reason: 'Invalid transformed input', ruleIds: [action.rule_id] };
            outcomes.push({
              ...id,
              status: 'failed',
              injected_bytes: 0,
              failure_reason: `Input transform "${action.transform}" did not return a plain object`,
            });
            continue;
          }

          const afterSha = sha256Prefixed(canonicalJson(transformed));
          if (beforeSha === afterSha) {
            outcomes.push({ ...id, status: 'failed', injected_bytes: 0, failure_reason: 'Input unchanged' });
            continue;
          }
          // Re-run adapter safety/approval check on the transformed input BEFORE execution.
          const approval = await runApprovalCheck({
            tool: event.tool,
            input: transformed,
            originalInput,
            isTransformed: true,
            transform: action.transform,
            event,
          });
          if (!approval.approved) {
            const failReason = `Transformed input rejected by approval check: ${approval.reason}`.slice(0, 1000);
            ctx.block = { block: true, reason: failReason, ruleIds: [action.rule_id] };
            outcomes.push({
              ...id,
              status: 'failed',
              injected_bytes: 0,
              failure_reason: failReason,
            });
            continue;
          }

          const summary = summarizeInputDiff(originalInput, transformed);
          inputChanged = true;
          ctx.toolInput = transformed;
          ctx.inputRewrite = {
            before_sha256: beforeSha,
            after_sha256: afterSha,
            summary,
          };
          outcomes.push({
            ...id,
            status: 'delivered',
            injected_bytes: 0,
            input_rewrite: {
              before_sha256: beforeSha,
              after_sha256: afterSha,
              summary,
            },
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
          if (isRequestedText(event, cwd)) {
            outcomes.push({
              ...id,
              status: 'failed',
              injected_bytes: 0,
              failure_reason: 'The model requested this text',
            });
            continue;
          }
          if (ctx.toolResult?.keepText) {
            outcomes.push({
              ...id,
              status: 'failed',
              injected_bytes: 0,
              failure_reason: 'The harness needs this text unchanged',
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
          let retainedReadLines;
          try {
            ({ finalText, storedPath, retainedReadLines } = transformOutput({
              action, transformDef, cwd, scratchDir, event,
              retainedFailures: ctx.toolResult?.retainedFailures,
              originalText, originalIsError, content: ctx.toolResult?.content,
            }));
            if (storedPath) storedOutputsFor(event.session_id).add(realpathSync.native(storedPath));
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
          // CRITICAL INVARIANT: preserve original isError regardless of transform output.
          ctx.toolResult = {
            text: finalText,
            content: [
              { type: 'text', text: finalText },
              ...(ctx.toolResult?.content ?? []).filter(block => block.type !== 'text'),
            ],
            isError: originalIsError,
            storedArtifactPath: storedPath,
            ...(retainedReadLines && { retainedReadLines }),
            transformed: true,
          };

          const injectedBytes = Buffer.byteLength(finalText, 'utf8');
          outcomes.push({
            ...id,
            status: 'delivered',
            injected_bytes: injectedBytes,
            ...(storedPath ? { stored_artifact_path: storedPath } : {}),
          });
          continue;
        }
      }

      // ---------------- REVIEW ----------------
      if (action.action_type === 'review') {
        if (!caps.isolated_review && allowReviewCalls) {
          if (event?.role === 'build' && event.type === 'finish') {
            ctx.reviewOutcome = { failure_reason: 'Isolated review is unavailable on this adapter' };
          }
          outcomes.push({
            ...id,
            status: 'failed',
            injected_bytes: 0,
            failure_reason: 'Unsupported adapter capability: isolated_review',
          });
          continue;
        }
        if (event?.role !== 'build') {
          outcomes.push({
            ...id,
            status: 'failed',
            injected_bytes: 0,
            failure_reason: `Review action is gated to build role; skipped in "${event?.role}" role`,
          });
          continue;
        }
        if (hasFinishRefusal && adapterCapabilities.conflict_resolution.finish_refusals_before_review) {
          outcomes.push({
            ...id,
            status: 'failed',
            injected_bytes: 0,
            failure_reason: 'Skipped review because finish was refused',
          });
          continue;
        }

        if (event.type !== 'finish' || event.finish_status !== 'attempt' ||
            ctx.reviewOutcome || sessionState.activeReviewControllers.size > 0) {
          const reason = 'Review requires an independent build finish attempt';
          if (event.type === 'finish') ctx.reviewOutcome ??= { failure_reason: reason };
          outcomes.push({ ...id, status: 'failed', injected_bytes: 0, failure_reason: reason });
          continue;
        }
        const reviewController = new AbortController();
        const onExternalAbort = () => reviewController.abort(ctx.signal?.reason);
        if (ctx.signal) {
          if (ctx.signal.aborted) reviewController.abort(ctx.signal.reason);
          else ctx.signal.addEventListener('abort', onExternalAbort, { once: true });
        }
        sessionState.activeReviewControllers.add(reviewController);

        let reviewRes;
        try {
          reviewRes = await runIsolatedReview({
            cwd,
            scratchDir,
            parentSessionId: event.session_id,
            model: event.model ?? sessionState.model ?? 'unknown-model',
            reviewDepth: sessionState.reviewDepth,
            maxReviewDepth: budgets.retries.max_review_depth,
            currentReviewPasses: sessionState.reviewPasses,
            maxReviewPasses: budgets.retries.max_review_passes_per_session,
            allowReviewCalls,
            prompt: action.message ?? '',
            reviewBrief: event.observations?.facts?.review_brief ?? null,
            baseSha: event.observations?.git?.review_base_sha ?? null,
            budgetLimits: budgets.parent_task_limits,
            spentMs: sessionState.spentMs,
            spentUsd: sessionState.spentUsd,
            reviewTimeoutMs,
            signal: reviewController.signal,
            preferWorktree,
            clock,
            reviewRunner,
            createWorkspace: options.createReviewWorkspace,
          });
        } finally {
          sessionState.activeReviewControllers.delete(reviewController);
          if (ctx.signal) ctx.signal.removeEventListener('abort', onExternalAbort);
        }

        if (budgets.parent_task_limits.charge_reviews_and_retries) {
          sessionState.spentMs += reviewRes.elapsed_ms ?? 0;
          sessionState.spentUsd += reviewRes.spend_usd ?? 0;
        }
        if (reviewRes.review_result) {
          sessionState.reviewPasses += 1;
        }

        const hasBlockingFindings =
          reviewRes.review_result?.verdict === 'needs-fix' ||
          (Array.isArray(reviewRes.review_result?.findings) &&
            reviewRes.review_result.findings.some((f) => f.severity === 'blocking'));

        ctx.reviewOutcome = {
          ...reviewRes,
          needsRepair:
            !reviewRes.ok ||
            reviewRes.review_result?.verdict !== 'pass' ||
            hasBlockingFindings,
          repairPrompt: formatReviewFindingsForBuilder(reviewRes.review_result, { cwd }),
        };

        if (reviewRes.delivered) {
          outcomes.push({
            ...id,
            status: 'delivered',
            injected_bytes: Buffer.byteLength(action.message ?? '', 'utf8'),
          });
        } else {
          outcomes.push({
            ...id,
            status: 'failed',
            injected_bytes: 0,
            failure_reason: (reviewRes.failure_reason ?? 'Isolated review failed').slice(0, 1000),
          });
        }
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

    // Adapter runtime controls & inspection helpers (outside Engine contract).
    getMode() {
      return mode;
    },

    setMode(nextMode) {
      if (!RUN_MODE_SET.has(nextMode)) {
        throw new Error(`Invalid Pi adapter mode "${nextMode}"; expected active, silent, or off`);
      }
      mode = nextMode;
    },

    getAllowReviewCalls() {
      return allowReviewCalls;
    },

    setAllowReviewCalls(enabled) {
      allowReviewCalls = Boolean(enabled);
    },

    getStartPrefixSections(sessionId) {
      return { ...ensureSessionState(sessionId).startSections };
    },

    getPromptPrefixSha256(sessionId) {
      return ensureSessionState(sessionId).promptPrefixSha256;
    },

    getCwd() {
      return defaultCwd;
    },

    settleTells,

    /** Free the start budget of messages from the events `seqs`, which a compaction removed. */
    forgetStartRules(sessionId, seqs) {
      const state = ensureSessionState(sessionId);
      state.startSent = state.startSent.filter(({ seq }) => !seqs.includes(seq));
    },

    failPendingTells(sessionId, reason) {
      const state = ensureSessionState(sessionId);
      return [...state.pendingTells.keys()].flatMap(id => settleTells(sessionId, id, reason).outcomes);
    },

    consumePendingCallTells(sessionId, callId) {
      return settleTells(sessionId, callId).messages;
    },

    runApprovalCheck,

    createDeliveryContext: createEmptyDeliveryContext,

    getSessionAccounting(sessionId) {
      const st = ensureSessionState(sessionId);
      return {
        spentMs: st.spentMs,
        spentUsd: st.spentUsd,
        reviewPasses: st.reviewPasses,
        reviewDepth: st.reviewDepth,
        promptPrefixSha256: st.promptPrefixSha256,
        approvalChecks: structuredClone(st.approvalChecks),
      };
    },

    abortInFlightReviews(sessionId, reason = new Error('Session cancelled')) {
      const st = ensureSessionState(sessionId);
      for (const ctrl of st.activeReviewControllers) {
        if (!ctrl.signal.aborted) ctrl.abort(reason);
      }
    },

    resetSession(sessionId, cwd = defaultCwd) {
      if (sessionId) {
        sessions.delete(sessionId);
        ensureSessionState(sessionId).cwd = resolve(cwd);
      } else sessions.clear();
    },

    getLastEffects() {
      return lastEffects;
    },
  };
}
