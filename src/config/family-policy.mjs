// Automatic per-family runtime policy resolution.
// Lets Modulator enable proven model-specific optimizations and per-workload reasoning
// controls automatically for the model families where they cleared paired validation,
// without forcing them onto families where they do not help or regress, and with zero
// user configuration.
// Opt out via `MODULATOR_FAMILY_POLICY=off` (or `PI_MODULATOR_FAMILY_POLICY=off`).
import { modelFamily } from './model-family.mjs';

const OFF_VALUES = new Set(['0', 'false', 'no', 'off', 'disable', 'disabled']);
const ON_VALUES = new Set(['1', 'true', 'yes', 'on', 'enable', 'enabled']);

export const THINKING_LEVELS = Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export const WORKLOADS = Object.freeze(['build', 'review', 'witness', 'second_look', 'repair']);

const WORKLOAD_ENV_VARS = Object.freeze({
  build: ['PI_MODULATOR_BUILD_THINKING', 'MODULATOR_BUILD_THINKING'],
  review: ['PI_MODULATOR_REVIEW_THINKING', 'MODULATOR_REVIEW_THINKING'],
  witness: ['PI_MODULATOR_WITNESS_THINKING', 'MODULATOR_WITNESS_THINKING'],
  second_look: ['PI_MODULATOR_SECOND_LOOK_THINKING', 'MODULATOR_SECOND_LOOK_THINKING'],
  repair: ['PI_MODULATOR_REPAIR_THINKING', 'MODULATOR_REPAIR_THINKING'],
});

export const META_UV_EXPLICIT_POLICY_TELL =
  'Read the local check policy before using uv run. Use --locked to reject a stale lock before execution. Use --frozen only when a reproduction must run against the archived lock. Omit both switches when a refresh is explicitly required. Keep other tracked files unchanged.';

/**
 * Validated per-family runtime policies.
 * Entries are added here only after clearing paired build validation for that family.
 * Each policy entry has:
 *   {
 *     id: string,
 *     families: string[],          // modelFamily() names, e.g. ['Hy', 'DeepSeek']
 *     setting: string,             // runtime capability key, e.g. 'review_diff_walkthrough'
 *     value: unknown,              // value applied when active
 *     envOverride?: string[],      // explicit env var names that override family defaults
 *     summary: string,
 *     evidence: string,            // PR / trial reference
 *   }
 */
export const DEFAULT_FAMILY_POLICIES = Object.freeze([
  {
    id: 'meta-uv-explicit-policy',
    families: ['Meta'],
    setting: 'uv_explicit_policy',
    value: true,
    envOverride: ['PI_MODULATOR_UV_EXPLICIT_POLICY', 'MODULATOR_UV_EXPLICIT_POLICY'],
    summary: 'Use explicit --locked / --frozen / refresh exception wording for the bundled uv python-env reminder.',
    evidence: 'stack-replications.md (Ember 14/24 -> 24/24, +41.7 pp, -51% cost/pass) & uv-environment/host/README.md (Pi 23/32 -> 32/32, -31% cost/pass; Flash held at shipped)',
  },
]);

/**
 * Validated per-family, per-workload reasoning policies.
 * Each entry constrains or sets the thinking level for matching `(family, workload)` pairs:
 *   - `min`: raises an inherited thinking level below `min` up to `min` (safety floor)
 *   - `max`: lowers an inherited thinking level above `max` down to `max` (latency/cost ceiling)
 *   - `target`: sets an explicit thinking level when no user override was given
 */
