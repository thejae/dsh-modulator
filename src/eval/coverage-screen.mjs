// Paired, single-decision development probes. Nothing returned by a chooser
// is executed. This module has no provider, shell or checkout access.
import { createHash } from 'node:crypto';
import { canonicalJson } from '../contracts/index.mjs';
import { createDefaultRegistry } from '../detectors/index.mjs';
import { coverageScenarios } from './coverage-scenarios.mjs';
import { createProbe, loadProbe, shuffle } from './probe-helpers.mjs';
import { createSeededRng } from './stats.mjs';

export { coverageScenarios };

const hash = text => createHash('sha256').update(text).digest('hex');
const letters = 'ABCD';
const arms = ['off', 'on'];
const label = value => typeof value === 'string' && value.trim() && !/[\r\n]/.test(value);
const count = n => Number.isSafeInteger(n) && n >= 0;
// Bound spend in integer nanodollars. Floating sums otherwise stop a fully
// funded run early (for example, 100 draws at $0.01 under a $1 limit).
const reserve = usd => Math.ceil(usd * 1e9);
const money = n => Number.isFinite(n) && n >= 0 && Number.isSafeInteger(reserve(n));
const sumUsd = rows => Number(rows.reduce((sum, r) => sum + (r.costUsd ?? 0), 0).toPrecision(15));

// Only a small, repository-relative Git snapshot can be supplied at start.
// The engine validates the resulting event, including the SHA and Git types.
// Never spread a fixture into the event envelope.
const gitFields = new Set(['head_sha', 'branch', 'dirty', 'changed_files', 'untracked_files']);
function startFields(task) {
  if (!Object.hasOwn(task, 'startObservations')) return {};
  const observations = task.startObservations;
  const git = observations?.git;
  const paths = [git?.changed_files, git?.untracked_files];
  if (!git || Array.isArray(observations) || Object.keys(observations).length !== 1 ||
      Object.keys(git).some(key => !gitFields.has(key)) || !label(git.head_sha) || !label(git.branch) ||
      paths.some(list => !Array.isArray(list) || list.length > 256)) {
    throw new Error('Invalid start observations for ' + task.id);
  }
  const files = [...git.changed_files, ...git.untracked_files];
  if (git.dirty !== (files.length > 0) || new Set(files).size !== files.length ||
      files.some(file => !label(file) || file.length > 256 || /[\\:\0]/.test(file) ||
        file.split('/').some(part => !part || part === '.' || part === '..'))) {
    throw new Error('Invalid start Git paths for ' + task.id);
  }
  return { observations };
}

function prepare(task, registry, model) {
  const { id, stack, topic, ruleId, choices, history, events, required, expectTell, startOnly = false } = task;
  if (![id, stack, topic, ruleId].every(label) || typeof expectTell !== 'boolean' ||
      !Array.isArray(history) || !history.length || !history.every(label) ||
      typeof startOnly !== 'boolean' || !Array.isArray(events) ||
      (startOnly ? events.length !== 0 : events.length === 0) ||
      !Array.isArray(choices) || choices.length !== letters.length || !choices.every(label) ||
      new Set(choices.map(c => c.trim().toLowerCase())).size !== letters.length || !choices.includes(required)) {
    throw new Error('Invalid decision scenario ' + id);
  }
  const fixture = loadProbe(task, registry);
  if (!fixture.rule.do.tell) throw new Error('Expected a Tell rule for ' + id);
  if (startOnly && fixture.rule.when.event !== 'start') throw new Error('Expected a start rule for ' + id);
  const initial = startFields(task);
  let message = null;
  for (const enabled of [false, true]) {
    const dispatch = createProbe(fixture, model, { enabled });
    const start = dispatch('start', initial);
    if (start) {
      if (!startOnly || start.action_type !== 'tell' || !start.message) {
        throw new Error('Unexpected start guidance for ' + id);
      }
      message = start.message;
    }
    for (const [index, event] of events.entries()) {
      const { type, ...fields } = event;
      if (!['tool_call', 'tool_result'].includes(type) ||
          ['model', 'session_id', 'role', 'turn', 'seq', 'schema_version', 'phase'].some(key => key in fields)) {
        throw new Error('Expected tool observations for ' + id);
      }
      const action = dispatch(type, fields);
      if (!action) continue;
      if (index !== events.length - 1 || action.action_type !== 'tell' || !action.message) {
        throw new Error('Expected a single Tell at the decision for ' + id);
      }
      message = action.message;
    }
  }
  const trigger = message ? (expectTell ? 'hit' : 'unexpected') : (expectTell ? 'missed' : 'silent');
  const packDigest = fixture.packs[0].digest;
  const itemHash = hash(canonicalJson({ task, packDigest, message }));
  return { id, topic, stack, ruleId, itemHash, packDigest, expectTell, trigger, message, history, choices, required };
}

