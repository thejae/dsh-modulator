// `modulator check-spec`: surface sentences in a specification that two careful developers
// would implement differently, and optionally prepend human-settled readings to a spec copy.
// Implements the interactive pre-build check supported by `research/interventions/settled-readings`:
// never auto-votes silently; presents concrete A/B situations and the model's default assumption
// for the author to settle before running a build.
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { isTestFilePath } from '../habit-guards.mjs';
import { createUsageCounter } from '../adapters/pi/in-process-session.mjs';
import { THINKING_PREFIX, extraCheckModel, parseModelJson } from '../adapters/pi/spawn-review.mjs';
import { RE_MODEL_REFERENCE } from '../config/user-config.mjs';
import { openPiModel } from '../harness/pi-model.mjs';
import { hangupStopsRun } from '../hangup.mjs';
import { redactText } from '../packs/index.mjs';
import { writeFileAtomic } from '../packs/local-files.mjs';
import { chooseStandaloneWitness } from './witness-auto.mjs';

const DEFAULT_MAX_ITEMS = 12;
const DEFAULT_TIMEOUT_MS = 3 * 60_000;
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const SETTLED_START = '<!-- modulator:settled-readings:start -->';
const SETTLED_END = '<!-- modulator:settled-readings:end -->';
const CONTRACTS_MAX_LINES = 55;
const CONTRACTS_MAX_FILES = 400;
const CONTRACTS_MAX_FILE_BYTES = 128 * 1024;
const CONTRACTS_SKIP_DIRS = new Set([
  '.git', '.hg', '.svn', '.next', '.nuxt', '.cache', '.turbo', '.venv', 'venv',
  'node_modules', '_build', 'deps', 'dist', 'build', 'target', 'coverage', 'vendor', '__pycache__',
  'tmp', '.modulator', 'research',
]);
const RE_CONTRACT_SOURCE = /\.(?:[cm]?[jt]sx?|exs?|py|go|rs)$/i;
const CONTRACT_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'where', 'must', 'should',
  'will', 'each', 'only', 'using', 'used', 'return', 'returns', 'value', 'values', 'data', 'given',
  'any', 'all', 'not', 'are', 'was', 'were', 'can', 'has', 'have', 'than', 'then', 'else', 'more',
  'implement', 'ensure', 'feature', 'specification', 'service', 'module',
]);

function tokenizeSpecStems(text) {
  const words = String(text ?? '').toLowerCase().match(/[a-z][a-z0-9_]{2,}/g) || [];
  const stems = new Set();
  for (const w of words) {
    if (CONTRACT_STOPWORDS.has(w)) continue;
    stems.add(w);
    if (w.endsWith('s') && w.length > 4) stems.add(w.slice(0, -1));
    if (w.endsWith('ed') && w.length > 5) stems.add(w.slice(0, -2));
    if (w.endsWith('ing') && w.length > 5) stems.add(w.slice(0, -3));
  }
  return stems;
}

function collectContractFiles(rootDir) {
  const root = resolve(rootDir);
  const files = [];
  const queue = [root];
  while (queue.length > 0 && files.length < CONTRACTS_MAX_FILES) {
    const current = queue.shift();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const subdirs = [];
    for (const entry of entries) {
      if (files.length >= CONTRACTS_MAX_FILES) break;
      if (entry.name.startsWith('.')) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!CONTRACTS_SKIP_DIRS.has(entry.name)) subdirs.push(full);
      } else if (entry.isFile() && RE_CONTRACT_SOURCE.test(entry.name)) {
        const rel = relative(root, full).split(sep).join('/');
        if (isTestFilePath(rel)) continue;
        try {
          if (lstatSync(full).size <= CONTRACTS_MAX_FILE_BYTES) files.push({ rel, full });
        } catch {
          // skip unreadable
        }
      }
    }
    subdirs.sort((a, b) => {
      const pa = /(?:^|\/)(?:src|lib|app|packages|pkg|internal)$/.test(a) ? 0 : 1;
      const pb = /(?:^|\/)(?:src|lib|app|packages|pkg|internal)$/.test(b) ? 0 : 1;
      return pa - pb || a.localeCompare(b);
    });
    queue.push(...subdirs);
  }
  return files;
}

