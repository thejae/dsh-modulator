// `modulator witness`: the witness check for a change in any Git checkout, without a session to hold open.
// Another model looks for violations of the task in a disposable copy, and only probes that fail again in a
// fresh copy count. The search and the copies are those of the Pi extension. Whatever keeps a model from
// finishing its check is an error, so a script never reads a check that did not run as a pass.
import { accessSync, constants, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { checkGitEnvironment } from '../adapters/env.mjs';
import { runGit } from '../adapters/pi/observations.mjs';
import { hasChange } from '../adapters/pi/spawn-review.mjs';
import { failureOutput, findWitnesses, oneLine } from '../adapters/pi/witness.mjs';
import { isSelfReference, loadUserConfig, parseWitnessModels } from '../config/user-config.mjs';
import { hangupStopsRun } from '../hangup.mjs';
import { redactText } from '../packs/index.mjs';
import { assertOutsideRepo, canonicalizeRepoPath } from '../packs/local-files.mjs';
import { chooseStandaloneWitness } from './witness-auto.mjs';

const MAX_TIMEOUT_MS = 2 ** 31 - 1; // The longest timer of Node.
const MAX_OUTPUT_CHARS = 4000;
const EXIT = { pass: 0, 'no-change': 0, fail: 1, error: 2 };

function readTask({ prompt, spec }) {
  if (prompt === undefined && spec === undefined) throw new Error('Pass --spec <path>, --prompt <text> or both, so that the change can be compared with its task.');
  if (spec === undefined) return prompt;
  const path = resolve(spec);
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
  } catch (error) {
    throw new Error(`Cannot read the spec ${path}: ${error.code ?? 'it is not UTF-8 text'}`);
  }
  if (!text.trim()) throw new Error(`The spec ${path} is empty.`);
  return prompt === undefined ? text : `${prompt}\n\n${text}`;
}

function readTimeout(value) {
  if (value === undefined) return null;
  const ms = Number(value);
  if (!Number.isInteger(ms) || ms < 1 || ms > MAX_TIMEOUT_MS) throw new Error(`Expected --timeout-ms <ms> as a whole number from 1 to ${MAX_TIMEOUT_MS}`);
  return ms;
}

function findRoot(dir) {
  const cwd = resolve(dir ?? process.cwd());
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Directory does not exist: ${cwd}`);
  try {
    return runGit(cwd, ['rev-parse', '--show-toplevel']).replace(/\n$/, '');
  } catch {
    throw new Error(`Not a Git checkout: ${cwd}`);
  }
}

/** The commit that `ref` names. Everything after this uses the hash, never the text from the command line. */
function resolveBase(root, ref = 'HEAD') {
  try {
    if (ref.startsWith('-')) throw new Error('An option is not a ref');
    return runGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim();
  } catch {
    throw new Error(ref === 'HEAD' ? 'The repository has no commit to compare the change with.' : `--base does not name a commit in this repository: ${oneLine(ref, 200)}`);
  }
}

/** The models to run, or `auto`. The first source that is set decides, and a mistake in it is not skipped. */
function readModels(flag, root, env, warn) {
  let source = '--model';
  let value = flag;
  if (value === undefined && env.MODULATOR_WITNESS?.trim()) [source, value] = ['MODULATOR_WITNESS', env.MODULATOR_WITNESS];
  if (value === undefined) {
    const { path, config, warnings } = loadUserConfig({ checkout: root, env });
    // A typo in the saved choice must not send the code to a provider that `auto` picks.
    if (!config.witness_models && warnings.length) throw new Error(`${warnings.join('; ')}. Correct it, or pass --model.`);
    warnings.forEach(warn);
    [source, value] = [`witness_models in ${path}`, config.witness_models ?? 'auto'];
  }
  if (typeof value === 'string' && value.trim() === 'auto') return 'auto';
  const models = parseWitnessModels(value);
  if (!models) throw new Error(`${source} needs one or two provider/model[:thinking] names separated by a comma, or auto.`);
  if (models.some(isSelfReference)) {
    throw new Error(`${source} names "self", but \`modulator witness\` runs without a build, so there is no build model. Pass --model <provider/model> or --model auto.`);
  }
  return models;
}

