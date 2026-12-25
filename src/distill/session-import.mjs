// Reads saved sessions from several coding agents into one shape:
// { source, model, turns: [{ actions: [{ kind, command, path, ok }] }] }
// One turn is one model response. One action is one operation, so a shell command
// that runs three look-ups counts as three actions. Nothing leaves this machine.
import { readFileSync, statSync } from 'node:fs';
import { isGitDiffCommand } from '../adapters/pi/observations.mjs';
import { commandAndArgs, tokenizeShell } from '../habit-guards.mjs';
import { splitShellCommand } from '../shell-command.mjs';

const CHECK = /^(?:(?:npx|(?:npm|pnpm|yarn)\s+exec|bunx)\s+(?:--\s+)?)?(node\s+(--[\w=-]+\s+)*--test|(npm|pnpm|yarn|bun)\s+(run\s+)?(test|check|lint|typecheck|build)|vitest|jest|playwright\s+test|mix\s+(test|compile|credo|format)|cargo\s+(test|check|clippy|build)|go\s+(test|vet|build)|pytest|tsc|eslint|ruff|mypy|make\s+(test|check))(?=\s|$)/;
const DIFF = /^git\s+(-C\s+\S+\s+)?(diff|show|status)\b/;
const LOOKUP = /^(cat|head|tail|sed\s+-n|less|ls|tree|find|fd|rg|grep|git\s+grep|wc|jq|awk|stat|file|git\s+(log|blame|ls-files|rev-parse|branch|remote))\b/;
const SKIP = /^(cd|echo|printf|set|export|sleep|true|false|exit|do|done|then|fi|else|if|for|while|wait|\w+=\S*$)\b|^[({})\\]*$/;
const IN_PLACE = /^(?:sed|perl)\s+-\w*i/;
const QUOTED_TEXT = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g;

