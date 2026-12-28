// `modulator summary`: what Modulator did in one session, from its local records.
import { createPiEventStore } from '../adapters/pi/pi-hooks.mjs';
import { ISOLATED_REVIEW_PHASE, validateRecord } from '../contracts/index.mjs';
import { latestRecords } from '../eval/records.mjs';

// A build is in this phase from the first time that the witness check holds its finish.
const WITNESS_PHASE = 'witness';
const PASSED = new Set(['within_window', 'late_pass']);
const passed = (record) => PASSED.has(record.response.status);
/** An edit after a held finish replaces the open check with a newer one, whose result then counts for both. */
export function laterPassed(record, records) {
  const seq = Number(/^Superseded by .*\(seq (\d+)\)/.exec(record.response.detail ?? '')?.[1]);
  const newer = seq > record.opportunity.seq && records.find(({ opportunity: o }) =>
    o.seq === seq && o.rule_id === record.opportunity.rule_id);
  return newer ? laterPassed(newer, records) : passed(record);
}
const unique = (items) => [...new Set(items)];

function countBy(items, keyOf) {
  const counts = {};
  for (const item of items) counts[keyOf(item)] = (counts[keyOf(item)] ?? 0) + 1;
  return counts;
}

/**
 * The session with the newest record. Stored records get a new timestamp with each update.
 * A review that a build started ends after the last record of that build, so it counts only without any other session.
 */
export function latestSession(records) {
  let latest = null;
  const own = records.filter(({ phase }) => phase !== ISOLATED_REVIEW_PHASE);
  for (const record of own.length ? own : records) {
    // Records in a file can lack timestamps. The last one in the file then counts as the newest.
    const time = Date.parse(record.trace.timestamp ?? '') || 0;
    if (!latest || time >= latest.time) latest = { id: record.session_id, time };
  }
  return latest?.id;
}

/**
 * How often reproduced counterexamples held the finish. Neither the records nor the events have a field
 * for this, only the phase. A search that finds nothing leaves no trace, and a hold by a second model
 * looks like one by a replay, so this does not count searches, probes or replays.
 * `refused` has the numbers of the finish attempts that a rule held.
 */
function summarizeWitness(records, events, refused) {
  const attempts = [];
  let open = null;
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    if (event.role === 'review') continue; // The verdict on the attempt that is still open.
    // An attempt that was sent back has more work or another attempt after it, not an end of the build.
    if (open && [undefined, 'attempt'].includes(event.finish_status) && event.phase === WITNESS_PHASE && !refused.has(open.seq)) attempts.push(open);
    if (event.finish_status === 'accepted' && attempts.length) attempts.at(-1).accepted = true;
    open = event.finish_status === 'attempt' ? { seq: event.seq, accepted: false } : null;
  }
  return {
    held: attempts.length > 0 || records.some(({ phase }) => phase === WITNESS_PHASE),
    finish_holds: events.length ? attempts.length : null,
    later_finished: attempts.length ? attempts.at(-1).accepted : null,
  };
}

/** Add up running totals. They start again at zero when the packs are reloaded during a session. */
function sumTotals(records) {
  const parts = [];
  for (const { cost: { total }, opportunity, response } of records) {
    const turn = Math.max(opportunity.turn, response.observed_at_turn ?? 0);
    const last = parts.at(-1);
    const restarted = last?.total && total && (total.elapsed_ms ?? 0) < (last.total.elapsed_ms ?? 0);
    if (!last || restarted) parts.push({ total, turn });
    else Object.assign(last, { total: total ?? last.total, turn: Math.max(last.turn, turn) });
  }
  // One unknown part makes the sum unknown.
  const sum = (key) => parts.every(({ total }) => total?.[key] != null)
    ? parts.reduce((all, { total }) => all + total[key], 0) : null;
  return { turns: parts.reduce((all, { turn }) => all + turn, 0), elapsed_ms: sum('elapsed_ms'), spend_usd: sum('spend_usd') };
}

