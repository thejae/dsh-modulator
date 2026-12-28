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

// Inspect only complete lines evicted between the two original windows.
// Keep whole records and copy short slices before saving them, so a small
// excerpt can't retain a stream buffer. All input remains untrusted text.
const FAILURE = /^\s*(?:---\s+FAIL:|not ok\b|FAIL\b|✖|✗|panic:|AssertionError\b|error\[E\d+\])|\berror TS\d{4,5}\b/;
const DETAIL = /^\s*(?:location:|(?:expected|actual|received|left|right|got|want)\s*:|\S+\.go:\d+:|--> |\S.* !== )/i;
const RECORD_BYTES = 1024;
const MAX_RECORDS = 8;

class EvictedFailures {
  partial = '';
  records = [];
  pending = new Map();
  current = null;

  constructor(atLineStart) {
    this.skip = !atLineStart;
  }

  push(chunk) {
    for (let from = 0; from < chunk.length;) {
      if (this.records.length === MAX_RECORDS && !this.current) return;
      const nl = chunk.indexOf('\n', from);
      const end = nl < 0 ? chunk.length : nl;
      if (this.partial.length + end - from > RECORD_BYTES) this.skip = true;
      if (!this.skip) this.partial += chunk.slice(from, end);
      if (nl < 0) {
        // Detach a pending slice from the stream chunk. An eviction can
        // split a surrogate pair, so preserve the original code units.
        this.partial = this.skip ? '' : Buffer.from(this.partial, 'utf16le').toString('utf16le');
        break;
      }
      if (!this.skip) this.observe(this.partial.replace(/\r$/, ''));
      else {
        this.current = null;
        this.pending.clear();
      }
      this.partial = '';
      this.skip = false;
      from = nl + 1;
    }
  }

  keep(text) {
    if (this.records.length === MAX_RECORDS || Buffer.byteLength(text) > RECORD_BYTES) return false;
    this.records.push(Buffer.from(text).toString());
    return true;
  }

  observe(line) {
    if (line.startsWith('{')) {
      this.current = null;
      this.goEvent(line);
    } else if (FAILURE.test(line)) {
      this.current = null;
      if (this.keep(line)) this.current = { lines: 0, details: 0 };
    } else if (this.current) {
      // TAP can put expected/actual after timing metadata and error text.
      // Look through 18 lines, retaining only up to eight relevant ones.
      const block = this.current;
      if (++block.lines > 18 || /^\s*(?:ok \d|# Subtest:|--- PASS|=== RUN|PASS\b|✔|✓)/.test(line)) {
        this.current = null;
      } else if (DETAIL.test(line)) {
        const index = this.records.length - 1;
        const next = this.records[index] + '\n' + line;
        if (Buffer.byteLength(next) <= RECORD_BYTES) this.records[index] = Buffer.from(next).toString();
        if (++block.details === 8) this.current = null;
      }
    }
  }

  // go test -json emits source output *before* the failure. Never join
  // packages or invocations, or save a passing test's output as a failure.
  goEvent(line) {
    let row;
    try { row = JSON.parse(line); } catch { return; }
    const { Package, Test, Action, Output } = row;
    if (!Package || !Test || typeof Package !== 'string' || typeof Test !== 'string') return;
    const key = JSON.stringify([Package, Test]);
    if (Buffer.byteLength(key) > RECORD_BYTES) return;
    if (Action === 'run') {
      this.pending.delete(key);
      if (this.pending.size === MAX_RECORDS) this.pending.delete(this.pending.keys().next().value);
      this.pending.set(key, { source: '', continuation: false });
    } else if (this.pending.has(key)) {
      const record = this.pending.get(key);
      if (Action === 'output' && typeof Output === 'string') {
        if (!record.source && Buffer.byteLength(line) <= RECORD_BYTES && /^\s*\S+_test\.go:\d+:/.test(Output)) {
          record.source = Buffer.from(line).toString();
          record.continuation = Output.trimEnd().endsWith(':');
        } else if (record.continuation) {
          const next = record.source + '\n' + line;
          if (Buffer.byteLength(next) <= RECORD_BYTES) record.source = Buffer.from(next).toString();
          record.continuation = false;
        }
      }
      if (['fail', 'pass', 'skip'].includes(Action)) {
        if (Action === 'fail' && record.source) this.keep(record.source + '\n' + line);
        this.pending.delete(key);
      }
    }
  }
}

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
    let failures;
    let timedOut = false;
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', chunk => {
        total += chunk.length;
        const room = KEEP_CHARS - head.length;
        head += chunk.slice(0, room);
        tail += chunk.slice(room);
        if (tail.length > KEEP_CHARS) {
          failures ??= new EvictedFailures(head.endsWith('\n'));
          failures.push(tail.slice(0, -KEEP_CHARS));
          tail = tail.slice(-KEEP_CHARS);
        }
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
        ...(exitCode > 0 && !timedOut && !signal?.aborted && failures?.records.length
          ? { retainedFailures: failures.records } : {}),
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
