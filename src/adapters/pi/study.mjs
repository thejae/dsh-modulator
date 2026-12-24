// Private, per-stage observations for the development A/B runner. The general
// record store intentionally omits message text and individual review usage.
import { appendFileSync, constants, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isPathOutsideCheckout } from './observations.mjs';

export function piStudyOptions({ stateDir, cwd, env = process.env }) {
  const stage = env.PI_MODULATOR_AB_STAGE;
  if (!stage) return null;
  if (!['build', 'review', 'repair'].includes(stage) || !isPathOutsideCheckout(stateDir, cwd)) {
    throw new Error('Invalid study stage or state directory');
  }
  const arm = env.PI_MODULATOR_TIMING_ARM;
  const silentRuleIds = env.PI_MODULATOR_SILENT_RULES?.split(',').filter(Boolean) ?? [];
  let queue = [];
  if (arm === 't4-yoked-reminder') {
    const schedule = JSON.parse(readFileSync(env.PI_MODULATOR_YOKED_SCHEDULE, 'utf8'));
    queue = schedule.queue;
    if (!Array.isArray(queue) || queue.some(m => !m.rule_id || !m.text || !Number.isSafeInteger(m.due_turn) || m.due_turn < 1)) {
      throw new Error('Invalid yoked reminder queue');
    }
  }
  function log(row) {
    appendFileSync(join(stateDir, 'ab-' + stage + '.jsonl'), JSON.stringify(row) + '\n', {
      mode: 0o600, flag: constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
    });
  }
  return {
    engine: { silentRuleIds, timingStudy: arm ? { arm, queue } : null },
    activated() { log({ type: 'activated' }); },
    hooks: {
      onEvent(event) {
        if (event.review_result && event.review_result.reviewer_session_id !== event.session_id) {
          const { reviewer_session_id, usage, verdict } = event.review_result;
          log({ type: 'review', reviewer_session_id, usage, verdict });
        }
      },
      onDelivery(event, actions, outcomes) {
        if (!arm) return;
        for (const action of actions) {
          if (action.action_type !== 'tell') continue;
          const outcome = outcomes.find(o => o.record_id === action.record_id);
          log({
            type: 'tell', rule_id: action.rule_id, text: action.message,
            source_turn: event.turn, source_seq: event.seq, status: outcome?.status ?? 'failed',
            bytes: outcome?.injected_bytes ?? 0,
          });
        }
      },
    },
  };
}