/** Summarize one session. `events` are its captured events, which alone hold review verdicts and findings. */
export function summarizeSession(input, events = []) {
  const records = latestRecords(input).sort((a, b) => a.opportunity.seq - b.opportunity.seq);
  const modes = unique(records.map(({ mode }) => mode));
  // A host can start a session before it names the model.
  const models = unique(records.map(({ opportunity }) => opportunity.model));
  const knownModels = models.filter((model) => model !== 'unknown-model');
  // Silent mode proposes actions and sends none. Count those only if the session was never active.
  const observedOnly = !modes.includes('active');
  const acted = records.filter(({ decision, delivery }) =>
    decision.status === 'selected' && delivery.status === (observedOnly ? 'proposed' : 'delivered'));
  const is = (action, target) => ({ opportunity: o }) => o.action_type === action && (!target || o.target === target);
  const ruleOf = ({ opportunity }) => opportunity.rule_id;

  const holds = acted.filter(is('refuse', 'finish'));
  // Rules that hold the same finish share one message, which only the first rule's record reports as delivered.
  const combined = records.filter(({ decision }) => decision.suppression_reason === 'conflict_combined_finish_refusal');
  const heldBy = [...holds, ...combined.filter((record) => holds.some((hold) => hold.opportunity.seq === record.opportunity.seq))];
  const checks = new Map(heldBy.map((record) => [record.opportunity.obligation_id ?? ruleOf(record), record]));

  const reviews = observedOnly ? [] : acted.filter(is('review'));
  // A reviewer can submit again after a refused verdict, so keep the last one from each.
  const verdicts = [...new Map(events.filter((event) => event.review_result)
    .map(({ review_result: result }) => [result.reviewer_session_id, {
      verdict: result.verdict, findings: result.findings.length,
      blocking: result.findings.filter(({ severity }) => severity === 'blocking').length,
    }])).values()];
  const verdictsKnown = verdicts.length > 0 && verdicts.length >= reviews.length;

  const truncated = acted.filter((record) => ruleOf(record) === 'recover-truncated-write');
  const failedCalls = acted.filter((record) => ['edit-mismatch', 'missing-path'].includes(ruleOf(record)));
  const outputs = acted.filter(is('change', 'output'));
  const stored = outputs.filter(({ opportunity, delivery }) =>
    delivery.stored_artifact_path || opportunity.rule_id === 'offload-large-output');
  const named = new Set([...holds, ...reviews, ...truncated, ...failedCalls, ...outputs]);
  const skipped = records.filter((record) => record.decision.status === 'suppressed' && !heldBy.includes(record));

  return {
    session_id: records[0].session_id,
    roles: unique(records.map(({ role }) => role)),
    modes,
    models: knownModels.length ? knownModels : models,
    last_recorded_at: records.map(({ trace }) => trace.timestamp).filter(Boolean).sort().at(-1) ?? null,
    ...sumTotals(records),
    observed_only: observedOnly,
    finish_holds: { count: holds.length, rules: countBy(heldBy, ruleOf), checks: checks.size, later_passed: [...checks.values()].filter((record) => laterPassed(record, records)).length },
    reviews: {
      runs: Math.max(reviews.length, verdictsKnown ? verdicts.length : 0),
      passed: verdictsKnown ? verdicts.filter(({ verdict }) => verdict === 'pass').length : reviews.filter(passed).length,
      verdicts: verdictsKnown ? verdicts : null,
      blocking_findings: verdictsKnown ? verdicts.reduce((all, { blocking }) => all + blocking, 0) : null,
    },
    // A second look that asks for changes puts the build into a phase of this name.
    second_look_repairs: unique(records.map(({ phase }) => phase).filter((phase) => phase.startsWith('second-look'))).length,
    witness: summarizeWitness(records, events, new Set(holds.map(({ opportunity }) => opportunity.seq))),
    truncated_writes: { caught: truncated.length, later_fixed: truncated.filter(passed).length },
    failed_calls: { caught: failedCalls.length, later_fixed: failedCalls.filter(passed).length },
    outputs: { stored: stored.length, shortened: outputs.length - stored.length },
    // Text at the start of a session is background, not a response to something the agent did.
    other_actions: countBy(acted.filter((record) => !named.has(record) && record.opportunity.event_type !== 'start'), ruleOf),
    skipped: { count: skipped.length, reasons: countBy(skipped, ({ decision }) => decision.suppression_reason) },
    failed_deliveries: records.filter(({ delivery }) => delivery.status === 'failed').length,
  };
}

const plural = (count, noun, many = `${noun}s`) => `${count} ${count === 1 ? noun : many}`;
const list = (counts) => Object.entries(counts).sort(([, a], [, b]) => b - a)
  .map(([name, count]) => `${name}${count > 1 ? ` x${count}` : ''}`).join(', ');

function formatDuration(ms) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function describeReviews({ runs, passed: passes, verdicts, blocking_findings: blocking }) {
  if (verdicts) {
    return `Review:    ${verdicts.map(({ verdict }) => verdict).join(', then ')}; ${plural(blocking, 'blocking finding')}`;
  }
  if (passes === runs) return `Review:    ${plural(runs, 'run')}, passed`;
  return `Review:    ${plural(runs, 'run')}, ${passes} passed (to keep verdicts and findings, run: modulator config set capture_events on)`;
}

