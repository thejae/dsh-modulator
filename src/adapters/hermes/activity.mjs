// The lines that tell the user what Modulator did in one Hermes session. The Python side shows them.
// Pure Node >=22.19 ESM, zero external dependencies.

import { activityLine } from '../activity-line.mjs';
import { createActivityLog } from '../pi/activity-log.mjs';
import { RE_SOURCE_FILE } from '../../detectors/helpers.mjs';
import { commandName } from './commands.mjs';

const REVIEW_COST = 'Before the end, a review runs with your Hermes model and account. ' +
  'To skip it: hermes config set plugins.entries.modulator.settings.disable_rules fresh-self-review && hermes gateway stop';

/** Each method returns the text for one event, or null. */
export function createActivity({ mode, notices, describeRule, startsReviews, counts = new Map() }) {
  const shown = mode === 'active' && notices === 'on';
  const lines = [];
  const add = text => {
    counts.set(text, (counts.get(text) ?? 0) + 1);
    lines.push(text);
  };
  const log = createActivityLog({ describeRule, show: add });
  const line = text => (shown ? activityLine(text) : null);
  const take = () => {
    log.flush();
    const text = lines.splice(0).join('\n');
    return shown && text ? text : null;
  };
  let greeted = false;
  let warnedOff = false;
  return {
    counts,
    take,
    decide: log.decide,
    report: log.report,
    /** What reached the model with a tool result. */
    reportResult(outcomes, noteTool) {
      log.report(outcomes);
      if (noteTool) log.note(noteTool);
    },
    /** `isNew` is false for a session that continues. */
    started({ isNew, role, command }) {
      if (command === 'build' || (isNew && role === 'build' && !greeted)) {
        greeted = true;
        return line(`checks are on. A finish is held until they pass.${startsReviews ? ` ${REVIEW_COST}` : ''}`);
      }
      if (!isNew || greeted) return null;
      greeted = true;
      return line(command ? 'on' : `on. Start with ${commandName('spec')} <goal>`);
    },
    /** The user's session edits source, and no check will look at it. */
    edited(path) {
      if (warnedOff || !RE_SOURCE_FILE.test(path ?? '')) return null;
      warnedOff = true;
      return line(`checks are off. Use ${commandName('build')} to turn them on`);
    },
    finished(attempt) {
      log.finish(attempt);
      return take();
    },
    reviewStarted() {
      log.reviewStarted();
      return take();
    },
    /** The review ended without a problem that holds the finish. */
    reviewed(isComplete) {
      add(activityLine(isComplete ? 'the review found no problem to fix' : 'the review did not complete, so these changes were not reviewed'));
      return take();
    },
  };
}