/**
 * Extract a bounded (`<= maxLines`), $0-LLM `<repository_contracts>` slice of exported constants,
 * error classes, public function signatures, return shapes, and `@settled-convention:` headers
 * ranked by lexical overlap with `specText` (Jackson & Zave W ∩ S grounding, PR #545).
 */
export function extractRepositoryContracts(repoRoot, specText, { maxLines = CONTRACTS_MAX_LINES } = {}) {
  if (!repoRoot || typeof specText !== 'string' || !specText.trim() || maxLines <= 0) return '';
  const files = collectContractFiles(repoRoot);
  if (files.length === 0) return '';

  const specTerms = tokenizeSpecStems(specText);
  const candidates = [];

  for (const { rel, full } of files) {
    let rawContent;
    try {
      rawContent = readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    const content = rawContent.replace(/\r\n/g, '\n');
    const fileTerms = tokenizeSpecStems(`${rel}\n${content}`);
    let score = 0;
    for (const term of specTerms) {
      if (fileTerms.has(term)) score += 1;
    }
    if (/(?:^|\/)(?:contracts|errors|types|schema)\//.test(rel)) score += 6;
    else if (/(?:^|\/)(?:middleware|lib|core)\//.test(rel)) score += 4;

    const ext = extname(rel).toLowerCase();
    const isJs = /\.[cm]?[jt]sx?$/.test(ext);
    const isEx = ext === '.ex';
    const isPy = ext === '.py';
    const isGo = ext === '.go';
    const isRs = ext === '.rs';
    const lines = content.split('\n');
    const extracted = [];

    for (let i = 0; i < lines.length; i += 1) {
      const ln = lines[i].trim();
      if (/^(?:\/\/|#)\s*@settled-convention:/.test(ln)) {
        extracted.push(`  ${ln.slice(0, 140)}`);
        continue;
      }
      if (isJs) {
        if (/^export\s+(?:const|let)\s+[A-Za-z_$][\w$]*/.test(ln)) {
          if (ln.includes('{') && !ln.includes('}')) {
            const props = [];
            for (let j = i + 1; j < Math.min(lines.length, i + 9); j += 1) {
              const sub = lines[j].trim();
              if (sub.startsWith('}')) break;
              if (sub && !sub.startsWith('//')) props.push(sub.replace(/,\s*$/, ''));
            }
            extracted.push(`  ${ln} ${props.join('; ')} }`.slice(0, 160));
          } else {
            extracted.push(`  ${ln.slice(0, 130)}`);
          }
        } else if (/^export\s+class\s+[A-Za-z_$][\w$]*/.test(ln)) {
          let ctor = '';
          for (let j = i + 1; j < Math.min(lines.length, i + 8); j += 1) {
            const cm = /^\s*constructor\s*\(([^)]*)\)/.exec(lines[j]);
            if (cm) {
              ctor = ` [constructor(${cm[1].trim().slice(0, 60)})]`;
              break;
            }
          }
          extracted.push(`  ${ln.replace(/\s*\{\s*$/, '')}${ctor}`.slice(0, 150));
        } else if (/^export\s+(?:default\s+)?(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\(/.test(ln)) {
          const bodySlice = lines.slice(i, Math.min(lines.length, i + 30)).join('\n');
          const caught = [...bodySlice.matchAll(/instanceof\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
          const thrown = [...bodySlice.matchAll(/throw\s+new\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
          const retMatch = /return\s*\{([^}]{1,110})\}/.exec(bodySlice);
          const notes = [];
          if (caught.length) notes.push(`catches ${[...new Set(caught)].join('|')}`);
          if (thrown.length) notes.push(`throws ${[...new Set(thrown)].join('|')}`);
          if (retMatch) {
            const keys = retMatch[1]
              .split(',')
              .map((k) => k.split(':')[0].trim())
              .filter((k) => /^[A-Za-z_$][\w$]*$/.test(k));
            if (keys.length) notes.push(`returns {${keys.join(', ')}}`);
          }
          extracted.push(`  ${ln.replace(/\s*\{\s*$/, '')}${notes.length ? ` -> ${notes.join('; ')}` : ''}`.slice(0, 160));
        }
      } else if (isEx && /^(?:defmodule\s+[A-Z]|def\s+[a-z_])/.test(ln)) {
        extracted.push(`  ${ln.slice(0, 130)}`);
      } else if (isPy && /^(?:async\s+)?(?:def|class)\s+[A-Za-z]/.test(ln)) {
        extracted.push(`  ${ln.slice(0, 130)}`);
      } else if (isGo && /^(?:func\s+(?:\([^)]*\)\s*)?[A-Z]|type\s+[A-Z])/.test(ln)) {
        extracted.push(`  ${ln.replace(/\s*\{\s*$/, '').slice(0, 130)}`);
      } else if (isRs && /^pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait)\s+/.test(ln)) {
        extracted.push(`  ${ln.replace(/\s*\{\s*$/, '').slice(0, 130)}`);
      }
    }

    if (extracted.length > 0 && score > 0) {
      candidates.push({ path: rel, score, extracted });
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  const out = [];
  for (const item of candidates) {
    if (out.length + 1 >= maxLines) break;
    out.push(`[${item.path}]`);
    for (const ln of item.extracted) {
      if (out.length >= maxLines) break;
      out.push(ln);
    }
  }
  return out.join('\n');
}

function readUtf8File(filePath, label) {
  const full = resolve(filePath);
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(full));
  } catch (error) {
    throw new Error(`Cannot read ${label} ${full}: ${error.code ?? 'it is not UTF-8 text'}`);
  }
  if (!text.trim()) throw new Error(`${label} ${full} is empty.`);
  return { path: full, text };
}

function readJsonFile(filePath, label) {
  const { path, text } = readUtf8File(filePath, label);
  try {
    return JSON.parse(text);
  } catch {
    // JSON.parse errors can include excerpts from the file.
    throw new Error(`Invalid ${label} ${path}.`);
  }
}

function writeSettledSpec(path, text, force) {
  if (force) return writeFileAtomic(path, text);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(path, text, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`Output file already exists: ${path}. Pass --force to overwrite.`);
  }
}

function readMaxItems(value) {
  if (value === undefined) return DEFAULT_MAX_ITEMS;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 12) {
    throw new Error('Expected --max-items <n> as a whole number from 1 to 12.');
  }
  return n;
}

function readTimeout(value) {
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  const ms = Number(value);
  if (!Number.isInteger(ms) || ms < 1 || ms > MAX_TIMEOUT_MS) {
    throw new Error(`Expected --timeout-ms <ms> as a whole number from 1 to ${MAX_TIMEOUT_MS}.`);
  }
  return ms;
}

/** Build the pre-build ambiguity inspection prompt for a specification. */
export function buildAmbiguityPrompt(specText, { maxItems = DEFAULT_MAX_ITEMS, repositoryContracts = '' } = {}) {
  const contracts = typeof repositoryContracts === 'string' ? repositoryContracts.trim() : '';
  return [
    `Read the specification below${contracts ? ' together with the existing repository contracts' : ''} and list at most ${maxItems} sentences or clauses that two careful developers would implement differently.`,
    contracts
      ? 'Focus on genuine two-way behavioral ambiguities — especially collisions between the specification and existing repository constants, error classes, return shapes, or conventions in `<repository_contracts>` — that change observable outputs, data shapes, error handling, scoping, or edge-case behavior. Do not list stylistic preferences or behaviors already unambiguously settled by the specification or an explicit `@settled-convention:` in `<repository_contracts>`.'
      : 'Focus only on genuine two-way behavioral ambiguities that change observable outputs, data shapes, error handling, scoping, or edge-case behavior. Do not list stylistic preferences or sentences whose behavior is already settled elsewhere in the specification.',
    'Rank the most consequential ambiguities first. For each item, give:',
    '- "quote": the exact sentence or short clause from the specification',
    '- "situation": one concrete input or runtime scenario where the two readings diverge',
    '- "reading_a": the concrete observable result under reading A',
    '- "reading_b": the concrete observable result under reading B',
    '- "model_default": "A" or "B", stating which reading you would implement if left unsettled',
    'Reply with ONLY a single JSON object of the form:',
    '{"items":[{"quote":"...","situation":"...","reading_a":"...","reading_b":"...","model_default":"A"}]}',
    'If no genuine two-way ambiguity exists, reply with {"items":[]}.',
    contracts ? `<repository_contracts>\n${contracts}\n</repository_contracts>` : '',
    `<specification>\n${specText}\n</specification>`,
  ].filter(Boolean).join('\n\n');
}

function normalizeString(value, maxLen = 1200) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n/g, '\n').trim().slice(0, maxLen);
}

/** Parse and validate the model's ambiguity JSON reply. Returns null when no valid payload is found. */
export function parseAmbiguityList(rawText, { maxItems = DEFAULT_MAX_ITEMS } = {}) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  const stripped = rawText.trim();
  const candidates = [stripped, stripped.replace(THINKING_PREFIX, '').trim()];
  let parsed = null;
  for (const text of candidates) {
    if (!text) continue;
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
    const body = fence?.[1] ?? text;
    try {
      parsed = parseModelJson(body);
      break;
    } catch {
      const start = body.indexOf('{');
      const end = body.lastIndexOf('}');
      if (start >= 0 && end > start) {
        try {
          parsed = parseModelJson(body.slice(start, end + 1));
          break;
        } catch { /* Continue trying candidates. */ }
      }
    }
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items)) return null;

  const seenQuotes = new Set();
  const items = [];
  for (const raw of parsed.items) {
    if (!raw || typeof raw !== 'object') continue;
    const quote = normalizeString(raw.quote, 800);
    const situation = normalizeString(raw.situation, 800);
    const reading_a = normalizeString(raw.reading_a ?? raw.readingA, 800);
    const reading_b = normalizeString(raw.reading_b ?? raw.readingB, 800);
    const defRaw = String(raw.model_default ?? raw.modelDefault ?? '').trim().toUpperCase();
    const model_default = defRaw === 'A' || defRaw === 'B' ? defRaw : null;
    if (!quote || !situation || !reading_a || !reading_b) continue;
    const key = quote.toLowerCase().replace(/\s+/g, ' ');
    if (seenQuotes.has(key)) continue;
    seenQuotes.add(key);
    items.push({ index: items.length + 1, quote, situation, reading_a, reading_b, model_default });
    if (items.length >= maxItems) break;
  }
  return items;
}

