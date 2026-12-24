// Local Distillation Failure Miner for Pi Modulator v2 (Plan Step 6).
// Ingests local Pi `--mode json` JSONL transcripts, v2 ModulatorEvent streams, and
// v2 InterventionRecord streams, then clusters recurring failures and misses by
// detector / tool / path pattern with concrete, bounded evidence citations.
// Pure Node >=22.19 ESM, zero external dependencies, deterministic output.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import {
  SCHEMA_VERSIONS,
  globMatch,
  validateEvent,
  validateRecord,
} from '../contracts/index.mjs';
import { createDetectorStateView, createSessionState, updateSessionFromEvent } from '../core/state.mjs';
import { hasMissingObservation, isCancelledOrTimedOut, TS_INPUT_GLOBS, ELIXIR_INPUT_GLOBS } from '../detectors/helpers.mjs';
import { redactText } from '../packs/record-store.mjs';
import { createDefaultRegistry } from '../detectors/index.mjs';
import { latestRecords } from '../eval/records.mjs';
import { importPiJsonl } from '../replay/index.mjs';

const MAX_EXCERPT_CHARS = 400;

/**
 * Detectors whose matches signal a concrete failure, regression, or habit miss
 * suitable for local distillation clustering.
 */
export const FAILURE_SIGNAL_DETECTORS = Object.freeze([
  'path_not_found',
  'edit_did_not_match',
  'file_incomplete',
  'shell_rewrote_source',
  'single_call_streak',
  'single_lookup_streak',
  'long_shell_output',
  'output_over',
  'tests_regressed_twice',
  'diff_unclean',
  'tests_passed_diff_unread',
  'node_esm_ts_import_error',
  'broad_traversal_blocked',
  'nothing_executed',
  'blocking_findings_over',
  'only_test_findings',
  'defect_marked_advisory',
  'budget_ahead_of_progress',
]);

/**
 * Recommended expectation detector and response window for known trigger detectors.
 */
export const DETECTOR_EXPECTATION_HINTS = Object.freeze({
  path_not_found: Object.freeze({ expect_detector: 'path_found', within_turns: 3 }),
  edit_did_not_match: Object.freeze({ expect_detector: 'edit_succeeded', within_turns: 3 }),
  file_incomplete: Object.freeze({ expect_detector: 'file_parses', within_turns: 3 }),
  shell_rewrote_source: Object.freeze({ expect_detector: 'native_edit', within_turns: 5 }),
  single_call_streak: Object.freeze({ expect_detector: 'batched_turn', within_turns: 3 }),
  single_lookup_streak: Object.freeze({ expect_detector: 'batched_turn', within_turns: 3 }),
  tests_regressed_twice: Object.freeze({ expect_detector: 'tests_green', within_turns: 10 }),
  diff_unclean: Object.freeze({ expect_detector: 'diff_clean', within_turns: 5 }),
  tests_passed_diff_unread: Object.freeze({ expect_detector: 'diff_read', within_turns: 5 }),
  node_esm_ts_import_error: Object.freeze({ expect_detector: 'esm_import_fixed_cleanly', within_turns: 4 }),
  nothing_executed: Object.freeze({ expect_detector: 'executed', within_turns: 10 }),
  blocking_findings_over: Object.freeze({ expect_detector: 'findings_reassessed', within_turns: 5 }),
  only_test_findings: Object.freeze({ expect_detector: 'verdict_resubmitted', within_turns: 5 }),
  defect_marked_advisory: Object.freeze({ expect_detector: 'verdict_resubmitted', within_turns: 5 }),
  edit_applied: Object.freeze({ expect_detector: 'rollback_verified', within_turns: 10 }),
  ts_source_edited: Object.freeze({ expect_detector: 'ts_typecheck_passed_for_head', within_turns: 10 }),
  elixir_source_edited: Object.freeze({ expect_detector: 'elixir_compile_or_test_passed_for_head', within_turns: 10 }),
});

/**
 * Unverified change checks evaluated when a build session attempts/accepts finish
 * after editing sensitive files without running the corresponding trusted verifier.
 */
