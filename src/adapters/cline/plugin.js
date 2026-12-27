// Cline plugin of Modulator, for `cline plugin install` and for the file that `writeClinePlugin` in index.mjs writes.
// It has the extension .js because Cline accepts only .js and .ts.
// Cline runs plugins in Bun, and the checks of the engine need Node.js. So each event starts `hook.mjs` with
// `node`, as Claude Code, Codex and the Antigravity CLI do with theirs.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readClineToolEvents } from './observations.mjs';

const HOOK_PATH = fileURLToPath(new URL('./hook.mjs', import.meta.url));
const HOOK_TIMEOUT_MS = 2600; // Cline drops the answer of a plugin after 3 seconds.
/** The tool that ends a run without a user, such as `cline "<prompt>"`. The terminal UI does not have it. */
const FINISH_TOOL = 'submit_and_exit';

/** Run the hook program with one payload. Rejects when it gives no answer before `deadline`. */
function runHook(payload, deadline) {
  return new Promise((done, fail) => {
    const child = spawn(process.env.CLINE_MODULATOR_NODE?.trim() || 'node', [HOOK_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    // The `timeout` option of `spawn` keeps its timer when the program cannot start, which delays the exit.
    const timer = setTimeout(() => {
      child.kill();
      fail(new Error('no answer before the time limit of Cline'));
    }, deadline - Date.now());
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
        done(JSON.parse(stdout));
      } catch {
        fail(new Error(stderr.trim().split('\n').find((line) => /Error/.test(line)) ?? `the hook ended with ${code}`));
      }
    });
    child.stdin.on('error', () => {}); // `close` reports a program that ended early.
    child.stdin.end(JSON.stringify(payload));
  });
}

const textOf = ({ content }) => (typeof content === 'string' ? content
  : (content ?? []).map((part) => part?.text ?? '').join('\n'));

/** The last message of the user, without the tag that Cline puts around it. */
const readPrompt = ({ messages }) => textOf(messages.findLast(({ role }) => role === 'user') ?? {})
  .replace(/^<user_input[^>]*>\n?|\n?<\/user_input>\s*$/g, '');

/** Cline imports the plugin again for each session, so this state belongs to one session. */
export function createClinePlugin() {
  let ctx = {};
  let model;
  let started = false;
  let facts; // The text of the session start, while the model should still have it.
  let waiting = []; // Texts for the next event that can carry them.
  let followUp = null; // The reason of a held finish, which Cline sends as the next prompt.
  let held = false; // This turn already had a held finish.
  let finished = false; // The finish of this run was checked through the finish tool.
  let failed = false;

  async function send(name, fields, snapshot, deadline = Date.now() + HOOK_TIMEOUT_MS) {
    try {
      const answer = await runHook({
        hook_event_name: name, session_id: ctx.session?.sessionId ?? snapshot.conversationId, cwd: ctx.cwd, model,
        ...(snapshot.parentAgentId ? { agent_id: snapshot.agentId } : {}), ...fields,
      }, deadline);
      const said = answer.hookSpecificOutput;
      return {
        // A plugin cannot show a message to the user, so the model also gets the notices.
        text: [said?.additionalContext, answer.systemMessage].filter(Boolean).join('\n\n'),
        block: answer.decision === 'block' ? answer.reason : said?.permissionDecision === 'deny' ? said.permissionDecisionReason : null,
      };
    } catch (error) {
      if (failed) return {};
      failed = true;
      const warning = `modulator: a check did not run, so its rules are not in force (${error.message}). Tell the user. ` +
        'Modulator needs Node.js 22.19 or newer. CLINE_MODULATOR_NODE can hold its path if `node` is another version.';
      // At finish there may be no later call to carry the warning.
      if (name === 'Stop') return { block: warning };
      waiting.push(warning);
      return {};
    }
  }

  /** `text` after the texts that wait. */
  function withWaiting(text) {
    const appendContext = [...waiting, text].filter(Boolean).join('\n\n');
    waiting = [];
    return appendContext ? { appendContext } : undefined;
  }

  async function start(source, snapshot, deadline) {
    const { text } = await send('SessionStart', { source }, snapshot, deadline);
    facts = text?.trim();
    if (facts) waiting.push(facts);
  }

  const stop = (snapshot) => send('Stop', { stop_hook_active: held }, snapshot);

  const hooks = {
    async beforeRun({ snapshot }) {
      if (snapshot.parentAgentId) return undefined;
      const deadline = Date.now() + HOOK_TIMEOUT_MS;
      const prompt = readPrompt(snapshot);
      finished = false;
      if (!started) await start('startup', snapshot, deadline);
      started = true;
      held = followUp !== null && prompt.trim() === followUp.trim();
      followUp = null;
      if (held) return withWaiting();
      // This event cannot stop the prompt. When the settings are wrong, every tool call is refused with the same reason.
      const { text, block } = await send('UserPromptSubmit', { prompt }, snapshot, deadline);
      return withWaiting(block ?? text);
    },

    /** Cline compacts the messages of a request and has no event for it. */
    async beforeModel({ snapshot, request }) {
      if (snapshot.parentAgentId || !facts || waiting.length) return;
      if (!request.messages.some((message) => textOf(message).includes(facts))) await start('compact', snapshot);
    },

    async beforeTool({ snapshot, toolCall, input }) {
      model = toolCall.metadata?.toolSource?.modelId ?? model;
      if (toolCall.toolName === FINISH_TOOL && !snapshot.parentAgentId) {
        const { block } = await stop(snapshot);
        held ||= Boolean(block);
        finished = !block;
        return block ? { skip: true, reason: block } : undefined;
      }
      const events = readClineToolEvents(toolCall, input);
      if (!events.length) return undefined;
      const { text, block } = await send('PreToolUse', { events }, snapshot);
      return block ? { skip: true, reason: block } : withWaiting(text);
    },

    async afterTool({ snapshot, toolCall, input, result }) {
      const events = readClineToolEvents(toolCall, input, result.output ?? null);
      if (!events.length) return undefined;
      const { text } = await send(events[0].hook_event_name, { events }, snapshot);
      return withWaiting(text);
    },

    async afterRun({ snapshot, result }) {
      if (snapshot.parentAgentId || finished || result.status !== 'completed') return;
      const { block } = await stop(snapshot);
      if (!block) return;
      followUp = block;
      ctx.emitEvent?.('steer_message', { prompt: block });
    },
  };
  return { name: 'modulator', manifest: { capabilities: ['hooks'] }, setup: (_, context) => { ctx = context; }, hooks };
}

export const modulator = createClinePlugin();
export default modulator;