/** Resolve author answers against listed ambiguities into settled entries. */
export function resolveSettledAnswers(items, answers) {
  if (!answers || typeof answers !== 'object') {
    throw new Error('Answers JSON must be an object mapping 1-based item numbers to "A", "B", "skip", or custom text.');
  }
  const settled = [];
  for (const item of items) {
    const raw = Object.hasOwn(answers, String(item.index)) ? answers[String(item.index)] : undefined;
    if (raw === undefined || raw === null) continue;
    const choice = String(raw).trim();
    if (!choice || choice.toLowerCase() === 'skip') continue;
    let reading;
    let selected;
    if (choice.toUpperCase() === 'A') {
      reading = item.reading_a;
      selected = 'A';
    } else if (choice.toUpperCase() === 'B') {
      reading = item.reading_b;
      selected = 'B';
    } else {
      reading = choice;
      selected = 'custom';
    }
    settled.push({
      index: item.index,
      quote: item.quote,
      situation: item.situation,
      selected,
      reading,
    });
  }
  return settled;
}

/** Render a Markdown block of settled readings for the top of a specification. */
export function formatSettledReadingsSection(settled) {
  if (!Array.isArray(settled) || settled.length === 0) return '';
  const blocks = settled.map((entry, idx) => [
    `${idx + 1}. **Regarding:** "${entry.quote.replace(/\n+/g, ' ')}"`,
    `   - **Situation:** ${entry.situation.replace(/\n+/g, ' ')}`,
    `   - **Settled behavior:** ${entry.reading.replace(/\n+/g, ' ')}`,
  ].join('\n'));
  return [
    SETTLED_START,
    '## Settled readings',
    '',
    'These author-settled clarifications override ambiguous readings below.',
    '',
    ...blocks,
    SETTLED_END,
  ].join('\n');
}

