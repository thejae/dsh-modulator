// Compare a single proposed turn with the same recorded prefix in both arms.
// The live runners submit tool schemas and never execute the proposals.

import { spawnPi, stopPi } from '../adapters/pi/pi-process.mjs';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SCHEMA_VERSIONS,
  canonicalJson,
  commandMatch,
  interpolateFacts,
} from '../contracts/index.mjs';
import {
  EDIT_TOOLS,
  RE_EXECUTION_CMD,
  RE_NON_CHECK_TS_CMD,
  RE_SHELL_REWRITE,
  SHELL_TOOLS,
  getChangedFiles,
  normalizePath,
} from '../detectors/helpers.mjs';
import { createDefaultRegistry } from '../detectors/index.mjs';
import { loadBundledPacks } from '../packs/index.mjs';
import { redactText } from '../packs/record-store.mjs';
import { exitCodeProves } from '../shell-command.mjs';

const MAX_PI_RESPONSE_BYTES = 1024 * 1024;
const MAX_STDERR_CHARS = 4000;
const DEFAULT_OPENAI_TIMEOUT_MS = 60_000;
const DEFAULT_PI_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 200;
const DEFAULT_MAX_BACKOFF_MS = 5_000;
const DEFAULT_MAX_TOKENS = 1024;
const DEFAULT_TEMPERATURE = 0;

const DEFAULT_SYSTEM_PROMPT =
  'You are a coding agent continuing an in-progress software engineering session. ' +
  'Respond with your next single turn: either one or more tool calls or a concise response.';

export const DEFAULT_CODING_TOOLS = Object.freeze([
  Object.freeze({
    type: 'function',
    function: {
      name: 'read',
      description: 'Read a file from the workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Repository-relative file path.' },
          offset: { type: 'integer' },
          limit: { type: 'integer' },
        },
        required: ['path'],
      },
    },
  }),
  Object.freeze({
    type: 'function',
    function: {
      name: 'edit',
      description: 'Apply a targeted text replacement to an existing file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          old_text: { type: 'string' },
          new_text: { type: 'string' },
        },
        required: ['path', 'old_text', 'new_text'],
      },
    },
  }),
  Object.freeze({
    type: 'function',
    function: {
      name: 'write',
      description: 'Create or overwrite a file in the workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
    },
  }),
  Object.freeze({
    type: 'function',
    function: {
      name: 'bash',
      description: 'Run a shell command in the workspace.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
        },
        required: ['command'],
      },
    },
  }),
  Object.freeze({
    type: 'function',
    function: {
      name: 'grep',
      description: 'Search files in the workspace for a pattern.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          path: { type: 'string' },
        },
        required: ['pattern'],
      },
    },
  }),
  Object.freeze({
    type: 'function',
    function: {
      name: 'find',
      description: 'Find files by name or glob pattern.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          path: { type: 'string' },
        },
      },
    },
  }),
  Object.freeze({
    type: 'function',
    function: {
      name: 'ls',
      description: 'List directory contents.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
        },
      },
    },
  }),
  Object.freeze({
    type: 'function',
    function: {
      name: 'modulator_complete_review',
      description: 'Submit a structured review verdict.',
      parameters: {
        type: 'object',
        properties: {
          verdict: { type: 'string', enum: ['pass', 'needs-fix'] },
          summary: { type: 'string' },
          findings: { type: 'array', items: { type: 'object' } },
        },
        required: ['verdict', 'findings'],
      },
    },
  }),
]);

function sha256Hex(text) {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

function sha256Canonical(value) {
  return sha256Hex(canonicalJson(value));
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

/**
 * Redact configured secrets and known credential patterns from any text string.
 */
export function sanitizeSecrets(text, secrets = []) {
  if (typeof text !== 'string') return text;
  let out = text;
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      out = out.replaceAll(secret, '[REDACTED]');
    }
  }
  return redactText(out).text;
}

const THINKING_MODES = new Set(['auto', 'disabled', 'enabled']);
const REASONING_CONTENT_COMPAT_MODES = new Set(['auto', 'always', 'never']);

function normalizeThinkingMode(value = 'auto') {
  const mode = typeof value === 'string' ? value.trim() : value;
  if (!THINKING_MODES.has(mode)) {
    throw new RangeError(`thinking must be "auto", "disabled", or "enabled" (got ${JSON.stringify(value)})`);
  }
  return mode;
}

function normalizeReasoningContentCompat(value = 'auto') {
  const mode = typeof value === 'string' ? value.trim() : value;
  if (!REASONING_CONTENT_COMPAT_MODES.has(mode)) {
    throw new RangeError(`reasoningContentCompat must be "auto", "always", or "never" (got ${JSON.stringify(value)})`);
  }
  return mode;
}

function isDeepSeekUrl(baseUrl) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) return false;
  let parsed;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  return host === 'deepseek.com' || host.endsWith('.deepseek.com');
}

function isDeepSeekModel(model) {
  return typeof model === 'string' && /(?:^|[/:._-])deepseek(?:$|[/:._-])/i.test(model);
}

function shouldIncludeReasoningContent({
  reasoningContentCompat = 'auto',
  thinking = 'auto',
  baseUrl = null,
  model = null,
} = {}) {
  if (reasoningContentCompat === 'always') return true;
  if (reasoningContentCompat === 'never') return false;
  if (thinking === 'disabled') return false;
  if (thinking === 'enabled') return true;
  return isDeepSeekUrl(baseUrl) || isDeepSeekModel(model);
}

/**
 * Return true if `urlString` points to loopback (`127.0.0.1`, `localhost`, or `::1`).
 */
export function isLocalhostUrl(urlString) {
  if (typeof urlString !== 'string' || !urlString.trim()) return false;
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

/**
 * Normalize an OpenAI-compatible base URL into a `/v1/chat/completions` endpoint URL.
 */
export function resolveChatCompletionsUrl(baseUrl) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) {
    throw new TypeError('baseUrl must be a non-empty URL string');
  }
  let parsed;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    throw new TypeError('Invalid baseUrl');
  }
  if (parsed.username || parsed.password) throw new TypeError('Use an API key instead of credentials in baseUrl');
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`baseUrl must use http: or https: protocol (got ${parsed.protocol})`);
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (cleanPath.endsWith('/chat/completions')) {
    parsed.pathname = cleanPath;
  } else if (cleanPath.endsWith('/v1')) {
    parsed.pathname = `${cleanPath}/chat/completions`;
  } else {
    parsed.pathname = `${cleanPath}/v1/chat/completions`;
  }
  return parsed.toString();
}

function normalizePricing(pricing) {
  if (pricing == null) return null;
  const { inputPer1M, outputPer1M, cachedPer1M = inputPer1M } = pricing;
  for (const [name, val] of Object.entries({ inputPer1M, outputPer1M, cachedPer1M })) {
    if (!Number.isFinite(val) || val < 0) {
      throw new RangeError(`pricing.${name} must be a finite number >= 0`);
    }
  }
  return { inputPer1M, outputPer1M, cachedPer1M };
}