const UNVERIFIED_CHANGE_PATTERNS = Object.freeze([
  Object.freeze({
    id: 'unverified-migration-rollback',
    trigger_detector: 'edit_applied',
    expect_detector: 'rollback_verified',
    path_globs: ['db/migrations/**', '**/migrations/**'],
    required_observations: ['test_runs', 'git', 'git_state', 'rollback'],
    within_turns: 10,
    summary: 'Migration files edited without a verified rollback check before finish',
  }),
  Object.freeze({
    id: 'unverified-ts-typecheck',
    trigger_detector: 'ts_source_edited',
    expect_detector: 'ts_typecheck_passed_for_head',
    path_globs: TS_INPUT_GLOBS,
    required_observations: ['test_runs', 'git', 'git_state', 'ts_typecheck', 'ts_input_digest'],
    within_turns: 10,
    summary: 'TypeScript source or tsconfig edited without a head-verified typecheck before finish',
  }),
  Object.freeze({
    id: 'unverified-elixir-check',
    trigger_detector: 'elixir_source_edited',
    expect_detector: 'elixir_compile_or_test_passed_for_head',
    path_globs: ELIXIR_INPUT_GLOBS,
    required_observations: ['test_runs', 'git', 'git_state', 'elixir_check', 'elixir_input_digest'],
    within_turns: 10,
    summary: 'Elixir source or Mix config edited without a head-verified compile/test check before finish',
  }),
]);

function isPlainObject(val) {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function normalizePath(raw) {
  if (typeof raw !== 'string') return '';
  let p = raw.replace(/\\/g, '/').trim();
  while (p.startsWith('./')) p = p.slice(2);
  return p;
}

function boundExcerpt(raw, maxChars = MAX_EXCERPT_CHARS) {
  const cleaned = redactText(String(raw ?? '')).text.replace(/\0/g, '').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 14))}... [truncated]`;
}

function slugify(raw, maxLen = 32) {
  const cleaned = String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (cleaned || 'failure').slice(0, maxLen).replace(/-+$/, '') || 'failure';
}

/**
 * Normalize an error message into a stable, repo-agnostic signature for clustering.
 */
export function normalizeErrorSignature(text, tool = null) {
  const raw = redactText(String(text ?? '')).text.trim();
  if (!raw) return tool ? `${tool}_error` : 'tool_error';

  // Pick the most informative error line if multiline.
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const errorLine =
    lines.find((l) => /(?:error|err_|ts\d{4}|enoent|eacces|failed|exception|did not match|cannot find)/i.test(l)) ??
    lines[0] ??
    raw;

  let norm = errorLine
    // Strip absolute POSIX and Windows paths
    .replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, '<path>')
    .replace(/[A-Za-z]:\\[^\s'"]+/g, '<path>')
    // Strip relative file paths with line:col
    .replace(/\b[A-Za-z0-9_./-]+\.[A-Za-z0-9]+(?::\d+(?::\d+)?)?/g, '<file>')
    // Strip UUIDs, commit SHAs, and long hex tokens
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b(?:sha256:)?[0-9a-f]{7,64}\b/gi, '<hex>')
    // Strip quoted identifiers or dynamic values
    .replace(/(['"`])[^'"`]{1,80}\1/g, '<val>')
    // Strip numbers
    .replace(/\b\d+\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  if (norm.length > 96) norm = norm.slice(0, 96).trim();
  return norm || (tool ? `${tool}_error` : 'tool_error');
}

/**
 * Generalize concrete sample paths into a portable glob pattern suitable for a rule's `when.path`.
 * Avoids returning a single literal ticket/file path.
 */
export function derivePathPattern(paths) {
  const normalized = [...new Set((paths ?? []).map(normalizePath).filter(Boolean))].sort();
  if (normalized.length === 0) return null;

  const splitParts = normalized.map((p) => p.split('/'));
  const extensions = new Set(
    normalized.map((p) => {
      const base = p.split('/').at(-1) ?? '';
      const dot = base.lastIndexOf('.');
      return dot > 0 ? base.slice(dot) : '';
    }),
  );
  const commonExt = extensions.size === 1 ? [...extensions][0] : '';

  // Compute common directory prefix (excluding the filename segment).
  const dirParts = splitParts.map((parts) => parts.slice(0, -1));
  const minDirLen = Math.min(...dirParts.map((d) => d.length));
  const commonDir = [];
  for (let i = 0; i < minDirLen; i += 1) {
    const seg = dirParts[0][i];
    if (dirParts.every((d) => d[i] === seg)) {
      commonDir.push(seg);
    } else {
      break;
    }
  }

  // Only reuse a repository-relative directory. Drive letters survive slash normalization.
  if (commonDir.length && !/^(?:[A-Za-z]:|\/|~\/)/.test(normalized[0]) && !commonDir.includes('..')) {
    const prefix = commonDir.join('/');
    return commonExt ? `${prefix}/**/*${commonExt}` : `${prefix}/**`;
  }

  if (commonExt) {
    return `**/*${commonExt}`;
  }

  return null;
}

function parseJsonOrJsonl(rawText) {
  const trimmed = rawText.trim();
  if (!trimmed) return { items: [], malformedLines: 0 };

  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) {
      throw new TypeError('Expected JSON array');
    }
    return { items: parsed, malformedLines: 0 };
  }

  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed)) {
        // Unwrap envelope files shaped like { events: [...], records: [...] }
        if (!parsed.schema_version && (Array.isArray(parsed.events) || Array.isArray(parsed.records))) {
          const items = [
            ...(Array.isArray(parsed.events) ? parsed.events : []),
            ...(Array.isArray(parsed.records) ? parsed.records : []),
          ];
          return { items, malformedLines: 0 };
        }
        return { items: [parsed], malformedLines: 0 };
      }
    } catch {
      // Multi-line JSONL falls through to line-by-line parsing below.
    }
  }

  const items = [];
  let malformedLines = 0;
  for (const line of rawText.split('\n')) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object') items.push(obj);
    } catch {
      malformedLines += 1;
    }
  }
  return { items, malformedLines };
}

