// Executable counterexamples ("witnesses") for a finished build.
// Another model looks for violations of the task in a disposable copy of the project and proves each
// one with a small probe. Modulator runs every probe again in a fresh copy and keeps only those that
// fail there on behavior. After the builder's repair it runs the same frozen probes once more.
// The copies protect the checkout from ordinary edits. They are not an OS sandbox.
import { execFile } from 'node:child_process';
import { constants, existsSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { promisify } from 'node:util';
import { SECOND_LOOK_MAX_CHARS } from '../../harness/second-look.mjs';
import { isPathInsideDir } from '../../packs/local-files.mjs';
import { clipText, createIsolatedWorkspace, resolveExternalBaseDir } from './isolated-review.mjs';
import { spawnPi, stopPi } from './pi-process.mjs';
import { extraCheckModel, hasChange, runPiOnce } from './spawn-review.mjs';

export const WITNESS_MARK = '[modulator witness]';
export const WITNESS_REPLAY_MARK = '[modulator witness: replay]';
const CLOSING = 'Verify each observation against the specification, fix any genuine defect, and leave code that already follows the specification as it is. Do not modify the witness files.';

const DEFAULT_SEARCH_TIMEOUT_MS = 10 * 60_000;
const PROBE_TIMEOUT_MS = 90_000;
const MAX_WITNESSES = 3;
const MAX_PROBE_BYTES = 256 * 1024;
const MAX_OUTPUT_CHARS = 200_000;

const execFileAsync = promisify(execFile);
const POSIX = process.platform !== 'win32';

// ---------------- Environment ----------------

const CREDENTIAL_NAME = /(?:^|_)(?:API_?KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|PAT|DSN|COOKIE)(?:_|$)|^(?:SSH_AUTH_SOCK|PGPASSWORD|PGPASSFILE|MYSQL_PWD)$/i;
const URL_WITH_PASSWORD = /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^/\s@]+@/i;
// Pi providers with credentials other than the usual PROVIDER_API_KEY or PROVIDER_TOKEN.
const PROVIDER_CREDENTIALS = new Map([
  ['anthropic', ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_IDENTITY_TOKEN_FILE']],
  ['azure', ['AZURE_OPENAI_API_KEY']],
  ['azure-openai-responses', ['AZURE_OPENAI_API_KEY']],
  ['github-copilot', ['COPILOT_GITHUB_TOKEN']],
  ['google', ['GEMINI_API_KEY']],
  ['google-vertex', ['GOOGLE_CLOUD_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS']],
  ['amazon-bedrock', ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK',
    'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AWS_CONTAINER_CREDENTIALS_FULL_URI']],
  ['vercel-ai-gateway', ['AI_GATEWAY_API_KEY']],
  ['huggingface', ['HF_TOKEN']],
  ['moonshotai', ['MOONSHOT_API_KEY']],
  ['moonshotai-cn', ['MOONSHOT_API_KEY']],
  ['opencode-go', ['OPENCODE_API_KEY']],
  ['kimi-coding', ['KIMI_API_KEY']],
  ['qwen-token-plan', ['QWEN_TOKEN_PLAN_TEAM_API_KEY', 'QWEN_TOKEN_PLAN_API_KEY']],
  ['qwen-token-plan-cn', ['QWEN_TOKEN_PLAN_TEAM_CN_API_KEY', 'QWEN_TOKEN_PLAN_CN_API_KEY']],
  ['qwen-token-plan-individual', ['QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY', 'QWEN_TOKEN_PLAN_API_KEY']],
  ['qwen-token-plan-individual-cn', ['QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY', 'QWEN_TOKEN_PLAN_CN_API_KEY']],
  ['cloudflare-workers-ai', ['CLOUDFLARE_API_KEY']],
  ['cloudflare-ai-gateway', ['CLOUDFLARE_API_KEY']],
]);

/** The environment variables that can hold a credential of `provider`. */
export function credentialNames(provider) {
  const prefix = provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  return PROVIDER_CREDENTIALS.get(provider) ?? [prefix + '_API_KEY', prefix + '_TOKEN'];
}

/**
 * The environment for a process in a copy. It names neither the builder's checkout nor its Git index,
 * and has no Modulator settings. Credentials are left out, except those of the provider of `model`.
 */