export const DEFAULT_WORKLOAD_THINKING_POLICIES = Object.freeze([
  {
    id: 'deepseek-review-min-low',
    families: ['DeepSeek'],
    workloads: ['review', 'second_look'],
    min: 'low',
    summary: 'Keep DeepSeek isolated review and second-look reasoning at least low.',
    evidence: 'PR #445 (12/12 at low vs 1/12 at none) & PR #448 (18/18 at low vs 2/18 at none)',
  },
  {
    id: 'deepseek-build-min-low',
    families: ['DeepSeek'],
    workloads: ['build'],
    min: 'low',
    summary: 'Keep DeepSeek build reasoning at least low to avoid no-thinking turn churn and pass-rate drops.',
    evidence: 'M39 6-repo Pi build curve on deepseek-v4.1-flash-1214 (low 4/6, $0.0691/pass, 33.7 turns vs off 3/6, $0.1169/pass, 110.0 turns; high 4/6, $0.0847/pass)',
  },
  {
    id: 'hy-review-min-low',
    families: ['Hy'],
    workloads: ['review', 'second_look'],
    min: 'low',
    summary: 'Keep Hy isolated review and second-look reasoning at least low.',
    evidence: 'PR #445 (11/12 at low vs 5/12 at none) & PR #448 (18/18 at low vs 3/18 at none)',
  },
  {
    id: 'hy-build-min-high',
    families: ['Hy'],
    workloads: ['build'],
    min: 'high',
    summary: 'Keep Hy build reasoning at least high so default medium/low settings do not clamp into low.',
    evidence: 'M36 6-repo Pi build curve on hy4.1-flash (high 4/6 & 76/78 checks vs low 1/6 & 69/78, off 2/6 & 70/78)',
  },
  {
    id: 'mistral-build-max-low',
    families: ['Mistral'],
    workloads: ['build'],
    max: 'low',
    summary: 'Keep Mistral build reasoning at most low to avoid high-reasoning check regressions, timeouts, and spend bloat.',
    evidence: 'M40 6-repo Pi build curve on mistral-5-nano (low 4/6, 72/78 checks, 0 TO, $0.1741/pass, 15.3m vs high 4/6, 57/78 checks, 1 TO, $0.2115/pass, 18.6m)',
  },
]);

export function isFamilyPolicyEnabled(env = process.env) {
  const raw = (env?.PI_MODULATOR_FAMILY_POLICY ?? env?.MODULATOR_FAMILY_POLICY ?? '').trim().toLowerCase();
  return !OFF_VALUES.has(raw);
}

function normalizeThinkingLevel(raw) {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  return THINKING_LEVELS.includes(normalized) ? normalized : null;
}

function readExplicitEnv(names, env) {
  for (const name of names ?? []) {
    const raw = env?.[name];
    if (raw === undefined || String(raw).trim() === '') continue;
    const lower = String(raw).trim().toLowerCase();
    if (ON_VALUES.has(lower)) return { set: true, value: true, source: name };
    if (OFF_VALUES.has(lower)) return { set: true, value: false, source: name };
    return { set: true, value: String(raw).trim(), source: name };
  }
  return { set: false };
}

function readThinkingEnv(workload, env) {
  for (const name of WORKLOAD_ENV_VARS[workload] ?? []) {
    const level = normalizeThinkingLevel(env?.[name]);
    if (level) return { set: true, value: level, source: name };
  }
  return { set: false };
}

function applyThinkingBounds(current, policy) {
  const target = normalizeThinkingLevel(policy.target);
  if (target) return target;
  if (!current) return null;
  let idx = THINKING_LEVELS.indexOf(current);
  if (idx === -1) return current;
  const min = normalizeThinkingLevel(policy.min);
  const max = normalizeThinkingLevel(policy.max);
  if (min) idx = Math.max(idx, THINKING_LEVELS.indexOf(min));
  if (max) idx = Math.min(idx, THINKING_LEVELS.indexOf(max));
  return THINKING_LEVELS[idx];
}

/**
 * Resolve the effective thinking level for a `(model, workload)` pair.
 * Precedence:
 *   1. `explicitThinking` (e.g. `:low` suffix on `--modulator-review-model`)
 *   2. Per-workload env override (`PI_MODULATOR_<WORKLOAD>_THINKING` / `MODULATOR_<WORKLOAD>_THINKING`)
 *   3. Global opt-out (`MODULATOR_FAMILY_POLICY=off`) -> keep `currentThinking`
 *   4. Automatic family workload policy (`min`, `max`, or `target`)
 */
