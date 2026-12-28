import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';

function isNodeScript(file) {
  if (/\.[cm]?js$/i.test(file)) return true;
  if (extname(file)) return false;
  const fd = openSync(file, 'r');
  try {
    const head = Buffer.alloc(128);
    const count = readSync(fd, head);
    return /^#!.*\bnode\b/i.test(head.toString('utf8', 0, count));
  } finally {
    closeSync(fd);
  }
}

// Both global npm prefixes and local node_modules/.bin shims point to a
// package bin. Use that entry directly so cmd.exe never parses Pi arguments.
function npmPiEntry(shim) {
  if (basename(shim).toLowerCase() !== 'pi.cmd') return null;
  const dir = dirname(shim);
  const modules = basename(dir) === '.bin' ? dirname(dir) : join(dir, 'node_modules');
  const root = join(modules, '@earendil-works', 'pi-coding-agent');
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.pi;
    if (pkg.name !== '@earendil-works/pi-coding-agent' || !bin) return null;
    const entry = join(root, bin);
    if (statSync(entry).isFile()) return entry;
  } catch { /* Missing or invalid npm installation. */ }
  return null;
}

// Each launch gets its own environment value, which the commands Pi starts
// inherit. It identifies a background command after its shell has exited and
// the parent link to Pi is gone.
const launchMarkers = new WeakMap();