export function isolatedEnv(env, cwd, model = null) {
  const provider = model?.split('/', 1)[0].toLowerCase();
  const allowed = provider ? credentialNames(provider) : [];
  const kept = Object.entries(env).filter(([name, value]) =>
    !/^(?:GIT_|(?:PI_|DSH_|OPENCODE_|CLAUDE_)?MODULATOR_)|^(?:OLDPWD|INIT_CWD)$/.test(name) &&
    !URL_WITH_PASSWORD.test(value ?? '') && (!CREDENTIAL_NAME.test(name) || allowed.includes(name)));
  // An editable Python install leads to the checkout, which must not get bytecode files.
  return { ...Object.fromEntries(kept), PWD: cwd, PYTHONDONTWRITEBYTECODE: '1' };
}

// ---------------- Disposable copies ----------------

// Git ignores installed dependencies, but probes need them. Nothing else that Git ignores is copied,
// because it can hold secrets, such as `.env`.
const DEPENDENCY_DIRS = new Set(['node_modules', '.venv', 'venv', 'vendor', 'deps', '_build']);
// Only saves time and can be many gigabytes, so it is copied only where the file system shares the data.
const LARGE_BUILD_DIR = 'target';

/** `git diff` in the checkout would otherwise write refreshed file times to its index. `run` is synchronous. */
function withoutIndexRefresh(run) {
  const count = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? '0', 10) || 0;
  const patch = {
    GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: 'diff.autoRefreshIndex', [`GIT_CONFIG_VALUE_${count}`]: 'false',
  };
  const before = Object.keys(patch).map(name => [name, process.env[name]]);
  Object.assign(process.env, patch);
  try {
    return run();
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

async function copyFolder(from, to, signal) {
  const sharedOnly = basename(to) === LARGE_BUILD_DIR;
  try {
    if (!POSIX) throw new Error('No cp command');
    // Much faster than Node for many files. Where the file system can, the copy shares the data.
    const flags = process.platform === 'darwin' ? ['-Rpc'] : ['-Rp', `--reflink=${sharedOnly ? 'always' : 'auto'}`];
    await execFileAsync('cp', [...flags, from, to], { signal });
  } catch {
    signal.throwIfAborted();
    await rm(to, { recursive: true, force: true });
    if (sharedOnly) return;
    await cp(from, to, {
      recursive: true, verbatimSymlinks: true, preserveTimestamps: true, mode: constants.COPYFILE_FICLONE,
      filter() {
        signal.throwIfAborted();
        return true;
      },
    });
  }
}

/** A fresh copy of the project with the builder's current changes and the installed dependencies. */
async function copyProject({ root, baseSha, scratchDir, signal }) {
  signal.throwIfAborted();
  const workspace = withoutIndexRefresh(() => createIsolatedWorkspace({ cwd: root, scratchDir, sessionId: 'copy', baseSha }));
  const remove = () => rm(workspace.containerPath, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  try {
    if (workspace.kind !== 'git_worktree') throw new Error('there is no Git commit to compare the change with');
    const path = realpathSync.native(workspace.workspacePath);
    const { stdout } = await execFileAsync('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], {
      cwd: root, signal, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    // A dependency folder can also be a link to another checkout, which the copy must not write to.
    for (const listed of [...stdout.split('\0'), ...workspace.omittedLinks]) {
      const name = listed.replace(/\/$/, '');
      if (!DEPENDENCY_DIRS.has(basename(name)) && basename(name) !== LARGE_BUILD_DIR) continue;
      const from = await realpath(join(root, name)).catch(() => null);
      if (!from || !(await stat(from)).isDirectory() || existsSync(join(path, name))) continue;
      await mkdir(dirname(join(path, name)), { recursive: true });
      await copyFolder(from, join(path, name), signal);
    }
    return { path, remove };
  } catch (error) {
    await remove();
    throw error;
  }
}

// ---------------- Probes ----------------

/** The real path of `path` if it is a small regular file inside one of `dirs`, and otherwise null. */
function probeFileInside(path, dirs) {
  try {
    const real = realpathSync.native(path);
    return dirs.some(dir => realpathSync.native(dir) === dir && isPathInsideDir(real, dir)) ? real : null;
  } catch {
    return null;
  }
}

/** Find the probe that the other model names. It can only be in its probe folder or in its copy. */
export async function resolveProbeFile({ file, relDest = '' }, { witnessDir, advRepo }) {
  const candidates = [
    isAbsolute(file) ? file : null,
    join(witnessDir, file), join(witnessDir, basename(file)), join(advRepo, file),
    relDest ? join(advRepo, relDest) : null,
  ];
  for (const candidate of candidates.filter(Boolean)) {
    const real = probeFileInside(candidate, [witnessDir, advRepo]);
    const info = real && await stat(real);
    if (info?.isFile() && info.nlink === 1 && info.size <= MAX_PROBE_BYTES) return real;
  }
  return null;
}

/** Where a probe goes in the copy `repo`, or null if `relDest` leads out of it or into Git's own files. */
export function probeDestination(repo, relDest) {
  if (isAbsolute(relDest) || win32.isAbsolute(relDest) || relDest.includes('\0') ||
      relDest.split(/[\\/]/).some(part => part === '..' || part.toLowerCase() === '.git')) return null;
  const path = resolve(repo, relDest);
  try {
    return path !== resolve(repo) && isPathInsideDir(path, repo) ? path : null;
  } catch {
    return null; // A link without a target.
  }
}

// A probe that did not compile or load says nothing about the change.
const RE_INVALID_PROBE = new RegExp([
  'SyntaxError:', 'ERR_MODULE_NOT_FOUND', 'ERR_UNKNOWN_FILE_EXTENSION', 'Cannot find module', 'Failed to resolve import', 'error TS\\d+:',
  'ModuleNotFoundError:', 'ImportError:', 'IndentationError:', 'errors? during collection', 'no tests ran',
  'CompileError', 'Compilation error', 'UndefinedFunctionError', 'TokenMissingError',
  'could not compile', 'error\\[E0', 'cannot find package', 'no required module provides package',
  '\\[(?:build|setup) failed\\]', '^# command-line-arguments$', 'command not found',
].join('|'), 'm');
// A command that was stopped here had not started the probe yet.
const RE_STILL_BUILDING = /^\s*(?:Compiling|Building|Checking|Downloading|Downloaded|Updating|Fetching|Blocking)\b[^\n]*$/;

/** Read one probe run as `passed`, `probe-invalid`, `failed` or `timeout`. The last two are evidence. */
export function classifyProbe({ launchError, code, timedOut, output }) {
  if (launchError !== undefined) return 'probe-invalid';
  if (timedOut) return RE_STILL_BUILDING.test(output.trimEnd().split('\n').at(-1)) ? 'probe-invalid' : 'timeout';
  if (code === 0) return 'passed';
  // A shell exits with 126 or 127 if it cannot run the command, whatever the language of its message.
  return code === 126 || code === 127 || RE_INVALID_PROBE.test(output) ? 'probe-invalid' : 'failed';
}

/** Run a shell command to its end or the time limit, and stop everything that it started. */
function runCommand(command, { cwd, env, timeoutMs, signal }) {
  return new Promise((resolvePromise, reject) => {
    let child;
    try {
      child = spawnPi('bash', ['-c', command], { cwd, env, detached: POSIX, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      return resolvePromise({ launchError: error.message, output: '' });
    }
    let output = '';
    let timedOut = false;
    const stop = () => stopPi(child);
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    signal.addEventListener('abort', stop, { once: true });
    const settle = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    };
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-MAX_OUTPUT_CHARS); });
    }
    child.once('error', error => {
      settle();
      resolvePromise({ launchError: error.message, output });
    });
    // A server that the probe left running would keep its output open.
    child.once('exit', stop);
    child.once('close', code => {
      settle();
      if (signal.aborted) reject(signal.reason);
      else resolvePromise({ code, timedOut, output });
    });
  });
}

