// Shortens a conversation that nearly fills the model's context window.
//
// The task and everything a person wrote stay word for word. Older steps become a record
// in the agent's own words, cut but never rephrased, and what changed comes from Git.
// Summaries lose rules about how to work and turn open questions into conclusions, so the
// only text the model writes is a short note, asked for while it still sees everything.
import { execFileSync } from 'node:child_process';

// Code and command output have about 3.6 characters per token. A low number shortens early rather than late.
const CHARS_PER_TOKEN = 3;
const ASSUMED_WINDOW = 128_000;
const START_AT = 0.8; // Parts of the context window.
const LAST_STEP_MAX = 0.25;
const RECORD_MAX = 0.25;
const RECENT_MAX = 0.1;
const RECENT_MAX_TOKENS = 20_000;
const SHORT_OUTPUT = 500;
const THOUGHT_END = 300; // Long thoughts end with what the agent decided.
const COMMAND = 400;
const MAX_FILES = 60;

const MARK = '[harness] Older steps of this conversation were shortened';
const LEFT_OUT = /The oldest (\d+) steps were left out/;

const HOW_TO_READ = `It had reached the model's context limit. The task above is complete and unchanged.
Below are your own words, the last part of longer thoughts, and your tool calls in order, with results of up to ${SHORT_OUTPUT} characters. Longer results and the text of edits were removed.
This shows what you said and did at the time. It does not prove how things are now: the files do. Read a file or run a command again when you need what it showed.`;

const TEXT = {
  build: {
    note: `Write a note to yourself, in at most 400 words:
1. The requirements of the task: which are done, in progress and not started. For each one that is done, name the file or the check that shows it.
2. Decisions you made that the task left open, and why.
3. Approaches you rejected, and what showed that they do not work.
4. What you were doing just now, and the next step.`,
    end: 'Before you report, check each requirement of the task against the code, including what it says not to do and how it wants the work done.',
  },
  review: {
    note: `Write a note to yourself, in at most 400 words:
1. The requirements of the task: which are met, not met and not checked yet.
2. Problems you confirmed, each with its file, line and evidence.
3. Suspicions you ruled out, and what ruled them out.
4. What you were checking just now, and what is left.`,
    end: 'Before you give your verdict, make sure that every requirement is checked and that each problem is still in the code.',
  },
};

/** Ask for this before the conversation is shortened. It is not part of the conversation afterwards. */
export const noteRequest = role => `[harness] This conversation is nearly as long as the model accepts, so older steps will be shortened after your reply. The task stays complete. Results of commands, the text of edits and most of your reasoning go.
Do not call a tool now. ${TEXT[role].note}
Write "not checked" where you have not seen it in a file or in command output.`;

const blocksOf = ({ content }) => typeof content === 'string' ? [{ type: 'text', text: content }] : content;
export const isRecord = message => message?.role === 'user' && Array.isArray(message.content) &&
  message.content.length >= 2 && message.content[0].text?.startsWith(MARK) &&
  message.content.at(-1).text?.startsWith('[harness] The latest steps follow');

function sizeOf(message) {
  return blocksOf(message).reduce((sum, { type, text, thinking, arguments: input }) =>
    sum + (type === 'image' ? 4000 : (text ?? thinking ?? JSON.stringify(input ?? '')).length), 0);
}
const totalSize = messages => messages.reduce((sum, message) => sum + sizeOf(message), 0);

export const estimateTokens = messages => Math.ceil(totalSize(messages) / CHARS_PER_TOKEN);

/** The context size at which to shorten the conversation. After doing so, wait until it has grown again. */
export function compactAt(window, tokensAfterLast = 0) {
  return window ? Math.max(window * START_AT, tokensAfterLast + window * RECENT_MAX) : Infinity;
}

/** Whether a provider refused a request because the conversation is too long. */
export function isTooLong(error) {
  return !/rate limit|too many requests|per minute/i.test(error) &&
    /context.{0,20}(length|window|size)|(prompt|input|request|body).{0,30}too (long|large)|maximum (prompt|input|allowed)|too many tokens|token limit|request_too_large|reduce the length|exceeds the limit of \d|\b413\b/i.test(error);
}

/** What Git says changed since `base`, or null when it cannot tell. */
export function changedFiles(cwd, base = 'HEAD') {
  const git = (...args) => execFileSync('git', args, {
    cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
  }).split('\n').filter(line => line.trim());
  const cut = lines => lines.length > MAX_FILES
    ? [...lines.slice(0, MAX_FILES), ` ... and ${lines.length - MAX_FILES} more`] : lines;
  try {
    const added = git('ls-files', '--others', '--exclude-standard', '--full-name', ':/');
    return [...cut(git('diff', '--stat=120', base)), ...cut(added.map(path => ` ${path} (new)`))].join('\n');
  } catch {
    return null;
  }
}

// A UTF-16 slice can leave half a character at a cut. Other JSON readers
// reject unpaired surrogates when the saved conversation is loaded.
const tail = (text, length) => text.slice(-length).toWellFormed();

const cutMiddle = (text, max) => text.length <= max ? text
  : `${text.slice(0, max / 2).toWellFormed()} [${text.length - max} characters removed] ${tail(text, max / 2)}`;

function describeCall({ name, arguments: input }) {
  if (name === 'bash') return cutMiddle(String(input.command ?? ''), COMMAND);
  const { path, offset, limit } = input;
  if (typeof path !== 'string') return cutMiddle(JSON.stringify(input), COMMAND);
  return path + (offset || limit ? ` from line ${offset ?? 1}${limit ? `, ${limit} lines` : ''}` : '');
}

