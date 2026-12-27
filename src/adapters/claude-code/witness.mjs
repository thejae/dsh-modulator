// Witness check for the Claude Code adapter. Another model looks for counterexamples to a finished build,
// and only those that Modulator reproduced hold the finish. The search, the verification and the replay are
// the ones of the Pi adapter (`../pi/witness.mjs`). This file adds what short-lived hook processes need:
// settings, a runner for `claude`, and probes that wait on disk between two finishes.
// Pure Node >=22.19 ESM, zero external dependencies.

import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSelfReference, isWitnessReference, loadUserConfig, parseWitnessModels } from '../../config/user-config.mjs';
import { assertOutsideRepo, writeFileAtomic } from '../../packs/local-files.mjs';
import { redactText } from '../../packs/record-store.mjs';
import { pickEnv } from '../env.mjs';
import { clipText } from '../pi/isolated-review.mjs';
import { sha256Prefixed } from '../pi/observations.mjs';
import { extraCheckModel } from '../pi/spawn-review.mjs';
import { findWitnesses, formatReplayMessage, formatWitnessMessage, oneLine, replayWitnesses } from '../pi/witness.mjs';
import { MAX_CONTEXT_CHARS } from './adapter.mjs';
import { reviewerEnv } from './spawn-review.mjs';

const RUNNER_FILE = fileURLToPath(new URL('./witness-runner.mjs', import.meta.url));
const PROBES_FILE = 'witnesses.json';
const RETENTION_MS = 30 * 24 * 60 * 60_000;

const DEFAULT_SEARCH_MS = 10 * 60_000;
// Kept free after a search, to run its probes again.
const VERIFY_MS = 2 * 60_000;
/** With less time than this left in the hook, a search would only cost money. */
export const MIN_WITNESS_MS = VERIFY_MS + 60_000;

// ---------------- Settings ----------------

// Claude Code's own names, such as `opus` or `claude-opus-4-1`, have no provider. `self` is the build's own model.
const RE_CLAUDE_MODEL = /^[A-Za-z0-9][\w.:@+[\]-]*$/;

function parseModels(value) {
  const names = value.split(',').map((name) => name.trim());
  return names.length <= 2 && names.every((name) => isWitnessReference(name) || RE_CLAUDE_MODEL.test(name)) ? names : null;
}

/**
 * Read who looks for witnesses: `CLAUDE_MODULATOR_WITNESS`, else `MODULATOR_WITNESS`, else `witness_models` in
 * the user's own `~/.config/modulator/config.json`. An empty variable turns the check off. The models cost money
 * and receive the code, so no file of the project can name them. An unusable setting also turns the check off,
 * with a warning, and never holds the session.
 */
