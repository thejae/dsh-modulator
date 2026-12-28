#!/usr/bin/env node
// Hook command of Modulator for the Antigravity CLI. `agy` starts it once per lifecycle event, with the event
// as JSON on stdin, and reads the answer as JSON from stdout. It always exits 0: `{}` changes nothing.
// The first argument is the role for sessions that set none, because the Antigravity app does not get the
// variables of your shell.
// Pure Node >=22.19 ESM, zero external dependencies.

import { readSessionState } from '../claude-code/adapter.mjs';
import { parseWorkflowCommand } from '../../workflow/commands.mjs';
import { noteQueue, saveLine, stateFolder } from './session-files.mjs';
import { injectText, readAgyPayload } from './observations.mjs';

/**
 * Whether the user's last message is a build command that has not turned the checks on yet. `agy` has no event
 * for a new message. It repeats the last one in every payload, so the session tells if the command was seen.
 */
function startsBuild({ lastUserInput, conversationId }, env) {
  return parseWorkflowCommand(lastUserInput)?.command === 'build' &&
    !readSessionState({ stateDir: stateFolder(env), host: { id: 'agy' }, sessionId: conversationId })?.build;
}

async function answer(payload, env, defaultRole) {
  if (typeof payload?.conversationId !== 'string' || !payload.conversationId) return {};
  const notes = noteQueue(payload.conversationId, env);
  const beforeModel = payload.hookEventName === 'PreInvocation';
  const texts = beforeModel ? await notes.take(payload.cwd) : [];
  // `agy` runs this event before every model call, so keep it fast.
  const event = beforeModel && !startsBuild(payload, env) ? null : readAgyPayload(payload);
  if (!event) return injectText(texts);
  const [{ handleHook }, { AGY_HOST }] = await Promise.all([import('../claude-code/hook.mjs'), import('./index.mjs')]);
  const { decision, reason, systemMessage, activity, hookSpecificOutput: said } = await handleHook(event, env, AGY_HOST, defaultRole);
  // `agy` shows hook messages only to the model, so it also gets the ones that are for the user.
  texts.push(...[said?.additionalContext, systemMessage].filter(Boolean));
  if (activity) saveLine(event.session_id, activity, env);
  if (beforeModel || event.hook_event_name === 'SessionStart') return injectText(texts);
  for (const text of texts) notes.add(text);
  if (said?.permissionDecision === 'deny') return { decision: 'deny', reason: said.permissionDecisionReason };
  return decision === 'block' ? { decision: 'continue', reason } : {};
}

let output = {};
try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  output = await answer(JSON.parse(Buffer.concat(chunks).toString('utf8')), process.env, process.argv[2]);
} catch (error) {
  process.stderr.write(`modulator: the hook failed and changed nothing (${error?.stack ?? error})\n`);
}
process.stdout.write(`${JSON.stringify(output)}\n`);