/** Prepend (or idempotently replace) the settled readings block at the top of a specification. */
export function prependSettledReadings(specText, settled) {
  const section = formatSettledReadingsSection(settled);
  if (!section) return specText;
  const escapedStart = SETTLED_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedEnd = SETTLED_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const existing = new RegExp(`^${escapedStart}[\\s\\S]*?${escapedEnd}\\r?\\n*`);
  const body = specText.replace(existing, '').replace(/^\r?\n+/, '');
  return `${section}\n\n${body}`;
}

async function queryModelForAmbiguities({ specText, repositoryContracts = '', modelReference, maxItems, timeoutMs, signal }) {
  const { model, thinking } = extraCheckModel(modelReference);
  const prompt = buildAmbiguityPrompt(specText, { maxItems, repositoryContracts });
  const timeout = AbortSignal.timeout(timeoutMs);
  const limit = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const stopped = () => new Error(signal?.aborted ? 'Spec check cancelled.' : `Spec check timed out after ${timeoutMs}ms.`);
  const usage = createUsageCounter();

  // A literal model ID can end in ":high". Resolve the name before applying the thinking cap.
  const handle = await openPiModel(model, tmpdir());
  let reply;
  try {
    // Another provider may recognize the entire qualified name as a model ID.
    const provider = model.split('/', 1)[0];
    if (handle.label.split('/', 1)[0].toLowerCase() !== provider.toLowerCase()) {
      throw new Error(`Model "${model}" is not available from provider "${provider}".`);
    }
    const selected = thinking ? handle.withThinking(thinking) : handle;
    const context = { messages: [{ role: 'user', content: prompt, timestamp: Date.now() }] };
    reply = await selected.retry(async () => {
      limit.throwIfAborted();
      const message = await selected.complete(context, { signal: limit });
      usage.add(message);
      return message;
    }, limit);
  } catch (error) {
    throw limit.aborted ? stopped() : error;
  } finally {
    await handle.close();
  }
  if (limit.aborted) throw stopped();
  if (reply.stopReason === 'error' || reply.stopReason === 'aborted') {
    throw new Error(`The model request failed: ${reply.errorMessage ?? reply.stopReason}`);
  }
  const text = reply.stopReason === 'stop'
    ? reply.content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n').trim() : '';
  const items = parseAmbiguityList(text, { maxItems });
  if (items === null) {
    throw new Error('Model did not return a valid ambiguity JSON list.');
  }
  return { items, usage: usage.total() ?? null };
}

