// Reads a build session that another run saved or a person wrote. The file is
// untrusted: it is checked before any paid request, and nothing in it is run.
import { readFileSync, statSync } from 'node:fs';
import { isRecord, restoreLedger } from './compaction.mjs';
import { boundedCallId, extractCommandFromInput, extractPathFromInput } from '../adapters/pi/pi-hooks.mjs';
import { captureOutputSummary, sha256Prefixed } from '../adapters/pi/observations.mjs';
import { SCHEMA_VERSIONS, validateEvent } from '../contracts/index.mjs';

export const SESSION_VERSION = 1;
const MAX_BYTES = 64 * 1024 * 1024;
const NOT_IN_MESSAGES = ['file_excerpts', 'directory_listings', 'git_state', 'test_runs'];

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = value => typeof value === 'string';
const pick = (from, keys, accepts) => Object.fromEntries(keys.filter(key => accepts(from?.[key])).map(key => [key, from[key]]));
const callsOf = message => message.role === 'assistant' ? message.content.filter(block => block.type === 'toolCall') : [];

// Keep internal metadata out of provider messages. A transcript edit can move an
// unchanged reminder, but replacing its text must turn it into ordinary user input.
export function reminderKey(message, previous) {
  if (message.role !== 'user' || previous?.role !== 'toolResult' || !Array.isArray(message.content)) return null;
  return sha256Prefixed(JSON.stringify([previous.toolCallId, message.timestamp, message.content]));
}

function readReminderCalls(messages, saved) {
  const reminders = {};
  if (!isObject(saved)) return reminders;
  for (const [index, message] of messages.entries()) {
    const key = reminderKey(message, messages[index - 1]);
    if (!key || !Array.isArray(saved[key])) continue;
    const batch = new Set();
    for (let i = index - 1; messages[i]?.role === 'toolResult'; i--) {
      batch.add(boundedCallId(messages[i].toolCallId));
    }
    const ids = saved[key].filter(id => batch.has(id));
    if (ids.length) reminders[key] = ids;
  }
  return reminders;
}

const BLOCKS = {
  text: { roles: ['user', 'assistant', 'toolResult'], required: ['text'], optional: ['textSignature'] },
  image: { roles: ['user', 'toolResult'], required: ['data', 'mimeType'], optional: [] },
  thinking: { roles: ['assistant'], required: ['thinking'], optional: ['thinkingSignature'] },
  toolCall: { roles: ['assistant'], required: ['id', 'name'], optional: ['thoughtSignature'] },
};

// Copy only known fields, so a file cannot set provider options through a message.
function readBlock(block, role) {
  const kind = isObject(block) && isText(block.type) && Object.hasOwn(BLOCKS, block.type) ? BLOCKS[block.type] : null;
  if (!kind?.roles.includes(role)) throw new Error(`has a content block that ${role} messages cannot contain`);
  if (!kind.required.every(key => isText(block[key]))) throw new Error(`has an incomplete ${block.type} block`);
  const copy = { type: block.type, ...pick(block, [...kind.required, ...kind.optional], isText) };
  if (block.redacted === true) copy.redacted = true;
  if (block.type === 'toolCall') {
    if (!block.id || !isObject(block.arguments)) throw new Error('has a tool call without an ID or arguments');
    copy.arguments = block.arguments;
  }
  return copy;
}

