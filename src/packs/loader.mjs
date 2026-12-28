// Declarative pack discovery, `.modulator/` loading, config validation, and SHA-256 verification.
// Loads bundled universal/stack packs and agent-neutral repository `.modulator/` packs & config.
// Pure Node >=22.19 ESM, zero external dependencies.

import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONTRACT_ERROR_CODES,
  PACK_LAYER_SET,
  RUN_MODE_SET,
  SCHEMA_VERSIONS,
  computePackDigest,
  loadSchema,
  validateRulePack,
} from '../contracts/index.mjs';
import {
  FORBIDDEN_PRIVILEGE_KEYS,
  assertPackNoPrivilegeExpansion,
} from './trust-store.mjs';
import { detectStacks as detectProjectStacks } from './detect-stacks.mjs';
import { canonicalizeRepoPath, isPathInsideDir, parseJsonText } from './local-files.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BUNDLED_PACKS_DIR = resolve(HERE, '..', '..', 'packs');

export const MODULATOR_DIR_NAME = '.modulator';
export const MODULATOR_CONFIG_FILE = 'config.json';
export const MODULATOR_PACK_FILE = 'pack.json';
export const MODULATOR_RULES_FILE = 'rules.json';

const RE_SLUG = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const RE_STACK_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const budgetDefinitions = loadSchema('adapterCapabilities').$defs;

const CONFIG_ALLOWED_KEYS = new Set([
  'schema_version',
  'stacks',
  'extra_stacks',
  'disabled_rules',
  'mode',
  'local_only',
  'use_universal',
  'retention',
  'redaction',
  'budgets',
]);

// These choose who gets the code and what it costs, or are a matter of taste, so a checkout cannot set them.
const USER_CONFIG_KEYS = new Set(['review_model', 'second_look_model', 'witness_models', 'opinions']);

const RETENTION_ALLOWED_KEYS = new Set(['max_age_days', 'max_records']);
const REDACTION_ALLOWED_KEYS = new Set(['extra_patterns', 'strip_file_excerpts']);
const FORBIDDEN_PRIVILEGE_SET = new Set(FORBIDDEN_PRIVILEGE_KEYS);

const SHORTHAND_RULES_ALLOWED_KEYS = new Set([
  'pack_id',
  'version',
  'owner',
  'description',
  'digest',
  'disabled_rules',
  'rules',
]);

function isPlainObject(val) {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function checkedPath(path, root) {
  if (!lstatSync(path, { throwIfNoEntry: false })) return null;
  const target = canonicalizeRepoPath(path);
  if (root && !isPathInsideDir(target, root)) {
    throw new Error(`Refused path outside ${root}: ${path}`);
  }
  return target;
}

function slugifyRepoName(repoPath, suffix = 'team') {
  const base = basename(repoPath)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[-._]+$/g, '');
  const prefix = base && /^[a-z0-9]/.test(base) ? base.slice(0, 48) : 'repo';
  const candidate = `${prefix}-${suffix}`.slice(0, 64);
  return RE_SLUG.test(candidate) ? candidate : `repo-${suffix}`;
}

