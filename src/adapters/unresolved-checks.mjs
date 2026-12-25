// The warning for a finish that ended while checks were still open, shared by Pi and DSH.

/** Why the limits of the whole task stopped a refusal or a review. */
export const PARENT_LIMIT_REASONS = {
  cost_budget_exhausted: 'the spending limit for this task was reached',
  time_budget_exhausted: 'the time limit for this task was reached',
};

/**
 * Refusals are limited, so a finish can end while its checks are still open. Describe those checks
 * for the user. Two finishes with the same `key` left the same checks open on the same changes.
 * Returns null unless a check says that the code can be broken or unverified (`blocks_review`).
 */
export function describeUnresolvedChecks(gaps, revision) {
  if (!gaps.some(gap => gap.blocks_review)) return null;
  const why = PARENT_LIMIT_REASONS[gaps[0].reason] ?? 'the limit on refusing to finish was reached';
  return {
    message: [
      `Incomplete verification: the agent finished with unresolved checks because ${why}.`,
      ...gaps.map(gap => `- ${gap.rule_id}: ${gap.message}`),
    ].join('\n'),
    key: JSON.stringify([revision, gaps.map(gap => [gap.rule_id, gap.obligation_id])]),
  };
}
