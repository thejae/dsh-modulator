// Repository-pack trust & approval store for PathGuided Modulator.
// Binds repository pack approval strictly to (canonicalRepoPath, packId, exactSha256Digest).
// Fails closed on unapproved or changed packs in non-interactive runs and prevents any
// pack from expanding tool permissions or authorizing spending.
// Pure Node >=22.19 ESM, zero external dependencies.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import nodePath, { join, resolve } from 'node:path';
import {
  assertOutsideRepo, canonicalizeRepoPath, checkStoreFile, withStoreLock, writeFileAtomic,
} from './local-files.mjs';
export { canonicalizeRepoPath } from './local-files.mjs';
import {
  ACTION_TYPE_SET,
  CONTRACT_ERROR_CODES,
  ENGINE_CONTRACT_VERSION,
  SCHEMA_VERSIONS,
  computePackDigest,
  normalizeModelId,
  validateRecord,
} from '../contracts/index.mjs';

const TRUST_STORE_SCHEMA_VERSION = 'pathguided-modulator-trust-store/v2';
const RE_SLUG = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const RE_SHA256 = /^sha256:[0-9a-f]{64}$/;

/**
 * Keys that represent tool permission expansion, spend authorization, or safety bypasses.
 * No rule pack or repository config may declare these at any level.
 */
export const FORBIDDEN_PRIVILEGE_KEYS = Object.freeze([
  'permissions',
  'tool_permissions',
  'allow_tools',
  'allowed_tools',
  'grant_tools',
  'grant_permissions',
  'shell_allowlist',
  'bypass_approval',
  'bypass_safety',
  'auto_approve',
  'authorize_spending',
  'spend_authorization',
  'spend_limit',
  'max_spend_usd',
  'budget_override',
  'relax_ceilings',
  'override_ceilings',
]);

const FORBIDDEN_PRIVILEGE_KEY_SET = new Set(FORBIDDEN_PRIVILEGE_KEYS);