export function resolveWitnessConfig(env, { checkout }) {
  const warnings = [];
  const off = (reason) => ({ models: [], warnings: [...warnings, `the witness check is off, because ${reason}`] });

  const variable = pickEnv(env, 'CLAUDE_MODULATOR_WITNESS', 'MODULATOR_WITNESS');
  let names;
  if (variable !== undefined) {
    if (!variable.trim()) return { models: [], warnings };
    names = parseModels(variable);
    if (!names) return off('its setting is not one or two model names separated by a comma');
  } else {
    const user = loadUserConfig({ checkout, env });
    // The other models of that file belong to other checks, which this adapter does not take from it.
    warnings.push(...user.warnings.filter((warning) => !/^"(?:second_look|review)_model"/.test(warning)));
    names = parseWitnessModels(user.config.witness_models);
    if (!names) return { models: [], warnings };
  }

  const wanted = env.CLAUDE_MODULATOR_WITNESS_RUNNER?.trim().toLowerCase() || 'auto';
  if (!['auto', 'pi', 'claude'].includes(wanted)) return off('CLAUDE_MODULATOR_WITNESS_RUNNER is not auto, pi or claude');
  const models = new Map(); // Each model looks once, with the first thinking level that is given for it.
  for (const name of names) {
    const { model, thinking } = extraCheckModel(name);
    const self = isSelfReference(name);
    const runner = wanted !== 'auto' ? wanted : model.includes('/') ? 'pi' : 'claude';
    if (runner === 'pi' && !self && !model.includes('/')) return off(`Pi needs a provider/model name (got "${name}")`);
    if (runner === 'claude' && process.platform === 'win32') return off('it cannot start claude on Windows');
    if (self) { // The session knows its model only later. See `pickWitness`.
      if (!models.has('self')) models.set('self', { label: 'self', runner, model: null, thinking, self });
      continue;
    }
    const own = runner === 'claude' ? model.replace(/^anthropic\//, '') : model;
    const label = runner === 'claude' ? `claude:${own}` : own;
    if (!models.has(label)) models.set(label, { label, runner, model: own, thinking });
  }
  return { models: [...models.values()], warnings };
}

// A context window suffix changes the Claude invocation, but not the identity of the model.
const withoutContext = (name) => name.replace(/\[\w+\]$/, '');

/** Whether `model` is the one that did the work. Claude Code reports a full name for an alias such as `opus`. */
export function isBuildModel({ model }, buildModel) {
  const name = withoutContext(model.replace(/^anthropic\//, ''));
  const build = withoutContext(buildModel ?? '');
  return build === name || (/^[a-z]+$/.test(name) && build.startsWith(`claude-${name}-`));
}

/** Replace `self` with the model that Claude Code reported for the session, or null if it reported none. */
function resolveSelf(chosen, buildModel, env) {
  if (!buildModel || buildModel === 'unknown-model') return null;
  if (chosen.runner === 'claude') return { ...chosen, model: buildModel, label: `claude:${buildModel}` };
  // Pi does not know the suffix for the long context window, as in `claude-opus-4-1[1m]`.
  const model = `${claudeProvider(env)}/${withoutContext(buildModel)}`;
  return { ...chosen, model, label: model };
}

/**
 * The next model that has not searched in this session, or undefined. `self` is left out if the settings also
 * name the build's model, and `{ unknown: true }` stands for it while that model is not known.
 */
export function pickWitness(models, { used, buildModel, env }) {
  const named = models.some((model) => !model.self && isBuildModel(model, buildModel));
  return models.filter((model) => !(model.self && named))
    .map((model) => model.self ? resolveSelf(model, buildModel, env) ?? { label: model.label, unknown: true } : model)
    .find(({ label }) => !used.includes(label));
}

// ---------------- Environment ----------------

// `isolatedEnv` keeps only the credentials of the model's provider, and gives none to the probes.
function claudeProvider(env) {
  const on = (name) => /^(?:1|true)$/i.test(env[name] ?? '');
  return on('CLAUDE_CODE_USE_BEDROCK') ? 'amazon-bedrock' : on('CLAUDE_CODE_USE_VERTEX') ? 'google-vertex' : 'anthropic';
}

function claudeSearchEnv(env, scriptDir) {
  const { CLAUDE_CODE_OAUTH_TOKEN: token, ANTHROPIC_OAUTH_TOKEN: _pi, ...child } = env;
  return { ...child, ...(token ? { ANTHROPIC_OAUTH_TOKEN: token } : {}), PATH: `${scriptDir}${delimiter}${env.PATH ?? ''}` };
}

const shellQuote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;

/** Write the `pi` that starts Claude Code. Returns its folder. */
function writeClaudeRunner(dir, { model, thinking }) {
  const scriptDir = join(dir, 'bin');
  mkdirSync(scriptDir, { mode: 0o700 });
  const effort = ['off', 'minimal'].includes(thinking) ? 'low' : thinking ?? '';
  const command = [process.execPath, RUNNER_FILE, scriptDir, dir, model, effort].map(shellQuote).join(' ');
  writeFileSync(join(scriptDir, 'pi'), `#!/bin/sh\nexec ${command}\n`, { mode: 0o700, flag: 'wx' });
  return scriptDir;
}

/** Run `work` with a signal that ends it when Claude Code stops the hook, so that no paid model keeps running. */
async function untilStopped(work) {
  const controller = new AbortController();
  const stop = () => controller.abort(new Error('Claude Code stopped the hook'));
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  for (const name of signals) process.on(name, stop);
  try {
    const result = await work(controller.signal);
    return controller.signal.aborted ? { ...result, stopped: true } : result;
  } finally {
    for (const name of signals) process.off(name, stop);
  }
}

// ---------------- Probes on disk ----------------

const mask = (text) => redactText(text).text;
const maskRun = ({ run, ...witness }) => ({
  ...witness,
  section: mask(witness.section), quote: mask(witness.quote), summary: mask(witness.summary),
  run: { ...run, output: mask(run.output) },
});
const forMessage = (witness) => ({ ...witness, code: mask(witness.code), runCmd: mask(witness.runCmd) });

const baseDir = (stateDir) => join(stateDir, 'scratch', 'claude-witness');
/** A name for the folder of one search. Nothing is created yet. */
export const newWitnessDir = (stateDir) => join(baseDir(stateDir), randomUUID());

const SEARCH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// The state directory was checked at activation. A link below it could redirect cleanup elsewhere.
function checkWitnessRoot(stateDir) {
  for (const path of [join(stateDir, 'scratch'), baseDir(stateDir)]) {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) throw new Error('Expected a witness storage directory without links');
  }
}

function createDir(dir, stateDir, repoRoot) {
  assertOutsideRepo(dir, repoRoot);
  checkWitnessRoot(stateDir);
  mkdirSync(baseDir(stateDir), { recursive: true, mode: 0o700 });
  mkdirSync(dir, { mode: 0o700 });
  assertOutsideRepo(dir, repoRoot);
  return realpathSync.native(dir);
}

/** Delete the files of a search. Only a folder that `newWitnessDir` names can be deleted. */
export function removeWitnessDir(dir, stateDir, olderThan = Infinity) {
  if (typeof dir !== 'string' || dirname(dir) !== baseDir(stateDir) || !SEARCH_ID.test(basename(dir))) return;
  try {
    checkWitnessRoot(stateDir);
    const entry = lstatSync(dir);
    if (entry.isDirectory() && entry.mtimeMs < olderThan) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch { /* Leave unverified storage alone. */ }
}

/** Delete what sessions left behind that never finished. */
export function pruneWitnessDirs(stateDir, now = Date.now()) {
  try {
    checkWitnessRoot(stateDir);
    for (const name of readdirSync(baseDir(stateDir))) {
      removeWitnessDir(join(baseDir(stateDir), name), stateDir, now - RETENTION_MS);
    }
  } catch { /* Missing or unsafe storage. */ }
}

// The probe itself must stay exact, or it would test something else. All text around it is masked.
function saveProbes(dir, witnesses) {
  const text = JSON.stringify(witnesses.map(({ run, ...probe }) => probe));
  writeFileAtomic(join(dir, PROBES_FILE), text);
  return sha256Prefixed(text);
}

function loadProbes({ dir, digest }) {
  const text = readFileSync(join(dir, PROBES_FILE), 'utf8');
  if (sha256Prefixed(text) !== digest) throw new Error('the saved probes changed');
  return JSON.parse(text);
}

// ---------------- Runs ----------------

/**
 * Let one model look for counterexamples. Resolves to `{ witnesses, digest, elapsedMs, spendUsd }`, or to
 * `{ skipped }` with the reason. The probes stay in `dir` only if there are witnesses. Never rejects.
 */
export async function searchWitnesses({ dir, stateDir, repoRoot, model: chosen, baseSha, task, remainingMs, env = process.env }) {
  const startedAt = Date.now();
  let result;
  try {
    const scratchDir = createDir(dir, stateDir, repoRoot);
    const configured = Number(pickEnv(env, 'CLAUDE_MODULATOR_WITNESS_TIMEOUT_MS', 'MODULATOR_WITNESS_TIMEOUT_MS'));
    const limitMs = Math.floor(Math.min(configured > 0 ? configured : DEFAULT_SEARCH_MS, remainingMs - VERIFY_MS));
    const base = { ...reviewerEnv(env), PI_MODULATOR_WITNESS_TIMEOUT_MS: String(limitMs) };
    const byClaude = chosen.runner === 'claude';
    const found = await untilStopped((signal) => findWitnesses({
      root: repoRoot, baseSha, scratchDir, task, remainingMs, signal,
      model: byClaude ? `${claudeProvider(env)}/${chosen.model}` : chosen.model,
      thinking: chosen.thinking,
      env: byClaude ? claudeSearchEnv(base, writeClaudeRunner(scratchDir, chosen)) : base,
    }));
    const spent = { stopped: found.stopped, spendUsd: found.usage?.spend_usd ?? 0 };
    if (found.witnesses?.length) {
      const witnesses = found.witnesses.map(maskRun);
      result = { ...spent, witnesses, digest: saveProbes(scratchDir, witnesses) };
    } else {
      const skipped = byClaude ? found.skipped?.replace(/^Pi\b/, 'Claude Code') : found.skipped;
      result = { ...spent, witnesses: [], ...(skipped ? { skipped } : {}) };
    }
  } catch (error) {
    result = { witnesses: [], skipped: String(error?.message ?? error) };
  }
  if (!result.witnesses.length) removeWitnessDir(dir, stateDir);
  return { ...result, elapsedMs: Date.now() - startedAt };
}

/** Run the frozen probes of `open` on the current files. Resolves to those that still fail, or to `{ skipped }`. */
export async function replaySavedWitnesses({ open, repoRoot, baseSha, remainingMs, env = process.env }) {
  const startedAt = Date.now();
  let result;
  try {
    assertOutsideRepo(open.dir, repoRoot);
    const found = { witnesses: loadProbes(open) };
    result = await untilStopped((signal) => replayWitnesses(found, {
      root: repoRoot, baseSha, remainingMs, signal, env: reviewerEnv(env),
    }));
  } catch (error) {
    result = { skipped: String(error?.message ?? error) };
  }
  return { ...result, witnesses: (result.witnesses ?? []).map(maskRun), elapsedMs: Date.now() - startedAt };
}

// ---------------- Messages ----------------

/** Shorten code and output until the message fits. Claude Code would cut its end, where the closing words are. */
function fit(format, witnesses) {
  const tail = (text, max) => text.length <= max ? text : `[... cut by Modulator] ${text.slice(-max).replace(/^[\udc00-\udfff]/, '')}`;
  let message;
  for (const max of [Infinity, 1600, 800, 400, 200, 100]) {
    message = format(witnesses.map((witness) => ({
      ...forMessage(witness),
      ...(max === Infinity ? {} : {
        summary: clipText(witness.summary, Math.min(max, 400)), quote: clipText(witness.quote, Math.min(max, 300)),
        code: clipText(mask(witness.code), max), run: { ...witness.run, output: tail(witness.run.output.trim(), max) },
      }),
    })));
    if (message.length <= MAX_CONTEXT_CHARS) break;
  }
  return message;
}

export const witnessMessage = (label, witnesses) => fit((shown) => formatWitnessMessage({ model: label, witnesses: shown }), witnesses);
export const replayMessage = (witnesses, total) => fit((shown) => formatReplayMessage({ witnesses: shown }, total), witnesses);

/** What the session file keeps about a probe that fails, to name it to the user. */
export const describeWitness = ({ summary, runCmd }) => oneLine(mask(summary || runCmd), 300);