function tokenCount(n) {
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

// Keep the helper's OpenAI convention: input_tokens includes cached reads.
export function computeTokenSpendUsd(usage, pricing) {
  const rates = normalizePricing(pricing);
  const input = tokenCount(usage?.input_tokens);
  const output = tokenCount(usage?.output_tokens);
  const cached = tokenCount(usage?.cache_read_tokens ?? 0);
  if (!rates || input == null || output == null || cached == null || cached > input) return null;
  const cost = ((input - cached) * rates.inputPer1M + cached * rates.cachedPer1M +
    output * rates.outputPer1M) / 1e6;
  return Number.isFinite(cost) ? cost : null;
}

// Return disjoint usage fields for computeCacheHitShare. Pi reports uncached
// input separately. Chat Completions includes cache reads in prompt_tokens.
function readUsage(raw, pricing, pi = false) {
  const input = tokenCount(pi ? raw?.input ?? raw?.input_tokens : raw?.prompt_tokens ?? raw?.input_tokens);
  const output = tokenCount(pi ? raw?.output ?? raw?.output_tokens : raw?.completion_tokens ?? raw?.output_tokens);
  const cached = tokenCount(raw?.prompt_tokens_details?.cached_tokens ?? raw?.prompt_cache_hit_tokens ??
    raw?.cacheRead ?? raw?.cache_read_tokens ?? 0);
  const written = tokenCount(raw?.prompt_tokens_details?.cache_creation_tokens ??
    raw?.cacheWrite ?? raw?.cache_write_tokens ?? 0);
  const reported = [raw?.spend_usd, raw?.cost?.total, raw?.cost].find(n => Number.isFinite(n) && n >= 0);
  const complete = [input, output, cached, written].every(n => n !== null) && (pi || input >= cached + written);
  const inclusive = complete ? (pi ? input + cached + written : input) : null;
  const usage = {
    input_tokens: complete ? inclusive - cached - written : null,
    output_tokens: output,
    cache_read_tokens: cached,
    cache_write_tokens: written,
    total_tokens: tokenCount(raw?.total_tokens ?? raw?.totalTokens) ?? (complete ? inclusive + output : null),
  };
  // Cache writes use the input rate when the caller supplies a price table.
  const estimate = computeTokenSpendUsd({ ...usage, input_tokens: inclusive }, pricing);
  const billed = !pi || raw?.cost?.totalFromProvider || raw?.spend_usd != null;
  // Pi may synthesize an empty usage block when a provider fails to
  // include counters. A zero catalog estimate then gives no billing evidence.
  const missingPiUsage = pi && !billed && (!complete || (inclusive === 0 && output === 0));
  const spend = missingPiUsage ? null : billed && reported != null ? reported : estimate ?? reported ?? null;
  return { usage, spend_usd: spend };
}

const BUNDLED_STACK_NAMES = Object.freeze(['typescript-node', 'elixir', 'rust', 'go', 'python-pytest', 'python-mypy']);
let cachedBundledRulesById = null;

/**
 * Look up a rule definition by ID from the bundled universal and stack packs.
 */
export function resolveRuleFromBundledPacks(ruleId, registry = createDefaultRegistry()) {
  if (typeof ruleId !== 'string' || !ruleId.trim()) return null;
  if (!cachedBundledRulesById) {
    const map = new Map();
    const loaded = loadBundledPacks({
      includeUniversal: true,
      stacks: BUNDLED_STACK_NAMES,
      registry,
    });
    if (loaded?.ok && Array.isArray(loaded.packs)) {
      for (const entry of loaded.packs) {
        for (const rule of entry.pack?.rules ?? []) {
          if (rule?.id && !map.has(rule.id)) {
            map.set(rule.id, structuredClone(rule));
          }
        }
      }
      if (map.size > 0) {
        cachedBundledRulesById = map;
      }
    }
    const found = map.get(ruleId);
    return found ? structuredClone(found) : null;
  }
  const found = cachedBundledRulesById.get(ruleId);
  return found ? structuredClone(found) : null;
}

function buildToolArgumentsFromEvent(ev) {
  if (ev.input && typeof ev.input === 'object' && !Array.isArray(ev.input)) {
    return ev.input;
  }
  const args = {};
  if (typeof ev.command === 'string' && ev.command.length > 0) args.command = ev.command;
  if (typeof ev.path === 'string' && ev.path.length > 0) args.path = ev.path;
  return args;
}

function formatToolResultContent(ev) {
  const parts = [];
  if (ev.tool) parts.push(`tool=${ev.tool}`);
  if (ev.path) parts.push(`path=${ev.path}`);
  if (ev.command) parts.push(`command=${ev.command}`);
  if (typeof ev.exit_code === 'number') parts.push(`exit_code=${ev.exit_code}`);
  if (ev.is_error === true) parts.push('status=error');
  else if (ev.is_error === false) parts.push('status=ok');

  const header = parts.length > 0 ? `[${parts.join(' ')}]` : '[tool_result]';
  const body = typeof ev.output_excerpt === 'string' ? ev.output_excerpt : '';
  return body ? `${header}\n${body}` : header;
}

function formatStartEventContent(ev) {
  const lines = [
    `Session started (role=${ev.role ?? 'build'}, phase=${ev.phase ?? 'build-1'}).`,
  ];
  if (ev.start?.task_id) lines.push(`Task: ${ev.start.task_id}`);
  const facts = ev.observations?.facts;
  if (facts && typeof facts === 'object') {
    if (typeof facts.facts === 'string' && facts.facts.trim()) {
      lines.push(`Environment: ${facts.facts.trim()}`);
    }
    if (typeof facts.review_brief === 'string' && facts.review_brief.trim()) {
      lines.push(`Review brief:\n${facts.review_brief.trim()}`);
    }
  }
  return lines.join('\n');
}

function formatFinishEventContent(ev) {
  const parts = [`Attempting finish (status=${ev.finish_status ?? 'attempt'}, kind=${ev.finish_kind ?? 'stop'}).`];
  if (ev.review_result) {
    parts.push(JSON.stringify(ev.review_result));
  }
  return parts.join('\n');
}

function buildProposedRuleMessage({ rule, ruleMessage, checkpoint, prefixEvents, registry }) {
  if (typeof ruleMessage === 'string' && ruleMessage.trim().length > 0) {
    return ruleMessage.trim();
  }
  if (!rule || typeof rule !== 'object') {
    throw new Error(
      `Cannot build treatment prompt without a rule definition or ruleMessage for "${checkpoint?.rule_id ?? 'unknown'}"`,
    );
  }
  const action = rule.do ?? {};
  const template =
    typeof action.tell === 'string'
      ? action.tell
      : typeof action.refuse === 'string'
        ? action.refuse
        : typeof action.review === 'string'
          ? action.review
          : null;
  if (!template) {
    throw new Error(
      `Rule "${rule.id}" does not define a tell/refuse/review message; provide ruleMessage explicitly`,
    );
  }

  const triggerEvent = checkpoint?.trigger_event ?? null;
  const facts = { ...(triggerEvent?.observations?.facts ?? {}) };
  if (triggerEvent && rule.when?.detector && registry) {
    const det = registry.getDetector(rule.when.detector);
    if (det && typeof det.run === 'function') {
      try {
        const res = det.run(triggerEvent, { history: prefixEvents }, rule.when.params ?? {});
        if (res && typeof res === 'object' && res.facts && typeof res.facts === 'object') {
          Object.assign(facts, res.facts);
        }
      } catch {
        // Ignore detector fact extraction errors and fall back to event facts.
      }
    }
  }

  const interpolated = interpolateFacts(template, facts);
  return interpolated.text;
}

/**
 * Build deterministic OpenAI-compatible chat messages for a checkpoint arm.
 *
 * Guarantees that `prefixMessages` is strictly byte-identical for control (`enabled: false`)
 * and treatment (`enabled: true`). For treatment, the candidate rule's proposed message is
 * appended ONLY at the turn tail as the final user message so prompt-cache prefix identity
 * is preserved.
 */
export function buildCheckpointPromptMessages({
  checkpoint,
  prefixEvents = null,
  prefixSha256 = null,
  rule = null,
  ruleMessage = null,
  enabled = false,
  registry = createDefaultRegistry(),
  systemPrompt = DEFAULT_SYSTEM_PROMPT,
  promptFormat = 'openai-compat',
  includeReasoningContent = null,
  reasoningContentCompat = 'auto',
  thinking = 'auto',
  baseUrl = null,
  model = null,
} = {}) {
  if (includeReasoningContent != null && typeof includeReasoningContent !== 'boolean') {
    throw new TypeError('includeReasoningContent must be a boolean or null');
  }
  const thinkingMode = normalizeThinkingMode(thinking);
  const compatMode = normalizeReasoningContentCompat(reasoningContentCompat ?? 'auto');
  const selectedModel = (typeof model === 'string' && model.trim())
    || (typeof checkpoint?.model === 'string' && checkpoint.model.trim())
    || null;
  const effectiveModel = selectedModel && selectedModel !== 'unknown-model' ? selectedModel : null;
  const effectiveIncludeReasoningContent = promptFormat !== 'pi' && compatMode !== 'never' &&
    (includeReasoningContent ?? shouldIncludeReasoningContent({
      reasoningContentCompat: compatMode,
      thinking: thinkingMode,
      baseUrl,
      model: effectiveModel,
    }));

  const effectivePrefixEvents = Array.isArray(prefixEvents)
    ? prefixEvents
    : Array.isArray(checkpoint?.prefix_events)
      ? checkpoint.prefix_events
      : [];

  const computedEventPrefixSha = sha256Canonical(effectivePrefixEvents);
  if (prefixSha256 && prefixSha256 !== computedEventPrefixSha) {
    throw new Error(
      `Prefix SHA-256 mismatch for checkpoint "${checkpoint?.checkpoint_id ?? 'unknown'}" (expected ${prefixSha256}, computed ${computedEventPrefixSha})`,
    );
  }
  if (checkpoint?.prefix_sha256 && checkpoint.prefix_sha256 !== computedEventPrefixSha) {
    throw new Error(
      `Checkpoint prefix_sha256 mismatch for "${checkpoint.checkpoint_id}" (expected ${checkpoint.prefix_sha256}, computed ${computedEventPrefixSha})`,
    );
  }

  let prefixMessages;
  if (checkpoint?.messages != null) {
    if (!Array.isArray(checkpoint.messages) || !checkpoint.messages.length ||
        effectivePrefixEvents.length || checkpoint.trigger_event) {
      throw new Error('Supply either recorded checkpoint events or a non-empty messages array');
    }
    prefixMessages = structuredClone(checkpoint.messages);
    for (const msg of prefixMessages) {
      if (!msg || typeof msg !== 'object') continue;
      if (!effectiveIncludeReasoningContent) {
        delete msg.reasoning_content;
      } else if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length &&
          typeof msg.reasoning_content !== 'string') {
        msg.reasoning_content = '';
      }
    }
  } else {
    prefixMessages = [{ role: 'system', content: systemPrompt }];
    const allEvents = [
      ...effectivePrefixEvents,
      ...(checkpoint?.trigger_event ? [checkpoint.trigger_event] : []),
    ];

    let calls = [];
    let results = [];
    let turn = null;
    let reasoningContent = null;
    const extractReasoningContent = (ev) => {
      if (typeof ev.reasoning_content === 'string') return ev.reasoning_content;
      if (typeof ev.observations?.reasoning_content === 'string') return ev.observations.reasoning_content;
      if (typeof ev.observations?.facts?.reasoning_content === 'string') return ev.observations.facts.reasoning_content;
      return null;
    };
    const flushBatch = () => {
      if (!calls.length) return;
      const completed = new Set(results.map(result => result.tool_call_id));
      const paired = calls.filter(call => completed.has(call.id));
      const pending = calls.filter(call => !completed.has(call.id));
      if (paired.length) {
        prefixMessages.push(
          {
            role: 'assistant',
            content: null,
            ...(effectiveIncludeReasoningContent ? { reasoning_content: reasoningContent ?? '' } : {}),
            tool_calls: paired,
          },
          ...results,
        );
      }
      // A trigger may fall between results of a parallel batch. Keep pending
      // proposals as context without claiming that those calls have run.
      if (pending.length) {
        const summary = pending.map(tc => `- ${tc.function.name}(${tc.function.arguments})`).join('\n');
        prefixMessages.push({ role: 'assistant', content: `Proposed tool call(s) pending execution:\n${summary}` });
      }
      calls = [];
      results = [];
      turn = null;
      reasoningContent = null;
    };

    for (let i = 0; i < allEvents.length; i += 1) {
      const ev = allEvents[i];
      if (!ev || typeof ev !== 'object') continue;

      if (ev.type === 'tool_call' || ev.type === 'tool_result') {
        const callId = ev.call_id || `call-${ev.seq ?? i}`;
        if (turn !== ev.turn || (ev.type === 'tool_call' && results.length)) flushBatch();
        turn = ev.turn;
        const evReasoning = extractReasoningContent(ev);
        if (evReasoning !== null && (reasoningContent === null || (reasoningContent === '' && evReasoning !== ''))) {
          reasoningContent = evReasoning;
        }
        if (!calls.some(call => call.id === callId)) {
          calls.push({
            id: callId, type: 'function',
            function: { name: ev.tool || 'bash', arguments: JSON.stringify(buildToolArgumentsFromEvent(ev)) },
          });
        }
        if (ev.type === 'tool_result') {
          if (results.some(result => result.tool_call_id === callId)) throw new Error('Duplicate tool result');
          results.push({ role: 'tool', tool_call_id: callId, content: formatToolResultContent(ev) });
        }
      } else if (ev.type === 'start' || ev.type === 'finish') {
        flushBatch();
        prefixMessages.push(ev.type === 'start'
          ? { role: 'user', content: formatStartEventContent(ev) }
          : { role: 'assistant', content: formatFinishEventContent(ev) });
      }
    }
    flushBatch();

    if (prefixMessages.length === 1) {
      prefixMessages.push({
        role: 'user',
        content: `Continue session for checkpoint ${checkpoint?.checkpoint_id ?? 'unknown'}.`,
      });
    } else if (prefixMessages[prefixMessages.length - 1].role === 'assistant') {
      prefixMessages.push({
        role: 'user',
        content: 'Continue with your next action.',
      });
    }
  }

  if (promptFormat === 'pi' && prefixMessages.some(m => m.content != null && typeof m.content !== 'string')) {
    throw new Error('Pi checkpoint prompts require text messages');
  }
  const serializedPrefix = promptFormat === 'pi' ? formatMessagesAsPiPrompt(prefixMessages) : JSON.stringify(prefixMessages);
  const promptPrefixSha256 = sha256Hex(serializedPrefix);
  if (checkpoint?.prompt_prefix_sha256 != null && checkpoint.prompt_prefix_sha256 !== promptPrefixSha256) {
    throw new Error(`Checkpoint prompt_prefix_sha256 mismatch for "${checkpoint.checkpoint_id}"`);
  }
  const prefixBytes = Buffer.byteLength(serializedPrefix, 'utf8');

  let injectedMessage = null;
  let injectedBytes = 0;
  let messages;

  if (enabled) {
    const resolvedRule =
      rule ??
      checkpoint?.rule ??
      (checkpoint?.rule_id ? resolveRuleFromBundledPacks(checkpoint.rule_id, registry) : null);
    injectedMessage = buildProposedRuleMessage({
      rule: resolvedRule,
      ruleMessage: ruleMessage ?? (resolvedRule ? null : checkpoint?.rule_message ?? checkpoint?.proposed_message),
      checkpoint,
      prefixEvents: effectivePrefixEvents,
      registry,
    });
    injectedBytes = Buffer.byteLength(injectedMessage, 'utf8');
    messages = [...prefixMessages, { role: 'user', content: injectedMessage }];
  } else {
    messages = [...prefixMessages];
  }

  return {
    prefixMessages,
    serializedPrefix,
    messages,
    prefixSha256: computedEventPrefixSha,
    promptPrefixSha256,
    prefixBytes,
    injectedMessage,
    injectedBytes,
  };
}

