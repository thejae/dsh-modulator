// The harness's only tool: one command, one fresh shell, one bounded result.
import { spawn, spawnSync } from 'node:child_process';

export const BASH_TOOL = Object.freeze({
  name: 'bash',
  description: 'Run a command in a fresh bash shell in the working directory. Returns stdout and stderr together.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string' },
      timeout_s: { type: 'integer', minimum: 1, maximum: 86400, description: 'Seconds before the command is killed. Default 120.' },
    },
    required: ['command'],
    additionalProperties: false,
  },
});

const KEEP_CHARS = 32 * 1024;

// Keys on disk stay readable by any command, so this only keeps them out of
// `env` output and child processes. It is not a sandbox.
export function shellEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) =>
    !/(KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS)$/i.test(name) &&
    !/^GIT_(DIR|WORK_TREE|INDEX_FILE)$/.test(name)));
}

function killGroup(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      const killed = spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 });
      if (killed.status !== 0) process.kill(pid, 'SIGKILL');
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch { /* The group already exited. */ }
}

/** Run one command. `groups` collects process groups that outlive their command. */
export function runBash({ command, timeoutS = 120, cwd, signal, groups }) {
  return new Promise(resolve => {
    const child = spawn('bash', ['-c', command], {
      cwd, env: shellEnv(), detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let head = '';
    let tail = '';
    let total = 0;
    let timedOut = false;
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        total += chunk.length;
        const room = KEEP_CHARS - head.length;
        head += chunk.slice(0, room);
        tail = (tail + chunk.slice(room)).slice(-KEEP_CHARS);
      });
    }
    const abort = () => killGroup(child.pid);
    const timer = setTimeout(() => { timedOut = true; abort(); }, timeoutS * 1000);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();

    let settled = false;
    const settle = (exitCode, failure) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      child.stdout.destroy();
      child.stderr.destroy();
      if (child.pid && process.platform !== 'win32') {
        try {
          process.kill(-child.pid, 0);
          groups?.add(child.pid);
        } catch { /* Nothing was left running. */ }
      }
      const omitted = total - head.length - tail.length;
      const status = failure ?? (timedOut ? `Killed after ${timeoutS} s.` : exitCode ? `Exit code ${exitCode}` : '');
      resolve({
        text: [
          head + (omitted > 0 ? `\n[${omitted} characters omitted. Redirect output to a file to read all of it.]\n` : '') + tail,
          status,
        ].filter(Boolean).join('\n') || '(no output)',
        exitCode, timedOut, truncated: omitted > 0, cancelled: Boolean(signal?.aborted),
      });
    };
    child.once('error', error => settle(null, `Could not start bash: ${error.message}`));
    child.once('close', code => settle(code));
    // A background process can hold the pipes open after the shell exits.
    child.once('exit', code => setTimeout(settle, 250, code));
  });
}

export function killGroups(groups) {
  for (const pid of groups) killGroup(pid);
}