function formatTextReport(result, savedItems) {
  const lines = [
    `Spec ambiguity check: ${result.spec}`,
    ...(result.model ? [`Model: ${result.model}`] : []),
    `Ambiguities found: ${result.items.length}`,
  ];
  if (result.items.length === 0) {
    lines.push('No two-way behavioral ambiguities reported.');
  } else {
    lines.push('');
    for (const item of result.items) {
      lines.push(`${item.index}. "${item.quote}"`);
      lines.push(`   Situation: ${item.situation}`);
      lines.push(`   A: ${item.reading_a}`);
      lines.push(`   B: ${item.reading_b}`);
      if (item.model_default) lines.push(`   Model default if unsettled: ${item.model_default}`);
      lines.push('');
    }
  }
  if (result.settled?.length) {
    lines.push(`Settled readings applied: ${result.settled.length}`);
  }
  if (result.out) {
    lines.push(`Wrote settled spec: ${result.out}`);
  } else if (result.items.length > 0) {
    if (!savedItems) lines.push('Run again with --json > items.json and review the saved list. The order and choices may change.');
    lines.push('Use the numbers in the saved list to write answers.json (e.g. {"1":"A","2":"B"}). Then run with --items <saved-list> --answers answers.json --out <settled.md>.');
  }
  return `${lines.join('\n')}\n`;
}

