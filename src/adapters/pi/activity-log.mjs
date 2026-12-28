// The activity lines of one Pi session: which delivered actions belong on one line, and whether a held
// finish passed later. The extension shows the lines as session entries, which Pi never sends to the model.
// Pure Node >=22.19 ESM, zero external dependencies.

import { activityLine, describeActivity, describeSkippedChecks } from '../activity-line.mjs';

export const ACTIVITY_ENTRY = 'modulator-activity';

// Notes and holds that come from the hooks themselves, not from a rule.
const BUILT_IN = Object.freeze({
  'note:edit': 'a possible problem with this edit',
  'note:write': 'a possible problem with this file',
  'note:read': 'more context for this file',
  'note:bash': 'more facts about this result',
  'hold:verify': 'the last edits have not passed a check',
  'hold:findings': 'review findings are still open',
  'hold:review': 'the review found problems',
  'hold:no-review': 'the review did not complete',
  'hold:second-look': 'the second look named parts to check again',
  'hold:witness': 'a test of the finished build fails',
});

/** The hold that a finish result has beside those of the rules, or null. A cancelled finish is not held. */
function builtInHold({ hold, secondLook, witness, reviewResult, enteredRepairPhase, reviewBlocked }) {
  if (hold) return `hold:${hold}`;
  if (secondLook) return 'hold:second-look';
  if (witness) return 'hold:witness';
  if (enteredRepairPhase) return reviewResult?.verdict === 'needs-fix' ? 'hold:review' : 'hold:no-review';
  return reviewBlocked ? 'hold:no-review' : null;
}

/** The line for the checks of a build that could not run, or null. */
function skippedChecks({ observations } = {}, options) {
  const { facts = {}, git } = observations ?? {};
  const prefixes = Object.keys(facts).flatMap((name) => /^(.+)_(?:checker_missing|inputs_untracked)$/.exec(name)?.[1] ?? []);
  return describeSkippedChecks(facts, prefixes, { changed: Boolean(git?.review_sha256), ...options });
}

/**
 * @param {object} options
 * @param {(line: string, onceKeys?: string[]) => void} options.show Shows one line to the user
 * @param {(id: string) => string | undefined} [options.describeRule] Returns the description of a rule
 */
export function createActivityLog({ show, describeRule = () => undefined }) {
  const decided = new Map(); // Actions that wait for their outcome, by record ID.
  let actions = [];
  let records = [];
  let held = null; // What held the last finish: 'rule', or 'other' for a check without a verdict of its own.
  // A changed input is a time limit, which most commands get. One line for each rule is enough.
  const seen = new Set();
  let onceKeys = [];
  let attempt; // The event of the last finish attempt of a build.
  const markOnce = (key) => {
    if (seen.has(key)) return false;
    seen.add(key);
    onceKeys.push(key);
    return true;
  };
  const addBuiltIn = (id, type, target) => actions.push({ rule_id: id, action_type: type, target });

  function flush() {
    const line = describeActivity(actions, actions.map(({ rule_id: id }) => ({ rule_id: id, status: 'delivered' })), {
      records, describeRule: (id) => BUILT_IN[id] ?? describeRule(id),
    });
    actions = [];
    records = [];
    if (line) show(line, onceKeys);
    onceKeys = [];
  }

  return {
    /** Remember a decision of the engine. Some of its actions reach the model only with a later event. */
    decide(event, decision) {
      if (event.type === 'start') return;
      for (const action of decision.actions) decided.set(action.record_id, action);
      if (event.type !== 'finish') return;
      // A review inside the attempt has a finish event of its own.
      if (event.role === 'build') attempt = event;
      records.push(...decision.records ?? []);
    },

    /** Collect what reached the model. `flush` shows it, so one tool call gives one line. */
    report(outcomes) {
      for (const { record_id: id, status } of outcomes) {
        const action = decided.get(id);
        if (!action || status === 'proposed') continue;
        decided.delete(id);
        if (status !== 'delivered') continue;
        if (action.target === 'input' && !markOnce(`input:${action.pack_id}/${action.rule_id}`)) continue;
        actions.push(action);
      }
    },

    /** The hooks added a note of their own to the result of a tool call. */
    note(tool) {
      addBuiltIn(`note:${tool}`, 'tell', 'output');
    },

    /** Show a review when it starts. Its outcome is reported only after it ends. */
    reviewStarted() {
      const review = [...decided.values()].find(({ action_type: type }) => type === 'review');
      if (!review) return;
      decided.delete(review.record_id);
      actions.push(review);
      flush();
    },

    /** Show how a finish attempt ended. */
    finish(result) {
      const hold = result.refused && !result.stopped ? builtInHold(result) : null;
      if (hold) addBuiltIn(hold, 'refuse', 'finish');
      flush();
      if (result.refused) {
        if (hold) held = 'other';
        else if (result.ruleIds?.length) held ??= 'rule';
        return;
      }
      if (!result.chatBypass && result.mode !== 'silent' && result.mode !== 'off') {
        const skipped = skippedChecks(attempt, { isNew: (reason) => markOnce(`skip:${reason}`) });
        // The other holds ask the agent to look again. When it finishes, no check has shown that it was right.
        const passed = held === 'rule' && !result.reviewSkipReason && !skippedChecks(attempt) && !result.unresolvedChecks?.length;
        if (skipped) show(skipped, onceKeys);
        // With `incompleteVerification`, the user already has a warning about what is still open.
        else if (held && !result.incompleteVerification) {
          show(activityLine(passed ? 'checks passed, finish allowed' : 'finish allowed'));
        }
        onceKeys = [];
      }
      held = null;
      attempt = undefined;
    },

    flush,

    reset(savedKeys = []) {
      decided.clear();
      actions = [];
      records = [];
      held = null;
      seen.clear();
      for (const key of savedKeys) seen.add(key);
      onceKeys = [];
      attempt = undefined;
    },
  };
}