function describeWitness({ finish_holds: count, later_finished: finished }) {
  if (!count) return 'Witness:   finish held by a reproduced counterexample (to count the holds, run: modulator config set capture_events on)';
  return `Witness:   finish held ${plural(count, 'time')} by reproduced counterexamples${finished ? '; the build later finished' : ''}`;
}

export function formatSummary(s, { latest = false } = {}) {
  const repairs = [
    s.truncated_writes.caught && `${plural(s.truncated_writes.caught, 'truncated write')} (${s.truncated_writes.later_fixed} later fixed)`,
    s.failed_calls.caught && `${plural(s.failed_calls.caught, 'failed edit or path', 'failed edits or paths')} (${s.failed_calls.later_fixed} later fixed)`,
  ].filter(Boolean);
  const { stored, shortened } = s.outputs;
  const reviewed = [
    s.reviews.runs && describeReviews(s.reviews),
    s.second_look_repairs && `${s.reviews.runs ? '' : 'Review:    '}second look asked for changes`,
  ].filter(Boolean).join('; ');
  const actions = [
    s.finish_holds.count && `Held:      finish held ${plural(s.finish_holds.count, 'time')} by ${list(s.finish_holds.rules)} (${s.finish_holds.later_passed} of ${plural(s.finish_holds.checks, 'check')} later passed)`,
    reviewed,
    s.witness.held && describeWitness(s.witness),
    repairs.length && `Caught:    ${repairs.join(', ')}`,
    stored + shortened && `Output:    ${[stored && `${stored} large stored outside the chat`, shortened && `${shortened} shortened`].filter(Boolean).join(', ')}`,
    Object.keys(s.other_actions).length && `Other:     ${list(s.other_actions)}`,
  ].filter(Boolean);
  const missed = [
    s.skipped.count && `${plural(s.skipped.count, 'rule match', 'rule matches')} (${list(s.skipped.reasons).replaceAll('_', ' ')})`,
    s.failed_deliveries && `${plural(s.failed_deliveries, 'action')} not delivered`,
  ].filter(Boolean);
  const lines = [
    `Modulator session ${s.session_id}${latest ? ' (latest)' : ''}`,
    [`${s.roles.join(' then ')}, ${s.modes.join(' then ')}`, s.models.join(', '), plural(s.turns, 'turn'),
      s.elapsed_ms !== null && formatDuration(s.elapsed_ms), s.spend_usd !== null && `$${s.spend_usd.toFixed(4)}`].filter(Boolean).join(' | '),
    ...(actions.length && s.observed_only ? ['Observed only. None of this reached the model:'] : []),
    ...(actions.length ? actions : ['No rule had to step in.']),
    ...(missed.length ? [`Skipped:   ${missed.join(', ')}`] : []),
  ];
  // A model name is free text, so it must not control the terminal.
  return `${lines.map((line) => line.replace(/\p{Cc}/gu, '')).join('\n')}\n`;
}

function readEvents(eventsDir, sessionId, repoPath) {
  try {
    return createPiEventStore({ eventsDir, repoPath }).readSession(sessionId);
  } catch {
    return []; // Capture is optional. Without readable events, the verdicts stay unknown.
  }
}

/** `source` names where `records` came from. `eventsDir` is null for a file. */
export function cmdSummary(flags, io, { records, source, eventsDir = null, repoPath }) {
  const sessionId = flags.session ?? latestSession(records);
  const own = records.filter((record) => record.session_id === sessionId);
  if (!own.length) {
    const message = flags.session ? `No records for session ${flags.session} in ${source}.` : `No Modulator records in ${source} yet.`;
    if (flags.json) io.stdout(`${JSON.stringify({ ok: !flags.session, source, session: null, message }, null, 2)}\n`);
    else (flags.session ? io.stderr : io.stdout)(`${message}\n`);
    return flags.session ? 1 : 0;
  }
  for (const record of own) {
    const check = validateRecord(record);
    if (!check.ok) throw new Error(`Invalid record in ${source}: ${check.errors.join('; ')}`);
  }
  const session = summarizeSession(own, eventsDir ? readEvents(eventsDir, sessionId, repoPath) : []);
  io.stdout(flags.json ? `${JSON.stringify({ ok: true, source, session }, null, 2)}\n` : formatSummary(session, { latest: !flags.session }));
  return 0;
}
