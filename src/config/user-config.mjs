// Preferences of the person who runs Modulator, from `~/.config/modulator/config.json`, or from
// `%APPDATA%\modulator\config.json` on Windows.
// They can choose which paid model receives the code, so they are never read from a checkout:
// `.modulator/config.json` has no settings for models or opinions, and a path inside the project is refused.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import nodePath, { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RUN_MODE_SET } from '../contracts/index.mjs';
import { isPathInsideDir, parseJsonText } from '../packs/local-files.mjs';
import { isProtectedRuleId } from '../packs/resolver.mjs';

/** `provider/model[:thinking]`, without characters that a shell would expand. */
export const RE_MODEL_REFERENCE = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9@][\w.:@/+-]*$/;
export const USER_MODEL_KEYS = Object.freeze(['second_look_model', 'review_model']);
// `self` is the build's own model. `self/x` would look like a provider with that name.
const RE_SELF_REFERENCE = /^self(?::(off|minimal|low|medium|high|xhigh|max))?$/;
const RE_THINKING_SUFFIX = /:(?:off|minimal|low|medium|high|xhigh|max)$/;
const WITNESS_KEY = 'witness_models';
const MAX_WITNESS_MODELS = 2;
const MAX_DISABLED_RULES = 200;
export const MAX_USER_CONFIG_BYTES = 64 * 1024;
export const USER_CONFIG_SCHEMA_VERSION = 'pathguided-modulator-user-config/v2';
export const USER_SETTINGS = Object.freeze(['mode', 'role', 'notices', 'opinions', ...USER_MODEL_KEYS, WITNESS_KEY, 'disabled_rules', 'capture_events', 'model_profiles']);
const RE_SLUG = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const OPINIONS_DIR = fileURLToPath(new URL('../../packs/opinion/', import.meta.url));

/** The names of the bundled opinion packs. */
export function listOpinions() {
  return readdirSync(OPINIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(OPINIONS_DIR, entry.name, 'pack.json')))
    .map((entry) => entry.name).sort();
}

/** Whether a witness entry names the build's own model, as `self` or `self:<thinking>`. */
export const isSelfReference = reference => RE_SELF_REFERENCE.test(reference);

/** Whether `name` can be a witness: `provider/model[:thinking]` or `self[:thinking]`. */
export const isWitnessReference = name =>
  isSelfReference(name) || (RE_MODEL_REFERENCE.test(name) && !name.startsWith('self/'));

/**
 * One or two `provider/model[:thinking]` or `self[:thinking]` names, from an array or from a string separated
 * by commas. A model that is named twice stays once, with its first thinking level.
 * Null if there are more, or if any of them is not such a name.
 */
export function parseWitnessModels(value) {
  const models = (typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : [])
    .map(model => typeof model === 'string' ? model.trim() : '');
  if (!models.length || models.length > MAX_WITNESS_MODELS || !models.every(isWitnessReference)) return null;
  const names = models.map(model => model.replace(RE_THINKING_SUFFIX, ''));
  return models.filter((_, i) => names.indexOf(names[i]) === i);
}

/**
 * Replace `self[:thinking]` with `buildModel`, a `provider/model` name. `thinking` is the level to use when the
 * entry has none. Any other reference stays as it is. Null if the build's model is not known.
 */
export function resolveWitnessModel(reference, buildModel, thinking = null) {
  const self = RE_SELF_REFERENCE.exec(reference);
  if (!self) return reference;
  if (!/^[^/\s]+\/\S+$/.test(buildModel ?? '')) return null;
  const level = self[1] ?? thinking;
  return level ? `${buildModel}:${level}` : buildModel;
}

/**
 * Where the preferences are, for reading and for writing. An empty `MODULATOR_USER_CONFIG` turns them off,
 * which gives null. On Windows an existing `~\.config\modulator\config.json` stays in use while there is none
 * in `%APPDATA%`, so dotfiles that are shared between systems work and a change never starts a second file.
 */
export function userConfigPath(env = process.env, { platform = process.platform, exists = existsSync } = {}) {
  const path = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  if (env.MODULATOR_USER_CONFIG !== undefined) {
    const own = env.MODULATOR_USER_CONFIG.trim();
    return own ? path.resolve(own) : null;
  }
  const inFolder = (base) => path.join(base, 'modulator', 'config.json');
  // The XDG specification says to ignore a relative path. It would lead into the project.
  if (env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)) return inFolder(env.XDG_CONFIG_HOME);
  const dotfile = inFolder(path.join(env.HOME || (platform === 'win32' && env.USERPROFILE) || homedir(), '.config'));
  if (platform !== 'win32') return dotfile;
  const appData = env.APPDATA && path.isAbsolute(env.APPDATA)
    ? env.APPDATA : path.join(env.USERPROFILE || homedir(), 'AppData', 'Roaming');
  return !exists(inFolder(appData)) && exists(dotfile) ? dotfile : inFolder(appData);
}

