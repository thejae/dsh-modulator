// omp extension of Modulator. Load it with `omp -e <this file>`.
// omp runs extensions in Bun, and the checks of the engine need Node.js. So each event starts `hook.mjs` with
// `node`, as Claude Code, Codex and the Antigravity CLI do with theirs.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readOmpToolEvent } from './observations.mjs';

const HOOK_PATH = fileURLToPath(new URL('./hook.mjs', import.meta.url));
const HOOK_TIMEOUT_MS = 25_000; // omp itself stops waiting after 30 seconds.

/** Run the hook program with one payload. Rejects when it gives no answer. */
function runHook(payload) {
  return new Promise((done, fail) => {
    const child = spawn(process.env.OMP_MODULATOR_NODE?.trim() || 'node', [HOOK_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    // The `timeout` option of `spawn` keeps its timer when the program cannot start, which delays the exit.
    const timer = setTimeout(() => child.kill(), HOOK_TIMEOUT_MS);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (text) => { stdout += text; });
    child.stderr.setEncoding('utf8').on('data', (text) => { stderr += text; });
    child.once('error', (error) => {
      clearTimeout(timer);
      fail(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      try {
        done({ answer: JSON.parse(stdout), stderr });
      } catch {
        fail(new Error(stderr.trim().split('\n').find((line) => /Error/.test(line)) ?? `the hook ended with ${code}`));
      }
    });
    child.stdin.on('error', () => {}); // `close` reports a program that ended early.
    child.stdin.end(JSON.stringify(payload));
  });
}

export default function modulator(pi) {
  const waiting = new Map(); // Texts by session that wait for the next event that can carry them.
  let failed = false;

  const tell = (text, ctx) => {
    if (ctx.hasUI) ctx.ui.notify(text, 'warning');
    else process.stderr.write(`${text}\n`);
  };

  async function send(name, fields, ctx) {
    const session = ctx.sessionManager.getSessionId();
    let result;
    try {
      result = await runHook({
        hook_event_name: name, session_id: session, cwd: ctx.cwd,
        model: ctx.model && `${ctx.model.provider}/${ctx.model.id}`, ...fields,
      });
    } catch (error) {
      if (!failed) {
        tell(`modulator: the rules are not in force, because the hook program did not run (${error.message}). ` +
          'It needs Node.js 22.19 or newer. Set OMP_MODULATOR_NODE to its path if `node` is another version.', ctx);
      }
      failed = true;
      return {};
    }
    const { answer, stderr } = result;
    for (const text of [stderr.trim(), answer.systemMessage]) if (text) tell(text, ctx);
    const said = answer.hookSpecificOutput;
    return {
      text: said?.additionalContext,
      block: answer.decision === 'block' ? answer.reason : said?.permissionDecision === 'deny' ? said.permissionDecisionReason : null,
    };
  }

  /** `text` after the texts that wait for this session. */
  function withWaiting(ctx, text) {
    const session = ctx.sessionManager.getSessionId();
    const texts = [...(waiting.get(session) ?? []), text].filter(Boolean);
    waiting.delete(session);
    return texts.join('\n\n') || undefined;
  }

  async function start(source, ctx) {
    const { text } = await send('SessionStart', { source }, ctx);
    if (text) waiting.set(ctx.sessionManager.getSessionId(), [text]);
  }
  pi.on('session_start', (_, ctx) => start('startup', ctx));
  pi.on('session_switch', ({ reason }, ctx) => start(reason, ctx));
  // Both drop what Modulator told the model.
  pi.on('session_compact', (_, ctx) => start('compact', ctx));
  pi.on('session_clear', (_, ctx) => start('compact', ctx));

  pi.on('before_agent_start', async ({ prompt }, ctx) => {
    const { text, block } = await send('UserPromptSubmit', { prompt }, ctx);
    // This event cannot stop the prompt. When the settings are wrong, every tool call is refused with the same reason.
    if (block) tell(block, ctx);
    const content = withWaiting(ctx, block ?? text);
    return content && { message: { customType: 'modulator', content, display: false } };
  });

  pi.on('tool_call', async (event, ctx) => {
    const events = readOmpToolEvent(event);
    if (!events.length) return undefined;
    const { text, block } = await send('PreToolUse', { events }, ctx);
    if (block) return { block: true, reason: block };
    const additionalContext = withWaiting(ctx, text);
    return additionalContext && { additionalContext };
  });

  pi.on('tool_result', async (event, ctx) => {
    const events = readOmpToolEvent(event);
    if (!events.length) return undefined;
    const { text } = await send(events[0].hook_event_name, { events }, ctx);
    const additionalContext = withWaiting(ctx, text);
    return additionalContext && { additionalContext };
  });

  pi.on('session_stop', async ({ stop_hook_active }, ctx) => {
    const { block } = await send('Stop', { stop_hook_active }, ctx);
    return block ? { decision: 'block', reason: block } : undefined;
  });
}