function classifyParsedItems(items) {
  const events = [];
  const records = [];
  const piItems = [];

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.schema_version === SCHEMA_VERSIONS.EVENT) {
      events.push(item);
    } else if (item.schema_version === SCHEMA_VERSIONS.RECORD) {
      records.push(item);
    } else {
      piItems.push(item);
    }
  }
  return { events, records, piItems };
}

/**
 * Ingest heterogeneous local transcripts (Pi JSONL, v2 Events, v2 Records, or file descriptors)
 * into normalized, validated v2 events + v2 records with source provenance.
 *
 * @param {Array<string | object | Array<object>>} sources
 * @param {{
 *   validateEvents?: boolean,
 *   validateRecords?: boolean,
 *   defaultModel?: string,
 *   defaultRole?: 'chat' | 'build' | 'review',
 * }} [options]
 */
export function ingestTranscripts(sources, options = {}) {
  const sourceList = Array.isArray(sources) ? sources : [sources];
  const validateEventsFlag = options.validateEvents !== false;
  const validateRecordsFlag = options.validateRecords !== false;

  const events = [];
  const records = [];
  const warnings = [];
  const sourceSummaries = [];

  for (let idx = 0; idx < sourceList.length; idx += 1) {
    const src = sourceList[idx];
    if (src == null) continue;

    let label = `source-${idx + 1}`;
    let explicitFormat = null;
    let sessionIdHint = null;
    let taskIdHint = null;
    let modelHint = options.defaultModel;
    let roleHint = options.defaultRole;
    let rawEvents = [];
    let rawRecords = [];
    let rawPiItems = [];
    let rawText = null;
    let malformedLines = 0;

    if (typeof src === 'string') {
      rawText = src;
    } else if (Array.isArray(src)) {
      const split = classifyParsedItems(src);
      rawEvents = split.events;
      rawRecords = split.records;
      rawPiItems = split.piItems;
    } else if (isPlainObject(src)) {
      if (src.schema_version === SCHEMA_VERSIONS.EVENT) {
        rawEvents = [src];
      } else if (src.schema_version === SCHEMA_VERSIONS.RECORD) {
        rawRecords = [src];
      } else {
        label = String(src.label ?? (src.path ? basename(src.path) : label));
        explicitFormat = src.format ?? null;
        sessionIdHint = src.sessionId ?? src.session_id ?? null;
        taskIdHint = src.taskId ?? src.task_id ?? null;
        modelHint = src.model ?? modelHint;
        roleHint = src.role ?? roleHint;

        if (Array.isArray(src.events)) rawEvents.push(...src.events);
        if (Array.isArray(src.records)) rawRecords.push(...src.records);
        if (typeof src.jsonl === 'string') {
          rawText = src.jsonl;
        } else if (typeof src.content === 'string') {
          rawText = src.content;
        } else if (typeof src.path === 'string' && rawEvents.length === 0 && rawRecords.length === 0) {
          rawText = readFileSync(src.path, 'utf8');
        }
      }
    } else {
      throw new TypeError(`ingestTranscripts: unsupported source at index ${idx}`);
    }

    if (rawText !== null) {
      if (explicitFormat === 'pi_jsonl') {
        const imported = importPiJsonl(rawText, {
          sessionId: sessionIdHint ?? `pi-${slugify(label, 24)}-${idx + 1}`,
          taskId: taskIdHint,
          model: modelHint,
          role: roleHint,
        });
        for (const ev of imported.events) {
          events.push({ event: ev, source_format: 'pi_jsonl', source_label: label });
        }
        warnings.push(...imported.warnings);
        sourceSummaries.push({
          label,
          format: 'pi_jsonl',
          events_count: imported.events.length,
          records_count: 0,
          warnings: imported.warnings.length,
        });
        continue;
      }

      const parsed = parseJsonOrJsonl(rawText);
      malformedLines += parsed.malformedLines;
      if (malformedLines > 0) {
        warnings.push(`${label}: skipped ${malformedLines} malformed JSONL line(s)`);
      }
      const split = classifyParsedItems(parsed.items);
      rawEvents.push(...split.events);
      rawRecords.push(...split.records);
      rawPiItems.push(...split.piItems);
    }

    let addedEvents = 0;
    let addedRecords = 0;

    for (let i = 0; i < rawEvents.length; i += 1) {
      const ev = rawEvents[i];
      if (validateEventsFlag) {
        const check = validateEvent(ev);
        if (!check.ok) {
          throw new Error(`ingestTranscripts(${label}): invalid v2 event at index ${i}:\n- ${check.errors.join('\n- ')}`);
        }
      }
      events.push({ event: structuredClone(ev), source_format: 'v2_event', source_label: label });
      addedEvents += 1;
    }

    for (let i = 0; i < rawRecords.length; i += 1) {
      const rec = rawRecords[i];
      if (validateRecordsFlag) {
        const check = validateRecord(rec);
        if (!check.ok) {
          throw new Error(`ingestTranscripts(${label}): invalid v2 record at index ${i}:\n- ${check.errors.join('\n- ')}`);
        }
      }
      records.push({ record: structuredClone(rec), source_format: 'v2_record', source_label: label });
      addedRecords += 1;
    }

    if (rawPiItems.length > 0) {
      const imported = importPiJsonl(rawPiItems, {
        sessionId: sessionIdHint ?? `pi-${slugify(label, 24)}-${idx + 1}`,
        taskId: taskIdHint,
        model: modelHint,
        role: roleHint,
      });
      for (const ev of imported.events) {
        events.push({ event: ev, source_format: 'pi_jsonl', source_label: label });
        addedEvents += 1;
      }
      warnings.push(...imported.warnings);
    }

    const format =
      addedEvents > 0 && addedRecords > 0
        ? 'mixed'
        : rawPiItems.length > 0 && addedRecords === 0
          ? 'pi_jsonl'
          : addedRecords > 0
            ? 'v2_record'
            : 'v2_event';

    sourceSummaries.push({
      label,
      format,
      events_count: addedEvents,
      records_count: addedRecords,
      malformed_lines: malformedLines,
    });
  }

  return {
    events,
    records,
    sources: sourceSummaries,
    warnings,
  };
}