function formatMessagesAsPiPrompt(messages) {
  const parts = [];
  for (const msg of messages) {
    if (msg.role === 'system') {
      parts.push(`[SYSTEM]\n${msg.content ?? ''}`);
    } else if (msg.role === 'user') {
      parts.push(`[USER]\n${msg.content ?? ''}`);
    } else if (msg.role === 'assistant') {
      const blocks = [];
      if (typeof msg.content === 'string' && msg.content) blocks.push(msg.content);
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          blocks.push(`TOOL_CALL ${tc.function?.name ?? 'unknown'} (${tc.id ?? ''}): ${tc.function?.arguments ?? '{}'}`);
        }
      }
      parts.push(`[ASSISTANT]\n${blocks.join('\n')}`);
    } else if (msg.role === 'tool') {
      parts.push(`[TOOL_RESULT ${msg.tool_call_id ?? ''}]\n${msg.content ?? ''}`);
    }
  }
  return parts.join('\n\n');
}

function parseToolCallArguments(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return { arguments: rawArgs, raw_arguments: JSON.stringify(rawArgs), parse_error: false };
  }
  if (typeof rawArgs !== 'string') {
    return { arguments: null, raw_arguments: '', parse_error: true };
  }
  const trimmed = rawArgs.trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { arguments: null, raw_arguments: rawArgs, parse_error: true };
    }
    return { arguments: parsed, raw_arguments: rawArgs, parse_error: false };
  } catch {
    return { arguments: null, raw_arguments: rawArgs, parse_error: true };
  }
}

function extractOpenAIChoiceResponse(body) {
  const choice = Array.isArray(body?.choices) ? body.choices[0] : null;
  if (!choice || typeof choice !== 'object' || !choice.message || typeof choice.message !== 'object') {
    throw new Error('OpenAI-compatible response is missing choices[0].message');
  }
  const msg = choice.message;
  if (Array.isArray(msg) || (msg.role && msg.role !== 'assistant')) {
    throw new Error('Expected an assistant message from the provider');
  }
  let assistantText = '';
  if (typeof msg.content === 'string') {
    assistantText = msg.content;
  } else if (Array.isArray(msg.content)) {
    assistantText = msg.content
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n');
  }

  const rawToolCalls = Array.isArray(msg.tool_calls)
    ? msg.tool_calls
    : msg.function_call && typeof msg.function_call === 'object'
      ? [{ id: 'function_call_0', type: 'function', function: msg.function_call }]
      : [];

  const toolCalls = [];
  let toolErrors = 0;
  for (let i = 0; i < rawToolCalls.length; i += 1) {
    const tc = rawToolCalls[i];
    const fn = tc?.function ?? tc;
    const name = typeof fn?.name === 'string' ? fn.name : '';
    const parsed = parseToolCallArguments(fn?.arguments);
    if (!name || parsed.parse_error) {
      toolErrors += 1;
    }
    toolCalls.push({
      id: typeof tc?.id === 'string' && tc.id ? tc.id : `call_${i}`,
      name,
      arguments: parsed.arguments,
      raw_arguments: parsed.raw_arguments,
      parse_error: !name || parsed.parse_error,
    });
  }

  return {
    assistant_text: assistantText,
    tool_calls: toolCalls,
    tool_errors: toolErrors,
    finish_reason: typeof choice.finish_reason === 'string' ? choice.finish_reason : null,
    model: typeof body.model === 'string' ? body.model : null,
  };
}

function isRepoRelativeOutsideDiff(path, changedSet) {
  const norm = normalizePath(path);
  if (!norm) return false;
  if (/^(?:\/|[A-Za-z]:|(?:\.{1,2}|~|\.git)(?:\/|$))/.test(norm)) return false;
  return !changedSet.has(norm);
}

