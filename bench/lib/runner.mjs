// Execution and filesystem layer for bench/ab-dsh.mjs. Unit-testable helpers
// live in ./core.mjs; this module runs git, DSH headless, and hidden graders.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyPhase,
  computeCost,
  defaultReasoningEffort,
  detectInfraError,
  extractMetricsFromJsonl,
  findCatalogModel,
  hashText,
  mergePhaseMetrics,
  modelIdFromSelector,
  normalizeArm,
  normalizeReviewPayload,
  parseReviewFile,
  planAttempts,
  planCodingPhases,
  priceForModel,
  resolveArms,
  shouldRunRepair,
  validateTaskManifest,
} from './core.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '../..');

function fail(message) {
  throw new Error(message);
}

function readJson(path, fallback = null) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function readVersion(path) {
  return readJson(path)?.version ?? null;
}

function git(args, cwd, { allowFailure = false } = {}) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.error && !allowFailure) fail(`git ${args.join(' ')} failed: ${result.error.message}`);
  if (result.status !== 0 && !allowFailure) {
    fail(`git ${args.join(' ')} failed (${result.status}): ${String(result.stderr || result.stdout).trim()}`);
  }
  return result;
}

function yamlScalar(value) {
  const text = String(value);
  if (/^[A-Za-z0-9_./@:-]+$/.test(text) && !text.includes(': ')) return text;
  return JSON.stringify(text);
}

export function parseArgs(argv) {
  const opts = {
    tasks: null,
    model: null,
    arm: 'both',
    repeat: 1,
    reviewRepair: false,
    maxRepairs: 1,
    timeoutMs: 480_000,
    reviewTimeoutMs: 180_000,
    wallClockMs: 35 * 60_000,
    out: null,
    operator: process.env.USER || process.env.LOGNAME || 'unknown',
    runId: null,
    profile: null,
    profileDir: join(REPO_ROOT, 'bench/profiles'),
    dshBin: process.env.DSH_BIN || null,
    dshRepo: process.env.DSH_REPO || '/home/ubuntu/dev/deepseek-harness',
    dshHome: process.env.DSH_HOME || join(homedir(), '.dsh'),
    profileName: 'bench',
    catalog: null,
    reasoningEffort: null,
    keep: false,
    help: false,
  };
  const takeValue = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) fail(`${flag} requires a value`);
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const flag = raw.includes('=') ? raw.slice(0, raw.indexOf('=')) : raw;
    const inlineValue = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : null;
    const value = () => (inlineValue !== null ? inlineValue : takeValue(i++, flag));
    switch (flag) {
      case '--tasks': opts.tasks = value(); break;
      case '--model': opts.model = value(); break;
      case '--arm': opts.arm = value(); break;
      case '--repeat': opts.repeat = Number(value()); break;
      case '--review-repair': opts.reviewRepair = true; break;
      case '--no-review-repair': opts.reviewRepair = false; break;
      case '--max-repairs': opts.maxRepairs = Number(value()); break;
      case '--timeout-ms': opts.timeoutMs = Number(value()); break;
      case '--review-timeout-ms': opts.reviewTimeoutMs = Number(value()); break;
      case '--wall-clock-ms': opts.wallClockMs = Number(value()); break;
      case '--out': opts.out = value(); break;
      case '--operator': opts.operator = value(); break;
      case '--run-id': opts.runId = value(); break;
      case '--profile': opts.profile = value(); break;
      case '--profile-dir': opts.profileDir = value(); break;
      case '--dsh-bin': opts.dshBin = value(); break;
      case '--dsh-repo': opts.dshRepo = value(); break;
      case '--dsh-home': opts.dshHome = value(); break;
      case '--profile-name': opts.profileName = value(); break;
      case '--catalog': opts.catalog = value(); break;
      case '--reasoning-effort': opts.reasoningEffort = value(); break;
      case '--keep': opts.keep = true; break;
      case '--help': case '-h': opts.help = true; break;
      default:
        fail(`Unknown argument ${raw}. Run with --help for usage.`);
    }
  }
  if (opts.help) return opts;
  if (!opts.tasks) fail('--tasks is required');
  if (!opts.model) fail('--model is required');
  if (!opts.model.includes('/')) fail('--model must include a provider route, e.g. neuralwatt/deepseek-v4.1-flash');
  if (!opts.out) fail('--out is required');
  for (const [name, value] of [
    ['--repeat', opts.repeat],
    ['--max-repairs', opts.maxRepairs],
    ['--timeout-ms', opts.timeoutMs],
    ['--review-timeout-ms', opts.reviewTimeoutMs],
    ['--wall-clock-ms', opts.wallClockMs],
  ]) {
    if (!Number.isFinite(value) || value < 0) fail(`${name} must be a non-negative number`);
  }
  if (opts.repeat < 1) fail('--repeat must be at least 1');
  resolveArms(opts.arm);
  return opts;
}

