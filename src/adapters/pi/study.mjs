// Private, per-stage observations for the development A/B runner. The general
// record store intentionally omits message text and individual review usage.
import { appendFileSync, constants, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isPathOutsideCheckout } from './observations.mjs';

/**
 * Path of the pack that the A/B runner compares, or null. The runner keeps it outside the working
 * copy. Delete the file after loading it: the model can print this variable.
 */
export function studyCandidatePack(env = process.env) {
  return (env.PI_MODULATOR_AB_STAGE && env.PI_MODULATOR_AB_CANDIDATE_PACK) || null;
}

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
  // A micro-randomized plan sits outside the working copy, like the candidate pack.
  const plan = env.PI_MODULATOR_MICRO_PLAN ? JSON.parse(readFileSync(env.PI_MODULATOR_MICRO_PLAN, 'utf8')) : null;
  let lastTurn = null;
  function log(row) {
    appendFileSync(join(stateDir, 'ab-' + stage + '.jsonl'), JSON.stringify(row) + '\n', {
      mode: 0o600, flag: constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
    });
  }
  return {
    engine: {
      silentRuleIds, timingStudy: arm ? { arm, queue } : null,
      // Only the builder is randomized: a reviewer starts without the study variables.
      microRandomize: plan && stage === 'build' ? { ...plan, onAssign: row => log({ type: 'micro', ...row }) } : null,
    },
    activated() { log({ type: 'activated' }); },
    hooks: {
      onEvent(event) {
        lastTurn = event.turn;
        if (event.review_result && event.review_result.reviewer_session_id !== event.session_id) {
          const { reviewer_session_id, usage, verdict, findings } = event.review_result;
          log({ type: 'review', reviewer_session_id, usage, verdict, findings: findings?.length ?? 0, at: event.timestamp });
        }
      },
      // Why a build ended without a review appears nowhere else when it settles without the completion tool.
      onFinishResult(result) {
        log({
          type: 'finish', turn: lastTurn, accepted: result.accepted,
          repair_after: result.enteredRepairPhase ? result.reviewResult.reviewer_session_id : null,
          skip_reason: result.reviewSkipReason ?? null,
          blocked_reason: result.reviewBlocked ? result.reason : null,
        });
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
