// OpenCode Modulator v2 Adapter core.
// Conforms to AdapterInterface (`getCapabilities`, `applyDecision`) and Guarantee 2 fail-closed:
// declares only capabilities verified on the real host (`tell` and `refuse_call`, plus `change_output` and
// `refuse_finish` on 2.x)
// and fails closed on the others. Never silently downgrades a refusal, transform, or review.
// Pure Node >=22.19 ESM, zero external dependencies.

import { join, resolve } from 'node:path';
import { isMainThread } from 'node:worker_threads';
import { loadModelProfiles } from '../../config/model-profiles.mjs';
import { resolveSessionConfig } from '../../config/resolve-config.mjs';
import {
  CONTRACT_ERROR_CODES,
  DEFAULT_BUDGETS,
  DEFAULT_CONFLICT_RESOLUTION,
  PACK_LAYERS,
  ROLE_SET,
  RUN_MODE_SET,
  SCHEMA_VERSIONS,
  canonicalJson,
  checkRuleCapabilities,
  validateAdapterCapabilities,
  validateEvent,
} from '../../contracts/index.mjs';
import { stackFileFacts } from '../stack-signals.mjs';
import { frameworkFacts } from '../framework-context.mjs';
import { withoutFindingDetails } from '../pi/isolated-review.mjs';
import { createActivityLog } from '../pi/activity-log.mjs';
import { reviewFinishFields } from '../pi/spawn-review.mjs';
import { createStackSession, fileCheckRules, finishStackEvidence, stackDigestRoles } from '../stack-session.mjs';
import { describeUnresolvedChecks } from '../unresolved-checks.mjs';
import { formatModulatorNotes } from '../reminder-format.mjs';
import { ruleDescriptions } from '../activity-line.mjs';
import { transformOutput } from '../dsh/adapter.mjs';
import { createAdapterRecordStore } from '../records.mjs';
import { createEngine } from '../../core/index.mjs';
import { createDefaultRegistry } from '../../detectors/index.mjs';
import { RE_SOURCE_FILE } from '../../detectors/helpers.mjs';
import {
  DEFAULT_BUNDLED_PACKS_DIR,
  createTrustStore,
  defaultStateDir,
  discoverPacks,
  formatUnsupportedRules,
  resolvePacks,
} from '../../packs/index.mjs';
import { createToastLines, createWorkflow } from './workflow.mjs';
import {
  captureObservationsForEvent,
  captureOutputSummary,
  checkoutRoot,
  isPathOutsideCheckout,
  extractOpenCodeCommand,
  extractOpenCodePath,
  normalizeOpenCodeToolName,
  sha256Prefixed,
} from './observations.mjs';

/**
 * Empirically verified headless capability set for OpenCode 1.18.31
 * (also checked against `@opencode-ai/plugin@1.19.6`, which adds no stop veto
 * or `tool.execute.error` hook).
 */
export const OPENCODE_VERIFIED_CAPABILITIES = Object.freeze({
  tell: true,
  change_input: false,
  change_output: false,
  refuse_call: true,
  refuse_finish: false,
  isolated_review: false,
  cancel_observation: false,
});

const HAS_TIME_LIMIT = 'OpenCode already limits every bash command to 120 seconds by default';
/** Rules the plugin turns off itself because OpenCode already does their job. */
export const OPENCODE_BUILT_IN_RULES = Object.freeze({
  'limit-command-time': HAS_TIME_LIMIT,
  'limit-root-search-time': HAS_TIME_LIMIT,
  'limit-test-time': HAS_TIME_LIMIT,
});

/** What differs between the hosts. `plugin-v2.mjs` holds the values of OpenCode 2.x, and `../kilo/` those of Kilo Code. */
const OPENCODE_1_HOST = Object.freeze({
  name: 'OpenCode',
  adapter_id: 'opencode',
  display_name: 'OpenCode Adapter',
  capabilities: OPENCODE_VERIFIED_CAPABILITIES,
  builtInRules: OPENCODE_BUILT_IN_RULES,
});

// Tells from calls that a script made. They wait for the next result that the model itself reads.
const NESTED_TELLS = Symbol('nested');

/**
 * Build a validated `AdapterCapabilities` object for the OpenCode v2 adapter.
 * Rejects attempts to advertise unverified capabilities as `true` (Guarantee 2).
 */
export function buildOpenCodeAdapterCapabilities(overrides = {}, host = OPENCODE_1_HOST) {
  const requestedCaps = overrides.capabilities ?? {};
  for (const [flag, verified] of Object.entries(host.capabilities)) {
    if (!verified && requestedCaps[flag] === true) {
      throw new Error(
        `${host.name} adapter does not support capability "${flag}"; refuse to advertise an unverified capability`,
      );
    }
  }

  const caps = {
    schema_version: SCHEMA_VERSIONS.ADAPTER_CAPABILITIES,
    adapter_id: overrides.adapter_id ?? host.adapter_id,
    adapter_version: overrides.adapter_version ?? '2.0.0',
    display_name: overrides.display_name ?? host.display_name,
    capabilities: Object.fromEntries(Object.entries(host.capabilities).map(
      ([flag, verified]) => [flag, verified && requestedCaps[flag] !== false],
    )),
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
        ...(host.capabilities.refuse_finish ? {} : { max_finish_refusals_per_session: 0 }),
        max_review_passes_per_session: 0,
        max_review_depth: 0,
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
    throw new Error(`Invalid ${host.name} adapter capabilities:\n- ${check.errors.join('\n- ')}`);
  }
  return caps;
}

/**
 * Inspect one or more rule packs (raw RulePack objects or LoadedPack `{ pack }` descriptors)
 * and compute the exact sorted list of rule IDs that OpenCode cannot run. The plugin leaves out those in
 * the shipped universal pack and detected stack packs; an operator must disable or replace the others.
 *
 * @param {Array<object>} packInputs
 * @param {object} [capabilities]
 * @returns {{
 *   disabled_rules: string[],
 *   compatible: string[],
 *   incompatible: Array<{
 *     rule_id: string,
 *     pack_id: string,
 *     pack_layer: string,
 *     required: string[],
 *     missing: string[],
 *     reason: string,
 *   }>,
 * }}
 */
