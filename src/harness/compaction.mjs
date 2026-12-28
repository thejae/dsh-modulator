// Shortens a conversation that nearly fills the model's context window.
//
// The task and everything a person wrote stay word for word. Older steps become a record
// in the agent's own words, cut but never rephrased, and what changed comes from Git.
// Summaries lose rules about how to work and turn open questions into conclusions, so the
// only text the model writes is a short note, asked for while it still sees everything.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractTestRunObservation, sha256Prefixed } from '../adapters/pi/observations.mjs';
import { testCaseName } from '../shell-command.mjs';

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
const LEDGER_MAX_CHARS = 6000;
const LEDGER_LINES_PER_FILE = 8;
const LEDGER_MAX_ATTEMPTS = 6;

const RE_SYMBOL_SLICE =
  /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class)\s+|^(?:export\s+)?const\s+[A-Za-z0-9_$]+\s*=|^if\s*\(|^return\s+|^throw\s+|^module\.exports\s*=|^(?:defmodule|defp?|defmacro)\s+|^(?:async\s+)?def\s+|^func\s+|^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait)\s+/;
const RE_DOC_SLICE = /^#{2,3}\s+|^\s*(?:[-*]|\d+\.)\s+.*`[^`]+`/;
const RE_FAIL_ASSERTION =
  /^(?:FAIL\b|✗\b|×\b|✖\b|not ok\s+\d+|---\s+FAIL:|\s*(?:AssertionError|Error|RuntimeError|TypeError|ReferenceError|SyntaxError|CompileError|MatchError|UndefinedFunctionError):)/;
const RE_READONLY_INSPECTION =
  /^\s*(?:cat|grep|rg|ls|pwd|head|tail|wc|find|git\s+(?:status|diff|log|show))\b/;
