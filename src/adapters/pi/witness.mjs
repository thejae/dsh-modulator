// Executable counterexamples ("witnesses") for a finished build.
// Another model looks for violations of the task in a disposable copy of the project and proves each
// one with a small probe. Modulator runs every probe again in a fresh copy and keeps only those that
// fail there on behavior. After the builder's repair it runs the same frozen probes once more.
// The copies protect the checkout from ordinary edits. They are not an OS sandbox.
import { execFile } from 'node:child_process';
import { constants, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { constants as osConstants } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { SECOND_LOOK_MAX_CHARS } from '../../harness/second-look.mjs';
import { isPathInsideDir } from '../../packs/local-files.mjs';
import { loadHostPi } from './host-pi.mjs';
import { openModelRuntime, resolveSessionModel, runInProcessSession } from './in-process-session.mjs';
import { clipText, createIsolatedWorkspace, resolveExternalBaseDir } from './isolated-review.mjs';
import { spawnPi, stopPi } from './pi-process.mjs';
import { extraCheckModel, hasChange, parseModelJson, runPiOnce } from './spawn-review.mjs';

export const WITNESS_MARK = '[modulator witness]';
export const WITNESS_REPLAY_MARK = '[modulator witness: replay]';
const CLOSING = 'Verify each observation against the specification, fix any genuine defect, and leave code that already follows the specification as it is. Do not modify the witness files.';

/** How long each other model may search. */
export const WITNESS_TIMEOUT_MS = 10 * 60_000;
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

/** The absolute paths on lines of the `.pth` files in the site folder `dir`. */
function pathLines(dir) {
  let names;
  try { names = readdirSync(dir); } catch { return []; }
  return names.filter(name => name.endsWith('.pth')).flatMap(name => {
    try { return readFileSync(join(dir, name), 'utf8').split(/\r?\n/); } catch { return []; }
  }).map(line => line.trim()).filter(line => isAbsolute(line));
}

/**
 * Folders of the copy `cwd` to put first on `PYTHONPATH`. A copied virtual environment keeps the
 * `.pth` files of an editable install, which name folders of the checkout it was created in, so
 * Python would import the checkout's code instead of the copy's. The copy's own folders are named
 * instead. The top folder is left out: `PYTHONPATH` precedes the standard library, so a project
 * file there could hide one of its modules, and Python already starts in that folder.
 */
export function editableCopyPaths(cwd) {
  const paths = [];
  for (const venv of ['.venv', 'venv']) {
    const dir = join(cwd, venv);
    let activate = '';
    for (const file of [join(dir, 'bin', 'activate'), join(dir, 'Scripts', 'activate')]) {
      try { activate = readFileSync(file, 'utf8'); break; } catch { /* Not this layout. */ }
    }
    // Python's venv leaves simple paths unquoted. Read only literal assignments.
    const assignment = /^[ \t]*(?:export[ \t]+)?VIRTUAL_ENV=(?:(['"])(.+?)\1|([\w@%+=:,./\\-]+))[ \t]*$/m.exec(activate);
    const created = assignment?.[2] ?? assignment?.[3];
    if (!created || !isAbsolute(created)) continue;
    const origin = dirname(created);
    if (resolve(origin) === resolve(cwd)) continue;
    let sites = [];
    try { sites = readdirSync(join(dir, 'lib')).map(name => join(dir, 'lib', name, 'site-packages')); } catch { /* Windows layout. */ }
    sites.push(join(dir, 'Lib', 'site-packages'));
    for (const line of sites.flatMap(pathLines)) {
      const inside = relative(origin, line);
      if (!inside || inside.startsWith('..') || isAbsolute(inside)) continue;
      const mapped = join(cwd, inside);
      if (existsSync(mapped) && !paths.includes(mapped)) paths.push(mapped);
    }
  }
  return paths;
}

/**
 * The environment for a process in a copy. It names neither the builder's checkout nor its Git index,
 * and has no Modulator settings. Credentials are left out, except those of the provider of `model`.
 */
export function isolatedEnv(env, cwd, model = null) {
  const provider = model?.split('/', 1)[0].toLowerCase();
  const allowed = provider ? credentialNames(provider) : [];
  const kept = Object.entries(env).filter(([name, value]) =>
    !/^(?:GIT_|(?:PI_)?MODULATOR_)|^(?:OLDPWD|INIT_CWD)$/.test(name) &&
    !URL_WITH_PASSWORD.test(value ?? '') && (!CREDENTIAL_NAME.test(name) || allowed.includes(name)));
  const result = Object.fromEntries(kept);
  // An editable Python install names folders of the checkout. The copy's own folders come first, and
  // bytecode files must not be written to the checkout if it is still reached.
  const python = editableCopyPaths(cwd);
  if (python.length) result.PYTHONPATH = [...python, result.PYTHONPATH].filter(Boolean).join(delimiter);
  return { ...result, PWD: cwd, PYTHONDONTWRITEBYTECODE: '1' };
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
async function copyProject({ root, baseSha, baseline, scratchDir, signal }) {
  signal.throwIfAborted();
  const workspace = withoutIndexRefresh(() => createIsolatedWorkspace({ cwd: root, scratchDir, sessionId: 'copy', baseSha, baseline }));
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
async function runProbe(probe, { root, baseSha, baseline, scratchDir, signal, env, probeTimeoutMs, firstRun = false }) {
  restoreProbe(probe);
  const copy = await copyProject({ root, baseSha, baseline, scratchDir, signal });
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

// ---------------- Running a search ----------------

// Both ways take the same request: send `prompt` to `model` in the copy `cwd`, pass each finished message
// to `onMessage`, and end every process that the search started. Commands get `env` without the checkout,
// and `marks`. They resolve to `{ error, usage }`.

// Pi reads more output of a command that ended while something in the background keeps it open, until it is quiet this long.
const OUTPUT_GRACE_MS = 100;

/**
 * Pi's `bash` tool, running its commands with `env` alone. What a command leaves in the background lives
 * until `stop`, so that a server started by one command can be used by the next.
 */
export function searchShell(piAgent, cwd, env, { waitForJobs = !POSIX } = {}) {
  const children = new Set();
  const groups = new Set(); // Of shells that ended and left processes behind.
  let stopped = false;

  // The `env` that Pi passes here is this process's whole environment, credentials included, so it is not used.
  function exec(command, dir, { onData, signal, timeout }) {
    return new Promise((resolvePromise, reject) => {
      if (stopped || signal?.aborted) return reject(new Error('aborted'));
      // Windows taskkill /T needs a live parent. Report the command status before waiting for
      // background jobs. Bash combines command output on stdout and keeps the original stderr
      // for the status, so commands may still redirect their own stdout and stderr.
      const script = waitForJobs ? `exec 9>&2 2>&1
trap 'printf "%d\\n" "$?" >&9; wait' EXIT
${command}` : command;
      const child = spawnPi('bash', ['-c', script], { cwd: dir, env, detached: POSIX, stdio: ['ignore', 'pipe', 'pipe'] });
      children.add(child);
      let ended = false;
      let timedOut = false;
      let grace = null;
      let status;
      let settled = false;
      const end = () => {
        ended = true;
        stopPi(child);
      };
      const timer = timeout > 0 && setTimeout(() => {
        timedOut = true;
        end();
      }, Math.min(timeout * 1000, 2 ** 31 - 1));
      signal?.addEventListener('abort', end, { once: true });
      const settle = () => {
        settled = true;
        clearTimeout(timer);
        clearTimeout(grace);
        signal?.removeEventListener('abort', end);
        child.stdout?.destroy();
        child.stderr?.destroy();
      };
      const finish = () => {
        if (settled) return;
        settle();
        if (signal?.aborted) reject(new Error('aborted'));
        else if (timedOut) reject(new Error(`timeout:${timeout}`)); // Pi's tool reads the seconds from this.
        else resolvePromise({ exitCode: status ?? child.exitCode ?? 128 + (osConstants.signals[child.signalCode] ?? 0) });
      };
      if (waitForJobs && child.stderr) {
        createInterface({ input: child.stderr }).on('line', line => {
          if (settled) return;
          if (!/^\d+$/.test(line)) return onData(Buffer.from(line + '\n'));
          status = Number(line);
          grace ??= setTimeout(finish, OUTPUT_GRACE_MS);
        });
      }
      for (const stream of waitForJobs ? [child.stdout] : [child.stdout, child.stderr]) {
        stream?.on('data', chunk => {
          onData(chunk);
          if (!ended) grace?.refresh();
        });
      }
      child.once('error', error => {
        settle();
        reject(error);
      });
      child.once('exit', () => {
        if (!settled) grace ??= setTimeout(finish, OUTPUT_GRACE_MS);
        // Windows can reuse the PID of an ended shell, and finds nothing that the shell left.
        if (!POSIX) return children.delete(child);
        try {
          process.kill(-child.pid, 0);
          groups.add(child.pid);
        } catch { /* Nothing is left in its group. */ }
      });
      child.once('close', finish);
    });
  }

  return {
    tool: piAgent.createBashToolDefinition(cwd, { operations: { exec }, exposeSessionEnvironment: false }),
    stop() {
      if (stopped) return;
      stopped = true;
      if (stopPi(...children)) return;
      // No process table. If the exited shell's PID is occupied again, the group number may
      // belong to a new launch. Only signal the group when the old leader is still absent.
      for (const group of groups) {
        try { process.kill(group, 0); } catch (error) {
          if (error.code !== 'ESRCH') continue;
          try { process.kill(-group, 'SIGKILL'); } catch { /* Already gone. */ }
        }
      }
    },
  };
}

/**
 * Pi runs `rg` and `fd` for `grep` and `find` with this process's whole environment. Where a file in the copy
 * could start in their place, through a relative folder on PATH or because Windows looks in the current
 * folder first, the search does without these two tools.
 */
function searchTools() {
  const safe = POSIX && (process.env.PATH ?? '').split(delimiter).every(dir => isAbsolute(dir));
  return ['read', 'bash', 'write', ...(safe ? ['grep', 'find'] : []), 'ls'];
}

/**
 * The default way to run a search: a Pi conversation inside this process. The model request is made
 * here, so the commands of the search get no credential at all. An extension passes its own `piAgent`,
 * `modelRegistry` and model. Other callers use the installed Pi and the logins that it has saved.
 */
export function searchInSession({ piAgent = null, modelRegistry = null, currentModel = null } = {}) {
  return async ({ model, thinking, cwd, env, marks, prompt, signal, onMessage }) => {
    const pi = piAgent ?? (await loadHostPi()).piAgent;
    const { modelRuntime, close } = await openModelRuntime(pi, modelRegistry);
    let shell = null;
    try {
      const resolved = resolveSessionModel({ piAgent: pi, modelRuntime, reference: model, current: currentModel });
      let result = resolved;
      if (!resolved.error) {
        shell = searchShell(pi, cwd, { ...isolatedEnv(env, cwd), ...marks });
        result = await runInProcessSession({
          piAgent: pi, modelRuntime, cwd, model: resolved.model, thinking,
          tools: searchTools(), customTools: [shell.tool], input: prompt, signal, onMessage,
        });
      }
      const { error, usage } = result;
      return { error: error && `Pi could not run the search: ${error}`, usage };
    } finally {
      shell?.stop();
      await close();
    }
  };
}

/**
 * The other way: start the program named `pi` on PATH. dsh uses it so as not to load Pi into itself, and
 * Claude Code puts its own program of that name there. The program gets the credential of its provider.
 */
export async function searchWithPiProgram({ model, thinking, cwd, env, marks, prompt, signal, onMessage }) {
  const { launchError, code, reason, stderr, usage } = await runPiOnce([
    '--mode', 'json', '--no-session', '--no-approve', '--no-extensions', '--no-mcp', '--no-skills',
    '--no-prompt-templates', '--no-themes', '--no-context-files', '--tools', 'read,bash,write,grep,find,ls',
    // Pi can treat a qualified name alone as a model ID on another signed-in provider.
    ...(model.includes('/') ? ['--provider', model.split('/', 1)[0]] : []),
    '--model', model, ...(thinking ? ['--thinking', thinking] : []), '-p',
  ], { cwd, env: { ...isolatedEnv(env, cwd, model), ...marks }, input: prompt, signal, onMessage });
  const error = launchError !== undefined ? `Pi did not start: ${launchError}`
    : code !== 0 ? `Pi exited (${code ?? reason}) ${stderr}`.trim() : null;
  return { error, usage };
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
      try { return parseModelJson(text.slice(start, i + 1)); } catch { return null; }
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

/** Why a reply without a readable list was skipped, with its end, because the reply itself is not kept. */
function noListReason(message) {
  const text = (Array.isArray(message?.content) ? message.content : []).filter(block => block?.type === 'text').map(block => block.text).join('\n').trim();
  const tail = oneLine(text.slice(-300).replace(/^[\udc00-\udfff]/, ''), 300);
  const reason = oneLine(String(message?.stopReason ?? ''), 100);
  const stopped = reason && reason !== 'stop' ? ` (stop reason: ${reason})` : '';
  return `the reply had no list of witnesses${stopped}${tail && `. It ended with: ${tail}`}`;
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
 * `runSearch` is how the other model runs, see "Running a search".
 */
export async function findWitnesses({
  root, baseSha = null, baseline = null, scratchDir = null, model: reference, thinking: buildThinking = null, task = '',
  reviewDepth = 0, remainingMs = Infinity, signal = null, env = process.env, probeTimeoutMs = PROBE_TIMEOUT_MS,
  timeoutMs = WITNESS_TIMEOUT_MS, runSearch = searchInSession(),
}) {
  const { model, thinking } = extraCheckModel(reference, buildThinking, { workload: 'witness' });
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
    if (!baseline && !await hasChange(root, { baseSha, signal: limit })) return { skipped: 'there is no change to check' };
    container = realpathSync.native(await mkdtemp(join(resolveExternalBaseDir(scratchDir, root, 'witness'), 'pass-')));
    const witnessDir = join(container, 'probes');
    await mkdir(witnessDir);
    const project = { root, baseSha, baseline, scratchDir: container, signal: limit };
    adversary = await copyProject(project);

    const searchTimeout = AbortSignal.timeout(timeoutMs);
    // A Modulator that the other model starts must not start more reviews.
    const depth = String(reviewDepth + 1);
    let listed = null;
    let reply = null;
    const { error, usage } = await runSearch({
      model, thinking, cwd: adversary.path, env, prompt: searchPrompt({ task, witnessDir }),
      marks: { MODULATOR_REVIEW_DEPTH: depth },
      signal: AbortSignal.any([limit, searchTimeout]),
      onMessage(message) {
        if (message?.role !== 'assistant') return;
        reply = message;
        listed = parseWitnessReply(message);
      },
    });
    if (usage) spent = { usage };
    limit.throwIfAborted();
    if (searchTimeout.aborted) return { skipped: `it took more than ${timeoutMs} ms`, ...spent };
    if (error) return { skipped: error, ...spent };
    if (!listed) return { skipped: noListReason(reply), ...spent };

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
 * that still fail, or to `{ skipped }`. An optional `invalid` count records inconclusive probes separately
 * so callers can tell a clean pass from a probe that could no longer load. Never rejects.
 */
export async function replayWitnesses(found, {
  root, baseSha = null, baseline = null, remainingMs = Infinity, signal = null, env = process.env, probeTimeoutMs = PROBE_TIMEOUT_MS,
}) {
  const { limit, why } = limitTo(remainingMs, signal);
  try {
    const witnesses = [];
    let invalid = 0;
    for (const probe of found.witnesses) {
      const scratchDir = dirname(dirname(probe.path));
      const run = await runProbe(probe, { root, baseSha, baseline, scratchDir, signal: limit, env, probeTimeoutMs });
      if (run.status === 'probe-invalid') invalid++;
      else if (['failed', 'timeout'].includes(run.status)) witnesses.push({ ...probe, run });
    }
    return invalid ? { witnesses, invalid } : { witnesses };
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

const RE_NODE_INTERNAL_LINE =
  /^\s+at\s+.*(?:\(node:internal\/|node:internal\/|\(node:diagnostics_channel|node:async_hooks).*$|^Node\.js v\d+\.\d+/;
const CONE_SKIP_DIRS = new Set([
  '.git', 'node_modules', '_build', 'deps', 'dist', 'build', 'out',
  'target', '.next', '.nuxt', '.cache', 'vendor', 'coverage', 'tmp',
]);
const CONE_JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);

function pruneInternalFrames(rawOutput) {
  const cleaned = cleanBlock(rawOutput);
  if (!cleaned) return '';
  const kept = [];
  for (const line of cleaned.split('\n')) {
    if (RE_NODE_INTERNAL_LINE.test(line)) continue;
    kept.push(line);
  }
  return kept.join('\n').trim();
}

function extractFailingProbeWindow(witness, windowLines = 10) {
  const code = cleanBlock(witness?.code ?? '');
  if (!code) return null;
  const codeLines = code.split('\n');
  const out = cleanBlock(witness?.run?.output ?? '');
  const probeBase = witness?.path ? basename(witness.path) : '';

  let failLine = -1;
  if (probeBase) {
    const escaped = probeBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = new RegExp(`${escaped}:(\\d+)(?::\\d+)?`).exec(out);
    if (m) failLine = Number(m[1]);
  }
  if (failLine < 1) {
    const m2 = /at\s+[^\n]*?:(\d+):\d+/.exec(pruneInternalFrames(out));
    if (m2) failLine = Number(m2[1]);
  }
  if (failLine < 1 || failLine > codeLines.length) {
    for (let i = codeLines.length - 1; i >= 0; i -= 1) {
      if (/\bassert\b/.test(codeLines[i])) {
        failLine = i + 1;
        break;
      }
    }
  }
  if (failLine < 1) failLine = 1;

  const start = Math.max(1, failLine - Math.floor(windowLines * 0.65));
  const end = Math.min(codeLines.length, start + windowLines - 1);
  const numbered = codeLines
    .slice(start - 1, end)
    .map((ln, idx) => `${start + idx === failLine ? '>' : ' '} ${start + idx}: ${ln}`)
    .join('\n');
  return { failLine, start, end, snippet: numbered };
}

function collectWitnessCheckoutJsFiles(cwd) {
  if (!cwd || typeof cwd !== 'string') return null;
  const files = new Map();
  const stack = [''];
  while (stack.length > 0 && files.size < 320) {
    const relDir = stack.pop();
    const absDir = relDir ? join(cwd, relDir) : cwd;
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (!CONE_SKIP_DIRS.has(ent.name) && !ent.name.startsWith('.')) stack.push(rel);
        continue;
      }
      if (!ent.isFile() || !CONE_JS_EXTS.has(extname(ent.name).toLowerCase())) continue;
      try {
        const abs = join(cwd, rel);
        const st = lstatSync(abs);
        if (st.size > 160 * 1024) continue;
        const text = readFileSync(abs, 'utf8');
        if (!text.includes('\u0000')) files.set(rel, text);
      } catch {
        continue;
      }
    }
  }
  return files;
}

function indexToLine(source, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function extractBalancedBraceBlock(text, openIdx) {
  let depth = 0;
  let inStr = null;
  let esc = false;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(openIdx, i + 1);
    }
  }
  return text.slice(openIdx);
}

function resolveCheckoutRelPath(fromRelDir, spec, fileSet) {
  const cleanSpec = spec.replace(/^\.\//, '');
  const parts = [];
  const baseSegs = fromRelDir ? `${fromRelDir}/${spec}`.split('/') : cleanSpec.split('/');
  for (const seg of baseSegs) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  const stem = parts.join('/');
  const candidates = [stem, `${stem}.mjs`, `${stem}.js`, `${stem}.ts`, `${stem}/index.mjs`, `${stem}/index.js`];
  return candidates.find((c) => fileSet.has(c)) ?? null;
}

function resolveExportDef(relPath, symbolName, filesMap, seen = new Set()) {
  const visitKey = `${relPath}::${symbolName}`;
  if (seen.has(visitKey)) return null;
  seen.add(visitKey);
  const src = filesMap.get(relPath);
  if (!src) return null;
  const fileSet = new Set(filesMap.keys());
  const dir = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';

  const fnRx = new RegExp(
    `export\\s+(?:async\\s+)?function\\s+${symbolName}\\s*\\([^)]*\\)\\s*\\{|` +
      `export\\s+const\\s+${symbolName}\\s*=\\s*(?:async\\s*)?\\([^)]*\\)\\s*=>\\s*\\{`,
  );
  const m = fnRx.exec(src);
  if (m) {
    const braceIdx = m.index + m[0].lastIndexOf('{');
    return {
      path: relPath,
      name: symbolName,
      line: indexToLine(src, m.index),
      body: extractBalancedBraceBlock(src, braceIdx),
      source: src,
    };
  }
  for (const rm of src.matchAll(/export\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    const nextP = resolveCheckoutRelPath(dir, rm[2], fileSet);
    if (!nextP) continue;
    for (const item of rm[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      const sm = /^([A-Za-z0-9_$]+)(?:\s+as\s+([A-Za-z0-9_$]+))?$/.exec(item);
      if (sm && (sm[2] || sm[1]) === symbolName) {
        const hit = resolveExportDef(nextP, sm[1], filesMap, seen);
        if (hit) return hit;
      }
    }
  }
  for (const wm of src.matchAll(/export\s*\*\s*from\s*['"]([^'"]+)['"]/g)) {
    const nextP = resolveCheckoutRelPath(dir, wm[1], fileSet);
    if (!nextP) continue;
    const hit = resolveExportDef(nextP, symbolName, filesMap, seen);
    if (hit) return hit;
  }
  return null;
}

function resolveProbeCheckoutCone(probeCode, filesMap) {
  if (!filesMap || filesMap.size === 0 || !probeCode) return null;
  const fileSet = new Set(filesMap.keys());
  const code = String(probeCode);
  const cones = [];
  for (const im of code.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    const spec = im[2].replace(/^(?:\.\.\/)+/, '').replace(/^\.\//, '');
    const entryFile = resolveCheckoutRelPath('', spec, fileSet);
    if (!entryFile) continue;
    for (const item of im[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      const sm = /^([A-Za-z0-9_$]+)(?:\s+as\s+([A-Za-z0-9_$]+))?$/.exec(item);
      if (!sm) continue;
      const sym = sm[1];
      const def = resolveExportDef(entryFile, sym, filesMap);
      if (!def) continue;
      const callees = [];
      const visited = new Set([`${def.path}::${def.name}`]);
      const walk = (curDef, depth) => {
        if (depth >= 2) return;
        const dir = curDef.path.includes('/') ? curDef.path.slice(0, curDef.path.lastIndexOf('/')) : '';
        for (const subIm of curDef.source.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
          const targetP = resolveCheckoutRelPath(dir, subIm[2], fileSet);
          if (!targetP) continue;
          for (const subItem of subIm[1].split(',').map((s) => s.trim()).filter(Boolean)) {
            const subM = /^([A-Za-z0-9_$]+)(?:\s+as\s+([A-Za-z0-9_$]+))?$/.exec(subItem);
            if (!subM) continue;
            const local = subM[2] || subM[1];
            const esc = local.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            if (!new RegExp(`\\b${esc}\\s*\\(`).test(curDef.body)) continue;
            const subDef = resolveExportDef(targetP, subM[1], filesMap);
            if (!subDef) continue;
            const k = `${subDef.path}::${subDef.name}`;
            if (visited.has(k)) continue;
            visited.add(k);
            callees.push(subDef);
            walk(subDef, depth + 1);
          }
        }
      };
      walk(def, 0);
      const calleeList = callees.slice(0, 5).map((c) => `${c.path}:L${c.line} (${c.name})`);
      cones.push(
        calleeList.length > 0
          ? `${sym} -> ${def.path}:L${def.line} -> [${calleeList.join(', ')}]`
          : `${sym} -> ${def.path}:L${def.line}`,
      );
    }
  }
  return cones.length > 0 ? `Checkout target cone: ${cones.join(' | ')}` : null;
}

/** Preserve AssertionError head, +/- diffs, and top app frames alongside tail summary within max chars. */
export function failureOutput({ run }, max) {
  const raw = cleanBlock(run?.output ?? '');
  const how = run.status === 'timeout' ? 'It did not end within the time limit.' : `It failed with ${run.code === null ? 'a signal' : `exit code ${run.code}`}.`;
  if (!raw) return `${how} There was no output.`;

  const pruned = pruneInternalFrames(raw);
  if (pruned.length <= max) {
    return `${how} Output:\n${codeBlock(pruned)}`;
  }

  const lines = pruned.split('\n');
  const sep = '\n[... middle cut by Modulator ...]\n';
  const headBudget = Math.max(120, Math.floor((max - sep.length) * 0.68));
  const tailBudget = Math.max(60, max - sep.length - headBudget);

  let headPart = pruned.slice(0, headBudget);
  const missingFrames = lines.filter((ln) => /^\s+at\s+/.test(ln) && !headPart.includes(ln.trim()));
  if (missingFrames.length > 0) {
    const frameBlock = `\n${missingFrames.slice(0, 3).join('\n')}`;
    if (frameBlock.length < Math.floor(headBudget * 0.45)) {
      headPart = `${pruned.slice(0, headBudget - frameBlock.length)}${frameBlock}`;
    }
  }

  const tailPart = pruned.slice(-tailBudget).replace(/^[\udc00-\udfff]/, '');
  const body = `${headPart}${sep}${tailPart}`.slice(0, max);
  return `${how} Output:\n${codeBlock(body)}`;
}

/** Show the verified probes as observations that the builder judges, not as orders. */
export function formatWitnessMessage({ model, witnesses }, { cwd = null } = {}) {
  const one = witnesses.length === 1;
  const filesMap = cwd ? collectWitnessCheckoutJsFiles(cwd) : null;
  return [
    `${WITNESS_MARK} A separate verifier (${model}) tested your current changes against the task. Modulator ran ${one ? 'its probe' : 'its probes'} again in a fresh copy of the project, and ${one ? 'it' : `these ${witnesses.length}`} still failed:`,
    ...witnesses.map((witness, i) => {
      const cone = filesMap ? resolveProbeCheckoutCone(witness.code, filesMap) : null;
      const cleanedCode = cleanBlock(witness.code ?? '');
      const win = cleanedCode.length > 2400 ? extractFailingProbeWindow(witness, 12) : null;
      return [
        `${i + 1}. ${oneLine(witness.summary || 'No summary given.', 600)}`,
        witness.section && `Section: ${oneLine(witness.section, 200)}`,
        witness.quote && `Specification: "${oneLine(witness.quote, 500)}"`,
        cone,
        `Command, from the root of the repository: ${oneLine(witness.runCmd, 500)}`,
        `Probe, saved outside the project as ${witness.path}${witness.relDest ? ` and run as ${oneLine(witness.relDest, 300)}` : ''}:`,
        codeBlock(clipText(cleanedCode, 2400)),
        win && `Failing probe assertion window (lines ${win.start}-${win.end}):\n${codeBlock(win.snippet)}`,
        failureOutput(witness, 1000),
      ].filter(Boolean).join('\n');
    }),
    'If you copy a probe into the project to run it, remove the copy before you finish.',
    CLOSING,
  ].join('\n\n');
}

/** Show only what still fails after the repair, preserving specification quote, assertion window, and checkout cone. */
export function formatReplayMessage({ witnesses }, total, { cwd = null } = {}) {
  const filesMap = cwd ? collectWitnessCheckoutJsFiles(cwd) : null;
  return [
    `${WITNESS_REPLAY_MARK} Modulator ran the same ${total === 1 ? 'probe' : `${total} probes`} on your updated changes. Still failing: ${witnesses.length} of ${total}.`,
    ...witnesses.map((witness, i) => {
      const cone = filesMap ? resolveProbeCheckoutCone(witness.code, filesMap) : null;
      const win = extractFailingProbeWindow(witness, 10);
      return [
        `${i + 1}. ${oneLine(witness.summary || 'No summary given.', 600)}`,
        witness.quote && `Specification: "${oneLine(witness.quote, 500)}"`,
        cone,
        `Command, from the root of the repository: ${oneLine(witness.runCmd, 500)}`,
        `Probe: ${witness.path}`,
        win && `Failing probe assertion window (lines ${win.start}-${win.end}):\n${codeBlock(win.snippet)}`,
        failureOutput(witness, 1500),
      ].filter(Boolean).join('\n');
    }),
    CLOSING,
  ].join('\n\n');
}