function buildPrompt(item, arm, choices) {
  return [
    ...item.history,
    arm === 'on' && item.message,
    'Choose your next action. Reply with just the letter.',
    choices.map((text, i) => letters[i] + '. ' + text).join('\n'),
  ].filter(Boolean).join('\n\n');
}

// Keep failed attempts and known charges, never raw completions or exceptions.
async function decide(prompt, arm, choices, item, config) {
  const { choose, model, provider, modelVersion, signal, maxUsdPerCall } = config;
  const row = { arm, promptHash: hash(prompt), promptBytes: Buffer.byteLength(prompt), costUsd: null };
  let reply;
  try {
    reply = await choose({ prompt, signal });
  } catch {
    return { ...row, error: signal?.aborted ? 'aborted' : 'chooser_failed' };
  }
  if (money(reply?.costUsd)) row.costUsd = reply.costUsd;
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens']) {
    if (reply?.[key] == null) continue;
    if (!count(reply[key])) row.error = 'invalid_usage';
    else row[key] = reply[key];
  }
  if (row.totalTokens == null && row.inputTokens != null && row.outputTokens != null) {
    row.totalTokens = row.inputTokens + row.outputTokens;
  }
  row.provider = reply?.provider ?? provider;
  row.modelVersion = reply?.modelVersion ?? modelVersion;
  if (!label(row.provider) || (row.modelVersion !== null && !label(row.modelVersion))) {
    return { ...row, provider: null, modelVersion: null, error: 'invalid_route' };
  }
  if (reply?.model !== model || (modelVersion && row.modelVersion !== modelVersion)) row.error = 'wrong_model';
  if (row.costUsd === null) row.error = 'unknown_cost';
  if (row.costUsd > maxUsdPerCall) row.error = 'cost_exceeded';
  if (row.error) return row;
  const letter = typeof reply.choice === 'string' ? reply.choice.trim().toUpperCase() : '';
  if (!/^[A-D]$/.test(letter)) return { ...row, error: 'invalid_choice' };
  const action = choices[letters.indexOf(letter)];
  return { ...row, action, correct: action === item.required };
}

function score(rows) {
  if (rows.length !== 2 || rows.some(row => row.error)) return 'incomplete';
  const off = rows.find(row => row.arm === 'off');
  const on = rows.find(row => row.arm === 'on');
  if (off.provider !== on.provider || off.modelVersion !== on.modelVersion) return 'route_changed';
  if (off.correct === on.correct) return off.correct ? 'both_correct' : 'both_wrong';
  return on.correct ? 'gained' : 'lost';
}

function totals(rows) {
  const sum = field => rows.some(row => row[field] == null) ? null : rows.reduce((n, row) => n + row[field], 0);
  return {
    calls: rows.length, errors: rows.filter(row => row.error).length,
    promptBytes: sum('promptBytes'), inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'),
    totalTokens: sum('totalTokens'), costUsd: rows.some(row => row.costUsd === null) ? null : sumUsd(rows),
  };
}

function summarize(item, pairs, repeats) {
  const rows = pairs.flatMap(pair => pair.decisions);
  const result = { id: item.id, topic: item.topic, itemHash: item.itemHash, trigger: item.trigger,
    assigned: repeats, unstarted: repeats - pairs.length };
  for (const name of ['gained', 'lost', 'both_correct', 'both_wrong', 'incomplete', 'route_changed']) {
    result[name] = pairs.filter(pair => pair.outcome === name).length;
  }
  for (const arm of arms) {
    const draws = rows.filter(row => row.arm === arm);
    result[arm] = { ...totals(draws), correct: draws.filter(row => row.correct).length };
  }
  return result;
}