const RE_SHELL_METACHARS = /[|;&><`$()]/;
const RE_VERIFY_CMD =
  /(?:^|[\s;&|])(?:node|tsx|ts-node|bun|deno|npm|pnpm|yarn|npx|vitest|jest|mocha|pytest|python3?|uv|go|cargo|mix|elixir|tsc|eslint|ruff|mypy|make|rspec|phpunit|dotnet|gradle|mvn)\b/i;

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

const CHANGED_HUNK_MAX_CHARS = 2600;
const HUNK_MARK = '[harness] Worktree diff hunks & untracked module contracts:';
const RE_EXPORT_DECL =
  /^export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let)\s+([A-Za-z_$][\w$]*)/;

function extractUntouchedExports(fileContent, diffForFile) {
  const allExports = [];
  for (const line of String(fileContent || '').split(/\r?\n/)) {
    const m = RE_EXPORT_DECL.exec(line.trim());
    if (m) allExports.push(m[1]);
  }
  if (allExports.length <= 1) return [];
  return allExports.filter((sym) => !new RegExp(`\\b${sym}\\b`).test(diffForFile));
}

function summarizeUntrackedModule(rawContent, maxLines = 14) {
  const lines = String(rawContent || '').split(/\r?\n/);
  const kept = [];
  let inReturnObj = false;
  for (const raw of lines) {
    const t = raw.trim();
    if (!t || t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')) continue;
    if (/^export\s+/.test(t)) {
      kept.push(`  ${t.slice(0, 120)}`);
    } else if (/^return\s*\{/.test(t)) {
      kept.push(`    ${t.slice(0, 120)}`);
      if (!t.includes('}')) inReturnObj = true;
    } else if (inReturnObj) {
      kept.push(`      ${t.slice(0, 120)}`);
      if (t.includes('}')) inReturnObj = false;
    }
    if (kept.length >= maxLines) break;
  }
  return kept;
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

/**
 * Bounded $0-LLM worktree diff hunks (-U1), untouched sibling exports on partially edited
 * multi-export files, and exported signatures/return shapes of untracked (new) files.
 */
export function worktreeHunks(cwd, base = 'HEAD', { maxChars = CHANGED_HUNK_MAX_CHARS } = {}) {
  const gitRaw = (...args) => execFileSync('git', args, {
    cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
  });
  try {
    const sections = [HUNK_MARK];
    let used = HUNK_MARK.length;

    const rawDiff = gitRaw('diff', '-U1', '--no-color', base).trim();
    if (rawDiff && used < maxChars - 100) {
      const chunksByFile = rawDiff.split(/^diff --git /m).filter(Boolean);
      const renderedChunks = [];
      for (const chunk of chunksByFile) {
        const lines = chunk.trimEnd().split('\n');
        const header = lines[0] || '';
        const pathMatch = /^a\/(.+?)\s+b\/(.+)$/.exec(header);
        const relPath = pathMatch ? pathMatch[2] : '';
        const bodyLines = lines
          .slice(1)
          .filter((l) => !l.startsWith('index ') && !l.startsWith('--- ') && !l.startsWith('+++ '));
        let rendered = `diff --git ${header}\n${bodyLines.join('\n')}`;
        if (relPath) {
          try {
            const fullCurrent = readFileSync(join(cwd, relPath), 'utf8');
            const untouched = extractUntouchedExports(fullCurrent, bodyLines.join('\n'));
            if (untouched.length > 0) {
              rendered += `\n  [untouched exports in ${relPath}: ${untouched.join(', ')}]`;
            }
          } catch {
            // deleted or unreadable
          }
        }
        renderedChunks.push(rendered);
      }
      const hunkSection = `\n${renderedChunks.join('\n')}`;
      const budget = Math.max(0, Math.floor((maxChars - used) * 0.65));
      if (budget > 90) {
        const clipped =
          hunkSection.length <= budget
            ? hunkSection
            : `${hunkSection.slice(0, budget - 24)}\n... [hunks truncated]`;
        sections.push(clipped);
        used += clipped.length;
      }
    }

    const added = gitRaw('ls-files', '--others', '--exclude-standard', '--full-name', ':/')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    if (added.length > 0 && used < maxChars - 80) {
      const uEntries = [];
      for (const rel of added.slice(0, 6)) {
        try {
          const raw = readFileSync(join(cwd, rel), 'utf8');
          if (raw.includes('\u0000')) continue;
          const sigs = summarizeUntrackedModule(raw, 14);
          if (sigs.length > 0) {
            uEntries.push(`${rel} (new exports & return shape):\n${sigs.join('\n')}`);
          }
        } catch {
          // binary or unreadable
        }
      }
      if (uEntries.length > 0) {
        const uSection = `\nUntracked (new) module contracts:\n${uEntries.join('\n')}`;
        const room = maxChars - used;
        const clipped = uSection.length <= room ? uSection : `${uSection.slice(0, Math.max(0, room - 18))}...`;
        sections.push(clipped);
      }
    }

    return sections.length > 1 ? sections.join('').slice(0, maxChars) : '';
  } catch {
    return '';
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
    if (isRecord(message)) return blocksOf(message).slice(1, -1)
      .filter(block => !ledgerEntries.has(block) && !block.text?.startsWith(HUNK_MARK)).map(({ text }) => text);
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

function clipWellFormed(text, max) {
  return text.length <= max ? text : text.slice(0, max).toWellFormed();
}

function firstEditPreview(input = {}) {
  const pair = Array.isArray(input.edits) && input.edits[0] && typeof input.edits[0] === 'object'
    ? input.edits[0]
    : input;
  const oldLine = String(pair.oldText ?? pair.target ?? '').trim().split(/\r?\n/)[0] ?? '';
  const newLine = String(pair.newText ?? pair.replacement ?? '').trim().split(/\r?\n/)[0] ?? '';
  if (!oldLine && !newLine) return '';
  return ` (- \`${clipWellFormed(oldLine, 60)}\` -> + \`${clipWellFormed(newLine, 60)}\`)`;
}

// Only replace blocks we created. A path, a failed assertion or an operator
// message can contain any of the ledger delimiters.
const ledgerEntries = new WeakMap();
const TITLE = '[harness] Deterministic symbol & failed-attempt ledger from shortened steps:';
const SLICES = '\n\nEvicted read symbol/guard slices:\n';
const ATTEMPTS = '\n\nFalsified prior repair attempts (avoid repeating these edits without addressing the failing assertions):\n';
const attemptLabel = i => `- Attempt #${i}: `;

function renderLedger({ slices, attempts }) {
  if (!slices.length && !attempts.length) return '';
  return TITLE +
    (slices.length ? SLICES + slices.map(([, text]) => text).join('\n') : '') +
    (attempts.length ? ATTEMPTS + attempts.map((text, i) => attemptLabel(i + 1) + text).join('\n') : '');
}

export function savedLedger(record) {
  if (isRecord(record)) return ledgerEntries.get(record.content.find(block => ledgerEntries.has(block)));
}

// Saved sessions are editable. An old or changed record without a matching
// index remains ordinary history, with no reconstructed or hidden content.
export function restoreLedger(record, saved) {
  if (!isRecord(record) || !saved) return;
  const { slices, attempts } = saved;
  if (!Array.isArray(slices) || !Array.isArray(attempts) || attempts.length > LEDGER_MAX_ATTEMPTS) return;
  let remaining = LEDGER_MAX_CHARS;
  const fits = text => typeof text === 'string' && text.length > 0 && (remaining -= text.length) >= 0;
  if (!attempts.every(fits) || !slices.every(row => Array.isArray(row) && row.length === 2 &&
    typeof row[0] === 'string' && /^sha256:[a-f0-9]{64}$/.test(row[0]) && fits(row[1]))) return;
  const text = renderLedger(saved);
  if (!text || text.length > LEDGER_MAX_CHARS) return;
  const block = record.content.find(b => b.text === text);
  if (block) ledgerEntries.set(block, { slices, attempts });
}

function collectLedger(evictedMessages, maxChars) {
  const previous = savedLedger(evictedMessages.find(isRecord));
  const resultsById = new Map();
  for (const m of evictedMessages) {
    if (m?.role === 'toolResult') resultsById.set(m.toolCallId, m);
  }

  const latestSliceByPath = new Map();
  const pendingEdits = [];
  const tabuLines = [];

  for (const m of evictedMessages) {
    if (m?.role !== 'assistant' || isRecord(m)) continue;
    for (const block of blocksOf(m)) {
      if (block?.type !== 'toolCall') continue;
      const res = resultsById.get(block.id);
      const outText = (res && blocksOf(res)[0]?.text) ?? '';
      const name = block.name;
      const input = block.arguments ?? {};

      if ((name === 'read' || name === 'read_file') && !res?.isError && typeof input.path === 'string' && outText.length > SHORT_OUTPUT) {
        const path = clipWellFormed(input.path, 200);
        const isMd = /\.md$/i.test(path);
        const matcher = isMd ? RE_DOC_SLICE : RE_SYMBOL_SLICE;
        const kept = [];
        for (const rawLine of outText.split(/\r?\n/)) {
          const t = rawLine.trim();
          if (!t || t.startsWith('//') || t.startsWith('/*') || t === '}' || t === '};') continue;
          if (!isMd && t.startsWith('*')) continue;
          if (matcher.test(t)) {
            kept.push(`  ${clipWellFormed(t, 120)}`);
            if (kept.length >= LEDGER_LINES_PER_FILE) break;
          }
        }
        if (kept.length) {
          // Use the full path before display clipping. Another page of a
          // long file can contain entirely different declarations.
          // Pi coerces numeric strings on a copy of the call arguments.
          const offset = typeof input.offset === 'string' ? Number(input.offset) : input.offset;
          const startLine = Number.isFinite(offset) ? Math.max(1, Math.trunc(offset)) : 1;
          const key = sha256Prefixed(JSON.stringify([input.path, startLine]));
          latestSliceByPath.set(key, `${path}:\n${kept.join('\n')}`);
        }
      } else if ((name === 'edit' || name === 'edit_file' || name === 'write') && !res?.isError && typeof input.path === 'string') {
        pendingEdits.push(`${clipWellFormed(input.path, 120)}${name === 'write' ? ' (write)' : firstEditPreview(input)}`);
      } else if (name === 'bash' || name === 'run_tests') {
        const command = String(input.command ?? '');
        // Read-only inspections (grep/rg/cat/ls/git status) neither prove a repair failed nor clear pending edits.
        if (name === 'bash' && RE_READONLY_INSPECTION.test(command) && !RE_SHELL_METACHARS.test(command)) {
          continue;
        }
        const exitCode = res?.details?.exitCode;
        const failed = (Number.isInteger(exitCode) && exitCode !== 0) || Boolean(res?.isError);
        const run = name === 'bash'
          ? extractTestRunObservation({ command, isError: Boolean(res?.isError), exitCode: Number.isInteger(exitCode) ? exitCode : null, outputText: outText })
          : null;
        const isVerify = name === 'run_tests' || Boolean(run) || RE_VERIFY_CMD.test(command);
        if (isVerify && failed && pendingEdits.length > 0) {
          const namedCases = (run?.failed_cases ?? []).map(testCaseName).filter(Boolean);
          const assertionLines = outText
            .split(/\r?\n/)
            .filter((line) => RE_FAIL_ASSERTION.test(line))
            .slice(0, 4)
            .map((line) => clipWellFormed(line.trim(), 120));
          const summary = namedCases.length
            ? namedCases.slice(0, 4).map((c) => clipWellFormed(c, 120)).join(' | ')
            : assertionLines.join(' | ');
          if (summary || name === 'run_tests') {
            const editsSummary = pendingEdits.slice(0, 4).join('; ');
            tabuLines.push(`edited ${editsSummary} => FAILED: ${summary || `exit code ${exitCode ?? 1}`}`);
          }
          pendingEdits.length = 0;
        } else if ((isVerify && !failed) || (!isVerify && name === 'bash')) {
          pendingEdits.length = 0;
        }
      }
    }
  }

  // Keep new evidence ahead of carried entries under the same character
  // budget. Only the visible pieces can survive to the next compaction.
  let left = maxChars - TITLE.length;
  const slices = [], attempts = [];
  function take(text, overhead) {
    if (left <= overhead) return '';
    const part = clipWellFormed(text, left - overhead);
    left -= overhead + part.length;
    return part;
  }
  function addSlice([key, text]) {
    const part = take(text, slices.length ? 1 : SLICES.length);
    if (part) slices.push([key, part]);
  }
  for (const entry of latestSliceByPath) addSlice(entry);
  const failures = [...(previous?.attempts ?? []), ...tabuLines].slice(-LEDGER_MAX_ATTEMPTS);
  for (const failure of failures.reverse()) {
    const part = take(failure, (attempts.length ? 1 : ATTEMPTS.length) + attemptLabel(attempts.length + 1).length);
    if (part) attempts.unshift(part);
  }
  for (const entry of previous?.slices ?? []) {
    if (!latestSliceByPath.has(entry[0])) addSlice(entry);
  }
  return { slices, attempts };
}

/** Extract the visible symbol slices and failed repairs from evicted steps. */
export function extractEvictedLedger(evictedMessages, { maxChars = LEDGER_MAX_CHARS } = {}) {
  if (!Array.isArray(evictedMessages) || evictedMessages.length === 0 || maxChars <= 0) return '';
  return renderLedger(collectLedger(evictedMessages, maxChars));
}

/**
 * Shorten `messages`, or return null when nothing can go.
 *
 * `note` is the agent's reply to `noteRequest`. `changed` comes from `changedFiles`.
 * The result is the first message, then `inserted`, then the last `kept` messages.
 * `tokens` estimates the size up to the last reply, as a provider would have reported it.
 */
export function compact(messages, { window, role = 'build', note = '', changed = null, reminders, hunks = '' }) {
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
  const entries = collectLedger(old, Math.min(LEDGER_MAX_CHARS, Math.floor(chars * RECORD_MAX * 0.35)));
  const ledger = renderLedger(entries);
  if (ledger) all.push(ledger);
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
  const hunkBlock = typeof hunks === 'string' && hunks.trim() ? [hunks.trim()] : [];
  const record = { role: 'user', content: [header, ...steps, ...hunkBlock, end].map(text => ({ type: 'text', text })), timestamp: Date.now() };

  const block = ledger && record.content.find(b => b.text === ledger);
  if (block) ledgerEntries.set(block, entries);

  const inserted = shortened ? [record, ...recent] : [record];
  const result = [messages[0], record, ...recent];
  return {
    messages: result, inserted, kept: shortened ? 0 : recent.length, steps: steps.length, leftOut,
    tokens: estimateTokens(result.slice(0, result.findLastIndex(({ role: from }) => from === 'assistant') + 1)),
  };
}
