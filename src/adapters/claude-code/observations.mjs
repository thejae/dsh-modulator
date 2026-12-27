// Maps Claude Code hook payloads to Modulator's tool names, commands and results.
// The same payload always gives the same result: no clock, no state, and no file contents.
// Pure Node >=22.19 ESM, zero external dependencies.

import { homedir } from 'node:os';
import { join } from 'node:path';
import { redactText } from '../../packs/record-store.mjs';
import { captureOutputSummary, projectPath, sha256Prefixed } from '../pi/observations.mjs';

// The session file keeps every event, so excerpts stay short. Checks read the full output first.
const MAX_EXCERPT_CHARS = 4096;
const RE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Claude Code tools that Modulator observes, with the names its rules use. */
export const CLAUDE_CODE_TOOLS = Object.freeze({
  Bash: 'bash',
  Read: 'read',
  Edit: 'edit',
  MultiEdit: 'edit',
  Write: 'write',
  Grep: 'grep',
  Glob: 'find',
});

export const HOOK_EVENTS = Object.freeze([
  'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop',
]);

/** The canonical tool name, or null for a tool that Modulator does not observe. */
export function normalizeClaudeToolName(name) {
  return Object.hasOwn(CLAUDE_CODE_TOOLS, name ?? '') ? CLAUDE_CODE_TOOLS[name] : null;
}

/** A session ID that events accept. Another ID maps to its digest, so two IDs never share a session. */
export function normalizeSessionId(raw) {
  const id = String(raw ?? '');
  return RE_SESSION_ID.test(id) ? id : `claude-${sha256Prefixed(id).slice('sha256:'.length)}`;
}

export function normalizeCallId(raw) {
  const id = String(raw ?? '') || 'call';
  return id.length > 128 ? sha256Prefixed(id) : id;
}

