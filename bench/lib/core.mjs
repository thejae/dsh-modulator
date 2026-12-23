// Pure helpers for the DSH A/B harness. No model calls, no filesystem writes.
// Everything here is unit-tested in bench/test.

import { createHash } from 'node:crypto';

export const ARMS = Object.freeze(['dsh-baseline', 'dsh-profiled']);
export const DEFAULT_REASONING_EFFORTS = Object.freeze({
  'deepseek-v4.1-flash': 'max',
  'glm-5.3-flash': 'max',
  'qwen4-35b': 'high',
});

export function normalizeArm(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (value === 'baseline' || value === 'vanilla' || value === 'dsh-baseline') return 'dsh-baseline';
  if (value === 'profiled' || value === 'modulated' || value === 'dsh-profiled') return 'dsh-profiled';
  throw new Error(`Unknown arm ${JSON.stringify(raw)}; expected dsh-baseline or dsh-profiled`);
}

export function resolveArms(armArg) {
  const value = String(armArg ?? 'both').trim().toLowerCase();
  if (value === 'both') return [...ARMS];
  if (value === 'baseline' || value === 'dsh-baseline') return ['dsh-baseline'];
  if (value === 'profiled' || value === 'dsh-profiled') return ['dsh-profiled'];
  throw new Error(`Unknown --arm ${JSON.stringify(armArg)}; expected baseline, profiled, or both`);
}

export function modelIdFromSelector(selector) {
  const value = String(selector ?? '').trim();
  const slash = value.indexOf('/');
  return slash === -1 ? value : value.slice(slash + 1);
}

export function defaultReasoningEffort(modelSelector) {
  return DEFAULT_REASONING_EFFORTS[modelIdFromSelector(modelSelector)] ?? 'high';
}

/**
 * Static phase plan for an attempt. `--review-repair` is a profiled-arm-only
 * feature: baseline coding attempts are a single build phase with the plugin
 * disabled and never run review or repair.
 */
export function planCodingPhases({ role, arm, reviewRepair = false }) {
  const normalized = normalizeArm(arm);
  if (role === 'review') {
    return [{ kind: 'review', plugin: normalized === 'dsh-profiled' }];
  }
  if (role === 'build') {
    if (normalized === 'dsh-baseline') {
      return [{ kind: 'build', plugin: false }];
    }
    const phases = [{ kind: 'build', plugin: true }];
    if (reviewRepair) phases.push({ kind: 'review', plugin: true });
    return phases;
  }
  throw new Error(`Unsupported task role ${JSON.stringify(role)}`);
}

export function reviewRepairApplicable({ role, arm, reviewRepair = false }) {
  return role === 'build' && normalizeArm(arm) === 'dsh-profiled' && reviewRepair === true;
}

const EVIDENCE_ONLY_PATH =
  /(?:^|\/)(?:test|tests|__tests__|spec|docs?)\/|(?:\.test\.|\.spec\.|_test\.|\.md$|\.out$)/i;

export function hasNonEvidenceFinding(findings) {
  if (!Array.isArray(findings)) return false;
  return findings.some(finding => {
    if (typeof finding === 'string') return finding.trim().length > 0;
    if (!finding || typeof finding !== 'object') return false;
    const file = String(finding.file ?? '');
    if (!file) return true;
    return !EVIDENCE_ONLY_PATH.test(file);
  });
}

export function shouldRunRepair({
  role,
  arm,
  reviewRepair = false,
  reviewVerdict,
  findings,
  repairsDone = 0,
  maxRepairs = 0,
}) {
  if (!reviewRepairApplicable({ role, arm, reviewRepair })) return false;
  if (repairsDone >= maxRepairs) return false;
  if (reviewVerdict !== 'needs-fix') return false;
  return hasNonEvidenceFinding(findings);
}

/**
 * Interleave arms within each repeat so a task's baseline and profiled attempt
 * are adjacent rather than running every baseline first.
 */
export function planAttempts({ tasks, arms, repeats = 1, taskOrder = null }) {
  const orderedTasks = Array.isArray(taskOrder)
    ? taskOrder.map(name => tasks.find(task => task.name === name)).filter(Boolean)
    : tasks;
  const attempts = [];
  const count = Math.max(1, Number(repeats) || 1);
  for (let repeat = 1; repeat <= count; repeat += 1) {
    orderedTasks.forEach((task, index) => {
      const orderedArms = index % 2 === 0 ? arms : [...arms].reverse();
      for (const arm of orderedArms) {
        attempts.push({ task, arm, repeat });
      }
    });
  }
  return attempts;
}

