// Trusted built-in transformation registry module for Pi Modulator v2.
// Pure ESM, zero external dependencies, zero filesystem/clock/network side effects.

import { COMPACT_OUTPUT_TRANSFORM, compactOutput } from './compact-output.mjs';
import {
  LIMIT_COMMAND_TIME_TRANSFORM,
  NORMALIZE_TOOL_INPUT_TRANSFORM,
  WIDEN_SMALL_READ_TRANSFORM,
  normalizeToolInput,
  widenSmallRead,
} from './normalize-tool-input.mjs';
import { STORE_AND_REFERENCE_TRANSFORM, storeAndReference } from './store-and-reference.mjs';

export const BUILTIN_TRANSFORMS = Object.freeze([
  COMPACT_OUTPUT_TRANSFORM,
  STORE_AND_REFERENCE_TRANSFORM,
  NORMALIZE_TOOL_INPUT_TRANSFORM,
  WIDEN_SMALL_READ_TRANSFORM,
  LIMIT_COMMAND_TIME_TRANSFORM,
]);

/**
 * Register all trusted built-in transformations on a RegistryInterface instance.
 * @param {import('../contracts/types.mjs').RegistryInterface} registry
 * @returns {import('../contracts/types.mjs').RegistryInterface}
 */
export function registerBuiltinTransforms(registry) {
  for (const def of BUILTIN_TRANSFORMS) {
    if (!registry.hasTransform(def.name)) {
      registry.registerTransform(def);
    }
  }
  return registry;
}

export {
  COMPACT_OUTPUT_TRANSFORM,
  LIMIT_COMMAND_TIME_TRANSFORM,
  NORMALIZE_TOOL_INPUT_TRANSFORM,
  STORE_AND_REFERENCE_TRANSFORM,
  WIDEN_SMALL_READ_TRANSFORM,
  compactOutput,
  normalizeToolInput,
  storeAndReference,
  widenSmallRead,
};
