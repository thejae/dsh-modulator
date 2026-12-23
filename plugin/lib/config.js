// Plugin configuration schema and normalization for @local/dsh-modulator.
//
// The DSH Loader validates a plugin's exported Config through the Standard
// Schema (`~standard.validate`). We keep the bundle dependency-free by
// implementing that protocol directly instead of importing Schemastery.

export const ROLES = Object.freeze(['ambient', 'build', 'review', 'off']);

export const DEFAULT_CONFIG = Object.freeze({
  profileSource: 'deepseek-official-v2',
  profileSha256: null,
  shadow: false,
  role: 'ambient',
  offline: false,
  specPath: null,
});

const ALLOWED_KEYS = new Set(['profileSource', 'profileSha256', 'shadow', 'role', 'offline', 'specPath']);
const RE_SHA256 = /^(?:sha256:)?[0-9a-f]{64}$/i;

function issue(message, key) {
  return key === undefined ? { message } : { message, path: [{ key }] };
}

/**
 * Normalize an optional SHA-256 pin to lowercase hex without the `sha256:` prefix.
 * @param {unknown} raw - Config or command value.
 * @returns {string | null} Normalized digest, or null when unset.
 * @throws {Error} When the value is not a 64-character hexadecimal digest.
 */
export function parseSha256(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw new Error('profile SHA-256 must be a 64-character hexadecimal string');
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!RE_SHA256.test(trimmed)) {
    throw new Error(`invalid SHA-256 pin ${JSON.stringify(raw)}; expected 64 hexadecimal characters`);
  }
  return trimmed.replace(/^sha256:/i, '').toLowerCase();
}

/**
 * Validate and normalize raw plugin config.
 * @param {unknown} input - Loader row config.
 * @returns {{ profileSource: string, profileSha256: string | null, shadow: boolean, role: string, offline: boolean, specPath: string | null }} Normalized config.
 */
export function validateConfig(input) {
  const raw = input === undefined || input === null ? {} : input;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { issues: [issue('config must be an object')] };
  }

  const issues = [];
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(key)) issues.push(issue(`unknown config key "${key}"`, key));
  }

  let profileSource = raw.profileSource === undefined ? DEFAULT_CONFIG.profileSource : raw.profileSource;
  if (typeof profileSource !== 'string' || !profileSource.trim()) {
    issues.push(issue('profileSource must be a non-empty bundled profile id, file path, or https URL', 'profileSource'));
  } else {
    profileSource = profileSource.trim();
    if (profileSource.toLowerCase() === 'off') profileSource = 'off';
  }

  let profileSha256 = null;
  if (raw.profileSha256 !== undefined && raw.profileSha256 !== null && raw.profileSha256 !== '') {
    if (typeof raw.profileSha256 !== 'string') {
      issues.push(issue('profileSha256 must be a 64-character hexadecimal string', 'profileSha256'));
    } else {
      try {
        profileSha256 = parseSha256(raw.profileSha256);
      } catch (error) {
        issues.push(issue(error.message, 'profileSha256'));
      }
    }
  }

  let shadow = raw.shadow === undefined ? DEFAULT_CONFIG.shadow : raw.shadow;
  if (typeof shadow !== 'boolean') {
    issues.push(issue('shadow must be a boolean', 'shadow'));
    shadow = false;
  }

  let offline = raw.offline === undefined ? DEFAULT_CONFIG.offline : raw.offline;
  if (typeof offline !== 'boolean') {
    issues.push(issue('offline must be a boolean', 'offline'));
    offline = false;
  }

  let role = raw.role === undefined ? DEFAULT_CONFIG.role : raw.role;
  if (typeof role !== 'string' || !ROLES.includes(role.trim().toLowerCase())) {
    issues.push(issue(`role must be one of ${ROLES.join(', ')}`, 'role'));
    role = DEFAULT_CONFIG.role;
  } else {
    role = role.trim().toLowerCase();
  }

  let specPath = null;
  if (raw.specPath !== undefined && raw.specPath !== null && raw.specPath !== '') {
    if (typeof raw.specPath !== 'string') {
      issues.push(issue('specPath must be a path string to a spec markdown file', 'specPath'));
    } else {
      const trimmed = raw.specPath.trim();
      specPath = trimmed || null;
    }
  }

  if (issues.length > 0) return { issues };
  return { value: { profileSource, profileSha256, shadow, role, offline, specPath } };
}

/**
 * Standard Schema v1 facade consumed by the Cordis Loader.
 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-modulator',
    validate(input) {
      return validateConfig(input);
    },
  },
};

/**
 * Throw a readable error when raw config is invalid.
 * @param {unknown} raw - Loader row config.
 * @returns {ReturnType<typeof validateConfig>['value']} Normalized config.
 */
export function normalizeConfig(raw) {
  const result = validateConfig(raw);
  if (result.issues) {
    const text = result.issues.map(item => item.path?.length
      ? `${item.message} (at ${item.path.map(segment => segment.key).join('.')})`
      : item.message).join('; ');
    throw new Error(`dsh-modulator: invalid config: ${text}`);
  }
  return result.value;
}