/** Make sure before the first request that probes can be saved in `dir`, outside the checkout. */
function prepareProbeDir(dir, root) {
  if (dir === undefined) return null;
  const path = resolve(dir);
  try {
    assertOutsideRepo(path, root); // There they would become part of the change.
    mkdirSync(path, { recursive: true });
    accessSync(path, constants.W_OK | constants.X_OK);
  } catch (error) {
    throw new Error(`Cannot save probes in ${path}: ${error.code ?? error.message}`);
  }
  return canonicalizeRepoPath(path);
}

/** Save the probe as it ran, under a new name if an earlier run left a file with this one. */
function saveProbe({ path, code }, dir) {
  const extension = extname(path);
  // The other model chose the name.
  const stem = basename(path, extension).replace(/[^\w.-]/g, '_');
  for (let n = 1; ; n += 1) {
    const target = join(dir, `${stem}${n > 1 ? `-${n}` : ''}${extension.replace(/[^\w.]/g, '_')}`);
    try {
      writeFileSync(target, code, { flag: 'wx', mode: 0o755 });
      return target;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

function describeWitness(model, probe, savedPath) {
  return {
    model, section: probe.section, quote: probe.quote, summary: probe.summary,
    // The folder of the search is gone by the time that someone reads this.
    command: probe.runCmd.replaceAll(probe.path, savedPath ?? basename(probe.path)), rel_dest: probe.relDest,
    status: probe.run.status, exit_code: probe.run.code ?? null, output: probe.run.output.slice(-MAX_OUTPUT_CHARS),
    code: probe.code, saved_path: savedPath,
  };
}

async function runWitness(flags, result, { env, signal, warn, progress }) {
  if (flags['state-dir'] !== undefined) throw new Error('Invalid option for witness: --state-dir');
  if (flags.cwd !== undefined && flags.repo !== undefined) throw new Error('Use either --cwd or --repo');
  // The other model may read instructions in the project to run this command.
  const depths = [env.MODULATOR_REVIEW_DEPTH, env.PI_MODULATOR_REVIEW_DEPTH, env.DSH_MODULATOR_REVIEW_DEPTH, env.MODULATOR_CLAUDE_REVIEW_DEPTH];
  if (depths.some(depth => Number(depth) > 0)) throw new Error('A witness check or review cannot start another witness check.');
  checkGitEnvironment(env);
  const task = readTask(flags);
  const timeoutMs = readTimeout(flags['timeout-ms']);
  const root = result.root = findRoot(flags.cwd ?? flags.repo);
  const baseSha = result.base_sha = resolveBase(root, flags.base);
  const chosen = readModels(flags.model, root, env, warn);
  if (chosen !== 'auto') result.models = chosen;
  const probeDir = prepareProbeDir(flags['save-probes'], root);

  if (!await hasChange(root, { baseSha, signal })) {
    result.status = 'no-change';
    return;
  }
  if (chosen === 'auto') {
    const { model, reason } = await chooseStandaloneWitness({ env });
    if (!model) throw new Error(`${reason} Pass --model <provider/model>, or add a provider to Pi or its API key to the environment.`);
    result.models = [model];
    progress(`auto chose ${model}. ${reason}`);
  }

  const deadline = timeoutMs === null ? Infinity : Date.now() + timeoutMs;
  // Without the flag, each search has the time limit that it has in Pi.
  const searchEnv = timeoutMs === null ? env : { ...env, PI_MODULATOR_WITNESS_TIMEOUT_MS: String(timeoutMs) };
  for (const model of result.models) {
    progress(`Checking the change since ${baseSha.slice(0, 7)} with ${model}. This can take several minutes.`);
    const startedAt = Date.now();
    const found = await findWitnesses({ root, baseSha, model, task, remainingMs: deadline - Date.now(), signal, env: searchEnv });
    try {
      const check = {
        model, status: found.skipped ? 'skipped' : found.witnesses.length ? 'fail' : 'pass', witnesses: found.witnesses?.length ?? 0,
        // Null if Pi has no price for the model or no request ended.
        cost_usd: found.usage?.spend_usd ?? null, elapsed_ms: Date.now() - startedAt,
        ...(found.skipped && { reason: redactText(oneLine(found.skipped, 600)).text }),
      };
      result.checks.push(check);
      if (found.skipped) warn(`Witness check by ${model} did not finish: ${check.reason}`);
      for (const probe of found.witnesses ?? []) {
        // Two models can write the same probe.
        if (result.witnesses.some(({ code, rel_dest: dest }) => code === probe.code && dest === probe.relDest)) continue;
        let savedPath = null;
        try {
          if (probeDir) savedPath = saveProbe(probe, probeDir);
        } catch (error) { // The result is paid for, so it is still reported.
          warn(`Cannot save a probe in ${probeDir}: ${error.code ?? error.message}`);
        }
        result.witnesses.push(describeWitness(model, probe, savedPath));
      }
    } finally {
      found.dispose?.();
    }
  }
  if (probeDir) result.saved_probes = result.witnesses.map(({ saved_path: path }) => path).filter(Boolean);
  const costs = result.checks.map(({ cost_usd: cost }) => cost);
  result.cost_usd = costs.includes(null) ? null : costs.reduce((all, cost) => all + cost, 0);
  // A counterexample stands on its own. A pass needs every model to finish.
  result.status = result.witnesses.length ? 'fail' : result.checks.some(({ status }) => status === 'skipped') ? 'error' : 'pass';
  if (result.status === 'error') result.error = result.checks.filter(({ reason }) => reason).map(({ model, reason }) => `${model}: ${reason}`).join('; ');
}

function formatResult({ status, root, base_sha: base, models, witnesses, cost_usd: cost, elapsed_ms: elapsed }, savesProbes) {
  const spend = cost === null ? '' : `, $${cost.toFixed(4)}`;
  return [
    [
      `Repository: ${root}`, `Base:       ${base.slice(0, 7)}`,
      ...(status === 'no-change' ? [] : [`Models:     ${models.join(', ')}`, `Used:       ${(elapsed / 1000).toFixed(1)} s${spend}`]),
    ].join('\n'),
    {
      pass: 'No specification violations found.',
      'no-change': 'No changes to check.',
      error: 'The check did not finish, so it is not a pass.',
      fail: `${witnesses.length === 1 ? '1 probe fails' : `${witnesses.length} probes fail`} in a fresh copy of the project. Check each one against the specification.`,
    }[status],
    ...witnesses.map((witness, i) => [
      `${i + 1}. ${oneLine(witness.summary || 'No summary given.', 600)} (${witness.model})`,
      witness.section && `Section: ${oneLine(witness.section, 200)}`,
      witness.quote && `Specification: "${oneLine(witness.quote, 500)}"`,
      `Command, from the root of the repository: ${oneLine(witness.command, 500)}`,
      witness.saved_path && `Probe: ${witness.saved_path}`,
      witness.rel_dest && `The probe must be at ${oneLine(witness.rel_dest, 300)} in the repository to run.`,
      failureOutput({ run: { status: witness.status, code: witness.exit_code, output: witness.output } }, 1000),
    ].filter(Boolean).join('\n')),
    ...(witnesses.length && !savesProbes ? ['The probes are not kept. Use --save-probes <dir> to save them, or --json to see their code.'] : []),
  ].join('\n\n');
}

export async function cmdWitness(flags, io, env = process.env) {
  const startedAt = Date.now();
  const result = { ok: false, status: 'error', root: null, base_sha: null, models: [], checks: [], witnesses: [], cost_usd: 0, elapsed_ms: 0 };
  // Pi runs in its own process group, so Ctrl+C would leave it running.
  const cancel = new AbortController();
  const onSignal = () => cancel.abort(new Error('It was cancelled.'));
  const onHangup = hangupStopsRun ? onSignal : () => {};
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  process.on('SIGHUP', onHangup);
  let stopped = false;
  try {
    await runWitness(flags, result, {
      env, signal: cancel.signal,
      warn: text => io.stderr(`Warning: ${text}\n`),
      progress: text => { if (!flags.json) io.stderr(`${text}\n`); },
    });
  } catch (error) {
    stopped = true;
    result.error = redactText(error?.message ?? String(error)).text;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    process.off('SIGHUP', onHangup);
  }
  result.ok = EXIT[result.status] === 0;
  result.elapsed_ms = Date.now() - startedAt;
  if (flags.json) io.stdout(`${JSON.stringify(result, null, 2)}\n`);
  else if (stopped) io.stderr(`Error: ${result.error}\n`);
  else io.stdout(`${formatResult(result, flags['save-probes'] !== undefined)}\n`);
  return EXIT[result.status];
}