export function computeOpenCodeCompatibleDisables(
  packInputs = [],
  capabilities = buildOpenCodeAdapterCapabilities(),
) {
  if (!Array.isArray(packInputs)) {
    throw new TypeError('computeOpenCodeCompatibleDisables expects an array of rule packs');
  }

  const normalizedPacks = packInputs
    .map((item) => (item && typeof item === 'object' && item.pack ? item.pack : item))
    .filter((pack) => pack && typeof pack === 'object' && Array.isArray(pack.rules));

  const layerRank = (layer) => {
    const idx = PACK_LAYERS.indexOf(layer);
    return idx === -1 ? PACK_LAYERS.length : idx;
  };
  const orderedPacks = [...normalizedPacks].sort((a, b) => {
    const diff = layerRank(a.layer) - layerRank(b.layer);
    if (diff !== 0) return diff;
    return String(a.pack_id ?? '').localeCompare(String(b.pack_id ?? ''));
  });

  const effectiveById = new Map();
  const seenByLayer = new Map();
  for (const pack of orderedPacks) {
    const layer = pack.layer ?? 'team';
    if (!seenByLayer.has(layer)) seenByLayer.set(layer, new Set());
    for (const rule of pack.rules) {
      if (rule && typeof rule.id === 'string') seenByLayer.get(layer).add(rule.id);
    }
  }
  for (const pack of orderedPacks) {
    const layer = pack.layer ?? 'team';
    const ownIds = new Set();
    for (const rule of pack.rules) {
      if (!rule || typeof rule.id !== 'string') continue;
      ownIds.add(rule.id);
      effectiveById.set(rule.id, {
        rule,
        pack_id: pack.pack_id ?? '<unknown>',
        pack_layer: pack.layer ?? rule.pack ?? 'team',
        disabled: rule.enabled === false,
      });
    }
    if (Array.isArray(pack.disabled_rules)) {
      const layerIds = seenByLayer.get(layer);
      for (const id of pack.disabled_rules) {
        if (layerIds?.has(id) && !ownIds.has(id)) continue;
        const entry = effectiveById.get(id);
        if (entry) entry.disabled = true;
      }
    }
  }

  const compatible = [];
  const incompatible = [];

  for (const [ruleId, entry] of effectiveById.entries()) {
    if (entry.disabled) continue;
    const capCheck = checkRuleCapabilities(entry.rule, capabilities);
    if (capCheck.ok) {
      compatible.push(ruleId);
    } else {
      incompatible.push({
        rule_id: ruleId,
        pack_id: entry.pack_id,
        pack_layer: entry.pack_layer,
        required: capCheck.required,
        missing: capCheck.missing,
        reason: capCheck.issues[0]?.message ?? `Unsupported capability: ${capCheck.missing.join(', ')}`,
      });
    }
  }

  compatible.sort();
  incompatible.sort((a, b) => a.rule_id.localeCompare(b.rule_id));

  return {
    disabled_rules: incompatible.map((item) => item.rule_id),
    compatible,
    incompatible,
  };
}

/**
 * Create the OpenCode Modulator v2 Adapter conforming to `assertImplementsAdapter`.
 */