export async function cmdCheckSpec(positionals, flags, io, { env = process.env, runModel = null } = {}) {
  if (Number(env.MODULATOR_REVIEW_DEPTH) > 0) {
    throw new Error('A witness check or review cannot start check-spec.');
  }
  const specArg = flags.spec ?? positionals[0];
  if (!specArg) {
    throw new Error('Pass a specification path: modulator check-spec <spec.md> [--model <provider/model|auto>]');
  }
  if (flags.spec && positionals[0]) {
    throw new Error('Pass the specification either as a positional argument or with --spec, not both.');
  }
  if (flags.out && !flags.answers) {
    throw new Error('--out requires --answers <json> so only author-settled readings are written.');
  }
  if (flags.answers && !flags.items) {
    throw new Error('--answers requires --items <json>. Save the inspection with --json and answer the numbered items in that file.');
  }

  const maxItems = readMaxItems(flags['max-items']);
  const timeoutMs = readTimeout(flags['timeout-ms']);
  const spec = readUtf8File(specArg, 'spec');

  let items;
  let modelUsed = null;
  let costUsd = null;

  if (flags.items) {
    const parsed = readJsonFile(flags.items, 'items JSON');
    const rawItems = Array.isArray(parsed) ? parsed : parsed?.items;
    items = parseAmbiguityList(JSON.stringify({ items: rawItems }), { maxItems });
    if (items === null) throw new Error(`Items JSON ${resolve(flags.items)} does not contain a valid "items" array.`);
    modelUsed = typeof parsed?.model === 'string' ? parsed.model : null;
  } else {
    let chosen = flags.model ? String(flags.model).trim() : 'auto';
    if (chosen === 'auto') {
      const picked = await chooseStandaloneWitness({ env });
      if (!picked.model) {
        throw new Error(`${picked.reason} Pass --model <provider/model>, or configure a provider for Pi.`);
      }
      chosen = picked.model;
    } else if (!RE_MODEL_REFERENCE.test(chosen)) {
      throw new Error('Invalid --model. Expected <provider/model[:thinking]> or auto.');
    }
    modelUsed = chosen;

    const ac = new AbortController();
    const onSignal = () => ac.abort(new Error('Spec check cancelled.'));
    const onHangup = hangupStopsRun ? onSignal : () => {};
    // `on`, not `once`: Pi's file locks re-send a signal that has no other listener, which would end the process.
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    process.on('SIGHUP', onHangup);
    try {
      const repoRoot = flags.cwd ? resolve(String(flags.cwd)) : process.cwd();
      const repositoryContracts = extractRepositoryContracts(repoRoot, spec.text);
      const query = runModel ?? queryModelForAmbiguities;
      const res = await query({
        specText: spec.text,
        repositoryContracts,
        modelReference: chosen,
        maxItems,
        timeoutMs,
        signal: ac.signal,
      });
      items = res.items;
      costUsd = res.usage?.spend_usd ?? null;
    } catch (error) {
      throw new Error(redactText(error?.message ?? String(error)).text);
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      process.off('SIGHUP', onHangup);
    }
  }

  let settled = [];
  let outPath = null;
  if (flags.answers) {
    settled = resolveSettledAnswers(items, readJsonFile(flags.answers, 'answers JSON'));
    if (flags.out) {
      outPath = resolve(flags.out);
      writeSettledSpec(outPath, prependSettledReadings(spec.text, settled), flags.force);
    }
  }

  const result = {
    ok: true,
    spec: spec.path,
    model: modelUsed,
    cost_usd: costUsd,
    items,
    settled,
    out: outPath,
  };

  if (flags.json) {
    io.stdout(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    io.stdout(formatTextReport(result, flags.items));
  }
  return 0;
}
