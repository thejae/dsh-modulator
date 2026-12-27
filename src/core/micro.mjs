// Micro-randomized delivery for studies. At each moment a reminder would be sent, a
// seeded draw picks one arm: withhold it, send the shipped text, or send another wording.
// Limits, cooldowns and the expectation run the same way in every arm, so the arms differ
// only in the text the agent receives.
import { createHash } from 'node:crypto';

/**
 * Check a plan against the active rules and return it.
 * Plan: {seed, rules: {<rule id>: {arms: {<name>: null | true | <template>}, limit?: {...}}}}.
 * `null` withholds the reminder, `true` sends the shipped text.
 */
export function checkMicroPlan(plan, resolvedRules) {
  if (typeof plan?.seed !== 'string' || !plan.seed || !plan.rules || typeof plan.rules !== 'object') {
    throw new TypeError('microRandomize needs a seed and a rules object');
  }
  for (const [id, { arms, limit }] of Object.entries(plan.rules)) {
    const rule = resolvedRules.find(r => r.rule.id === id)?.rule;
    if (!rule) throw new Error(`microRandomize: rule "${id}" is not active`);
    if (rule.when.event !== 'tool_result' || !rule.do.tell || !rule.expect || rule.if_ignored) {
      throw new Error(`microRandomize: rule "${id}" must be a tool_result reminder with an expectation and no escalation`);
    }
    if (!Number.isSafeInteger(rule.expect.within_turns) || rule.expect.within_turns < 1) {
      throw new Error(`microRandomize: rule "${id}" needs a positive expect.within_turns`);
    }
    const values = Object.values(arms ?? {});
    if (values.length < 2 || values.some(v => v !== null && v !== true && (typeof v !== 'string' || !v))) {
      throw new Error(`microRandomize: rule "${id}" needs at least two arms, each null, true or a text`);
    }
    const count = value => Number.isSafeInteger(value) && value >= 0;
    if (limit !== undefined && !(limit && Object.entries(limit).every(([key, value]) =>
      ['per_session', 'cooldown_turns'].includes(key) && count(value)))) {
      throw new Error(`microRandomize: rule "${id}" has an invalid limit`);
    }
  }
  return plan;
}

/** The arm of one decision point. The same inputs always give the same arm. */
export function microArm(plan, sessionId, ruleId, seq) {
  const names = Object.keys(plan.rules[ruleId].arms);
  const draw = createHash('sha256').update([plan.seed, sessionId, ruleId, seq].join('\0')).digest().readUInt32BE(0);
  return names[Math.floor((draw / 2 ** 32) * names.length)];
}
