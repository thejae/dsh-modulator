// The deployment boundary is intentionally narrower than a rule pack. Profiles
// can add bounded messages, never replace rules or create obligations.
import { canonicalJson, computePackDigest, validateRule, checkRuleCapabilities } from '../contracts/index.mjs';

const token = value => typeof value === 'string' && /^[\w][\w.:@+-]{0,99}$/.test(value);
function fields(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !keys.includes(key))) throw new Error('Unexpected model profile fields');
}

export function checkTarget(target) {
  fields(target, ['host', 'model', 'role', 'provider', 'revision', 'reasoning']);
  const { host, model, role, provider, revision, reasoning } = target;
  if (typeof model !== 'string' ||
      ![host, provider, revision, reasoning].every(token) || model.length > 200 ||
      !model.split('/').every(token) || model === 'unknown-model' || !['build','review','chat'].includes(role)) {
    throw new Error('Invalid exact model profile target');
  }
}

export function contextOf({ provider, revision, reasoning }) {
  return [provider, revision, reasoning].join('/');
}

export function checkIntervention(item, registry) {
  fields(item, ['id', 'version', 'formulation', 'when', 'tell', 'limit', 'escalation']);
  const { id, version, formulation, when, tell, limit, escalation } = item;
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,37}$/.test(id) || !token(version) || !token(formulation) ||
      !['start','tool_result'].includes(when?.event) || 'model' in when || 'role' in when ||
      !Number.isInteger(limit?.per_session)) throw new Error('Invalid bounded reminder');
  const messages = [tell];
  if (escalation !== undefined) {
    fields(escalation, ['after', 'tell']);
    if (!Number.isInteger(escalation.after) || escalation.after < 1 || escalation.after >= limit.per_session) {
      throw new Error('Escalation must follow a selection within the session limit');
    }
    messages.push(escalation.tell);
  }
  for (const message of messages) {
    const check = validateRule({ id: 'profile-' + id, when, do: { tell: message }, limit },
      { registry, requireDetectorImpl: true });
    if (!check.ok) throw new Error(check.errors.join('; '));
  }
}

export function checkBundle(bundle, registry) {
  fields(bundle, ['schema', 'profiles', 'digest']);
  if (bundle.schema !== 'modulator-model-profiles/v1' || !Array.isArray(bundle.profiles) ||
      computePackDigest(bundle) !== bundle.digest) throw new Error('Invalid model profile bundle or digest');
  const seen = new Set();
  for (const profile of bundle.profiles) {
    fields(profile, ['target', 'interventions', 'evidence', 'validThrough']);
    checkTarget(profile.target);
    const key = canonicalJson(profile.target);
    if (seen.has(key)) throw new Error('Ambiguous model profiles');
    seen.add(key);
    if (!Array.isArray(profile.evidence) || profile.evidence.length !== 2 ||
        !['build','holdout'].every((stage, i) => {
          const e = profile.evidence[i];
          return e?.stage === stage && typeof e.trial === 'string' && e.trial &&
            [e.planHash, e.resultHash].every(h => typeof h === 'string' && /^[a-f0-9]{64}$/.test(h));
        }) || profile.evidence[0].trial === profile.evidence[1].trial ||
        !/^\d{4}-\d\d-\d\d$/.test(profile.validThrough)) throw new Error('Missing profile evidence or expiry');
    const items = profile.interventions;
    if (!Array.isArray(items) || !items.length || new Set(items.map(i => i.id)).size !== items.length) {
      throw new Error('Empty profile or conflicting interventions');
    }
    for (const item of items) checkIntervention(item, registry);
  }
}

// Called only at activation. Session counters stay separate across models and variants.
export function profileRules(profiles, { registry, capabilities, blocked }) {
  const rules = [];
  for (const profile of profiles) {
    checkTarget(profile.target);
    for (const item of profile.interventions) checkIntervention(item, registry);
    const digest = computePackDigest(profile);
    const suffix = digest.slice(7, 19);
    const group = profile.interventions.map(item => {
      const id = 'profile-' + item.id + '-' + suffix;
      const rule = { id, pack: 'universal', when: { ...item.when, role: profile.target.role },
        do: { tell: item.tell }, limit: item.limit };
      return { rule, pack_id: 'model-profile-' + suffix, pack_version: '1.0.0', pack_layer: 'universal',
        pack_digest: digest, profileModel: profile.target.model, escalation: item.escalation };
    });
    // Suppressing one member cannot silently deploy an untested subset.
    if (group.some(({ rule }) => blocked.has(rule.id) || !checkRuleCapabilities(rule, capabilities).ok)) continue;
    for (const { rule } of group) blocked.add(rule.id);
    rules.push(...group);
  }
  return rules;
}
