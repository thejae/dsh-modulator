// Pure deterministic statistical utilities for Pi Modulator v2 evaluation.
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

export function mean(values) {
  if (!values.length) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function sampleStdDev(values) {
  if (values.length < 2) return null;
  const m = mean(values);
  let sumSq = 0;
  for (const v of values) {
    const d = v - m;
    sumSq += d * d;
  }
  return Math.sqrt(sumSq / (values.length - 1));
}

/**
 * Linear-interpolated quantile on an ALREADY-SORTED numeric array (handles Infinity cleanly).
 * @param {number[]} sorted
 * @param {number} p in [0, 1]
 */
export function sortedQuantile(sorted, p) {
  if (!sorted.length) return null;
  if (p <= 0) return sorted[0];
  if (p >= 1) return sorted[sorted.length - 1];
  const idx = p * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  const a = sorted[lo];
  const b = sorted[hi];
  if (!Number.isFinite(a) || !Number.isFinite(b)) {
    return b;
  }
  return a + (b - a) * (idx - lo);
}

// Two-sided 95% Student-t critical values t_{0.975, df} for df = 1..30 and checkpoints up to 120.
const T95_TABLE = new Map([
  [1, 12.706205],
  [2, 4.302653],
  [3, 3.182446],
  [4, 2.776445],
  [5, 2.570582],
  [6, 2.446912],
  [7, 2.364624],
  [8, 2.306004],
  [9, 2.262157],
  [10, 2.228139],
  [11, 2.200985],
  [12, 2.178813],
  [13, 2.160369],
  [14, 2.144787],
  [15, 2.131450],
  [16, 2.119905],
  [17, 2.109816],
  [18, 2.100922],
  [19, 2.093024],
  [20, 2.085963],
  [21, 2.079614],
  [22, 2.073873],
  [23, 2.068658],
  [24, 2.063899],
  [25, 2.059539],
  [26, 2.055529],
  [27, 2.051831],
  [28, 2.048407],
  [29, 2.045230],
  [30, 2.042272],
]);

/**
 * Two-sided 95% Student-t critical value for df >= 1.
 * Exact table for df <= 30; Cornish-Fisher expansion accurate to < 1e-5 for df > 30.
 */
export function tCritical95(df) {
  if (!Number.isSafeInteger(df) || df < 1) return null;
  if (T95_TABLE.has(df)) return T95_TABLE.get(df);
  const z = 1.959963984540054;
  const z2 = z * z;
  const g1 = (z2 * z + z) / 4;
  const g2 = (5 * z2 * z2 * z + 16 * z2 * z + 3 * z) / 96;
  const g3 = (3 * z2 * z2 * z2 * z + 19 * z2 * z2 * z + 17 * z2 * z - 15 * z) / 384;
  return z + g1 / df + g2 / (df * df) + g3 / (df * df * df);
}

/**
 * Paired task-level 95% Student-t confidence interval on per-task differences.
 * @param {number[]} taskDiffs
 */
export function pairedTInterval95(taskDiffs) {
  const m = taskDiffs.length;
  if (m < 2) {
    return {
      available: false,
      mean: m === 1 ? roundTo(taskDiffs[0], 6) : null,
      sd: null,
      se: null,
      df: Math.max(0, m - 1),
      t_critical: null,
      low: null,
      high: null,
    };
  }
  const avg = mean(taskDiffs);
  const sd = sampleStdDev(taskDiffs);
  const se = sd / Math.sqrt(m);
  const df = m - 1;
  const tCrit = tCritical95(df);
  return {
    available: true,
    mean: roundTo(avg, 6),
    sd: roundTo(sd, 6),
    se: roundTo(se, 6),
    df,
    t_critical: roundTo(tCrit, 6),
    low: roundTo(avg - tCrit * se, 6),
    high: roundTo(avg + tCrit * se, 6),
  };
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
