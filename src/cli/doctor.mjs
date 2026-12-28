// `modulator status` and `modulator doctor`: what applies in this folder, and whether Modulator can work.
// Both only read. A thing that cannot be checked is "not known", which is not a failure.
import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { resolveSessionConfig } from '../config/resolve-config.mjs';
import { loadUserConfig } from '../config/user-config.mjs';
import { loadRepoModulatorDir } from '../packs/index.mjs';
import { isPathInsideDir } from '../packs/local-files.mjs';
import { effectiveSettings } from './config.mjs';
import { projectRecords } from './follow.mjs';
import { findHosts, INSTALL_ROOT } from './hosts.mjs';
import { latestSession, summarizeSession } from './session-summary.mjs';
import { findCommand } from './shell.mjs';

export const VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

/** Write paths under the home folder with `~`. */
function shorten(text, env) {
  const home = env.HOME || env.USERPROFILE || homedir();
  return home.length > 1 ? text.replaceAll(home + sep, `~${sep}`) : text;
}

const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;
const unique = (items) => [...new Set(items)];

// ---------------- doctor ----------------

const ok = (message) => ({ status: 'ok', message });
const fail = (message, fix) => ({ status: 'fail', message, fix });
const unknown = (message) => ({ status: 'unknown', message });
const none = (message) => ({ status: 'none', message });

const isSupported = (version) => {
  const [major, minor] = version.split('.').map(Number);
  return major > 22 || (major === 22 && minor >= 19);
};

/** Hosts start the hooks with `node` from PATH, which can be another one than the one that runs this command. */
function checkNode(env) {
  const own = process.versions.node;
  const update = 'Install Node.js 22.19 or later, and put it first on PATH.';
  const checks = [isSupported(own) ? ok(`Node.js ${own} runs this command`) : fail(`Node.js ${own} runs this command, which is older than 22.19`, update)];
  const path = findCommand('node', env);
  if (!path) return [...checks, fail('"node" is not on PATH, so hosts cannot start the hooks', update)];
  try {
    const found = execFileSync(path, ['--version'], { env, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] }).trim().slice(1);
    checks.push(isSupported(found) ? ok(`"node" on PATH is ${found} (${path})`)
      : fail(`"node" on PATH is ${found} (${path}), which is older than 22.19`, update));
  } catch {
    checks.push(unknown(`The version of ${path} is not known, because it did not run`));
  }
  return checks;
}

/** Whether records and approvals can be saved. Nothing is created. */
function checkStateDir(dir, root) {
  if (isPathInsideDir(dir, root)) {
    return fail(`The state folder ${dir} is inside the project, which Modulator refuses`, 'Set MODULATOR_STATE_DIR to a folder outside the project, or unset it.');
  }
  for (const folder of [join(dir, 'records'), dir]) {
    let at = folder;
    while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
    try {
      if (!statSync(at).isDirectory()) throw new Error('not a folder');
      accessSync(at, constants.W_OK | constants.X_OK);
    } catch {
      return fail(`The state folder ${dir} cannot be written, because of ${at}`, `Make ${at} a folder that you can write, or set MODULATOR_STATE_DIR to another one.`);
    }
  }
  return ok(`State folder ${dir} is writable and outside the project`);
}

function checkConfigs(env, root) {
  const user = loadUserConfig({ checkout: root, env });
  const project = loadRepoModulatorDir(root, { includeFailedTeamPacks: true });
  const checks = user.warnings.map((warning) => fail(`User config: ${warning}`, `Correct or remove that setting in ${user.path}.`));
  if (!checks.length) {
    checks.push(ok(user.path && existsSync(user.path) ? `User config ${user.path}` : 'User config: none'));
  }
  if (project.errors.length) {
    checks.push(...unique(project.errors).map((error) => fail(`Project config: ${error}`, `Correct the file in ${project.modulator_dir}.`)));
  } else {
    checks.push(ok(project.config_path || project.packs.length ? `Project config in ${project.modulator_dir}` : 'Project config: none'));
  }
  try {
    resolveSessionConfig({ adapterId: 'pi', cwd: root, env, useUserConfig: false });
  } catch (error) {
    if (/^Invalid mode/.test(error.message)) checks.push(fail(error.message, 'Correct or unset MODULATOR_MODE.'));
  }
  return checks;
}