export function resolveWorkloadThinking(
  model,
  workload,
  currentThinking = null,
  { env = process.env, explicitThinking = null, registry = DEFAULT_WORKLOAD_THINKING_POLICIES } = {},
) {
  const family = modelFamily(model);
  const normalizedCurrent = normalizeThinkingLevel(currentThinking);
  const normalizedExplicit = normalizeThinkingLevel(explicitThinking);

  if (!WORKLOADS.includes(workload)) {
    return {
      thinking: normalizedExplicit ?? normalizedCurrent ?? currentThinking ?? null,
      changed: false,
      source: normalizedExplicit ? 'explicit' : 'inherited',
      workload,
      family,
      policyId: null,
      summary: null,
      evidence: null,
    };
  }

  if (normalizedExplicit) {
    return {
      thinking: normalizedExplicit,
      changed: Boolean(normalizedCurrent && normalizedExplicit !== normalizedCurrent),
      source: 'explicit',
      workload,
      family,
      policyId: null,
      summary: null,
      evidence: null,
    };
  }

  const envOverride = readThinkingEnv(workload, env);
  if (envOverride.set) {
    return {
      thinking: envOverride.value,
      changed: envOverride.value !== normalizedCurrent,
      source: `env:${envOverride.source}`,
      workload,
      family,
      policyId: null,
      summary: `Explicit ${workload} thinking override (${envOverride.value}).`,
      evidence: null,
    };
  }

  if (!isFamilyPolicyEnabled(env) || !family) {
    return {
      thinking: normalizedCurrent ?? currentThinking ?? null,
      changed: false,
      source: isFamilyPolicyEnabled(env) ? 'inherited' : 'disabled',
      workload,
      family,
      policyId: null,
      summary: null,
      evidence: null,
    };
  }

  let effective = normalizedCurrent;
  let appliedPolicy = null;
  for (const policy of registry ?? []) {
    if (!policy || !Array.isArray(policy.families) || !policy.families.includes(family)) continue;
    if (!Array.isArray(policy.workloads) || !policy.workloads.includes(workload)) continue;
    const next = applyThinkingBounds(effective, policy);
    if (next !== effective) {
      effective = next;
      appliedPolicy = policy;
    }
  }

  const finalThinking = effective ?? currentThinking ?? null;
  return {
    thinking: finalThinking,
    changed: Boolean(appliedPolicy && finalThinking !== normalizedCurrent),
    source: appliedPolicy ? `family:${family}` : 'inherited',
    workload,
    family,
    policyId: appliedPolicy?.id ?? null,
    summary: appliedPolicy?.summary ?? null,
    evidence: appliedPolicy?.evidence ?? null,
  };
}

function describeWorkloadPolicies(family, enabled, env, thinkingRegistry) {
  const entries = [];
  for (const workload of WORKLOADS) {
    const envOverride = readThinkingEnv(workload, env);
    if (envOverride.set) {
      entries.push({
        id: `${workload}-env-override`,
        workload,
        rule: `target=${envOverride.value}`,
        source: `env:${envOverride.source}`,
        summary: `Explicit ${workload} thinking override (${envOverride.value}).`,
        evidence: null,
      });
      continue;
    }
    if (!enabled || !family) continue;
    for (const policy of thinkingRegistry ?? []) {
      if (!policy || !Array.isArray(policy.families) || !policy.families.includes(family)) continue;
      if (!Array.isArray(policy.workloads) || !policy.workloads.includes(workload)) continue;
      const parts = [
        policy.target ? `target=${policy.target}` : null,
        policy.min ? `min=${policy.min}` : null,
        policy.max ? `max=${policy.max}` : null,
      ].filter(Boolean);
      entries.push({
        id: policy.id,
        workload,
        rule: parts.join(','),
        source: `family:${family}`,
        summary: policy.summary,
        evidence: policy.evidence,
      });
    }
  }
  return entries;
}

/**
 * Resolve automatic model-family runtime policies for `model`.
 * Explicit per-policy env overrides always take precedence over family defaults.
 */
export function resolveFamilyPolicy(
  model,
  { env = process.env, registry = DEFAULT_FAMILY_POLICIES, thinkingRegistry = DEFAULT_WORKLOAD_THINKING_POLICIES } = {},
) {
  const family = modelFamily(model);
  const enabled = isFamilyPolicyEnabled(env);
  const settings = {};
  const active = [];

  for (const policy of registry) {
    if (!policy || typeof policy.setting !== 'string') continue;
    const explicit = readExplicitEnv(policy.envOverride, env);
    if (explicit.set) {
      settings[policy.setting] = explicit.value;
      if (explicit.value !== false) {
        active.push({
          id: policy.id,
          setting: policy.setting,
          value: explicit.value,
          source: `env:${explicit.source}`,
          summary: policy.summary,
          evidence: policy.evidence,
        });
      }
      continue;
    }
    if (!enabled || !family) continue;
    if (Array.isArray(policy.families) && policy.families.includes(family)) {
      settings[policy.setting] = policy.value;
      active.push({
        id: policy.id,
        setting: policy.setting,
        value: policy.value,
        source: `family:${family}`,
        summary: policy.summary,
        evidence: policy.evidence,
      });
    }
  }

  const workloadThinking = describeWorkloadPolicies(family, enabled, env, thinkingRegistry);

  return {
    model: typeof model === 'string' && model.trim() ? model.trim() : null,
    family,
    enabled,
    settings,
    active,
    workload_thinking: workloadThinking,
  };
}