function readMessage(message) {
  const role = message?.role;
  if (!['user', 'assistant', 'toolResult'].includes(role)) throw new Error('has an unknown role');
  const timestamp = Number.isFinite(message.timestamp) ? message.timestamp : 0;
  if (role === 'user' && isText(message.content)) return { role, content: message.content, timestamp };
  if (!Array.isArray(message.content)) throw new Error('has no content');
  const content = message.content.map(block => readBlock(block, role));
  if (role === 'user') return { role, content, timestamp };
  if (role === 'toolResult') {
    return {
      role, toolCallId: message.toolCallId, toolName: message.toolName, content, isError: message.isError === true,
      ...(Number.isSafeInteger(message.details?.exitCode) ? { details: { exitCode: message.details.exitCode } } : {}), timestamp,
    };
  }
  if (['error', 'aborted'].includes(message.stopReason)) throw new Error('is a reply that failed or was stopped');
  const { usage } = message;
  const amounts = (from, keys) => ({ ...Object.fromEntries(keys.map(key => [key, 0])), ...pick(from, keys, Number.isFinite) });
  return {
    role, content, api: 'unknown', provider: 'unknown', model: 'unknown',
    ...pick(message, ['api', 'provider', 'model', 'responseModel', 'responseId', 'providerThinkingLevel', 'thinkingLevel'], isText),
    usage: {
      ...amounts(usage, ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens']),
      cost: amounts(usage?.cost, ['input', 'output', 'cacheRead', 'cacheWrite', 'total']),
    },
    stopReason: message.stopReason === 'length' ? 'length' : content.some(block => block.type === 'toolCall') ? 'toolUse' : 'stop',
    timestamp,
  };
}

function readMessages(saved, tools) {
  if (!Array.isArray(saved) || !saved.length) throw new Error('"messages" must be an array with at least one message.');
  const ids = new Set();
  let open = new Map();
  let previous = null;
  const messages = saved.map((value, index) => {
    const refuse = problem => { throw new Error(`Message ${index + 1} ${problem}.`); };
    let message;
    try {
      message = readMessage(value);
    } catch (error) {
      refuse(error.message);
    }
    const { role } = message;
    if (!previous && role !== 'user') refuse('must be the user message with the task');
    if (role === 'toolResult') {
      if (!open.has(message.toolCallId)) refuse('is a tool result without a matching tool call');
      message.toolName = open.get(message.toolCallId);
      open.delete(message.toolCallId);
    } else if (open.size) refuse(`follows a tool call that has no result: ${[...open.keys()].join(', ')}`);
    if (role === 'assistant' && previous === 'assistant') refuse('is a second assistant message in a row');
    for (const call of callsOf(message)) {
      if (ids.has(call.id)) refuse(`repeats the tool call ID ${call.id}`);
      if (!tools.includes(call.name)) {
        refuse(`calls ${call.name}, which this run does not offer${['read', 'edit', 'write'].includes(call.name) ? '. Add --pi-tools' : ''}`);
      }
      ids.add(call.id);
      open.set(call.id, call.name);
    }
    previous = role;
    return message;
  });
  if (open.size) throw new Error(`The conversation ends with a tool call that has no result: ${[...open.keys()].join(', ')}.`);
  if (previous === 'assistant') throw new Error('The conversation ends with an assistant message, so there is nothing to answer. Add a user message or remove the reply.');
  return messages;
}

/** Keep the events up to the last retained message. The file may hold a longer session. */
function readEvents(saved, messages, compactedTurns) {
  if (!Array.isArray(saved)) throw new Error('"events" must be an array.');
  const turnOf = new Map();
  let last = null;
  for (const [index, event] of saved.entries()) {
    const check = validateEvent(event);
    if (!check.ok) throw new Error(`Event ${index + 1} is not valid: ${check.errors.join('; ').slice(0, 500)}`);
    if (event.role !== 'build' && !event.review_result) throw new Error(`Event ${index + 1} does not belong to a build.`);
    if (last && (event.seq <= last.seq || event.turn < last.turn)) throw new Error(`Event ${index + 1} is out of order.`);
    last = event;
    if (event.type !== 'tool_result') continue;
    if (turnOf.has(event.call_id)) throw new Error(`Event ${index + 1} repeats the result of ${event.call_id}.`);
    turnOf.set(event.call_id, event.turn);
  }
  // A call that never reached Modulator, such as one with invalid arguments, has no
  // event. A successful one without an event would hide its effect from the checks.
  const failed = new Set(messages.filter(message => message.isError).map(message => message.toolCallId));
  const retained = new Set();
  const retainedTurns = new Set();
  // The retained suffix can begin with a text-only finish. No tool event then
  // tells us its original turn. Ignore the offset if the record was cut too.
  let turns = compactedTurns;
  for (const message of messages) {
    const calls = callsOf(message);
    if (message.role === 'assistant') turns += 1;
    for (const { id } of calls) {
      const key = boundedCallId(id);
      retained.add(key);
      const turn = turnOf.get(key);
      if (turn !== undefined) {
        turns = turn;
      } else if (!failed.has(id)) throw new Error(`Tool call ${id} is not in "events". Remove "events" to continue from the messages alone.`);
    }
    // Even a call rejected before it produced an event belongs to this turn.
    if (calls.length) retainedTurns.add(turns);
  }
  // A turn can contain more than one call. Restoring a partial batch could
  // give credit for a check that was removed from the conversation.
  for (const [id, turn] of turnOf) {
    if (retainedTurns.has(turn) && !retained.has(id)) {
      throw new Error(`Turn ${turn} has a partial batch. Keep all its calls and results or remove "events".`);
    }
  }
  return {
    turns,
    // How the earlier run was stopped is not part of the conversation.
    events: saved.filter(event => event.turn <= turns &&
      !(event.role === 'build' && ['timeout', 'cancelled'].includes(event.finish_status))),
  };
}

/** Describe the tool calls as events that say which observations are missing. */
function eventsFromMessages(messages) {
  const results = new Map(messages.filter(message => message.role === 'toolResult').map(message => [message.toolCallId, message]));
  const events = [];
  let turn = 0;
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    turn += 1;
    const calls = callsOf(message);
    for (const [index, call] of calls.entries()) {
      const { content, isError, details } = results.get(call.id);
      const path = extractPathFromInput(call.arguments);
      const command = extractCommandFromInput(call.name, call.arguments);
      const event = {
        schema_version: SCHEMA_VERSIONS.EVENT, session_id: 'saved', phase: 'build', role: 'build', turn,
        call_id: boundedCallId(call.id), tool: call.name, ...(path ? { path } : {}), ...(command ? { command } : {}),
        call_index: index, turn_call_count: calls.length, observations: { missing_observations: NOT_IN_MESSAGES },
      };
      events.push({ ...event, seq: events.length, type: 'tool_call', input: call.arguments });
      events.push({
        ...event, seq: events.length, type: 'tool_result', is_error: isError,
        exit_code: details?.exitCode ?? (isError ? null : 0),
        // Later blocks are notes from the harness and Modulator, not tool output.
        ...captureOutputSummary(content.find(block => block.type === 'text')?.text),
      });
    }
  }
  return { turns: turn, events };
}