export function spawnPi(bin, args, options, platform = process.platform) {
  if (platform !== 'win32') {
    const id = randomUUID();
    const env = { ...(options.env ?? process.env), PI_LAUNCH_ID: id };
    // ps renders spaces inside environment values and between variables alike.
    // Require independent corroboration if a diagnostic value quotes the ID.
    if (platform !== 'linux') env.PI_LAUNCH_GUARD = randomUUID();
    const child = spawn(bin, args, { ...options, env });
    launchMarkers.set(child, {
      marker: 'PI_LAUNCH_ID=' + id,
      guard: env.PI_LAUNCH_GUARD && 'PI_LAUNCH_GUARD=' + env.PI_LAUNCH_GUARD,
    });
    return child;
  }
  const env = options.env ?? process.env;
  const path = env.PATH ?? env.Path ?? '';
  const paths = /[\\/]/.test(bin) ? [resolve(bin)] : path.split(';')
    .map(dir => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(isAbsolute)
    .map(dir => join(dir, bin));
  for (const base of paths) {
    const candidates = extname(base) ? [base] : [base + '.exe', base + '.cmd', base + '.mjs', base + '.js', base + '.cjs', base];
    for (const file of candidates) {
      if (!statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
      if (/\.(cmd|bat)$/i.test(file)) {
        const entry = npmPiEntry(file);
        if (!entry) throw new Error('Unsupported Pi batch wrapper. Use a Pi executable or Node script.');
        return spawn(process.execPath, [entry, ...args], options);
      }
      if (isNodeScript(file)) return spawn(process.execPath, [file, ...args], options);
      if (extname(file)) return spawn(file, args, options);
    }
  }
  throw new Error('Pi executable not found. Check the Pi path or install the Pi CLI.');
}

// A closing terminal or repeated Ctrl+C signals ps as well as its caller. Run it
// again: an empty list would leave Pi's commands running. A timeout sets error.
// On a busy Mac, ps can need more than five seconds to list every environment.
function runPs(args) {
  let ps;
  do {
    ps = spawnSync('ps', args, { encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
  } while (!ps.error && ['SIGHUP', 'SIGINT', 'SIGTERM'].includes(ps.signal));
  return ps;
}

// Returns [] when the process table is unavailable, for example inside a macOS
// sandbox, which refuses to run ps.
function listProcesses(launches) {
  const byMarker = new Map(launches.map(launch => [launch.marker, launch]));
  if (process.platform === 'linux') {
    // Minimal containers have no ps.
    let names;
    try { names = readdirSync('/proc'); } catch { return []; }
    return names.filter(name => /^\d+$/.test(name)).flatMap(name => {
      try {
        const stat = readFileSync(`/proc/${name}/stat`, 'latin1');
        const [ppid, pgid] = stat.slice(stat.lastIndexOf(')') + 4).split(' ').map(Number);
        let env = '';
        try { env = readFileSync(`/proc/${name}/environ`, 'latin1'); } catch { /* Another user's process. */ }
        return [{ pid: Number(name), ppid, pgid, marked: env.split('\0').some(entry => byMarker.has(entry)) }];
      } catch {
        return []; // Exited during the scan.
      }
    });
  }
  // Compare the same process with and without -E. Only the appended
  // environment can identify an orphan. Ignore missing or changed commands.
  const format = ['-ww', '-o', 'pid=,ppid=,pgid=,command='];
  const ps = runPs(['-A', '-E', ...format]);
  if (ps.status !== 0) return [];
  const candidates = new Map();
  const rows = ps.stdout.split('\n').filter(Boolean).map(line => {
    const [pid, ppid, pgid] = line.trim().split(/\s+/, 3).map(Number);
    const row = { pid, ppid, pgid, marked: false };
    const launch = line.match(/PI_LAUNCH_ID=[0-9a-f-]+/g)?.map(found => byMarker.get(found))
      .find(found => found && line.includes(found.guard));
    if (launch) candidates.set(pid, { row, launch, line: line.trim() });
    return row;
  });
  if (candidates.size) {
    const commands = runPs(['-p', [...candidates.keys()].join(','), ...format]);
    if (commands.status !== 0) return rows;
    for (const command of commands.stdout.trim().split('\n')) {
      const candidate = candidates.get(parseInt(command, 10));
      const prefix = command.trim() + ' ';
      if (!candidate?.line.startsWith(prefix)) continue;
      const env = candidate.line.slice(prefix.length).split(' ');
      candidate.row.marked = env.includes(candidate.launch.marker) && env.includes(candidate.launch.guard);
    }
  }
  return rows;
}

const hasExited = child => child.exitCode !== null || child.signalCode !== null;

// Signal targets for everything these launches started: a negative process group,
// or a PID where the group is also Modulator's own.
function launchTargets(children) {
  const rows = listProcesses(children.map(child => launchMarkers.get(child)).filter(Boolean));
  const ownGroup = rows.find(row => row.pid === process.pid)?.pgid;
  if (!ownGroup) return null;
  // The system can reuse Pi's PID once Pi has exited, but not while its process
  // group still has members.
  const own = new Set(children
    .filter(child => !(hasExited(child) && rows.some(row => row.pid === child.pid)))
    .map(child => child.pid));
  const found = new Set(rows.filter(row => row.marked || own.has(row.pid) || own.has(row.pgid)));
  for (const { pid } of found) { // Also visits rows added here.
    for (const row of rows) if (row.ppid === pid) found.add(row);
  }
  return [...found].map(row => row.pgid > 1 && row.pgid !== ownGroup ? -row.pgid : row.pid);
}

function signalTarget(target, signal) {
  try { process.kill(target, signal); } catch { /* Already exited. */ }
}

/**
 * Stop Pi and every command it started. Pi puts each command in its own process
 * group, so killing Pi's group alone leaves them running. This is synchronous:
 * nothing is left to a timer that a caller might exit before. Several launches
 * share one look at the process table. Returns false only when POSIX process
 * lookup failed, so the caller can use its saved process groups in that case.
 */
export function stopPi(...launched) {
  const children = launched.filter(child => child.pid);
  if (!children.length) return true;
  if (process.platform === 'win32') {
    for (const child of children) {
      const result = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 });
      if (result.status !== 0) child.kill('SIGKILL');
    }
    return true;
  }
  // Freeze before killing. A stopped process cannot start another command, and
  // cannot exit and free its PID. Rescan until nothing new appears, then kill
  // children before parents.
  const targets = new Set();
  let scanned = false;
  for (let known = -1; known < targets.size;) {
    known = targets.size;
    const current = launchTargets(children);
    if (!current) break;
    scanned = true;
    for (const target of current) {
      if (targets.has(target)) continue;
      targets.add(target);
      signalTarget(target, 'SIGSTOP');
    }
  }
  for (const target of [...targets].reverse()) signalTarget(target, 'SIGKILL');
  if (targets.size) return true;
  for (const child of children) {
    // After Pi exits, its PID alone no longer proves what a signal would reach.
    if (hasExited(child)) continue;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch { // The process group may already have exited.
      child.kill('SIGKILL');
    }
  }
  return scanned;
}
