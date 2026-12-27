// Shared mechanics for the synthetic decision screens. All evidence comes
// from fixtures and only the selected rule can act.
import { createStubAdapter, SCHEMA_VERSIONS } from '../contracts/index.mjs';
import { createEngine } from '../core/index.mjs';
import { loadBundledPacks } from '../packs/index.mjs';

export function loadProbe(task, registry) {
  const loaded = loadBundledPacks({ stacks: [task.stack], includeUniversal: false, registry });
  if (!loaded.ok) throw new Error(loaded.errors.join('\n'));
  const packs = loaded.packs.map(item => item.pack);
  const rule = packs.flatMap(pack => pack.rules).find(item => item.id === task.ruleId);
  if (!rule) throw new Error(`Missing behavior probe rule ${task.ruleId}`);
  return { task, rule, packs, registry };
}

export function createProbe({ packs, rule, registry }, model, { enabled = true, timingStudy = null } = {}) {
  const adapter = createStubAdapter();
  const engine = createEngine({
    mode: 'active', registry, capabilities: adapter.getCapabilities(), packs,
    disabledRules: packs.flatMap(p => p.rules.map(r => r.id)).filter(id => !enabled || id !== rule.id),
    approvedTeamDigests: packs.filter(p => p.layer === 'team').map(p => p.digest),
    timingStudy,
  });
  let seq = 0;
  return function dispatch(type, fields = {}) {
    const event = {
      schema_version: SCHEMA_VERSIONS.EVENT, role: 'build', phase: 'build', session_id: 'probe',
      type, model, turn: seq, seq: seq++, call_id: type.startsWith('tool_') ? 'call-' + seq : null,
      ...fields,
    };
    const decision = engine.evaluate(event);
    const outcomes = adapter.applyDecision(decision, event);
    if (outcomes.length) engine.reportDelivery(outcomes);
    if (outcomes.some(o => o.status !== 'delivered') || decision.actions.length > 1 ||
        decision.actions.some(a => !enabled || a.rule_id !== rule.id)) {
      throw new Error('Unexpected delivery in single-rule probe');
    }
    return decision.actions[0];
  };
}

export function shuffle(values, random) {
  const result = [...values];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}