export function parseJsonl(text) {
  const events = [];
  let parseErrors = 0;
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const event = JSON.parse(line);
      if (event && typeof event === 'object') events.push(event);
      else parseErrors += 1;
    } catch {
      parseErrors += 1;
    }
  }
  return { events, parseErrors };
}

function parseMaybeJson(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function numberOrZero(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function normalizeReviewPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const verdict = payload.verdict === 'pass' || payload.verdict === 'needs-fix' ? payload.verdict : null;
  const findings = Array.isArray(payload.findings) ? payload.findings : [];
  const summary = typeof payload.summary === 'string' ? payload.summary : null;
  return { verdict, findings, summary };
}

export function parseReviewFile(text) {
  try {
    const parsed = JSON.parse(String(text ?? ''));
    return normalizeReviewPayload(parsed);
  } catch {
    return null;
  }
}

export function extractMetrics(events) {
  const metrics = {
    turns: 0,
    steps: 0,
    toolCalls: 0,
    toolErrors: 0,
    errors: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    usageEvents: 0,
    missingUsageEvents: 0,
    pluginToolCalls: 0,
    completeBuildCalls: 0,
    completeReviewCalls: 0,
    toolCallsByName: {},
    finalReason: null,
    completed: false,
    reviewVerdict: null,
    reviewFindings: [],
    reviewSummary: null,
    reviewSubmitted: false,
    pluginActivated: false,
  };

  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const type = event.type;
    if (type === 'status') {
      if (event.phase === 'turn_end') metrics.turns += 1;
      else if (event.phase === 'step_end') {
        metrics.steps += 1;
        if (event.usage && typeof event.usage === 'object') {
          const usage = event.usage;
          metrics.usageEvents += 1;
          metrics.inputTokens += numberOrZero(usage.inputTokens);
          metrics.outputTokens += numberOrZero(usage.outputTokens);
          metrics.totalTokens += numberOrZero(usage.totalTokens);
          metrics.cacheReadTokens += numberOrZero(
            usage.cacheReadTokens ?? usage.cachedInputTokens ?? usage.cache_read_input_tokens,
          );
          metrics.cacheWriteTokens += numberOrZero(
            usage.cacheWriteTokens ?? usage.cache_creation_input_tokens,
          );
        } else {
          metrics.missingUsageEvents += 1;
        }
      }
    } else if (type === 'tool_call') {
      metrics.toolCalls += 1;
      const name = String(event.tool ?? event.name ?? '');
      if (name) {
        metrics.toolCallsByName[name] = (metrics.toolCallsByName[name] ?? 0) + 1;
        if (name.startsWith('modulator_')) metrics.pluginToolCalls += 1;
        if (name === 'modulator_complete_build') metrics.completeBuildCalls += 1;
        if (name === 'modulator_complete_review') {
          metrics.completeReviewCalls += 1;
          const payload = normalizeReviewPayload(parseMaybeJson(event.input ?? event.args));
          if (payload) {
            if (payload.verdict) metrics.reviewVerdict = payload.verdict;
            metrics.reviewFindings = payload.findings;
            if (payload.summary !== null) metrics.reviewSummary = payload.summary;
            metrics.reviewSubmitted = true;
          }
        }
      }
    } else if (type === 'tool_result') {
      if (event.status === 'error' || event.isError === true) metrics.toolErrors += 1;
    } else if (type === 'error') {
      metrics.errors += 1;
    } else if (type === 'final') {
      metrics.finalReason = event.reason ?? null;
    }
  }

  const reason = metrics.finalReason;
  metrics.completed =
    typeof reason === 'string' ? reason === 'completed' : reason?.kind === 'completed';
  metrics.pluginActivated = metrics.pluginToolCalls > 0;
  return metrics;
}

export function extractMetricsFromJsonl(text) {
  const parsed = parseJsonl(text);
  return { ...extractMetrics(parsed.events), parseErrors: parsed.parseErrors, events: parsed.events };
}

export function classifyPhase({ exitCode, metrics, timedOut = false, signal = null }) {
  if (timedOut) return { completed: false, failureKind: 'timeout' };
  if (exitCode === 0 && metrics?.completed) return { completed: true, failureKind: null };
  if (exitCode === 0) return { completed: false, failureKind: 'incomplete' };
  return { completed: false, failureKind: signal ? 'signal' : 'exit' };
}