// The model and builder can both reach this path. Its parent was canonical when we froze it.
// Recreate the directory entry so neither a symlink nor a hard link can redirect the write.
function restoreProbe({ path, code }) {
  if (realpathSync.native(dirname(path)) !== dirname(path)) throw new Error('The probe folder changed');
  try {
    unlinkSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  writeFileSync(path, code, { flag: 'wx', mode: 0o755 });
}

/** Run one frozen probe in its own fresh copy. The first run must not replace a file of the project. */
async function runProbe(probe, { root, baseSha, scratchDir, signal, env, probeTimeoutMs, firstRun = false }) {
  restoreProbe(probe);
  const copy = await copyProject({ root, baseSha, scratchDir, signal });
  try {
    if (probe.relDest) {
      const dest = probeDestination(copy.path, probe.relDest);
      if (!dest || (firstRun && existsSync(dest))) return { status: 'probe-invalid', output: '' };
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, probe.code, { mode: 0o755 });
    }
    // A project script run by the probe must not start another billed witness check.
    const result = await runCommand(probe.runCmd, {
      cwd: copy.path, env: { ...isolatedEnv(env, copy.path), MODULATOR_REVIEW_DEPTH: '1' }, timeoutMs: probeTimeoutMs, signal,
    });
    const output = result.output.replaceAll(copy.path, '.');
    return { status: classifyProbe({ ...result, output }), code: result.code, output };
  } finally {
    await copy.remove();
  }
}