/** A path of this installation that stands in for one that no longer exists. */
function replacement(path) {
  const part = /[\\/](src[\\/]adapters[\\/].*|extensions[\\/]modulator\.ts)$/.exec(path)?.[1];
  return part ? join(INSTALL_ROOT, part) : INSTALL_ROOT;
}

function staleFix({ file, spec, kind, reinstall, hooksFile }, target) {
  // A file that the hooks of a plugin folder name outside that folder can be corrected in place.
  if (hooksFile && target !== hooksFile && !target.startsWith(file + sep)) return `In ${hooksFile}, replace "${target}" with "${replacement(target)}".`;
  if (reinstall) return reinstall;
  if (kind === 'extension' && !spec && !/\.(ya?ml|json)$/.test(file)) return `Point ${file} at ${replacement(target)}, or delete it.`;
  const old = spec ?? target;
  return `In ${file}, replace "${old}" with "${replacement(old)}".${kind === 'settings file' || kind === 'patch file' ? ' If you no longer use the file, delete it.' : ''}`;
}

const where = (setups) => unique(setups.map(({ file }) => file)).join(' and ');

function checkHost({ id, name, setups, notes, gone, unreadable }) {
  const checks = [
    ...unreadable.map((file) => unknown(`${name}: ${file} cannot be read, so it is not checked`)),
    ...gone.map(({ file, spec, path }) => unknown(`${name}: ${file} lists "${spec}", and ${path} does not exist. If that was Modulator, replace it with "${INSTALL_ROOT}"`)),
  ];
  const active = setups.filter((setup) => setup.active);
  for (const setup of active) {
    checks.push(...setup.missing.map((target) => fail(`${name}: ${setup.file} leads to a file that does not exist: ${target}`, staleFix(setup, target))));
  }
  if (active.length) {
    checks.push(...notes.filter(({ off }) => off).map(({ file }) =>
      fail(`${name}: "disableAllHooks" in ${file} turns off every hook, also those of Modulator`, `Remove "disableAllHooks" from ${file}.`)));
  }
  for (const setup of setups.filter((entry) => !entry.active)) {
    checks.push(setup.enable ? fail(`${name}: Modulator is in ${setup.file} and not enabled`, setup.enable)
      : none(`${name}: Modulator is set up in ${setup.file} and turned off there`));
  }

  const always = active.filter(({ session }) => !session);
  const sessionSetups = active.filter(({ session }) => session);
  const profiles = Map.groupBy(always, ({ profile }) => profile);
  for (const group of profiles.values()) {
    const keys = new Set(group.map(({ key }) => key));
    if (keys.size <= 1) continue;
    const plugin = group.find(({ kind }) => kind === 'plugin');
    const hooks = group.filter(({ kind }) => kind === 'hooks');
    checks.push(fail(`${name}: Modulator is set up twice, in ${where(group)}, so its rules can run twice`,
      plugin && hooks.length ? `Delete the Modulator hooks from ${where(hooks)}, and keep the plugin.` : 'Keep one of them, and remove Modulator from the others.'));
  }
  if (always.length) {
    const keys = new Set(always.map(({ key }) => key));
    const extra = keys.size === 1 || id === 'dsh' ? sessionSetups.filter(({ key }) => !keys.has(key)) : [];
    if (extra.length) {
      checks.push(id === 'dsh'
        ? unknown(`${name}: ${where(extra)} can load Modulator a second time when used with a profile that already loads it`)
        : fail(`${name}: sessions started with ${where(extra)} load Modulator a second time`, `Delete ${where(extra)}, and start ${name} without it.`));
    }
  }

  if (checks.some(({ status }) => status === 'fail') || (setups.length && !active.length)) return checks;
  if (!active.length) return [...checks, none(`${name}: found, and Modulator is not set up`)];
  const only = !always.length ? ', for sessions started with that file' : '';
  const pending = active.some((setup) => setup.pending) ? `. ${name} has not downloaded it yet` : '';
  return [...checks, ok(`${name}: set up in ${where(active)}${only}${pending}`)];
}