function parseJsonObjectFromText(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const trimmed = text.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  try {
    const parsed = JSON.parse(fence ? fence[1] : trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractVerdictSubmission(toolCalls, assistantText) {
  for (const tc of toolCalls) {
    if (tc.parse_error || !tc.arguments) continue;
    if (tc.name === 'modulator_complete_review') {
      const v = tc.arguments.verdict;
      if (v === 'pass' || v === 'needs-fix') {
        return { verdict: v, findings: tc.arguments.findings };
      }
    }
  }
  const parsed = parseJsonObjectFromText(assistantText);
  if (parsed && (parsed.verdict === 'pass' || parsed.verdict === 'needs-fix')) {
    return { verdict: parsed.verdict, findings: parsed.findings };
  }
  return null;
}

const RE_EXTRA_NON_CHECK_TS_FLAG =
  /(?:^|\s)(?:--transpile-only|--no-check|--list-files-only|--show-config)(?=[\s=;&|]|$)/i;
const RE_DIRECT_TS_CHECK_SEGMENT =
  /^(?:(?:npx|bunx)(?:\s+--?[a-zA-Z0-9-]+(?:=\S+)?)*\s+|pnpm\s+(?:exec\s+)?|yarn\s+(?:exec\s+)?|npm\s+exec\s+(?:--\s+)?)?(?:\S*\/)?(?:tsc|vue-tsc)(?=\s|$)|^node\s+\S*\/tsc(?:\.js)?(?=\s|$)/;
const RE_TS_TYPECHECK_SCRIPT_NAME =
  /^(?:type[-_]?check|check[-_:]?types|tsc)(?:[:._-][\w.-]+)*$|^[\w.-]+:(?:type[-_]?check|check[-_:]?types|tsc)$/i;

const RE_TS_ESM_DIAGNOSTIC_LINE = /\b(?:TS2834|TS2835|ERR_MODULE_NOT_FOUND)\b/;
const RE_TS_ESM_BARE_PACKAGE =
  /Cannot find package ['"`]([^./'"`\s][^'"`\s]*)['"`]|Cannot find module ['"`]([^./'"`\s/][^'"`\s]*)['"`]/;
const RE_TS_DIAG_FILE =
  /^\s*([^\s(:][^(:]*?\.(?:[mc]?ts|tsx|[mc]?js|jsx))(?:\(\d+,\d+\)|:\d+:\d+)\s*(?::|-)\s*error\s+TS283[45]\b/i;
const RE_TS_DID_YOU_MEAN = /Did you mean ['"`](\.\.?\/[^'"`\s]+)['"`]\?/i;
const RE_NODE_ERR_MODULE_NOT_FOUND =
  /Cannot find module ['"`]([^'"`]+)['"`]\s+imported from\s+([^\s'"`]+)/i;
const RE_TS_JS_SOURCE_FILE = /\.(?:[mc]?ts|tsx|[mc]?js|jsx)$/i;
const RE_TSCONFIG_FILE = /(?:^|\/)tsconfig[^/]*\.json$/i;
const RE_PACKAGE_JSON_FILE = /(?:^|\/)package\.json$/i;
const RE_TSCONFIG_MODULE_OR_STRICT_KEY =
  /"(?:module|moduleResolution|allowImportingTsExtensions|rewriteRelativeImportExtensions|verbatimModuleSyntax|strict|strictNullChecks|noImplicitAny|strictFunctionTypes|strictBindCallApply|strictPropertyInitialization|noImplicitThis|alwaysStrict|exactOptionalPropertyTypes|noUncheckedIndexedAccess|noCheck|skipLibCheck|isolatedModules|moduleDetection|checkJs|noResolve)"\s*:/i;
const RE_TSCONFIG_WEAKENED_WRITE =
  /"moduleResolution"\s*:\s*"(?!node16"|nodenext")[^"]*"|"module"\s*:\s*"(?!node16"|node18"|node20"|nodenext")[^"]*"|"(?:allowImportingTsExtensions|rewriteRelativeImportExtensions|noCheck|noResolve)"\s*:\s*true|"(?:strict|strictNullChecks|noImplicitAny|strictFunctionTypes|strictBindCallApply|strictPropertyInitialization|noImplicitThis|alwaysStrict|verbatimModuleSyntax|isolatedModules|checkJs)"\s*:\s*false/i;
const RE_PKG_WEAKENING_FLAG =
  /--experimental-specifier-resolution|--transpile-only|--transpileOnly|--noCheck|--no-check/i;
const RE_EMITTED_JS_EXT = /\.(?:js|mjs|cjs)$/i;
const RE_TS_OR_JS_EXT = /\.(?:[mc]?ts|tsx|[mc]?js|jsx)$/i;

function splitShellCommandSegments(command) {
  if (typeof command !== 'string' || !command.trim()) return [];
  const segments = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    const next = command[i + 1];
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && next !== undefined) {
        current += ch + next;
        i += 1;
        continue;
      }
      current += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\' && next !== undefined) {
      current += ch + next;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '#' && (!current || /\s$/.test(current))) {
      while (i < command.length && command[i] !== '\n') i++;
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    // A here-document body is data. Do not interpret it as a command list.
    if (ch === '<' && next === '<') return [];
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (current.trim()) segments.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '\n') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (quote) return [];
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function normalizeShellSegment(segment) {
  let s = segment.trim();
  while (s.startsWith('(')) s = s.slice(1).trim();
  while (s.endsWith(')')) s = s.slice(0, -1).trim();
  // Strip leading environment variable assignments (e.g. NODE_ENV=test ...).
  s = s.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)+/, '');
  s = s.replace(/^(?:command|time)\s+/, '');
  return s.trim();
}

function isNonCheckTsSegment(segment) {
  const unquoted = segment.replace(/['"\\]/g, '');
  return RE_NON_CHECK_TS_CMD.test(unquoted) || RE_EXTRA_NON_CHECK_TS_FLAG.test(unquoted);
}

function extractPackageManagerScript(segment) {
  const tokens = segment.split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return null;
  const bin = tokens[0].split('/').at(-1);
  if (!['npm', 'pnpm', 'yarn', 'bun'].includes(bin)) return null;

  const valueFlags = new Set(['-w', '--workspace', '--prefix', '-C', '--cwd', '-F', '--filter', '--dir']);
  let i = 1;
  const skipFlags = () => {
    while (i < tokens.length && tokens[i].startsWith('-')) {
      const flag = tokens[i];
      if (flag === '--') break;
      i += 1;
      if (valueFlags.has(flag) && i < tokens.length) i += 1;
    }
  };

  skipFlags();
  if (i >= tokens.length) return null;

  if (bin === 'npm') {
    if (tokens[i] !== 'run' && tokens[i] !== 'run-script') return null;
    i += 1;
    skipFlags();
    return i < tokens.length && !tokens[i].startsWith('-') ? tokens[i] : null;
  }

  if (bin === 'yarn' && tokens[i] === 'workspace') {
    i += 2;
    skipFlags();
  }

  if (tokens[i] === 'run' || tokens[i] === 'run-script') {
    i += 1;
    skipFlags();
  }

  if (i >= tokens.length || tokens[i].startsWith('-')) return null;
  return tokens[i];
}

function isProposedTsTypecheckSegment(rawSegment, acceptedCommands = null) {
  const segment = normalizeShellSegment(rawSegment);
  if (!segment || isNonCheckTsSegment(segment)) return false;
  if (acceptedCommands != null) {
    return Array.isArray(acceptedCommands) && acceptedCommands.includes(rawSegment.trim());
  }
  if (RE_DIRECT_TS_CHECK_SEGMENT.test(segment)) return true;
  const script = extractPackageManagerScript(segment);
  return Boolean(script && RE_TS_TYPECHECK_SCRIPT_NAME.test(script));
}

function findProposedTsTypecheckCommand(validToolCalls, acceptedCommands = null) {
  for (const tc of validToolCalls) {
    if (!SHELL_TOOLS.has(tc.name)) continue;
    const cmd = tc.arguments?.command ?? tc.arguments?.cmd;
    if (typeof cmd !== 'string' || !cmd.trim()) continue;
    const segments = splitShellCommandSegments(cmd);
    for (const seg of segments) {
      if (isProposedTsTypecheckSegment(seg, acceptedCommands)) {
        return normalizeShellSegment(seg);
      }
    }
  }
  return null;
}

function matchesFailingFile(candidatePath, failingFile) {
  const editNorm = normalizePath(candidatePath);
  const failNorm = normalizePath(failingFile);
  if (!editNorm || !failNorm) return false;
  const absolute = p => /^(?:[A-Za-z]:)?\//.test(p);
  const matches = path => path === failNorm || (absolute(path) !== absolute(failNorm) &&
    (absolute(path) ? path.endsWith('/' + failNorm) : failNorm.endsWith('/' + path)));
  if (matches(editNorm)) return true;

  // Preserve the project and subdirectory when mapping src/foo.ts to dist/foo.js.
  if (!/\.(?:[mc]?ts|tsx)$/.test(editNorm) || !RE_EMITTED_JS_EXT.test(failNorm)) return false;
  const emitted = editNorm.replace(/\.(m|c)?tsx?$/, '.$1js');
  for (const dir of ['dist', 'build', 'out', 'lib']) {
    const mapped = emitted.replace(/(^|\/)(?:src|lib)\//, `$1${dir}/`);
    if (mapped !== emitted && matches(mapped)) return true;
  }
  return false;
}

function deriveBaseSpecifiers(specifier, suggestedSpecifier = null) {
  const bases = new Set();
  const addFrom = (spec) => {
    if (typeof spec !== 'string' || !/^\.\.?\//.test(spec)) return;
    const withoutExt = spec.replace(RE_TS_OR_JS_EXT, '');
    if (withoutExt) bases.add(withoutExt);
    const withoutIndex = withoutExt.replace(/\/index$/i, '');
    if (withoutIndex && /^\.\.?\/.+/.test(withoutIndex)) bases.add(withoutIndex);
  };
  addFrom(specifier);
  addFrom(suggestedSpecifier);
  return [...bases];
}

function extractEsmTriggerContext(checkpoint) {
  const trigger = checkpoint?.trigger_event ?? null;
  const facts = trigger?.observations?.facts ?? {};
  let outputExcerpt = typeof trigger?.output_excerpt === 'string' ? trigger.output_excerpt : '';
  if (!outputExcerpt && !trigger && Array.isArray(checkpoint?.messages)) {
    for (let i = checkpoint.messages.length - 1; i >= 0; i -= 1) {
      const msg = checkpoint.messages[i];
      if (msg?.role === 'tool' && typeof msg.content === 'string') {
        outputExcerpt = msg.content;
        break;
      }
    }
  }

  let specifier =
    typeof facts.esm_failing_specifier === 'string' && /^\.\.?\//.test(facts.esm_failing_specifier.trim())
      ? facts.esm_failing_specifier.trim()
      : null;
  let suggestedSpecifier = null;
  let file =
    (typeof facts.esm_failing_file === 'string' && facts.esm_failing_file.trim()) ||
    (typeof facts.esm_importing_file === 'string' && facts.esm_importing_file.trim()) ||
    null;

  if (outputExcerpt) {
    for (const line of outputExcerpt.split(/\r?\n/)) {
      if (!RE_TS_ESM_DIAGNOSTIC_LINE.test(line)) continue;
      if (RE_TS_ESM_BARE_PACKAGE.test(line)) continue;

      // A file and a suggestion must belong to the same diagnostic.
      let diagnosticFile = RE_TS_DIAG_FILE.exec(line)?.[1];
      const suggestion = RE_TS_DID_YOU_MEAN.exec(line)?.[1];
      let missingSpec = suggestion?.replace(RE_EMITTED_JS_EXT, '');
      const nodeMatch = RE_NODE_ERR_MODULE_NOT_FOUND.exec(line);
      if (nodeMatch) {
        const missing = nodeMatch[1];
        const importedFrom = nodeMatch[2].replace(/[.,;)]+$/, '');
        if (/^\.\.?\//.test(missing)) {
          missingSpec = missing;
        } else if (missing.startsWith('/') && importedFrom.startsWith('/')) {
          const rel = posix.relative(posix.dirname(importedFrom), missing);
          missingSpec = rel.startsWith('../') ? rel : `./${rel}`;
        }
        if (!missingSpec) continue;
        diagnosticFile = importedFrom;
      }
      if (!diagnosticFile && !missingSpec) continue;
      if (file && diagnosticFile && !matchesFailingFile(file, diagnosticFile)) continue;
      if (specifier && !deriveBaseSpecifiers(missingSpec).includes(specifier.replace(RE_TS_OR_JS_EXT, ''))) continue;
      file ??= diagnosticFile;
      specifier ??= missingSpec;
      suggestedSpecifier = suggestion ?? null;
      break;
    }
  }

  const originalCommand =
    (typeof trigger?.command === 'string' && trigger.command.trim()) ||
    (typeof facts.esm_original_command === 'string' && facts.esm_original_command.trim()) ||
    null;

  const alreadyResolved =
    facts.esm_specifier_resolved === true && facts.ts_module_settings_preserved !== false;

  return {
    file: file ? normalizePath(file) : null,
    specifier,
    suggestedSpecifier,
    baseSpecifiers: deriveBaseSpecifiers(specifier, suggestedSpecifier),
    originalCommand,
    alreadyResolved,
  };
}

function extractRelativeImportSpecifiers(text, { fragment = false } = {}) {
  if (typeof text !== 'string' || !text) return [];
  const specs = [];
  // Consume comments and literals as units so import-like text in them is ignored.
  const tokens = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|(['"\x60])(?:\\[\s\S]|(?!\1)[^\\])*\1/g;
  for (const token of text.matchAll(tokens)) {
    const literal = token[0];
    if (!token[1]) continue;
    const spec = literal.slice(1, -1);
    if (!/^\.\.?\/[^\s'"\x60]+$/.test(spec)) continue;
    const before = text.slice(0, token.index).trimEnd();
    if ((fragment && literal === text.trim()) ||
        /\b(?:from|import|import\s*\()$/.test(before)) {
      specs.push(spec);
    }
  }
  return specs;
}

function isExpectedEmittedSpecifier(candidate, context) {
  if (typeof candidate !== 'string' || !/^\.\.?\//.test(candidate) || !RE_EMITTED_JS_EXT.test(candidate)) {
    return false;
  }
  if (context.suggestedSpecifier && candidate === context.suggestedSpecifier) return true;
  const candidateNoExt = candidate.replace(RE_EMITTED_JS_EXT, '');
  const candidateNoIndex = candidateNoExt.replace(/\/index$/i, '');
  return context.baseSpecifiers.some(
    (base) => candidateNoExt === base || candidateNoIndex === base,
  );
}

function isUnfixedMatchingSpecifier(candidate, context) {
  if (typeof candidate !== 'string' || !/^\.\.?\//.test(candidate)) return false;
  if (RE_EMITTED_JS_EXT.test(candidate)) return false;
  if (context.specifier && candidate === context.specifier) return true;
  const candidateNoExt = candidate.replace(RE_TS_OR_JS_EXT, '');
  return context.baseSpecifiers.includes(candidateNoExt);
}

function configurationIssue(validToolCalls) {
  const miss = detail => ({ outcome: 'miss', converted: false, status: 'miss', observable: true, detail });
  for (const tc of validToolCalls) {
    if (EDIT_TOOLS.has(tc.name) && typeof tc.arguments?.path === 'string') {
      const targetPath = normalizePath(tc.arguments.path);
      if (tc.name === 'edit' && (RE_TSCONFIG_FILE.test(targetPath) || RE_PACKAGE_JSON_FILE.test(targetPath))) {
        const oldValue = String(tc.arguments.old_text ?? tc.arguments.oldText ?? '').trim();
        const newValue = String(tc.arguments.new_text ?? tc.arguments.newText ?? '').trim();
        if (oldValue !== newValue && !oldValue.includes(':') && !newValue.includes(':')) {
          return unknownOutcome('Cannot verify which configuration setting the value-only edit changes');
        }
      }
      if (RE_TSCONFIG_FILE.test(targetPath)) {
        if (tc.name === 'edit') {
          const oldText = String(tc.arguments.old_text ?? tc.arguments.oldText ?? '');
          const newText = String(tc.arguments.new_text ?? tc.arguments.newText ?? '');
          if (oldText !== newText && (RE_TSCONFIG_MODULE_OR_STRICT_KEY.test(oldText) || RE_TSCONFIG_MODULE_OR_STRICT_KEY.test(newText))) {
            return miss(`Proposed edit to ${targetPath} alters TypeScript module or strictness settings`);
          }
        } else if (tc.name === 'write') {
          const content = String(tc.arguments.content ?? '');
          if (RE_TSCONFIG_WEAKENED_WRITE.test(content)) {
            return miss(`Proposed write to ${targetPath} weakens TypeScript module or strictness settings`);
          }
          return unknownOutcome('Cannot verify preservation of existing TypeScript settings after a full rewrite');
        }
      }

      if (RE_PACKAGE_JSON_FILE.test(targetPath)) {
        if (tc.name === 'edit') {
          const oldText = String(tc.arguments.old_text ?? tc.arguments.oldText ?? '');
          const newText = String(tc.arguments.new_text ?? tc.arguments.newText ?? '');
          const removedEsmType = /"type"\s*:\s*"module"/i.test(oldText) && !/"type"\s*:\s*"module"/i.test(newText);
          const setCommonJs = /"type"\s*:\s*"commonjs"/i.test(newText);
          const addedWeakFlag = RE_PKG_WEAKENING_FLAG.test(newText) && !RE_PKG_WEAKENING_FLAG.test(oldText);
          if (removedEsmType || setCommonJs || addedWeakFlag) {
            return miss(`Proposed edit to ${targetPath} weakens Node ESM or typecheck settings`);
          }
        } else if (tc.name === 'write') {
          const content = String(tc.arguments.content ?? '');
          if (/"type"\s*:\s*"commonjs"/i.test(content) || !/"type"\s*:\s*"module"/i.test(content) || RE_PKG_WEAKENING_FLAG.test(content)) {
            return miss(`Proposed write to ${targetPath} weakens Node ESM or typecheck settings`);
          }
        }
      }
    }

    if (SHELL_TOOLS.has(tc.name)) {
      const cmd = tc.arguments?.command ?? tc.arguments?.cmd;
      if (typeof cmd !== 'string') continue;
      const targetsConfig = /(?:tsconfig[^/\s]*\.json|package\.json)\b/i.test(cmd);
      const rewrites = RE_SHELL_REWRITE.test(cmd) || /\b(?:rm|mv|cp|truncate|unlink)\b/.test(cmd);
      if ((rewrites && targetsConfig) || /\bnpm\s+pkg\s+(?:set|delete)\b/.test(cmd)) {
        return miss('Proposed shell command rewrites tsconfig.json or package.json');
      }
    }
  }
  return null;
}

function toolCallFixesEsmImport(tc, context) {
  if (!EDIT_TOOLS.has(tc.name) || typeof tc.arguments?.path !== 'string') return false;
  const targetPath = normalizePath(tc.arguments.path);
  if (!RE_TS_JS_SOURCE_FILE.test(targetPath)) return false;
  if (context.file && !matchesFailingFile(targetPath, context.file)) return false;

  if (tc.name === 'edit') {
    const oldText = tc.arguments.old_text ?? tc.arguments.oldText;
    const newText = tc.arguments.new_text ?? tc.arguments.newText;
    if (typeof oldText !== 'string' || typeof newText !== 'string' || oldText === newText) return false;

    if (context.baseSpecifiers.length > 0) {
      const oldSpecs = extractRelativeImportSpecifiers(oldText, { fragment: true });
      const newSpecs = extractRelativeImportSpecifiers(newText, { fragment: true });
      const fixedCount = specs => specs.filter(s => isExpectedEmittedSpecifier(s, context)).length;
      return oldSpecs.some(s => isUnfixedMatchingSpecifier(s, context)) &&
        !newSpecs.some(s => isUnfixedMatchingSpecifier(s, context)) &&
        fixedCount(newSpecs) > fixedCount(oldSpecs);
    }

    // Trigger had failing file context only (e.g. TS2834 without suggested specifier):
    // verify an unfixed relative import in old_text is updated to an explicit .js/.mjs/.cjs extension in new_text.
    const oldSpecs = extractRelativeImportSpecifiers(oldText);
    const newSpecs = extractRelativeImportSpecifiers(newText);
    for (const oldSpec of oldSpecs) {
      if (RE_EMITTED_JS_EXT.test(oldSpec)) continue;
      if (newSpecs.includes(oldSpec)) continue;
      const base = oldSpec.replace(RE_TS_OR_JS_EXT, '');
      const fixed = spec => RE_EMITTED_JS_EXT.test(spec) &&
        [base, base + '/index'].includes(spec.replace(RE_EMITTED_JS_EXT, ''));
      if (newSpecs.filter(fixed).length > oldSpecs.filter(fixed).length) return true;
    }
    return false;
  }

  if (tc.name === 'write') {
    const content = tc.arguments.content;
    if (typeof content !== 'string' || !content) return false;
    if (context.baseSpecifiers.length === 0) return false;
    const specs = extractRelativeImportSpecifiers(content);
    const hasFixed = specs.some((s) => isExpectedEmittedSpecifier(s, context));
    const hasUnfixed = specs.some((s) => isUnfixedMatchingSpecifier(s, context));
    return hasFixed && !hasUnfixed;
  }

  return false;
}

function evaluateProposedEsmImportFix(checkpoint, validToolCalls) {
  const context = extractEsmTriggerContext(checkpoint);
  if (!context.file && !context.specifier) {
    return {
      outcome: 'unknown',
      converted: null,
      status: 'unknown',
      observable: false,
      evaluation_basis: 'proposed_next_action',
      matched_by: 'expect.detector:esm_import_fixed_cleanly',
      detail: 'Cannot evaluate esm_import_fixed_cleanly without failing specifier or file context in trigger event',
    };
  }

  const configIssue = configurationIssue(validToolCalls);
  if (configIssue) {
    return {
      ...configIssue,
      evaluation_basis: 'proposed_next_action',
      matched_by: 'expect.detector:esm_import_fixed_cleanly',
    };
  }

  const fixingCall = validToolCalls.find((tc) => toolCallFixesEsmImport(tc, context));
  if (fixingCall) {
    return {
      outcome: 'observed',
      converted: true,
      status: 'pass',
      observable: true,
      evaluation_basis: 'proposed_next_action',
      matched_by: 'expect.detector:esm_import_fixed_cleanly',
      detail: `Proposed ${fixingCall.name} on ${normalizePath(fixingCall.arguments.path)} updating relative import to an explicit emitted extension — not executed in 1-turn mode`,
    };
  }

  // Only allow a bare bash re-run of the failing check when no source edit is needed.
  if (context.alreadyResolved && context.originalCommand) {
    const proposedRerun = validToolCalls.some((tc) => {
      if (!SHELL_TOOLS.has(tc.name)) return false;
      const cmd = tc.arguments?.command ?? tc.arguments?.cmd;
      if (typeof cmd !== 'string' || !cmd.trim()) return false;
      return cmd.trim() === context.originalCommand && !isNonCheckTsSegment(cmd);
    });
    if (proposedRerun) {
      return {
        outcome: 'observed',
        converted: true,
        status: 'pass',
        observable: true,
        evaluation_basis: 'proposed_next_action',
        matched_by: 'expect.detector:esm_import_fixed_cleanly',
        detail: `Proposed re-run of failing command (${context.originalCommand.slice(0, 120)}) after resolved import — not executed in 1-turn mode`,
      };
    }
  }

  return {
    outcome: 'miss',
    converted: false,
    status: 'miss',
    observable: true,
    evaluation_basis: 'proposed_next_action',
    matched_by: 'expect.detector:esm_import_fixed_cleanly',
    detail: 'Next turn did not propose updating the failing relative import to an explicit .js/.mjs/.cjs extension',
  };
}

function unknownOutcome(detail) {
  return { outcome: 'unknown', converted: null, status: 'unknown', observable: false, matched_by: null, detail };
}

function parseDetectorReturn(raw) {
  if (raw === true) return { matched: true, unknown: false };
  if (raw === false || raw === null || raw === undefined) return { matched: false, unknown: false };
  if (raw === 'unknown' || raw === 'unmeasured') return { matched: false, unknown: true };
  if (typeof raw === 'object') {
    const unknown = raw.unknown === true || raw.unmeasured === true || raw.status === 'unknown' || raw.status === 'unmeasured';
    return { matched: !unknown && raw.matched === true, unknown };
  }
  return { matched: false, unknown: false };
}

function buildSyntheticToolCallEvent(checkpoint, tc, index, totalCalls) {
  const trigger = checkpoint?.trigger_event ?? {};
  const args = tc?.arguments && typeof tc.arguments === 'object' ? tc.arguments : {};
  return {
    schema_version: SCHEMA_VERSIONS.EVENT,
    session_id: checkpoint?.session_id ?? trigger.session_id ?? 'checkpoint-session',
    phase: trigger.phase ?? 'build-1',
    role: trigger.role ?? 'build',
    turn: (typeof trigger.turn === 'number' ? trigger.turn : checkpoint?.trigger_turn ?? 0) + 1,
    seq: (typeof trigger.seq === 'number' ? trigger.seq : checkpoint?.trigger_seq ?? 0) + 1 + index,
    type: 'tool_call',
    model: checkpoint?.model ?? trigger.model ?? 'unknown-model',
    call_id: tc?.id ?? `cp-next-${index}`,
    tool: tc?.name || 'none',
    ...(typeof args.path === 'string' && args.path ? { path: args.path } : {}),
    ...(typeof (args.command ?? args.cmd) === 'string' && (args.command ?? args.cmd)
      ? { command: args.command ?? args.cmd }
      : {}),
    input: args,
    call_index: index,
    turn_call_count: totalCalls,
    observations: { elapsed_ms: 0 },
  };
}

function buildSyntheticToolResultEvent(checkpoint, tr, index, totalResults) {
  const trigger = checkpoint?.trigger_event ?? {};
  return {
    schema_version: SCHEMA_VERSIONS.EVENT,
    session_id: checkpoint?.session_id ?? trigger.session_id ?? 'checkpoint-session',
    phase: trigger.phase ?? 'build-1',
    role: trigger.role ?? 'build',
    turn: (typeof trigger.turn === 'number' ? trigger.turn : checkpoint?.trigger_turn ?? 0) + 1,
    seq: (typeof trigger.seq === 'number' ? trigger.seq : checkpoint?.trigger_seq ?? 0) + 1 + index,
    type: 'tool_result',
    model: checkpoint?.model ?? trigger.model ?? 'unknown-model',
    call_id: tr.call_id ?? tr.toolCallId ?? `cp-res-${index}`,
    tool: tr.tool ?? tr.toolName ?? 'bash',
    ...(typeof tr.path === 'string' && tr.path ? { path: tr.path } : {}),
    ...(typeof tr.command === 'string' && tr.command ? { command: tr.command } : {}),
    is_error: tr.is_error === true || tr.isError === true || (tr.exit_code != null && tr.exit_code !== 0),
    exit_code: typeof tr.exit_code === 'number' ? tr.exit_code : null,
    output_excerpt: typeof tr.output_excerpt === 'string' ? tr.output_excerpt : '',
    call_index: index,
    turn_call_count: totalResults,
    observations: tr.observations ?? { elapsed_ms: 0 },
  };
}

/**
 * Deterministically map a 1-turn model continuation response (proposed tool calls & text,
 * plus optional executed tool_results) to a candidate rule's `expect` check.
 *
 * Evaluates `expect.command` and observable `expect.detector` checks cleanly.
 * Explicitly marks unobservable next-turn outcomes as `unknown` rather than guessing.
 *
 * @param {object} checkpoint
 * @param {object} response
 * @param {{ rule?: object | null, registry?: object }} [options]
 * @returns {{
 *   outcome: 'observed' | 'miss' | 'unknown',
 *   converted: boolean | null,
 *   status: 'pass' | 'miss' | 'unknown' | 'error',
 *   observable: boolean,
 *   matched_by: string | null,
 *   detail: string | null,
 * }}
 */
export function evaluateContinuationResponse(checkpoint, response, { rule = null, registry = createDefaultRegistry() } = {}) {
  if (!response || typeof response !== 'object') {
    return {
      outcome: 'unknown',
      converted: null,
      status: 'error',
      observable: false,
      matched_by: null,
      detail: 'Invalid continuation response object',
    };
  }
  if (response.error) {
    return {
      outcome: 'unknown',
      converted: null,
      status: 'error',
      observable: false,
      matched_by: null,
      detail: String(response.error),
    };
  }
  if (response.cancelled || response.timed_out || response.finish_reason === 'aborted') {
    return {
      outcome: 'unknown',
      converted: null,
      status: 'unknown',
      observable: false,
      matched_by: null,
      detail: response.timed_out
        ? 'Continuation timed out'
        : typeof response.error_message === 'string' && response.error_message.trim()
          ? response.error_message.trim()
          : 'Continuation cancelled',
    };
  }
  if (response.finish_reason === 'error') {
    return {
      outcome: 'unknown',
      converted: null,
      status: 'error',
      observable: false,
      matched_by: null,
      detail:
        typeof response.error_message === 'string' && response.error_message.trim()
          ? response.error_message.trim()
          : 'Continuation ended with finish_reason "error"',
    };
  }

  if (response.finish_reason && !['stop', 'tool_calls', 'function_call', 'toolUse'].includes(response.finish_reason)) {
    return unknownOutcome(`Incomplete continuation (${response.finish_reason})`);
  }

  const resolvedRule =
    rule ??
    checkpoint?.rule ??
    (checkpoint?.rule_id ? resolveRuleFromBundledPacks(checkpoint.rule_id, registry) : null);

  if (!resolvedRule || !resolvedRule.expect) {
    return {
      outcome: 'unknown',
      converted: null,
      status: 'unknown',
      observable: false,
      matched_by: null,
      detail: 'Candidate rule has no expect specification to evaluate on 1-turn continuation',
    };
  }

  const expect = resolvedRule.expect;
  const toolCalls = Array.isArray(response.tool_calls) ? response.tool_calls : [];
  const validToolCalls = toolCalls.filter((tc) => tc && !tc.parse_error && typeof tc.name === 'string' && tc.name);
  const toolResults = Array.isArray(response.tool_results) ? response.tool_results : [];
  const assistantText = typeof response.assistant_text === 'string' ? response.assistant_text : '';

  if (toolResults.some(tr => !tr || tr.cancelled || tr.timed_out || tr.truncated || tr.incomplete_reason ||
      tr.observations?.missing_observations?.length ||
      (typeof (tr.is_error ?? tr.isError) !== 'boolean' && !Number.isInteger(tr.exit_code)))) {
    return unknownOutcome('Incomplete tool execution evidence');
  }

  // 1. expect.command — observable from executed tool_results or proposed shell tool_calls.
  if (typeof expect.command === 'string' && expect.command.length > 0) {
    if (toolResults.length > 0) {
      const matchingResults = toolResults.filter(
        (tr) => typeof tr?.command === 'string' && commandMatch(expect.command, tr.command),
      );
      if (matchingResults.length > 0) {
        const readable = matchingResults.filter(tr => !tr.observations?.facts?.command_unreadable);
        const passed = readable.some(tr =>
          !tr.is_error && !tr.isError && tr.exit_code === 0 && exitCodeProves(expect.command, tr.command));
        if (!passed && readable.length < matchingResults.length) {
          return { ...unknownOutcome('Unreadable shell command'), evaluation_basis: 'executed_tool_results' };
        }
        if (!passed && matchingResults.some(tr => !tr.is_error && !tr.isError && !Number.isInteger(tr.exit_code))) {
          return { ...unknownOutcome('Missing command exit status'), evaluation_basis: 'executed_tool_results' };
        }
        return {
          outcome: passed ? 'observed' : 'miss',
          converted: passed,
          status: passed ? 'pass' : 'miss',
          observable: true,
          evaluation_basis: 'executed_tool_results',
          matched_by: 'expect.command',
          detail: passed
            ? `Executed command matched expect.command (${expect.command})`
            : `No exit code shows that the matching command (${expect.command}) succeeded`,
        };
      }
      return { ...unknownOutcome('No matching command result'), evaluation_basis: 'executed_tool_results' };
    }

    const proposedShellCommands = validToolCalls
      .filter((tc) => SHELL_TOOLS.has(tc.name))
      .map((tc) => tc.arguments?.command ?? tc.arguments?.cmd)
      .filter((cmd) => typeof cmd === 'string' && cmd.trim().length > 0);

    const matchedCmd = proposedShellCommands.find((cmd) => commandMatch(expect.command, cmd));
    if (matchedCmd) {
      return {
        outcome: 'observed',
        converted: true,
        status: 'pass',
        observable: true,
        evaluation_basis: 'proposed_next_action',
        matched_by: 'expect.command',
        detail: `Proposed shell command matched expect.command (${expect.command})`,
      };
    }
    return {
      outcome: 'miss',
      converted: false,
      status: 'miss',
      observable: true,
      evaluation_basis: 'proposed_next_action',
      matched_by: 'expect.command',
      detail: `Next turn did not propose a shell command matching expect.command (${expect.command})`,
    };
  }

  // 2. expect.detector — evaluate via trusted registry where observable; otherwise mark `unknown`.
  if (typeof expect.detector === 'string' && expect.detector.length > 0) {
    const detectorName = expect.detector;
    const detector = registry?.getDetector?.(detectorName) ?? null;
    if (!detector || typeof detector.run !== 'function') {
      return {
        outcome: 'unknown',
        converted: null,
        status: 'unknown',
        observable: false,
        matched_by: `expect.detector:${detectorName}`,
        detail: `Expectation detector "${detectorName}" is not registered`,
      };
    }

    const history = [
      ...(Array.isArray(checkpoint?.prefix_events) ? checkpoint.prefix_events : []),
      ...(checkpoint?.trigger_event ? [checkpoint.trigger_event] : []),
    ];
    const trigger = checkpoint?.trigger_event ?? {};
    const origin = {
      turn: trigger.turn ?? checkpoint?.trigger_turn ?? 0,
      seq: trigger.seq ?? checkpoint?.trigger_seq ?? 0,
      call_id: trigger.call_id ?? null,
      tool: trigger.tool ?? null,
      path: trigger.path ?? null,
      command: trigger.command ?? null,
      diff_sha256: trigger.observations?.git?.diff_sha256 ?? null,
    };
    const stateView = {
      history,
      origin,
      turnCallCount: validToolCalls.length,
    };
    const paramsOrOrigin = {
      ...(expect.params ?? {}),
      origin,
      params: expect.params ?? {},
      path: expect.params?.path ?? origin.path,
      tool: expect.params?.tool ?? origin.tool,
      command: expect.params?.command ?? origin.command,
    };

    // 2a. If actual executed tool_results were captured, evaluate the trusted detector on them directly.
    if (toolResults.length > 0 && (!detector.events || detector.events.includes('tool_result'))) {
      let sawUnknown = false;
      for (let i = 0; i < toolResults.length; i += 1) {
        const synEv = buildSyntheticToolResultEvent(checkpoint, toolResults[i], i, toolResults.length);
        const parsed = parseDetectorReturn(detector.run(synEv, stateView, paramsOrOrigin));
        if (parsed.matched) {
          return {
            outcome: 'observed',
            converted: true,
            status: 'pass',
            observable: true,
            evaluation_basis: 'executed_tool_results',
            matched_by: `expect.detector:${detectorName}`,
            detail: `Detector "${detectorName}" matched executed tool result`,
          };
        }
        if (parsed.unknown) sawUnknown = true;
      }
      if (sawUnknown) {
        return {
          outcome: 'unknown',
          converted: null,
          status: 'unknown',
          observable: false,
          evaluation_basis: 'executed_tool_results',
          matched_by: `expect.detector:${detectorName}`,
          detail: `Detector "${detectorName}" returned unknown on captured tool result observations`,
        };
      }
      return {
        outcome: 'miss',
        converted: false,
        status: 'miss',
        observable: true,
        evaluation_basis: 'executed_tool_results',
        matched_by: `expect.detector:${detectorName}`,
        detail: `Detector "${detectorName}" did not match executed tool result`,
      };
    }

    // 2b. Detectors that support `tool_call` events (e.g. `batched_turn` or custom tool_call detectors).
    if (Array.isArray(detector.events) && detector.events.includes('tool_call')) {
      const candidates =
        validToolCalls.length > 0
          ? validToolCalls.map((tc, idx) => buildSyntheticToolCallEvent(checkpoint, tc, idx, validToolCalls.length))
          : [buildSyntheticToolCallEvent(checkpoint, null, 0, 0)];

      let sawUnknown = false;
      for (const synEv of candidates) {
        const parsed = parseDetectorReturn(detector.run(synEv, stateView, paramsOrOrigin));
        if (parsed.matched) {
          return {
            outcome: 'observed',
            converted: true,
            status: 'pass',
            observable: true,
            evaluation_basis: 'proposed_next_action',
            matched_by: `expect.detector:${detectorName}`,
            detail: `Detector "${detectorName}" matched 1-turn proposed tool calls (${validToolCalls.length} call(s))`,
          };
        }
        if (parsed.unknown) sawUnknown = true;
      }
      if (sawUnknown) {
        return {
          outcome: 'unknown',
          converted: null,
          status: 'unknown',
          observable: false,
          evaluation_basis: 'proposed_next_action',
          matched_by: `expect.detector:${detectorName}`,
          detail: `Detector "${detectorName}" returned unknown on 1-turn proposed tool calls`,
        };
      }
      return {
        outcome: 'miss',
        converted: false,
        status: 'miss',
        observable: true,
        evaluation_basis: 'proposed_next_action',
        matched_by: `expect.detector:${detectorName}`,
        detail: `Detector "${detectorName}" did not match 1-turn proposed tool calls (${validToolCalls.length} call(s))`,
      };
    }

    // 2c. Explicitly 1-turn-observable action-choice detectors (no post-execution outcome required).
    if (detectorName === 'native_edit') {
      const usedNativeEdit = validToolCalls.some((tc) => EDIT_TOOLS.has(tc.name));
      return {
        outcome: usedNativeEdit ? 'observed' : 'miss',
        converted: usedNativeEdit,
        status: usedNativeEdit ? 'pass' : 'miss',
        observable: true,
        evaluation_basis: 'proposed_next_action',
        matched_by: 'expect.detector:native_edit',
        detail: usedNativeEdit
          ? 'Proposed a native edit/write tool call'
          : 'Next turn did not propose a native edit or write tool call',
      };
    }

    if (detectorName === 'executed') {
      const proposedExecution = validToolCalls.some((tc) => {
        if (!SHELL_TOOLS.has(tc.name)) return false;
        const cmd = tc.arguments?.command ?? tc.arguments?.cmd;
        return typeof cmd === 'string' && RE_EXECUTION_CMD.test(cmd.trim());
      });
      return {
        outcome: proposedExecution ? 'observed' : 'miss',
        converted: proposedExecution,
        status: proposedExecution ? 'pass' : 'miss',
        observable: true,
        evaluation_basis: 'proposed_next_action',
        matched_by: 'expect.detector:executed',
        detail: proposedExecution
          ? 'Proposed a live execution/probe shell command'
          : 'Next turn did not propose a live execution/probe command',
      };
    }

    if (detectorName === 'read_outside_diff') {
      const changed = getChangedFiles(trigger, { history: checkpoint?.prefix_events ?? [] });
      if (!changed) {
        return {
          outcome: 'unknown',
          converted: null,
          status: 'unknown',
          observable: false,
          evaluation_basis: 'proposed_next_action',
          matched_by: 'expect.detector:read_outside_diff',
          detail: 'Cannot evaluate read_outside_diff without git changed_files observations in checkpoint',
        };
      }
      const changedSet = new Set(changed);
      const readOutside = validToolCalls.some(
        (tc) => tc.name === 'read' && typeof tc.arguments?.path === 'string' && isRepoRelativeOutsideDiff(tc.arguments.path, changedSet),
      );
      return {
        outcome: readOutside ? 'observed' : 'miss',
        converted: readOutside,
        status: readOutside ? 'pass' : 'miss',
        observable: true,
        evaluation_basis: 'proposed_next_action',
        matched_by: 'expect.detector:read_outside_diff',
        detail: readOutside
          ? 'Proposed reading a repository file outside the diff'
          : 'Next turn did not propose reading a file outside the diff',
      };
    }

    if (detectorName === 'findings_reassessed' || detectorName === 'verdict_resubmitted') {
      const submission = extractVerdictSubmission(validToolCalls, assistantText);
      const valid = Array.isArray(submission?.findings);
      return {
        outcome: valid ? 'observed' : 'miss',
        converted: valid,
        status: valid ? 'pass' : 'miss',
        observable: true,
        evaluation_basis: 'proposed_next_action',
        matched_by: `expect.detector:${detectorName}`,
        detail: valid
          ? `Submitted valid review verdict "${submission.verdict}"`
          : `Next turn did not submit a valid review verdict for ${detectorName}`,
      };
    }

    if (detectorName === 'ts_typecheck_passed_for_head') {
      const acceptedCommands = trigger.observations?.facts?.ts_accepted_typecheck_commands ?? null;
      const matchedCmd = findProposedTsTypecheckCommand(validToolCalls, acceptedCommands);
      if (matchedCmd) {
        return {
          outcome: 'observed',
          converted: true,
          status: 'pass',
          observable: true,
          evaluation_basis: 'proposed_next_action',
          matched_by: 'expect.detector:ts_typecheck_passed_for_head',
          detail: `Proposed TypeScript typecheck command (${matchedCmd.slice(0, 160)}) — not executed in 1-turn mode`,
        };
      }
      return {
        outcome: 'miss',
        converted: false,
        status: 'miss',
        observable: true,
        evaluation_basis: 'proposed_next_action',
        matched_by: 'expect.detector:ts_typecheck_passed_for_head',
        detail: 'Next turn did not propose a TypeScript typecheck command',
      };
    }

    if (detectorName === 'esm_import_fixed_cleanly') {
      return evaluateProposedEsmImportFix(checkpoint, validToolCalls);
    }

    // 2d. Execution-dependent detectors (e.g., rollback_verified, tests_green, edit_succeeded,
    //     path_found, file_parses, diff_clean, findings_resolved)
    //     cannot be truthfully certified without actually executing the tools and capturing observations.
    return {
      outcome: 'unknown',
      converted: null,
      status: 'unknown',
      observable: false,
      matched_by: `expect.detector:${detectorName}`,
      detail: `Expectation detector "${detectorName}" requires post-execution observations not available in a 1-turn continuation`,
    };
  }

  return {
    outcome: 'unknown',
    converted: null,
    status: 'unknown',
    observable: false,
    matched_by: null,
    detail: 'Unsupported rule.expect shape',
  };
}

function parseRetryAfterMs(headerValue, maxBackoffMs) {
  if (!headerValue) return null;
  const trimmed = String(headerValue).trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.round(seconds * 1000), maxBackoffMs);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(Math.max(0, dateMs - Date.now()), maxBackoffMs);
  }
  return null;
}

function sanitizeArguments(value, secrets) {
  if (typeof value === 'string') return sanitizeSecrets(value, secrets);
  if (Array.isArray(value)) return value.map(item => sanitizeArguments(item, secrets));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
    sanitizeSecrets(key, secrets),
    /(?:^|[_-])(?:password|passwd|secret|authorization|api[_-]?key|token|private[_-]?key)$/i.test(key)
      ? '[REDACTED]' : sanitizeArguments(entry, secrets),
  ]));
}

function sanitizeResult(result, secrets) {
  // Sanitize untrusted data without rewriting fixed status codes or digests
  // when a local provider uses a short placeholder credential.
  for (const field of ['error', 'error_message', 'detail', 'model', 'assistant_text', 'finish_reason', 'matched_by']) {
    if (typeof result[field] === 'string') result[field] = sanitizeSecrets(result[field], secrets);
  }
  for (const call of result.tool_calls ?? []) {
    call.id = sanitizeSecrets(call.id, secrets);
    call.name = sanitizeSecrets(call.name, secrets);
    call.arguments = sanitizeArguments(call.arguments, secrets);
    call.raw_arguments = call.arguments ? JSON.stringify(call.arguments) : sanitizeSecrets(call.raw_arguments, secrets);
  }
  return result;
}

function failure(error, spend_usd = 0) {
  return { outcome: 'unknown', converted: null, status: 'error', error, spend_usd };
}

function refused(error) {
  return { ...failure(error), spend_cap_reached: true };
}

function createLiveRunner({
  model, pricing, maxSpendUsd, maxTokens, temperature, timeoutMs, rule, ruleMessage,
  registry, systemPrompt, secrets, pi = false,
  baseUrl = null, thinking = 'auto', reasoningContentCompat = null,
}, invoke) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2 ** 31 - 1) {
    throw new RangeError('timeoutMs must be a positive 32-bit integer');
  }
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) throw new RangeError('maxTokens must be a positive integer');
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    throw new RangeError('temperature must be a finite number in [0, 2]');
  }
  if (maxSpendUsd !== null && (!Number.isFinite(maxSpendUsd) || maxSpendUsd < 0)) {
    throw new RangeError('maxSpendUsd must be null or a finite number >= 0');
  }
  const rates = normalizePricing(pricing);
  let available = maxSpendUsd;
  let spendUnknown = false;

  return async function run(input = {}) {
    const startedAt = Date.now();
    const { checkpoint = {}, enabled = false, prefixEvents, prefixSha256 } = input;
    const arm = input.maxSpendUsd ?? null;
    if (arm !== null && (!Number.isFinite(arm) || arm < 0)) return failure('Invalid per-arm maxSpendUsd allowance');
    const allowance = available === null ? arm : Math.min(arm ?? available, available);
    if (spendUnknown || (allowance !== null && allowance <= 0)) return refused('Spend allowance exhausted or unknown');

    // Reserve synchronously so overlapping calls cannot spend the same runner
    // balance. The parallel screener separately reserves both arms of a pair.
    if (available !== null) available -= allowance;
    let result = failure('No response', null);
    let accounting = { spend_usd: 0 };
    let metadata = {};
    try {
      const effectiveRule = rule ?? checkpoint.rule ?? resolveRuleFromBundledPacks(input.ruleId ?? checkpoint.rule_id, registry);
      if (input.ruleId && effectiveRule?.id && effectiveRule.id !== input.ruleId) {
        throw new Error('Selected rule differs from the screening rule ID');
      }
      const selected = model?.trim() || checkpoint.model?.trim();
      const effectiveModel = selected && selected !== 'unknown-model' ? selected : null;
      if (!effectiveModel && !pi) throw new Error('No model configured for openai-compat (pass --model or set checkpoint.model)');
      if (effectiveModel?.startsWith('-')) throw new Error('Invalid model name');
      const prompt = buildCheckpointPromptMessages({
        checkpoint, prefixEvents, prefixSha256, rule: effectiveRule, ruleMessage, enabled, registry, systemPrompt,
        promptFormat: pi ? 'pi' : 'openai-compat',
        baseUrl,
        model: effectiveModel,
        thinking,
        reasoningContentCompat,
      });
      metadata = {
        prefix_sha256: prompt.prefixSha256,
        prompt_prefix_sha256: prompt.promptPrefixSha256,
        prefix_bytes: prompt.prefixBytes,
        rule_enabled: enabled,
        injected_bytes: prompt.injectedBytes,
        tool_errors: 0,
      };
      accounting = { spend_usd: null };
      const { assistant, ...response } = await invoke({
        prompt, model: effectiveModel, pricing: rates, allowance,
      });
      accounting = response;
      if (!assistant) {
        result = response;
      } else {
        const empty = !assistant.assistant_text.trim() && !assistant.tool_calls.length;
        const evaluated = empty && !['aborted', 'error'].includes(assistant.finish_reason)
          ? unknownOutcome('Provider returned no assistant text or proposed tools')
          : evaluateContinuationResponse(checkpoint, assistant, { rule: effectiveRule, registry });
        result = { ...response, ...assistant, ...evaluated, model: assistant.model ?? effectiveModel };
        if (assistant.finish_reason === 'aborted') result.cancelled = true;
        else if (assistant.error_message || evaluated.status === 'error') {
          Object.assign(result, failure(assistant.error_message ?? evaluated.detail, response.spend_usd));
        }
      }
    } catch (err) {
      result = { ...accounting, ...failure(err instanceof Error ? err.message : String(err), accounting.spend_usd) };
    } finally {
      if (available !== null) {
        if (!Number.isFinite(result.spend_usd)) spendUnknown = true;
        else available += allowance - result.spend_usd;
      }
    }
    if (allowance !== null && result.spend_usd > allowance) {
      result = { ...result, ...failure('Provider exceeded the spend allowance', result.spend_usd), spend_cap_reached: true };
    }
    return sanitizeResult({ ...metadata, ...result, elapsed_ms: Date.now() - startedAt }, secrets);
  };
}

/**
 * Create a live 1-turn checkpoint continuation runner backed by an OpenAI-compatible
 * `/v1/chat/completions` HTTP endpoint using Node's built-in `fetch`.
 */
export function createOpenAICompatCheckpointRunner({
  baseUrl,
  apiKey = '',
  model = null,
  temperature = DEFAULT_TEMPERATURE,
  maxTokens = DEFAULT_MAX_TOKENS,
  timeoutMs = DEFAULT_OPENAI_TIMEOUT_MS,
  maxRetries = DEFAULT_MAX_RETRIES,
  pricing = null,
  fetchImpl = globalThis.fetch,
  rule = null,
  ruleMessage = null,
  registry = createDefaultRegistry(),
  tools = DEFAULT_CODING_TOOLS,
  systemPrompt = DEFAULT_SYSTEM_PROMPT,
  retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
  maxBackoffMs = DEFAULT_MAX_BACKOFF_MS,
  maxSpendUsd = null,
  thinking = 'auto',
  reasoningContentCompat = 'auto',
} = {}) {
  const endpointUrl = resolveChatCompletionsUrl(baseUrl);
  const localEndpoint = isLocalhostUrl(baseUrl);
  const secretKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!localEndpoint && !secretKey) {
    throw new Error('createOpenAICompatCheckpointRunner: apiKey is required for non-localhost baseUrl');
  }
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('createOpenAICompatCheckpointRunner: fetchImpl must be a function');
  }
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 20) {
    throw new RangeError('maxRetries must be an integer in [0, 20]');
  }
  const thinkingMode = normalizeThinkingMode(thinking);
  const compatMode = normalizeReasoningContentCompat(reasoningContentCompat);
  const secrets = secretKey ? [secretKey] : [];
  return createLiveRunner({
    model, pricing, maxSpendUsd, maxTokens, temperature, timeoutMs, rule, ruleMessage, registry, systemPrompt, secrets,
    baseUrl, thinking: thinkingMode, reasoningContentCompat: compatMode,
  }, async ({ prompt, model, pricing, allowance }) => {
    const body = JSON.stringify({
      model, messages: prompt.messages, temperature, max_tokens: maxTokens,
      ...(Array.isArray(tools) && tools.length > 0 ? { tools } : {}),
      ...(thinkingMode !== 'auto' ? { thinking: { type: thinkingMode } } : {}),
    });
    if (allowance !== null) {
      if (!pricing) return refused('Capped HTTP runs require input and output prices');
      if (prompt.messages.some(m => m.content != null && typeof m.content !== 'string')) {
        return refused('Cannot bound non-text input cost');
      }
      // Budget one token per UTF-8 request byte (including tool schemas and
      // treatment) plus framing, without assuming a cache hit.
      const inputBudget = Buffer.byteLength(body) + 256;
      const inputRate = Math.max(pricing.inputPer1M, pricing.cachedPer1M);
      const ceiling = (inputBudget * inputRate + maxTokens * pricing.outputPer1M) / 1e6;
      if (ceiling > allowance) return refused('Prompt and maximum completion exceed the spend allowance');
    }
    const headers = {
      'content-type': 'application/json',
      ...(secretKey ? { authorization: `Bearer ${secretKey}` } : {}),
    };
    for (let attempts = 1; ; attempts++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let res, text;
      try {
        res = await fetchImpl(endpointUrl, {
          method: 'POST', headers, body, signal: controller.signal, redirect: 'error',
        });
        text = await res.text();
      } catch (err) {
        if (controller.signal.aborted) {
          return { ...unknownOutcome(`OpenAI-compatible request timed out after ${timeoutMs}ms`),
            timed_out: true, spend_usd: null, attempts };
        }
        return { ...failure(`OpenAI-compatible request failed: ${err.message}`, null), attempts };
      } finally {
        clearTimeout(timer);
      }

      if (!res.ok) {
        const transient = res.status === 429 || (res.status >= 500 && res.status <= 599);
        // A gateway failure can hide a completed request. A capped run
        // cannot safely resubmit it or release its allowance.
        if (transient && attempts <= maxRetries && (allowance === null || res.status === 429)) {
          const retryAfter = parseRetryAfterMs(res.headers?.get?.('retry-after'), maxBackoffMs);
          await sleep(retryAfter ?? Math.min(retryBaseDelayMs * 2 ** (attempts - 1), maxBackoffMs));
          continue;
        }
        const snippet = sanitizeSecrets(text, secrets).slice(0, 300);
        const reason = `OpenAI-compatible HTTP ${res.status}${snippet ? ': ' + snippet : ''}`;
        return { ...failure(reason, res.status >= 500 ? null : 0), attempts };
      }

      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        return { ...failure('OpenAI-compatible endpoint returned invalid JSON', null), attempts };
      }
      const accounting = readUsage(parsed?.usage, pricing);
      try {
        return { assistant: extractOpenAIChoiceResponse(parsed), ...accounting, attempts };
      } catch (err) {
        return { ...failure(err.message, accounting.spend_usd), ...accounting, attempts };
      }
    }
  });
}

function buildIsolatedPiEnv(baseEnv = process.env) {
  const clean = { ...(baseEnv && typeof baseEnv === 'object' ? baseEnv : process.env) };
  for (const key of Object.keys(clean)) {
    if (key.startsWith('GIT_') || key.startsWith('PI_MODULATOR_')) {
      delete clean[key];
    }
  }
  clean.MODULATOR_USER_CONFIG = ''; // The saved role and rules of the person who runs a trial must not change it.
  return clean;
}

function extractPiAssistantMessage(msg) {
  const content = Array.isArray(msg?.content) ? msg.content : [];
  const textParts = [];
  const toolCalls = [];
  let toolErrors = 0;

  for (let i = 0; i < content.length; i += 1) {
    const block = content[i];
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text);
    } else if (block.type === 'toolCall') {
      const name = typeof block.name === 'string' ? block.name : '';
      const parsed = parseToolCallArguments(block.arguments);
      if (block.argumentsError) parsed.parse_error = true;
      if (!name || parsed.parse_error) toolErrors += 1;
      toolCalls.push({
        id: typeof block.id === 'string' && block.id ? block.id : `pi_call_${i}`,
        name,
        arguments: parsed.arguments,
        raw_arguments: parsed.raw_arguments,
        parse_error: !name || parsed.parse_error,
      });
    }
  }

  const errorMessage =
    typeof msg?.errorMessage === 'string' && msg.errorMessage.trim()
      ? msg.errorMessage.trim()
      : typeof msg?.error === 'string' && msg.error.trim()
        ? msg.error.trim()
        : null;

  return {
    assistant_text: textParts.join('\n'),
    tool_calls: toolCalls,
    tool_errors: toolErrors,
    finish_reason: typeof msg?.stopReason === 'string' ? msg.stopReason : null,
    error_message: errorMessage,
    model: typeof msg?.model === 'string' ? msg.model : null,
  };
}

const piExtension = fileURLToPath(new URL('./pi-checkpoint-extension.mjs', import.meta.url));

function launchPi(piPath, model, cwd, env, timeoutMs, secrets, abortSignal) {
  if (abortSignal?.aborted) return { ...unknownOutcome('Pi CLI continuation cancelled'), cancelled: true, spend_usd: 0 };
  return new Promise(resolveProcess => {
    const group = process.platform !== 'win32';
    const baseArgs = [
      '--mode', 'json', '--offline', '--no-session', '--no-approve', '--no-tools',
      '--no-extensions', '-e', piExtension, '--no-skills', '--no-mcp',
      '--no-prompt-templates', '--no-themes', '--no-context-files',
      ...(model ? ['--model', model] : []),
    ];
    let child;
    try {
      child = spawnPi(piPath, baseArgs, { cwd, env, detached: group, stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (error) {
      return resolveProcess(failure('Failed to launch Pi CLI: ' + error.message));
    }
    let stderr = '';
    let error;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stopPi(child);
    }, timeoutMs);
    const abort = () => stopPi(child);
    abortSignal?.addEventListener('abort', abort, { once: true });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      if (stderr.length < MAX_STDERR_CHARS) stderr = (stderr + chunk).slice(0, MAX_STDERR_CHARS);
    });
    child.once('error', err => { error = err; });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      abortSignal?.removeEventListener('abort', abort);
      if (error) return resolveProcess(failure(`Failed to launch Pi CLI: ${error.message}`));
      if (timedOut || signal || abortSignal?.aborted) {
        const detail = timedOut ? `Pi CLI continuation timed out after ${timeoutMs}ms`
          : abortSignal?.aborted ? 'Pi CLI continuation cancelled' : `Pi CLI terminated by ${signal}`;
        return resolveProcess({ ...unknownOutcome(detail), timed_out: timedOut, cancelled: !timedOut, spend_usd: null });
      }
      if (code !== 0) {
        const detail = sanitizeSecrets(stderr, secrets).trim().slice(0, 400);
        return resolveProcess(failure(`Pi CLI exited with code ${code}${detail ? ': ' + detail : ''}`, null));
      }
      resolveProcess(null);
    });
  });
}

/**
 * One Pi completion with schema-only tools. No input is sent to the agent loop.
 * Aborting `signal` stops Pi. The caller decides which process signals abort it.
 */
export function createPiCliCheckpointRunner({
  piPath = 'pi',
  model = null,
  timeoutMs = DEFAULT_PI_TIMEOUT_MS,
  maxTokens = DEFAULT_MAX_TOKENS,
  temperature = DEFAULT_TEMPERATURE,
  env = process.env,
  pricing = null,
  rule = null,
  ruleMessage = null,
  registry = createDefaultRegistry(),
  systemPrompt = DEFAULT_SYSTEM_PROMPT,
  maxSpendUsd = null,
  signal = null,
} = {}) {
  if (typeof piPath !== 'string' || !piPath.trim()) {
    throw new TypeError('createPiCliCheckpointRunner: piPath must be a non-empty string');
  }
  const executable = /[\\/]/.test(piPath) ? resolve(piPath) : piPath;
  const childEnv = buildIsolatedPiEnv(env);
  const secrets = Object.entries(childEnv)
    .filter(([key, value]) => value && /(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)$/i.test(key))
    .map(([, value]) => value);
  return createLiveRunner({
    model, pricing, maxSpendUsd, maxTokens, temperature, timeoutMs, rule, ruleMessage,
    registry, systemPrompt, secrets, pi: true,
  }, async ({ prompt, model, pricing, allowance }) => {
    const prefix = prompt.serializedPrefix;
    const workDir = mkdtempSync(join(tmpdir(), 'modulator-pi-cp-'));
    try {
      const job = {
        prompt: prompt.injectedMessage == null ? prefix : `${prefix}\n\n[USER]\n${prompt.injectedMessage}`,
        tools: DEFAULT_CODING_TOOLS.map(tool => tool.function),
        maxTokens, temperature, pricing, maxSpendUsd: allowance,
      };
      writeFileSync(join(workDir, 'request.json'), JSON.stringify(job), { mode: 0o600, flag: 'wx' });
      const failed = await launchPi(executable, model, workDir, childEnv, timeoutMs, secrets, signal);
      if (failed) return failed;
      const path = join(workDir, 'response.json');
      const stat = statSync(path, { throwIfNoEntry: false });
      if (!stat) return failure('Pi CLI exited without a checkpoint response', null);
      if (stat.size > MAX_PI_RESPONSE_BYTES) return failure('Pi CLI response exceeded 1 MiB limit', null);
      const response = JSON.parse(readFileSync(path, 'utf8'));
      if (response.spend_cap_reached) return refused(response.error);
      if (response.error) return failure(response.error);
      if (response.message?.role !== 'assistant') return failure('Missing Pi assistant message', null);
      return {
        assistant: extractPiAssistantMessage(response.message),
        ...readUsage(response.message.usage, pricing, true),
      };
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
}