// ---------------- Search ----------------

/** What the other model is asked to do. A host that runs the search itself uses this too. */
export function searchPrompt({ task, witnessDir }) {
  return [
    'An engineer implemented the task at the end of this message. This repository is a disposable copy of their work. The implementation is everything that differs from HEAD: see `git status --short` and `git diff HEAD`.',
    'You are an independent adversarial verification engineer. Your only goal is to find out whether the implementation concretely violates the task. Do not fix it.',
    [
      '1. Read the task, every changed or added file, and the code they work with.',
      '2. Hunt for concrete violations that the author\'s own tests often miss:',
      '   - Exact specified values and errors, null, empty or missing values, and cases that must be refused.',
      '   - Boundary limits, ordering, and how several rules combine.',
      '   - Faults, retries, cancellation, cleanup, and whether asynchronous work ends.',
      '   - Path and input checks, immutability, and state that must stay consistent over repeated operations.',
      `3. For each suspected violation write one small, self-contained probe, ${MAX_WITNESSES} at most, in the language and with the test runner or interpreter that this repository already uses. Save it in ${JSON.stringify(witnessDir)}. If it must be inside the repository to import code or to run, copy it to a new path there too, and give that path as rel_dest. Use no absolute paths, no network, and no other helper files.`,
      '4. Run each probe from the root of the repository. Keep it only if it compiles and loads cleanly, ends within a minute, and fails on an assertion that an explicit requirement of the task supports. Do not assert illustrative examples or internal details that the task does not specify. Drop every probe that passes or cannot run.',
      '5. If the implementation follows the task, keep no probe and return {"witnesses": []}. That is a normal result.',
    ].join('\n'),
    'Finish with JSON only:\n{"witnesses": [{"file": "path of the saved probe", "rel_dest": "new path in the repository where it must be to run, or an empty string", "run_cmd": "shell command, run from the root of the repository", "section": "section of the specification, or an empty string", "spec_quote": "short exact quote of the requirement", "summary": "what happens instead of what is required"}]}',
    `<task>\n${task}\n</task>`,
  ].join('\n\n');
}

/** The complete JSON object that starts at `start`, or null. */
function jsonObjectAt(text, start) {
  let depth = 0;
  let quoted = false;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '\\') i += 1;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{') depth += 1;
    else if (char === '}' && (depth -= 1) === 0) {
      try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; }
    }
  }
  return null;
}