function isPlainObject(val) {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

/**
 * Resolve the default out-of-repo state directory: `XDG_STATE_HOME`, then `%LOCALAPPDATA%` on Windows,
 * then `~/.local/state`. A folder that an earlier version filled stays in use, because it holds the
 * approvals of team packs. Never defaults inside a repository checkout.
 */
export function defaultStateDir({
  env = process.env, platform = process.platform, home = homedir(), exists = existsSync,
} = {}) {
  const path = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  const isAbsolute = (dir) => typeof dir === 'string' && path.isAbsolute(dir);
  const dotLocal = path.resolve(home, '.local', 'state');
  const bases = isAbsolute(env.XDG_STATE_HOME) ? [env.XDG_STATE_HOME]
    : platform === 'win32' && isAbsolute(env.LOCALAPPDATA) ? [env.LOCALAPPDATA, dotLocal] : [dotLocal];
  const dirs = bases.flatMap((base) => [path.resolve(base, 'modulator'), path.resolve(base, 'pi-modulator')]);
  return dirs.find((dir) => exists(dir)) ?? dirs[0];
}

/**
 * Default trust store file path inside the user state directory.
 */
export function defaultTrustStorePath(stateDir = defaultStateDir()) {
  return join(resolve(stateDir), 'trust-store.json');
}

function scanForPrivilegeExpansion(value, pathPrefix, findings) {
  if (Array.isArray(value)) {
    value.forEach((item, idx) => scanForPrivilegeExpansion(item, `${pathPrefix}[${idx}]`, findings));
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    const p = `${pathPrefix}.${key}`;
    if (FORBIDDEN_PRIVILEGE_KEY_SET.has(key)) {
      findings.push({
        code: CONTRACT_ERROR_CODES.UNKNOWN_KEY,
        path: p,
        message: `${p}: packs cannot declare "${key}" (tool permission expansion, spend authorization, or safety bypass is forbidden)`,
      });
    }
    scanForPrivilegeExpansion(child, p, findings);
  }
}

/**
 * Enforce that a rule pack contains purely declarative rule data and cannot expand
 * tool permissions, authorize spending, or bypass safety/approval checks.
 *
 * @param {unknown} pack
 * @returns {{ ok: boolean, errors: string[], issues: Array<{ code: string, path: string, message: string }> }}
 */
export function assertPackNoPrivilegeExpansion(pack) {
  const issues = [];
  if (!isPlainObject(pack)) {
    issues.push({
      code: CONTRACT_ERROR_CODES.INVALID_TYPE,
      path: 'pack',
      message: 'pack: expected plain object',
    });
    return { ok: false, errors: issues.map((i) => i.message), issues };
  }

  scanForPrivilegeExpansion(pack, 'pack', issues);

  if (Array.isArray(pack.rules)) {
    pack.rules.forEach((rule, idx) => {
      if (!isPlainObject(rule) || !isPlainObject(rule.do)) return;
      for (const actionKey of Object.keys(rule.do)) {
        if (!ACTION_TYPE_SET.has(actionKey)) {
          issues.push({
            code: CONTRACT_ERROR_CODES.UNKNOWN_KEY,
            path: `pack.rules[${idx}].do.${actionKey}`,
            message: `pack.rules[${idx}].do.${actionKey}: unauthorized action "${actionKey}" (packs cannot execute commands, expand tool permissions, or authorize spending)`,
          });
        }
      }
    });
  }

  return {
    ok: issues.length === 0,
    errors: issues.map((i) => i.message),
    issues,
  };
}

function makeBindingKey(canonicalRepo, packId) {
  return `${canonicalRepo}\0${packId}`;
}

function boundedId(prefix, ...parts) {
  const raw = [prefix, ...parts].join('-').replace(/[^A-Za-z0-9._:-]/g, '_');
  if (raw.length <= 128) return raw;
  const hash = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  return `${prefix}-${hash}`;
}

/**
 * Create a lightweight structured trust audit event entry.
 */
export function createTrustAuditEntry({
  event,
  repoPath,
  packId,
  digest,
  previousDigest = null,
  sourcePath = null,
  reason,
  interactive = false,
  timestamp = new Date().toISOString(),
}) {
  return {
    type: 'unapproved_pack',
    event: event ?? 'pack_skipped',
    repo_path: repoPath,
    pack_id: packId,
    digest,
    previous_digest: previousDigest,
    source_path: sourcePath,
    interactive: Boolean(interactive),
    reason,
    timestamp,
  };
}

/**
 * Build a schema-valid v2 InterventionRecord auditing an unapproved or tampered repository pack
 * with `decision.status = "suppressed"` and `decision.suppression_reason = "unapproved_pack"`.
 */
export function createUnapprovedPackAuditRecord({
  sessionId = 'pack-activation',
  phase = 'activation',
  role = 'build',
  mode = 'active',
  model = 'unknown-model',
  packId,
  packVersion = '0.0.0',
  packDigest = null,
  ruleId = 'unapproved-repo-pack',
  eventType = 'start',
  actionType = 'tell',
  turn = 0,
  seq = 0,
  reason = 'Repository pack is not approved for this repository and digest.',
  timestamp = new Date().toISOString(),
}) {
  const safePackId = RE_SLUG.test(packId ?? '') ? packId : 'unapproved-pack';
  const safeRuleId = RE_SLUG.test(ruleId ?? '') ? ruleId : 'unapproved-repo-pack';
  const safeVersion = /^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$/.test(packVersion ?? '')
    ? packVersion
    : '0.0.0';
  const safeDigest = typeof packDigest === 'string' && RE_SHA256.test(packDigest) ? packDigest : null;
  const normalizedModel = normalizeModelId(model);

  const record = {
    schema_version: SCHEMA_VERSIONS.RECORD,
    record_id: boundedId('audit-unapproved', sessionId, safePackId, safeRuleId, safeDigest, timestamp, String(seq)),
    session_id: sessionId,
    phase,
    role,
    mode,
    opportunity: {
      event_type: eventType,
      turn,
      seq,
      call_id: null,
      rule_id: safeRuleId,
      pack_id: safePackId,
      pack_layer: 'team',
      pack_version: safeVersion,
      pack_digest: safeDigest,
      engine_version: ENGINE_CONTRACT_VERSION,
      model: model || 'unknown-model',
      ...(normalizedModel ? { normalized_model: normalizedModel } : {}),
      action_type: actionType,
      target: eventType === 'start' ? 'start' : 'output',
      obligation_armed: false,
      obligation_id: null,
    },
    decision: {
      status: 'suppressed',
      suppression_reason: 'unapproved_pack',
    },
    delivery: {
      status: 'not_attempted',
      injected_bytes: 0,
      proposed_bytes: 0,
      prompt_position: null,
    },
    response: {
      status: 'none',
      detail: String(reason).slice(0, 1000),
    },
    cost: {
      direct: {
        injected_bytes: 0,
      },
      total: null,
    },
    trace: {
      incomplete: false,
      redacted: false,
      replayable: true,
      timestamp,
    },
  };

  const check = validateRecord(record);
  if (!check.ok) {
    throw new Error(`Failed to construct valid unapproved_pack audit record: ${check.errors.join('; ')}`);
  }
  return record;
}

function emptyStoreData() {
  return {
    schema_version: TRUST_STORE_SCHEMA_VERSION,
    approvals: {},
  };
}

function readStoreFile(storePath) {
  if (!checkStoreFile(storePath)) {
    return emptyStoreData();
  }
  let raw;
  try {
    raw = readFileSync(storePath, 'utf8');
  } catch (err) {
    throw new Error(`Failed to read trust store at ${storePath}: ${err.message}`, { cause: err });
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Corrupt trust store JSON at ${storePath}: ${err.message}`, { cause: err });
  }
  if (
    !isPlainObject(parsed) ||
    parsed.schema_version !== TRUST_STORE_SCHEMA_VERSION ||
    !isPlainObject(parsed.approvals)
  ) {
    throw new Error(`Invalid trust store format at ${storePath}`);
  }
  return parsed;
}

/**
 * Create a persistent repository-pack trust & approval store.
 *
 * Approval is bound strictly to `(canonicalRepoPath, packId, exactSha256Digest)`.
 * - Any change in repository path, pack ID, or pack digest requires fresh approval.
 * - Non-interactive runs or changed digests always fail closed (never silently trusted).
 * - Revocation immediately invalidates the binding and records history.
 *
 * @param {{ storePath?: string, stateDir?: string, now?: () => Date }} [options]
 */
export function createTrustStore(options = {}) {
  const storePath = options.storePath
    ? resolve(options.storePath)
    : defaultTrustStorePath(options.stateDir ?? defaultStateDir());
  const nowFn = typeof options.now === 'function' ? options.now : () => new Date();

  function checkLocation(repoPath) {
    assertOutsideRepo(storePath, repoPath);
    checkStoreFile(storePath);
  }

  function updateStore(canonicalRepo, update) {
    checkLocation(canonicalRepo);
    return withStoreLock(`${storePath}.lock`, () => {
      const data = readStoreFile(storePath);
      const result = update(data);
      if (result.approved || result.revoked) {
        writeFileAtomic(storePath, `${JSON.stringify(data, null, 2)}\n`);
      }
      return result;
    });
  }

  function resolveInputs({ repoPath, packId, digest, pack }) {
    const canonicalRepo = canonicalizeRepoPath(repoPath);
    let resolvedPackId = packId;
    let resolvedDigest = digest;
    let declaredMismatch = false;

    if (pack !== undefined) {
      if (!isPlainObject(pack)) {
        throw new TypeError('pack must be a plain rule pack object');
      }
      if (packId !== undefined && packId !== pack.pack_id) {
        throw new Error('Provided packId does not match pack.pack_id');
      }
      resolvedPackId = pack.pack_id;
      const computed = computePackDigest(pack);
      if (Object.hasOwn(pack, 'digest') && pack.digest !== computed) {
        declaredMismatch = true;
      }
      if (resolvedDigest !== undefined && resolvedDigest !== computed) {
        throw new Error(
          `Provided digest (${resolvedDigest}) does not match computed pack digest (${computed})`,
        );
      }
      resolvedDigest = computed;
    }

    if (typeof resolvedPackId !== 'string' || !RE_SLUG.test(resolvedPackId)) {
      throw new Error(`Invalid packId "${resolvedPackId}": must match ${RE_SLUG}`);
    }
    if (typeof resolvedDigest !== 'string' || !RE_SHA256.test(resolvedDigest)) {
      throw new Error(`Invalid pack digest "${resolvedDigest}": expected sha256:<64-hex>`);
    }

    return {
      canonicalRepo,
      packId: resolvedPackId,
      digest: resolvedDigest,
      declaredMismatch,
    };
  }

  return {
    storePath,

    /**
     * Explicitly approve a repository team pack bound to `(canonicalRepoPath, packId, exactSha256Digest)`.
     * Renews approval when the pack digest has changed. Refuses packs that attempt privilege expansion.
     */
    approve({
      repoPath,
      packId,
      digest,
      pack,
      packVersion = null,
      sourcePath = null,
      approvedBy = 'operator',
    }) {
      if (pack !== undefined) {
        if (pack?.layer !== 'team') {
          throw new Error(`Only team repository packs require/accept trust approval (got layer "${pack?.layer}")`);
        }
        const sec = assertPackNoPrivilegeExpansion(pack);
        if (!sec.ok) {
          throw new Error(`Refused to approve pack with privilege expansion: ${sec.errors.join('; ')}`);
        }
      }

      const { canonicalRepo, packId: resolvedId, digest: resolvedDigest, declaredMismatch } =
        resolveInputs({ repoPath, packId, digest, pack });

      if (declaredMismatch) {
        throw new Error(
          `Refused to approve pack "${resolvedId}": embedded pack.digest does not match computed digest ${resolvedDigest}`,
        );
      }

      return updateStore(canonicalRepo, (data) => {
        const key = makeBindingKey(canonicalRepo, resolvedId);
        const existing = data.approvals[key];
        const ts = nowFn().toISOString();

        const history = Array.isArray(existing?.history) ? [...existing.history] : [];
        const renewed = Boolean(existing && (existing.digest !== resolvedDigest || existing.status === 'revoked'));
        const previousDigest = existing?.digest ?? null;

        if (existing) {
          history.push({
            action: existing.status === 'revoked' ? 'reapproved_after_revoke' : 'renewed',
            previous_digest: existing.digest,
            new_digest: resolvedDigest,
            timestamp: ts,
            by: approvedBy,
          });
        } else {
          history.push({
            action: 'approved',
            new_digest: resolvedDigest,
            timestamp: ts,
            by: approvedBy,
          });
        }

        const entry = {
          repo_path: canonicalRepo,
          pack_id: resolvedId,
          digest: resolvedDigest,
          pack_version: packVersion ?? pack?.version ?? existing?.pack_version ?? null,
          source_path: sourcePath ? resolve(sourcePath) : (existing?.source_path ?? null),
          status: 'approved',
          approved_at: ts,
          approved_by: approvedBy,
          revoked_at: null,
          revoke_reason: null,
          history,
        };

        data.approvals[key] = entry;

        return {
          approved: true,
          renewed,
          previous_digest: previousDigest,
          entry: structuredClone(entry),
        };
      });
    },

    /**
     * Check whether `(canonicalRepoPath, packId, exactSha256Digest)` is currently approved.
     * Always fails closed when unapproved, revoked, tampered, or when digest has changed,
     * returning a structured warning and `unapproved_pack` audit entry.
     */
    check({
      repoPath,
      packId,
      digest,
      pack,
      sourcePath = null,
      interactive = false,
      sessionId = 'pack-activation',
      model = 'unknown-model',
    }) {
      const ts = nowFn().toISOString();

      if (pack !== undefined) {
        const sec = assertPackNoPrivilegeExpansion(pack);
        if (!sec.ok) {
          const canonicalRepo = canonicalizeRepoPath(repoPath);
          const pid = typeof pack.pack_id === 'string' ? pack.pack_id : (packId ?? 'unknown-pack');
          const computed = computePackDigest(pack);
          const reason = `Pack "${pid}" rejected: ${sec.errors.join('; ')}`;
          return {
            approved: false,
            status: 'privilege_violation',
            repo_path: canonicalRepo,
            pack_id: pid,
            digest: computed,
            previous_digest: null,
            reason,
            warning: {
              code: CONTRACT_ERROR_CODES.UNAPPROVED_PACK,
              status: 'privilege_violation',
              repo_path: canonicalRepo,
              pack_id: pid,
              digest: computed,
              source_path: sourcePath,
              message: reason,
            },
            audit_entry: createTrustAuditEntry({
              event: 'privilege_violation',
              repoPath: canonicalRepo,
              packId: pid,
              digest: computed,
              sourcePath,
              reason,
              interactive,
              timestamp: ts,
            }),
            audit_record: createUnapprovedPackAuditRecord({
              sessionId,
              model,
              packId: pid,
              packVersion: pack.version,
              packDigest: computed,
              reason,
              timestamp: ts,
            }),
          };
        }
      }

      const { canonicalRepo, packId: resolvedId, digest: resolvedDigest, declaredMismatch } =
        resolveInputs({ repoPath, packId, digest, pack });

      checkLocation(canonicalRepo);
      const data = readStoreFile(storePath);
      const key = makeBindingKey(canonicalRepo, resolvedId);
      const existing = data.approvals[key];

      if (declaredMismatch) {
        const reason = `Repository pack "${resolvedId}" failed digest verification (embedded digest does not match computed ${resolvedDigest}); skipping fail-closed.`;
        return {
          approved: false,
          status: 'digest_mismatch',
          repo_path: canonicalRepo,
          pack_id: resolvedId,
          digest: resolvedDigest,
          previous_digest: existing?.digest ?? null,
          reason,
          warning: {
            code: CONTRACT_ERROR_CODES.INVALID_DIGEST,
            status: 'digest_mismatch',
            repo_path: canonicalRepo,
            pack_id: resolvedId,
            digest: resolvedDigest,
            previous_digest: existing?.digest ?? null,
            source_path: sourcePath,
            message: reason,
          },
          audit_entry: createTrustAuditEntry({
            event: 'digest_mismatch',
            repoPath: canonicalRepo,
            packId: resolvedId,
            digest: resolvedDigest,
            previousDigest: existing?.digest ?? null,
            sourcePath,
            reason,
            interactive,
            timestamp: ts,
          }),
          audit_record: createUnapprovedPackAuditRecord({
            sessionId,
            model,
            packId: resolvedId,
            packVersion: pack?.version,
            packDigest: resolvedDigest,
            reason,
            timestamp: ts,
          }),
        };
      }

      if (existing?.status === 'approved' && existing.repo_path === canonicalRepo &&
          existing.pack_id === resolvedId && existing.digest === resolvedDigest) {
        return {
          approved: true,
          status: 'approved',
          repo_path: canonicalRepo,
          pack_id: resolvedId,
          digest: resolvedDigest,
          previous_digest: null,
          approval: structuredClone(existing),
          warning: null,
          audit_entry: null,
          audit_record: null,
        };
      }

      let status = 'unapproved';
      let reason;
      const modeLabel = interactive ? 'interactive approval required' : 'non-interactive run fails closed';

      if (existing && existing.status === 'revoked') {
        status = 'revoked';
        reason = `Repository pack "${resolvedId}" (${resolvedDigest}) was revoked for ${canonicalRepo}; skipping (${modeLabel}).`;
      } else if (existing && existing.digest !== resolvedDigest) {
        status = 'digest_changed';
        reason = `Repository pack "${resolvedId}" changed digest from ${existing.digest} to ${resolvedDigest} in ${canonicalRepo}; renewal required, skipping (${modeLabel}).`;
      } else {
        reason = `Repository pack "${resolvedId}" (${resolvedDigest}) is not approved for ${canonicalRepo}; skipping (${modeLabel}).`;
      }

      return {
        approved: false,
        status,
        repo_path: canonicalRepo,
        pack_id: resolvedId,
        digest: resolvedDigest,
        previous_digest: existing?.digest ?? null,
        reason,
        warning: {
          code: CONTRACT_ERROR_CODES.UNAPPROVED_PACK,
          status,
          repo_path: canonicalRepo,
          pack_id: resolvedId,
          digest: resolvedDigest,
          previous_digest: existing?.digest ?? null,
          source_path: sourcePath,
          message: reason,
        },
        audit_entry: createTrustAuditEntry({
          event: status,
          repoPath: canonicalRepo,
          packId: resolvedId,
          digest: resolvedDigest,
          previousDigest: existing?.digest ?? null,
          sourcePath,
          reason,
          interactive,
          timestamp: ts,
        }),
        audit_record: createUnapprovedPackAuditRecord({
          sessionId,
          model,
          packId: resolvedId,
          packVersion: pack?.version,
          packDigest: resolvedDigest,
          reason,
          timestamp: ts,
        }),
      };
    },

    /**
     * Explicitly revoke approval for `(canonicalRepoPath, packId)`.
     */
    revoke({ repoPath, packId, reason = 'Revoked by operator', revokedBy = 'operator' }) {
      const canonicalRepo = canonicalizeRepoPath(repoPath);
      if (typeof packId !== 'string' || !RE_SLUG.test(packId)) {
        throw new Error(`Invalid packId "${packId}"`);
      }
      return updateStore(canonicalRepo, (data) => {
        const key = makeBindingKey(canonicalRepo, packId);
        const existing = data.approvals[key];
        if (!existing) {
          return { revoked: false, entry: null };
        }
        const ts = nowFn().toISOString();
        const history = Array.isArray(existing.history) ? [...existing.history] : [];
        history.push({
          action: 'revoked',
          previous_digest: existing.digest,
          reason,
          timestamp: ts,
          by: revokedBy,
        });
        const updated = {
          ...existing,
          status: 'revoked',
          revoked_at: ts,
          revoke_reason: reason,
          history,
        };
        data.approvals[key] = updated;
        return { revoked: true, entry: structuredClone(updated) };
      });
    },

    /**
     * List trust store entries, optionally filtered by repository path.
     */
    list({ repoPath, includeRevoked = false } = {}) {
      checkLocation(repoPath ?? process.cwd());
      const data = readStoreFile(storePath);
      const filterRepo = repoPath ? canonicalizeRepoPath(repoPath) : null;
      return Object.values(data.approvals)
        .filter((entry) => {
          if (filterRepo && entry.repo_path !== filterRepo) return false;
          if (!includeRevoked && entry.status === 'revoked') return false;
          return true;
        })
        .sort((a, b) => {
          const r = a.repo_path.localeCompare(b.repo_path);
          if (r !== 0) return r;
          return a.pack_id.localeCompare(b.pack_id);
        })
        .map((entry) => structuredClone(entry));
    },
  };
}
