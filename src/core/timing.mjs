// Timing conditions operate only on resolved rules, after pack validation and trust checks.
import { resolveToolResultCandidates } from './conflicts.mjs';

// Supply a fixed counterpart for every live tell in the shipped packs. Unknown
// templates are excluded from both conditions so the detector sets stay paired.
const STATIC_TEXT = new Map([
  ['edit-mismatch', 'The edit target text did not match the file.'],
  ['missing-path', 'That path does not exist.'],
  ['recover-truncated-write', 'The file appears truncated or syntactically incomplete. Rewrite the complete file cleanly.'],
  ['green-checkpoint', 'Checks that passed earlier in this session are now failing. Investigate the regression before continuing.'],
  ['diff-hygiene', 'Clean up working-tree hygiene issues before finishing.'],
]);

function fixedText({ id, do: { tell } }) {
  return /\{[^}]+\}/.test(tell) ? STATIC_TEXT.get(id) : tell;
}

/** Say why the timing arms leave a rule out, or return null when they use it. */
export function timingExclusion(rule) {
  if (rule.when.event !== 'tool_result') return `it runs on ${rule.when.event}; the timing arms use only tool_result rules`;
  if (!rule.do.tell) return 'it sends no message; the timing arms compare only do.tell messages';
  if (!fixedText(rule)) return 'its message contains live values; the timing arms need a fixed text';
  return null;
}

export function timingRules(resolvedRules, live = false) {
  const selected = [];
  for (const resolved of resolvedRules) {
    const { rule } = resolved;
    if (timingExclusion(rule)) continue;
    const variant = { ...rule, do: { tell: live ? rule.do.tell : fixedText(rule) } };
    delete variant.if_ignored;
    selected.push({ ...resolved, rule: variant });
  }
  return selected;
}

// Match all calls in a turn before releasing any reminders. Each message goes
// through the usual resolver separately to retain queue order and share caps.
export function resolveYokedMessages({ session, event, observations, queue, rules, budgets, conflictResolution }) {
  const state = session.yoked ??= { lastMatch: new Map(), pending: [...queue], turn: 0, results: 0 };
  for (const { opportunity } of observations) {
    state.lastMatch.set(opportunity.rule_id, event.turn);
  }
  if (state.turn !== event.turn) {
    state.turn = event.turn;
    state.results = 0;
  }
  if (++state.results < (event.turn_call_count ?? 1)) return [];
  const outcomes = [];
  state.pending = state.pending.filter(item => {
    if (item.due_turn > event.turn || state.lastMatch.get(item.rule_id) >= event.turn - 1) return true;
    const resolvedRule = rules.get(item.rule_id);
    if (!resolvedRule || resolvedRule.rule.do.tell !== item.text) {
      throw new Error('Yoked message does not match a fixed study rule');
    }
    const candidate = {
      resolvedRule, action_type: 'tell', target: 'output',
      prompt_position: budgets.mid_session.append_at_turn_tail ? 'turn_tail' : 'tool_result',
      message: item.text, proposed_bytes: Buffer.byteLength(item.text, 'utf8'),
    };
    const [result] = resolveToolResultCandidates({
      candidates: [candidate], session, event, budgets, conflictResolution,
    });
    outcomes.push(result);
    return result.status !== 'selected';
  });
  return outcomes;
}