/** The witnesses that a final reply lists, or null if the reply has no such list. */
export function parseWitnessReply(message) {
  if (message?.role !== 'assistant' || message.stopReason !== 'stop' || !Array.isArray(message.content)) return null;
  const text = message.content.filter(block => block?.type === 'text').map(block => block.text).join('\n');
  for (const { index } of text.matchAll(/\{\s*"witnesses"\s*:/g)) {
    const listed = jsonObjectAt(text, index)?.witnesses;
    if (!Array.isArray(listed)) continue;
    const field = (witness, name) => typeof witness[name] === 'string' ? witness[name].trim() : '';
    return listed.filter(witness => witness && typeof witness === 'object').map(witness => ({
      file: field(witness, 'file'), relDest: field(witness, 'rel_dest'), runCmd: field(witness, 'run_cmd'),
      section: field(witness, 'section'), quote: field(witness, 'spec_quote'), summary: field(witness, 'summary'),
    })).filter(witness => witness.file && witness.runCmd).slice(0, MAX_WITNESSES);
  }
  return null;
}

/** Take a copy of the probe that no longer refers to the other model's own copy of the project. */
async function freezeProbe(witness, index, { witnessDir, advRepo }) {
  const source = await resolveProbeFile(witness, { witnessDir, advRepo });
  if (!source) return null;
  const local = text => text.replaceAll(advRepo, '.');
  const inRepo = isPathInsideDir(source, advRepo);
  return {
    ...witness,
    runCmd: local(witness.runCmd),
    // A probe that was only saved in the repository runs from that place.
    relDest: witness.relDest || (inRepo ? relative(advRepo, source) : ''),
    path: inRepo ? join(witnessDir, `probe-${index + 1}-${basename(source)}`) : source,
    code: local(await readFile(source, 'utf8')),
  };
}

function searchTimeoutMs(env) {
  const value = Number(env.PI_MODULATOR_WITNESS_TIMEOUT_MS ?? env.MODULATOR_WITNESS_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_SEARCH_TIMEOUT_MS;
}

/** Abort with the caller's signal or at the end of the build's time. `why` says which it was. */
function limitTo(remainingMs, signal) {
  const signals = [signal, remainingMs < 2 ** 31 && AbortSignal.timeout(Math.max(0, Math.floor(remainingMs)))].filter(Boolean);
  const limit = signals.length ? AbortSignal.any(signals) : new AbortController().signal;
  return { limit, why: () => signal?.aborted ? 'it was cancelled' : 'the time limit was reached' };
}

/**
 * Let `model` look for counterexamples to the change in `root`. Resolves to `{ model, witnesses, dispose }`
 * with the probes that also failed here, or to `{ skipped }` with the reason, both with `usage` if a
 * request was made. The caller must call `dispose` when it no longer needs the probes. Never rejects.
 */
export async function findWitnesses({
  root, baseSha = null, scratchDir = null, model: reference, thinking: buildThinking = null, task = '',
  reviewDepth = 0, remainingMs = Infinity, signal = null, env = process.env, probeTimeoutMs = PROBE_TIMEOUT_MS,
}) {
  const { model, thinking } = extraCheckModel(reference, buildThinking, { workload: 'witness', env });
  if (!task.trim()) return { skipped: 'there is no spec and no user message to compare the change with' };
  const { limit, why } = limitTo(remainingMs, signal);
  let container = null;
  let adversary = null;
  let spent = {};
  const dispose = () => {
    if (!container) return;
    try { rmSync(container, { recursive: true, force: true }); } catch { /* Outside the project, so it does no harm. */ }
  };
  let found = null;
  try {
    limit.throwIfAborted();
    if (task.length > SECOND_LOOK_MAX_CHARS) return { skipped: 'the task is too large for one request' };
    if (!await hasChange(root, { baseSha, signal: limit })) return { skipped: 'there is no change to check' };
    container = realpathSync.native(await mkdtemp(join(resolveExternalBaseDir(scratchDir, root, 'witness'), 'pass-')));
    const witnessDir = join(container, 'probes');
    await mkdir(witnessDir);
    const project = { root, baseSha, scratchDir: container, signal: limit };
    adversary = await copyProject(project);

    const timeoutMs = searchTimeoutMs(env);
    const searchTimeout = AbortSignal.timeout(timeoutMs);
    // A Modulator in the other model's own Pi sessions must not start more reviews.
    const depth = String(reviewDepth + 1);
    let listed = null;
    const { launchError, code, reason, stderr, usage } = await runPiOnce([
      '--mode', 'json', '--no-session', '--no-approve', '--no-extensions', '--no-mcp', '--no-skills',
      '--no-prompt-templates', '--no-themes', '--no-context-files', '--tools', 'read,bash,write,grep,find,ls',
      // Pi can treat a qualified name alone as a model ID on another signed-in provider.
      ...(model.includes('/') ? ['--provider', model.split('/', 1)[0]] : []),
      '--model', model, ...(thinking ? ['--thinking', thinking] : []), '-p',
    ], {
      cwd: adversary.path, input: searchPrompt({ task, witnessDir }), signal: AbortSignal.any([limit, searchTimeout]),
      env: { ...isolatedEnv(env, adversary.path, model), MODULATOR_REVIEW_DEPTH: depth, PI_MODULATOR_REVIEW_DEPTH: depth },
      stopLeftovers: true,
      onMessage(message) {
        if (message?.role === 'assistant') listed = parseWitnessReply(message);
      },
    });
    if (usage) spent = { usage };
    limit.throwIfAborted();
    if (searchTimeout.aborted) return { skipped: `it took more than ${timeoutMs} ms`, ...spent };
    if (launchError !== undefined) return { skipped: `Pi did not start: ${launchError}`, ...spent };
    if (code !== 0) return { skipped: `Pi exited (${code ?? reason}) ${stderr}`.trim(), ...spent };
    if (!listed) return { skipped: 'the reply had no list of witnesses', ...spent };

    const witnesses = [];
    for (const [index, witness] of listed.entries()) {
      const probe = await freezeProbe(witness, index, { witnessDir, advRepo: adversary.path });
      if (!probe) continue;
      const run = await runProbe(probe, { ...project, env, probeTimeoutMs, firstRun: true }).catch(error => {
        limit.throwIfAborted();
        return { status: 'probe-invalid', output: String(error?.message ?? error) };
      });
      if (['failed', 'timeout'].includes(run.status)) witnesses.push({ ...probe, run });
    }
    found = { model, witnesses, dispose, ...spent };
    return found;
  } catch (error) {
    return { skipped: limit.aborted ? why() : String(error?.message ?? error), ...spent };
  } finally {
    await adversary?.remove();
    if (!found?.witnesses.length) dispose();
  }
}

/**
 * Run the frozen probes again on the builder's current changes. Resolves to `{ witnesses }` with those
 * that still fail, or to `{ skipped }`. A probe that can no longer load does not count. Never rejects.
 */
export async function replayWitnesses(found, {
  root, baseSha = null, remainingMs = Infinity, signal = null, env = process.env, probeTimeoutMs = PROBE_TIMEOUT_MS,
}) {
  const { limit, why } = limitTo(remainingMs, signal);
  try {
    const witnesses = [];
    for (const probe of found.witnesses) {
      const scratchDir = dirname(dirname(probe.path));
      const run = await runProbe(probe, { root, baseSha, scratchDir, signal: limit, env, probeTimeoutMs });
      if (['failed', 'timeout'].includes(run.status)) witnesses.push({ ...probe, run });
    }
    return { witnesses };
  } catch (error) {
    return { skipped: limit.aborted ? why() : String(error?.message ?? error) };
  }
}

// ---------------- Messages ----------------

// The other model wrote this text. On one line it cannot pass for a message from Modulator.
export function oneLine(text, max) {
  return clipText(text.replace(/\s+/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim(), max);
}

function cleanBlock(text) {
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').trim();
}

/** A code block whose fence is longer than any run of backticks inside. */
function codeBlock(text) {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

/** The end of the output, where runners print what failed. */
export function failureOutput({ run }, max) {
  const text = cleanBlock(run.output);
  const how = run.status === 'timeout' ? 'It did not end within the time limit.' : `It failed with ${run.code === null ? 'a signal' : `exit code ${run.code}`}.`;
  if (!text) return `${how} There was no output.`;
  return `${how} Output:\n${codeBlock(text.length > max ? `[... cut by Modulator] ${text.slice(-max).replace(/^[\udc00-\udfff]/, '')}` : text)}`;
}

/** Show the verified probes as observations that the builder judges, not as orders. */
export function formatWitnessMessage({ model, witnesses }) {
  const one = witnesses.length === 1;
  return [
    `${WITNESS_MARK} A separate verifier (${model}) tested your current changes against the task. Modulator ran ${one ? 'its probe' : 'its probes'} again in a fresh copy of the project, and ${one ? 'it' : `these ${witnesses.length}`} still failed:`,
    ...witnesses.map((witness, i) => [
      `${i + 1}. ${oneLine(witness.summary || 'No summary given.', 600)}`,
      witness.section && `Section: ${oneLine(witness.section, 200)}`,
      witness.quote && `Specification: "${oneLine(witness.quote, 500)}"`,
      `Command, from the root of the repository: ${oneLine(witness.runCmd, 500)}`,
      `Probe, saved outside the project as ${witness.path}${witness.relDest ? ` and run as ${oneLine(witness.relDest, 300)}` : ''}:`,
      codeBlock(clipText(cleanBlock(witness.code), 2400)),
      failureOutput(witness, 1000),
    ].filter(Boolean).join('\n')),
    'If you copy a probe into the project to run it, remove the copy before you finish.',
    CLOSING,
  ].join('\n\n');
}

/** Show only what still fails after the repair. */
export function formatReplayMessage({ witnesses }, total) {
  return [
    `${WITNESS_REPLAY_MARK} Modulator ran the same ${total === 1 ? 'probe' : `${total} probes`} on your updated changes. Still failing: ${witnesses.length} of ${total}.`,
    ...witnesses.map((witness, i) => [
      `${i + 1}. ${oneLine(witness.summary || 'No summary given.', 600)}`,
      `Command, from the root of the repository: ${oneLine(witness.runCmd, 500)}`,
      `Probe: ${witness.path}`,
      failureOutput(witness, 1500),
    ].join('\n')),
    CLOSING,
  ].join('\n\n');
}
