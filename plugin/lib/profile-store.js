// Plugin-scoped, cross-agent profile cache with fail-closed loading.
// Profiles are parsed and schema-validated by the vendored loader, then cached
// once per source + SHA-256 pin. Templates are reworded to DSH syntax once.

import { loadProfile, matchesModel } from '../../src/profile-loader.mjs';
import { rewriteModelFacingText } from './normalize.js';

// DSH provider routes that serve the DeepSeek model family named by the
// upstream profiles as provider "deepseek".
const DSH_PROVIDER_TO_PROFILE = Object.freeze({
  'deepseek-official': 'deepseek',
  'deepseek-account': 'deepseek',
});

// Adapter capability filter: primitives the vendored engine implements and
// that the DSH adapter can deliver. Rules using any other primitive (for
// example fresh_context_subsession) are dropped without editing profiles.
const SUPPORTED_RULE_PRIMITIVES = new Set([
  'turn0_rule',
  'partial_write_recovery',
  'env_fact_sheet',
  'pre_commit_hygiene',
  'green_checkpoint_guard',
  'junior_protocol_gate',
  'edit_ergonomics',
  'missing_path_inventory',
  'shell_patch_guard',
  'parallelize_serial_tools',
  'serial_lookup_stop',
  'stuck_repair_pivot',
  'cold_diff_audit',
  'runtime_plumbing',
  'verification_gate',
  'review_inspection_nudges',
  'review_verdict_gates',
]);

export function dshProviderToProfileProvider(provider) {
  const normalized = String(provider ?? '').trim().toLowerCase();
  return DSH_PROVIDER_TO_PROFILE[normalized] ?? normalized;
}

/**
 * Check whether a DSH model selection matches a profile's declared selector.
 * @param {object} profile - Validated profile JSON.
 * @param {object | null | undefined} selection - DSH ModelSelection (`{ provider, model }`).
 * @returns {boolean} Whether the profile applies to the selection.
 */
export function selectionMatchesProfile(profile, selection) {
  if (!profile || !selection) return false;
  const provider = dshProviderToProfileProvider(selection.provider);
  const model = selection.model ?? selection.modelId ?? selection.id ?? '';
  if (!provider || !model) return false;
  return matchesModel(profile, provider, model);
}

function normalizeProfileForDsh(profile) {
  if (!profile || typeof profile !== 'object') return profile;
  if (Array.isArray(profile.rules)) {
    profile.rules = profile.rules.filter(rule =>
      rule && typeof rule === 'object' && SUPPORTED_RULE_PRIMITIVES.has(rule.primitive));
    for (const rule of profile.rules) {
      // DSH forbids tool-argument rewriting, so Pi's overlapping multi-hunk
      // edit merge has no equivalent. Keep the rule's anchor/excerpt behavior
      // but disable the unsupported merge parameter.
      if (rule.primitive === 'edit_ergonomics' && rule.params && typeof rule.params === 'object') {
        rule.params.normalize_overlapping_edits = false;
      }
      if (!rule.templates || typeof rule.templates !== 'object') continue;
      for (const key of Object.keys(rule.templates)) {
        const value = rule.templates[key];
        if (typeof value === 'string') rule.templates[key] = rewriteModelFacingText(value);
      }
    }
  }
  return profile;
}

/**
 * Create a profile cache shared by all agents of this plugin instance.
 * @param {{ cacheDir?: string | null, offline?: boolean }} options - Loader cache options.
 */
export function createProfileStore({ cacheDir = null, offline = false } = {}) {
  const entries = new Map();
  const keyOf = (source, sha256) => `${source}\u0000${sha256 ?? ''}`;

  return {
    keyOf,

    /**
     * Read a cached entry synchronously.
     * @param {string} source - Profile source.
     * @param {string | null} sha256 - Optional pin.
     */
    get(source, sha256) {
      return entries.get(keyOf(source, sha256)) ?? null;
    },

    /**
     * Load a profile, reusing the cached entry unless `force` is set.
     * Failures are stored as entries so agents fail closed instead of mutating.
     * @param {string} source - Bundled id, file path, or https URL.
     * @param {string | null} sha256 - Optional SHA-256 pin.
     * @param {{ force?: boolean }} options - Force re-read for `/modulator load`.
     */
    async load(source, sha256, { force = false } = {}) {
      if (source === 'off') {
        return { key: keyOf(source, sha256), source, sha256: null, record: null, error: null };
      }
      const key = keyOf(source, sha256);
      if (!force && entries.has(key)) return entries.get(key);
      let entry;
      try {
        const loaded = await loadProfile({
          source,
          expectedSha256: sha256 ?? undefined,
          cacheDir,
          offline,
        });
        normalizeProfileForDsh(loaded.profile);
        entry = { key, source, sha256, record: loaded, error: null };
      } catch (error) {
        entry = {
          key,
          source,
          sha256,
          record: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      entries.set(key, entry);
      return entry;
    },
  };
}
