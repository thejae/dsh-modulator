#!/usr/bin/env node
// Hook command of Modulator for the Antigravity CLI. `agy` starts it once per lifecycle event, with the event
// as JSON on stdin, and reads the answer as JSON from stdout. It always exits 0: `{}` changes nothing.
// Pure Node >=22.19 ESM, zero external dependencies.

import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { defaultStateDir } from '../../packs/trust-store.mjs';
import { sessionFileName } from '../claude-code/adapter.mjs';
import { pickEnv } from '../env.mjs';
import { injectText, readAgyPayload } from './observations.mjs';

/**
 * Texts that wait for the next model call of a conversation. `agy` shows the model no text of a `PreToolUse`
 * hook, and drops what a `PostToolUse` hook adds to a failed call, so `PreInvocation` delivers both.
 * The files are next to the sessions, which removes them after 30 days if the conversation never continues.
 */
function noteQueue(conversationId, env) {
  const dir = join(resolve(pickEnv(env, 'AGY_MODULATOR_STATE_DIR', 'MODULATOR_STATE_DIR')?.trim() || defaultStateDir()), 'agy-sessions');
  const prefix = `${sessionFileName(conversationId)}.note-`;
  return {
    add(text) {
      const order = String(Date.now()).padStart(15, '0');
      writeFileSync(join(dir, `${prefix}${order}-${randomUUID()}`), text, { mode: 0o600, flag: 'wx' });
    },
    async take(cwd) {
      let names = [];
      try { names = readdirSync(dir).filter((name) => name.startsWith(prefix)).sort(); } catch { /* No session yet. */ }
      if (!names.length || typeof cwd !== 'string' || !isAbsolute(cwd)) return [];
      // Notes can outlive a change of mode. Leave them queued until the conversation is active.
      const [{ resolveHookConfig }, { AGY_HOST }, { checkoutRoot }, { loadRepoConfig }] = await Promise.all([
        import('../claude-code/hook.mjs'), import('./index.mjs'), import('../pi/observations.mjs'), import('../../packs/loader.mjs'),
      ]);
      const { mode } = resolveHookConfig(env, AGY_HOST);
      const effectiveMode = mode ?? loadRepoConfig(checkoutRoot(realpathSync.native(cwd))).config?.mode ?? 'active';
      if (effectiveMode !== 'active') return [];
      return names.map((name) => {
        const text = readFileSync(join(dir, name), 'utf8');
        rmSync(join(dir, name), { force: true });
        return text;
      });
    },
  };
}

async function answer(payload, env) {
  if (typeof payload?.conversationId !== 'string' || !payload.conversationId) return {};
  const notes = noteQueue(payload.conversationId, env);
  if (payload.hookEventName === 'PreInvocation') return injectText(await notes.take(payload.cwd)); // Before every model call, so keep it fast.

  const event = readAgyPayload(payload);
  if (!event) return {};
  const [{ handleHook }, { AGY_HOST }] = await Promise.all([import('../claude-code/hook.mjs'), import('./index.mjs')]);
  const { decision, reason, systemMessage, hookSpecificOutput: said } = await handleHook(event, env, AGY_HOST);
  // `agy` shows hook messages only to the model, so it also gets the ones that are for the user.
  const texts = [said?.additionalContext, systemMessage].filter(Boolean);
  if (event.hook_event_name === 'SessionStart') return injectText(texts);
  for (const text of texts) notes.add(text);
  if (said?.permissionDecision === 'deny') return { decision: 'deny', reason: said.permissionDecisionReason };
  return decision === 'block' ? { decision: 'continue', reason } : {};
}

let output = {};
try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  output = await answer(JSON.parse(Buffer.concat(chunks).toString('utf8')), process.env);
} catch (error) {
  process.stderr.write(`modulator: the hook failed and changed nothing (${error?.stack ?? error})\n`);
}
process.stdout.write(`${JSON.stringify(output)}\n`);
