// Opt-in executable check for `modulator-harness build --witness`. When a build passes its finish
// gates, another model looks for violations of the task in a disposable copy and proves each one with
// a probe. Only probes that fail again in a fresh copy reach the builder. After its repair the same
// frozen probes run once more, and a second model can then check the result without seeing them.
// The search, the copies and the replay are those of the Pi extension.
import { rmSync } from 'node:fs';
import { findWitnesses, formatReplayMessage, formatWitnessMessage, oneLine, replayWitnesses } from '../adapters/pi/witness.mjs';

// Time that a search leaves for the builder. With less than this, a passing build ends as it is.
export const WITNESS_REPAIR_MS = 60_000;

const describe = ({ section, quote, summary, runCmd, run }) =>
  ({ section, quote, summary, command: runCmd, status: run.status });

/**
 * `models` are one or two `provider/model[:thinking]` names. Each searches once in this run.
 * `remainingMs()` is the time left in the run. `whyNotNow()` says why the builder could not act
 * on a message now, or returns null. `record` is the part of result.json about this check.
 */
export function createWitnessCheck({
  models, timeoutMs, task, cwd, scratchDir, spend, signal, remainingMs, whyNotNow, log, onWarning,
}) {
  const record = { models, cost_usd: 0, checks: [] };
  let next = 0;
  let open = null; // The delivered probes, until their last replay.

  async function search(model, change) {
    const startedAt = Date.now();
    const entry = { model, status: 'skipped', cost_usd: 0 };
    record.checks.push(entry);
    let reason = whyNotNow();
    let found = null;
    if (!reason) {
      found = await findWitnesses({
        root: cwd, scratchDir, model, task, signal, timeoutMs, remainingMs: remainingMs() - WITNESS_REPAIR_MS,
      });
      if (found.usage) {
        // Null when Pi has no price for the model.
        entry.cost_usd = found.usage.spend_usd;
        entry.usage = found.usage;
        record.cost_usd += entry.cost_usd ?? 0;
        spend.usd += entry.cost_usd ?? 0;
      }
      reason = found.skipped ?? (found.witnesses.length ? whyNotNow() : null);
    }
    entry.elapsed_ms = Date.now() - startedAt;
    if (reason) entry.reason = reason;
    else entry.status = found.witnesses.length ? 'delivered' : 'none';
    if (found?.witnesses) entry.witnesses = found.witnesses.map(describe);
    if (entry.status === 'delivered') Object.assign(entry, { outcome: 'open', replays: [] });
    log({ phase: 'search', ...entry });
    if (reason) onWarning(`Witness check by ${model} skipped: ${reason}`);
    if (entry.status !== 'delivered') {
      found?.dispose?.();
      return null;
    }
    open = { found, entry, change, failing: found.witnesses, retried: false };
    return formatWitnessMessage(found);
  }

  async function replay(change) {
    const { found, entry } = open;
    // Without a change the result is known, and the builder has made its decision.
    if (!change || change !== open.change) {
      const result = await replayWitnesses(found, { root: cwd, signal, remainingMs: remainingMs() });
      open.failing = result.witnesses ?? [];
      const run = result.skipped ? { skipped: result.skipped } : { still_failing: open.failing.length };
      if (result.invalid) run.invalid = result.invalid;
      entry.replays.push(run);
      log({ phase: 'replay', model: entry.model, ...run });
      if (open.failing.length && !open.retried && !whyNotNow()) {
        open.retried = true;
        open.change = change;
        return formatReplayMessage({ witnesses: open.failing }, found.witnesses.length);
      }
    }
    const { skipped, invalid } = entry.replays.at(-1) ?? {};
    entry.outcome = open.failing.length ? 'failing' : skipped || invalid ? 'unknown' : 'passed';
    entry.still_failing = open.failing.map(describe);
    if (skipped) onWarning(`Witness replay skipped: ${skipped}`);
    if (invalid) onWarning(`Witness replay for ${entry.model} ended with ${invalid} invalid probe${invalid === 1 ? '' : 's'}.`);
    if (open.failing.length) {
      onWarning(`These probes of ${entry.model} still fail on the version checked. Check whether the task requires what they expect: ${
        open.failing.map(({ summary, runCmd }) => oneLine(summary || runCmd, 300)).join(' | ')}`);
    }
    // A later witness can reopen the build and change the files again.
    if (change && entry.outcome !== 'unknown') entry.outcome_diff_sha256 = change;
    found.dispose();
    open = null;
    return null;
  }

  return {
    record,
    /** The next message for the builder about its current `change`, or null when the build can end. */
    async check(change) {
      let message = open ? await replay(change) : null;
      while (!message && next < models.length && !signal.aborted) message = await search(models[next++], change);
      return message;
    },
    /** Delete every probe and copy. */
    dispose() {
      try {
        rmSync(scratchDir, { recursive: true, force: true, maxRetries: 3 });
      } catch { /* Outside the checkout, so it does no harm. */ }
    },
  };
}