// A clean second look leaves no message. Bind it to the task and the accepted
// finish so a shortened or unrelated history can still get its own check.
export function secondLookAbstention(startCommit, task, events, turn) {
  if (!Number.isSafeInteger(turn)) return;
  const finish = events?.find(event => event.turn === turn && event.role === 'build' &&
    event.type === 'finish' && event.finish_status === 'accepted');
  if (!finish) return;
  const key = sha256Prefixed(JSON.stringify([
    startCommit, task, turn, finish.session_id, finish.timestamp, finish.observations?.git?.diff_sha256,
  ]));
  return { turn, key };
}

/**
 * Check a parsed session. `tools` names the tools that this run offers.
 * `observed` is false when Modulator's state must be rebuilt from messages alone.
 */
export function parseSession(session, tools) {
  if (!isObject(session)) throw new Error('It must be a JSON object.');
  if (session.version !== SESSION_VERSION) throw new Error(`"version" must be ${SESSION_VERSION}.`);
  if (!isText(session.startCommit) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(session.startCommit)) {
    throw new Error('"startCommit" must be the full ID of the commit where the session started.');
  }
  const messages = readMessages(session.messages, tools);
  restoreLedger(messages[1], session.ledger);
  const reminderCalls = readReminderCalls(messages, session.reminderCalls);
  const [{ content }] = messages;
  const task = isText(session.task) ? session.task
    : isText(content) ? content : content.filter(block => block.type === 'text').map(block => block.text).join('\n');
  if (!task.trim()) throw new Error('The first message has no task.');
  const observed = session.events !== undefined;
  const compactedTurns = observed && isRecord(messages[1]) ? session.compactedTurns ?? 0 : 0;
  if (!Number.isSafeInteger(compactedTurns) || compactedTurns < 0 || compactedTurns > Number.MAX_SAFE_INTEGER - messages.length) {
    throw new Error('"compactedTurns" must be a nonnegative safe turn count.');
  }
  const history = observed ? readEvents(session.events, messages, compactedTurns) : eventsFromMessages(messages);
  const prior = session.secondLookAbstention;
  const abstention = secondLookAbstention(session.startCommit, task, history.events, prior?.turn);
  return {
    startCommit: session.startCommit, task, messages, observed,
    ...(Object.keys(reminderCalls).length && { reminderCalls }),
    ...(compactedTurns && { compactedTurns }),
    ...(abstention && abstention.key === prior.key && { secondLookAbstainedAt: abstention.turn }),
    ...history,
  };
}

export function readSession(path, tools) {
  const stat = statSync(path);
  if (!stat.isFile()) throw new Error(`${path} is not a file.`);
  if (stat.size > MAX_BYTES) throw new Error(`${path} is larger than ${MAX_BYTES / 1024 / 1024} MiB.`);
  try {
    return parseSession(JSON.parse(readFileSync(path, 'utf8')), tools);
  } catch (error) {
    throw new Error(`Cannot continue ${path}. ${error.message}`);
  }
}