const SUMMED_METRIC_KEYS = [
  'turns',
  'steps',
  'toolCalls',
  'toolErrors',
  'errors',
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'usageEvents',
  'missingUsageEvents',
  'pluginToolCalls',
  'completeBuildCalls',
  'completeReviewCalls',
  'parseErrors',
];

export function mergePhaseMetrics(phases) {
  const merged = {};
  for (const key of SUMMED_METRIC_KEYS) merged[key] = 0;
  merged.toolCallsByName = {};
  merged.wallMs = 0;
  merged.finalReason = null;
  merged.reviewVerdict = null;
  merged.reviewFindings = [];
  merged.reviewSummary = null;
  merged.reviewSubmitted = false;
  merged.pluginActivated = false;
  merged.completed = phases.length > 0;

  for (const phase of phases) {
    for (const key of SUMMED_METRIC_KEYS) merged[key] += numberOrZero(phase?.[key]);
    for (const [name, count] of Object.entries(phase?.toolCallsByName ?? {})) {
      merged.toolCallsByName[name] = (merged.toolCallsByName[name] ?? 0) + numberOrZero(count);
    }
    merged.wallMs += numberOrZero(phase?.wallMs);
    if (phase?.finalReason !== null && phase?.finalReason !== undefined) {
      merged.finalReason = phase.finalReason;
    }
    if (phase?.completed === false || phase?.exitCode !== 0) merged.completed = false;
    if (phase?.kind === 'review' || phase?.reviewSubmitted) {
      if (phase.reviewVerdict !== null && phase.reviewVerdict !== undefined) {
        merged.reviewVerdict = phase.reviewVerdict;
      }
      if (Array.isArray(phase.reviewFindings)) merged.reviewFindings = phase.reviewFindings;
      if (phase.reviewSummary !== null && phase.reviewSummary !== undefined) {
        merged.reviewSummary = phase.reviewSummary;
      }
      if (phase.reviewSubmitted) merged.reviewSubmitted = true;
    }
    if (phase?.pluginActivated) merged.pluginActivated = true;
  }
  merged.pluginActivated = merged.pluginActivated || merged.pluginToolCalls > 0;
  return merged;
}

/**
 * Fail a profiled run when the plugin never activates (no modulator_* tool
 * call), and fail a baseline run if modulator tools leak into it.
 */
export function detectInfraError({ arm, phases = [] }) {
  const normalized = normalizeArm(arm);
  const pluginCalls = phases.reduce((sum, phase) => sum + numberOrZero(phase.pluginToolCalls), 0);
  if (normalized === 'dsh-profiled' && pluginCalls === 0) {
    return {
      infraError: true,
      infraErrorMessage: 'profiled arm never activated the modulator plugin (no modulator_* tool call)',
    };
  }
  if (normalized === 'dsh-baseline' && pluginCalls > 0) {
    return {
      infraError: true,
      infraErrorMessage: `baseline arm unexpectedly called ${pluginCalls} modulator tool(s); plugin should be disabled`,
    };
  }
  return { infraError: false, infraErrorMessage: null };
}

export function findCatalogModel(catalog, selector) {
  const modelId = modelIdFromSelector(selector);
  const snapshot = catalog?.snapshot ?? catalog;
  const models = snapshot?.models;
  if (!Array.isArray(models)) return null;
  return models.find(model => model?.id === modelId) ?? null;
}

export function priceForModel(catalog, selector) {
  const model = findCatalogModel(catalog, selector);
  if (!model?.pricing) return null;
  const pricing = model.pricing;
  const snapshot = catalog?.snapshot ?? catalog;
  return {
    modelId: model.id,
    inputPerMillion: numberOrZero(pricing.inputPerMillion),
    outputPerMillion: numberOrZero(pricing.outputPerMillion),
    cachedInputPerMillion: numberOrZero(pricing.cachedInputPerMillion),
    currency: pricing.currency ?? 'USD',
    pricingTbd: pricing.pricingTbd === true,
    catalogFetchedAt: snapshot?.fetchedAt ?? null,
  };
}

export function computeCost(metrics, price) {
  if (!price || price.pricingTbd) return null;
  const input = numberOrZero(metrics?.inputTokens) * price.inputPerMillion;
  const cached = numberOrZero(metrics?.cacheReadTokens) * price.cachedInputPerMillion;
  const output = numberOrZero(metrics?.outputTokens) * price.outputPerMillion;
  return Math.round(((input + cached + output) / 1_000_000) * 1e9) / 1e9;
}