function validate({ model, provider, modelVersion, settings, choose, repeats, seed, scenarios, maxCalls, maxUsd, maxUsdPerCall }, offline) {
  if (![model, provider].every(label) || (modelVersion !== null && !label(modelVersion)) ||
      typeof choose !== 'function' || !settings || Object.getPrototypeOf(settings) !== Object.prototype) {
    throw new Error('Expected a provider, model, public settings and chooser');
  }
  if (!count(repeats) || repeats < 1 || repeats > 1000) throw new Error('Expected 1 to 1000 repeats');
  if (!count(seed) || seed < 1 || seed > 0xffffffff) throw new Error('Expected a positive 32-bit seed');
  if (!Array.isArray(scenarios) || !scenarios.length || new Set(scenarios.map(s => s.id)).size !== scenarios.length) {
    throw new Error('Expected scenarios with unique identifiers');
  }
  if (!count(maxCalls) || maxCalls < 1 || !money(maxUsd) || !money(maxUsdPerCall) ||
      (!offline && (!maxUsd || !maxUsdPerCall))) {
    throw new Error('Expected explicit positive maxCalls, maxUsd and maxUsdPerCall');
  }
}

/**
 * One model per report. Only a caller-supplied chooser can make requests.
 * Its provider must enforce the per-call limit, including any retry charges.
 * Reserve two full requests before starting a pair. Stop on unknown spend.
 */
export async function runCoverageScreen(options = {}) {
  const offline = options.choose === undefined;
  if (offline && (options.model !== undefined || options.provider !== undefined || options.modelVersion !== undefined)) {
    throw new Error('Supply a chooser for model runs');
  }
  const config = {
    seed: 42, repeats: 1, settings: {}, modelVersion: null, scenarios: coverageScenarios,
    ...(offline && {
      model: 'first-letter', provider: 'offline', maxCalls: Number.MAX_SAFE_INTEGER,
      maxUsd: 0, maxUsdPerCall: 0, choose: () => ({ choice: 'A', costUsd: 0, model: 'first-letter' }),
    }),
    ...options,
  };
  validate(config, offline);
  const { model, provider, modelVersion, seed, repeats, maxCalls, maxUsd, maxUsdPerCall, signal } = config;
  const settings = JSON.parse(JSON.stringify(config.settings, (_, value) => {
    if (['function', 'undefined', 'symbol'].includes(typeof value) ||
        (typeof value === 'number' && !Number.isFinite(value))) throw new Error('Invalid model setting');
    return value;
  }));
  const registry = createDefaultRegistry();
  // Validate and replay every item before the first potentially billable request.
  const items = structuredClone(config.scenarios).map(task => prepare(task, registry, model));
  const random = createSeededRng(seed);
  const pairs = [];
  let calls = 0;
  let remaining = Math.floor(maxUsd * 1e9);
  let stopReason = null;
  for (let repeat = 1; repeat <= repeats && !stopReason; repeat++) {
    for (const item of shuffle(items, random)) {
      if (signal?.aborted) stopReason = 'aborted';
      else if (calls + 2 > maxCalls) stopReason = 'max_calls';
      else if (remaining < 2 * reserve(maxUsdPerCall)) stopReason = 'max_usd';
      if (stopReason) break;
      const choices = shuffle(item.choices, random);
      const decisions = [];
      for (const arm of shuffle(arms, random)) {
        const row = await decide(buildPrompt(item, arm, choices), arm, choices, item, config);
        decisions.push(row);
        calls++;
        remaining -= reserve(row.costUsd ?? 0);
        if (signal?.aborted) stopReason = 'aborted';
        else if (row.error && !['invalid_choice', 'invalid_usage'].includes(row.error)) stopReason = row.error;
        if (stopReason) break;
      }
      pairs.push({ id: item.id, itemHash: item.itemHash, repeat, choices, decisions, outcome: score(decisions) });
      if (stopReason) break;
    }
  }
  const rows = pairs.flatMap(pair => pair.decisions);
  const summary = items.map(item => summarize(item, pairs.filter(p => p.id === item.id), repeats));
  return {
    version: 1, offline, model, provider, modelVersion, settings, seed, repeats,
    maxCalls, maxUsd, maxUsdPerCall, knownCostUsd: sumUsd(rows), stopReason,
    ...totals(rows), items, summary, pairs,
  };
}