function hasTraceGap(event) {
  return isCancelledOrTimedOut(event) || event.redacted || event.incomplete_reason || event.truncated;
}

function makeClusterId(clusterKey, labelSlug) {
  const hash = createHash('sha256').update(clusterKey, 'utf8').digest('hex').slice(0, 8);
  return `cluster-${slugify(labelSlug, 28)}-${hash}`;
}

function pathBucketForCitation(path) {
  const norm = normalizePath(path);
  if (!norm) return '*';
  const parts = norm.split('/');
  const base = parts.at(-1) ?? '';
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot) : '';
  if (parts.length >= 2) {
    return `${parts.slice(0, Math.min(2, parts.length - 1)).join('/')}${ext ? `/*${ext}` : '/*'}`;
  }
  return ext ? `*${ext}` : '*';
}

function buildExcerptForEvent(event) {
  if (event.output_excerpt) return boundExcerpt(event.output_excerpt);
  if (event.observations?.git?.problems?.length) {
    return boundExcerpt(`git hygiene problems: ${event.observations.git.problems.join('; ')}`);
  }
  if (event.review_result?.findings?.length) {
    const blocking = event.review_result.findings.filter((f) => f.severity === 'blocking');
    const sample = blocking.length ? blocking : event.review_result.findings;
    return boundExcerpt(sample.map((f) => `[${f.severity}] ${f.summary}`).join(' | '));
  }
  if (event.reason) return boundExcerpt(event.reason);
  if (event.command) return boundExcerpt(`${event.tool} command at turn ${event.turn}`);
  if (event.path) return boundExcerpt(`${event.tool}: ${event.path}`);
  return boundExcerpt(`${event.type} (${event.role}, turn ${event.turn})`);
}

/**
 * Mine recurring failures and rule misses from local Pi JSONL, v2 Events, and/or v2 Records.
 *
 * @param {Array<string | object | Array<object>>} sources
 * @param {{
 *   registry?: import('../contracts/types.mjs').RegistryInterface,
 *   minOccurrences?: number,
 *   minSessions?: number,
 *   maxCitationsPerCluster?: number,
 *   includeLatePasses?: boolean,
 *   includeSingletons?: boolean,
 *   validateEvents?: boolean,
 *   validateRecords?: boolean,
 *   defaultModel?: string,
 *   defaultRole?: 'chat' | 'build' | 'review',
 *   signalDetectors?: string[],
 * }} [options]
 */
export function mineFailures(sources, options = {}) {
  const registry = options.registry ?? createDefaultRegistry();
  const minOccurrences = options.includeSingletons
    ? 1
    : Number.isSafeInteger(options.minOccurrences) && options.minOccurrences >= 1
      ? options.minOccurrences
      : 2;
  const minSessions = Number.isSafeInteger(options.minSessions) && options.minSessions >= 1
    ? options.minSessions
    : 1;
  const maxCitationsPerCluster = Number.isSafeInteger(options.maxCitationsPerCluster) && options.maxCitationsPerCluster >= 1
    ? options.maxCitationsPerCluster
    : 10;
  const includeLatePasses = options.includeLatePasses === true;
  const signalDetectorNames = Array.isArray(options.signalDetectors)
    ? options.signalDetectors
    : FAILURE_SIGNAL_DETECTORS;

  const ingested = ingestTranscripts(sources, options);
  const allSessions = new Set();
  const eventsBySession = new Map();
  const eventBySessionSeq = new Map();

  for (const item of ingested.events) {
    const ev = item.event;
    allSessions.add(ev.session_id);
    let list = eventsBySession.get(ev.session_id);
    if (!list) {
      list = [];
      eventsBySession.set(ev.session_id, list);
    }
    list.push(item);
    eventBySessionSeq.set(`${ev.session_id}#${ev.seq}`, item);
  }

  for (const list of eventsBySession.values()) {
    list.sort((a, b) => a.event.seq - b.event.seq);
  }

  const rawSignals = [];

  // 1. Mine misses, delivery failures, and repeated refusals from v2 InterventionRecords.
  const dedupedRecords = latestRecords(ingested.records.map((r) => r.record));
  const recordSourceById = new Map();
  for (const item of ingested.records) {
    const key = `${item.record.session_id}#${item.record.record_id}`;
    recordSourceById.set(key, item.source_label);
  }

  for (const rec of dedupedRecords) {
    allSessions.add(rec.session_id);
    const rStatus = rec.response?.status;
    const dStatus = rec.delivery?.status;
    const isMiss = rStatus === 'miss';
    const isLate = includeLatePasses && rStatus === 'late_pass';
    const isDeliveryFail = dStatus === 'failed';
    if (!isMiss && !isLate && !isDeliveryFail) continue;

    const matchedEvItem = eventBySessionSeq.get(`${rec.session_id}#${rec.opportunity.seq}`) ?? null;
    const ev = matchedEvItem?.event ?? null;
    if (!isDeliveryFail && (rec.trace?.incomplete || rec.trace?.redacted || rec.trace?.replayable === false ||
        (ev && (hasTraceGap(ev) || hasMissingObservation(ev))))) continue;
    const kind = isDeliveryFail ? 'delivery_failure' : isLate ? 'record_late_pass' : 'record_miss';
    const tool = ev?.tool ?? null;
    const path = ev?.path ?? null;

    rawSignals.push({
      kind,
      cluster_discriminator: `${kind}:${rec.opportunity.rule_id}:${tool ?? '*'}:${pathBucketForCitation(path)}`,
      label_slug: rec.opportunity.rule_id,
      detector: null,
      expect_detector: null,
      within_turns: rec.response?.expected_within_turns ?? null,
      rule_id: rec.opportunity.rule_id,
      event_type: rec.opportunity.event_type,
      role: rec.role,
      tool,
      path,
      error_signature: isDeliveryFail
        ? normalizeErrorSignature(rec.delivery.failure_reason ?? 'delivery_failed', tool)
        : `rule_${rStatus}:${rec.opportunity.rule_id}`,
      summary: isDeliveryFail
        ? `Rule "${rec.opportunity.rule_id}" failed delivery (${rec.delivery.failure_reason ?? 'unknown reason'})`
        : `Rule "${rec.opportunity.rule_id}" recorded "${rStatus}" after ${rec.opportunity.event_type} opportunity`,
      citation: {
        source_format: 'v2_record',
        source_label: recordSourceById.get(`${rec.session_id}#${rec.record_id}`) ?? null,
        session_id: rec.session_id,
        task_id: null,
        phase: rec.phase,
        role: rec.role,
        turn: rec.opportunity.turn,
        seq: rec.opportunity.seq,
        call_id: rec.opportunity.call_id ?? null,
        event_type: rec.opportunity.event_type,
        tool,
        path,
        command: ev?.command ?? null,
        detector: null,
        rule_id: rec.opportunity.rule_id,
        record_id: rec.record_id,
        response_status: rStatus ?? null,
        excerpt: boundExcerpt(
          rec.response?.detail ??
            rec.delivery?.failure_reason ??
            (ev ? buildExcerptForEvent(ev) : `${rec.opportunity.rule_id}: ${rStatus}`),
        ),
      },
    });
  }

  // 2. Mine detector signals, unverified change gaps, and raw tool/review failures from v2 Events.
  for (const sessionId of [...eventsBySession.keys()].sort()) {
    const items = eventsBySession.get(sessionId);
    const state = createSessionState(sessionId);
    let taskId = null;

    // Track unverified edit patterns per session.
    const unverifiedEdits = new Map();

    for (const item of items) {
      const ev = item.event;
      if (ev.type === 'start' && ev.start?.task_id) {
        taskId = ev.start.task_id;
      }

      updateSessionFromEvent(state, ev);
      const stateView = createDetectorStateView(state, ev);
      let matchedAnyDetector = false;

      // 2a. Check registered failure-signal detectors.
      for (const detName of signalDetectorNames) {
        const det = registry.getDetector(detName);
        if (!det || typeof det.run !== 'function') continue;
        if (Array.isArray(det.events) && !det.events.includes(ev.type)) continue;

        let out;
        try {
          out = det.run(ev, stateView, undefined);
        } catch {
          continue;
        }
        const matched = out === true || (out && typeof out === 'object' && out.matched === true);
        if (!matched) continue;

        matchedAnyDetector = true;
        const hint = DETECTOR_EXPECTATION_HINTS[detName] ?? null;
        const pathBucket = pathBucketForCitation(ev.path);
        rawSignals.push({
          kind: 'detector_failure',
          cluster_discriminator: `detector:${detName}:${ev.role}:${ev.tool ?? '*'}:${pathBucket}`,
          label_slug: detName,
          detector: detName,
          expect_detector: hint?.expect_detector ?? null,
          within_turns: hint?.within_turns ?? null,
          rule_id: null,
          event_type: ev.type,
          role: ev.role,
          tool: ev.tool ?? null,
          path: ev.path ?? null,
          error_signature: detName,
          summary: det.description || `Recurring match for detector "${detName}"`,
          citation: {
            source_format: item.source_format,
            source_label: item.source_label,
            session_id: sessionId,
            task_id: taskId,
            phase: ev.phase,
            role: ev.role,
            turn: ev.turn,
            seq: ev.seq,
            call_id: ev.call_id ?? null,
            event_type: ev.type,
            tool: ev.tool ?? null,
            path: ev.path ?? null,
            command: ev.command ?? null,
            detector: detName,
            rule_id: null,
            record_id: null,
            response_status: null,
            excerpt: buildExcerptForEvent(ev),
          },
        });
      }

      // Migration checks are file-specific. Compiler checks cover an entire revision.
      if (ev.type === 'tool_result' && ev.role === 'build') {
        const path = normalizePath(ev.path);
        for (const pattern of UNVERIFIED_CHANGE_PATTERNS) {
          if (path && !pattern.path_globs.some((g) => globMatch(g, path))) continue;
          const migration = pattern.expect_detector === 'rollback_verified';
          if (migration && !path) continue;
          const trigger = registry.getDetector(pattern.trigger_detector)?.run?.(ev, stateView);
          if (trigger === true || trigger?.matched === true) {
            const key = migration ? pattern.id + ':' + path : pattern.id;
            unverifiedEdits.set(key, { pattern, editItem: item });
          }
        }
      }

      // 2c. Direct unmatched tool errors (e.g., recurring domain bash errors in raw Pi JSONL).
      if (ev.type === 'tool_result' && ev.is_error === true && !matchedAnyDetector) {
        const sig = normalizeErrorSignature(ev.output_excerpt ?? '', ev.tool);
        const pathBucket = pathBucketForCitation(ev.path);
        rawSignals.push({
          kind: 'tool_error',
          cluster_discriminator: `tool_error:${ev.role}:${ev.tool}:${pathBucket}:${sig}`,
          label_slug: `${ev.tool}-error`,
          detector: null,
          expect_detector: null,
          within_turns: 4,
          rule_id: null,
          event_type: ev.type,
          role: ev.role,
          tool: ev.tool,
          path: ev.path ?? null,
          error_signature: sig,
          summary: `Recurring ${ev.tool} tool error: ${sig}`,
          citation: {
            source_format: item.source_format,
            source_label: item.source_label,
            session_id: sessionId,
            task_id: taskId,
            phase: ev.phase,
            role: ev.role,
            turn: ev.turn,
            seq: ev.seq,
            call_id: ev.call_id ?? null,
            event_type: ev.type,
            tool: ev.tool,
            path: ev.path ?? null,
            command: ev.command ?? null,
            detector: null,
            rule_id: null,
            record_id: null,
            response_status: null,
            excerpt: buildExcerptForEvent(ev),
          },
        });
      }

      // 2d. Review needs-fix blocking findings (when not already caught by review habit detectors).
      if (
        ev.type === 'finish' &&
        ev.review_result?.verdict === 'needs-fix' &&
        Array.isArray(ev.review_result.findings) &&
        !matchedAnyDetector
      ) {
        const blocking = ev.review_result.findings.filter((f) => f.severity === 'blocking');
        for (const finding of blocking) {
          const sig = normalizeErrorSignature(finding.summary, 'review');
          const pathBucket = pathBucketForCitation(finding.path);
          rawSignals.push({
            kind: 'review_blocking_finding',
            cluster_discriminator: `review_finding:${pathBucket}:${sig}`,
            label_slug: 'review-finding',
            detector: null,
            expect_detector: null,
            within_turns: 10,
            rule_id: null,
            event_type: 'finish',
            role: ev.role,
            tool: null,
            path: finding.path ?? null,
            error_signature: sig,
            summary: `Recurring blocking review finding: ${boundExcerpt(finding.summary, 140)}`,
            citation: {
              source_format: item.source_format,
              source_label: item.source_label,
              session_id: sessionId,
              task_id: taskId,
              phase: ev.phase,
              role: ev.role,
              turn: ev.turn,
              seq: ev.seq,
              call_id: null,
              event_type: ev.type,
              tool: null,
              path: finding.path ?? null,
              command: null,
              detector: null,
              rule_id: null,
              record_id: null,
              response_status: null,
              excerpt: boundExcerpt(`[blocking] ${finding.summary}`),
            },
          });
        }
      }
    }

    // A previous finish attempt cannot close a later edit. Re-evaluate at the
    // final revision so a superseded pass cannot mask a later failure.
    const finishItem = items.at(-1);
    const finish = finishItem.event;
    if (finish.type !== 'finish' || !['accepted', 'attempt'].includes(finish.finish_status) ||
        finishItem.source_format === 'pi_jsonl' || !isPlainObject(finish.observations)) continue;

    for (const tracked of unverifiedEdits.values()) {
      const editEv = tracked.editItem.event;
      const pat = tracked.pattern;
      if (tracked.editItem.source_format === 'pi_jsonl') continue;
      const incomplete = items.some(({ event }, index) => event.seq >= editEv.seq && (
        hasTraceGap(event) || hasMissingObservation(event, pat.required_observations) ||
        (event.seq > editEv.seq && event.seq !== items[index - 1].event.seq + 1)
      ));
      if (incomplete) continue;

      const origin = { seq: editEv.seq, turn: editEv.turn, path: editEv.path };
      const view = createDetectorStateView(state, finish, { origin });
      const outcome = registry.getDetector(pat.expect_detector)?.run?.(finish, view, origin);
      const missed = outcome === false || (outcome?.matched === false && !outcome.unknown &&
        !outcome.unmeasured && !['unknown', 'unmeasured'].includes(outcome.status));
      if (!missed) continue;

      rawSignals.push({
        kind: 'unverified_change',
        cluster_discriminator: `unverified:${pat.id}:${pathBucketForCitation(editEv.path)}`,
        label_slug: pat.id,
        detector: pat.trigger_detector,
        expect_detector: pat.expect_detector,
        within_turns: pat.within_turns,
        rule_id: null,
        event_type: 'tool_result',
        role: 'build',
        tool: editEv.tool ?? null,
        path: editEv.path ?? null,
        error_signature: pat.id,
        summary: pat.summary,
        citation: {
          source_format: tracked.editItem.source_format,
          source_label: tracked.editItem.source_label,
          session_id: sessionId,
          task_id: taskId,
          phase: editEv.phase,
          role: editEv.role,
          turn: editEv.turn,
          seq: editEv.seq,
          call_id: editEv.call_id ?? null,
          event_type: editEv.type,
          tool: editEv.tool ?? null,
          path: editEv.path ?? null,
          command: editEv.command ?? null,
          detector: pat.trigger_detector,
          rule_id: null,
          record_id: null,
          response_status: 'miss',
          excerpt: boundExcerpt(
            `${pat.summary} (edited ${editEv.path ?? 'file'} at turn ${editEv.turn}, reached ${finish.finish_status} finish at turn ${finish.turn})`,
          ),
        },
      });
    }
  }

  // 3. Aggregate signals into deterministic clusters.
  const clusterMap = new Map();
  for (const sig of rawSignals) {
    let bucket = clusterMap.get(sig.cluster_discriminator);
    if (!bucket) {
      bucket = {
        key: sig.cluster_discriminator,
        label_slug: sig.label_slug,
        kind: sig.kind,
        detector: sig.detector,
        expect_detector: sig.expect_detector,
        within_turns: sig.within_turns,
        rule_id: sig.rule_id,
        event_type: sig.event_type,
        role: sig.role,
        tools: new Set(),
        paths: [],
        session_ids: new Set(),
        task_ids: new Set(),
        error_signature: sig.error_signature,
        summary: sig.summary,
        citations: [],
      };
      clusterMap.set(sig.cluster_discriminator, bucket);
    }
    if (sig.tool) bucket.tools.add(sig.tool);
    if (sig.path) bucket.paths.push(sig.path);
    bucket.session_ids.add(sig.citation.session_id);
    if (sig.citation.task_id) bucket.task_ids.add(sig.citation.task_id);
    bucket.citations.push(sig.citation);
  }

  const totalSessions = allSessions.size;
  const clusters = [];
  let filteredOutCount = 0;

  for (const bucket of clusterMap.values()) {
    const occurrenceCount = bucket.citations.length;
    const sessionCount = bucket.session_ids.size;
    if (occurrenceCount < minOccurrences || sessionCount < minSessions) {
      filteredOutCount += 1;
      continue;
    }

    bucket.citations.sort((a, b) => {
      if (a.session_id !== b.session_id) return a.session_id < b.session_id ? -1 : 1;
      if (a.turn !== b.turn) return a.turn - b.turn;
      return a.seq - b.seq;
    });

    const samplePaths = [...new Set(bucket.paths.map(normalizePath).filter(Boolean))].sort();
    const pathPattern = derivePathPattern(samplePaths);
    const keptCitations = bucket.citations.slice(0, maxCitationsPerCluster);

    clusters.push({
      cluster_id: makeClusterId(bucket.key, bucket.label_slug),
      kind: bucket.kind,
      summary: bucket.summary,
      occurrence_count: occurrenceCount,
      session_count: sessionCount,
      recurrence_rate: totalSessions > 0 ? Math.round((sessionCount / totalSessions) * 1e6) / 1e6 : 0,
      session_ids: [...bucket.session_ids].sort(),
      task_ids: [...bucket.task_ids].sort(),
      event_type: bucket.event_type,
      role: bucket.role,
      detector: bucket.detector,
      recommended_expect_detector: bucket.expect_detector,
      recommended_within_turns: bucket.within_turns,
      existing_rule_id: bucket.rule_id,
      tools: [...bucket.tools].sort(),
      path_pattern: pathPattern,
      sample_paths: samplePaths.slice(0, 10),
      error_signature: bucket.error_signature,
      citations: keptCitations,
      truncated_citations_count: Math.max(0, bucket.citations.length - keptCitations.length),
    });
  }

  clusters.sort((a, b) => {
    if (b.session_count !== a.session_count) return b.session_count - a.session_count;
    if (b.occurrence_count !== a.occurrence_count) return b.occurrence_count - a.occurrence_count;
    return a.cluster_id < b.cluster_id ? -1 : a.cluster_id > b.cluster_id ? 1 : 0;
  });

  return {
    total_sources: ingested.sources.length,
    total_sessions: totalSessions,
    total_events: ingested.events.length,
    total_records: dedupedRecords.length,
    total_signals: rawSignals.length,
    filtered_out_clusters: filteredOutCount,
    thresholds: {
      min_occurrences: minOccurrences,
      min_sessions: minSessions,
      include_late_passes: includeLatePasses,
    },
    sources: ingested.sources,
    warnings: ingested.warnings,
    clusters,
  };
}

/**
 * Convenience helper to read local transcript files from disk and mine recurring failure clusters.
 *
 * @param {string[]} filePaths
 * @param {object} [options]
 */
export function mineTranscriptFiles(filePaths, options = {}) {
  if (!Array.isArray(filePaths)) {
    throw new TypeError('mineTranscriptFiles: expected an array of file paths');
  }
  const sources = filePaths.map((filePath) => ({
    path: filePath,
    label: basename(filePath),
  }));
  return mineFailures(sources, options);
}