export function hashText(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}

export function validateTaskManifest(manifest, { existsSync, resolvePath } = {}) {
  if (!manifest || typeof manifest !== 'object') throw new Error('tasks manifest must be an object');
  if (!Array.isArray(manifest.tasks) || manifest.tasks.length === 0) {
    throw new Error('tasks manifest must contain a non-empty tasks array');
  }
  const seen = new Set();
  const tasks = manifest.tasks.map((task, index) => {
    if (!task || typeof task !== 'object') throw new Error(`task[${index}] must be an object`);
    const name = String(task.name ?? '').trim();
    if (!name) throw new Error(`task[${index}] is missing name`);
    if (seen.has(name)) throw new Error(`duplicate task name ${name}`);
    seen.add(name);
    if (task.role !== 'build' && task.role !== 'review') {
      throw new Error(`task ${name}: role must be build or review`);
    }
    if (!task.repo) throw new Error(`task ${name}: repo is required`);
    if (!task.spec) throw new Error(`task ${name}: spec is required`);
    if (!task.prompt) throw new Error(`task ${name}: prompt is required`);
    if (!task.check && !task.expected_verdict) {
      throw new Error(`task ${name}: check (grader) or expected_verdict is required`);
    }
    if (typeof existsSync === 'function' && resolvePath) {
      for (const [label, value] of [
        ['repo', task.repo],
        ['spec', task.spec],
        ['check', task.check],
        ['patch', task.patch],
      ]) {
        if (!value) continue;
        const candidate = resolvePath(value, task, label);
        if (!existsSync(candidate)) {
          throw new Error(`task ${name}: ${label} path not found: ${value}`);
        }
      }
    }
    return { ...task, name };
  });
  return { ...manifest, tasks };
}

// ---------------------------------------------------------------------------
// Report aggregation (bench/report.mjs). Quick pilot numbers are descriptive.

const AUTHOR_REFERENCE = Object.freeze({
  'deepseek-v4.1-flash': {
    label: 'DeepSeek V4.1 Flash',
    coding: { baseline: '77.4% (65/84)', profiled: '97.6% (82/84)' },
    review: { baseline: '50.0% (14/28)', profiled: '89.3% (25/28)' },
    caveat: 'Author DeepSeek official row; different provider route.',
  },
  'glm-5.3-flash': {
    label: 'GLM-5.3 Flash',
    coding: { baseline: '—', profiled: '—' },
    review: { baseline: '—', profiled: '—' },
    caveat: 'Not a study route; only authored review patches.',
  },
  'qwen4-35b': {
    label: 'Qwen4 35B',
    coding: { baseline: '38.1% (32/84)', profiled: '56.0% (47/84)' },
    review: { baseline: '50.0% (14/28)', profiled: '46.4% (13/28)' },
    caveat: "Author Qwen4 35B A3B via Morph; author's Qwen profile not released.",
  },
});

export function authorReferenceFor(modelSelector) {
  const id = modelIdFromSelector(modelSelector);
  return AUTHOR_REFERENCE[id] ?? {
    label: id,
    coding: { baseline: '—', profiled: '—' },
    review: { baseline: '—', profiled: '—' },
    caveat: 'No author reference row.',
  };
}

export function modelLabel(modelSelector) {
  return authorReferenceFor(modelSelector).label;
}

function attemptKey(result) {
  return `${result.model ?? 'unknown'}\0${result.task ?? 'unknown'}\0${normalizeArm(result.arm)}`;
}

function resultTime(result) {
  for (const field of ['startedAt', 'finishedAt']) {
    const time = Date.parse(result?.[field] ?? '');
    if (Number.isFinite(time)) return time;
  }
  return -1;
}

/** Latest attempt per model/task/arm by start time, never by outcome. */
export function selectLatestAttempts(results) {
  const latest = new Map();
  results.forEach((result, index) => {
    if (!result || typeof result !== 'object' || !result.arm) return;
    let key;
    try {
      key = attemptKey(result);
    } catch {
      return;
    }
    const previous = latest.get(key);
    if (!previous) {
      latest.set(key, { result, index });
      return;
    }
    const time = resultTime(result);
    const previousTime = resultTime(previous.result);
    if (time > previousTime || (time === previousTime && index > previous.index)) {
      latest.set(key, { result, index });
    }
  });
  return [...latest.values()].map(entry => entry.result).sort((a, b) => {
    const model = String(a.model ?? '').localeCompare(String(b.model ?? ''));
    if (model !== 0) return model;
    const task = String(a.task ?? '').localeCompare(String(b.task ?? ''));
    if (task !== 0) return task;
    return String(a.arm ?? '').localeCompare(String(b.arm ?? ''));
  });
}