function checkHosts(hosts) {
  const byId = Object.fromEntries(hosts.map((host) => [host.id, host]));
  const checks = hosts.filter(({ present, id }) => present && id !== 'strix').flatMap(checkHost);

  if (byId.codex.setups.some(({ active }) => active)) {
    checks.push(unknown('Codex: whether you trust these hooks is not known. Codex skips hooks that you have not trusted; open /hooks in Codex to see them'));
  }
  const thirdParty = byId['claude-code'].setups.filter((setup) => setup.thirdParty && setup.active);
  if (thirdParty.length && byId.cursor.present) {
    checks.push(byId.cursor.setups.some(({ active }) => active)
      ? unknown(`Cursor: rules can run twice if "Include Third-Party Plugins, Skills, and Other Configs" is on. Check that setting before changing the hooks in ${where(thirdParty)}`)
      : none(`Cursor: it can also run the Claude Code hooks in ${where(thirdParty)}`));
  }
  if (byId.strix.present) {
    checks.push(unknown(`Strix: it keeps no setup, so this is not known. Modulator runs when you start ${join(INSTALL_ROOT, 'src', 'adapters', 'strix', 'launch.py')}`));
  }
  if (!hosts.some(({ setups }) => setups.length)) {
    checks.push(none('No coding agent loads Modulator from a file. "modulator init --dry-run" prints how to set one up'));
  }
  const absent = hosts.filter(({ present }) => !present).map(({ name }) => name);
  if (absent.length) checks.push(none(`Not on PATH: ${absent.join(', ')}`));
  return checks;
}

const MARKS = Object.freeze({ ok: 'ok  ', fail: 'FAIL', unknown: '?   ', none: '-   ' });

export function cmdDoctor(flags, io, { root, cwd, stateDir, env = process.env }) {
  const checks = [
    ...checkNode(env),
    checkStateDir(stateDir, root),
    ...checkConfigs(env, root),
    ...checkHosts(findHosts({ env, cwd, root })),
  ];
  const failed = checks.filter(({ status }) => status === 'fail').length;
  if (flags.json) {
    io.stdout(`${JSON.stringify({ ok: !failed, version: VERSION, project: root, checks }, null, 2)}\n`);
  } else {
    const lines = checks.map(({ status, message, fix }) => `${MARKS[status]}  ${message}${fix ? `\n      Fix: ${fix}` : ''}`);
    lines.push('', failed ? `${plural(failed, 'problem')} to fix.` : 'Nothing needs a fix.');
    io.stdout(`${shorten(lines.join('\n'), env)}\n`);
  }
  return failed ? 1 : 0;
}

// ---------------- status ----------------

/** The settings as `modulator config show` works them out, and the role of the session. */
function readSettings(adapterId, cwd, env) {
  const { settings, warnings, notes } = effectiveSettings(cwd, adapterId, env);
  return { ...settings, warnings, notes };
}

/** One line of what happened in a session. */
function happened(session) {
  const { finish_holds: holds, reviews, witness, outputs } = session;
  const caught = session.truncated_writes.caught + session.failed_calls.caught;
  const shortened = outputs.stored + outputs.shortened;
  const others = Object.values(session.other_actions).reduce((all, count) => all + count, 0);
  const parts = [
    holds.count && `finish held ${plural(holds.count, 'time')} (${holds.later_passed} of ${plural(holds.checks, 'check')} later passed)`,
    reviews.runs && plural(reviews.runs, 'review'),
    witness.held && 'finish held by a witness check',
    caught && `${plural(caught, 'failed call')} or incomplete writes caught`,
    shortened && `${plural(shortened, 'long output')} shortened or stored`,
    others && plural(others, 'other action'),
  ].filter(Boolean);
  return `${session.observed_only ? 'observed only, ' : ''}${parts.join(', ') || 'no rule had to step in'}`;
}