export function createOpenCodeAdapter(options = {}, host = OPENCODE_1_HOST) {
  const defaultCwd = resolve(options.cwd ?? process.cwd());
  let mode = RUN_MODE_SET.has(options.mode) ? options.mode : 'active';

  const adapterCapabilities = options.capabilities?.schema_version === SCHEMA_VERSIONS.ADAPTER_CAPABILITIES
    ? buildOpenCodeAdapterCapabilities({
        adapter_id: options.adapter_id ?? options.capabilities.adapter_id,
        adapter_version: options.adapter_version ?? options.capabilities.adapter_version,
        display_name: options.display_name ?? options.capabilities.display_name,
        capabilities: options.capabilities.capabilities,
        storage: options.storage ?? options.capabilities.storage,
        budgets: options.budgets ?? options.capabilities.budgets,
        conflict_resolution: options.conflict_resolution ?? options.capabilities.conflict_resolution,
      }, host)
    : buildOpenCodeAdapterCapabilities({
        adapter_id: options.adapter_id,
        adapter_version: options.adapter_version,
        display_name: options.display_name,
        capabilities: options.capabilities,
        storage: options.storage,
        budgets: options.budgets,
        conflict_resolution: options.conflict_resolution,
      }, host);

  const sessions = new Map();
  let lastEffects = null;

  function ensureSessionState(sessionId) {
    const key = sessionId || 'default';
    if (!sessions.has(key)) {
      sessions.set(key, {
        cwd: defaultCwd,
        startPrefix: '',
        startFrozen: false,
        startBytes: 0,
        startTokens: 0,
        startMessages: 0,
        promptPrefixSha256: sha256Prefixed('""'),
        pendingTells: new Map(),
        model: null,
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
      state.startPrefix = '';
      state.promptPrefixSha256 = sha256Prefixed('""');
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

  function createEmptyDeliveryContext(overrides = {}) {
    return {
      systemPrefix: '',
      deferStartDelivery: false,
      block: null,
      finishRefusal: null,
      appendedToolNotes: [],
      turnTailMessages: [],
      nested: false,
      toolResult: null,
      ...overrides,
    };
  }

  async function applyDecision(decision, event, deliveryContext = null) {
    const ctx = deliveryContext ?? createEmptyDeliveryContext();
    const actions = Array.isArray(decision?.actions) ? decision.actions : [];
    const sessionState = ensureSessionState(event?.session_id ?? decision?.session_id);

    if (event?.model) sessionState.model = event.model;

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
          const reason = `[${action.rule_id}] ${action.message}`;
          ctx.finishRefusal = [ctx.finishRefusal, reason].filter(Boolean).join('\n');
          outcomes.push({ ...id, status: 'delivered', injected_bytes: Buffer.byteLength(reason, 'utf8') });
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

      // ---------------- CHANGE ----------------
      if (action.action_type === 'change' && action.target === 'output' && event?.type === 'tool_result' &&
          caps.change_output) {
        try {
          if (ctx.nested) throw new Error('a script reads this output, not the model');
          if (ctx.toolResult.storedPath !== undefined) throw new Error('another rule already changed this output');
          const transformDef = options.registry?.getTransform?.(action.transform);
          if (!transformDef?.targets.includes('output')) throw new Error(`unknown transform "${action.transform}"`);
          const { finalText, storedPath } = transformOutput({
            action, transformDef, event, cwd: sessionState.cwd, scratchDir: options.scratchDir,
            originalText: ctx.toolResult.text, originalIsError: event.is_error,
          });
          ctx.toolResult = { text: finalText, storedPath };
          outcomes.push({
            ...id,
            status: 'delivered',
            injected_bytes: Buffer.byteLength(finalText, 'utf8'),
            ...(storedPath ? { stored_artifact_path: storedPath } : {}),
          });
        } catch (err) {
          outcomes.push({
            ...id,
            status: 'failed',
            injected_bytes: 0,
            failure_reason: `Output not changed: ${err?.message ?? err}`.slice(0, 1000),
          });
        }
        continue;
      }
      if (action.action_type === 'change') {
        const missingFlag =
          action.target === 'input' || event?.type === 'tool_call' ? 'change_input' : 'change_output';
        outcomes.push({
          ...id,
          status: 'failed',
          injected_bytes: 0,
          failure_reason: `Unsupported adapter capability: ${missingFlag}`,
        });
        continue;
      }

      // ---------------- REVIEW (fail-closed) ----------------
      if (action.action_type === 'review') {
        outcomes.push({
          ...id,
          status: 'failed',
          injected_bytes: 0,
          failure_reason: 'Unsupported adapter capability: isolated_review',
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
          const separator = sessionState.startMessages > 0 ? '\n\n' : '';
          const addedBytes = bytes + separator.length;
          const tokens = Math.ceil(addedBytes / 4);
          const maxBytes = budgets.start.max_bytes;
          const maxTokens = budgets.start.max_tokens ?? Infinity;
          const maxMessages = budgets.start.max_messages ?? Infinity;

          if (
            sessionState.startBytes + addedBytes > maxBytes ||
            sessionState.startTokens + tokens > maxTokens ||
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

          sessionState.startPrefix = `${sessionState.startPrefix}${separator}${message}`;
          sessionState.startBytes += addedBytes;
          sessionState.startTokens += tokens;
          sessionState.startMessages += 1;
          sessionState.promptPrefixSha256 = sha256Prefixed(canonicalJson(sessionState.startPrefix));
          ctx.systemPrefix = sessionState.startPrefix;

          if (ctx.deferStartDelivery) {
            outcomes.push(queueTell(sessionState, null, id, message, addedBytes));
          } else {
            outcomes.push({
              ...id,
              status: 'delivered',
              injected_bytes: addedBytes,
            });
          }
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
          outcomes.push(queueTell(sessionState, event.call_id, id, message, bytes));
          continue;
        }

        if (event?.type === 'tool_result' && ctx.nested) {
          outcomes.push(queueTell(sessionState, NESTED_TELLS, id, message, bytes));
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

        ctx.turnTailMessages.push(message);
        outcomes.push({
          ...id,
          status: 'delivered',
          injected_bytes: bytes,
        });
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
        throw new Error(`Invalid OpenCode adapter mode "${nextMode}"; expected active, silent, or off`);
      }
      mode = nextMode;
    },

    getStartPrefix(sessionId) {
      return ensureSessionState(sessionId).startPrefix;
    },

    getPromptPrefixSha256(sessionId) {
      return ensureSessionState(sessionId).promptPrefixSha256;
    },

    getCwd() {
      return defaultCwd;
    },

    settleTells,

    /** Keep a nested call's tells for the next result that the model reads. */
    deferTells(sessionId, callId) {
      const { pendingTells } = ensureSessionState(sessionId);
      const list = pendingTells.get(callId) ?? [];
      pendingTells.delete(callId);
      if (list.length > 0) pendingTells.set(NESTED_TELLS, [...(pendingTells.get(NESTED_TELLS) ?? []), ...list]);
    },

    failPendingTells(sessionId, reason) {
      const state = ensureSessionState(sessionId);
      return [...state.pendingTells.keys()].flatMap((id) => settleTells(sessionId, id, reason).outcomes);
    },

    createDeliveryContext: createEmptyDeliveryContext,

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

const RE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function sanitizeSessionId(raw, fallback = 'opencode-session') {
  const cleaned = String(raw ?? '').replace(/[^A-Za-z0-9._:-]/g, '-').replace(/^[^A-Za-z0-9]+/, '');
  const out = cleaned.slice(0, 128);
  return RE_SESSION_ID.test(out) ? out : fallback;
}

function boundedCallId(id) {
  const value = String(id ?? 'call');
  return value.length > 128 ? sha256Prefixed(value) : value;
}

function defaultPhaseForRole(role) {
  if (role === 'build') return 'build-1';
  if (role === 'review') return 'review-1';
  return 'chat';
}

function formatModelLabel(model) {
  if (!model) return 'unknown-model';
  if (typeof model === 'string') return model.trim() || 'unknown-model';
  if (typeof model === 'object') {
    const provider = String(model.providerID ?? model.provider ?? '').trim();
    const id = String(model.modelID ?? model.id ?? '').trim();
    if (provider && id) return `${provider}/${id}`;
    if (id) return id;
  }
  return 'unknown-model';
}

function normalizeUsage(usage) {
  const result = {};
  if (!usage || typeof usage !== 'object') return result;
  const fields = {
    input_tokens: usage.input_tokens ?? usage.input ?? usage.promptTokens,
    output_tokens: usage.output_tokens ?? usage.output ?? usage.completionTokens,
    cache_read_tokens: usage.cache_read_tokens ?? usage.cache?.read ?? usage.cacheRead,
    cache_write_tokens: usage.cache_write_tokens ?? usage.cache?.write ?? usage.cacheWrite,
    spend_usd: usage.spend_usd ?? usage.cost,
    elapsed_ms: usage.elapsed_ms,
  };
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      result[key] = key === 'spend_usd' ? value : Math.floor(value);
    }
  }
  return result;
}

const isList = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');
const isText = (value) => typeof value === 'string';
const OPTION_TYPES = Object.freeze({
  stacks: [isList, 'a list of stack names'],
  disabledRules: [isList, 'a list of rule IDs'],
  stateDir: [isText, 'a folder'],
  packsDir: [isText, 'a folder'],
  includeUniversal: [(value) => typeof value === 'boolean', 'true or false'],
});

/**
 * The host cannot run every check of the shipped stack packs. A stack that the project names must not stop the
 * session for this, so its rules count as loaded automatically: those that cannot run are left out and named.
 */
export const optionalShippedStacks = (packs, packsDir = DEFAULT_BUNDLED_PACKS_DIR) => packsDir === DEFAULT_BUNDLED_PACKS_DIR
  ? packs.map((loaded) => loaded.source_kind === 'bundled_stack' ? { ...loaded, default_pack: true } : loaded) : packs;

/**
 * Parse and validate plugin configuration from OpenCode context, explicit options, and env vars.
 * Fails closed on invalid role or mode values.
 */
export function resolveOpenCodePluginConfig(ctx = {}, options = {}, env = process.env) {
  const sourceOf = (option, name) => options[option] != null ? `plugin option "${option}"` : name;
  const cwd = resolve(options.cwd ?? ctx?.directory ?? ctx?.worktree ?? process.cwd());
  for (const [option, [isValid, expected]] of Object.entries(OPTION_TYPES)) {
    if (options[option] != null && !isValid(options[option])) {
      throw new Error(`Invalid plugin option "${option}" ${JSON.stringify(options[option])}: expected ${expected}`);
    }
  }

  const rawRole = options.role ?? env.MODULATOR_ROLE ?? 'chat';
  if (!ROLE_SET.has(rawRole)) {
    throw new Error(
      `Invalid ${sourceOf('role', 'MODULATOR_ROLE')} "${rawRole}": expected chat, build, or review`,
    );
  }

  const rawMode = options.mode ?? env.MODULATOR_MODE ?? null;
  if (rawMode !== null && !RUN_MODE_SET.has(rawMode)) {
    throw new Error(
      `Invalid ${sourceOf('mode', 'MODULATOR_MODE')} "${rawMode}": expected active, silent, or off`,
    );
  }

  const stacks = Array.isArray(options.stacks) ? [...new Set(options.stacks)] : null;
  const disabledRules = Array.isArray(options.disabledRules) ? [...new Set(options.disabledRules)] : [];
  const stateDir = resolve(options.stateDir ?? (env.MODULATOR_STATE_DIR?.trim() || defaultStateDir()));

  const packsDir = options.packsDir ? resolve(options.packsDir) : DEFAULT_BUNDLED_PACKS_DIR;
  const includeUniversal = options.includeUniversal;

  return {
    cwd,
    role: rawRole,
    mode: rawMode,
    stacks,
    disabledRules,
    stateDir,
    packsDir,
    includeUniversal,
  };
}

/**
 * Create an OpenCode lifecycle hook controller wired to an Engine and OpenCode Adapter.
 * Supports parent and `task` subagent sessions concurrently via per-session runtime state.
 */
export function createOpenCodeHookController({
  adapter,
  engine,
  cwd = adapter?.getCwd?.() ?? process.cwd(),
  role: initialRole = 'chat',
  mode: initialMode = null,
  clock = () => Date.now(),
  onEvent = null,
  onDelivery = null,
  captureEvents = false,
  stackOptions = {},
  describeRule = undefined,
  disabledRules = [],
} = {}) {
  if (!adapter || typeof adapter.getCapabilities !== 'function' || typeof adapter.applyDecision !== 'function') {
    throw new TypeError('createOpenCodeHookController requires a valid OpenCode adapter');
  }
  if (!engine || typeof engine.evaluate !== 'function' || typeof engine.reportDelivery !== 'function') {
    throw new TypeError('createOpenCodeHookController requires a valid Engine');
  }

  if (initialMode && RUN_MODE_SET.has(initialMode)) {
    adapter.setMode(initialMode);
  }
  if (!ROLE_SET.has(initialRole)) {
    throw new Error(`Invalid role "${initialRole}": expected chat, build, or review`);
  }

  const caps = adapter.getCapabilities();
  const maxElapsedMs = caps.budgets?.parent_task_limits?.max_elapsed_ms ?? null;
  const baseCwd = resolve(cwd);
  let role = initialRole;

  const stackOptionsFor = typeof stackOptions === 'function' ? stackOptions : () => stackOptions;
  const sessionMap = new Map();
  const parents = new Map(); // Subagent session to the session that started it.
  let showActivity = null;
  let showUncheckedEdit = null;
  const verified = {}; // All sessions work on the same files, so a check that passes in one counts in all.
  const emittedEvents = [];

  function makeTimestamp() {
    return new Date(clock()).toISOString();
  }

  function getOrCreateSession(rawSessionId, modelHint = null) {
    const sid = sanitizeSessionId(rawSessionId);
    let st = sessionMap.get(sid);
    if (!st) {
      // A subagent works for its parent, so it follows the rules of a build that the user started there.
      const sessionRole = sessionMap.get(parents.get(sid))?.role ?? role;
      st = {
        sessionId: sid,
        rawSessionId: rawSessionId ?? sid,
        cwd: baseCwd,
        role: sessionRole,
        phase: defaultPhaseForRole(sessionRole),
        model: formatModelLabel(modelHint),
        startedAtMs: clock(),
        started: false,
        turn: 0,
        seq: 0,
        turnCallIndex: 0,
        awaitingNextTurn: false,
        diffReads: new Map(),
        stackSession: createStackSession(stackOptionsFor(sessionRole), verified),
        pendingUsage: {},
        usageByMessage: new Map(),
        openCalls: new Map(),
        blockedCalls: new Set(),
        completedCalls: new Set(),
        deliveredErrorNotes: new Map(),
        clearedCalls: new Set(),
        // After a compaction, the calls whose results the model still sees. The next event reports the lost reminders.
        keptCalls: null,
        activity: createActivityLog({ show: (line) => showActivity?.(line, st.rawSessionId), describeRule }),
        toldUnchecked: false,
      };
      sessionMap.set(sid, st);
    } else if (modelHint) {
      const formatted = formatModelLabel(modelHint);
      if (formatted !== 'unknown-model') st.model = formatted;
    }
    return st;
  }

  function elapsedMs(st) {
    return Math.max(0, Math.floor(clock() - st.startedAtMs));
  }

  function sessionForCall(sessionId, callId) {
    if (sessionId) return sessionMap.get(sanitizeSessionId(sessionId));
    // Call IDs are only unique within one session.
    let found;
    for (const st of sessionMap.values()) {
      if (!st.openCalls.has(callId)) continue;
      if (found) return undefined;
      found = st;
    }
    return found;
  }

  function addUsage(st, usage, messageId = null) {
    const previous = messageId ? st.usageByMessage.get(messageId) ?? {} : {};
    for (const [key, value] of Object.entries(normalizeUsage(usage))) {
      const delta = value - (previous[key] ?? 0);
      if (delta <= 0) continue;
      st.pendingUsage[key] = (st.pendingUsage[key] ?? 0) + delta;
      previous[key] = value;
    }
    if (messageId) st.usageByMessage.set(messageId, previous);
  }

  /**
   * List the events whose reminders left the context, so that the rules can send them again at their next trigger.
   * The start text is in the system prompt, which survives a compaction. An open call has not shown its reminders yet.
   */
  function takeLostReminders(st) {
    const { keptCalls } = st;
    if (!keptCalls) return [];
    st.keptCalls = null;
    return [...new Set(engine.getRecords()
      .filter(({ session_id, opportunity, delivery }) =>
        session_id === st.sessionId && opportunity.action_type === 'tell' && opportunity.event_type !== 'start' &&
        ['proposed', 'delivered'].includes(delivery.status) &&
        !keptCalls.has(opportunity.call_id) && !st.openCalls.has(opportunity.call_id))
      .map(({ opportunity }) => opportunity.seq))];
  }

  /** After a compaction or when OpenCode clears old outputs, note which results are in the next model request. */
  function noteKeptCalls(messages) {
    const st = sessionMap.get(sanitizeSessionId(messages[0]?.info?.sessionID));
    if (!st) return;
    const shown = new Set();
    let cleared = false;
    for (const part of messages.flatMap((msg) => msg?.parts ?? [])) {
      if (part?.type !== 'tool') continue;
      const callId = boundedCallId(part.callID);
      if (!part.state?.time?.compacted) {
        shown.add(callId);
      } else if (!st.clearedCalls.has(callId)) {
        st.clearedCalls.add(callId);
        cleared = true;
      }
    }
    if (cleared || st.keptCalls) st.keptCalls = shown;
  }

  function recordAndValidateEvent(st, event) {
    addUsage(st, event.usage);
    if (Object.keys(st.pendingUsage).length > 0) {
      event.usage = st.pendingUsage;
    } else {
      delete event.usage;
    }
    st.pendingUsage = {};
    const lost = takeLostReminders(st);
    if (lost.length > 0) event.compacted_reminders = lost;

    const check = validateEvent(event);
    if (!check.ok) {
      throw new Error(`OpenCode adapter built invalid v2 event (${event?.type}):\n- ${check.errors.join('\n- ')}`);
    }
    if (captureEvents) emittedEvents.push(structuredClone(event));
    if (typeof onEvent === 'function') onEvent(event);
    return event;
  }

  async function evaluateAndDeliver(st, event, deliveryCtx) {
    const decision = engine.evaluate(event);
    const outcomes = await adapter.applyDecision(decision, event, deliveryCtx);
    // Also without actions: a finish that nothing holds can still have a check that did not run.
    if (event.finish_status !== 'accepted') st.activity.decide(event, decision);
    if (outcomes.length > 0) {
      engine.reportDelivery(outcomes);
      onDelivery?.(event, decision.actions, outcomes);
      st.activity.report(outcomes);
    }
    return { decision, outcomes };
  }

  function settleSessionTells(sid, callId, reason = null) {
    const { messages, outcomes } = adapter.settleTells(sid, callId, reason);
    if (outcomes.length > 0) engine.reportDelivery(outcomes);
    sessionMap.get(sid)?.activity.report(outcomes);
    return messages;
  }

  async function ensureStarted(st, { facts = null } = {}) {
    if (st.started) return null;
    const currentMode = adapter.getMode();
    if (currentMode === 'off') return null;

    st.started = true;
    st.startedAtMs = clock();
    adapter.resetSession(st.sessionId, st.cwd);

    const observations = captureObservationsForEvent({
      cwd: st.cwd,
      eventType: 'start',
      disabledRules,
      ...st.stackSession.contexts(),
      role: st.role,
      elapsedMs: elapsedMs(st),
      maxElapsedMs,
      extraFacts: facts,
    });

    const startEvent = recordAndValidateEvent(st, {
      schema_version: SCHEMA_VERSIONS.EVENT,
      session_id: st.sessionId,
      phase: st.phase,
      role: st.role,
      turn: 0,
      seq: st.seq++,
      type: 'start',
      model: st.model,
      call_id: null,
      start: {
        mode: currentMode,
        parent_session_id: null,
        review_depth: 0,
        prompt_prefix_sha256: adapter.getPromptPrefixSha256(st.sessionId),
      },
      observations,
      timestamp: makeTimestamp(),
    });

    const deliveryCtx = adapter.createDeliveryContext({ deferStartDelivery: true });
    return evaluateAndDeliver(st, startEvent, deliveryCtx);
  }

  function closeBlockedCall(st, callEvent, reason) {
    settleSessionTells(st.sessionId, callEvent.call_id, 'Tool call blocked before delivery');
    st.openCalls.delete(callEvent.call_id);
    st.blockedCalls.add(callEvent.call_id);

    const denied = recordAndValidateEvent(st, {
      schema_version: SCHEMA_VERSIONS.EVENT,
      session_id: st.sessionId,
      phase: st.phase,
      role: st.role,
      turn: callEvent.turn,
      seq: st.seq++,
      type: 'tool_result',
      model: st.model,
      call_id: callEvent.call_id,
      tool: callEvent.tool,
      call_index: callEvent.call_index,
      turn_call_count: callEvent.turn_call_count,
      ...(callEvent.path ? { path: callEvent.path } : {}),
      ...(callEvent.command ? { command: callEvent.command } : {}),
      is_error: true,
      exit_code: null,
      ...captureOutputSummary(reason),
      observations: { elapsed_ms: elapsedMs(st), facts: { tool_blocked: true } },
      timestamp: makeTimestamp(),
    });

    const decision = engine.evaluate(denied);
    if (decision.mode === 'active' && decision.actions.length > 0) {
      engine.reportDelivery(
        decision.actions.map(({ record_id, rule_id }) => ({
          record_id,
          rule_id,
          status: 'failed',
          injected_bytes: 0,
          failure_reason: 'Blocked calls have no executable tool result',
        })),
      );
    }
  }

  async function evaluateToolResult(st, {
    callId,
    toolName,
    args,
    tracked,
    rawText,
    isError,
    exitCode,
    outputTruncated = false,
    nested = false,
  }) {
    const pathVal = extractOpenCodePath(args, st.cwd) ?? tracked?.path;
    const commandVal = extractOpenCodeCommand(toolName, args) ?? tracked?.command;
    const outputSummary = captureOutputSummary(rawText);

    const observations = captureObservationsForEvent({
      cwd: st.cwd,
      eventType: 'tool_result',
      extraFacts: {
        ...frameworkFacts(engine, st.cwd, st.role, toolName, pathVal, st.model),
        ...stackFileFacts(engine, st.cwd, st.role, toolName, pathVal, args, st.model),
      },
      ...st.stackSession.contexts(tracked?.startDigests, exitCode),
      role: st.role,
      tool: toolName,
      path: pathVal ?? null,
      writtenContent: args?.content,
      command: commandVal ?? null,
      isError,
      exitCode,
      outputExcerpt: outputSummary.output_excerpt,
      outputText: rawText,
      toolInput: args,
      elapsedMs: elapsedMs(st),
      maxElapsedMs,
      diffReads: st.diffReads,
      diffOutput: rawText,
      diffTruncated: outputTruncated,
    });

    const turnForResult = tracked?.turn ?? Math.max(1, st.turn);
    const effectiveTurnCount =
      tracked && tracked.turn === st.turn
        ? Math.max(1, tracked.turnCallCount, st.turnCallIndex)
        : Math.max(1, tracked?.turnCallCount ?? 1);
    const v2Event = recordAndValidateEvent(st, {
      schema_version: SCHEMA_VERSIONS.EVENT,
      session_id: st.sessionId,
      phase: st.phase,
      role: st.role,
      turn: turnForResult,
      seq: st.seq++,
      type: 'tool_result',
      model: st.model,
      call_id: callId,
      tool: toolName,
      ...(pathVal ? { path: pathVal } : {}),
      ...(commandVal ? { command: commandVal } : {}),
      call_index: tracked?.callIndex ?? 0,
      turn_call_count: effectiveTurnCount,
      is_error: isError,
      exit_code: exitCode,
      output_excerpt: outputSummary.output_excerpt,
      output_bytes: outputSummary.output_bytes,
      output_lines: outputSummary.output_lines,
      truncated: outputSummary.truncated,
      observations,
      timestamp: makeTimestamp(),
    });

    const deliveryCtx = adapter.createDeliveryContext({ nested, toolResult: { text: rawText } });
    await evaluateAndDeliver(st, v2Event, deliveryCtx);

    // A delegated check can resolve an existing finish obligation in another session on these files.
    const { test_runs: runs, missing_observations: missing } = v2Event.observations;
    if (caps.capabilities.refuse_finish && !missing && runs?.some((run) => run.passed)) {
      for (const other of sessionMap.values()) {
        if (other === st || !other.started || other.cwd !== st.cwd) continue;
        engine.applySharedCheck({
          ...v2Event, session_id: other.sessionId, turn: Math.max(1, other.turn), seq: other.seq++,
        });
      }
    }

    if (adapter.getMode() !== 'active') {
      settleSessionTells(st.sessionId, callId, 'Adapter not in active mode');
      return { notes: [], ...deliveryCtx.toolResult };
    }

    if (nested) adapter.deferTells(st.sessionId, callId);
    const pendingCallNotes = nested
      ? []
      : [...settleSessionTells(st.sessionId, NESTED_TELLS), ...settleSessionTells(st.sessionId, callId)];
    st.activity.flush();
    if (st.role === 'chat' && !isError && ['edit', 'write'].includes(toolName) && RE_SOURCE_FILE.test(pathVal ?? '') &&
        !isPathOutsideCheckout(resolve(st.cwd, pathVal), st.cwd)) {
      const own = sessionMap.get(parents.get(st.sessionId)) ?? st;
      if (!own.toldUnchecked) showUncheckedEdit?.(own.rawSessionId);
      own.toldUnchecked = true;
    }
    return {
      notes: [...pendingCallNotes, ...deliveryCtx.appendedToolNotes].filter(
        (n) => typeof n === 'string' && n.length > 0,
      ),
      ...deliveryCtx.toolResult,
    };
  }

  // ---------------- OpenCode Hook Implementations ----------------

  async function onChatMessage(input = {}) {
    if (adapter.getMode() === 'off') return;
    if (!input?.sessionID) return;
    getOrCreateSession(input.sessionID, input.model);
  }

  async function onSystemTransform(input = {}, output = {}) {
    const currentMode = adapter.getMode();
    if (currentMode === 'off') return;
    // Auxiliary model calls (e.g. title generation) omit sessionID; never touch them.
    if (!input?.sessionID) return;

    const st = getOrCreateSession(input.sessionID, input.model);
    await ensureStarted(st);

    if (st.turn >= 1) {
      st.awaitingNextTurn = true;
    }

    // Strict zero-mutation guarantee in silent mode.
    if (currentMode !== 'active') return;

    const prefix = adapter.getStartPrefix(st.sessionId);
    if (!prefix) return;

    if (!Array.isArray(output.system)) output.system = [];
    if (!output.system.includes(prefix)) {
      output.system.push(prefix);
    }
    settleSessionTells(st.sessionId, null);
  }

  async function onToolExecuteBefore(input = {}, output = {}) {
    const currentMode = adapter.getMode();
    if (currentMode === 'off') return;

    const st = getOrCreateSession(input.sessionID);
    await ensureStarted(st);

    if (st.turn === 0) {
      st.turn = 1;
      st.turnCallIndex = 0;
      st.awaitingNextTurn = false;
    } else if (st.awaitingNextTurn) {
      st.turn += 1;
      st.turnCallIndex = 0;
      st.awaitingNextTurn = false;
    }

    const callId = boundedCallId(input.callID ?? `call-${st.seq + 1}`);
    const toolName = normalizeOpenCodeToolName(input.tool);
    const argsObj = output?.args && typeof output.args === 'object' && !Array.isArray(output.args)
      ? output.args
      : {};
    const callIdx = st.turnCallIndex++;
    const turnCount = Math.max(1, st.turnCallIndex);
    const pathVal = extractOpenCodePath(argsObj, st.cwd);
    const commandVal = extractOpenCodeCommand(toolName, argsObj);

    st.blockedCalls.delete(callId);
    st.completedCalls.delete(callId);
    st.deliveredErrorNotes.delete(callId);
    st.openCalls.set(callId, {
      tool: toolName,
      input: structuredClone(argsObj),
      path: pathVal,
      command: commandVal,
      turn: st.turn,
      callIndex: callIdx,
      turnCallCount: turnCount,
    });

    const observations = captureObservationsForEvent({
      cwd: st.cwd,
      eventType: 'tool_call',
      role: st.role,
      tool: toolName,
      path: pathVal ?? null,
      command: commandVal ?? null,
      elapsedMs: elapsedMs(st),
      maxElapsedMs,
    });

    const v2Event = recordAndValidateEvent(st, {
      schema_version: SCHEMA_VERSIONS.EVENT,
      session_id: st.sessionId,
      phase: st.phase,
      role: st.role,
      turn: st.turn,
      seq: st.seq++,
      type: 'tool_call',
      model: st.model,
      call_id: callId,
      tool: toolName,
      input: structuredClone(argsObj),
      ...(pathVal ? { path: pathVal } : {}),
      ...(commandVal ? { command: commandVal } : {}),
      call_index: callIdx,
      turn_call_count: turnCount,
      observations,
      timestamp: makeTimestamp(),
    });

    const deliveryCtx = adapter.createDeliveryContext();
    await evaluateAndDeliver(st, v2Event, deliveryCtx);

    // Silent mode observes the same file state but never blocks the call.
    if (currentMode === 'active' && deliveryCtx.block?.block) {
      const reason = deliveryCtx.block.reason || 'Tool call refused by modulator.';
      closeBlockedCall(st, v2Event, reason);
      st.activity.flush();
      throw new Error(reason);
    }
    st.openCalls.get(callId).startDigests = st.stackSession.beforeCall(st.cwd, toolName, commandVal);
  }

  async function onToolExecuteAfter(input = {}, output = {}) {
    const currentMode = adapter.getMode();
    const callId = boundedCallId(input.callID ?? 'call');
    const st = sessionForCall(input.sessionID, callId);
    const tracked = st?.openCalls.get(callId);
    if (!tracked) return;
    if (currentMode === 'off') {
      st.openCalls.delete(callId);
      settleSessionTells(st.sessionId, callId, 'Adapter disabled before delivery');
      return;
    }

    st.openCalls.delete(callId);
    st.completedCalls.add(callId);

    const toolName = normalizeOpenCodeToolName(input.tool ?? tracked?.tool ?? 'unknown');
    const argsObj =
      input.args && typeof input.args === 'object' && !Array.isArray(input.args)
        ? input.args
        : (tracked?.input ?? {});
    const rawText = typeof output?.output === 'string' ? output.output : String(output?.output ?? '');
    const rawExit = output?.metadata?.exit ?? output?.metadata?.exitCode;
    const exitCode = Number.isSafeInteger(rawExit) ? rawExit : null;
    const isError = (exitCode !== null && exitCode !== 0) || output?.metadata?.error === true;

    const { notes, text, storedPath } = await evaluateToolResult(st, {
      callId,
      toolName,
      args: argsObj,
      tracked,
      rawText,
      isError,
      exitCode,
      outputTruncated: output?.metadata?.truncated === true,
      nested: input.nested === true,
    });

    if (currentMode !== 'active' || (notes.length === 0 && text === rawText)) return;

    if (input.separateNotes === true) {
      output.output = text;
      if (notes.length > 0) {
        output.modulatorNotes = [...(Array.isArray(output.modulatorNotes) ? output.modulatorNotes : []), ...notes];
      }
    } else {
      const formattedNotes = formatModulatorNotes(notes);
      output.output = [text, formattedNotes].filter((part) => part.length > 0).join('\n\n');
    }
    if (storedPath) output.storedPath = storedPath;
  }

  async function onMessagesTransform(_input = {}, output = {}) {
    const currentMode = adapter.getMode();
    if (currentMode === 'off') return;
    if (!Array.isArray(output?.messages)) return;
    noteKeptCalls(output.messages);

    for (const msg of output.messages) {
      const msgSessionId = msg?.info?.sessionID ?? null;
      const parts = Array.isArray(msg?.parts) ? msg.parts : [];
      for (const part of parts) {
        if (part?.type !== 'tool' || part.state?.status !== 'error') continue;

        const callId = boundedCallId(part.callID ?? 'call');
        const st = sessionForCall(msgSessionId ?? part.sessionID, callId);
        if (!st) continue;

        // Calls refused by this adapter in tool.execute.before already carry our refusal reason.
        if (st.blockedCalls.has(callId)) continue;

        // Re-apply previously delivered error note idempotently so earlier messages stay
        // byte-for-byte immutable across subsequent turns (KV prompt cache stability).
        if (st.completedCalls.has(callId)) {
          if (currentMode === 'active' && st.deliveredErrorNotes.has(callId)) {
            const suffix = st.deliveredErrorNotes.get(callId);
            const curErr = String(part.state.error ?? '');
            if (suffix && !curErr.endsWith(suffix)) {
              part.state.error = `${curErr}${suffix}`;
            }
          }
          continue;
        }

        const tracked = st.openCalls.get(callId);
        if (!tracked) continue;
        st.openCalls.delete(callId);
        st.completedCalls.add(callId);

        const toolName = normalizeOpenCodeToolName(part.tool ?? tracked?.tool ?? 'unknown');
        const argsObj =
          part.state?.input && typeof part.state.input === 'object' && !Array.isArray(part.state.input)
            ? part.state.input
            : (tracked?.input ?? {});
        const rawErr = typeof part.state?.error === 'string' ? part.state.error : String(part.state?.error ?? '');

        const { notes } = await evaluateToolResult(st, {
          callId,
          toolName,
          args: argsObj,
          tracked,
          rawText: rawErr,
          isError: true,
          exitCode: null,
        });

        if (currentMode !== 'active' || notes.length === 0) continue;

        const combined = formatModulatorNotes(notes);
        const suffix = rawErr.length > 0 ? `\n\n${combined}` : combined;
        st.deliveredErrorNotes.set(callId, suffix);
        part.state.error = `${rawErr}${suffix}`;
      }
    }
  }

  /**
   * Check a session that is about to end its turn. Returns the text that must keep it working in `refusal`,
   * or the warning for the user about checks that are still open in `unresolved`.
   */
  async function onFinish({ sessionID, parentID = null, finalMessage = null }) {
    const st = sessionMap.get(sanitizeSessionId(sessionID));
    if (!st?.started || adapter.getMode() === 'off') return {};
    const parent = parentID ? sessionMap.get(sanitizeSessionId(parentID)) : null;
    if (parent) {
      // The parent decides when the work is complete, so it answers for the checks of its subagents.
      engine.adoptOpenChecks(st.sessionId, { session_id: parent.sessionId, turn: Math.max(1, parent.turn), seq: parent.seq++ });
      return {};
    }
    if (st.role === 'chat' && engine.getOpenObligations(st.sessionId).length === 0) return {};

    const finish = async (status, observations, review = null) => {
      const event = recordAndValidateEvent(st, {
        schema_version: SCHEMA_VERSIONS.EVENT,
        session_id: st.sessionId,
        phase: st.phase,
        role: st.role,
        turn: Math.max(1, st.turn),
        seq: st.seq++,
        type: 'finish',
        model: st.model,
        call_id: null,
        finish_status: status,
        finish_kind: { chat: 'reply', build: 'stop', review: 'review_verdict' }[st.role],
        ...review,
        observations,
        timestamp: makeTimestamp(),
      });
      const deliveryCtx = adapter.createDeliveryContext();
      return { deliveryCtx, ...await evaluateAndDeliver(st, event, deliveryCtx) };
    };
    const observations = captureObservationsForEvent({
      cwd: st.cwd,
      eventType: 'finish',
      finishStatus: 'attempt',
      ...st.stackSession.contexts(),
      role: st.role,
      elapsedMs: elapsedMs(st),
      maxElapsedMs,
      diffReads: st.diffReads,
    });
    // Without a valid verdict the review checks do not run: prose is neither a pass nor a finding.
    const review = st.role === 'review' && finalMessage ? reviewFinishFields(finalMessage, st.sessionId) : null;
    const { decision, deliveryCtx } = await finish('attempt', observations,
      review && { ...review, review_result: withoutFindingDetails(review.review_result) });
    if (deliveryCtx.finishRefusal) {
      st.awaitingNextTurn = true;
      st.activity.finish({ refused: true, ruleIds: decision.actions.map(({ rule_id: id }) => id) });
      return { refusal: deliveryCtx.finishRefusal };
    }
    await finish('accepted', { elapsed_ms: elapsedMs(st), ...finishStackEvidence(observations) });
    if (adapter.getMode() !== 'active') return {};
    const unresolved = describeUnresolvedChecks(decision.remaining_gaps ?? [], observations.git?.diff_sha256);
    st.activity.finish({ incompleteVerification: Boolean(unresolved) });
    if (!unresolved || unresolved.key === st.unresolvedTold) return {};
    st.unresolvedTold = unresolved.key;
    return { unresolved: unresolved.message };
  }

  async function onEventHook(input = {}) {
    if (adapter.getMode() === 'off') return;
    const ev = input?.event;
    if (!ev || typeof ev !== 'object') return;

    if (ev.type === 'message.updated' && ev.properties?.info?.role === 'assistant') {
      const info = ev.properties.info;
      if (info.sessionID) {
        const st = getOrCreateSession(info.sessionID, {
          providerID: info.providerID,
          modelID: info.modelID,
        });
        if (info.tokens || typeof info.cost === 'number') {
          addUsage(st, {
            input: info.tokens?.input,
            output: info.tokens?.output,
            cache: info.tokens?.cache,
            cost: info.cost,
          }, info.id);
        }
      }
      return;
    }

    if (ev.type === 'session.compacted') {
      const st = sessionMap.get(sanitizeSessionId(ev.properties?.sessionID));
      // Until the next model request shows which results remain, none count as kept.
      if (st) st.keptCalls = new Set();
      return;
    }

    if (ev.type === 'session.idle') {
      const sid = ev.properties?.sessionID;
      if (sid && sessionMap.has(sanitizeSessionId(sid))) {
        const cleanSid = sanitizeSessionId(sid);
        sessionMap.get(cleanSid).openCalls.clear();
        const failed = adapter.failPendingTells(cleanSid, 'Session became idle before delivery');
        if (failed.length > 0) engine.reportDelivery(failed);
      }
      if (typeof engine.flushRecords === 'function') {
        await engine.flushRecords();
      }
    }
  }

  async function onDispose() {
    for (const sid of sessionMap.keys()) {
      const failed = adapter.failPendingTells(sid, 'Plugin disposed before delivery');
      if (failed.length > 0) engine.reportDelivery(failed);
    }
    if (typeof engine.flushRecords === 'function') {
      await engine.flushRecords();
    }
    sessionMap.clear();
    emittedEvents.length = 0;
  }

  /** Turn on build for the session and any existing descendants. */
  function startBuild(sessionID) {
    const root = getOrCreateSession(sessionID);
    const changed = root.role !== 'build';
    const buildSessions = new Set([root.sessionId]);
    for (const sid of buildSessions) {
      for (const [child, parent] of parents) {
        if (parent === sid) buildSessions.add(child);
      }
      const st = sessionMap.get(sid);
      if (!st || st.role === 'build') continue;
      st.role = 'build';
      st.phase = defaultPhaseForRole('build');
      st.stackSession = createStackSession(stackOptionsFor('build'), verified);
      // Earlier edits are outside this build. Take the baseline at the role transition.
      if (st.started) {
        captureObservationsForEvent({ cwd: st.cwd, eventType: 'start', disabledRules, ...st.stackSession.contexts(), role: st.role, elapsedMs: elapsedMs(st), maxElapsedMs });
      }
    }
    return changed;
  }

  const hooks = {
    'chat.message': onChatMessage,
    'experimental.chat.system.transform': onSystemTransform,
    'experimental.chat.messages.transform': onMessagesTransform,
    'tool.execute.before': onToolExecuteBefore,
    'tool.execute.after': onToolExecuteAfter,
    event: onEventHook,
    dispose: onDispose,
  };

  return {
    hooks,
    finish: onFinish,
    /** Name the session that started a subagent session, before the subagent works. */
    linkSession(sessionID, parentID) {
      const sid = sanitizeSessionId(sessionID);
      const parent = sanitizeSessionId(parentID);
      parents.set(sid, parent);
      if (sessionMap.has(sid) && sessionMap.get(parent)?.role === 'build') startBuild(sessionID);
    },
    startBuild,
    /** `show` gets one line about what an event delivered, and the session. It is for the user, never for the model. */
    onActivity(show) {
      showActivity = show;
    },
    /** `show` runs once per session, at the first edit of source code without the `build` role. */
    onUncheckedEdit(show) {
      showUncheckedEdit = show;
    },
    adapter,
    engine,
    getRole() {
      return role;
    },
    setRole(nextRole) {
      if (!ROLE_SET.has(nextRole)) {
        throw new Error(`Invalid role "${nextRole}": expected chat, build, or review`);
      }
      role = nextRole;
    },
    getEmittedEvents() {
      return structuredClone(emittedEvents);
    },
    getSessionIds() {
      return [...sessionMap.keys()];
    },
  };
}

/**
 * Programmatically build a fully wired OpenCode plugin runtime (packs, trust store,
 * local JSONL record store, Engine, Adapter, and Hook Controller).
 * Fails closed on invalid config, unsupported capabilities (Guarantee 2), or broken packs.
 */
export async function createOpenCodePluginRuntime(ctx = {}, options = {}, env = process.env, host = OPENCODE_1_HOST) {
  const config = resolveOpenCodePluginConfig(ctx, options, env);

  // Visible off switch: return no-op hooks without activating rules or mutating anything.
  if (config.mode === 'off') {
    return {
      mode: 'off',
      role: config.role,
      config,
      hooks: {},
      adapter: createOpenCodeAdapter({ cwd: config.cwd, mode: 'off' }, host),
      engine: null,
      resolution: null,
      recordSink: null,
      trustStore: null,
    };
  }

  const repoPath = checkoutRoot(config.cwd);
  const settings = resolveSessionConfig({
    adapterId: host.adapter_id, cwd: repoPath, env,
    cliFlags: { mode: options.mode, role: options.role, disabledRules: options.disabledRules }, flagSource: 'plugin options',
  });
  config.role = settings.role;
  const effectiveMode = settings.mode;
  if (effectiveMode === 'off') {
    return {
      mode: 'off',
      role: config.role,
      config: { ...config, mode: 'off' },
      hooks: {},
      adapter: createOpenCodeAdapter({ cwd: config.cwd, mode: 'off' }, host),
      engine: null,
      resolution: null,
      recordSink: null,
      trustStore: null,
    };
  }

  const { disabledRules } = settings;
  const registry = options.registry ?? createDefaultRegistry();
  const baseCapabilities = options.capabilities ?? buildOpenCodeAdapterCapabilities({}, host);

  const discovery = discoverPacks({
    packsDir: config.packsDir,
    repoPath,
    stacks: config.stacks,
    opinions: settings.opinions,
    detectStacks: config.stacks === null,
    includeUniversal: config.includeUniversal,
    registry,
    includeFailedTeamPacks: true,
  });

  // Fail closed on config or bundled pack errors; repository team pack issues are audited via resolvePacks.
  const reRepoTeamFile = /(?:^|[/\\])\.modulator[/\\](?:pack|rules)\.json/;
  const nonTeamErrors = discovery.issues.filter((issue) => !reRepoTeamFile.test(String(issue.path ?? '')));
  if (nonTeamErrors.length > 0) {
    throw new Error(
      `${host.name} modulator pack discovery failed:\n- ${nonTeamErrors.map((i) => i.message).join('\n- ')}`,
    );
  }

  if (!isPathOutsideCheckout(config.stateDir, repoPath)) {
    throw new Error(`${host.name} state directory must be outside the repository checkout`);
  }
  const trustStore = options.trustStore ?? createTrustStore({ stateDir: config.stateDir });
  const recordSink =
    options.recordSink ??
    createAdapterRecordStore({
      stateDir: config.stateDir,
      repoPath,
      localOnly: discovery.config?.local_only !== false,
    });

  const resolution = resolvePacks(optionalShippedStacks(discovery.packs, config.packsDir), {
    registry,
    capabilities: baseCapabilities,
    trustStore,
    repoPath,
    interactive: false,
    disabledRules,
    disabledRulesSource: settings.disabledRulesSource,
    builtInRules: host.builtInRules,
    repoBudgets: discovery.config?.budgets ?? null,
    sessionId: 'opencode-activation',
  });

  // Persist any trust audit records (e.g. skipped unapproved `.modulator/` packs) locally.
  for (const auditRecord of resolution.auditRecords ?? []) {
    recordSink.write(auditRecord);
  }

  if (!resolution.ok) {
    const unsupported = resolution.issues
      .filter((i) => i.code === CONTRACT_ERROR_CODES.UNSUPPORTED_CAPABILITY)
      .map((i) => i.rule_id);
    const hint = unsupported.length === 0 ? '' :
      `\n\nTo run the other rules on ${host.name}, replace these rules or add them to "disabled_rules" in ` +
      `.modulator/config.json: ${[...new Set(unsupported)].sort().join(', ')}`;
    throw new Error(
      `${host.name} modulator activation failed closed:\n- ${resolution.errors.join('\n- ')}${hint}`,
    );
  }

  const effectiveCapabilities = buildOpenCodeAdapterCapabilities({
    ...baseCapabilities,
    budgets: resolution.effectiveBudgets.effective,
  }, host);

  const loadedDigests = new Set(
    resolution.packs.filter((p) => p.status === 'loaded').map((p) => p.digest),
  );
  const selectedPacks = discovery.packs.filter((p) => loadedDigests.has(p.digest));

  const engine = createEngine({
    modelProfiles: loadModelProfiles(effectiveCapabilities.adapter_id, repoPath, registry, env),
    packs: selectedPacks.map((p) => p.pack),
    approvedTeamDigests: selectedPacks.filter((p) => p.layer === 'team').map((p) => p.digest),
    disabledRules: [...disabledRules, ...resolution.builtInRules],
    registry,
    capabilities: effectiveCapabilities,
    mode: effectiveMode,
    recordSink,
  });

  const adapter = createOpenCodeAdapter({
    cwd: config.cwd,
    mode: effectiveMode,
    capabilities: effectiveCapabilities,
    registry,
    scratchDir: join(config.stateDir, 'scratch'),
  }, host);

  // Only a finish check needs the state of the files, and reading it takes time after each edit and command.
  const digestRoles = effectiveCapabilities.capabilities.refuse_finish ? stackDigestRoles(resolution.activeRules) : null;
  const controller = createOpenCodeHookController({
    stackOptions: (role) => ({
      observeTypeScript: digestRoles?.typescript.has(role),
      observeElixir: digestRoles?.elixir.has(role),
      fileRules: digestRoles?.files.has(role) ? fileCheckRules(resolution.activeRules) : [],
    }),
    describeRule: ruleDescriptions(resolution.activeRules),
    adapter,
    engine,
    cwd: config.cwd,
    role: config.role,
    mode: effectiveMode,
    clock: options.clock,
    onEvent: options.onEvent,
    onDelivery: options.onDelivery,
    captureEvents: options.captureEvents === true,
    disabledRules,
  });

  return {
    warnings: settings.warnings,
    notices: settings.notices,
    mode: effectiveMode,
    role: config.role,
    config: { ...config, mode: effectiveMode, disabledRules },
    hooks: controller.hooks,
    controller,
    adapter,
    engine,
    resolution,
    recordSink,
    trustStore,
  };
}

/**
 * Build fail-closed OpenCode barrier hooks that throw the activation error before any
 * model request, command, or tool call proceeds. OpenCode 1.18.31 catches and swallows
 * exceptions thrown during plugin initialization, which would otherwise drop the plugin
 * and run unmodulated.
 */
export function createOpenCodeFailClosedBarrierHooks(error) {
  const err = error instanceof Error ? error : new Error(String(error));
  const fail = async () => {
    throw err;
  };
  return {
    'chat.message': fail,
    'chat.params': fail,
    'chat.headers': fail,
    'command.execute.before': fail,
    'experimental.chat.system.transform': fail,
    'experimental.chat.messages.transform': fail,
    'tool.execute.before': fail,
  };
}

/** What the user should know when the plugin starts: problems in their user config, and rules that cannot run. */
export const formatStartNotice = ({ warnings, resolution }, host) =>
  warnings.map((warning) => `modulator: ${warning}.\n`).join('') + formatUnsupportedRules(resolution, host);

/**
 * A plugin function for a host with the plugin interface of OpenCode 1.x.
 * Catches activation failures to write a stderr diagnostic and install fail-closed
 * barrier hooks so the host cannot silently drop the plugin and continue unmodulated.
 */
export const createOpenCodePlugin = (host = OPENCODE_1_HOST) => async (ctx, options = {}) => {
  try {
    const runtime = await createOpenCodePluginRuntime(ctx, options, process.env, host);
    if (runtime.mode === 'off') return runtime.hooks;
    const notice = formatStartNotice(runtime, { host: host.name, adapter: host.adapter_id });
    if (notice && isMainThread) process.stderr.write(notice);
    // The terminal UI runs plugins in a worker and draws on the same terminal, so stderr would damage its screen.
    // It drops a toast sent before the screen is up, so nothing is shown before the first message.
    const show = createToastLines((body) => {
      if (!isMainThread) ctx.client?.tui?.showToast({ body })?.catch(() => {}); // Never wait for the screen.
    });
    const { hooks, controller } = runtime;
    const workflow = createWorkflow({ host, runtime, show: (line) => show(line) });
    const own = new Map();
    const fresh = new Set(); // New sessions of the user, before their first message.
    let toldNotice = false;
    return {
      ...hooks,
      async config(config) {
        config.command ??= {};
        for (const { step, name, description, template } of workflow.commands) {
          if (config.command[name]) continue; // The user's own command wins.
          config.command[name] = { description, template };
          own.set(name, step);
          if (step === 'build') workflow.registered();
        }
      },
      async event(input) {
        const { type, properties } = input?.event ?? {};
        if (type === 'session.created') {
          const { id, parentID } = properties.info;
          if (parentID) controller.linkSession(id, parentID);
          else fresh.add(id);
        }
        return hooks.event(input);
      },
      async 'command.execute.before'({ command, sessionID }) {
        if (own.has(command)) workflow.run(own.get(command), sessionID);
      },
      async 'chat.message'(input, output) {
        if (fresh.delete(input.sessionID)) workflow.started(input.sessionID);
        if (notice && !toldNotice) show(notice.trim(), 15_000);
        toldNotice = true;
        return hooks['chat.message'](input, output);
      },
    };
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    const reportError =
      typeof options?.onActivationError === 'function'
        ? options.onActivationError
        : (message) => process.stderr.write(`${message}\n`);
    reportError(err.message);
    return createOpenCodeFailClosedBarrierHooks(err);
  }
};
