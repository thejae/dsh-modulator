import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { checkStoreFile } from '../packs/local-files.mjs';
import { checkBundle, contextOf } from '../core/model-profiles.mjs';
import { loadUserConfig, passesThrough } from './user-config.mjs';

// Provider routing, model revision and reasoning effort are not uniformly visible
// to adapters. Require a positive declaration from the user for those fields: the `model_profiles`
// setting of the user config names the file and the context that the profiles were measured in.
export function loadModelProfiles(host, checkout, registry, env = process.env, warn = console.warn, asOf = null) {
  const { file: path, context } = loadUserConfig({ checkout, env }).config.model_profiles ?? {};
  if (!path) return [];
  try {
    if (!isAbsolute(path) || passesThrough(path, checkout) || checkStoreFile(path)?.size > 1024 * 1024) {
      throw new Error('Profile file must be a small private file outside the checkout');
    }
    const bundle = JSON.parse(readFileSync(path, 'utf8'));
    checkBundle(bundle, registry);
    const today = asOf ?? new Date().toISOString().slice(0, 10);
    return bundle.profiles.filter(({ target, validThrough }) => {
      if (host !== target.host || contextOf(target) !== context) return false;
      const expiry = Date.parse(validThrough);
      if (!Number.isFinite(expiry) || new Date(expiry).toISOString().slice(0, 10) !== validThrough || validThrough < today) {
        warn('Modulator ignored an expired model profile. Revalidate it before use.');
        return false;
      }
      return true;
    });
  } catch {
    // Avoid echoing untrusted file contents. Ordinary checks must remain active.
    warn('Modulator ignored an invalid or inaccessible model_profiles file.');
    return [];
  }
}
