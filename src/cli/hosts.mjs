// What each coding agent on this machine has of Modulator, for `modulator status` and `modulator doctor`.
// It reads the files of the hosts and never writes one. It reports paths and switches, never other contents.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findCommand } from './shell.mjs';

const PACKAGE = '@pathguided/modulator';
/** The installation that runs this command. A path that no longer exists is replaced with one in here. */
export const INSTALL_ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/[\\/]$/, '');
const installed = (...parts) => join(INSTALL_ROOT, 'src', 'adapters', ...parts);

const readText = (file) => {
  try { return readFileSync(file, 'utf8'); } catch { return null; }
};
const listDir = (dir) => {
  try { return readdirSync(dir).sort(); } catch { return []; }
};
const unique = (items) => [...new Set(items)];

/** JSON with the comments and trailing commas that OpenCode, Kilo Code and some editors allow. */
export function parseJsonc(text) {
  const keepStrings = (pattern) => (value) => value.replace(pattern, (_, string) => string ?? '');
  return JSON.parse([
    keepStrings(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g),
    keepStrings(/("(?:\\.|[^"\\])*")|,(?=\s*[\]}])/g),
  ].reduce((all, strip) => strip(all), text.replace(/^\uFEFF/, '')));
}

/** An object from a JSON file of a host, or null. A file that cannot be parsed is listed in `unreadable`. */
function readJson(file, unreadable) {
  const text = readText(file);
  if (text === null) return null;
  try {
    const data = parseJsonc(text);
    return data && typeof data === 'object' ? data : null;
  } catch {
    unreadable?.push(file);
    return null;
  }
}

const strings = (value) => typeof value === 'string' ? [value]
  : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];

