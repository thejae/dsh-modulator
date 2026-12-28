// Rule pack layer resolution, collision rejection, safety ceiling enforcement,
// model condition filtering, and fail-closed trust integration for Pi Modulator v2.
// Pure Node >=22.19 ESM, zero external dependencies.

import {
  CONTRACT_ERROR_CODES,
  DEFAULT_BUDGETS,
  PACK_LAYERS,
  PACK_PRECEDENCE,
  checkRuleCapabilities,
  computePackDigest,
  createRegistry,
  matchesModelCondition,
  normalizeModelId,
  validateRulePack,
} from '../contracts/index.mjs';
import { isGuardId } from '../config/builtin-guards.mjs';
import { buildExplainReport } from './explain.mjs';
import { validateRepoConfig } from './loader.mjs';
import {
  assertPackNoPrivilegeExpansion,
  canonicalizeRepoPath,
  createTrustAuditEntry,
  createUnapprovedPackAuditRecord,
} from './trust-store.mjs';

/**
 * Rule ID prefixes reserved for adapter safety checks and user spend/retry ceilings.
 * Packs may never declare, override, or disable rules matching these prefixes.
 */
export const RESERVED_SAFETY_PREFIXES = Object.freeze([
  'safety.',
  'adapter.',
  'ceiling.',
  'system.',
  'budget.',
  'permission.',
]);

/**
 * Explicit built-in safety/ceiling rule IDs kept strictly outside overridable pack IDs.
 */
export const RESERVED_SAFETY_RULE_IDS = Object.freeze([
  'adapter-safety-check',
  'spend-ceiling',
  'retry-ceiling',
  'time-ceiling',
  'tool-permission-guard',
  'recursive-review-guard',
  'approval-gate',
]);

const SOURCE_LAYERS = new Map([
  ['repo_team', 'team'], ['bundled_universal', 'universal'], ['bundled_stack', 'stack'],
]);

const RESERVED_SAFETY_ID_SET = new Set(RESERVED_SAFETY_RULE_IDS);

