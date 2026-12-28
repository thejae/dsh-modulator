// One short line for the user each time Modulator does something, such as
// "Modulator · finish held: typecheck has not passed since the last edit".
// The line is only for the user. A host that cannot keep it away from the model must not show it.
// Pure Node >=22.19 ESM, zero external dependencies.
const PREFIX = 'Modulator · ';
const MAX_DETAIL_CHARS = 110;
const UNIVERSAL_PACK = 'pathguided-universal';

/** What a delivered action did, for the bundled rules that act often. The description of a rule covers the others. */
const DONE = Object.freeze({
  'edit-mismatch': 'showed the current lines after a failed edit',
  'missing-path': 'listed nearby files after a wrong path',
  'recover-truncated-write': 'reported an incomplete file',
  'use-edit-tools': 'suggested the edit tools instead of a shell command',
  'batch-calls': 'suggested running independent calls together',
  'green-checkpoint': 'reported a check that passed before and now fails',
  'diff-hygiene': 'reported leftovers in the changes',
  'limit-root-search-time': 'set a time limit on a search of the whole disk',
  'limit-test-time': 'set a time limit on a check',
  'limit-command-time': 'set a time limit on a command',
  'offload-large-output': 'stored a large output outside the chat',
  'shell-output-compact': 'shortened a long output',
  'block-root-traversal': 'blocked a search outside the project',
  'fresh-self-review': 'started a review of the changes',
});

/** Why a finish is held. */
const OPEN = Object.freeze({
  'pathguided-stack-typescript-node/ts-typecheck-before-finish': 'typecheck has not passed since the last edit',
  'pathguided-stack-python-mypy/python-mypy-before-finish': 'mypy has not passed since the last edit',
  'pathguided-stack-python-pytest/python-pytest-before-finish': 'the tests have not passed since the last edit',
  'pathguided-stack-go/go-check-before-finish': 'no Go check has passed since the last edit',
  'pathguided-stack-rust/rust-check-before-finish': 'no Cargo check has passed since the last edit',
  'pathguided-stack-elixir/elixir-compile-and-test-before-finish': 'no Mix check has passed since the last edit',
  'pathguided-stack-flutter-strict/flutter-check-before-finish': 'no Flutter check has passed since the last edit',
  [`${UNIVERSAL_PACK}/green-checkpoint`]: 'a check that passed before now fails',
  [`${UNIVERSAL_PACK}/diff-hygiene`]: 'the changes still have leftovers',
  [`${UNIVERSAL_PACK}/verify-after-edit`]: 'nothing has checked the last edit',
  [`${UNIVERSAL_PACK}/inspect-diff`]: 'the changes were not read again',
});

/** Reduce text to a short part of one line. It can come from a team pack, so it must not control the terminal. */
function clip(text) {
  const line = String(text).replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().replace(/[.:]$/, '');
  return line.length <= MAX_DETAIL_CHARS ? line : `${line.slice(0, MAX_DETAIL_CHARS - 1).trimEnd()}…`;
}

const lowerFirst = (text) => /^\p{Lu}\p{Ll}/u.test(text) ? text[0].toLowerCase() + text.slice(1) : text;

function describeAction({ rule_id: id, action_type: type, target, pack_id: pack, pack_layer: layer }, describeRule) {
  const isFinishHold = type === 'refuse' && target === 'finish';
  const holdKey = `${pack}/${id}`;
  const open = layer !== 'team' && Object.hasOwn(OPEN, holdKey) ? OPEN[holdKey] : null;
  if (isFinishHold && open) return { held: open };
  if (!isFinishHold && layer === 'universal' && pack === UNIVERSAL_PACK && Object.hasOwn(DONE, id)) {
    return { text: DONE[id] };
  }
  const about = clip(lowerFirst(describeRule(id) || `rule ${id}`));
  if (isFinishHold) return { held: about };
  if (type === 'refuse') return { text: `blocked a call: ${about}` };
  if (type === 'review') return { text: `started a review: ${about}` };
  return { text: type === 'change' ? `changed a call or its output: ${about}` : `reminder: ${open ?? about}` };
}

/** Put the prefix in front of what happened. */
export const activityLine = (text) => `${PREFIX}${text}`;

/**
 * The line for one event, or null when Modulator did nothing that the user should see.
 * Several actions share one line. Text at the start of a session is background, so it gets no line.
 *
 * @param {object[]} actions The actions of an engine decision
 * @param {{ rule_id: string, status: string }[]} outcomes What the adapter reported for them
 * @param {{ eventType?: string, records?: object[], describeRule?: (id: string) => string | undefined }} [options]
 *   `describeRule` returns the description of a rule, for the rules that have no phrase here. `records` are those of
 *   the decision: when several rules hold a finish, only the first has an action, and the records name the others.
 */
export function describeActivity(actions = [], outcomes = [], { eventType, records = [], describeRule = () => undefined } = {}) {
  if (eventType === 'start') return null;
  const delivered = new Set(outcomes.filter(({ status }) => status === 'delivered').map(({ rule_id: id }) => id));
  const sent = actions.filter(({ rule_id: id }) => delivered.has(id));
  const isHeld = sent.some(({ action_type: type, target }) => type === 'refuse' && target === 'finish');
  const combined = isHeld ? records.filter(({ decision }) => decision.suppression_reason === 'conflict_combined_finish_refusal') : [];
  const parts = [...sent, ...combined.map(({ opportunity }) => opportunity)].map((action) => describeAction(action, describeRule));
  const unique = (key) => [...new Set(parts.map((part) => part[key]).filter(Boolean))];
  const held = unique('held');
  const all = [...unique('text'), ...(held.length ? [`finish held: ${held.join('; ')}`] : [])];
  return all.length ? activityLine(all.join('; ')) : null;
}

/**
 * The line for a finish that no check covered, or null. A check is off when its tool is not installed or its
 * files cannot be followed. `prefixes` are those of the facts of each check, such as `ts`.
 */
export function describeSkippedChecks(facts = {}, prefixes = [], { changed = true, isNew = () => true } = {}) {
  const reasons = prefixes.map((prefix) => {
    const [digest, baseline] = [facts[`${prefix}_input_digest`], facts[`${prefix}_baseline_input_digest`]];
    if (digest && baseline ? digest === baseline : !changed) return null; // This finish has nothing to check.
    return facts[`${prefix}_checker_missing`] ?? facts[`${prefix}_inputs_untracked`];
  }).filter(Boolean);
  const unseen = [...new Set(reasons)].filter(isNew);
  return unseen.length ? activityLine(`finish not checked: ${unseen.map(clip).join('; ')}`) : null;
}

/** A lookup for `describeRule` from the `activeRules` of a pack resolution. */
export function ruleDescriptions(activeRules = []) {
  const byId = new Map(activeRules.map(({ rule }) => [rule.id, rule.description]));
  return (id) => byId.get(id);
}
