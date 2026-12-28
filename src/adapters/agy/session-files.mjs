// What the hooks of a conversation keep beside its session: texts for the next model call, and the last line
// for the user. The session store removes files that nobody changed for 30 days.
// Pure Node >=22.19 ESM, zero external dependencies.

import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { defaultStateDir } from '../../packs/trust-store.mjs';
import { sessionFileName } from '../claude-code/adapter.mjs';

export const stateFolder = (env) => resolve(env.MODULATOR_STATE_DIR?.trim() || defaultStateDir());

/** The `mode` and `notices` that apply in a folder now. Both can change after a hook wrote a file. */
async function readSettings(cwd, env) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return {};
  const [{ resolveSessionConfig }, { checkoutRoot }] = await Promise.all([
    import('../../config/resolve-config.mjs'), import('../pi/observations.mjs'),
  ]);
  return resolveSessionConfig({ adapterId: 'agy', cwd: checkoutRoot(realpathSync.native(cwd)), env });
}

/**
 * Texts that wait for the next model call of a conversation. `agy` shows the model no text of a `PreToolUse`
 * hook, and drops what a `PostToolUse` hook adds to a failed call, so `PreInvocation` delivers both.
 */
export function noteQueue(conversationId, env) {
  const dir = join(stateFolder(env), 'agy-sessions');
  const prefix = `${sessionFileName(conversationId)}.note-`;
  return {
    add(text) {
      const order = String(Date.now()).padStart(15, '0');
      writeFileSync(join(dir, `${prefix}${order}-${randomUUID()}`), text, { mode: 0o600, flag: 'wx' });
    },
    async take(cwd) {
      let names = [];
      try { names = readdirSync(dir).filter((name) => name.startsWith(prefix)).sort(); } catch { /* No session yet. */ }
      // Notes can outlive a change of mode. Leave them queued until the conversation is active.
      if (!names.length || (await readSettings(cwd, env)).mode !== 'active') return [];
      return names.map((name) => {
        const text = readFileSync(join(dir, name), 'utf8');
        rmSync(join(dir, name), { force: true });
        return text;
      });
    },
  };
}

const lineFile = (conversationId, env) => join(stateFolder(env), 'agy-sessions', `${sessionFileName(conversationId)}.line`);

/** Keep the last line about what Modulator did, for the status line. */
export function saveLine(conversationId, text, env) {
  try { writeFileSync(lineFile(conversationId, env), text, { mode: 0o600 }); } catch { /* The answer of the hook matters more. */ }
}

/** The last line of a conversation, or an empty text. */
export async function readLine(conversationId, cwd, env) {
  const { mode, notices } = await readSettings(cwd, env);
  return mode === 'active' && notices === 'on' ? readFileSync(lineFile(conversationId, env), 'utf8') : '';
}