function isPlainObject(val) {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

/**
 * Determine whether a rule ID belongs to non-overridable adapter safety checks or ceilings.
 *
 * @param {string} ruleId
 * @param {Iterable<string>} [extraProtectedIds]
 * @returns {boolean}
 */
export function isProtectedRuleId(ruleId, extraProtectedIds = []) {
  if (typeof ruleId !== 'string' || !ruleId) return false;
  if (RESERVED_SAFETY_ID_SET.has(ruleId)) return true;
  if (RESERVED_SAFETY_PREFIXES.some((prefix) => ruleId.startsWith(prefix))) return true;
  for (const id of extraProtectedIds) {
    if (id === ruleId) return true;
  }
  return false;
}

function clampMax(ceilingVal, requestedVal, path, clampedList) {
  if (requestedVal === undefined) return ceilingVal;
  // A finite user ceiling can never be relaxed to null/unbounded or raised above ceiling.
  if (ceilingVal !== null && ceilingVal !== undefined) {
    if (requestedVal === null || typeof requestedVal !== 'number' || !Number.isFinite(requestedVal) || requestedVal > ceilingVal) {
      clampedList.push({
        path,
        requested: requestedVal,
        ceiling: ceilingVal,
        effective: ceilingVal,
        reason: 'cannot relax user/adapter ceiling',
      });
      return ceilingVal;
    }
    return Math.max(0, requestedVal);
  }
  // Ceiling is unbounded (null): a valid non-negative finite number may tighten it.
  if (typeof requestedVal === 'number' && Number.isFinite(requestedVal) && requestedVal >= 0) {
    return requestedVal;
  }
  return ceilingVal;
}

function clampMin(ceilingVal, requestedVal, path, clampedList) {
  if (requestedVal === undefined) return ceilingVal;
  if (typeof requestedVal !== 'number' || !Number.isFinite(requestedVal) || requestedVal < ceilingVal) {
    clampedList.push({
      path,
      requested: requestedVal,
      ceiling: ceilingVal,
      effective: ceilingVal,
      reason: 'cannot reduce minimum cooldown below user/adapter floor',
    });
    return ceilingVal;
  }
  return requestedVal;
}

function clampTrueLock(ceilingVal, requestedVal, path, clampedList) {
  if (requestedVal === undefined) return ceilingVal;
  if (ceilingVal === true && requestedVal !== true) {
    clampedList.push({
      path,
      requested: requestedVal,
      ceiling: true,
      effective: true,
      reason: 'cannot disable user/adapter safety invariant',
    });
    return true;
  }
  return Boolean(requestedVal);
}

/**
 * Enforce user/adapter spend, time, retry, review, and message ceilings against any
 * repository or pack-supplied budget suggestions.
 * Candidates may tighten limits, never relax them.
 *
 * @param {object} [userCeilings]
 * @param {object} [candidateBudgets]
 * @returns {{ effective: object, clamped: Array<object>, wasClamped: boolean }}
 */
export function enforceBudgetCeilings(userCeilings = {}, candidateBudgets = null) {
  const base = {
    start: { ...DEFAULT_BUDGETS.start, ...(userCeilings?.start ?? {}) },
    mid_session: { ...DEFAULT_BUDGETS.mid_session, ...(userCeilings?.mid_session ?? {}) },
    retries: { ...DEFAULT_BUDGETS.retries, ...(userCeilings?.retries ?? {}) },
    parent_task_limits: {
      ...DEFAULT_BUDGETS.parent_task_limits,
      ...(userCeilings?.parent_task_limits ?? {}),
    },
  };

  if (!isPlainObject(candidateBudgets)) {
    return { effective: base, clamped: [], wasClamped: false };
  }

  const clamped = [];
  const cStart = isPlainObject(candidateBudgets.start) ? candidateBudgets.start : {};
  const cMid = isPlainObject(candidateBudgets.mid_session) ? candidateBudgets.mid_session : {};
  const cRetries = isPlainObject(candidateBudgets.retries) ? candidateBudgets.retries : {};
  const cParent = isPlainObject(candidateBudgets.parent_task_limits) ? candidateBudgets.parent_task_limits : {};

  const effective = {
    start: {
      max_bytes: clampMax(base.start.max_bytes, cStart.max_bytes, 'budgets.start.max_bytes', clamped),
      max_tokens: clampMax(base.start.max_tokens, cStart.max_tokens, 'budgets.start.max_tokens', clamped),
      max_messages: clampMax(base.start.max_messages, cStart.max_messages, 'budgets.start.max_messages', clamped),
      stable_prefix: clampTrueLock(base.start.stable_prefix, cStart.stable_prefix, 'budgets.start.stable_prefix', clamped),
    },
    mid_session: {
      max_messages_per_turn: clampMax(
        base.mid_session.max_messages_per_turn,
        cMid.max_messages_per_turn,
        'budgets.mid_session.max_messages_per_turn',
        clamped,
      ),
      max_bytes_per_turn: clampMax(
        base.mid_session.max_bytes_per_turn,
        cMid.max_bytes_per_turn,
        'budgets.mid_session.max_bytes_per_turn',
        clamped,
      ),
      default_cooldown_turns: clampMin(
        base.mid_session.default_cooldown_turns,
        cMid.default_cooldown_turns,
        'budgets.mid_session.default_cooldown_turns',
        clamped,
      ),
      append_at_turn_tail: clampTrueLock(
        base.mid_session.append_at_turn_tail,
        cMid.append_at_turn_tail,
        'budgets.mid_session.append_at_turn_tail',
        clamped,
      ),
    },
    retries: {
      max_tool_refusals_per_session: clampMax(
        base.retries.max_tool_refusals_per_session,
        cRetries.max_tool_refusals_per_session,
        'budgets.retries.max_tool_refusals_per_session',
        clamped,
      ),
      max_finish_refusals_per_session: clampMax(
        base.retries.max_finish_refusals_per_session,
        cRetries.max_finish_refusals_per_session,
        'budgets.retries.max_finish_refusals_per_session',
        clamped,
      ),
      max_refusals_per_unresolved_state: clampMax(
        base.retries.max_refusals_per_unresolved_state,
        cRetries.max_refusals_per_unresolved_state,
        'budgets.retries.max_refusals_per_unresolved_state',
        clamped,
      ),
      max_review_passes_per_session: clampMax(
        base.retries.max_review_passes_per_session,
        cRetries.max_review_passes_per_session,
        'budgets.retries.max_review_passes_per_session',
        clamped,
      ),
      max_review_depth: clampMax(
        base.retries.max_review_depth,
        cRetries.max_review_depth,
        'budgets.retries.max_review_depth',
        clamped,
      ),
    },
    parent_task_limits: {
      max_elapsed_ms: clampMax(
        base.parent_task_limits.max_elapsed_ms,
        cParent.max_elapsed_ms,
        'budgets.parent_task_limits.max_elapsed_ms',
        clamped,
      ),
      max_spend_usd: clampMax(
        base.parent_task_limits.max_spend_usd,
        cParent.max_spend_usd,
        'budgets.parent_task_limits.max_spend_usd',
        clamped,
      ),
      charge_reviews_and_retries: clampTrueLock(
        base.parent_task_limits.charge_reviews_and_retries,
        cParent.charge_reviews_and_retries,
        'budgets.parent_task_limits.charge_reviews_and_retries',
        clamped,
      ),
    },
  };

  return {
    effective,
    clamped,
    wasClamped: clamped.length > 0,
  };
}

/**
 * Guarantee that no rule pack or repo config can expand adapter tool permissions
 * or authorize spending.
 *
 * @param {Iterable<string>} adapterAllowedTools
 * @param {unknown} packOrConfig
 * @returns {{ ok: boolean, allowedTools: string[], violations: string[] }}
 */
export function enforceToolPermissions(adapterAllowedTools, packOrConfig) {
  const allowedTools = [...new Set(adapterAllowedTools ?? [])].sort();
  const violations = [];

  if (packOrConfig !== undefined && packOrConfig !== null) {
    const priv = assertPackNoPrivilegeExpansion(packOrConfig);
    if (!priv.ok) {
      violations.push(...priv.errors);
    }
  }

  return {
    ok: violations.length === 0,
    allowedTools,
    violations,
  };
}

function modelConditionReason(condition, model, normalizedModel) {
  const group = condition?.exclude_group;
  // The pack does not list a group's models, so say when the group is the cause.
  const cause = group && !matchesModelCondition({ exclude_group: group }, model)
    ? `is in the excluded model group "${group}"`
    : 'does not match rule model condition';
  return `model "${model}" (normalized "${normalizedModel}") ${cause}`;
}

/**
 * Filter a list of resolved rules for a specific raw model ID using provider/router prefix
 * normalization and include/exclude matching (`exclude` always takes precedence over `include`).
 *
 * @param {Array<object>} resolvedRules
 * @param {string} model
 * @returns {{ matched: Array<object>, excluded: Array<{ resolved: object, reason: string }>, normalizedModel: string }}
 */
export function filterRulesForModel(resolvedRules, model) {
  const normalizedModel = normalizeModelId(model);
  const matched = [];
  const excluded = [];

  for (const resolved of resolvedRules) {
    const cond = resolved?.rule?.when?.model;
    if (matchesModelCondition(cond, model)) {
      matched.push(resolved);
    } else {
      excluded.push({
        resolved,
        reason: modelConditionReason(cond, model, normalizedModel),
      });
    }
  }

  return { matched, excluded, normalizedModel };
}

function normalizePackInput(item) {
  if (isPlainObject(item) && isPlainObject(item.pack)) {
    return {
      pack: item.pack,
      source_path: typeof item.source_path === 'string' ? item.source_path : null,
      repo_path: typeof item.repo_path === 'string' ? item.repo_path : null,
      source_kind: typeof item.source_kind === 'string' ? item.source_kind : 'explicit',
      detected_from: typeof item.detected_from === 'string' ? item.detected_from : null,
      default_pack: item.default_pack === true,
    };
  }
  return {
    pack: item,
    source_path: null,
    repo_path: null,
    source_kind: 'explicit',
  };
}

function makeOrigin(pack, digest, sourcePath) {
  return {
    pack_id: typeof pack?.pack_id === 'string' ? pack.pack_id : '<unknown>',
    pack_layer: typeof pack?.layer === 'string' ? pack.layer : 'team',
    pack_version: typeof pack?.version === 'string' ? pack.version : '0.0.0',
    pack_digest: digest,
    source_path: sourcePath ?? null,
  };
}

/**
 * Pass only the original, successfully resolved packs to the engine. Config
 * exclusions apply after layering and never alter the approved pack digest.
 */
export function enginePackOptions(discovery, resolution) {
  if (!discovery.ok || !resolution.ok) throw new Error('Pack activation failed');
  const loaded = new Set(resolution.packs.filter(p => p.status === 'loaded').map(p => p.digest));
  const selected = discovery.packs.filter(p => loaded.has(p.digest));
  return {
    packs: selected.map(p => p.pack),
    approvedTeamDigests: selected.filter(p => p.layer === 'team').map(p => p.digest),
    disabledRules: discovery.config?.disabled_rules ?? [],
  };
}

/**
 * Validate, verify trust, resolve layer precedence (`team > stack > universal`),
 * enforce safety ceilings and same-level collision rejection, apply explicit disablement
 * and optional model filtering, and emit a complete `explain` report.
 * Digest allowlists only apply to inputs without repository provenance.
 * Discovered team packs require a repository-bound trust store.
 *
 * @param {Array<object>} packInputs Raw RulePack objects or LoadedPack descriptors from `loader.mjs`
 * @param {{
 *   registry?: import('../contracts/types.mjs').RegistryInterface,
 *   capabilities?: import('../contracts/types.mjs').AdapterCapabilities | Record<string, boolean>,
 *   trustStore?: ReturnType<import('./trust-store.mjs').createTrustStore>,
 *   repoPath?: string | null,
 *   approvedTeamDigests?: Iterable<string>,
 *   interactive?: boolean,
 *   strictUnapprovedError?: boolean,
 *   disabledRules?: Iterable<string>,
 *   disabledRulesSource?: string | ((ruleId: string) => string),
 *   disabledAutomaticRules?: Record<string, string>, // Host exclusions for automatically loaded rules only
 *   builtInRules?: Record<string, string>, // Rule IDs the host makes unnecessary, with the reason
 *   protectedRuleIds?: Iterable<string>,
 *   model?: string | null,
 *   checkCapabilitiesBeforeModel?: boolean,
 *   userCeilings?: object,
 *   repoBudgets?: object | null,
 *   sessionId?: string,
 *   now?: () => Date,
 * }} [options]
 */
export function resolvePacks(packInputs, options = {}) {
  const issues = [];
  const warnings = [];
  const structuredWarnings = [];
  const auditEntries = [];
  const auditRecords = [];
  const explain = [];
  const packSummaries = [];
  const nowFn = typeof options.now === 'function' ? options.now : () => new Date();

  const adapterBudgets = options.capabilities?.budgets;
  const limits = adapterBudgets
    ? enforceBudgetCeilings(adapterBudgets, options.userCeilings)
    : enforceBudgetCeilings(options.userCeilings);
  const repoCheck = options.repoBudgets == null ? null : validateRepoConfig({ budgets: options.repoBudgets });
  if (repoCheck && !repoCheck.ok) issues.push(...repoCheck.issues);
  const budgetCheck = enforceBudgetCeilings(limits.effective, repoCheck?.ok ? options.repoBudgets : null);
  if (limits.wasClamped) {
    budgetCheck.clamped.unshift(...limits.clamped);
    budgetCheck.wasClamped = true;
  }

  if (!Array.isArray(packInputs)) {
    issues.push({
      code: CONTRACT_ERROR_CODES.INVALID_TYPE,
      path: 'packs',
      message: 'packs: expected array of rule packs',
    });
    const base = {
      ok: false,
      activeRules: [],
      explain,
      packs: packSummaries,
      warnings,
      structuredWarnings,
      auditEntries,
      auditRecords,
      effectiveBudgets: budgetCheck,
      model: options.model ?? null,
      errors: issues.map((i) => i.message),
      issues,
    };
    return { ...base, explainReport: buildExplainReport(base) };
  }

  const registry = options.registry ?? createRegistry();
  const protectedIds = [...(options.protectedRuleIds ?? [])];
  const approvedDigestSet = new Set(options.approvedTeamDigests ?? []);
  const interactive = options.interactive === true;
  const strictUnapprovedError = options.strictUnapprovedError === true;

  if (budgetCheck.wasClamped) {
    for (const c of budgetCheck.clamped) {
      const msg = `Clamped ${c.path} from ${JSON.stringify(c.requested)} to user/adapter ceiling ${JSON.stringify(c.ceiling)} (${c.reason})`;
      warnings.push(msg);
      structuredWarnings.push({
        code: 'CEILING_CLAMPED',
        path: c.path,
        requested: c.requested,
        ceiling: c.ceiling,
        effective: c.effective,
        message: msg,
      });
    }
  }

  const validatedPacks = [];

  for (let i = 0; i < packInputs.length; i++) {
    const normalized = normalizePackInput(packInputs[i]);
    const { pack, source_path: sourcePath } = normalized;

    if (!isPlainObject(pack)) {
      const msg = `packs[${i}]: expected plain rule pack object`;
      issues.push({ code: CONTRACT_ERROR_CODES.INVALID_TYPE, path: `packs[${i}]`, message: msg });
      continue;
    }

    const digest = computePackDigest(pack);
    const origin = makeOrigin(pack, digest, sourcePath);

    function rejectPack(status, failures) {
      for (const issue of failures) {
        issues.push({ ...issue, path: `packs[${i}].${issue.path}` });
      }
      packSummaries.push({
        pack_id: origin.pack_id,
        layer: origin.pack_layer,
        version: origin.pack_version,
        digest,
        source_path: sourcePath,
        status,
      });
      const rules = Array.isArray(pack.rules) && pack.rules.length ? pack.rules : [{ id: '<pack>' }];
      for (const [idx, rule] of rules.entries()) {
        const path = `pack.rules[${idx}]`;
        const issue = failures.find((f) => f.path === path || f.path.startsWith(`${path}.`));
        explain.push({
          rule_id: typeof rule?.id === 'string' ? rule.id : '<unknown>',
          status: 'rejected',
          ...origin,
          reason: (issue ?? failures[0]).message,
        });
      }
    }

    // A failed discovery descriptor can be passed on for auditing. Its source
    // determines the required layer even if its payload declares another one.
    const sourceLayer = SOURCE_LAYERS.get(normalized.source_kind);
    if (sourceLayer && sourceLayer !== pack.layer) {
      rejectPack('rejected_invalid', [{
        code: CONTRACT_ERROR_CODES.LAYER_MISMATCH,
        path: 'pack.layer',
        message: `Expected ${sourceLayer} layer for ${normalized.source_kind} pack "${origin.pack_id}"`,
      }]);
      continue;
    }

    const privCheck = assertPackNoPrivilegeExpansion(pack);
    if (!privCheck.ok) {
      rejectPack('rejected_privilege_violation', privCheck.issues);
      continue;
    }

    if (pack.layer === 'team') {
      if (typeof pack.pack_id !== 'string' || !/^[a-z0-9][a-z0-9._-]{1,63}$/.test(pack.pack_id)) {
        rejectPack('rejected_invalid', [{
          code: CONTRACT_ERROR_CODES.INVALID_FORMAT, path: 'pack.pack_id', message: 'Invalid team pack ID',
        }]);
        continue;
      }
      const repoPathRaw = options.repoPath ?? normalized.repo_path;
      if (options.repoPath != null && normalized.repo_path != null &&
          canonicalizeRepoPath(options.repoPath) !== canonicalizeRepoPath(normalized.repo_path)) {
        rejectPack('rejected_invalid', [{
          code: CONTRACT_ERROR_CODES.UNAPPROVED_PACK,
          path: 'repo_path',
          message: `Pack "${origin.pack_id}" was discovered in a different repository`,
        }]);
        continue;
      }
      let approved = false;
      let trustFailure = null;

      if (options.trustStore && repoPathRaw) {
        const check = options.trustStore.check({
          repoPath: repoPathRaw,
          pack,
          sourcePath,
          interactive,
          sessionId: options.sessionId,
          model: options.model ?? 'unknown-model',
        });
        approved = check.approved;
        if (!approved) trustFailure = check;
      } else {
        const declaredMismatch = Object.hasOwn(pack, 'digest') && pack.digest !== digest;
        const scoped = normalized.source_kind === 'repo_team' || repoPathRaw != null;
        approved = !scoped && !options.trustStore && !declaredMismatch && approvedDigestSet.has(digest);
        if (!approved) {
          const ts = nowFn().toISOString();
          const canonicalRepo = repoPathRaw ? canonicalizeRepoPath(repoPathRaw) : null;
          const missingPath = options.trustStore && !repoPathRaw;
          const status = declaredMismatch ? 'digest_mismatch' : missingPath ? 'missing_repo_path' : 'unapproved';
          const reason = declaredMismatch
            ? `Repository pack "${origin.pack_id}" digest mismatch (computed ${digest}).`
            : missingPath
              ? `Repository pack "${origin.pack_id}" cannot be verified without a canonical repoPath.`
              : `Repository pack "${origin.pack_id}" (${digest}) is not approved for this repository.`;
          trustFailure = {
            reason,
            warning: {
              code: declaredMismatch ? CONTRACT_ERROR_CODES.INVALID_DIGEST : CONTRACT_ERROR_CODES.UNAPPROVED_PACK,
              status,
              repo_path: canonicalRepo,
              pack_id: origin.pack_id,
              digest,
              source_path: sourcePath,
              message: reason,
            },
            audit_entry: createTrustAuditEntry({
              event: status, repoPath: canonicalRepo, packId: origin.pack_id, digest,
              sourcePath, reason, interactive, timestamp: ts,
            }),
            audit_record: createUnapprovedPackAuditRecord({
              sessionId: options.sessionId,
              model: options.model ?? 'unknown-model',
              packId: origin.pack_id,
              packVersion: origin.pack_version,
              packDigest: digest,
              reason,
              timestamp: ts,
            }),
          };
        }
      }

      if (!approved) {
        packSummaries.push({
          pack_id: origin.pack_id,
          layer: origin.pack_layer,
          version: origin.pack_version,
          digest,
          source_path: sourcePath,
          status: 'skipped_unapproved',
        });

        warnings.push(trustFailure.reason);
        if (trustFailure.warning) structuredWarnings.push(trustFailure.warning);
        if (trustFailure.audit_entry) auditEntries.push(trustFailure.audit_entry);
        if (trustFailure.audit_record) auditRecords.push(trustFailure.audit_record);

        if (Array.isArray(pack.rules) && pack.rules.length > 0) {
          for (const r of pack.rules) {
            explain.push({
              rule_id: typeof r?.id === 'string' ? r.id : '<unknown>',
              status: 'rejected',
              ...origin,
              reason: `unapproved_pack: ${trustFailure.reason}`,
            });
          }
        } else {
          explain.push({
            rule_id: '<pack>',
            status: 'rejected',
            ...origin,
            reason: `unapproved_pack: ${trustFailure.reason}`,
          });
        }

        if (strictUnapprovedError) {
          issues.push({
            code: CONTRACT_ERROR_CODES.UNAPPROVED_PACK,
            path: `packs[${i}]`,
            message: trustFailure.reason,
          });
        }
        continue;
      }
    }

    // 3. Schema + Registry + Digest validation (fail closed)
    const valRes = validateRulePack(pack, {
      registry,
      requireDetectorImpl: true,
      requireTransformImpl: true,
      verifyDigest: true,
    });

    if (!valRes.ok) {
      rejectPack('rejected_invalid', valRes.issues);
      continue;
    }

    // 4. Protected adapter safety check / ceiling ID guard
    let safetyViolation = false;
    for (const rule of pack.rules) {
      if (isProtectedRuleId(rule.id, protectedIds)) {
        safetyViolation = true;
        const msg = `rule "${rule.id}" in pack "${origin.pack_id}" cannot override reserved adapter safety check or ceiling ID`;
        issues.push({
          code: CONTRACT_ERROR_CODES.UNKNOWN_KEY,
          path: `packs[${i}].rules.${rule.id}`,
          message: msg,
          rule_id: rule.id,
        });
        explain.push({
          rule_id: rule.id,
          status: 'rejected',
          ...origin,
          reason: msg,
        });
      }
    }
    if (Array.isArray(pack.disabled_rules)) {
      for (const disabledId of pack.disabled_rules) {
        if (isProtectedRuleId(disabledId, protectedIds)) {
          safetyViolation = true;
          const msg = `pack "${origin.pack_id}" cannot disable reserved adapter safety check or ceiling ID "${disabledId}"`;
          issues.push({
            code: CONTRACT_ERROR_CODES.UNKNOWN_KEY,
            path: `packs[${i}].disabled_rules.${disabledId}`,
            message: msg,
            rule_id: disabledId,
          });
          explain.push({
            rule_id: disabledId,
            status: 'rejected',
            ...origin,
            reason: msg,
          });
        }
      }
    }
    if (safetyViolation) {
      packSummaries.push({
        pack_id: origin.pack_id,
        layer: origin.pack_layer,
        version: origin.pack_version,
        digest,
        source_path: sourcePath,
        status: 'rejected_safety_boundary',
      });
      continue;
    }

    packSummaries.push({
      pack_id: origin.pack_id,
      layer: origin.pack_layer,
      version: origin.pack_version,
      digest,
      source_path: sourcePath,
      status: 'loaded',
      ...(normalized.detected_from ? { detected_from: normalized.detected_from } : {}),
    });
    validatedPacks.push({
      pack, digest, source_path: sourcePath, origin,
      automatic: Boolean(normalized.default_pack || normalized.detected_from),
    });
  }

  // 5. Reject same-level ID collisions EVEN WHEN a higher layer masks or disables them
  const seenByLayer = {
    universal: new Map(),
    stack: new Map(),
    team: new Map(),
  };
  const recordedFirstCollision = new Set();

  for (const item of validatedPacks) {
    const layerMap = seenByLayer[item.pack.layer];
    for (const rule of item.pack.rules) {
      if (layerMap.has(rule.id)) {
        const first = layerMap.get(rule.id);
        const msg = `same-layer collision for rule "${rule.id}" in layer "${item.pack.layer}" (packs "${first.origin.pack_id}" and "${item.origin.pack_id}")`;
        issues.push({
          code: CONTRACT_ERROR_CODES.DUPLICATE_RULE_ID,
          path: `layer.${item.pack.layer}.${rule.id}`,
          message: msg,
          rule_id: rule.id,
        });
        const firstKey = `${item.pack.layer}\0${rule.id}\0${first.origin.pack_id}`;
        if (!recordedFirstCollision.has(firstKey)) {
          recordedFirstCollision.add(firstKey);
          explain.push({
            rule_id: rule.id,
            status: 'rejected',
            ...first.origin,
            reason: msg,
          });
        }
        explain.push({
          rule_id: rule.id,
          status: 'rejected',
          ...item.origin,
          reason: msg,
        });
      } else {
        layerMap.set(rule.id, item);
      }
    }
  }

  // Validate explicit config/caller disabledRules do not target protected safety IDs
  const extraDisabledRules = [...(options.disabledRules ?? [])];
  const sourceOption = options.disabledRulesSource ?? 'config';
  const disabledSourceOf = typeof sourceOption === 'function' ? sourceOption : () => sourceOption;
  for (const disabledId of extraDisabledRules) {
    if (isProtectedRuleId(disabledId, protectedIds)) {
      const disabledSource = disabledSourceOf(disabledId);
      const msg = `${disabledSource} cannot disable reserved adapter safety check or ceiling ID "${disabledId}"`;
      issues.push({
        code: CONTRACT_ERROR_CODES.UNKNOWN_KEY,
        path: `disabledRules.${disabledId}`,
        message: msg,
        rule_id: disabledId,
      });
      explain.push({
        rule_id: disabledId,
        status: 'rejected',
        pack_id: disabledSource,
        pack_layer: 'team',
        pack_version: '0.0.0',
        pack_digest: null,
        source_path: null,
        reason: msg,
      });
    }
  }

  if (issues.length > 0) {
    const res = {
      ok: false,
      activeRules: [],
      explain,
      packs: packSummaries,
      warnings,
      structuredWarnings,
      auditEntries,
      auditRecords,
      effectiveBudgets: budgetCheck,
      model: options.model ?? null,
      errors: issues.map((i) => i.message),
      issues,
    };
    return { ...res, explainReport: buildExplainReport(res) };
  }

  // 6. Whole-rule replacement in ascending precedence order: universal -> stack -> team
  const layerOrder = (layer) => PACK_LAYERS.indexOf(layer);
  const orderedPacks = [...validatedPacks].sort((a, b) => {
    const diff = layerOrder(a.pack.layer) - layerOrder(b.pack.layer);
    if (diff !== 0) return diff;
    return a.origin.pack_id.localeCompare(b.origin.pack_id);
  });

  const resolvedById = new Map();

  for (const { pack, digest, source_path: sourcePath, origin, automatic } of orderedPacks) {
    for (const rule of pack.rules) {
      const prev = resolvedById.get(rule.id);
      if (prev) {
        explain.push({
          rule_id: rule.id,
          status: 'overridden',
          pack_id: prev.resolved.pack_id,
          pack_layer: prev.resolved.pack_layer,
          pack_version: prev.resolved.pack_version,
          pack_digest: prev.resolved.pack_digest,
          source_path: prev.resolved.source_path,
          overridden_by_pack_id: pack.pack_id,
          overridden_by_layer: pack.layer,
          overridden_by_version: pack.version,
          overridden_by_digest: digest,
          overridden_by_path: sourcePath,
          reason: prev.disabled
            ? `whole-rule override by ${pack.pack_id} (${pack.layer}); replaced disabled lower-layer rule`
            : `whole-rule override by ${pack.pack_id} (${pack.layer})`,
        });
      }

      // Whole-rule replacement: no partial field merging from lower layer.
      const normalizedRule = { ...structuredClone(rule), pack: pack.layer };
      resolvedById.set(rule.id, {
        resolved: {
          rule: normalizedRule,
          pack_id: pack.pack_id,
          pack_layer: pack.layer,
          pack_version: pack.version,
          pack_digest: digest,
          source_path: sourcePath,
        },
        automatic,
        disabled: rule.enabled === false,
        disabledBy: rule.enabled === false ? pack.pack_id : null,
        disabledReason: rule.enabled === false ? 'rule.enabled is false' : null,
      });
    }

    if (Array.isArray(pack.disabled_rules)) {
      const ownIds = new Set(pack.rules.map((r) => r.id));
      for (const targetId of pack.disabled_rules) {
        // Peer definitions at the same layer are outside this pack's scope regardless of sort order.
        if (seenByLayer[pack.layer].has(targetId) && !ownIds.has(targetId)) continue;
        const existing = resolvedById.get(targetId);
        if (existing) {
          existing.disabled = true;
          existing.disabledBy = pack.pack_id;
          existing.disabledReason = `disabled via disabled_rules in ${pack.pack_id} (${pack.layer})`;
        } else {
          explain.push({
            rule_id: targetId,
            status: 'disabled',
            ...origin,
            disabled_by: pack.pack_id,
            reason: `disabled via disabled_rules in ${pack.pack_id} (no lower-layer rule defined)`,
          });
        }
      }
    }
  }

  // 7. Apply explicit config/caller disablement
  for (const targetId of extraDisabledRules) {
    const disabledSource = disabledSourceOf(targetId);
    const existing = resolvedById.get(targetId);
    if (existing) {
      existing.disabled = true;
      existing.disabledBy = disabledSource;
      existing.disabledReason = (disabledSource === 'adapter' && options.builtInRules?.[targetId]) || `explicitly disabled via ${disabledSource}`;
    } else {
      explain.push({
        rule_id: targetId,
        status: 'disabled',
        pack_id: disabledSource,
        pack_layer: 'team',
        pack_version: '0.0.0',
        pack_digest: null,
        source_path: null,
        disabled_by: disabledSource,
        reason: `explicitly disabled via ${disabledSource} (${isGuardId(targetId) ? 'built-in guard' : 'rule not defined in loaded packs'})`,
      });
    }
  }

  // 8. Final capability checks + optional model condition matching
  const activeRules = [];
  const builtInRules = []; // Rules the adapter turns off itself. The engine must leave them out too.
  const unsupportedRules = []; // The part of `builtInRules` that the host does not replace. Adapters name them at startup.
  const rawModel = typeof options.model === 'string' && options.model.trim() ? options.model.trim() : null;
  const normalizedModel = rawModel ? normalizeModelId(rawModel) : null;

  for (const [ruleId, entry] of resolvedById.entries()) {
    const baseEntry = {
      rule_id: ruleId,
      pack_id: entry.resolved.pack_id,
      pack_layer: entry.resolved.pack_layer,
      pack_version: entry.resolved.pack_version,
      pack_digest: entry.resolved.pack_digest,
      source_path: entry.resolved.source_path,
    };

    if (entry.disabled) {
      explain.push({
        ...baseEntry,
        status: 'disabled',
        disabled_by: entry.disabledBy,
        reason: entry.disabledReason ?? `disabled by ${entry.disabledBy}`,
      });
      continue;
    }

    // Apply host exclusions to the winning rule so explicit replacements still get capability checks.
    if (entry.automatic && Object.hasOwn(options.disabledAutomaticRules ?? {}, ruleId)) {
      builtInRules.push(ruleId);
      explain.push({ ...baseEntry, status: 'disabled', disabled_by: 'adapter', reason: options.disabledAutomaticRules[ruleId] });
      continue;
    }

    const modelExcluded = rawModel && !matchesModelCondition(entry.resolved.rule.when.model, rawModel);
    if (options.capabilities && (!modelExcluded || options.checkCapabilitiesBeforeModel)) {
      const capCheck = checkRuleCapabilities(entry.resolved.rule, options.capabilities);
      const { change } = entry.resolved.rule.do;
      const transform = typeof change === 'string' ? change : change?.transform;
      // A team pack can replace the entire rule, including the action, under the same ID.
      if (capCheck.missing.length === 1 && capCheck.missing[0] === 'change_input' &&
          transform === 'limit_command_time' &&
          Object.hasOwn(options.builtInRules ?? {}, ruleId)) {
        builtInRules.push(ruleId);
        explain.push({ ...baseEntry, status: 'disabled', disabled_by: 'adapter', reason: options.builtInRules[ruleId] });
        continue;
      }
      // Nobody asked for the shipped universal pack or a detected pack, so a rule the adapter
      // cannot run must not stop activation. A team rule with the same ID replaces the entry and does.
      if (!capCheck.ok && entry.automatic) {
        builtInRules.push(ruleId);
        unsupportedRules.push(ruleId);
        explain.push({
          ...baseEntry,
          status: 'disabled',
          disabled_by: 'adapter',
          reason: `the adapter does not support ${capCheck.missing.join(', ')}; the other rules of this automatically loaded pack apply`,
        });
        continue;
      }
      if (!capCheck.ok) {
        issues.push(...capCheck.issues);
        explain.push({
          ...baseEntry,
          status: 'rejected',
          reason: capCheck.issues[0].message,
        });
        continue;
      }
    }

    if (modelExcluded) {
      explain.push({
        ...baseEntry,
        status: 'disabled',
        disabled_by: 'model_condition',
        reason: modelConditionReason(entry.resolved.rule.when.model, rawModel, normalizedModel),
      });
      continue;
    }

    activeRules.push(entry.resolved);
    explain.push({
      ...baseEntry,
      status: 'active',
    });
  }

  if (issues.length > 0) {
    for (const entry of explain) {
      if (entry.status !== 'active') continue;
      entry.status = 'rejected';
      entry.reason = 'Activation stopped because the adapter does not support all required capabilities.';
    }
    const res = {
      ok: false,
      activeRules: [],
      explain,
      packs: packSummaries,
      warnings,
      structuredWarnings,
      auditEntries,
      auditRecords,
      effectiveBudgets: budgetCheck,
      model: rawModel,
      errors: issues.map((i) => i.message),
      issues,
    };
    return { ...res, explainReport: buildExplainReport(res) };
  }

  // Guarantee 5 deterministic ordering: team > stack > universal, then stable rule ID.
  const precedenceIndex = (layer) => PACK_PRECEDENCE.indexOf(layer);
  activeRules.sort((a, b) => {
    const pDiff = precedenceIndex(a.pack_layer) - precedenceIndex(b.pack_layer);
    if (pDiff !== 0) return pDiff;
    return a.rule.id.localeCompare(b.rule.id);
  });

  const result = {
    ok: true,
    activeRules,
    builtInRules,
    unsupportedRules,
    explain,
    packs: packSummaries,
    warnings,
    structuredWarnings,
    auditEntries,
    auditRecords,
    effectiveBudgets: budgetCheck,
    model: rawModel,
    errors: [],
    issues: [],
  };

  return {
    ...result,
    explainReport: buildExplainReport(result),
  };
}
