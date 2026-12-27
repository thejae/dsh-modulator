// Preferences of the person who runs Modulator, from `~/.config/modulator/config.json`.
// They can choose which paid model receives the code, so they are never read from a checkout:
// `.modulator/config.json` has no such settings, and a path inside the project is refused.
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isPathInsideDir } from '../packs/local-files.mjs';

/** `provider/model[:thinking]`, without characters that a shell would expand. */
export const RE_MODEL_REFERENCE = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9@][\w.:@/+-]*$/;
export const USER_MODEL_KEYS = Object.freeze(['second_look_model', 'review_model']);
// `self` is the build's own model. `self/x` would look like a provider with that name.
const RE_SELF_REFERENCE = /^self(?::(off|minimal|low|medium|high|xhigh|max))?$/;
const RE_THINKING_SUFFIX = /:(?:off|minimal|low|medium|high|xhigh|max)$/;
const WITNESS_KEY = 'witness_models';
const MAX_WITNESS_MODELS = 2;
const MAX_BYTES = 64 * 1024;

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

/** Where the preferences are. An empty `MODULATOR_USER_CONFIG` turns them off, which gives null. */
export function userConfigPath(env = process.env) {
  if (env.MODULATOR_USER_CONFIG !== undefined) {
    const path = env.MODULATOR_USER_CONFIG.trim();
    return path ? resolve(path) : null;
  }
  // The XDG specification says to ignore a relative path. It would lead into the project.
  const base = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME : join(env.HOME || homedir(), '.config');
  return join(base, 'modulator', 'config.json');
}

/** Also true when a link on the way leads out of the checkout: the checkout would then choose the file. */
export function passesThrough(path, checkout) {
  for (let at = path; ; at = dirname(at)) {
    if (isPathInsideDir(at, checkout)) return true;
    if (dirname(at) === at) return false;
  }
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
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('it is not a small regular file');
    const text = readFileSync(path, 'utf8');
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('it is not valid JSON'); // The parser's own message quotes the file.
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('it is not a JSON object');
  } catch (error) {
    warnings.push(`${path} is ignored: ${error.message}`);
    return result;
  }

  for (const key of USER_MODEL_KEYS) {
    if (!Object.hasOwn(data, key)) continue;
    const value = typeof data[key] === 'string' ? data[key].trim() : '';
    if (RE_MODEL_REFERENCE.test(value)) config[key] = value;
    else warnings.push(`"${key}" in ${path} is ignored, because it is not a provider/model[:thinking] string`);
  }
  if (Object.hasOwn(data, WITNESS_KEY)) {
    const models = parseWitnessModels(data[WITNESS_KEY]);
    if (models) config[WITNESS_KEY] = models;
    else warnings.push(`"${WITNESS_KEY}" in ${path} is ignored, because it is not one or two provider/model[:thinking] or self names`);
  }
  const unknown = Object.keys(data).filter(key => key !== WITNESS_KEY && !USER_MODEL_KEYS.includes(key));
  if (unknown.length) warnings.push(`unknown settings in ${path} are ignored: ${unknown.map(key => JSON.stringify(key.slice(0, 64))).join(', ')}`);
  return result;
}