export function usage() {
  return `Usage:
  node bench/ab-dsh.mjs --tasks <tasks.json> --model <provider/model> --out <dir> [options]

Options:
  --arm baseline|profiled|both   Arms to run (default: both)
  --repeat <n>                   Attempts per task/arm (default: 1)
  --review-repair                Enable build -> review -> repair for the profiled arm only
  --max-repairs <n>              Maximum repair phases (default: 1)
  --timeout-ms <ms>              Build/repair timeout (default: 480000)
  --review-timeout-ms <ms>       Review timeout (default: 180000)
  --wall-clock-ms <ms>           Hard per-worker wall-clock cap (default: 2100000 = 35 min)
  --out <dir>                    Output directory for results
  --profile <path>               Modulator profile JSON (default: bench/profiles/neuralwatt-<model>.profile.json)
  --reasoning-effort <id>        Override the per-model default effort
  --dsh-bin <path>               DSH CLI entry (js entry or executable; default: $DSH_REPO/apps/cli/lib/bin.js)
  --dsh-repo <path>              DeepSeek Harness checkout (default: $DSH_REPO or /home/ubuntu/dev/deepseek-harness)
  --dsh-home <path>              DSH home (default: $DSH_HOME or ~/.dsh)
  --profile-name <name>          DSH profile name (default: bench)
  --catalog <path>               Neuralwatt catalog JSON override
  --operator <name>              Operator recorded in result metadata
  --run-id <id>                  Run id recorded in result metadata
  --keep                         Keep temporary attempt worktrees
`;
}

function resolveDshCommand(opts) {
  const bin = opts.dshBin || join(opts.dshRepo, 'apps/cli/lib/bin.js');
  if (existsSync(bin)) {
    if (/\.(?:mjs|cjs|js)$/.test(bin)) {
      return { command: process.execPath, prefixArgs: [resolve(bin)], display: `node ${resolve(bin)}` };
    }
    return { command: resolve(bin), prefixArgs: [], display: resolve(bin) };
  }
  const which = spawnSync('sh', ['-c', 'command -v dsh'], { encoding: 'utf8' });
  const found = String(which.stdout || '').trim();
  if (which.status === 0 && found) return { command: found, prefixArgs: [], display: found };
  fail(`DSH CLI entry not found at ${bin}; pass --dsh-bin or set DSH_REPO`);
}

function resolveEffort(opts, catalog, modelSelector) {
  const requested = opts.reasoningEffort || defaultReasoningEffort(modelSelector);
  const model = findCatalogModel(catalog, modelSelector);
  const supported = Array.isArray(model?.reasoning?.supportedEfforts) ? model.reasoning.supportedEfforts : null;
  if (!supported || supported.length === 0) {
    return { effort: requested, requested, adjusted: false, note: 'catalog reasoning metadata unavailable; requested effort used' };
  }
  if (supported.includes(requested)) {
    return { effort: requested, requested, adjusted: false, note: 'requested effort supported by catalog' };
  }
  const fallback = supported.includes(model?.reasoning?.defaultEffort)
    ? model.reasoning.defaultEffort
    : supported[0];
  return {
    effort: fallback,
    requested,
    adjusted: true,
    note: `requested effort ${requested} unavailable (supported: ${supported.join(', ')}); used ${fallback}`,
  };
}

function computeTaskSetHash(tasksFile, tasks, tasksDir) {
  const entries = [];
  const addFile = (absPath, label) => {
    if (!existsSync(absPath)) return;
    entries.push([label, readFileSync(absPath)]);
  };
  addFile(tasksFile, `manifest:${relative(tasksDir, tasksFile) || 'tasks.json'}`);
  const walk = (absPath, baseLabel) => {
    const stat = statSync(absPath);
    if (stat.isFile()) {
      addFile(absPath, baseLabel);
      return;
    }
    for (const name of readdirSync(absPath).sort()) {
      if (name === '.git') continue;
      walk(join(absPath, name), `${baseLabel}/${name}`);
    }
  };
  for (const task of tasks) {
    const paths = [
      ['repo', task.repo],
      ['spec', task.spec],
      ['patch', task.patch],
      ['check', task.check],
    ];
    for (const [kind, value] of paths) {
      if (!value) continue;
      const abs = resolveTaskPath(kind, value, task, tasksDir);
      if (existsSync(abs)) walk(abs, `${task.name}:${kind}:${relative(tasksDir, abs) || value}`);
    }
  }
  entries.sort(([a], [b]) => a.localeCompare(b));
  const hash = createHash('sha256');
  for (const [label, buffer] of entries) {
    hash.update(label);
    hash.update('\0');
    hash.update(buffer);
    hash.update('\0');
  }
  return hash.digest('hex');
}