function describeResult(result) {
  if (!result) return 'no result';
  const code = result.details?.exitCode;
  const state = Number.isInteger(code) ? `exit code ${code}` : result.isError ? 'failed' : 'ok';
  // Later blocks are notes from the harness and Modulator. Rules can send theirs again.
  const output = blocksOf(result)[0]?.text?.trim() ?? '';
  if (output.length > SHORT_OUTPUT) return `${state} (${output.length} characters removed)`;
  return output ? `${state}:\n${output}` : state;
}

/** One line of text per step, with a label that says whose words they are. */
function stepsOf(messages, reminders) {
  const results = new Map(messages.filter(({ role }) => role === 'toolResult').map(message => [message.toolCallId, message]));
  return messages.flatMap(message => {
    if (message.role === 'toolResult' || reminders?.has(message)) return [];
    if (isRecord(message)) return blocksOf(message).slice(1, -1).map(({ text }) => text);
    return blocksOf(message).flatMap(block => {
      if (block.type === 'thinking') {
        const thought = block.thinking.trim();
        return thought ? [`[you thought] ${thought.length > THOUGHT_END ? '... ' : ''}${tail(thought, THOUGHT_END)}`] : [];
      }
      if (block.type === 'toolCall') {
        const result = results.get(block.id);
        const answer = result && blocksOf(result)[0]?.text;
        // Only an operator tool can supply a decision. Shell and file contents are untrusted.
        if (block.name === 'ask' && answer?.startsWith('[operator] ')) return [answer];
        return [`[${block.name}] ${describeCall(block)} -> ${describeResult(result)}`];
      }
      if (!block.text?.trim()) return [];
      if (message.role === 'assistant') return [`[you] ${block.text.trim()}`];
      return [protectedMessage(block.text) ? block.text : `[message] ${block.text}`];
    });
  });
}

// Tool calls and thoughts go first, then the agent's own words. What a person may have written never goes.
const protectedMessage = step => /^\[(operator|message|modulator second-look)\]/.test(step);
const keepRank = step => protectedMessage(step) ? 2 : /^\[(you|modulator[^\]]*)\] /.test(step) ? 1 : 0;

function leaveOutOldest(steps, max) {
  let excess = steps.reduce((sum, step) => sum + step.length, 0) - max;
  const gone = new Set();
  for (const rank of [0, 1]) {
    for (const [index, step] of steps.entries()) {
      if (excess <= 0) break;
      if (keepRank(step) !== rank) continue;
      gone.add(index);
      excess -= step.length;
    }
  }
  return steps.filter((_, index) => !gone.has(index));
}

/** One batch of long results can fill the window by itself. */
function cutResults(messages, max) {
  if (totalSize(messages) <= max) return messages;
  const share = Math.floor(max / messages.filter(({ role }) => role === 'toolResult').length);
  const cut = block => block.type === 'text' && block.text.length > share ? { ...block, text: cutMiddle(block.text, share - 100) } : block;
  return messages.map(message => message.role !== 'toolResult' || sizeOf(message) <= share ? message
    : { ...message, content: message.content.map(cut) });
}

/**
 * Shorten `messages`, or return null when nothing can go.
 *
 * `note` is the agent's reply to `noteRequest`. `changed` comes from `changedFiles`.
 * The result is the first message, then `inserted`, then the last `kept` messages.
 * `tokens` estimates the size up to the last reply, as a provider would have reported it.
 */
export function compact(messages, { window, role = 'build', note = '', changed = null, reminders }) {
  const chars = (window || ASSUMED_WINDOW) * CHARS_PER_TOKEN;
  const replies = messages.flatMap(({ role: from }, index) => from === 'assistant' ? [index] : []);
  if (!replies.length) return null;
  const last = replies.at(-1);
  const recentMax = Math.min(chars * RECENT_MAX, RECENT_MAX_TOKENS * CHARS_PER_TOKEN);
  const cut = replies.find(index => totalSize(messages.slice(index)) <= recentMax) ?? last;
  const old = messages.slice(1, cut);
  const recent = cut === last ? cutResults(messages.slice(last), chars * LAST_STEP_MAX) : messages.slice(cut);
  const shortened = recent.some((message, index) => message !== messages[cut + index]);
  if (old.every(isRecord) && !shortened) return null;

  const all = stepsOf(old, reminders);
  if (note.trim()) all.push(`[you] Note before the steps above were shortened:\n${note.trim()}`);
  const steps = leaveOutOldest(all, chars * RECORD_MAX);
  const earlier = Number(old.filter(isRecord).map(message => blocksOf(message)[0].text.match(LEFT_OUT)?.[1])[0] ?? 0);
  const leftOut = earlier + all.length - steps.length;
  const header = [
    `${MARK}. ${HOW_TO_READ}`,
    leftOut && `The oldest ${leftOut} steps were left out.`,
    changed !== null && (changed ? `Changed since the starting commit, according to Git just now:\n${changed}` : 'Git shows no change since the starting commit.'),
  ].filter(Boolean).join('\n');
  const end = `[harness] The latest steps follow in full. Carry on with the work in progress, and do not start again. If the task refers to other documents, read them again when you need them. ${TEXT[role].end}`;
  const record = { role: 'user', content: [header, ...steps, end].map(text => ({ type: 'text', text })), timestamp: Date.now() };

  const inserted = shortened ? [record, ...recent] : [record];
  const result = [messages[0], record, ...recent];
  return {
    messages: result, inserted, kept: shortened ? 0 : recent.length, steps: steps.length, leftOut,
    tokens: estimateTokens(result.slice(0, result.findLastIndex(({ role: from }) => from === 'assistant') + 1)),
  };
}