function lastSession(source) {
  const { records, hosts, unknown: unattributed } = projectRecords(source);
  if (!records.length) return { session: null, unattributed };
  const id = latestSession(records);
  try {
    const summary = summarizeSession(records.filter(({ session_id: session }) => session === id));
    return {
      session: {
        session_id: id, host: hosts.get(id) ?? null, last_recorded_at: summary.last_recorded_at,
        roles: summary.roles, modes: summary.modes, happened: happened(summary),
      },
      unattributed,
    };
  } catch {
    return { session: { session_id: id, host: hosts.get(id) ?? null, happened: 'its records cannot be read by this version' }, unattributed };
  }
}

function describeSetup({ file, active, session, missing, pending, kind, env }) {
  const notes = [
    !active && 'turned off', session && 'for sessions started with it', missing.length && 'leads to a missing file',
    pending && 'not downloaded yet', ...Object.entries(env ?? {}).map(([name, value]) => `sets ${name}=${value}`),
  ].filter(Boolean);
  return `${kind} in ${file}${notes.length ? ` (${notes.join(', ')})` : ''}`;
}

export function cmdStatus(flags, io, { root, cwd, stateDir, recordsDir, env = process.env }) {
  const adapter = flags.adapter ?? 'pi';
  const settings = readSettings(adapter, cwd, env);
  const agents = findHosts({ env, cwd, root }).filter(({ present }) => present).map(({ id, name, setups }) => ({
    id, name, set_up: setups.some(({ active }) => active), setups: setups.map(describeSetup),
  }));
  const { session, unattributed } = lastSession({ recordsDir, stateDir, root });
  if (flags.json) {
    io.stdout(`${JSON.stringify({ ok: true, version: VERSION, project: root, adapter, settings, agents, last_session: session }, null, 2)}\n`);
    return 0;
  }
  const row = (name, value, source) => `  ${name.padEnd(12)} ${value}${source ? `  [${source}]` : ''}`;
  const names = (list) => list.join(', ') || 'none';
  const { mode, role, notices, stacks, opinions, disabled_rules: off } = settings;
  const lines = [
    `Modulator ${VERSION}`,
    `Project: ${root}`,
    '',
    `Settings, as ${adapter} would read them from this shell (--adapter <host> shows another):`,
    row('mode', mode.value, mode.source),
    row('role', role.value, role.source),
    row('notices', notices.value, notices.source),
    row('stacks', names(stacks.value), stacks.source),
    row('opinions', names(opinions.value), opinions.source),
    ...(off.value.length ? off.value.map((id) => row('rule off', id, off.source[id])) : [row('rules off', 'none')]),
    ...[['review', settings.review_model], ['second look', settings.second_look_model], ['witness', settings.witness_models]]
      .map(([check, { value, source }]) => row(check, [value ?? []].flat().join(', ') || 'no model set', source)),
    ...[...settings.warnings, ...settings.notes].map((note) => `  ! ${note}`),
    '',
    'Coding agents on this machine:',
    ...agents.flatMap(({ name, setups }) => setups.length
      ? setups.map((setup, i) => `  ${(i ? '' : name).padEnd(17)} ${setup}`) : [`  ${name.padEnd(17)} Modulator is not set up`]),
    ...(agents.length ? [] : ['  none found']),
    '',
    session
      ? `Last session here: ${[session.last_recorded_at?.slice(0, 16).replace('T', ' ').concat(' UTC'), session.host, session.roles?.join(' then ')]
        .filter(Boolean).join(', ')}: ${session.happened}\n  Details: modulator summary --session ${session.session_id}`
      : `Last session here: none recorded${unattributed ? ` (${plural(unattributed, 'session')} on this machine ${unattributed === 1 ? 'has' : 'have'} no project noted; see "modulator summary")` : ''}`,
  ];
  // Names from files must not control the terminal.
  io.stdout(`${shorten(lines.join('\n'), env).replace(/[^\P{Cc}\n]/gu, '')}\n`);
  return 0;
}
