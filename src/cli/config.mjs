// `modulator config`: show, change and check the user's own config without editing JSON by hand.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkoutRoot } from '../adapters/pi/observations.mjs';
import { BUILTIN_GUARDS } from '../config/builtin-guards.mjs';
import { REPO_CONFIG_SOURCE, resolveSessionConfig } from '../config/resolve-config.mjs';
import {
  listOpinions, loadUserConfig, MAX_USER_CONFIG_BYTES, passesThrough, readUserSetting, USER_CONFIG_SCHEMA_VERSION, USER_MODEL_KEYS, USER_SETTINGS, userConfigPath,
} from '../config/user-config.mjs';
import { detectStacks } from '../packs/detect-stacks.mjs';
import { loadRepoConfig } from '../packs/index.mjs';
import { checkStoreFile, isPathInsideDir, parseJsonText, writeFileAtomic } from '../packs/local-files.mjs';

const PACKS_DIR = fileURLToPath(new URL('../../packs/', import.meta.url));
const OFF = 'MODULATOR_USER_CONFIG is empty, which turns the user config off. Unset it or give it a path.';
const USAGE = 'Usage: modulator config <path|show|init|set <key> <value>|unset <key>|validate> [options]\n';

/**
 * Work out a change to the user's own config, without writing it. `set` adds or replaces settings and `unset` names
 * those to remove. Throws if the harnesses would not read the file or if it cannot be changed safely. Messages never
 * quote the file.
 */