function resolveTaskPath(kind, value, task, tasksDir) {
  if (isAbsolute(value)) return value;
  if (kind === 'repo') return resolve(tasksDir, value);
  const repoDir = resolve(tasksDir, task.repo);
  if (kind === 'spec') {
    const inRepo = resolve(repoDir, value);
    if (existsSync(inRepo)) return inRepo;
    return resolve(tasksDir, value);
  }
  return resolve(tasksDir, value);
}

function resolveCheckCommand(task, tasksDir) {
  if (!task.check) return null;
  const candidate = resolveTaskPath('check', task.check, task, tasksDir);
  if (existsSync(candidate) && statSync(candidate).isFile()) {
    return { command: process.execPath, args: [candidate], path: candidate };
  }
  // Shell-command grader compatibility (upstream style), run from the worktree.
  return { command: '/bin/sh', args: ['-c', task.check], path: null };
}

function prepareWorktree(repoDir) {
  const parent = mkdtempSync(join(tmpdir(), 'ab-dsh-work-'));
  const work = join(parent, 'work');
  cpSync(repoDir, work, {
    recursive: true,
    filter: source => !/[\\/]\.git(?:[\\/]|$)/.test(source),
  });
  git(['init', '-q'], work);
  git(['config', 'user.email', 'bench@example.invalid'], work);
  git(['config', 'user.name', 'DSH Bench'], work);
  git(['add', '-A'], work);
  git(['commit', '-q', '-m', 'Base snapshot'], work);
  const baseSha = String(git(['rev-parse', 'HEAD'], work).stdout).trim();
  return { parent, work, baseSha };
}

function captureCandidatePatch(work, baseSha, outFile) {
  git(['add', '-A'], work);
  const result = git(['diff', '--cached', '--binary', baseSha], work, { allowFailure: true });
  writeFileSync(outFile, result.status === 0 ? result.stdout : '', 'utf8');
}

function writePhaseOverlay({ path, provider, modelId, effort, plugin, role, profilePath, specPath }) {
  const lines = [];
  lines.push('- id: agent-default-model');
  lines.push('  config:');
  lines.push(`    provider: ${yamlScalar(provider)}`);
  lines.push(`    model: ${yamlScalar(modelId)}`);
  if (effort) lines.push(`    reasoningEffort: ${yamlScalar(effort)}`);
  lines.push('- id: modulator');
  if (plugin) {
    lines.push('  config:');
    lines.push(`    profileSource: ${yamlScalar(profilePath)}`);
    lines.push(`    role: ${yamlScalar(role)}`);
    if (specPath) lines.push(`    specPath: ${yamlScalar(specPath)}`);
    lines.push('    shadow: false');
  } else {
    lines.push('  disabled: true');
  }
  writeFileSync(path, `${lines.join('\n')}\n`, 'utf8');
}

function phaseEnv(work, runDir, resultFile, checkReportFile, reviewFile, specInWork, opts) {
  const env = { ...process.env, DSH_HOME: opts.dshHome };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  delete env.GH_ENTERPRISE_TOKEN;
  return {
    ...env,
    AB_TASK_DIR: work,
    AB_WORK_DIR: work,
    AB_RUN_DIR: runDir,
    AB_RESULT_FILE: resultFile,
    AB_CHECK_REPORT: checkReportFile,
    AB_REVIEW_FILE: reviewFile,
    AB_TASK_SPEC: specInWork,
  };
}

function runDshPhase({
  dsh,
  work,
  args,
  prompt,
  stdoutFile,
  stderrFile,
  timeoutMs,
  env,
}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const started = Date.now();
    const child = spawn(dsh.command, [...dsh.prefixArgs, ...args], {
      cwd: work,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let killTimer = null;
    let timeoutTimer = null;
    const finish = (code, signal, error) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      try { writeFileSync(stdoutFile, stdout, 'utf8'); } catch { /* best effort */ }
      try { writeFileSync(stderrFile, stderr, 'utf8'); } catch { /* best effort */ }
      resolvePromise({
        code,
        signal,
        timedOut,
        wallMs: Date.now() - started,
        stdout,
        stderr,
        spawnError: error ? error.message : null,
      });
    };
    child.on('error', error => finish(null, null, error));
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('close', (code, signal) => finish(code, signal, null));
    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        killTree(child);
        killTimer = setTimeout(() => killTree(child, 'SIGKILL'), 5_000);
        // Do not let the fallback timer hold the process open.
        if (typeof killTimer.unref === 'function') killTimer.unref();
      }, timeoutMs);
    }
    child.stdin.on('error', () => { /* child may exit before reading stdin */ });
    child.stdin.end(prompt);
  });
}