/** The values in a TOML or YAML file, without comments. */
function textValues(text) {
  const values = [];
  for (const line of (text ?? '').split('\n')) {
    if (/^\s*#/.test(line)) continue;
    for (const [quoted] of line.matchAll(/"(?:\\.|[^"\\])*"|'[^']*'/g)) {
      try {
        values.push(quoted[0] === '"' ? JSON.parse(quoted) : quoted.slice(1, -1));
      } catch {
        values.push(quoted.slice(1, -1));
      }
    }
    const bare = /^\s*(?:-\s+|[\w.-]+:\s+)([^'"#[{\s][^#]*?)\s*$/.exec(line)?.[1];
    if (bare) values.push(bare);
  }
  return values;
}

/** The paths of an adapter's files in a command or a setting, quoted or not. */
export function adapterPaths(value, adapter) {
  const file = String.raw`adapters[\\/]${adapter}[\\/][\w-]+\.m?js`;
  const whole = new RegExp(String.raw`^(?:\/|~|\.|\$|file:|[A-Za-z]:)[^'"]*${file}$`);
  if (whole.test(value)) return [value];
  const quoted = value.replaceAll(`'\\''`, '\0');
  const any = new RegExp(String.raw`'([^']*${file})'|"([^"]*${file})"|([^\s'"=]*${file})`, 'g');
  return [...quoted.matchAll(any)].map((match) => (match[1] ?? match[2] ?? match[3]).replaceAll('\0', "'"));
}

/** A path as a host would read it. Null when it depends on a variable that only the host knows. */
function toPath(raw, { base, home }) {
  let path = raw;
  try {
    if (path.startsWith('file:')) path = fileURLToPath(path);
  } catch {
    return null;
  }
  path = path.replace(/^(~|\$HOME|\$\{HOME\})(?=$|[\\/])/, () => home)
    .replace(/^\$\{(?:CLAUDE_|CURSOR_)?PLUGIN_ROOT\}/, () => base);
  return path.includes('$') ? null : resolve(base, path);
}

/** Targets that the adapter's files in these values point to. */
const targetsIn = (values, adapter, at) =>
  unique(values.flatMap((value) => adapterPaths(value, adapter)).map((raw) => toPath(raw, at)).filter(Boolean));

/** Whether a path leads into a copy of Modulator. A missing one counts if its name says so. */
function isModulatorPath(path) {
  if (/[\\/]src[\\/]adapters[\\/]|[\\/]extensions[\\/]modulator\.ts$/.test(path)) return true;
  if (!existsSync(path)) return /modulator/i.test(basename(path));
  return readJson(join(path, 'package.json'))?.name === PACKAGE;
}

/** A plugin or package setting that names Modulator: the npm package, the repository, or a path into a copy. */
export function modulatorSource(spec, at, { barePaths = false } = {}) {
  if (typeof spec !== 'string') return null;
  if (/^(?:npm:)?@pathguided\/modulator(?:@[^/]*)?$/.test(spec)) return { kind: 'npm', key: PACKAGE };
  const git = /(?:github\.com[:/]|^github:)(pathguided\/modulator)(?:\.git)?(?:[@#].*)?$/i.exec(spec);
  if (git) return { kind: 'git', key: 'git', repository: git[1] };
  const isPath = /^(?:\.|\/|~|file:|[A-Za-z]:\\)/.test(spec) || (barePaths && !/^[a-z]{2,}:/i.test(spec));
  const path = isPath ? toPath(spec, at) : null;
  return path && isModulatorPath(path) ? { kind: 'path', key: path, path } : null;
}

/** One place that loads Modulator. `key` tells two copies apart from one copy that two files name. */
function setup(file, { targets = [], key = targets.join(' ') || file, ...rest }) {
  return { file, key, active: true, targets, missing: targets.filter((target) => !existsSync(target)), ...rest };
}

/** Hooks of one adapter in a JSON settings file, under `hooks`. */
function hookFile(file, adapter, { home, unreadable, base = dirname(file), data = readJson(file, unreadable), ...rest }) {
  const targets = targetsIn(strings(data?.hooks ?? {}), adapter, { base, home });
  return targets.length ? [setup(file, { targets, ...rest })] : [];
}

/** Hooks or extensions of one adapter in a TOML or YAML file. */
function textFile(file, adapter, { home, ...rest }) {
  const targets = targetsIn(textValues(readText(file)), adapter, { base: dirname(file), home });
  return targets.length ? [setup(file, { targets, ...rest })] : [];
}

/** A plugin folder: its hooks file, and the adapter files that the hooks start. */
function pluginFolder(dir, adapter, { manifest, hooks = 'hooks/hooks.json', home, unreadable, key, ...rest }) {
  if (!existsSync(dir)) return setup(dir, { targets: [dir], key, kind: 'plugin', ...rest });
  const named = manifest && readJson(join(dir, manifest), unreadable)?.hooks;
  const file = resolve(dir, typeof named === 'string' ? named : hooks);
  const found = setup(dir, { targets: [file], key, kind: 'plugin', hooksFile: file, ...rest });
  if (!found.missing.length) {
    const targets = targetsIn(strings(readJson(file, unreadable) ?? {}), adapter, { base: dir, home });
    found.missing = targets.filter((target) => !existsSync(target));
    found.targets.push(...targets);
  }
  return found;
}

// ---------------- Claude Code ----------------

const CLAUDE_SETUP_VARS = new Set(['MODULATOR_MODE', 'MODULATOR_ROLE']);

function claude({ env, home, projects, root, unreadable }) {
  const config = env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const files = unique([
    join(config, 'settings.json'),
    ...projects.flatMap((dir) => [join(dir, '.claude', 'settings.json'), join(dir, '.claude', 'settings.local.json')]),
  ]);
  const setups = [];
  const notes = [];
  const enabled = {};
  for (const file of files) {
    const data = readJson(file, unreadable);
    if (!data) continue;
    Object.assign(enabled, data.enabledPlugins);
    const vars = Object.entries(data.env ?? {}).filter(([name]) => CLAUDE_SETUP_VARS.has(name));
    // Claude Code runs an identical hook command once, so the target is what tells two apart.
    setups.push(...hookFile(file, 'claude-code', { home, data, kind: 'hooks', env: Object.fromEntries(vars), thirdParty: true }));
    if (data.disableAllHooks === true) notes.push({ off: true, file });
  }
  const session = join(home, 'modulator-claude.json');
  setups.push(...hookFile(session, 'claude-code', { home, unreadable, kind: 'settings file', session: true }));

  const list = readJson(join(config, 'plugins', 'installed_plugins.json'), unreadable)?.plugins ?? {};
  const markets = readJson(join(config, 'plugins', 'known_marketplaces.json'), unreadable) ?? {};
  for (const [name, entries] of Object.entries(list)) {
    if (!name.startsWith('modulator@') || !Array.isArray(entries)) continue;
    const entry = entries.find(({ projectPath }) => !projectPath || projects.includes(projectPath) || projectPath === root);
    if (!entry?.installPath) continue;
    // From a marketplace that is a local folder, Claude Code starts the hooks there and not in its own copy.
    const { source } = markets[name.slice('modulator@'.length)] ?? {};
    const folder = source?.source === 'directory' && entry.entryDeclarations?.relativeSource
      ? resolve(source.path, entry.entryDeclarations.relativeSource) : null;
    setups.push(pluginFolder(folder ?? entry.installPath, 'claude-code', {
      manifest: '.claude-plugin/plugin.json', home, unreadable, key: name, name, active: enabled[name] !== false,
      reinstall: folder ? `Claude Code runs the plugin from ${source.path}. Build the plugins there again with scripts/build-plugin.mjs.`
        : `Run "claude plugin uninstall ${name}", then install it again.`,
    }));
  }
  return { setups, notes };
}

// ---------------- Codex ----------------

function codex({ env, home, projects, unreadable }) {
  const config = env.CODEX_HOME || join(home, '.codex');
  const dirs = unique([config, ...projects.map((dir) => join(dir, '.codex'))]);
  // Codex runs the hooks of every file, so each file is a copy of its own.
  const setups = dirs.flatMap((dir) => [
    ...hookFile(join(dir, 'hooks.json'), 'codex', { home, unreadable, kind: 'hooks', key: join(dir, 'hooks.json') }),
    ...textFile(join(dir, 'config.toml'), 'codex', { home, kind: 'hooks', key: join(dir, 'config.toml') }),
  ]);
  const session = join(home, 'modulator-codex.toml');
  setups.push(...textFile(session, 'codex', { home, kind: 'settings file', session: true }));

  const toml = readText(join(config, 'config.toml')) ?? '';
  for (const [, name, market, body] of toml.matchAll(/^[ \t]*\[plugins\."(modulator@([^"/\\]+))"\]([^[]*)/gm)) {
    const versions = join(config, 'plugins', 'cache', market, 'modulator');
    const version = listDir(versions).at(-1);
    setups.push(pluginFolder(version ? join(versions, version) : versions, 'codex', {
      manifest: '.codex-plugin/plugin.json', home, unreadable, key: name, name,
      active: !/^\s*enabled\s*=\s*false/m.test(body), reinstall: `Run "codex plugin add ${name}".`,
    }));
  }
  return { setups };
}

// ---------------- Antigravity CLI ----------------

function agy({ home, projects, unreadable }) {
  const config = join(home, '.gemini', 'config');
  const off = readJson(join(config, 'config.json'), unreadable)?.plugins?.modulator?.enabled === false;
  const dirs = unique([join(config, 'plugins', 'modulator'), ...projects.map((dir) => join(dir, '.agents', 'plugins', 'modulator'))]);
  return {
    setups: dirs.filter((dir) => existsSync(dir)).map((dir) => pluginFolder(dir, 'agy', {
      hooks: 'hooks.json', home, unreadable, key: dir, active: !off,
      reinstall: 'Run "agy plugin uninstall modulator", then set it up again. "modulator init --dry-run" prints the command.',
    })),
  };
}

// ---------------- Cursor ----------------

function cursor({ home, projects, unreadable }) {
  const files = unique([home, ...projects].map((dir) => join(dir, '.cursor', 'hooks.json')));
  const setups = files.flatMap((file) => hookFile(file, 'cursor', { home, unreadable, kind: 'hooks', key: file }));
  const local = join(home, '.cursor', 'plugins', 'local');
  for (const name of listDir(local)) {
    const dir = join(local, name);
    const manifest = '.cursor-plugin/plugin.json';
    if ((readJson(join(dir, manifest), unreadable)?.name ?? name) !== 'modulator') continue;
    setups.push(pluginFolder(dir, 'cursor', { manifest, home, unreadable, key: dir, reinstall: `Delete ${dir} and add the plugin again.` }));
  }
  return { setups };
}

// ---------------- Pi and omp ----------------

/** Files in an `extensions` folder that the host loads by itself, and that lead to Modulator. */
function extensionFiles(dir, marker) {
  return listDir(dir).flatMap((name) => {
    const path = join(dir, name);
    let real;
    try {
      real = realpathSync(path);
    } catch {
      return /modulator/i.test(name) ? [setup(path, { targets: [path], kind: 'extension' })] : [];
    }
    const own = readJson(join(real, 'package.json'))?.name === PACKAGE;
    const text = own ? '' : readText(statSync(real).isDirectory() ? join(real, 'index.ts') : real) ?? '';
    return own || marker.test(text) ? [setup(path, { targets: [real], kind: 'extension' })] : [];
  });
}

function pi({ env, home, projects, unreadable }) {
  const agent = env.PI_CODING_AGENT_DIR ? toPath(env.PI_CODING_AGENT_DIR, { base: home, home }) : join(home, '.pi', 'agent');
  const dirs = unique([agent, ...projects.map((dir) => join(dir, '.pi'))]);
  const setups = [];
  const gone = []; // Local packages that no longer exist, so nothing says whether they were Modulator.
  for (const dir of dirs) {
    const file = join(dir, 'settings.json');
    const data = readJson(file, unreadable);
    for (const entry of Array.isArray(data?.packages) ? data.packages : []) {
      const spec = typeof entry === 'string' ? entry : entry?.source;
      const source = modulatorSource(spec, { base: dir, home }, { barePaths: true });
      if (!source) {
        const path = typeof spec === 'string' && !/^[a-z]{2,}:/i.test(spec) ? toPath(spec, { base: dir, home }) : null;
        if (path && !existsSync(path)) gone.push({ file, spec, path });
        continue;
      }
      const active = !(Array.isArray(entry?.extensions) && !entry.extensions.length);
      const folder = source.kind === 'npm' ? join(dir, 'npm', 'node_modules', PACKAGE)
        : source.kind === 'git' ? join(dir, 'git', 'github.com', source.repository) : null;
      const target = folder ?? (statIsFile(source.path) ? source.path : join(source.path, 'extensions', 'modulator.ts'));
      const found = setup(file, { targets: [target], key: source.key, active, kind: 'package', spec });
      // Pi downloads a package that is listed and missing, so only a local path can be wrong.
      if (folder) Object.assign(found, { pending: found.missing.length > 0, missing: [] });
      setups.push(found);
    }
    for (const spec of Array.isArray(data?.extensions) ? data.extensions : []) {
      const source = modulatorSource(spec, { base: dir, home }, { barePaths: true });
      if (source?.path) setups.push(setup(file, { targets: [source.path], kind: 'extension', spec }));
    }
    setups.push(...extensionFiles(join(dir, 'extensions'), /@pathguided\/modulator|[\\/]extensions[\\/]modulator(?:\.ts)?\b/));
  }
  return { setups, gone };
}

const statIsFile = (path) => {
  try { return statSync(path).isFile(); } catch { return false; }
};

function omp({ env, home, projects, unreadable }) {
  const config = join(home, env.PI_CONFIG_DIR || '.omp');
  const agent = env.PI_CODING_AGENT_DIR ? toPath(env.PI_CODING_AGENT_DIR, { base: home, home }) : join(config, 'agent');
  const dirs = unique([agent, ...projects.map((dir) => join(dir, '.omp'))]);
  const setups = dirs.flatMap((dir) => [
    ...textFile(join(dir, 'config.yml'), 'omp', { home, kind: 'extension' }),
    ...extensionFiles(join(dir, 'extensions'), /adapters[\\/]omp[\\/]|@pathguided\/modulator/),
  ]);
  const plugins = join(config, 'plugins');
  const manifest = join(plugins, 'package.json');
  if (readJson(manifest, unreadable)?.dependencies?.[PACKAGE]) {
    const active = readJson(join(plugins, 'omp-plugins.lock.json'), unreadable)?.plugins?.[PACKAGE]?.enabled !== false;
    setups.push(setup(manifest, {
      targets: [join(plugins, 'node_modules', PACKAGE, 'src', 'adapters', 'omp', 'extension.mjs')], active, kind: 'plugin',
      reinstall: `Run "omp plugin uninstall ${PACKAGE}", then "omp plugin install ${PACKAGE}".`,
    }));
  }
  return { setups };
}

// ---------------- OpenCode and Kilo Code ----------------

/** Modulator in the `plugin` lists of these config files and in the plugin folders. */
function pluginLists({ home, unreadable }, files, folders) {
  const setups = [];
  for (const file of unique(files)) {
    const data = readJson(file, unreadable);
    for (const entry of [data?.plugin, data?.plugins].flatMap((list) => Array.isArray(list) ? list : [])) {
      const spec = Array.isArray(entry) ? entry[0] : entry?.package ?? entry;
      const source = modulatorSource(spec, { base: dirname(file), home });
      if (!source) continue;
      setups.push(setup(file, { targets: source.path ? [source.path] : [], key: source.key, kind: 'plugin', spec }));
    }
  }
  for (const folder of unique(folders)) {
    for (const name of listDir(folder).filter((entry) => /\.(?:m?js|ts)$/.test(entry))) {
      const file = join(folder, name);
      const text = readText(file) ?? '';
      if (!/@pathguided\/modulator|adapters[\\/](?:opencode|kilo)[\\/]/.test(text)) continue;
      const targets = targetsIn(textValues(text.replace(/\bfrom\s+/g, '\n- ').replace(/;\s*$/gm, '')), '(?:opencode|kilo)', { base: folder, home });
      setups.push(setup(file, { targets, key: targets[0] ?? PACKAGE, kind: 'plugin' }));
    }
  }
  return { setups };
}

const configHome = ({ env, home }) =>
  env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, '.config');
const named = (dir, names) => names.map((name) => join(dir, name));

function opencode(ctx) {
  const { env, home, projects } = ctx;
  const global = join(configHome(ctx), 'opencode');
  const names = ['opencode.json', 'opencode.jsonc'];
  const dirs = [...projects, ...[home, ...projects].map((dir) => join(dir, '.opencode')), env.OPENCODE_CONFIG_DIR].filter(Boolean);
  return pluginLists(ctx, [
    ...named(global, ['config.json', ...names]),
    ...(env.OPENCODE_CONFIG ? [resolve(env.OPENCODE_CONFIG)] : []),
    ...dirs.flatMap((dir) => named(dir, names)),
  ], [global, ...dirs].flatMap((dir) => named(dir, ['plugin', 'plugins'])));
}

function kilo(ctx) {
  const { env, home, projects } = ctx;
  const global = join(configHome(ctx), 'kilo');
  // Kilo Code reads the files of OpenCode too.
  const names = ['kilo.json', 'kilo.jsonc', 'opencode.json', 'opencode.jsonc'];
  const own = [...[home, ...projects].flatMap((dir) => [join(dir, '.kilo'), join(dir, '.kilocode')]), env.KILO_CONFIG_DIR].filter(Boolean);
  return pluginLists(ctx, [
    ...named(global, ['config.json', ...names]),
    ...(env.KILO_CONFIG ? [resolve(env.KILO_CONFIG)] : []),
    ...[...projects, ...own].flatMap((dir) => named(dir, names)),
  ], [global, ...own].flatMap((dir) => named(dir, ['plugin', 'plugins'])));
}

// ---------------- Cline ----------------

/** Copies of the package that `cline plugin install` made. */
function installedCopies(dir, depth = 5) {
  // From npm, the copy is in node_modules, below a private package file of Cline that has the same name.
  const copy = [join(dir, 'node_modules', PACKAGE), dir].find((path) => {
    const manifest = readJson(join(path, 'package.json'));
    return manifest?.name === PACKAGE && !manifest.private;
  });
  if (copy) return [copy];
  if (!depth) return [];
  return listDir(dir).filter((name) => name !== '.tmp' && name !== 'node_modules')
    .flatMap((name) => installedCopies(join(dir, name), depth - 1));
}

function cline({ env, home, projects }) {
  const global = join(env.CLINE_DIR || join(home, '.cline'), 'plugins');
  const folders = unique([global, ...projects.map((dir) => join(dir, '.cline', 'plugins')), join(home, 'Documents', 'Cline', 'Plugins')]);
  const setups = folders.flatMap((folder) => listDir(folder).filter((name) => /\.[jt]s$/.test(name)).flatMap((name) => {
    const file = join(folder, name);
    const values = [...(readText(file) ?? '').matchAll(/from\s+("(?:\\.|[^"\\])*"|'[^']*')/g)].flatMap(([, quoted]) => textValues(`- ${quoted}`));
    const targets = targetsIn(values, 'cline', { base: folder, home });
    return targets.length ? [setup(file, { targets, kind: 'plugin' })] : [];
  }));
  for (const copy of installedCopies(join(global, '_installed'))) {
    setups.push(setup(copy, {
      targets: [join(copy, 'src', 'adapters', 'cline', 'plugin.js')], kind: 'plugin',
      reinstall: 'Run "cline plugin install https://github.com/PathGuided/modulator.git --force".',
    }));
  }
  return { setups };
}

// ---------------- DeepSeek Harness ----------------

function dsh({ env, home, unreadable }) {
  const profiles = join(env.DSH_HOME || join(home, '.dsh'), 'profiles');
  const setups = textFile(join(home, 'modulator-patch.yml'), 'dsh', { home, kind: 'patch file', session: true });
  for (const name of listDir(profiles).filter((entry) => entry !== 'node_modules')) {
    setups.push(...textFile(join(profiles, name, 'cordis.patch.yml'), 'dsh', { home, kind: 'profile patch', profile: name }));
    const manifest = join(profiles, name, 'package.json');
    const dependencies = Object.keys(readJson(manifest, unreadable)?.dependencies ?? {});
    const found = dependencies.find((dependency) => dependency === PACKAGE || dependency === 'dsh-modulator');
    if (found) setups.push(setup(manifest, { key: found, kind: 'plugin', profile: name }));
  }
  return { setups };
}

// ---------------- Hermes and Strix ----------------

/** The names under `plugins.enabled` in the config of Hermes, or null when there is no such list. */
function hermesEnabled(text) {
  const block = /^plugins:[ \t]*\n((?:[ \t]+.*\n?|[ \t]*\n)*)/m.exec(text ?? '')?.[1];
  const list = block && /^([ \t]+)enabled:[ \t]*(\[[^\]]*\]|\n(?:\1[ \t]*-.*\n?)*)/m.exec(block)?.[2];
  return list ? list.match(/[\w.-]+/g) ?? [] : null;
}

function hermes({ env, home }) {
  const config = env.HERMES_HOME || join(home, '.hermes');
  const link = join(config, 'plugins', 'modulator');
  if (!lstatSync(link, { throwIfNoEntry: false })) return { setups: [] };
  const found = setup(link, {
    targets: [join(link, 'plugin.yaml')], kind: 'plugin',
    reinstall: `Run: ln -sfn "${installed('hermes')}" "${link}"`,
  });
  const enabled = hermesEnabled(readText(join(config, 'config.yaml')));
  if (!enabled?.includes('modulator')) {
    Object.assign(found, { active: false, enable: 'Run "hermes plugins enable modulator".' });
  }
  return { setups: [found] };
}

export const HOSTS = Object.freeze([
  { id: 'pi', name: 'Pi', commands: ['pi'], find: pi },
  { id: 'claude-code', name: 'Claude Code', commands: ['claude'], find: claude },
  { id: 'codex', name: 'Codex', commands: ['codex'], find: codex },
  { id: 'opencode', name: 'OpenCode', commands: ['opencode'], find: opencode },
  { id: 'kilo', name: 'Kilo Code', commands: ['kilo'], find: kilo },
  { id: 'omp', name: 'omp', commands: ['omp'], find: omp },
  // The Cursor app has a folder and no command unless its CLI is installed.
  { id: 'cursor', name: 'Cursor', commands: ['cursor', 'cursor-agent'], folder: '.cursor', find: cursor },
  { id: 'agy', name: 'Antigravity CLI', commands: ['agy'], find: agy },
  { id: 'cline', name: 'Cline', commands: ['cline'], find: cline },
  { id: 'dsh', name: 'DeepSeek Harness', commands: ['dsh'], find: dsh },
  { id: 'hermes', name: 'Hermes Agent', commands: ['hermes'], find: hermes },
  { id: 'strix', name: 'Strix', commands: ['strix'], find: () => ({ setups: [] }) },
]);

/** Every host, with what it has of Modulator for a session in `cwd`, whose checkout is `root`. */
export function findHosts({ env = process.env, cwd, root }) {
  const home = env.HOME || env.USERPROFILE || homedir();
  return HOSTS.map(({ id, name, commands, folder, find }) => {
    const command = commands.map((entry) => findCommand(entry, env)).find(Boolean) ?? null;
    const unreadable = [];
    let found = { setups: [] };
    try {
      found = find({ env, home, root, projects: unique([root, cwd]), unreadable });
    } catch (error) {
      unreadable.push(error.path ?? name);
    }
    const present = Boolean(command || found.setups.length || (folder && existsSync(join(home, folder))));
    return { id, name, command, present, setups: found.setups, notes: found.notes ?? [], gone: found.gone ?? [], unreadable: unique(unreadable) };
  });
}