export function isValidRun(result) {
  return !result?.infraError;
}

function mean(values) {
  if (!values.length) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function p90(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.9) - 1);
  return sorted[Math.max(0, index)];
}

export function taskWeightedPassRate(results) {
  if (!results.length) return { rate: null, passed: 0, attempts: 0 };
  const byTask = new Map();
  let passed = 0;
  for (const result of results) {
    const task = String(result.task ?? 'unknown');
    const entry = byTask.get(task) ?? { passed: 0, attempts: 0 };
    entry.attempts += 1;
    if (result.pass === true) {
      entry.passed += 1;
      passed += 1;
    }
    byTask.set(task, entry);
  }
  const taskRates = [...byTask.values()].map(entry => entry.passed / entry.attempts);
  return { rate: mean(taskRates), passed, attempts: results.length };
}

function groupResults(results) {
  const groups = new Map();
  for (const result of results) {
    const model = String(result.model ?? 'unknown');
    const arm = normalizeArm(result.arm);
    const key = `${model}\0${arm}`;
    if (!groups.has(key)) groups.set(key, { model, arm, results: [] });
    groups.get(key).results.push(result);
  }
  return [...groups.values()];
}

function statsForGroup(results) {
  const wallMs = results.map(result => Number(result.wallMs) || 0);
  const costs = results
    .map(result => result.costUsd)
    .filter(value => typeof value === 'number' && Number.isFinite(value));
  const sumField = field => results.reduce((sum, result) => sum + (Number(result[field]) || 0), 0);
  return {
    attempts: results.length,
    passed: results.filter(result => result.pass === true).length,
    meanWallMs: mean(wallMs),
    medianWallMs: median(wallMs),
    p90WallMs: p90(wallMs),
    meanTurns: mean(results.map(result => Number(result.turns) || 0)),
    meanToolCalls: mean(results.map(result => Number(result.toolCalls) || 0)),
    meanInputTokens: mean(results.map(result => Number(result.inputTokens) || 0)),
    meanCacheReadTokens: mean(results.map(result => Number(result.cacheReadTokens) || 0)),
    meanOutputTokens: mean(results.map(result => Number(result.outputTokens) || 0)),
    meanCostUsd: mean(costs),
    costCoverage: `${costs.length}/${results.length}`,
    totalCostUsd: costs.reduce((sum, value) => sum + value, 0),
    sumInputTokens: sumField('inputTokens'),
    sumCacheReadTokens: sumField('cacheReadTokens'),
    sumOutputTokens: sumField('outputTokens'),
  };
}

function reviewComponents(results) {
  // Target-defect detection is derived from grader checks when present.
  let located = 0;
  let totalTarget = 0;
  let cleanAccepted = 0;
  let cleanTotal = 0;
  for (const result of results) {
    const checks = Array.isArray(result.checks) ? result.checks : [];
    for (const check of checks) {
      const name = String(check?.name ?? '');
      if (/target defect|identify.*defect|locates? defect/i.test(name)) {
        totalTarget += 1;
        if (check.ok) located += 1;
      }
      if (/clean patch|accepted/i.test(name)) {
        cleanTotal += 1;
        if (check.ok) cleanAccepted += 1;
      }
    }
  }
  return { located, totalTarget, cleanAccepted, cleanTotal };
}