/** The folder where a glob starts, when the pattern can leave the project: `/`, `~` or `../..`. */
function globRoot(pattern) {
  if (typeof pattern !== 'string' || !/^(?:[/~]|\.\.(?:\/|$))/.test(pattern)) return null;
  const parts = pattern.split('/');
  const firstGlob = parts.findIndex((part) => /[*?[{]/.test(part));
  return (firstGlob < 0 ? parts : parts.slice(0, firstGlob)).join('/') || '/';
}

/**
 * The input of a call as rules read it. File contents and edit texts stay out, because the
 * result is saved with the session. `path` is what the model wrote.
 */
function canonicalInput(tool, input, command) {
  if (tool === 'bash') {
    // Both input.command and the top-level command reach the replay log.
    return {
      ...(command ? { command: command.text.slice(0, 32768) } : {}),
      ...(Number.isFinite(input.timeout) ? { timeout: input.timeout } : {}),
      ...(input.run_in_background === true ? { run_in_background: true } : {}),
    };
  }
  const path = tool === 'find' ? input.path ?? globRoot(input.pattern) : input.file_path ?? input.path;
  return {
    ...(typeof path === 'string' && path.trim() ? { path: path.trim().slice(0, 4096) } : {}),
    ...(typeof input.pattern === 'string' ? { pattern: input.pattern.slice(0, 1000) } : {}),
    ...(tool === 'read' && Number.isFinite(input.offset) ? { offset: input.offset } : {}),
    ...(tool === 'read' && Number.isFinite(input.limit) ? { limit: input.limit } : {}),
  };
}

const expandHome = (path) => path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;

/**
 * Read the call of a `PreToolUse`, `PostToolUse` or `PostToolUseFailure` payload.
 * Returns null for a tool that Modulator does not observe. `cwd` is the root of the session.
 */
export function readClaudeCall(payload, cwd) {
  const tool = normalizeClaudeToolName(payload?.tool_name);
  if (!tool) return null;
  const raw = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
  const command = tool === 'bash' && typeof raw.command === 'string' ? redactText(raw.command) : null;
  const input = canonicalInput(tool, raw, command);
  return {
    callId: normalizeCallId(payload.tool_use_id),
    tool,
    input,
    path: input.path ? projectPath(cwd, input.path, expandHome).slice(0, 4096) : null,
    command: input.command || null,
    ...(command?.redacted ? { redacted: true } : {}),
    background: input.run_in_background === true,
  };
}

function textOf(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.filter((block) => typeof block?.text === 'string').map((block) => block.text).join('\n');
  }
  return '';
}

// Keep the original size for output limits. Redact before clipping so a cut through a token
// cannot hide its format from the redactor. Observations and replay use the same safe text.
function commandOutput(raw) {
  const summary = captureOutputSummary(raw, MAX_EXCERPT_CHARS);
  const { text, redacted } = redactText(raw);
  return {
    ...summary,
    text,
    ...(redacted ? { redacted: true } : {}),
    output_excerpt: text.slice(0, MAX_EXCERPT_CHARS),
    truncated: summary.truncated || text.length > MAX_EXCERPT_CHARS,
  };
}

/**
 * Read the outcome of a finished call. Claude Code sends a failed call, and so every command with a
 * nonzero exit code, as `PostToolUseFailure`. The code is then only in the text: `Exit code 2\n...`.
 * `exitCode` is null when the payload does not prove one, so no check can count as passed.
 */
export function readClaudeResult(payload, call) {
  if (payload.hook_event_name === 'PostToolUseFailure') {
    const error = textOf(payload.error);
    const [prefix, code] = /^(?:Error: )?Exit code (-?\d+)\n?/.exec(error) ?? [];
    const timedOut = call.tool === 'bash' && /\bcommand timed out\b/i.test(error);
    const cancelled = payload.is_interrupt === true;
    const text = prefix ? error.slice(prefix.length) : error;
    return {
      isError: true,
      exitCode: call.tool === 'bash' && code && !timedOut && !cancelled ? Number(code) : null,
      timedOut,
      cancelled,
      ...(call.tool === 'bash' ? commandOutput(text)
        : { text, ...captureOutputSummary(annotateError(text, call.tool), MAX_EXCERPT_CHARS) }),
    };
  }

  const response = payload.tool_response;
  const result = { isError: false, exitCode: null, timedOut: false, cancelled: false };
  if (call.tool !== 'bash') {
    // Never keep file contents or search results. Rules need only their size.
    const text = textOf(response?.file?.content ?? response?.content ?? response);
    return { ...result, text: '', ...captureOutputSummary(text, MAX_EXCERPT_CHARS), output_excerpt: '', truncated: false };
  }
  const text = typeof response === 'string' ? response
    : [response?.stdout, response?.stderr].map(textOf).filter(Boolean).join('\n');
  // Claude Code explains some nonzero codes, such as `grep` without a match, instead of failing the call.
  const unproven = call.background || !response || typeof response !== 'object' || response.backgroundTaskId ||
    response.returnCodeInterpretation || response.interrupted === true;
  const cut = Boolean(response?.persistedOutputPath);
  const summary = commandOutput(text);
  return {
    ...result,
    exitCode: unproven ? null : 0,
    cancelled: response?.interrupted === true,
    stdout: textOf(response?.stdout ?? response),
    cut,
    ...summary,
    truncated: summary.truncated || cut,
  };
}

// The rule engine reads error codes that Claude Code writes as prose.
function annotateError(text, tool) {
  if (tool === 'bash' || /\bENOENT\b|No such file or directory/i.test(text)) return text;
  if (/\b(?:file|path|directory) does not exist\b/i.test(text)) return `[ENOENT] ${text}`;
  return text;
}

/** The model label, which Claude Code sends as a string or as an object with an ID. */
export function readClaudeModel(payload) {
  const model = typeof payload?.model === 'string' ? payload.model : payload?.model?.id;
  return typeof model === 'string' && model.trim() ? model.trim().slice(0, 200) : null;
}

/**
 * The messages the user typed, oldest first, from the lines of a Claude Code transcript.
 * Used when no `UserPromptSubmit` hook recorded them.
 */
export function readTranscriptPrompts(jsonl) {
  const prompts = [];
  for (const line of jsonl.split('\n')) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.type !== 'user' || entry.isMeta || entry.isSidechain || entry.isCompactSummary) continue;
    const content = entry.message?.content;
    if (Array.isArray(content) && content.some((block) => block?.type === 'tool_result')) continue;
    const text = textOf(content).trim();
    // Slash commands and their output are not requests.
    if (text && !/^<(?:command-|local-command-)/.test(text)) prompts.push(text);
  }
  return prompts;
}