function scriptWrites(part) {
  // Inspect inline code or a heredoc, leaving quoted examples and comments out.
  const inline = /\s-(?:c|e|-eval)\s+(['"])([\s\S]*)\1/.exec(part);
  const body = inline ? inline[2] : part.includes('<<') ? part.slice(part.indexOf('\n') + 1) : '';
  const code = body.replace(QUOTED_TEXT, str => /^[wa][b+t]*$/.test(str.slice(1, -1)) ? 'WRITE_MODE' : 'Q')
    .replace(/(?:#|\/\/).*$/gm, '');
  return /\b(?:write_text|writeFile(?:Sync)?)\s*\(|\bopen\([^)\n]*,\s*WRITE_MODE\b/.test(code);
}

function isFileTarget(path) {
  return Boolean(path) && !/^(?:&(?:\d+|-)$|\$)/.test(path)
    && !/^\/(?:dev\/(?:null|std(?:in|out|err)|fd\/\d+|tty)|proc\/(?:self|\d+)\/fd\/\d+)$/.test(path);
}

// Inspect the original target only after finding an unquoted redirect. A
// descriptor duplication and /dev/null route output without changing a file.
function outputRedirect(line, bare) {
  let file = null, stdout = false;
  for (const redirect of bare.matchAll(/(?:(?:^|\s)(\d+)|&)?>>?\s*/g)) {
    if (!redirect[1] || redirect[1] === '1') stdout = true;
    const target = line.slice(redirect.index + redirect[0].length);
    const path = /^(?:"([^"]+)"|'([^']+)'|([^\s<>]+))/.exec(target)?.slice(1).find(Boolean);
    if (isFileTarget(path)) file = path;
  }
  return { file, stdout };
}

/** Split one shell command into the operations it runs. */
export function shellActions(command, ok = null, workdir) {
  const source = String(command ?? '').trim();
  const segments = splitShellCommand(source)?.commands ?? [{ text: source }];
  const parts = segments.filter(({ text }) => !text.startsWith('#'));
  // A compound command has only one exit status.
  const result = parts.length === 1 ? ok : null;
  const actions = [];
  for (const { text: part, operator } of parts) {
    // Join continuations and mask complete quoted spans before cutting off
    // heredoc data at the first remaining unquoted newline. Keep path offsets.
    const logical = part.replace(/'[^']*'|\\(?:\r?\n|.)/g, token => token.startsWith('\\') && token.endsWith('\n') ? '' : token);
    const masked = logical.replace(/\\.|'[^']*'|"(?:\\.|[^"\\])*"/g, q => 'Q'.repeat(q.length));
    const bare = masked.split('\n', 1)[0].replace(/(?:^|\s)#.*$/, '');
    const line = logical.slice(0, bare.length);
    const text = bare.replace(/^(?:(?:if|then|elif|else|do|while)\s+)+/, '').replace(/^(\w+=\S+\s+)+/, '').replace(/^(timeout\s+\S+|time|sudo|command)\s+/, '');
    const redirect = outputRedirect(line, bare);
    const teeTarget = /^tee(?:\s|$)/.test(text)
      ? commandAndArgs(tokenizeShell(line))?.args.find(arg => !arg.startsWith('-') && isFileTarget(arg))
      : null;
    if (teeTarget || (/^(cat|tee|echo|printf|sed|awk)\b/.test(text) && redirect.file)) {
      actions.push({ kind: 'script_edit', path: teeTarget || redirect.file, command: part, ok: result });
      continue;
    }
    if (!text || SKIP.test(text)) continue;
    const kind = CHECK.test(text) ? 'check' : DIFF.test(text) ? 'diff' : LOOKUP.test(text) ? 'lookup' : 'shell';
    const action = { kind, command: part, ok: result };
    if (kind === 'diff') {
      const args = commandAndArgs(tokenizeShell(line))?.args ?? [];
      const end = args.indexOf('--');
      const flags = end < 0 ? args : args.slice(0, end);
      action.diffExitOne = flags.includes('diff') && flags.some(arg => ['--no-index', '--exit-code', '--quiet'].includes(arg));
      const toFile = flags.some(arg => /^--output(?:=|$)/.test(arg));
      action.showsPatch = !redirect.stdout && operator !== '|' && !toFile && isGitDiffCommand(line);
    }
    if (IN_PLACE.test(text) || (/^(python[\d.]*|node|bun|deno|ruby)\b/.test(text) && scriptWrites(part))) {
      action.kind = 'script_edit';
      action.path = null;
    }
    actions.push(action);
  }
  if (typeof workdir === 'string') for (const action of actions) action.workdir = workdir;
  return actions;
}

/** Map one tool call from any agent onto actions. */
export function toolActions(name, args = {}, ok = null) {
  const tool = String(name ?? '').toLowerCase();
  args = objectArgs(args);
  const path = args.path ?? args.file_path ?? args.AbsolutePath ?? args.TargetFile ?? args.notebook_path ?? null;
  const command = args.command ?? args.cmd ?? args.CommandLine;
  if (typeof command === 'string' && ['bash', 'exec_command', 'run_command', 'shell', 'shell_command'].includes(tool)) {
    // Antigravity saves the command as a JSON string inside the arguments.
    let text = command;
    if (tool === 'run_command' && args.CommandLine === command && command.startsWith('"')) {
      try { text = JSON.parse(command); } catch { /* Keep literal shell quotes. */ }
    }
    return shellActions(text, ok, args.workdir ?? args.cwd ?? args.Cwd);
  }
  if (/^(edit|write|multiedit|notebookedit|edit_file|write_to_file|replace_file_content|apply_patch|create_file|write_file|multi_replace_file_content)$/.test(tool)) {
    return [{ kind: 'edit', path, ok }];
  }
  if (/^(read|grep|glob|find|ls|view|list_dir|search|codebase_search)/.test(tool)) return [{ kind: 'lookup', path, ok }];
  return [{ kind: 'other', ok }];
}

const QUOTED = String.raw`(?:String\.raw)?(["'\`])((?:\\.|(?!\1)[^\\])*)\1`;
const JS_TOKEN = new RegExp(String.raw`\/\/[^\n]*|\/\*[\s\S]*?\*\/|` + QUOTED, 'g');
const SCRIPT_CALL = /\b(?:tools\.(\w+)|(exec_command|apply_patch|write_stdin|eval\(load\([^)]*\)\)))\s*\(\s*/g;
const unescape = text => text.replace(/\\(n|["'`])/g, (_, c) => (c === 'n' ? '\n' : c));

/** Codex can run a small script per call. Take the shell commands and patches out of it. */
export function codexScriptActions(script, ok = null) {
  const text = String(script ?? '');
  const calls = [];
  if (/^\s*\*\*\* (?:Begin Patch|(?:Add|Update|Delete) File:)/.test(text)) {
    calls.push({ patch: text.trimStart() });
  } else {
    // Mask data before finding calls. Keep dynamic arguments as operations
    // even when their contents cannot be recovered without running the script.
    const values = [];
    const code = text.replace(JS_TOKEN, (literal, quote, value, index) => {
      if (!quote) return ' ';
      if (['cmd', 'workdir'].includes(value) && /^\s*:/.test(text.slice(index + literal.length))) return value;
      const dynamic = quote === '`' && value.includes('${');
      values.push(dynamic ? null : literal.startsWith('String.raw') ? value : unescape(value));
      return '@' + (values.length - 1) + '@';
    });
    for (const match of code.matchAll(SCRIPT_CALL)) {
      const args = code.slice(match.index + match[0].length);
      const name = match[1] ?? match[2];
      if (name !== 'apply_patch' && name !== 'exec_command' && !name.startsWith('eval(')) {
        calls.push({});
        continue;
      }
      const key = name === 'apply_patch' ? 'patch' : 'shell';
      const literal = name === 'exec_command'
        ? /^\{[^{}]*?\bcmd\s*:\s*@(\d+)@\s*[,}]/.exec(args)
        : /^(?:load\([^)]*\)\s*\+\s*)?@(\d+)@\s*[,)]/.exec(args);
      const directory = /^\{[^{}]*?\bworkdir\s*:\s*@(\d+)@\s*[,}]/.exec(args);
      calls.push(literal ? { [key]: values[literal[1]], workdir: directory ? values[directory[1]] : undefined } : {});
    }
  }
  const result = calls.length === 1 ? ok : null;
  const actions = calls.flatMap(({ patch, shell, workdir }) => {
    if (shell != null) return shellActions(shell, result, workdir);
    if (patch == null) return [{ kind: 'other', ok: result }];
    return [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)]
      .map(m => ({ kind: 'edit', path: m[1].trim(), ok: result }));
  });
  return actions.length ? actions : [{ kind: 'other', ok }];
}

const array = value => Array.isArray(value) ? value : [];
function objectArgs(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === 'object' ? value : {};
}

function sessionModel(previous, value) {
  if (typeof value !== 'string' || !value) return previous;
  return previous && previous !== value ? 'mixed' : value;
}

function modelLabel(value) {
  // Accept familiar provider prefixes without passing arbitrary paths to reports.
  if (!value || value.length > 128) return 'unknown';
  const id = value.replace(/^(?:(?:gateway|openrouter)\/)?(?:deepseek|anthropic|openai|google|bedrock|mistral|x-ai|qwen|meta-llama|mock)\//, '');
  return /^[a-zA-Z0-9][\w.:-]*$/.test(id) ? value : 'unknown';
}

function processResult(output) {
  if (typeof output === 'string') {
    try { output = JSON.parse(output); }
    catch {
      const header = output.split(/^Output:\s*$/im, 1)[0];
      const exit = /^(?:Process exited with code|Exit code:)\s*(-?\d+)\s*$/im.exec(header);
      const running = /^Process running with session ID\s+(\d+)\s*$/im.exec(header);
      return { code: exit ? Number(exit[1]) : null, session: running?.[1] };
    }
  }
  const code = output?.metadata?.exit_code ?? output?.exit_code;
  return { code: Number.isSafeInteger(code) ? code : null, session: output?.metadata?.session_id ?? output?.session_id };
}

function codexResults(rows) {
  const calls = new Map(), running = new Map(), results = new Map();
  for (const { type, payload: p } of rows) {
    if (type !== 'response_item' || !p?.call_id) continue;
    if (p.type === 'function_call') calls.set(p.call_id, p);
    if (p.type !== 'function_call_output' && p.type !== 'custom_tool_call_output') continue;
    const call = calls.get(p.call_id);
    const { code, session } = processResult(p.output);
    if (call?.name === 'exec_command' && code === null && session != null) {
      running.set(String(session), p.call_id);
    } else if (call?.name === 'write_stdin' && code !== null) {
      const key = String(objectArgs(call.arguments).session_id);
      if (running.has(key)) results.set(running.get(key), { code, output: p });
      running.delete(key);
    }
    results.set(p.call_id, { code, output: p });
  }
  return results;
}

// In these modes Git returns 1 for differences and a higher status for errors.
function withExitCode(actions, code) {
  const [action] = actions;
  if (code === 1 && actions.length === 1 && action.diffExitOne && action.ok === false) action.ok = true;
  return actions;
}

const IMPORTERS = {
  claude(rows) {
    const results = new Map(), turns = new Map(); let model = null;
    for (const r of rows) for (const b of array(r.message?.content)) if (b?.type === 'tool_result' && b.tool_use_id) results.set(b.tool_use_id, !b.is_error);
    for (const r of rows) {
      const m = r.message;
      if (r.type !== 'assistant' || r.isSidechain || !m || m.model === '<synthetic>') continue;
      model = sessionModel(model, m.model);
      const id = m.id ?? r;
      const actions = turns.get(id) ?? turns.set(id, []).get(id);   // one response is saved as several rows
      for (const b of array(m.content)) if (b?.type === 'tool_use') actions.push(...toolActions(b.name, b.input, results.get(b.id) ?? null));
    }
    return { model, turns: [...turns.values()] };
  },
  codex(rows) {
    const results = codexResults(rows), turns = [];
    const failures = new Map();
    let model = null, current = null, open = null;
    for (const r of rows) {
      const p = r.payload ?? {};
      if (r.type === 'turn_context') { current = p.model ?? current; open = null; }
      // Token usage is recorded once per response, so it closes the turn.
      if (r.type === 'event_msg' && p.type === 'token_count') { open = null; continue; }
      if (r.type !== 'response_item') continue;
      // A terminal poll may expose a failure several responses after launch.
      const failed = failures.get(p);
      if (failed) failed.retryFromTurn = turns.length;
      // Results separate model responses even when usage telemetry is missing.
      if (p.type === 'custom_tool_call_output' || p.type === 'function_call_output' || (p.type === 'message' && p.role === 'user')) {
        open = null;
        continue;
      }
      const reply = p.type === 'message' && p.role === 'assistant';
      if (!reply && !['custom_tool_call', 'function_call'].includes(p.type)) continue;
      model = sessionModel(model, current);
      if (!open) turns.push(open = []);
      if (reply) continue;
      const { code, output } = results.get(p.call_id) ?? {};
      const ok = code == null ? null : code === 0;
      const actions = p.type === 'function_call' ? toolActions(p.name, p.arguments, ok)
        : ['apply_patch', 'exec'].includes(p.name) ? codexScriptActions(p.input, ok) : [{ kind: 'other', ok }];
      open.push(...withExitCode(actions, code));
      const failure = actions.find(a => a.command && a.ok === false);
      if (failure) failures.set(output, failure);
    }
    return { model, turns };
  },
  antigravity(rows) {
    let model = null; const turns = [];
    for (const r of rows) {
      if (r.type !== 'PLANNER_RESPONSE') continue;
      model = sessionModel(model, r.model);
      turns.push(array(r.tool_calls).flatMap(c => toolActions(c?.name, c?.args)));
    }
    return { model, turns };
  },
  pi(rows) {
    const harness = rows.find(r => r.type === 'harness_start');
    const fallback = typeof harness?.run?.model === 'string' ? harness.run.model.trim() : null;
    const turns = [];
    let model = null, pending = null;
    for (const row of rows) {
      if (harness && pending && row.type === 'agent_settled' && row.aborted === true) {
        // The harness can stop after logging the reply but before starting its calls.
        pending.calls = pending.calls.slice(0, pending.results.length);
        pending = null;
        continue;
      }
      if (row.type === 'turn_end' && pending && Array.isArray(row.toolResults)) {
        // A cancellation can end the turn after executing only a prefix.
        pending.calls = pending.calls.slice(0, row.toolResults.length);
        pending.results = row.toolResults.filter(Boolean);
        pending.ordered = Boolean(harness) && pending.results.length === pending.calls.length;
        pending = null;
        continue;
      }
      if (row.type !== 'message' && row.type !== 'message_end') continue;
      const m = row.message;
      if (m?.role === 'toolResult' && pending) pending.results.push(m);
      if (m?.role !== 'assistant') continue;
      const id = typeof m.model === 'string' ? m.model.trim() : '';
      const provider = typeof m.provider === 'string' ? m.provider.trim() : '';
      let identity = id;
      if (provider && id && !id.startsWith(provider + '/')) identity = provider + '/' + id;
      else if (!provider && id && fallback?.endsWith('/' + id)) identity = fallback;
      // Separate provider fields can also name local providers. Preserve
      // simple identifiers without relaxing the path filter on raw labels.
      if (provider && id && modelLabel(identity) === 'unknown'
        && /^[a-zA-Z0-9][\w.-]*$/.test(provider) && /^[a-zA-Z0-9][\w.:-]*$/.test(id)) {
        identity = provider + ':' + id;
      }
      model = sessionModel(model, identity);
      const skipped = ['error', 'aborted', 'length'].includes(m.stopReason);
      const calls = skipped ? [] : array(m.content).filter(b => b?.type === 'toolCall');
      pending = { calls, results: [] };
      turns.push(pending);
    }
    return { model: model ?? fallback, turns: turns.map(turn => piActions(turn, harness)) };
  },
};

function piOutcome(result, call, harness) {
  if (!result) return null;
  const code = result.details?.exitCode;
  if (harness && call.name === 'bash' && result.isError && code === undefined) return 'blocked';
  if (code === 1 && call.name === 'bash') {
    const actions = toolActions(call.name, call.arguments, false);
    if (actions.length === 1 && actions[0].diffExitOne) return true;
  }
  return !result.isError && (!Number.isSafeInteger(code) || code === 0);
}

function piActions({ calls, results, ordered }, harness) {
  const matched = new Map();
  // Settle explicit IDs first. Harness batches preserve dispatch order.
  for (const result of results) {
    if (!result.toolCallId) continue;
    const call = calls.find(c => c.id === result.toolCallId);
    if (call) matched.set(call, result);
  }
  const unnamed = results.filter(r => !r.toolCallId);
  const remaining = calls.filter(c => !matched.has(c));
  if (ordered && remaining.length === unnamed.length) {
    remaining.forEach((call, index) => matched.set(call, unnamed[index]));
  } else {
    // With unordered results use only outcomes that hold for every possible
    // match. Exit 1 and 2 can both mean failure for a write but differ for Git.
    const names = new Set(unnamed.map(r => r.toolName).filter(Boolean));
    let pool = unnamed;
    const infer = (candidates, group) => {
      // Only status 1 can change meaning depending on the command.
      const statuses = new Map();
      for (const result of group) {
        const code = result.details?.exitCode;
        const category = code === 1 ? 'one' : code === undefined ? 'missing' : code === 0 || !Number.isSafeInteger(code) ? 'zero' : 'other';
        statuses.set(category + Boolean(result.isError), result);
      }
      const distinct = [...statuses.values()];
      for (const call of candidates) {
        const outcome = piOutcome(group[0], call, harness);
        if (distinct.every(result => piOutcome(result, call, harness) === outcome)) matched.set(call, group[0]);
      }
    };
    let unmatched = remaining;
    for (const name of names) {
      const group = pool.filter(r => r.toolName === name);
      const candidates = unmatched.filter(c => c.name === name);
      if (group.length !== candidates.length) continue;
      infer(candidates, group);
      pool = pool.filter(r => r.toolName !== name);
      unmatched = unmatched.filter(c => c.name !== name);
    }
    if (pool.length === unmatched.length) infer(unmatched, pool);
  }
  return calls.flatMap(call => {
    if (harness && !['bash', 'read', 'edit', 'write'].includes(call.name)) return [];
    const ok = piOutcome(matched.get(call), call, harness);
    return ok === 'blocked' ? [] : toolActions(call.name, call.arguments, ok);
  });
}

function sessionRows(text) {
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object' && !Array.isArray(row)) rows.push(row);
    } catch { /* A partial JSONL record does not invalidate other rows. */ }
  }
  return rows;
}

function sourceOf(rows) {
  if (rows.some(r => ['session_meta', 'turn_context', 'response_item'].includes(r.type))) return 'codex';
  if (rows.some(r => r.type === 'PLANNER_RESPONSE' || r.step_index != null)) return 'antigravity';
  if (rows.some(r => ['message', 'message_end', 'session', 'agent_start'].includes(r.type))) return 'pi';
  if (rows.some(r => r.sessionId != null)) return 'claude';
  return null;
}

/** Name the agent that saved a session from its JSONL records. */
export function detectSource(head) {
  return sourceOf(sessionRows(head));
}

/** Read one saved session, or return null if its format is not recognized. */
export function importSession(file) {
  if (!statSync(file).isFile()) return null;
  const rows = sessionRows(readFileSync(file, 'utf8'));
  const source = sourceOf(rows);
  if (!source) return null;
  const { model, turns } = IMPORTERS[source](rows);
  return { source, model: modelLabel(model), turns: turns.map(actions => ({ actions })) };
}