export function buildSummary(results, meta = {}) {
  const normalized = results
    .filter(result => result && typeof result === 'object' && result.arm)
    .map(result => ({ ...result, arm: normalizeArm(result.arm) }));
  const latest = selectLatestAttempts(normalized);
  const valid = latest.filter(isValidRun);
  const invalid = latest.filter(result => !isValidRun(result));
  const groups = groupResults(valid);

  const byModel = new Map();
  for (const group of groups) {
    if (!byModel.has(group.model)) byModel.set(group.model, { model: group.model, arms: {} });
    const entry = byModel.get(group.model);
    const taskResults = group.results;
    const pass = taskWeightedPassRate(taskResults);
    const reviewResults = taskResults.filter(result => result.role === 'review');
    const reviewPass = taskWeightedPassRate(reviewResults);
    entry.arms[group.arm] = {
      ...statsForGroup(taskResults),
      passRate: pass.rate,
      passRateCell: formatPassCell(pass),
      taskWeighted: pass,
      review: {
        passRate: reviewPass.rate,
        passRateCell: formatPassCell(reviewPass),
        ...reviewComponents(reviewResults),
      },
      commands: [...new Set(taskResults.map(result => result.command).filter(Boolean))],
    };
  }

  const models = [...byModel.values()].sort((a, b) => modelLabel(a.model).localeCompare(modelLabel(b.model)));
  const table1 = models.map(entry => {
    const baseline = entry.arms['dsh-baseline'];
    const profiled = entry.arms['dsh-profiled'];
    const reference = authorReferenceFor(entry.model);
    return {
      model: entry.model,
      label: reference.label,
      baseline: baseline?.passRateCell ?? '—',
      profiled: profiled?.passRateCell ?? '—',
      deltaPp:
        baseline?.passRate != null && profiled?.passRate != null
          ? round1((profiled.passRate - baseline.passRate) * 100)
          : null,
      authorBaseline: reference.coding.baseline,
      authorProfiled: reference.coding.profiled,
      caveat: reference.caveat,
    };
  });
  const table2 = models.map(entry => {
    const baseline = entry.arms['dsh-baseline'];
    const profiled = entry.arms['dsh-profiled'];
    const reference = authorReferenceFor(entry.model);
    return {
      model: entry.model,
      label: reference.label,
      baseline: baseline?.review?.passRateCell ?? '—',
      profiled: profiled?.review?.passRateCell ?? '—',
      deltaPp:
        baseline?.review?.passRate != null && profiled?.review?.passRate != null
          ? round1((profiled.review.passRate - baseline.review.passRate) * 100)
          : null,
      authorBaseline: reference.review.baseline,
      authorProfiled: reference.review.profiled,
      caveat: reference.caveat,
    };
  });

  const taskNames = [...new Set(latest.map(result => String(result.task ?? 'unknown')))].sort();
  const tasks = taskNames.map(name => {
    const taskResults = latest.filter(result => result.task === name);
    return {
      name,
      role: taskResults[0]?.role ?? 'unknown',
      attempts: taskResults.length,
      pass: taskResults.filter(result => result.pass === true).length,
      invalid: taskResults.filter(result => !isValidRun(result)).length,
    };
  });

  const sortedTimes = normalized
    .map(result => result.startedAt ?? result.finishedAt)
    .filter(Boolean)
    .sort();
  const provenance = {
    runId: meta.runId ?? normalized.find(result => result.runId)?.runId ?? null,
    generatedAt: meta.generatedAt ?? new Date().toISOString(),
    startedAt: sortedTimes[0] ?? null,
    finishedAt: sortedTimes[sortedTimes.length - 1] ?? null,
    operator: meta.operator ?? normalized.find(result => result.operator)?.operator ?? null,
    taskSet: meta.taskSet ?? normalized.find(result => result.suite)?.suite ?? null,
    taskSetHash: meta.taskSetHash ?? normalized.find(result => result.taskSetHash)?.taskSetHash ?? null,
    taskCount: tasks.length,
    attemptsPerTask: meta.attemptsPerTask ?? normalized.find(result => result.repeat != null)?.repeat ?? 1,
    modelIds: [...new Set(normalized.map(result => result.modelId ?? modelIdFromSelector(result.model)).filter(Boolean))],
    reasoningEfforts: [...new Set(normalized.map(result => result.reasoningEffort).filter(Boolean))],
    pluginVersion: meta.pluginVersion ?? normalized.find(result => result.pluginVersion)?.pluginVersion ?? null,
    pluginCommit: meta.pluginCommit ?? normalized.find(result => result.pluginCommit)?.pluginCommit ?? null,
    profilePath: meta.profilePath ?? normalized.find(result => result.profilePath)?.profilePath ?? null,
    profileSha256: meta.profileSha256 ?? normalized.find(result => result.profileSha256)?.profileSha256 ?? null,
    profiles: [...new Map(normalized
      .filter(result => result.profilePath || result.profileSha256)
      .map(result => [
        result.modelId ?? modelIdFromSelector(result.model),
        {
          modelId: result.modelId ?? modelIdFromSelector(result.model),
          profilePath: result.profilePath ?? null,
          profileSha256: result.profileSha256 ?? null,
        },
      ])).values()].sort((a, b) => a.modelId.localeCompare(b.modelId)),
    dshVersion: meta.dshVersion ?? normalized.find(result => result.dshVersion)?.dshVersion ?? null,
    dshCommit: meta.dshCommit ?? normalized.find(result => result.dshCommit)?.dshCommit ?? null,
    neuralwattVersion: meta.neuralwattVersion ?? normalized.find(result => result.neuralwattVersion)?.neuralwattVersion ?? null,
    pricingSource: meta.pricingSource ?? normalized.find(result => result.pricingSource)?.pricingSource ?? null,
    commands: [...new Set(normalized.map(result => result.command).filter(Boolean))],
    harnessCommits: [...new Set(normalized.map(result => result.harnessCommit).filter(Boolean))],
    dshRunFlags: [...new Set(normalized.map(result => result.dshRunFlags).filter(Boolean))],
  };

  return {
    kind: 'quick-pilot-report',
    caveat:
      'Synthetic quick pilot; not a Spec Gym 2 replication and not statistically meaningful. Author columns are reference constants, not our measurements.',
    ...meta,
    provenance,
    tasks,
    models,
    table1,
    table2,
    table3: groups
      .map(group => ({
        model: group.model,
        label: modelLabel(group.model),
        arm: group.arm,
        ...statsForGroup(group.results),
      }))
      .sort((a, b) => a.label.localeCompare(b.label) || a.arm.localeCompare(b.arm)),
    reviewComponents: groups
      .filter(group => group.results.some(result => result.role === 'review'))
      .map(group => ({
        model: group.model,
        label: modelLabel(group.model),
        arm: group.arm,
        ...reviewComponents(group.results.filter(result => result.role === 'review')),
      })),
    invalidRuns: invalid.map(result => ({
      task: result.task,
      arm: result.arm,
      repeat: result.repeat,
      status: result.status ?? 'infra',
      infraErrorMessage: result.infraErrorMessage ?? result.error ?? null,
    })),
    allRuns: normalized.length,
    selectedRuns: latest.length,
    validRuns: valid.length,
  };
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

export function formatPassCell(pass) {
  if (pass.rate == null) return '—';
  return `${(pass.rate * 100).toFixed(1)}% (${pass.passed}/${pass.attempts})`;
}

function formatDelta(deltaPp) {
  if (deltaPp == null) return '—';
  return `${deltaPp >= 0 ? '+' : ''}${deltaPp.toFixed(1)} pp`;
}

function formatMinutes(ms) {
  if (ms == null) return '—';
  return `${(ms / 60_000).toFixed(2)}`;
}

function formatNumber(value, digits = 0) {
  if (value == null) return '—';
  return Number(value).toFixed(digits);
}

function cell(value) {
  return String(value ?? '—').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

export function renderSummaryMarkdown(summary) {
  const lines = [];
  lines.push('# DSH benchmark report');
  lines.push('');
  lines.push(`> ${summary.caveat}`);
  lines.push('');
  lines.push('## Table 1 — Coding pass rate (quick synthetic pilot)');
  lines.push('');
  lines.push('| Model | Our DSH baseline | Our DSH profiled | Δ DSH | Author baseline (ref) | Author profiled (ref) | Author caveat |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const row of summary.table1) {
    lines.push(`| ${cell(row.label)} | ${cell(row.baseline)} | ${cell(row.profiled)} | ${formatDelta(row.deltaPp)} | ${cell(row.authorBaseline)} | ${cell(row.authorProfiled)} | ${cell(row.caveat)} |`);
  }
  lines.push('');
  lines.push('## Table 2 — Review accuracy (quick synthetic pilot)');
  lines.push('');
  lines.push('| Model | Our DSH baseline | Our DSH profiled | Δ DSH | Author baseline (ref) | Author profiled (ref) | Author caveat |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const row of summary.table2) {
    lines.push(`| ${cell(row.label)} | ${cell(row.baseline)} | ${cell(row.profiled)} | ${formatDelta(row.deltaPp)} | ${cell(row.authorBaseline)} | ${cell(row.authorProfiled)} | ${cell(row.caveat)} |`);
  }
  lines.push('');
  if (summary.reviewComponents.length) {
    lines.push('### Review components');
    lines.push('');
    lines.push('| Model | Arm | Target defects located | Clean patches accepted |');
    lines.push('| --- | --- | ---: | ---: |');
    for (const row of summary.reviewComponents) {
      lines.push(`| ${cell(row.label)} | ${cell(row.arm)} | ${row.located}/${row.totalTarget} | ${row.cleanAccepted}/${row.cleanTotal} |`);
    }
    lines.push('');
  }
  lines.push('## Table 3 — Cost, time, and resource use (our runs)');
  lines.push('');
  lines.push('| Model | Arm | Attempts (n) | Mean list-price cost/attempt | Median min | P90 min | Mean turns | Mean tool calls | Mean input / cache-read / output tokens | Notes |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const row of summary.table3) {
    const cost = row.meanCostUsd == null ? '—' : `$${row.meanCostUsd.toFixed(4)}`;
    const tokens = `${formatNumber(row.meanInputTokens)} / ${formatNumber(row.meanCacheReadTokens)} / ${formatNumber(row.meanOutputTokens)}`;
    lines.push(`| ${cell(row.label)} | ${cell(row.arm)} | ${row.attempts} | ${cost} | ${formatMinutes(row.medianWallMs)} | ${formatMinutes(row.p90WallMs)} | ${formatNumber(row.meanTurns, 1)} | ${formatNumber(row.meanToolCalls, 1)} | ${tokens} | cost coverage ${row.costCoverage} |`);
  }
  lines.push('');
  lines.push('## Task summary');
  lines.push('');
  lines.push('| Task | Role | Attempts | Passed | Invalid |');
  lines.push('| --- | --- | ---: | ---: | ---: |');
  for (const task of summary.tasks) {
    lines.push(`| ${cell(task.name)} | ${cell(task.role)} | ${task.attempts} | ${task.pass} | ${task.invalid} |`);
  }
  lines.push('');
  if (summary.invalidRuns.length) {
    lines.push('### Invalid / excluded runs');
    lines.push('');
    lines.push('| Task | Arm | Repeat | Reason |');
    lines.push('| --- | --- | ---: | --- |');
    for (const run of summary.invalidRuns) {
      lines.push(`| ${cell(run.task)} | ${cell(run.arm)} | ${run.repeat} | ${cell(run.infraErrorMessage ?? run.status)} |`);
    }
    lines.push('');
  }
  lines.push('## Data provenance');
  lines.push('');
  const p = summary.provenance;
  lines.push(`- Run id: ${p.runId ?? '—'}`);
  lines.push(`- Generated (UTC): ${p.generatedAt}`);
  lines.push(`- Run window: ${p.startedAt ?? '—'} → ${p.finishedAt ?? '—'}`);
  lines.push(`- Operator: ${p.operator ?? '—'}`);
  lines.push(`- Task set: ${p.taskSet ?? '—'} | tasks: ${p.taskCount} | attempts per task/arm: ${p.attemptsPerTask}`);
  lines.push(`- Task-set SHA-256: ${p.taskSetHash ?? '—'}`);
  lines.push(`- Models: ${p.modelIds.join(', ') || '—'}`);
  lines.push(`- Reasoning efforts: ${p.reasoningEfforts.join(', ') || '—'}`);
  lines.push(`- Plugin version: ${p.pluginVersion ?? '—'} | plugin commit: ${p.pluginCommit ?? '—'}`);
  if (p.profiles?.length) {
    for (const profile of p.profiles) {
      lines.push(`- Profile (${profile.modelId}): ${profile.profilePath ?? '—'} | SHA-256: ${profile.profileSha256 ?? '—'}`);
    }
  } else {
    lines.push(`- Profile: ${p.profilePath ?? '—'} | SHA-256: ${p.profileSha256 ?? '—'}`);
  }
  lines.push(`- Harness: DSH ${p.dshVersion ?? '—'} (${p.dshCommit ?? '—'}) | dsh-neuralwatt ${p.neuralwattVersion ?? '—'}`);
  lines.push(`- Pricing source: ${p.pricingSource ?? '—'}`);
  lines.push(`- Harness commits: ${p.harnessCommits.join(', ') || '—'}`);
  lines.push(`- DSH headless flags: ${p.dshRunFlags.join(' ; ') || '—'}`);
  lines.push('- Commands:');
  for (const command of p.commands) lines.push(`  - \`${command}\``);
  lines.push('');
  lines.push('Selection: latest attempt per model/task/arm by start time (repeat 1 in the quick pilot). Infrastructure/invalid runs are listed and excluded; timeouts and ordinary failures count as failed attempts. Cost uses the Neuralwatt catalogue list-price formula and is not an invoice. The quick pilot has one attempt per task/arm/model, so intervals and significance are omitted.');
  lines.push('');
  return lines.join('\n');
}