function killTree(child, signal = 'SIGTERM') {
  if (!child || child.killed) return;
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

function runGrader({ task, tasksDir, work, runDir, resultFile, checkReportFile, reviewFile, specInWork, opts }) {
  const command = resolveCheckCommand(task, tasksDir);
  if (!command) return null;
  const env = phaseEnv(work, runDir, resultFile, checkReportFile, reviewFile, specInWork, opts);
  const started = Date.now();
  const result = spawnSync(command.command, command.args, {
    cwd: work,
    env,
    encoding: 'utf8',
    timeout: 120_000,
  });
  const checkLog = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const report = readJson(checkReportFile);
  const reportValid = report && typeof report === 'object' && Number.isFinite(report.total) && Number.isFinite(report.passed);
  const passed = result.status === 0
    && reportValid
    && report.total > 0
    && report.passed === report.total
    && Array.isArray(report.checks)
    && report.checks.every(check => check?.ok === true);
  return {
    exitCode: result.status,
    signal: result.signal,
    timedOut: result.error?.code === 'ETIMEDOUT',
    wallMs: Date.now() - started,
    log: checkLog,
    report: reportValid ? report : null,
    passed,
  };
}

function buildPrompt({ phaseKind, task, baseSha, workSpec, findings }) {
  if (phaseKind === 'build') return task.prompt;
  if (phaseKind === 'repair') {
    return [
      'A fresh-context review of your implementation returned needs-fix.',
      '',
      `Findings:\n${JSON.stringify(findings ?? [], null, 2)}`,
      '',
      'Fix every valid production defect cleanly without regressing existing tests, re-run verification, commit your edits, and call modulator_complete_build.',
    ].join('\n');
  }
  // review
  if (task.role === 'review') return task.prompt;
  return [
    `Perform a fresh-context code review of all changes since ${baseSha} (\`git diff ${baseSha}\` and any untracked files) against the specification (${workSpec}).`,
    'Inspect callers/producers outside the diff, run independent live verification probes against untested edge/fault clauses, and submit your verdict via modulator_complete_review.',
    'Use verdict "needs-fix" only for real production defects; ignore pure style issues.',
  ].join('\n');
}

function readReviewFromWork(work, reviewFile) {
  for (const candidate of [reviewFile, join(work, 'review.json')]) {
    if (!candidate || !existsSync(candidate)) continue;
    const parsed = parseReviewFile(readFileSync(candidate, 'utf8'));
    if (parsed) return parsed;
  }
  return null;
}

function applyReviewMetrics(metrics, review) {
  if (!review) return metrics;
  if (review.verdict) metrics.reviewVerdict = review.verdict;
  metrics.reviewFindings = review.findings ?? [];
  if (review.summary !== null && review.summary !== undefined) metrics.reviewSummary = review.summary;
  metrics.reviewSubmitted = true;
  return metrics;
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function runAttempt({
  task,
  arm,
  repeat,
  attemptIndex,
  opts,
  context,
}) {
  const { tasksDir, outDir, dsh, catalog, price, metadata, dshFlags } = context;
  const runDir = join(outDir, task.name, `${arm}-${repeat}`);
  mkdirSync(runDir, { recursive: true });
  const resultFile = join(runDir, 'result.json');
  const checkReportFile = join(runDir, 'check-report.json');
  const reviewFile = join(runDir, 'review.json');
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();

  const repoDir = resolveTaskPath('repo', task.repo, task, tasksDir);
  const specSource = resolveTaskPath('spec', task.spec, task, tasksDir);
  let prepared;
  try {
    prepared = prepareWorktree(repoDir);
  } catch (error) {
    const failure = {
      ...metadataBase(task, arm, repeat, opts, metadata),
      startedAt,
      finishedAt: new Date().toISOString(),
      wallMs: Date.now() - startedMs,
      status: 'infra',
      pass: false,
      infraError: true,
      infraErrorMessage: `worktree setup failed: ${error.message}`,
    };
    writeJson(resultFile, failure);
    return failure;
  }
  const { parent, work, baseSha } = prepared;
  let specInWork = join(work, task.spec);
  try {
    if (!existsSync(specInWork)) {
      if (!existsSync(specSource)) fail(`spec not found at ${specSource}`);
      const target = resolve(work, task.spec);
      if (!isAbsolute(task.spec) && target.startsWith(work + sep)) {
        mkdirSync(dirname(target), { recursive: true });
        cpSync(specSource, target);
        specInWork = target;
      } else {
        specInWork = join(work, 'spec.md');
        cpSync(specSource, specInWork);
      }
    }
    if (task.patch) {
      const patchPath = resolveTaskPath('patch', task.patch, task, tasksDir);
      if (!existsSync(patchPath)) fail(`review patch not found: ${patchPath}`);
      const applied = git(['apply', patchPath], work, { allowFailure: true });
      if (applied.status !== 0) {
        fail(`git apply failed: ${String(applied.stderr || applied.stdout).trim()}`);
      }
    }
  } catch (error) {
    const failure = {
      ...metadataBase(task, arm, repeat, opts, metadata),
      startedAt,
      finishedAt: new Date().toISOString(),
      wallMs: Date.now() - startedMs,
      status: 'infra',
      pass: false,
      infraError: true,
      infraErrorMessage: error.message,
    };
    writeJson(resultFile, failure);
    if (!opts.keep) rmSync(parent, { recursive: true, force: true });
    return failure;
  }

  const plan = planCodingPhases({ role: task.role, arm, reviewRepair: opts.reviewRepair });
  const phases = {};
  const phaseLogs = [];
  let currentPrompt = null;
  let repairsDone = 0;
  let wallClockExceeded = false;
  let stopped = false;

  const phasesToRun = [...plan];
  let reviewResult = null;

  for (let phaseIndex = 0; phaseIndex < phasesToRun.length && !stopped; phaseIndex += 1) {
    const phase = phasesToRun[phaseIndex];
    const now = Date.now();
    const remaining = opts.wallClockMs > 0 ? opts.wallClockMs - (now - context.startedMs) : 0;
    if (opts.wallClockMs > 0 && remaining <= 0) {
      wallClockExceeded = true;
      break;
    }
    const baseTimeout = phase.kind === 'review' ? opts.reviewTimeoutMs : opts.timeoutMs;
    const timeoutMs = remaining > 0 ? Math.min(baseTimeout, remaining) : baseTimeout;
    const phaseStartedAt = new Date().toISOString();
    const phaseStartedMs = Date.now();
    const overlayFile = join(runDir, `overlay-${phase.kind}.yml`);
    writePhaseOverlay({
      path: overlayFile,
      provider: context.provider,
      modelId: context.modelId,
      effort: context.effort,
      plugin: phase.plugin,
      role: phase.kind === 'review' ? 'review' : 'build',
      profilePath: context.profilePath,
      specPath: phase.plugin ? specInWork : null,
    });
    const prompt = phase.kind === 'repair'
      ? buildPrompt({
          phaseKind: 'repair',
          task,
          baseSha,
          workSpec: specInWork,
          findings: reviewResult?.reviewFindings ?? [],
        })
      : phase.kind === 'review'
        ? buildPrompt({ phaseKind: 'review', task, baseSha, workSpec: specInWork })
        : buildPrompt({ phaseKind: 'build', task, baseSha, workSpec: specInWork });
    currentPrompt = prompt;
    const stdoutFile = join(runDir, `${phase.kind}-stdout.jsonl`);
    const stderrFile = join(runDir, `${phase.kind}-stderr.log`);
    const args = [
      '--profile', opts.profileName,
      '--patch', context.dshPatchPath,
      '--patch', overlayFile,
      '--permission-mode', 'workspace-write',
      '--add-dir', join(work, '.git'),
      '--approval-policy', 'never',
      '--json', '-',
    ];
    const childEnv = phaseEnv(work, runDir, resultFile, checkReportFile, reviewFile, specInWork, opts);
    const run = await runDshPhase({
      dsh,
      work,
      args,
      prompt,
      stdoutFile,
      stderrFile,
      timeoutMs: timeoutMs > 0 ? timeoutMs : 0,
      env: childEnv,
    });
    if (opts.wallClockMs > 0 && Date.now() >= context.startedMs + opts.wallClockMs) {
      wallClockExceeded = true;
    }
    const metrics = extractMetricsFromJsonl(run.stdout);
    // Review completion may arrive via the plugin tool (profiled) or review.json (baseline task).
    if (phase.kind === 'review') {
      reviewResult = normalizeReviewPayload({
        verdict: metrics.reviewVerdict,
        findings: metrics.reviewFindings,
        summary: metrics.reviewSummary,
      });
      if (!metrics.reviewSubmitted) {
        const fileReview = readReviewFromWork(work, reviewFile);
        if (fileReview) {
          applyReviewMetrics(metrics, fileReview);
          reviewResult = fileReview;
        }
      }
      if (reviewResult) writeJson(reviewFile, reviewResult);
    }
    const classification = classifyPhase({
      exitCode: run.code,
      metrics,
      timedOut: run.timedOut,
      signal: run.signal,
    });
    const phaseMetrics = {
      ...metrics,
      kind: phase.kind,
      plugin: phase.plugin,
      exitCode: run.code,
      signal: run.signal,
      timedOut: run.timedOut,
      failureKind: classification.failureKind,
      completed: classification.completed && !run.timedOut,
      wallMs: run.wallMs,
      startedAt: phaseStartedAt,
      finishedAt: new Date().toISOString(),
      stdoutFile,
      stderrFile,
      overlayFile,
      parseErrors: metrics.parseErrors ?? 0,
    };
    if (run.spawnError) {
      phaseMetrics.spawnError = run.spawnError;
    }
    phases[phase.kind] = phaseMetrics;
    phaseLogs.push(readFileSync(stdoutFile, 'utf8').trimEnd());
    if (phase.kind === 'review' && task.role === 'build' && phase.plugin) {
      const canRepair = shouldRunRepair({
        role: task.role,
        arm,
        reviewRepair: opts.reviewRepair,
        reviewVerdict: reviewResult?.verdict ?? metrics.reviewVerdict,
        findings: reviewResult?.findings ?? metrics.reviewFindings,
        repairsDone,
        maxRepairs: opts.maxRepairs,
      });
      if (canRepair) {
        repairsDone += 1;
        phasesToRun.splice(phaseIndex + 1, 0, { kind: 'repair', plugin: true });
      }
    }
    if (run.timedOut || wallClockExceeded) {
      stopped = true;
    }
  }

  // If the wall clock stopped us before the build phase even started, create a
  // synthetic timeout record so the attempt is a failed attempt.
  if (wallClockExceeded && Object.keys(phases).length === 0) {
    phases.build = {
      kind: 'build',
      plugin: normalizeArm(arm) === 'dsh-profiled',
      exitCode: null,
      signal: 'SIGTERM',
      timedOut: true,
      failureKind: 'timeout',
      completed: false,
      wallMs: 0,
      turns: 0, steps: 0, toolCalls: 0, toolErrors: 0, errors: 0,
      inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
      usageEvents: 0, missingUsageEvents: 0, pluginToolCalls: 0, completeBuildCalls: 0, completeReviewCalls: 0,
      toolCallsByName: {}, finalReason: null, reviewVerdict: null, reviewFindings: [], reviewSummary: null,
      reviewSubmitted: false, pluginActivated: false, parseErrors: 0,
      stdoutFile: null, stderrFile: null, overlayFile: null,
      startedAt,
      finishedAt: new Date().toISOString(),
    };
  }

  // Merge phase event streams.
  const eventsText = `${phaseLogs.filter(Boolean).join('\n')}${phaseLogs.some(Boolean) ? '\n' : ''}`;
  writeFileSync(join(runDir, 'events.jsonl'), eventsText, 'utf8');

  const orderedPhases = Object.values(phases);
  const combined = mergePhaseMetrics(orderedPhases);
  combined.wallMs = Date.now() - startedMs;
  // Review extraction for build tasks: combined metrics should carry review payload.
  if (task.role === 'build') {
    const reviewPhase = phases.review;
    if (reviewPhase) {
      combined.reviewVerdict = reviewPhase.reviewVerdict ?? null;
      combined.reviewFindings = reviewPhase.reviewFindings ?? [];
      combined.reviewSummary = reviewPhase.reviewSummary ?? null;
      combined.reviewSubmitted = reviewPhase.reviewSubmitted === true;
    } else {
      combined.reviewVerdict = null;
      combined.reviewFindings = [];
      combined.reviewSummary = null;
      combined.reviewSubmitted = false;
    }
  }
  const costUsd = computeCost(combined, price);
  const infra = detectInfraError({ arm, phases: orderedPhases });
  const timedOut = orderedPhases.some(phase => phase.timedOut === true);
  const completed = !timedOut && !wallClockExceeded && combined.completed === true;
  const allPhasesCompleted = orderedPhases.every(phase => phase.completed === true && phase.exitCode === 0);

  const primaryPhase = phases.build ?? phases.review ?? orderedPhases[orderedPhases.length - 1];
  const baseResult = {
    ...metadataBase(task, arm, repeat, opts, metadata),
    harness: 'dsh',
    arm,
    repeat,
    startedAt,
    finishedAt: new Date().toISOString(),
    wallMs: combined.wallMs,
    status: 'pending',
    pass: false,
    dshExitCode: primaryPhase?.exitCode ?? null,
    exitCode: primaryPhase?.exitCode ?? null,
    dshSignal: primaryPhase?.signal ?? null,
    timedOut,
    wallClockExceeded,
    completed,
    allPhasesCompleted,
    buildCompleted: phases.build?.completed === true && phases.build?.exitCode === 0,
    reviewVerdict: combined.reviewVerdict ?? null,
    reviewFindings: combined.reviewFindings ?? [],
    reviewFindingsCount: Array.isArray(combined.reviewFindings) ? combined.reviewFindings.length : 0,
    reviewSummary: combined.reviewSummary ?? null,
    turns: combined.turns,
    steps: combined.steps,
    toolCalls: combined.toolCalls,
    toolErrors: combined.toolErrors,
    errors: combined.errors,
    pluginToolCalls: combined.pluginToolCalls,
    toolCallsByName: combined.toolCallsByName,
    inputTokens: combined.inputTokens,
    outputTokens: combined.outputTokens,
    totalTokens: combined.totalTokens,
    cacheReadTokens: combined.cacheReadTokens,
    cacheWriteTokens: combined.cacheWriteTokens,
    usageEvents: combined.usageEvents,
    missingUsageEvents: combined.missingUsageEvents,
    costUsd,
    pricing: price,
    phases: Object.fromEntries(
      Object.entries(phases).map(([name, phase]) => [name, stripEvents(phase)]),
    ),
    phaseOrder: orderedPhases.map(phase => phase.kind),
    dshRunFlags: dshFlags,
    command: metadata.command,
    infraError: infra.infraError,
    infraErrorMessage: infra.infraErrorMessage,
    ...(reviewResult ? { reviewSource: phases.review?.reviewSubmitted ? 'plugin-tool-or-file' : 'review.json' } : {}),
  };

  // Capture candidate patch before grading and before worktree cleanup.
  try {
    captureCandidatePatch(work, baseSha, join(runDir, 'candidate.patch'));
  } catch (error) {
    baseResult.infraError = true;
    baseResult.infraErrorMessage = `candidate patch capture failed: ${error.message}`;
  }

  // Preliminary result for graders that read AB_RESULT_FILE.
  writeJson(resultFile, baseResult);

  const grade = runGrader({
    task,
    tasksDir,
    work,
    runDir,
    resultFile,
    checkReportFile,
    reviewFile,
    specInWork,
    opts,
  });
  let passed = false;
  let gradedBy = 'check';
  let checkReport = null;
  if (grade) {
    passed = grade.passed;
    checkReport = grade.report;
    writeFileSync(join(runDir, 'check.log'), grade.log ?? '', 'utf8');
  } else if (task.expected_verdict) {
    gradedBy = 'expected_verdict';
    const verdict = baseResult.reviewVerdict;
    const files = baseResult.reviewFindings ?? [];
    passed = verdict === task.expected_verdict
      && (!Array.isArray(task.expected_findings) || task.expected_findings.every(pattern =>
        files.some(finding => new RegExp(pattern, 'i').test(JSON.stringify(finding)))));
  }
  const status = baseResult.infraError
    ? 'infra'
    : timedOut || wallClockExceeded
      ? 'timeout'
      : passed && completed
        ? 'completed'
        : 'failed';
  const finalResult = {
    ...baseResult,
    status,
    pass: !baseResult.infraError && passed && completed,
    gradedBy,
    ...(checkReport
      ? {
          checksPassed: checkReport.passed,
          checksTotal: checkReport.total,
          checks: checkReport.checks,
        }
      : {}),
  };
  writeJson(resultFile, finalResult);
  if (!opts.keep) rmSync(parent, { recursive: true, force: true });
  return finalResult;
}

function stripEvents(phase) {
  const { events, ...rest } = phase;
  return rest;
}

function metadataBase(task, arm, repeat, opts, metadata) {
  return {
    runId: metadata.runId,
    suite: metadata.suite,
    taskSetHash: metadata.taskSetHash,
    task: task.name,
    role: task.role,
    model: opts.model,
    modelId: metadata.modelId,
    reasoningEffort: metadata.effort,
    reasoningEffortRequested: metadata.requestedEffort,
    reasoningEffortNote: metadata.effortNote,
    profile: normalizeArm(arm) === 'dsh-profiled' ? metadata.profilePath : null,
    profilePath: metadata.profilePath,
    profileSha256: metadata.profileSha256,
    pluginVersion: metadata.pluginVersion,
    pluginCommit: metadata.pluginCommit,
    dshVersion: metadata.dshVersion,
    dshCommit: metadata.dshCommit,
    harnessCommit: metadata.dshCommit,
    neuralwattVersion: metadata.neuralwattVersion,
    pricingSource: metadata.pricingSource,
    operator: opts.operator,
    command: metadata.command,
  };
}

export async function runAbDsh(opts) {
  const tasksFile = resolve(opts.tasks);
  const tasksDir = dirname(tasksFile);
  const manifest = readJson(tasksFile);
  if (!manifest) fail(`could not read tasks manifest ${tasksFile}`);
  const tasks = validateTaskManifest(manifest, {
    existsSync,
    resolvePath: (value, task, label) => resolveTaskPath(label, value, task, tasksDir),
  }).tasks;

  const modelId = modelIdFromSelector(opts.model);
  const provider = opts.model.slice(0, opts.model.indexOf('/'));
  const profilePath = resolve(opts.profile || join(opts.profileDir, `neuralwatt-${modelId}.profile.json`));
  if (!existsSync(profilePath)) fail(`profile not found: ${profilePath}`);
  const profileSha256 = hashText(readFileSync(profilePath, 'utf8'));

  const catalogFile = opts.catalog || join(opts.dshHome, 'cache/dsh-neuralwatt/catalog.json');
  const catalog = existsSync(catalogFile) ? readJson(catalogFile) : null;
  const price = priceForModel(catalog, opts.model);
  const pricingSource = price
    ? `dsh-neuralwatt catalog ${catalogFile} fetchedAt=${price.catalogFetchedAt ? new Date(price.catalogFetchedAt).toISOString() : 'unknown'}`
    : `dsh-neuralwatt catalog unavailable (${catalogFile})`;
  const effort = resolveEffort(opts, catalog, opts.model);
  const dsh = resolveDshCommand(opts);
  const dshPatchPath = join(REPO_ROOT, 'bench/profiles/dsh-patch.yml');
  if (!existsSync(dshPatchPath)) fail(`missing shared DSH overlay ${dshPatchPath}`);
  const outDir = resolve(opts.out);
  mkdirSync(outDir, { recursive: true });

  const runId = opts.runId || `quick-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const dshRepo = resolve(opts.dshRepo);
  const dshVersion = readVersion(join(dshRepo, 'apps/cli/package.json'))
    || readVersion(join(dshRepo, 'package.json'));
  const dshCommit = String(git(['rev-parse', 'HEAD'], dshRepo, { allowFailure: true }).stdout || '').trim() || null;
  const pluginCommit = String(git(['rev-parse', 'HEAD'], REPO_ROOT, { allowFailure: true }).stdout || '').trim() || null;
  const pluginVersion = readVersion(join(REPO_ROOT, 'plugin/package.json'));
  const profilePkgDir = join(opts.dshHome, 'profiles', opts.profileName);
  const neuralwattVersion = readVersion(join(profilePkgDir, 'node_modules/dsh-neuralwatt/package.json'))
    || readJson(join(profilePkgDir, 'package.json'))?.dependencies?.['dsh-neuralwatt']
    || null;
  const command = `node bench/ab-dsh.mjs ${process.argv.slice(2).map(arg => (/\s/.test(arg) ? JSON.stringify(arg) : arg)).join(' ')}`.trim();
  const metadata = {
    runId,
    suite: manifest.suite ?? null,
    taskSetHash: computeTaskSetHash(tasksFile, tasks, tasksDir),
    modelId,
    provider,
    effort: effort.effort,
    requestedEffort: effort.requested,
    effortNote: effort.note,
    profilePath,
    profileSha256,
    pluginVersion,
    pluginCommit,
    dshVersion,
    dshCommit,
    neuralwattVersion,
    pricingSource,
    command,
  };
  const arms = resolveArms(opts.arm);
  const attempts = planAttempts({ tasks, arms, repeats: opts.repeat });
  const results = [];
  let wallClockHit = false;
  const contextBase = {
    tasksDir,
    outDir,
    dsh,
    catalog,
    price,
    metadata,
    dshPatchPath,
    profilePath,
    provider,
    modelId,
    effort: effort.effort,
    startedMs: Date.now(),
    dshFlags: `--profile ${opts.profileName} --patch bench/profiles/dsh-patch.yml --patch <overlay> --permission-mode workspace-write --add-dir <git-dir> --approval-policy never --json -`,
  };
  for (const attempt of attempts) {
    const remaining = opts.wallClockMs > 0 ? opts.wallClockMs - (Date.now() - contextBase.startedMs) : Infinity;
    if (remaining <= 0) {
      wallClockHit = true;
      break;
    }
    const context = { ...contextBase };
    const result = await runAttempt({
      task: attempt.task,
      arm: attempt.arm,
      repeat: attempt.repeat,
      attemptIndex: results.length,
      opts,
      context,
    });
    results.push(result);
    if (result.wallClockExceeded) {
      wallClockHit = true;
      break;
    }
  }
  const summary = {
    runId,
    outDir,
    model: opts.model,
    arms,
    attempts: attempts.length,
    completedAttempts: results.length,
    wallClockHit,
    wallClockMs: opts.wallClockMs,
    results: results.map(result => ({
      task: result.task,
      arm: result.arm,
      repeat: result.repeat,
      status: result.status,
      pass: result.pass,
      wallMs: result.wallMs,
      infraError: result.infraError ?? false,
    })),
  };
  writeJson(join(outDir, 'run-summary.json'), summary);
  return summary;
}
