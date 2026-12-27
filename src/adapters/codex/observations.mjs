// Translates Codex hook payloads to the Claude Code events that the shared hook code reads. Codex uses
// the same event names and answers. It differs in how it edits files and in how it reports a command.
// Pure Node >=22.19 ESM, zero external dependencies.

import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

const MAX_SESSION_FILE_BYTES = 8 * 1024 * 1024;
const EXIT_CODE_WAIT_MS = 500;
const RE_TRUNCATED = /^Warning: truncated output \(/;

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Read a patch as one Claude Code tool call for each file: `Write` for a new file, `MultiEdit` for the
 * hunks of a changed one, and `Edit` for a deleted or renamed one, which has no text to show.
 */
export function readPatch(patch) {
  const calls = [];
  let file = null;
  let hunk = null;
  for (const line of String(patch ?? '').split(/\r?\n/)) {
    // In an update, a first space marks unchanged text, even if the rest looks like a header.
    const [, kind, path] = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/
      .exec(file?.kind === 'Update File' ? line.trimEnd() : line.trim()) ?? [];
    if (kind) {
      const input = {
        file_path: path.trim(),
        ...(kind === 'Add File' ? { content: '' } : kind === 'Update File' ? { edits: [] } : {}),
      };
      // The hunks of a renamed file follow its new path, and stay with the old one here.
      if (kind !== 'Move to') file = { kind, input };
      hunk = null;
      calls.push({ tool_name: { 'Add File': 'Write', 'Update File': 'MultiEdit' }[kind] ?? 'Edit', tool_input: input });
      continue;
    }
    if (file?.kind === 'Add File' && line.startsWith('+')) file.input.content += `${line.slice(1)}\n`;
    if (file?.kind !== 'Update File' || line.startsWith('***')) continue;
    if (line.startsWith('@@')) { hunk = null; continue; }
    const [mark, text] = [line[0] ?? ' ', line.slice(1)];
    if (![' ', '-', '+'].includes(mark)) continue;
    if (!hunk) file.input.edits.push(hunk = { old_string: '', new_string: '' });
    if (mark !== '+') hunk.old_string += `${text}\n`;
    if (mark !== '-') hunk.new_string += `${text}\n`;
  }
  return calls;
}

function findExitCode(path, callId) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const { size } = fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(size, MAX_SESSION_FILE_BYTES));
    const length = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    for (const line of buffer.toString('utf8', 0, length).split('\n').reverse()) {
      if (!line.includes('"CommandExecution"') || !line.includes(callId)) continue;
      try {
        const { type, item } = JSON.parse(line).payload;
        if (type === 'item_completed' && item.id === callId && Number.isInteger(item.exit_code)) return item.exit_code;
      } catch { /* The first line can be cut, and the last one can be incomplete. */ }
    }
  } catch { /* Without the file, no exit code is known. */ } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return null;
}

/**
 * The exit code of a finished command. The hook payload has none, but Codex saves it in the session file
 * before it starts the hook. Codex does not promise to keep the format of that file, so null means "unknown".
 */
export function readExitCode(path, callId, waitMs = EXIT_CODE_WAIT_MS) {
  if (typeof path !== 'string' || !isAbsolute(path) || typeof callId !== 'string' || !callId) return null;
  for (const deadline = Date.now() + waitMs; ;) {
    const code = findExitCode(path, callId);
    if (code !== null || Date.now() >= deadline) return code;
    sleep(50);
  }
}

function readCommandResult(payload) {
  const text = typeof payload.tool_response === 'string' ? payload.tool_response : '';
  const code = readExitCode(payload.transcript_path, payload.tool_use_id);
  if (code === null) {
    // A session without a file has no finish checks, so it does not miss the code.
    return payload.transcript_path ? {
      ...payload,
      problem: 'the Codex session file shows no exit code for a command, so Modulator cannot see that a check passed. ' +
        'This version of Codex may save it in another format.',
    } : payload;
  }
  if (code !== 0) return { ...payload, hook_event_name: 'PostToolUseFailure', error: `Exit code ${code}\n${text}` };
  return { ...payload, tool_response: { stdout: text, ...(RE_TRUNCATED.test(text) ? { persistedOutputPath: 'cut by Codex' } : {}) } };
}

/** The payload of a Codex hook as Claude Code events. A tool that Modulator does not observe gives none. */
export function readCodexEvents(payload) {
  const finished = payload.hook_event_name === 'PostToolUse';
  if (!finished && payload.hook_event_name !== 'PreToolUse') return [payload];
  if (payload.tool_name === 'Bash') return [finished ? readCommandResult(payload) : payload];
  if (payload.tool_name !== 'apply_patch') return [];

  const failed = finished && /^Exit code: [1-9]/.test(payload.tool_response);
  const cwd = [payload.workspace_cwd, payload.cwd].find((path) => typeof path === 'string' && isAbsolute(path));
  return readPatch(payload.tool_input?.command).map(({ tool_name, tool_input }, index) => ({
    ...payload,
    tool_name,
    tool_input: { ...tool_input, file_path: cwd ? resolve(cwd, tool_input.file_path) : tool_input.file_path },
    tool_use_id: `${payload.tool_use_id}:${index}`,
    ...(failed ? { hook_event_name: 'PostToolUseFailure', error: payload.tool_response } : {}),
  }));
}