/** Also true when a link on the way leads out of the checkout: the checkout would then choose the file. */
export function passesThrough(path, checkout) {
  for (let at = path; ; at = dirname(at)) {
    if (isPathInsideDir(at, checkout)) return true;
    if (dirname(at) === at) return false;
  }
}

const toList = (value) => (typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : [null])
  .map((item) => typeof item === 'string' ? item.trim() : null).filter((item) => item !== '');

/** Keep the usable names of a list without quoting rejected values, which can contain secrets. */
function readNames(raw, accepts, expected) {
  const names = [...new Set(toList(raw))];
  const usable = names.filter((name) => name !== null && accepts(name));
  if (usable.length === names.length) return { value: usable };
  return { ...(usable.length ? { value: usable } : {}), problem: `contains invalid entries, and ${expected}` };
}

/**
 * Check one setting of the user config. `value` is what a session can use, and undefined if nothing is usable.
 * `problem` completes the sentence "it ..." and tells what was left out.
 */
export function readUserSetting(key, raw) {
  if (USER_MODEL_KEYS.includes(key)) {
    const value = typeof raw === 'string' ? raw.trim() : '';
    return RE_MODEL_REFERENCE.test(value) ? { value } : { problem: 'is not a provider/model[:thinking] string' };
  }
  if (key === WITNESS_KEY) {
    const value = parseWitnessModels(raw);
    return value ? { value } : { problem: 'is not one or two provider/model[:thinking] or self names' };
  }
  if (key === 'mode') return RUN_MODE_SET.has(raw) ? { value: raw } : { problem: 'is not active, silent or off' };
  // A saved `review` would turn every session into a review, so only the command or a variable starts one.
  if (key === 'role') return ['chat', 'build'].includes(raw) ? { value: raw } : { problem: 'is not chat or build' };
  if (key === 'notices' || key === 'capture_events') return ['on', 'off'].includes(raw) ? { value: raw } : { problem: 'is not on or off' };
  if (key === 'model_profiles') {
    const { file, context } = raw ?? {};
    return typeof file === 'string' && nodePath.isAbsolute(file) && typeof context === 'string' && context
      ? { value: { file, context } } : { problem: 'is not {"file": "/absolute/path", "context": "name"}' };
  }
  if (key === 'opinions') {
    const known = listOpinions();
    return readNames(raw, (name) => known.includes(name), `the opinion packs are ${known.join(', ')}`);
  }
  if (key === 'disabled_rules') {
    const result = readNames(raw, (id) => RE_SLUG.test(id) && !isProtectedRuleId(id), 'it takes rule and guard IDs, but not reserved safety checks');
    return (result.value?.length ?? 0) > MAX_DISABLED_RULES ? { problem: `has more than ${MAX_DISABLED_RULES} IDs` } : result;
  }
  throw new Error(`Unknown setting "${key}". Use ${USER_SETTINGS.join(', ')}.`);
}

/**
 * Load the preferences for a session in `checkout`. Never throws: whatever cannot be used is
 * left out of `config` and explained in `warnings`.
 */
export function loadUserConfig({ checkout, env = process.env }) {
  const path = userConfigPath(env);
  const config = {};
  const warnings = [];
  const result = { path, config, warnings };
  if (!path) return result;

  let data;
  try {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat) {
      if (env.MODULATOR_USER_CONFIG !== undefined) warnings.push(`${path} does not exist`);
      return result;
    }
    if (passesThrough(path, checkout)) {
      warnings.push(`${path} is ignored, because it is inside the project`);
      return result;
    }
    if (!stat.isFile() || stat.size > MAX_USER_CONFIG_BYTES) throw new Error('it is not a small regular file');
    const text = readFileSync(path, 'utf8');
    try {
      data = parseJsonText(text);
    } catch {
      throw new Error('it is not valid JSON'); // The parser's own message quotes the file.
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('it is not a JSON object');
  } catch (error) {
    warnings.push(`${path} is ignored: ${error.message}`);
    return result;
  }

  for (const key of USER_SETTINGS) {
    if (!Object.hasOwn(data, key)) continue;
    const { value, problem } = readUserSetting(key, data[key]);
    if (value !== undefined) config[key] = value;
    if (problem) warnings.push(`"${key}" in ${path} is ${value === undefined ? 'ignored, because it' : 'used in part, because it'} ${problem}`);
  }
  if (Object.hasOwn(data, 'schema_version') && data.schema_version !== USER_CONFIG_SCHEMA_VERSION) {
    warnings.push(`${path} has another schema_version than "${USER_CONFIG_SCHEMA_VERSION}", so some settings may not work`);
  }
  const unknown = Object.keys(data).filter(key => key !== 'schema_version' && !USER_SETTINGS.includes(key));
  if (unknown.length) warnings.push(`unknown settings in ${path} are ignored: ${unknown.map(key => JSON.stringify(key.slice(0, 64))).join(', ')}`);
  return result;
}

/** Whether the user wants the lines about what Modulator does, as `{ value, source }`. `user` comes from `loadUserConfig`. */
export function resolveNotices(user) {
  return user.config.notices ? { value: user.config.notices, source: user.path } : { value: 'on', source: 'default' };
}
