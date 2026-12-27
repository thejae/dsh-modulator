// Small helpers for scorecards, screening and research. The statistics for paired runs are in paired.mjs.
// Zero external dependencies; never uses Math.random() or wall-clock time.

/**
 * Deterministic 32-bit Mulberry32 PRNG.
 * @param {number} seed
 * @returns {() => number} uniform float in [0, 1)
 */
export function createSeededRng(seed = 20260401) {
  let state = (Number(seed) >>> 0) || 1;
  return function nextFloat() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function roundTo(value, decimals = 6) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return value;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Prompt cache hit share per timing-and-frontier-protocol.md:
 *   cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)
 * Returns null when denominator is 0 or token usage is missing.
 */
export function computeCacheHitShare(tokens) {
  if (!tokens || typeof tokens !== 'object') return null;
  const { input_tokens: input, cache_read_tokens: cacheRead, cache_write_tokens: cacheWrite } = tokens;
  if (![input, cacheRead, cacheWrite].every((v) => Number.isFinite(v) && v >= 0)) return null;
  const denom = input + cacheRead + cacheWrite;
  if (!Number.isFinite(denom) || denom <= 0) return null;
  return roundTo(cacheRead / denom, 6);
}
