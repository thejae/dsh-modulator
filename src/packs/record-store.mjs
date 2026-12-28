// Local-only JSONL record store, retention pruning, explicit opt-in export with redaction,
// and data-flow disclosure (local storage vs model-provider inference) for Pi Modulator v2.
// Implements RecordSinkInterface (`write`, `readAll`) from `src/contracts/`.
// Pure Node >=22.19 ESM, zero external dependencies.

import { createHash } from 'node:crypto';
import {
  appendFileSync, closeSync, constants, existsSync, fchmodSync, fstatSync, openSync,
  readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { validateEvent, validateRecord } from '../contracts/index.mjs';
import { defaultStateDir } from './trust-store.mjs';
import {
  assertOutsideRepo, canonicalizeRepoPath, checkStoreFile, isPathInsideDir, withStoreLock, writeFileAtomic,
} from './local-files.mjs';
export { isPathInsideDir } from './local-files.mjs';

const RE_URL_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

/**
 * Default local retention policy bounds (explicit pruning only).
 */
export const DEFAULT_RETENTION_POLICY = Object.freeze({
  maxAgeDays: 30,
  maxRecords: 10000,
});

/**
 * The file next to the records of a session that names its checkout, so that `status` and
 * `summary --follow` can tell projects apart. The records have no field for it.
 */
export const projectFile = (recordsFile) => recordsFile.replace(/\.jsonl$/, '.project');

function noteProject(recordsFile, repoPath) {
  try {
    writeFileSync(projectFile(recordsFile), `${canonicalizeRepoPath(repoPath)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  } catch { /* Already noted. Without it, only the project of the session stays unknown. */ }
}

/**
 * Built-in secret and credential redaction patterns applied during minimization/export.
 */
export const DEFAULT_REDACTION_PATTERNS = Object.freeze([
  Object.freeze({
    label: 'pem_private_key',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  }),
  Object.freeze({
    label: 'openai_or_anthropic_api_key',
    regex: /\bsk-(?:ant-|proj-|or-v1-)?[A-Za-z0-9_-]{16,}\b/g,
  }),
  Object.freeze({
    label: 'github_token',
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  }),
  Object.freeze({
    label: 'gitlab_token',
    regex: /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
  }),
  Object.freeze({
    label: 'aws_access_key',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  }),
  Object.freeze({
    label: 'google_api_key',
    regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  }),
  Object.freeze({
    label: 'slack_token',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  }),
  Object.freeze({
    label: 'jwt_token',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  }),
  Object.freeze({
    label: 'auth_header_token',
    regex: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
  }),
  Object.freeze({
    label: 'url_credentials',
    regex: /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/g,
    replacement: '$1[REDACTED_CREDENTIALS]@',
  }),
  Object.freeze({
    label: 'secret_assignment',
    regex: /((?:\b|_)(?:password|passwd|secret|api[_-]?key|(?:access[_-]?|auth[_-]?|refresh[_-]?)?token|private[_-]?key)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|[^\s"',;}{]+)/gi,
    replacement: '$1[REDACTED]',
  }),
]);

/**
 * Default JSONL records directory inside the out-of-repo state directory.
 */
export function defaultRecordsDir(stateDir = defaultStateDir()) {
  return join(resolve(stateDir), 'records');
}

function compileExtraPatterns(extraPatterns = []) {
  const compiled = [];
  for (let i = 0; i < extraPatterns.length; i++) {
    const p = extraPatterns[i];
    if (p instanceof RegExp) {
      const flags = p.flags.includes('g') ? p.flags : `${p.flags}g`;
      compiled.push({ label: `custom_${i}`, regex: new RegExp(p.source, flags) });
    } else if (typeof p === 'string' && p.length > 0) {
      compiled.push({ label: `custom_${i}`, regex: new RegExp(p, 'g') });
    }
  }
  return compiled;
}

/**
 * Redact secrets and user-configured sensitive patterns from a text string.
 *
 * @param {string} text
 * @param {{ extraPatterns?: Array<string | RegExp>, replacement?: string }} [options]
 * @returns {{ text: string, redacted: boolean, matchCount: number, matchedLabels: string[] }}
 */
export function redactText(text, options = {}) {
  if (typeof text !== 'string') {
    return { text: '', redacted: false, matchCount: 0, matchedLabels: [] };
  }
  const replacement = typeof options.replacement === 'string' ? options.replacement : '[REDACTED]';
  const patterns = [...DEFAULT_REDACTION_PATTERNS, ...compileExtraPatterns(options.extraPatterns ?? [])];

  let out = text;
  let matchCount = 0;
  const matchedLabels = new Set();

  for (const pat of patterns) {
    pat.regex.lastIndex = 0;
    let foundInPattern = false;
    out = out.replace(pat.regex, (...args) => {
      matchCount++;
      foundInPattern = true;
      if (typeof pat.replacement === 'string') {
        // Support simple capture group templates.
        return pat.replacement.replace(/\$(\d+)/g, (_, idx) => args[Number(idx)] ?? '');
      }
      return replacement;
    });
    if (foundInPattern) matchedLabels.add(pat.label);
  }

  return {
    text: out,
    redacted: matchCount > 0,
    matchCount,
    matchedLabels: [...matchedLabels],
  };
}

const SENSITIVE_KEY = /(?:^|[_-])(?:password|passwd|secret|authorization|api[_-]?key|(?:access[_-]?|auth[_-]?|refresh[_-]?)?token|private[_-]?key)$/i;
const ID_FIELDS = new Set([
  'session_id', 'record_id', 'phase', 'start.parent_session_id', 'review_result.reviewer_session_id',
  'opportunity.rule_id', 'opportunity.pack_id', 'decision.superseded_by_rule_id',
  'decision.budget_slot_consumer_rule_id', 'decision.combined_with_rule_ids',
]);

function identifierDigest(value) {
  return createHash('sha256').update(value).digest('hex');
}

// Walk only free-text payloads. Keep contract enums, counters and digests intact.
function redactFields(object, keys, prefix, options, fieldsModified, labels) {
  if (!object) return;
  for (const key of keys) {
    const value = object[key];
    if (value == null) continue;
    const path = Array.isArray(object) ? `${prefix}[${key}]` : prefix ? `${prefix}.${key}` : key;
    if (SENSITIVE_KEY.test(key)) {
      object[key] = '[REDACTED]';
      fieldsModified.push(path);
      labels.add('credential_field');
    } else if (typeof value === 'string') {
      const result = redactText(value, options);
      if (!result.redacted) continue;
      // Stable aliases preserve joins across records without breaking slug constraints.
      object[key] = ID_FIELDS.has(Array.isArray(object) ? prefix : path)
        ? `redacted-${identifierDigest(value).slice(0, 32)}`
        : result.text.trim() ? result.text : '[REDACTED]';
      fieldsModified.push(path);
      result.matchedLabels.forEach((label) => labels.add(label));
    } else if (typeof value === 'object') {
      redactFields(value, Object.keys(value), path, options, fieldsModified, labels);
    }
  }
}

/**
 * Redact and minimize an InterventionRecord for privacy-safe export or storage.
 * Whenever redaction or content stripping prevents exact replay, explicitly marks:
 *   `trace.redacted = true` and `trace.replayable = false`.
 *
 * @param {import('../contracts/types.mjs').InterventionRecord} record
 * @param {{
 *   stripFileExcerpts?: boolean,
 *   minimize?: boolean,
 *   extraPatterns?: Array<string | RegExp>,
 *   forceRedactedMarker?: boolean,
 * }} [options]
 * @returns {{ record: import('../contracts/types.mjs').InterventionRecord, redacted: boolean, fieldsModified: string[], matchedLabels: string[] }}
 */
export function redactRecord(record, options = {}) {
  const clone = structuredClone(record);
  const stripFileExcerpts = options.stripFileExcerpts !== false;
  const minimize = options.minimize !== false;
  const fieldsModified = [];
  const matchedLabels = new Set();

  const redact = (object, keys, prefix) => redactFields(object, keys, prefix, options, fieldsModified, matchedLabels);
  if (typeof clone.delivery?.stored_artifact_path === 'string' && (stripFileExcerpts || minimize)) {
    clone.delivery.stored_artifact_path = null;
    fieldsModified.push('delivery.stored_artifact_path');
    matchedLabels.add('artifact_path_minimized');
  }
  const rewrite = clone.delivery?.input_rewrite;
  if (stripFileExcerpts && typeof rewrite?.summary === 'string') {
    rewrite.summary = '[REDACTED_INPUT_REWRITE]';
    fieldsModified.push('delivery.input_rewrite.summary');
    matchedLabels.add('input_rewrite_minimized');
  } else {
    redact(rewrite, ['summary'], 'delivery.input_rewrite');
  }
  redact(clone, ['session_id', 'record_id', 'phase']);
  redact(clone.delivery, ['failure_reason', 'stored_artifact_path'], 'delivery');
  redact(clone.response, ['detail'], 'response');
  redact(clone.opportunity, ['call_id', 'model', 'normalized_model', 'obligation_id', 'pack_id', 'rule_id'], 'opportunity');
  redact(clone.decision, ['superseded_by_rule_id', 'budget_slot_consumer_rule_id', 'combined_with_rule_ids'], 'decision');

  const wasRedacted =
    fieldsModified.length > 0 || options.forceRedactedMarker === true || clone.trace?.redacted === true;

  if (wasRedacted) {
    clone.trace.redacted = true;
    clone.trace.replayable = false;
    if (clone.trace.incomplete === true) {
      const reasons = new Set(clone.trace.incomplete_reasons ?? []);
      reasons.add('redacted');
      clone.trace.incomplete_reasons = [...reasons];
    }
  }

  const check = validateRecord(clone);
  if (!check.ok) {
    throw new Error(`Redacted record failed schema validation: ${check.errors.join('; ')}`);
  }

  return {
    record: clone,
    redacted: wasRedacted,
    fieldsModified,
    matchedLabels: [...matchedLabels],
  };
}

/**
 * Redact and minimize a ModulatorEvent (stripping secrets, raw file excerpts, and
 * tool inputs/outputs) and explicitly mark `event.redacted = true` when exact replay is prevented.
 */
export function redactEvent(event, options = {}) {
  const clone = structuredClone(event);
  const stripFileExcerpts = options.stripFileExcerpts !== false;
  const fieldsModified = [];
  const matchedLabels = new Set();

  const redact = (object, keys, prefix) => redactFields(object, keys, prefix, options, fieldsModified, matchedLabels);
  if (stripFileExcerpts && typeof clone.output_excerpt === 'string') {
    clone.output_excerpt = '[REDACTED_OUTPUT_EXCERPT]';
    fieldsModified.push('output_excerpt');
    matchedLabels.add('output_excerpt_stripped');
  } else {
    redact(clone, ['output_excerpt']);
  }
  redact(clone, ['session_id', 'phase', 'command', 'reason', 'input', 'path', 'tool', 'call_id', 'model', 'incomplete_reason']);
  redact(clone.start, ['task_id', 'parent_session_id'], 'start');
  const obs = clone.observations;
  redact(obs, ['facts', 'directory_listings', 'missing_observations'], 'observations');
  redact(obs?.git, ['branch', 'problems', 'changed_files', 'untracked_files'], 'observations.git');
  obs?.test_runs?.forEach((run, i) => {
    redact(run, ['command', 'target', 'failed_cases', 'passed_cases'], `observations.test_runs[${i}]`);
  });
  obs?.file_excerpts?.forEach((excerpt, i) => {
    const path = `observations.file_excerpts[${i}]`;
    redact(excerpt, ['path', 'parse_error'], path);
    if (stripFileExcerpts && typeof excerpt.content === 'string') {
      excerpt.content = '[REDACTED_FILE_EXCERPT]';
      excerpt.truncated = true;
      fieldsModified.push(`${path}.content`);
      matchedLabels.add('file_excerpt_stripped');
    } else {
      redact(excerpt, ['content'], path);
    }
  });
  redact(clone.review_result, ['summary', 'error', 'reviewer_session_id'], 'review_result');
  clone.review_result?.findings?.forEach((finding, i) => {
    redact(finding, ['id', 'summary', 'path'], `review_result.findings[${i}]`);
  });

  const wasRedacted = fieldsModified.length > 0 || clone.redacted === true;
  if (wasRedacted) {
    clone.redacted = true;
    if (!clone.incomplete_reason) {
      clone.incomplete_reason = 'redacted: sensitive content stripped; exact replay unavailable';
    }
  }

  const check = validateEvent(clone);
  if (!check.ok) {
    throw new Error(`Redacted event failed schema validation: ${check.errors.join('; ')}`);
  }

  return {
    event: clone,
    redacted: wasRedacted,
    replayable: !wasRedacted && !clone.incomplete_reason && !obs?.missing_observations?.length,
    fieldsModified,
    matchedLabels: [...matchedLabels],
  };
}

/**
 * Explicitly distinguish local record storage from model-provider inference disclosure
 * (Step 3 privacy boundary).
 */
export function describeDataFlow({
  localOnly = false,
  provider = null,
  model = null,
  mode = 'active',
  stateDir = defaultStateDir(),
  recordsDir = defaultRecordsDir(stateDir),
  repoPath = process.cwd(),
  includeFileExcerpts = true,
  includeReviewInputs = true,
  exportOptIn = false,
} = {}) {
  const remoteInferencePossible = !localOnly && mode === 'active';
  const disclosedItems = [];
  if (mode === 'active') {
    disclosedItems.push('selected rule messages (tell/refuse)');
    if (includeFileExcerpts) disclosedItems.push('bounded interpolated file excerpts & error snippets');
    if (includeReviewInputs) disclosedItems.push('isolated review inputs: attached spec, your messages in the session, the build report and the diff');
  }

  return {
    local_only: Boolean(localOnly),
    mode,
    local_storage: {
      state_dir: resolve(stateDir),
      records_dir: resolve(recordsDir),
      outside_repo_checkout: !isPathInsideDir(recordsDir, repoPath),
      format: 'jsonl',
      network_telemetry: false,
      automatic_upload: false,
      export_policy: exportOptIn ? 'explicit_opt_in_enabled' : 'disabled_until_explicit_opt_in',
    },
    model_provider_inference: {
      distinct_from_local_storage: true,
      provider: provider ?? (localOnly ? 'local-only (no external provider)' : 'configured-model-provider'),
      model: model ?? null,
      sends_to_configured_provider: remoteInferencePossible,
      content_reaching_provider: remoteInferencePossible ? disclosedItems : [],
      note: localOnly
        ? 'Local-only mode is enabled: records remain on disk and external provider/network export is disabled.'
        : mode === 'active'
          ? 'Local records stay on disk, but during active inference selected messages, bounded file excerpts, and review inputs can reach the configured model provider.'
          : `Mode "${mode}" injects zero bytes into model prompts; records are stored locally only.`,
    },
    redaction_and_replay: {
      sets_trace_redacted: true,
      sets_trace_replayable_false: true,
      disclosure:
        'Redacting secrets or stripping file excerpts sets trace.redacted = true and trace.replayable = false because exact deterministic replay is no longer possible.',
    },
  };
}

function safeSessionFileName(sessionId) {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(sessionId)) {
    throw new TypeError('Invalid sessionId');
  }
  // Avoid case folding, Windows device names and alternate data streams.
  // The marker cannot occur in a valid literal session ID.
  const encode = /[A-Z:]/.test(sessionId) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/.test(sessionId);
  return `${encode ? `~${identifierDigest(sessionId)}` : sessionId}.jsonl`;
}

function parseRecordTimestampMs(record, fallbackMs) {
  const ts = record?.trace?.timestamp;
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

/**
 * Create a local-only JSONL record store outside the repository checkout.
 * Implements `RecordSinkInterface` (`write`, `readAll`), plus explicit retention pruning,
 * explicit opt-in export with redaction/minimization, `localOnly` mode, and `describeDataFlow()`.
 *
 * @param {{
 *   stateDir?: string,
 *   recordsDir?: string,
 *   repoPath?: string | null,
 *   allowInsideRepo?: boolean,
 *   localOnly?: boolean,
 *   provider?: string | null,
 *   model?: string | null,
 *   mode?: 'active' | 'silent' | 'off',
 *   now?: () => Date,
 *   onWriteError?: (error: Error) => void,
 * }} [options] With `onWriteError`, the first failed write is reported there instead of thrown,
 *   and later writes are skipped. Invalid records still throw.
 */
export function createRecordStore(options = {}) {
  const stateDir = resolve(options.stateDir ?? defaultStateDir());
  const recordsDir = resolve(options.recordsDir ?? defaultRecordsDir(stateDir));
  const localOnly = Boolean(options.localOnly);
  const nowFn = typeof options.now === 'function' ? options.now : () => new Date();

  const repoPath = options.repoPath ?? process.cwd();
  function checkLocation() {
    if (options.allowInsideRepo !== true) assertOutsideRepo(recordsDir, repoPath);
  }
  checkLocation();
  let writesStopped = false;

  function mutate(operation) {
    checkLocation();
    return withStoreLock(join(recordsDir, '.write.lock'), operation);
  }

  function listSessionFiles() {
    if (!existsSync(recordsDir)) return [];
    return readdirSync(recordsDir)
      .filter((f) => f.endsWith('.jsonl'))
      .sort()
      .map((f) => join(recordsDir, f));
  }

  function readEntriesWithMeta(sessionId = null) {
    checkLocation();
    const files = sessionId === null ? listSessionFiles() : [join(recordsDir, safeSessionFileName(sessionId))];

    // Snapshots replace earlier versions within the same session only.
    const byId = new Map();
    let seqOrder = 0;

    for (const file of files) {
      const stat = checkStoreFile(file);
      if (!stat) continue;
      const raw = readFileSync(file, 'utf8');
      for (const [index, line] of raw.split('\n').entries()) {
        if (!line.trim()) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          throw new Error(`Invalid JSON at ${file} line ${index + 1}`);
        }
        if (!validateRecord(parsed).ok || safeSessionFileName(parsed.session_id) !== basename(file) ||
            (sessionId !== null && parsed.session_id !== sessionId)) {
          throw new Error(`Invalid record or session mismatch at ${file} line ${index + 1}`);
        }
        byId.set(`${parsed.session_id}\0${parsed.record_id}`, {
          record: parsed,
          file,
          timestampMs: parseRecordTimestampMs(parsed, stat.mtimeMs),
          order: ++seqOrder,
        });
      }
    }

    return [...byId.values()];
  }

  return {
    stateDir,
    recordsDir,
    localOnly,

    /**
     * Validate and append an InterventionRecord snapshot to local JSONL storage.
     * Implements `RecordSinkInterface.write`.
     */
    write(record) {
      const check = validateRecord(record);
      if (!check.ok) {
        throw new Error(`Refused invalid record:\n- ${check.errors.join('\n- ')}`);
      }
      // Keep the retention clock independent of later appends and compaction.
      const snapshot = record.trace.timestamp ? record : {
        ...record, trace: { ...record.trace, timestamp: nowFn().toISOString() },
      };
      const target = join(recordsDir, safeSessionFileName(record.session_id));
      const line = `${JSON.stringify(snapshot)}\n`;
      if (writesStopped) return;
      try {
        mutate(() => {
          checkStoreFile(target);
          // Before the record, so that whoever reads the record also finds its project.
          if (options.repoPath) noteProject(target, options.repoPath);
          const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);
          const fd = openSync(target, flags, 0o600);
          try {
            const stat = fstatSync(fd);
            if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Unsafe record file at ${target}`);
            if (stat.mode & 0o077) fchmodSync(fd, 0o600);
            appendFileSync(fd, line);
          } finally {
            closeSync(fd);
          }
        });
      } catch (err) {
        if (!options.onWriteError) throw err;
        writesStopped = true;
        options.onWriteError(err);
      }
    },

    /**
     * Read the latest snapshot of each record in each session.
     * Implements `RecordSinkInterface.readAll`.
     */
    readAll(filter = {}) {
      const sessionId = filter?.sessionId ?? null;
      return readEntriesWithMeta(sessionId).map((e) => structuredClone(e.record));
    },

    /**
     * Read records for a single session.
     */
    readSession(sessionId) {
      if (typeof sessionId !== 'string' || !sessionId) {
        throw new TypeError('sessionId must be a non-empty string');
      }
      return readEntriesWithMeta(sessionId).map((e) => structuredClone(e.record));
    },

    /**
     * List stored session IDs.
     */
    listSessions() {
      const ids = new Set();
      for (const entry of readEntriesWithMeta()) {
        ids.add(entry.record.session_id);
      }
      return [...ids].sort();
    },

    /**
     * Explicitly prune stored JSONL records by age (`maxAgeDays`) and/or total count (`maxRecords`).
     */
    prune({
      maxAgeDays = null,
      maxRecords = null,
      now = nowFn,
    } = {}) {
      if (maxAgeDays === null && maxRecords === null) {
        throw new Error('Explicit retention pruning requires maxAgeDays and/or maxRecords');
      }
      if (maxAgeDays !== null && (typeof maxAgeDays !== 'number' || !Number.isFinite(maxAgeDays) || maxAgeDays < 0)) {
        throw new RangeError('maxAgeDays must be a non-negative finite number');
      }
      if (maxRecords !== null && (!Number.isSafeInteger(maxRecords) || maxRecords < 0)) {
        throw new RangeError('maxRecords must be a non-negative integer');
      }

      const currentMs = (typeof now === 'function' ? now() : now).getTime();
      const cutoffMs = maxAgeDays !== null ? currentMs - maxAgeDays * 86_400_000 : null;
      const cutoffTimestamp = cutoffMs !== null ? new Date(cutoffMs).toISOString() : null;
      return mutate(() => {
        const entries = readEntriesWithMeta();

        const removedIds = [];
        let surviving = [];

        for (const entry of entries) {
          if (cutoffMs !== null && entry.timestampMs < cutoffMs) {
            removedIds.push(entry.record.record_id);
          } else {
            surviving.push(entry);
          }
        }

        if (maxRecords !== null && surviving.length > maxRecords) {
          // Keep newest records by timestampMs (tie-break by latest insertion order)
          surviving.sort((a, b) => {
            const tDiff = b.timestampMs - a.timestampMs;
            if (tDiff !== 0) return tDiff;
            return b.order - a.order;
          });
          const kept = surviving.slice(0, maxRecords);
          const dropped = surviving.slice(maxRecords);
          for (const d of dropped) {
            removedIds.push(d.record.record_id);
          }
          // Restore deterministic chronological / insertion order
          surviving = kept.sort((a, b) => a.order - b.order);
        }

        // Rewrite affected session files atomically and remove emptied files
        const byFile = new Map();
        for (const { file } of entries) byFile.set(file, []);
        for (const { file, record, timestampMs } of surviving) {
          // Preserve the original fallback for older, timestamp-free logs.
          record.trace.timestamp ??= new Date(timestampMs).toISOString();
          byFile.get(file).push(record);
        }

        for (const [file, recs] of byFile.entries()) {
          if (recs.length === 0) {
            if (existsSync(file)) unlinkSync(file);
            rmSync(projectFile(file), { force: true });
          } else {
            const content = recs.map((r) => JSON.stringify(r)).join('\n') + '\n';
            writeFileAtomic(file, content);
          }
        }

        return {
          removed_count: removedIds.length,
          retained_count: surviving.length,
          removed_record_ids: removedIds,
          cutoff_timestamp: cutoffTimestamp,
        };
      });
    },

    /**
     * Explicitly opt-in to exporting records to a local file (or returning minimized export data)
     * with secret redaction and content minimization.
     *
     * Fails closed unless `optIn === true`. Never performs network uploads.
     * Explicitly sets `trace.redacted = true` and `trace.replayable = false` when redaction
     * prevents exact replay.
     */
    exportRecords({
      optIn = false,
      outputPath = null,
      sessionId = null,
      redact = true,
      stripFileExcerpts = true,
      minimize = true,
      extraPatterns = [],
      format = 'jsonl',
    } = {}) {
      if (optIn !== true) {
        throw new Error(
          'Record export requires explicit opt-in (`optIn: true`). Records remain local-only by default.',
        );
      }

      if (outputPath !== null) {
        if (typeof outputPath !== 'string' || !outputPath.trim()) {
          throw new TypeError('outputPath must be a non-empty local file path');
        }
        if (RE_URL_SCHEME.test(outputPath.trim())) {
          throw new Error('Remote URL exports are forbidden; exportRecords writes to local files only.');
        }
        if (isPathInsideDir(outputPath, recordsDir)) {
          throw new Error('Export outside the live records directory to avoid overwriting session data.');
        }
        checkStoreFile(outputPath);
      }

      const rawRecords = readEntriesWithMeta(sessionId).map((e) => e.record);
      const exported = [];
      let redactedCount = 0;
      const allLabels = new Set();

      for (const rec of rawRecords) {
        if (redact) {
          const res = redactRecord(rec, {
            stripFileExcerpts,
            minimize,
            extraPatterns,
            forceRedactedMarker: true,
          });
          if (res.redacted) redactedCount++;
          res.matchedLabels.forEach((l) => allLabels.add(l));
          exported.push(res.record);
        } else {
          exported.push(structuredClone(rec));
        }
      }

      const anyNonReplayable = exported.some((r) => r.trace.replayable === false);
      const manifest = {
        exported_at: nowFn().toISOString(),
        local_only: localOnly,
        opt_in: true,
        redacted: Boolean(redact),
        redacted_record_count: redactedCount,
        record_count: exported.length,
        replayable: !anyNonReplayable,
        replay_disclosure: anyNonReplayable
          ? 'Redaction/minimization prevented exact deterministic replay (trace.redacted = true, trace.replayable = false).'
          : 'Unredacted local export; exact replay requires matching captured event observations.',
        matched_redaction_labels: [...allLabels].sort(),
        output_path: outputPath ? resolve(outputPath) : null,
      };

      if (outputPath) {
        const absOut = resolve(outputPath);
        if (format === 'json') {
          writeFileAtomic(absOut, `${JSON.stringify({ manifest, records: exported }, null, 2)}\n`);
        } else {
          const body = exported.map((r) => JSON.stringify(r)).join('\n') + (exported.length ? '\n' : '');
          writeFileAtomic(absOut, body);
        }
      }

      return {
        manifest,
        records: exported,
      };
    },

    /**
     * Describe the privacy/data-flow boundary for this store, explicitly separating
     * local storage from model-provider inference disclosure.
     */
    describeDataFlow(overrides = {}) {
      return describeDataFlow({
        localOnly,
        provider: options.provider ?? null,
        model: options.model ?? null,
        mode: options.mode ?? 'active',
        stateDir,
        recordsDir,
        repoPath,
        ...overrides,
      });
    },
  };
}