export function planUserConfig({ set = {}, unset = [], root, env }) {
  const path = userConfigPath(env);
  if (!path) throw new Error(OFF);
  // The harnesses ignore a config inside the project, also when a link on the way leads out of it. A folder that
  // contains the home folder is not a project.
  const checkout = checkoutRoot(root);
  const home = env.HOME || env.USERPROFILE || homedir();
  if (!isPathInsideDir(home, checkout) && passesThrough(path, checkout)) {
    throw new Error(`Refused to write the user config inside the project: ${path}`);
  }
  const stat = checkStoreFile(path);
  if (!stat) return Object.keys(set).length ? { path, status: 'created', text: `${JSON.stringify(set, null, 2)}\n` } : { path, status: 'unchanged', data: {} };
  if (stat.size > MAX_USER_CONFIG_BYTES) throw new Error(`${path} is too large to be a user config`);
  const previous = readFileSync(path, 'utf8');
  let data;
  try {
    data = parseJsonText(previous);
  } catch {
    throw new Error(`${path} is not valid JSON. Correct it, then run the command again.`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${path} is not a JSON object. Correct it, then run the command again.`);
  const merged = Object.fromEntries(Object.entries({ ...data, ...set }).filter(([key]) => !unset.includes(key)));
  if (JSON.stringify(merged) === JSON.stringify(data)) return { path, status: 'unchanged', data };
  const backupPath = `${path}.bak`;
  checkStoreFile(backupPath);
  return { path, status: 'updated', text: `${JSON.stringify(merged, null, 2)}\n`, data, previous, backupPath };
}

/** Write a planned change, after a copy of the previous version. */
export function saveUserConfig({ path, text, previous, backupPath }) {
  if (text === undefined) return;
  if (previous !== undefined) writeFileAtomic(backupPath, previous);
  writeFileAtomic(path, text);
}

/** The number of letters to add, remove or change to get from one word to the other. */
function distance(from, to) {
  let row = Array.from({ length: to.length + 1 }, (_, i) => i);
  for (const [i, letter] of [...from].entries()) {
    const next = [i + 1];
    for (let j = 0; j < to.length; j += 1) next.push(Math.min(next[j] + 1, row[j + 1] + 1, row[j] + (letter === to[j] ? 0 : 1)));
    row = next;
  }
  return row.at(-1);
}

/** " Did you mean ...?", or nothing when no known name is close. */
export function suggest(name, known) {
  const [best] = known.map((candidate) => [distance(name, candidate), candidate]).sort(([a], [b]) => a - b);
  return best && best[0] <= Math.max(2, Math.floor(best[1].length / 3)) ? ` Did you mean ${best[1]}?` : '';
}

/** The IDs that `disabled_rules` can name: the bundled rules, the built-in guards and the rules of this project's pack. */
function knownRuleIds(root) {
  const files = readdirSync(PACKS_DIR, { recursive: true }).filter((file) => /(?:^|[\\/])pack\.json$/.test(file)).map((file) => join(PACKS_DIR, file));
  const team = ['pack.json', 'rules.json'].map((file) => join(checkoutRoot(root), '.modulator', file));
  const ids = [...files, ...team].flatMap((file) => {
    try {
      const pack = parseJsonText(readFileSync(file, 'utf8'));
      return (Array.isArray(pack) ? pack : pack.rules).map(({ id }) => id);
    } catch {
      return []; // No team pack, or one that `modulator rule validate` explains.
    }
  });
  return [...new Set([...ids.filter((id) => typeof id === 'string'), ...BUILTIN_GUARDS.map(({ id }) => id)])];
}

/**
 * The checked value for a setting that the user typed. Throws for anything that a session would leave out, so that a
 * typing error is not saved. `anyRule` accepts a rule ID that is not known here, such as one of another project.
 */
export function parseUserSetting(key, raw, { root, anyRule = false }) {
  if (!USER_SETTINGS.includes(key)) throw new Error(`Unknown setting "${key}".${suggest(key, USER_SETTINGS)} The settings are ${USER_SETTINGS.join(', ')}.`);
  let typedValue = raw;
  if (key === 'model_profiles') {
    try { typedValue = JSON.parse(raw); } catch { typedValue = null; }
  }
  const { value, problem } = readUserSetting(key, typedValue);
  if (problem) {
    const typed = raw.split(',').map((name) => name.trim());
    const hint = key === 'opinions' ? typed.filter((name) => !listOpinions().includes(name)).map((name) => suggest(name, listOpinions())).find(Boolean) : '';
    throw new Error(`The value for ${key} ${problem}.${hint ?? ''}`);
  }
  if (Array.isArray(value) && !value.length) throw new Error(`The value for ${key} is empty. To remove the setting, run: modulator config unset ${key}`);
  if (key === 'disabled_rules' && !anyRule) {
    const known = knownRuleIds(root);
    const unknown = value.find((id) => !known.includes(id));
    if (unknown) {
      throw new Error(`No bundled rule, built-in guard or rule of this project has the ID "${unknown}".${suggest(unknown, known)} `
        + 'See "modulator explain" for the IDs, or use --force to save a rule ID of another project.');
    }
  }
  return value;
}

const show = (value) => value === null || value === undefined || value.length === 0 ? 'none'
  : Array.isArray(value) ? value.join(', ') : typeof value === 'object' ? JSON.stringify(value) : value;

/** The settings of a session here, under their names in the user config. */
export function effectiveSettings(root, adapterId, env) {
  const checkout = checkoutRoot(root);
  const cwd = adapterId === 'pi' ? root : checkout;
  const {
    mode, role, notices, captureEvents, modelProfiles, stacks, opinions, models, disabledRules, sources, warnings, notes, userConfigPath: path,
  } = resolveSessionConfig({ adapterId, cwd, checkout, env });
  const project = loadRepoConfig(cwd).config ?? {};
  const namedStacks = [...(project.stacks ?? []), ...(stacks ?? []), ...(project.extra_stacks ?? [])];
  const detectedStacks = stacks || project.stacks ? [] : detectStacks(cwd).map(({ stack }) => stack);
  const stackSources = [sources.stacks, ...(project.stacks || project.extra_stacks?.length ? [REPO_CONFIG_SOURCE] : [])];
  const entry = (value, source) => ({ value, source });
  return {
    path, warnings, notes,
    settings: {
      mode: entry(mode, sources.mode),
      role: entry(role, sources.role),
      notices: entry(notices, sources.notices),
      capture_events: entry(captureEvents ? 'on' : 'off', sources.captureEvents),
      model_profiles: entry(modelProfiles, sources.modelProfiles),
      opinions: entry(opinions, sources.opinions),
      review_model: entry(models.review, sources.models.review),
      second_look_model: entry(models.secondLook, sources.models.secondLook),
      witness_models: entry(models.witness?.split(',') ?? [], sources.models.witness),
      disabled_rules: entry(disabledRules, sources.disabledRules),
      stacks: entry([...new Set([...namedStacks, ...detectedStacks])], [...new Set(stackSources)].join(', ')),
    },
  };
}

export function cmdConfig([sub, key, raw], flags, io, env = process.env) {
  const root = resolve(flags.repo ?? process.cwd());
  const print = (data, lines) => io.stdout(flags.json ? `${JSON.stringify(data, null, 2)}\n` : `${lines.filter((line) => line !== null).join('\n')}\n`);
  const path = userConfigPath(env);

  if (sub === 'path') {
    if (!path && !flags.json) throw new Error(OFF);
    print({ path, exists: Boolean(path && existsSync(path)) }, [path]);
    return 0;
  }

  if (sub === 'show') {
    const { settings, warnings, notes } = effectiveSettings(root, flags.adapter ?? 'pi', env);
    const from = (source) => (typeof source === 'object' ? [...new Set(Object.values(source))].join(', ') : source)?.replace(path, 'user config') || 'default';
    print({ ok: true, user_config: { path, exists: Boolean(path && existsSync(path)) }, settings, warnings, notes }, [
      `User config: ${path ? `${path}${existsSync(path) ? '' : ' (not created)'}` : 'off'}`,
      ...Object.entries(settings).map(([name, { value, source }]) =>
        `  ${name.padEnd(19)}${show(value)}  (${from(source)})`),
      ...warnings.map((warning) => `Warning: ${warning}.`),
      ...notes.map((note) => `Note: ${note}.`),
    ]);
    return 0;
  }

  if (sub === 'validate') {
    const user = loadUserConfig({ checkout: checkoutRoot(root), env });
    const known = knownRuleIds(root);
    const notes = (user.config.disabled_rules ?? []).filter((id) => !known.includes(id))
      .map((id) => `no bundled rule, built-in guard or rule of this project has the ID "${id}".${suggest(id, known)}`);
    const project = loadRepoConfig(checkoutRoot(root));
    const problems = [...user.warnings, ...project.errors.map((error) => `${project.source_path}: ${error}`)];
    const state = (file, exists, bad) => `${file}: ${!exists ? 'not created' : bad ? 'has problems' : 'valid'}`;
    print({ ok: !problems.length, user_config: path, project_config: project.source_path, problems, notes }, [
      path ? state(path, existsSync(path), user.warnings.length) : 'User config: off',
      state(project.source_path, project.exists, project.errors.length),
      ...problems.map((problem) => `Problem: ${problem}`),
      ...notes.map((note) => `Note: ${note}`),
    ]);
    return problems.length ? 1 : 0;
  }

  if (sub === 'init') {
    if (path && existsSync(path)) {
      print({ ok: true, status: 'unchanged', path }, [`${path} exists already. Change it with: modulator config set <key> <value>`]);
      return 0;
    }
    const plan = planUserConfig({ set: { schema_version: USER_CONFIG_SCHEMA_VERSION, mode: 'active', opinions: [], disabled_rules: [] }, root, env });
    saveUserConfig(plan);
    print({ ok: true, status: plan.status, path }, [`Created ${path}`, 'Change it with: modulator config set <key> <value>']);
    return 0;
  }

  if ((sub === 'set' && key !== undefined && raw !== undefined) || (sub === 'unset' && key !== undefined)) {
    const value = sub === 'set' ? parseUserSetting(key, raw, { root, anyRule: flags.force }) : undefined;
    const plan = planUserConfig({ ...(sub === 'set' ? { set: { [key]: value } } : { unset: [key] }), root, env });
    if (sub === 'unset' && plan.status === 'unchanged' && !USER_SETTINGS.includes(key)) {
      throw new Error(`Unknown setting "${key}".${suggest(key, USER_SETTINGS)} The settings are ${USER_SETTINGS.join(', ')}.`);
    }
    saveUserConfig(plan);
    print({ ok: true, status: plan.status, path, key, value: value ?? null, backup_path: plan.backupPath ?? null }, [
      plan.status === 'unchanged' ? `${path} ${sub === 'set' ? `already has ${key} = ${show(value)}` : `has no ${key}`}`
        : sub === 'set' ? `Set ${key} = ${show(value)} in ${path}` : `Removed ${key} from ${path}`,
      plan.backupPath ? `The previous version is in ${plan.backupPath}` : null,
      sub === 'set' && (USER_MODEL_KEYS.includes(key) || key === 'witness_models')
        ? 'Each build in a harness that has this check now uses the model, and its provider bills it. See: modulator config show' : null,
      sub === 'set' && value === 'build'
        ? 'Every new session now runs the finish checks, and may start a review that your provider bills. MODULATOR_ROLE=chat turns this off for one session.' : null,
    ]);
    return 0;
  }

  io.stderr(USAGE);
  return 2;
}