function readJsonFile(filePath, root) {
  let text;
  try {
    const target = checkedPath(filePath, root);
    if (!target) return { ok: false, code: 'ENOENT', error: `File not found: ${filePath}` };
    if (!statSync(target).isFile()) throw new Error('Expected a regular file');
    text = readFileSync(target, 'utf8');
  } catch (err) {
    return {
      ok: false,
      error: `Failed to read ${filePath}: ${err.message}`,
      code: 'READ_ERROR',
    };
  }
  try {
    return { ok: true, value: parseJsonText(text) };
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON in ${filePath}: ${err.message}`,
      code: 'JSON_PARSE_ERROR',
    };
  }
}

/**
 * Strictly validate `.modulator/config.json` fail-closed.
 * Rejects unknown keys, permission-expansion fields, and spend-authorization fields.
 */
export function validateRepoConfig(config) {
  const issues = [];
  if (!isPlainObject(config)) {
    issues.push({
      code: CONTRACT_ERROR_CODES.INVALID_TYPE,
      path: 'config',
      message: 'config: expected plain JSON object',
    });
    return { ok: false, errors: issues.map((i) => i.message), issues };
  }

  for (const key of Object.keys(config)) {
    if (FORBIDDEN_PRIVILEGE_SET.has(key)) {
      issues.push({
        code: CONTRACT_ERROR_CODES.UNKNOWN_KEY,
        path: `config.${key}`,
        message: `config.${key}: repository config cannot declare "${key}" (permission expansion or spend authorization is forbidden)`,
      });
    } else if (USER_CONFIG_KEYS.has(key)) {
      issues.push({
        code: CONTRACT_ERROR_CODES.UNKNOWN_KEY,
        path: `config.${key}`,
        message: `config.${key}: a repository config cannot set "${key}". Each user sets it in their own user config`,
      });
    } else if (!CONFIG_ALLOWED_KEYS.has(key)) {
      issues.push({
        code: CONTRACT_ERROR_CODES.UNKNOWN_KEY,
        path: `config.${key}`,
        message: `config.${key}: unknown property "${key}"`,
      });
    }
  }

  if (Object.hasOwn(config, 'schema_version') && config.schema_version !== 'pathguided-modulator-config/v2') {
    issues.push({
      code: CONTRACT_ERROR_CODES.INVALID_ENUM,
      path: 'config.schema_version',
      message: 'config.schema_version: expected "pathguided-modulator-config/v2"',
    });
  }

  for (const key of ['stacks', 'extra_stacks']) {
    if (!Object.hasOwn(config, key)) continue;
    if (!Array.isArray(config[key]) || config[key].length > 32) {
      issues.push({
        code: CONTRACT_ERROR_CODES.INVALID_TYPE,
        path: `config.${key}`,
        message: `config.${key}: expected array of <= 32 stack pack names`,
      });
    } else {
      config[key].forEach((name, idx) => {
        if (typeof name !== 'string' || !RE_STACK_NAME.test(name)) {
          issues.push({
            code: CONTRACT_ERROR_CODES.INVALID_FORMAT,
            path: `config.${key}[${idx}]`,
            message: `config.${key}[${idx}]: invalid stack name ${JSON.stringify(name)}`,
          });
        }
      });
    }
  }

  if (Object.hasOwn(config, 'disabled_rules')) {
    if (
      !Array.isArray(config.disabled_rules) ||
      config.disabled_rules.length > 200 ||
      new Set(config.disabled_rules).size !== config.disabled_rules.length
    ) {
      issues.push({
        code: CONTRACT_ERROR_CODES.INVALID_TYPE,
        path: 'config.disabled_rules',
        message: 'config.disabled_rules: expected <= 200 unique rule IDs',
      });
    } else {
      config.disabled_rules.forEach((id, idx) => {
        if (typeof id !== 'string' || !RE_SLUG.test(id)) {
          issues.push({
            code: CONTRACT_ERROR_CODES.INVALID_FORMAT,
            path: `config.disabled_rules[${idx}]`,
            message: `config.disabled_rules[${idx}]: invalid rule ID ${JSON.stringify(id)}`,
          });
        }
      });
    }
  }

  if (Object.hasOwn(config, 'mode') && !RUN_MODE_SET.has(config.mode)) {
    issues.push({
      code: CONTRACT_ERROR_CODES.INVALID_ENUM,
      path: 'config.mode',
      message: 'config.mode: expected active, silent, or off',
    });
  }

  for (const boolKey of ['local_only', 'use_universal']) {
    if (Object.hasOwn(config, boolKey) && typeof config[boolKey] !== 'boolean') {
      issues.push({
        code: CONTRACT_ERROR_CODES.INVALID_TYPE,
        path: `config.${boolKey}`,
        message: `config.${boolKey}: expected boolean`,
      });
    }
  }

  if (Object.hasOwn(config, 'retention')) {
    const r = config.retention;
    if (!isPlainObject(r)) {
      issues.push({
        code: CONTRACT_ERROR_CODES.INVALID_TYPE,
        path: 'config.retention',
        message: 'config.retention: expected plain object',
      });
    } else {
      for (const k of Object.keys(r)) {
        if (!RETENTION_ALLOWED_KEYS.has(k)) {
          issues.push({
            code: CONTRACT_ERROR_CODES.UNKNOWN_KEY,
            path: `config.retention.${k}`,
            message: `config.retention.${k}: unknown property "${k}"`,
          });
        }
      }
      if (Object.hasOwn(r, 'max_age_days')) {
        if (typeof r.max_age_days !== 'number' || !Number.isSafeInteger(r.max_age_days) || r.max_age_days < 1 || r.max_age_days > 3650) {
          issues.push({
            code: CONTRACT_ERROR_CODES.INVALID_RANGE,
            path: 'config.retention.max_age_days',
            message: 'config.retention.max_age_days: expected integer in [1, 3650]',
          });
        }
      }
      if (Object.hasOwn(r, 'max_records')) {
        if (typeof r.max_records !== 'number' || !Number.isSafeInteger(r.max_records) || r.max_records < 1 || r.max_records > 1000000) {
          issues.push({
            code: CONTRACT_ERROR_CODES.INVALID_RANGE,
            path: 'config.retention.max_records',
            message: 'config.retention.max_records: expected integer in [1, 1000000]',
          });
        }
      }
    }
  }

  if (Object.hasOwn(config, 'redaction')) {
    const red = config.redaction;
    if (!isPlainObject(red)) {
      issues.push({
        code: CONTRACT_ERROR_CODES.INVALID_TYPE,
        path: 'config.redaction',
        message: 'config.redaction: expected plain object',
      });
    } else {
      for (const k of Object.keys(red)) {
        if (!REDACTION_ALLOWED_KEYS.has(k)) {
          issues.push({
            code: CONTRACT_ERROR_CODES.UNKNOWN_KEY,
            path: `config.redaction.${k}`,
            message: `config.redaction.${k}: unknown property "${k}"`,
          });
        }
      }
      if (Object.hasOwn(red, 'strip_file_excerpts') && typeof red.strip_file_excerpts !== 'boolean') {
        issues.push({
          code: CONTRACT_ERROR_CODES.INVALID_TYPE,
          path: 'config.redaction.strip_file_excerpts',
          message: 'config.redaction.strip_file_excerpts: expected boolean',
        });
      }
      if (Object.hasOwn(red, 'extra_patterns')) {
        if (
          !Array.isArray(red.extra_patterns) ||
          red.extra_patterns.length > 64 ||
          !red.extra_patterns.every((p) => typeof p === 'string' && p.length > 0 && p.length <= 256)
        ) {
          issues.push({
            code: CONTRACT_ERROR_CODES.INVALID_TYPE,
            path: 'config.redaction.extra_patterns',
            message: 'config.redaction.extra_patterns: expected array of <= 64 non-empty pattern strings',
          });
        } else {
          red.extra_patterns.forEach((pattern, i) => {
            try {
              new RegExp(pattern, 'g');
            } catch {
              const path = `config.redaction.extra_patterns[${i}]`;
              issues.push({ code: CONTRACT_ERROR_CODES.INVALID_FORMAT, path, message: `${path}: invalid regular expression` });
            }
          });
        }
      }
    }
  }

  if (Object.hasOwn(config, 'budgets')) {
    const b = config.budgets;
    if (!isPlainObject(b)) {
      issues.push({
        code: CONTRACT_ERROR_CODES.INVALID_TYPE,
        path: 'config.budgets',
        message: 'config.budgets: expected plain object (strictly clamped to user/adapter ceilings)',
      });
    } else {
      const budgetSections = budgetDefinitions.budgets.properties;
      for (const [sec, secVal] of Object.entries(b)) {
        if (!Object.hasOwn(budgetSections, sec)) {
          issues.push({
            code: CONTRACT_ERROR_CODES.UNKNOWN_KEY,
            path: `config.budgets.${sec}`,
            message: `config.budgets.${sec}: unknown budget section "${sec}"`,
          });
          continue;
        }
        if (!isPlainObject(secVal)) {
          issues.push({
            code: CONTRACT_ERROR_CODES.INVALID_TYPE,
            path: `config.budgets.${sec}`,
            message: `config.budgets.${sec}: expected plain object`,
          });
          continue;
        }
        // Repo budgets are partial overrides of the adapter contract.
        const definition = budgetSections[sec].$ref.split('/').at(-1);
        const fields = budgetDefinitions[definition].properties;
        for (const [k, value] of Object.entries(secVal)) {
          const path = `config.budgets.${sec}.${k}`;
          if (!Object.hasOwn(fields, k)) {
            issues.push({ code: CONTRACT_ERROR_CODES.UNKNOWN_KEY, path, message: `${path}: unknown property "${k}"` });
            continue;
          }
          const { type, minimum, maximum } = fields[k];
          const types = Array.isArray(type) ? type : [type];
          if (value === null && types.includes('null')) continue;
          const valid = types.includes('boolean') ? typeof value === 'boolean'
            : types.includes('integer') ? Number.isSafeInteger(value) : Number.isFinite(value);
          if (!valid) {
            issues.push({ code: CONTRACT_ERROR_CODES.INVALID_TYPE, path, message: `${path}: expected ${types.join(' or ')}` });
          } else if (value < minimum || value > maximum) {
            issues.push({ code: CONTRACT_ERROR_CODES.INVALID_RANGE, path, message: `${path}: outside adapter budget range` });
          }
        }
      }
    }
  }

  return {
    ok: issues.length === 0,
    errors: issues.map((i) => i.message),
    issues,
  };
}

/**
 * Load and validate `<repo>/.modulator/config.json` if present.
 */
export function loadRepoConfig(repoPath) {
  const canonicalRepo = canonicalizeRepoPath(repoPath);
  const configPath = join(canonicalRepo, MODULATOR_DIR_NAME, MODULATOR_CONFIG_FILE);
  const parsed = readJsonFile(configPath, canonicalRepo);
  if (parsed.code === 'ENOENT') {
    return {
      ok: true,
      exists: false,
      source_path: configPath,
      repo_path: canonicalRepo,
      config: null,
      errors: [],
      issues: [],
    };
  }

  if (!parsed.ok) {
    return {
      ok: false,
      exists: true,
      source_path: configPath,
      repo_path: canonicalRepo,
      config: null,
      errors: [parsed.error],
      issues: [{ code: parsed.code, path: configPath, message: parsed.error }],
    };
  }

  const check = validateRepoConfig(parsed.value);
  return {
    ok: check.ok,
    exists: true,
    source_path: configPath,
    repo_path: canonicalRepo,
    config: check.ok ? parsed.value : null,
    errors: check.errors,
    issues: check.issues,
  };
}

function normalizeShorthandRulesPayload(raw, repoPath) {
  if (Array.isArray(raw)) {
    return {
      ok: true,
      pack: {
        schema_version: SCHEMA_VERSIONS.RULE_PACK,
        pack_id: slugifyRepoName(repoPath, 'rules'),
        layer: 'team',
        version: '0.1.0',
        owner: 'repository',
        rules: raw,
      },
    };
  }

  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Expected JSON object or array of rules in .modulator/rules.json' };
  }

  // Already a full RulePack envelope
  if (Object.hasOwn(raw, 'schema_version') || Object.hasOwn(raw, 'layer')) {
    return { ok: true, pack: raw };
  }

  for (const key of Object.keys(raw)) {
    if (!SHORTHAND_RULES_ALLOWED_KEYS.has(key)) {
      return {
        ok: false,
        error: `Unknown key "${key}" in shorthand .modulator/rules.json`,
      };
    }
  }

  const wrapped = {
    schema_version: SCHEMA_VERSIONS.RULE_PACK,
    layer: 'team',
    pack_id: slugifyRepoName(repoPath, 'rules'),
    version: '0.1.0',
    owner: 'repository',
    rules: [],
    ...raw,
  };
  return { ok: true, pack: wrapped };
}

/**
 * Load a single declarative rule pack JSON file, compute and verify its canonical SHA-256 digest,
 * check security boundaries, and optionally run structural schema validation.
 *
 * @param {string} filePath
 * @param {{
 *   expectedLayer?: 'universal' | 'stack' | 'team',
 *   sourceKind?: 'bundled_universal' | 'bundled_stack' | 'repo_team' | 'explicit',
 *   repoPath?: string | null,
 *   allowShorthandRules?: boolean,
 *   verifyDigest?: boolean,
 *   validateSchema?: boolean,
 *   registry?: import('../contracts/types.mjs').RegistryInterface,
 * }} [options]
 */
export function loadPackFile(filePath, options = {}) {
  const absPath = resolve(filePath);
  const parsed = readJsonFile(absPath, options.sourceKind === 'repo_team' ? options.repoPath : null);
  if (!parsed.ok) {
    return {
      ok: false,
      loaded: null,
      errors: [parsed.error],
      issues: [{ code: parsed.code, path: absPath, message: parsed.error }],
    };
  }

  let packObj = parsed.value;
  if (options.allowShorthandRules && options.repoPath) {
    const norm = normalizeShorthandRulesPayload(packObj, options.repoPath);
    if (!norm.ok) {
      return {
        ok: false,
        loaded: null,
        errors: [norm.error],
        issues: [{ code: CONTRACT_ERROR_CODES.UNKNOWN_KEY, path: absPath, message: norm.error }],
      };
    }
    packObj = norm.pack;
  }

  if (!isPlainObject(packObj)) {
    const msg = `${absPath}: expected plain rule pack JSON object`;
    return {
      ok: false,
      loaded: null,
      errors: [msg],
      issues: [{ code: CONTRACT_ERROR_CODES.INVALID_TYPE, path: absPath, message: msg }],
    };
  }

  const issues = [];
  const privCheck = assertPackNoPrivilegeExpansion(packObj);
  issues.push(...privCheck.issues);

  const computedDigest = computePackDigest(packObj);
  const declaredDigest = typeof packObj.digest === 'string' ? packObj.digest : null;

  if (options.verifyDigest !== false && declaredDigest !== null && declaredDigest !== computedDigest) {
    issues.push({
      code: CONTRACT_ERROR_CODES.INVALID_DIGEST,
      path: `${absPath}:pack.digest`,
      message: `${absPath}: pack digest mismatch (declared ${declaredDigest}, computed ${computedDigest})`,
    });
  }

  if (options.expectedLayer && PACK_LAYER_SET.has(options.expectedLayer) && packObj.layer !== options.expectedLayer) {
    issues.push({
      code: CONTRACT_ERROR_CODES.LAYER_MISMATCH,
      path: `${absPath}:pack.layer`,
      message: `${absPath}: expected pack layer "${options.expectedLayer}", found "${packObj.layer}"`,
    });
  }

  if (options.validateSchema !== false) {
    const schemaRes = validateRulePack(packObj, {
      registry: options.registry,
      verifyDigest: options.verifyDigest !== false,
    });
    for (const iss of schemaRes.issues) {
      // Avoid duplicating INVALID_DIGEST if already recorded above
      if (iss.code === CONTRACT_ERROR_CODES.INVALID_DIGEST && issues.some((x) => x.code === CONTRACT_ERROR_CODES.INVALID_DIGEST)) {
        continue;
      }
      issues.push({ ...iss, path: `${absPath}:${iss.path}` });
    }
  }

  const loaded = {
    pack: packObj,
    pack_id: typeof packObj.pack_id === 'string' ? packObj.pack_id : basename(absPath, '.json'),
    layer: typeof packObj.layer === 'string' ? packObj.layer : (options.expectedLayer ?? 'team'),
    version: typeof packObj.version === 'string' ? packObj.version : '0.0.0',
    digest: computedDigest,
    declared_digest: declaredDigest,
    source_path: absPath,
    source_kind: options.sourceKind ?? 'explicit',
    repo_path: options.repoPath ? canonicalizeRepoPath(options.repoPath) : null,
  };

  return {
    ok: issues.length === 0,
    loaded,
    errors: issues.map((i) => i.message),
    issues,
  };
}

function findPackFilesInTarget(base, rootDir) {
  const candidates = [];
  function addFile(path) {
    const target = checkedPath(path, rootDir);
    if (!target) return false;
    if (!statSync(target).isFile()) throw new Error(`Expected a regular pack file at ${path}`);
    candidates.push(target);
    return true;
  }

  addFile(`${base}.json`);
  const dir = checkedPath(base, rootDir);
  if (dir && statSync(dir).isDirectory() && !addFile(join(dir, 'pack.json'))) {
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
      addFile(join(dir, file));
    }
  }
  return candidates;
}

/**
 * Load bundled `packs/universal` and requested `packs/stack/<name>` packs.
 * Protects against path traversal on stack names.
 */
export function loadBundledPacks({
  packsDir = DEFAULT_BUNDLED_PACKS_DIR,
  stacks = [],
  includeUniversal = true,
  requireUniversal = false,
  registry = undefined,
} = {}) {
  const rootDir = resolve(packsDir);
  const packs = [];
  const errors = [];
  const issues = [];

  function findFiles(base) {
    try {
      return findPackFilesInTarget(base, rootDir);
    } catch (err) {
      errors.push(err.message);
      issues.push({ code: 'READ_ERROR', path: base, message: err.message });
      return [];
    }
  }

  if (includeUniversal || requireUniversal) {
    const universalBase = resolve(rootDir, 'universal');
    const files = findFiles(universalBase);
    if (files.length === 0 && requireUniversal) {
      const msg = `Universal pack not found under ${universalBase}`;
      errors.push(msg);
      issues.push({ code: 'PACK_NOT_FOUND', path: universalBase, message: msg });
    }
    for (const file of files) {
      const res = loadPackFile(file, {
        expectedLayer: 'universal',
        sourceKind: 'bundled_universal',
        registry,
      });
      if (res.ok && res.loaded) {
        // A custom packs folder holds the user's own rules, so only the shipped pack counts as a default.
        packs.push(rootDir === DEFAULT_BUNDLED_PACKS_DIR ? { ...res.loaded, default_pack: true } : res.loaded);
      } else {
        errors.push(...res.errors);
        issues.push(...res.issues);
      }
    }
  }

  const stackList = Array.isArray(stacks) ? stacks : [];
  for (const stackName of stackList) {
    if (typeof stackName !== 'string' || !RE_STACK_NAME.test(stackName)) {
      const msg = `Invalid stack pack name ${JSON.stringify(stackName)}: must match ${RE_STACK_NAME}`;
      errors.push(msg);
      issues.push({ code: CONTRACT_ERROR_CODES.INVALID_FORMAT, path: `stacks.${stackName}`, message: msg });
      continue;
    }

    const stackBase = resolve(rootDir, 'stack', stackName);
    const files = findFiles(stackBase);
    if (files.length === 0) {
      const msg = `Stack pack "${stackName}" not found under ${stackBase}`;
      errors.push(msg);
      issues.push({ code: 'PACK_NOT_FOUND', path: stackBase, message: msg });
      continue;
    }

    for (const file of files) {
      const res = loadPackFile(file, {
        expectedLayer: 'stack',
        sourceKind: 'bundled_stack',
        registry,
      });
      if (res.ok && res.loaded) {
        packs.push(res.loaded);
      } else {
        errors.push(...res.errors);
        issues.push(...res.issues);
      }
    }
  }

  return {
    ok: issues.length === 0,
    packs,
    errors,
    issues,
  };
}

/**
 * Load repository-local agent-neutral `.modulator/` artifacts:
 * - `.modulator/config.json`
 * - `.modulator/pack.json`
 * - `.modulator/rules.json`
 *
 * Team packs are returned with computed SHA-256 digests and canonical repo path so
 * the resolver and trust store can verify approval fail-closed before activation.
 */
export function loadRepoModulatorDir(repoPath, options = {}) {
  const canonicalRepo = canonicalizeRepoPath(repoPath);
  const modDir = join(canonicalRepo, MODULATOR_DIR_NAME);
  const configResult = loadRepoConfig(canonicalRepo);

  const packs = [];
  const errors = [...configResult.errors];
  const issues = [...configResult.issues];

  for (const file of [MODULATOR_PACK_FILE, MODULATOR_RULES_FILE]) {
    const res = loadPackFile(join(modDir, file), {
      expectedLayer: 'team',
      sourceKind: 'repo_team',
      repoPath: canonicalRepo,
      allowShorthandRules: file === MODULATOR_RULES_FILE,
      verifyDigest: options.verifyDigest !== false,
      validateSchema: options.validateSchema !== false,
      registry: options.registry,
    });
    if (res.issues[0]?.code === 'ENOENT') continue;
    // Preserve failed descriptors for auditing. The resolver enforces their source layer.
    if (res.loaded && (res.ok || options.includeFailedTeamPacks)) {
      packs.push({ ...res.loaded, load_errors: res.errors, load_issues: res.issues });
    }
    errors.push(...res.errors);
    issues.push(...res.issues);
  }

  return {
    ok: issues.length === 0,
    repo_path: canonicalRepo,
    modulator_dir: modDir,
    config: configResult.config,
    config_path: configResult.exists ? configResult.source_path : null,
    packs,
    errors,
    issues,
  };
}

/**
 * Discover and load all packs for a session:
 * bundled `universal`, requested/configured `stack` packs, repository `.modulator/` packs,
 * optional opinion pack names, and explicit extra pack paths.
 *
 * With `detectStacks`, a project that names no stack gets the bundled packs that match its files.
 * `stacks` in the config (even an empty list) or a stack pack in `extraPackPaths` is a choice and
 * turns this off. It is off by default so that replay and evaluation load only what they name.
 * `extra_stacks` in the config adds packs in either case and leaves detection as it is.
 */
export function discoverPacks({
  packsDir = DEFAULT_BUNDLED_PACKS_DIR,
  repoPath = null,
  stacks = [],
  detectStacks = false,
  currentEdit = undefined,
  opinions = [],
  includeUniversal,
  requireUniversal = false,
  extraPackPaths = [],
  registry = undefined,
  includeFailedTeamPacks = false,
} = {}) {
  let repoResult = null;
  const errors = [];
  const issues = [];
  const allPacks = [];

  if (repoPath) {
    repoResult = loadRepoModulatorDir(repoPath, {
      registry,
      includeFailedTeamPacks,
    });
    errors.push(...repoResult.errors);
    issues.push(...repoResult.issues);
  }

  const effectiveIncludeUniversal =
    includeUniversal !== undefined
      ? includeUniversal
      : (repoResult?.config?.use_universal ?? true);

  const mergedStacks = [
    ...new Set([
      ...(Array.isArray(repoResult?.config?.stacks) ? repoResult.config.stacks : []),
      ...(Array.isArray(stacks) ? stacks : []),
    ]),
  ];
  const namedStacks = [...new Set([...mergedStacks, ...(repoResult?.config?.extra_stacks ?? [])])];

  const bundled = loadBundledPacks({
    packsDir,
    stacks: namedStacks,
    includeUniversal: effectiveIncludeUniversal,
    requireUniversal,
    registry,
  });
  allPacks.push(...bundled.packs);
  errors.push(...bundled.errors);
  issues.push(...bundled.issues);

  // Style choices are explicit. They never suppress framework discovery, and a
  // checkout cannot substitute its own file for a selected bundled opinion.
  for (const name of new Set(opinions)) {
    if (typeof name !== 'string' || !RE_STACK_NAME.test(name)) {
      const message = `Invalid opinion name ${JSON.stringify(name)}`;
      errors.push(message);
      issues.push({ code: CONTRACT_ERROR_CODES.INVALID_FORMAT, path: 'opinions', message });
      continue;
    }
    const file = join(DEFAULT_BUNDLED_PACKS_DIR, 'opinion', name, 'pack.json');
    const res = loadPackFile(file, { expectedLayer: 'stack', sourceKind: 'bundled_stack', registry });
    if (res.ok) allPacks.push(res.loaded);
    else {
      errors.push(...res.errors);
      issues.push(...res.issues);
    }
  }

  const extraPacks = [];
  for (const extraPath of extraPackPaths) {
    const res = loadPackFile(extraPath, {
      sourceKind: 'explicit',
      repoPath,
      registry,
    });
    if (res.ok && res.loaded) {
      extraPacks.push(res.loaded);
    } else {
      errors.push(...res.errors);
      issues.push(...res.issues);
    }
  }

  if (detectStacks && mergedStacks.length === 0 && repoResult && !Object.hasOwn(repoResult.config ?? {}, 'stacks') &&
      !extraPacks.some((p) => p.layer === 'stack')) {
    for (const { stack, file } of detectProjectStacks(repoResult.repo_path, currentEdit)) {
      if (namedStacks.includes(stack)) continue;
      const found = loadBundledPacks({ packsDir, stacks: [stack], includeUniversal: false, registry });
      // Nobody asked for this pack, so a custom packs folder can leave it out.
      if (found.issues.some((issue) => issue.code === 'PACK_NOT_FOUND')) continue;
      allPacks.push(...found.packs.map((p) => ({ ...p, detected_from: file })));
      errors.push(...found.errors);
      issues.push(...found.issues);
    }
  }

  if (repoResult) {
    allPacks.push(...repoResult.packs);
  }
  allPacks.push(...extraPacks);

  return {
    ok: issues.length === 0,
    repo_path: repoResult?.repo_path ?? (repoPath ? canonicalizeRepoPath(repoPath) : null),
    config: repoResult?.config ?? null,
    config_path: repoResult?.config_path ?? null,
    packs: allPacks,
    errors,
    issues,
  };
}
