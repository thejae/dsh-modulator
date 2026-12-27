// Trusted detector, built-in transformation, and fact registry factory for Pi Modulator v2.
// Pure ESM, zero external dependencies, zero live I/O/git/clock/network/model calls.

import { createRegistry } from '../contracts/registry.mjs';
import { BUILTIN_TRANSFORMS, registerBuiltinTransforms } from '../transforms/index.mjs';
import { STACK_DIAGNOSTIC } from './stack-diagnostic.mjs';
import { STACK_SIGNAL } from './stack-signal.mjs';
import { FRAMEWORK_SOURCE } from './framework.mjs';
import { FILE_CHECK_DETECTORS } from './file-checks.mjs';
import { STACK_ELIXIR_DETECTORS } from './stack-elixir.mjs';
import { STACK_TYPESCRIPT_DETECTORS } from './stack-typescript.mjs';
import { GIT_DETECTORS } from './git-status.mjs';
import { TEAM_EXAMPLE_DETECTORS } from './team-examples.mjs';
import { UNIVERSAL_BUILD_DETECTORS } from './universal-build.mjs';
import { UNIVERSAL_REVIEW_DETECTORS } from './universal-review.mjs';

export const BUILTIN_FACTS = Object.freeze([
  'facts',
  'nearby',
  'current',
  'regressed',
  'regressed_check',
  'problems',
  'file',
  'parse_error',
  'share',
  'review_brief',
  'framework_version',
]);

export const BUILTIN_DETECTORS = Object.freeze([
  ...UNIVERSAL_BUILD_DETECTORS,
  ...UNIVERSAL_REVIEW_DETECTORS,
  ...FILE_CHECK_DETECTORS,
  FRAMEWORK_SOURCE,
  STACK_SIGNAL,
  STACK_DIAGNOSTIC,
  ...STACK_TYPESCRIPT_DETECTORS,
  ...STACK_ELIXIR_DETECTORS,
  ...GIT_DETECTORS,
  ...TEAM_EXAMPLE_DETECTORS,
]);

/**
 * Register all built-in template fact names on a RegistryInterface instance.
 * @param {import('../contracts/types.mjs').RegistryInterface} registry
 * @returns {import('../contracts/types.mjs').RegistryInterface}
 */
export function registerBuiltinFacts(registry) {
  for (const name of BUILTIN_FACTS) {
    if (!registry.hasFact(name)) {
      registry.registerFact(name, { source: 'builtin' });
    }
  }
  return registry;
}

/**
 * Register all trusted built-in detectors on a RegistryInterface instance.
 * @param {import('../contracts/types.mjs').RegistryInterface} registry
 * @returns {import('../contracts/types.mjs').RegistryInterface}
 */
export function registerBuiltinDetectors(registry) {
  for (const def of BUILTIN_DETECTORS) {
    if (!registry.hasDetector(def.name)) {
      registry.registerDetector(def);
    }
  }
  return registry;
}

/**
 * Create a fully populated default trusted registry containing all built-in facts,
 * detectors, and transformations.
 *
 * @param {{
 *   extraFacts?: string[],
 *   extraDetectors?: import('../contracts/types.mjs').DetectorDefinition[],
 *   extraTransforms?: import('../contracts/types.mjs').TransformDefinition[],
 * }} [options]
 * @returns {import('../contracts/types.mjs').RegistryInterface}
 */
export function createDefaultRegistry(options = {}) {
  const registry = createRegistry();
  registerBuiltinFacts(registry);
  registerBuiltinDetectors(registry);
  registerBuiltinTransforms(registry);

  if (Array.isArray(options.extraFacts)) {
    for (const f of options.extraFacts) registry.registerFact(f);
  }
  if (Array.isArray(options.extraDetectors)) {
    for (const d of options.extraDetectors) registry.registerDetector(d);
  }
  if (Array.isArray(options.extraTransforms)) {
    for (const t of options.extraTransforms) registry.registerTransform(t);
  }

  return registry;
}

export {
  BUILTIN_TRANSFORMS,
  FILE_CHECK_DETECTORS,
  STACK_ELIXIR_DETECTORS,
  STACK_TYPESCRIPT_DETECTORS,
  TEAM_EXAMPLE_DETECTORS,
  UNIVERSAL_BUILD_DETECTORS,
  UNIVERSAL_REVIEW_DETECTORS,
  registerBuiltinTransforms,
};
