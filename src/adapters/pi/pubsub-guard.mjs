/**
 * Zero-LLM (< 2ms) Patrick Eugster et al. (2003, ACM Computing Surveys) Topic-Mediated
 * Publish/Subscribe Event-Contract Slicer for `onToolResult` post-`edit`/`write` in
 * `src/adapters/pi/pi-hooks.mjs` (lines 1596-1675).
 *
 * Bridges space/flow decoupling where publishers (`src/services/*`) and subscribers
 * (`src/subscribers/*`, `src/projections/*`, `src/relays/*`) share ZERO direct ESM `import`
 * edges, communicating solely through an `EventEmitter`, domain event bus, or topic queue.
 */

import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, posix, relative, resolve } from 'node:path';

const SKIP_DIRS = new Set([
  '.git', 'node_modules', '_build', 'deps', 'dist', 'build', 'target',
  '.next', '.nuxt', '.cache', 'vendor', 'coverage', 'tmp',
]);
const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
const MAX_SCAN_FILES = 320;
const MAX_SCAN_BYTES = 160 * 1024;

function isTestPath(relPath) {
  return /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(relPath);
}

export function collectJsWorkspaceFilesFromDisk(cwd) {
  const files = new Map();
  const stack = [''];
  while (stack.length > 0 && files.size < MAX_SCAN_FILES) {
    const relDir = stack.pop();
    const absDir = relDir ? join(cwd, relDir) : cwd;
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name) && !ent.name.startsWith('.')) stack.push(rel);
        continue;
      }
      if (!ent.isFile() || !JS_EXTS.has(extname(ent.name).toLowerCase())) continue;
      const abs = join(cwd, rel);
      try {
        const st = lstatSync(abs);
        if (st.size > MAX_SCAN_BYTES) continue;
        const text = readFileSync(abs, 'utf8');
        if (!text.includes('\u0000')) files.set(rel, text);
      } catch {
        continue;
      }
      if (files.size >= MAX_SCAN_FILES) break;
    }
  }
  return files;
}

function toFilesMap(filesOrCwd) {
  if (filesOrCwd instanceof Map) return new Map(filesOrCwd);
  if (typeof filesOrCwd === 'string') return collectJsWorkspaceFilesFromDisk(filesOrCwd);
  if (filesOrCwd && typeof filesOrCwd === 'object') return new Map(Object.entries(filesOrCwd));
  return new Map();
}

function indexToLine(source, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function extractBalancedDelimited(text, openIdx, openCh, closeCh) {
  let depth = 0;
  let inStr = null;
  let esc = false;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch;
      continue;
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return text.slice(openIdx, i + 1);
    }
  }
  return text.slice(openIdx);
}

function splitTopLevelArgs(argListBody) {
  const args = [];
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let inStr = null;
  let esc = false;
  let start = 0;
  for (let i = 0; i < argListBody.length; i += 1) {
    const ch = argListBody[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch;
      continue;
    }
    if (ch === '(') depthParen += 1;
    else if (ch === ')') depthParen -= 1;
    else if (ch === '{') depthBrace += 1;
    else if (ch === '}') depthBrace -= 1;
    else if (ch === '[') depthBracket += 1;
    else if (ch === ']') depthBracket -= 1;
    else if (ch === ',' && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
      args.push(argListBody.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = argListBody.slice(start).trim();
  if (tail) args.push(tail);
  return args;
}

export function collectTopicConstants(filesMap) {
  const topicMap = new Map();
  for (const src of filesMap.values()) {
    const objRx = /(?:export\s+)?const\s+([A-Za-z0-9_$]+)\s*=\s*(?:Object\.freeze\s*\(\s*)?\{/g;
    for (const m of src.matchAll(objRx)) {
      const objName = m[1];
      const braceIdx = m.index + m[0].lastIndexOf('{');
      const block = extractBalancedDelimited(src, braceIdx, '{', '}');
      for (const pm of block.matchAll(/\b([A-Za-z0-9_$]+)\s*:\s*(['"`])([^'"`$]+)\2/g)) {
        topicMap.set(`${objName}.${pm[1]}`, pm[3]);
        if (/^[A-Z0-9_]+$/.test(pm[1])) topicMap.set(pm[1], pm[3]);
      }
    }
    for (const sm of src.matchAll(/(?:export\s+)?const\s+([A-Z][A-Z0-9_]{2,})\s*=\s*(['"`])([^'"`$]+)\2/g)) {
      topicMap.set(sm[1], sm[3]);
    }
  }
  return topicMap;
}

function resolveTopicExpr(expr, topicMap) {
  const t = String(expr ?? '').trim();
  const lit = /^(['"`])([^'"`$]+)\1$/.exec(t);
  if (lit) return { raw: t, canonical: lit[2] };
  if (topicMap.has(t)) return { raw: t, canonical: topicMap.get(t) };
  const tail = t.includes('.') ? t.split('.').pop() : null;
  if (tail && topicMap.has(tail)) return { raw: t, canonical: topicMap.get(tail) };
  return { raw: t, canonical: t };
}

function extractObjectTopAndNestedKeys(objLiteral) {
  const s = String(objLiteral ?? '').trim();
  if (!s.startsWith('{') || !s.endsWith('}')) return { topKeys: [], nestedByTop: new Map() };
  const entries = splitTopLevelArgs(s.slice(1, -1));
  const topKeys = [];
  const nestedByTop = new Map();

  for (const entry of entries) {
    if (!entry || entry.startsWith('...')) continue;
    const colonIdx = (() => {
      let dP = 0;
      let dB = 0;
      let dK = 0;
      let q = null;
      let esc = false;
      for (let i = 0; i < entry.length; i += 1) {
        const c = entry[i];
        if (q) {
          if (esc) esc = false;
          else if (c === '\\') esc = true;
          else if (c === q) q = null;
          continue;
        }
        if (c === '"' || c === "'" || c === '`') q = c;
        else if (c === '(') dP += 1;
        else if (c === ')') dP -= 1;
        else if (c === '{') dB += 1;
        else if (c === '}') dB -= 1;
        else if (c === '[') dK += 1;
        else if (c === ']') dK -= 1;
        else if (c === ':' && dP === 0 && dB === 0 && dK === 0) return i;
      }
      return -1;
    })();

    if (colonIdx === -1) {
      const idM = /^([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(entry.trim());
      if (idM) topKeys.push(idM[1]);
    } else {
      const rawKey = entry.slice(0, colonIdx).trim();
      const valExpr = entry.slice(colonIdx + 1).trim();
      const km = /^(?:(['"`])([^'"`]+)\1|([A-Za-z_$][A-Za-z0-9_$]*))$/.exec(rawKey);
      const keyName = km ? km[2] || km[3] : null;
      if (keyName) {
        topKeys.push(keyName);
        if (valExpr.startsWith('{') && valExpr.endsWith('}')) {
          const sub = extractObjectTopAndNestedKeys(valExpr);
          if (sub.topKeys.length > 0) nestedByTop.set(keyName, sub.topKeys);
        }
      }
    }
  }
  return { topKeys, nestedByTop };
}

function resolvePayloadObjectLiteral(sourceText, callIdx, payloadExpr) {
  const p = String(payloadExpr ?? '').trim();
  if (!p) return null;
  if (p.startsWith('{')) return p;
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(p)) {
    const prefix = sourceText.slice(Math.max(0, callIdx - 1800), callIdx);
    const declRx = new RegExp(`\\b(?:const|let|var)\\s+${p}\\s*=\\s*\\{`, 'g');
    let lastMatch = null;
    for (const m of prefix.matchAll(declRx)) lastMatch = m;
    if (lastMatch) {
      const absBrace = Math.max(0, callIdx - 1800) + lastMatch.index + lastMatch[0].lastIndexOf('{');
      return extractBalancedDelimited(sourceText, absBrace, '{', '}');
    }
  }
  return null;
}

export function extractPublishSites(sourceText, topicMap = new Map()) {
  const src = String(sourceText ?? '');
  const sites = [];
  const emitRx = /\b([A-Za-z0-9_$.]+)\.(emit|emitAsync|publish|publishAsync|dispatch|dispatchAsync|enqueue|notify)\s*\(/g;

  for (const m of src.matchAll(emitRx)) {
    const openParenIdx = m.index + m[0].lastIndexOf('(');
    const parenBlock = extractBalancedDelimited(src, openParenIdx, '(', ')');
    const args = splitTopLevelArgs(parenBlock.slice(1, -1));
    if (args.length < 1) continue;

    const topic = resolveTopicExpr(args[0], topicMap);
    const objLit = args[1] ? resolvePayloadObjectLiteral(src, m.index, args[1]) : null;
    const { topKeys, nestedByTop } = objLit
      ? extractObjectTopAndNestedKeys(objLit)
      : { topKeys: [], nestedByTop: new Map() };

    const preCall = src.slice(Math.max(0, m.index - 24), m.index);
    const isAsyncDispatch = /Async$/.test(m[2]) || /\bawait\s+$/.test(preCall);

    sites.push({
      method: m[2],
      topicRaw: topic.raw,
      topicCanonical: topic.canonical,
      topKeys,
      nestedByTop,
      isAsyncDispatch,
      line: indexToLine(src, m.index),
    });
  }
  return sites;
}

function findSubscribersForTopics(filesMap, publisherPath, topicMap, targetCanonicals) {
  const hits = [];
  const subRx = /\b([A-Za-z0-9_$.]+)\.(on|once|addListener|subscribe|register|handle)\s*\(/g;

  for (const [relPath, src] of filesMap.entries()) {
    if (relPath === publisherPath || isTestPath(relPath)) continue;
    for (const m of src.matchAll(subRx)) {
      const openParenIdx = m.index + m[0].lastIndexOf('(');
      const parenBlock = extractBalancedDelimited(src, openParenIdx, '(', ')');
      const args = splitTopLevelArgs(parenBlock.slice(1, -1));
      if (args.length < 2) continue;

      const subTopic = resolveTopicExpr(args[0], topicMap);
      if (!targetCanonicals.has(subTopic.canonical)) continue;

      const handlerText = args[1];
      const isAsyncHandler = /^\s*async\b/.test(handlerText) || (() => {
        if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(handlerText.trim())) {
          const fnRx = new RegExp(`\\basync\\s+function\\s+${handlerText.trim()}\\b|\\bconst\\s+${handlerText.trim()}\\s*=\\s*async\\b`);
          return fnRx.test(src);
        }
        return false;
      })();

      let resolvedHandlerBody = handlerText;
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(handlerText.trim())) {
        const fnName = handlerText.trim();
        const fnDecl = new RegExp(`(?:async\\s+)?function\\s+${fnName}\\s*\\([^)]*\\)\\s*\\{|const\\s+${fnName}\\s*=\\s*(?:async\\s*)?\\([^)]*\\)\\s*=>\\s*\\{`).exec(src);
        if (fnDecl) {
          const bIdx = fnDecl.index + fnDecl[0].lastIndexOf('{');
          resolvedHandlerBody = fnDecl[0] + extractBalancedDelimited(src, bIdx, '{', '}').slice(1);
        }
      }

      hits.push({
        path: relPath,
        line: indexToLine(src, m.index),
        method: m[2],
        topicRaw: subTopic.raw,
        topicCanonical: subTopic.canonical,
        isAsyncHandler,
        handlerBody: resolvedHandlerBody,
      });
    }
  }
  return hits;
}

export function analyzePubSubContractDelta(filesOrCwd, relPath, prevContent, nextContent) {
  if (!relPath || isTestPath(relPath) || !JS_EXTS.has(extname(relPath).toLowerCase())) {
    return null;
  }
  if (typeof prevContent !== 'string' || typeof nextContent !== 'string' || prevContent === nextContent) {
    return null;
  }

  const filesMap = toFilesMap(filesOrCwd);
  filesMap.set(relPath, nextContent);
  const topicMap = collectTopicConstants(filesMap);

  const prevSites = extractPublishSites(prevContent, topicMap);
  const postSites = extractPublishSites(nextContent, topicMap);
  if (prevSites.length === 0 && postSites.length === 0) return null;

  const groupSites = (sites) => {
    const byT = new Map();
    for (const s of sites) {
      if (!byT.has(s.topicCanonical)) {
        byT.set(s.topicCanonical, {
          topicCanonical: s.topicCanonical,
          topicRaw: s.topicRaw,
          topKeys: new Set(),
          nestedByTop: new Map(),
          hasSyncEmit: false,
          hasAsyncEmit: false,
        });
      }
      const g = byT.get(s.topicCanonical);
      for (const k of s.topKeys) g.topKeys.add(k);
      for (const [nk, nv] of s.nestedByTop.entries()) g.nestedByTop.set(nk, nv);
      if (s.isAsyncDispatch) g.hasAsyncEmit = true;
      else g.hasSyncEmit = true;
    }
    return byT;
  };

  const preByT = groupSites(prevSites);
  const postByT = groupSites(postSites);

  const droppedTopics = [...preByT.keys()].filter((t) => !postByT.has(t));
  const addedTopics = [...postByT.keys()].filter((t) => !preByT.has(t));

  const deltas = [];
  for (const [topic, preG] of preByT.entries()) {
    if (!postByT.has(topic)) {
      deltas.push({
        kind: 'topic_dropped',
        topic,
        droppedKeys: [...preG.topKeys],
        addedKeys: [],
        replacementTopics: addedTopics,
        postHasSyncEmit: [...postByT.values()].some((g) => g.hasSyncEmit),
      });
      continue;
    }
    const postG = postByT.get(topic);
    const droppedKeys = [...preG.topKeys].filter((k) => !postG.topKeys.has(k));
    const addedKeys = [...postG.topKeys].filter((k) => !preG.topKeys.has(k));
    if (droppedKeys.length > 0 || (preG.hasAsyncEmit && postG.hasSyncEmit)) {
      deltas.push({
        kind: 'payload_or_dispatch_changed',
        topic,
        droppedKeys,
        addedKeys,
        nestedByTop: postG.nestedByTop,
        replacementTopics: [],
        postHasSyncEmit: postG.hasSyncEmit && !postG.hasAsyncEmit,
      });
    }
  }

  // Also check newly added topics if existing subscribers on those topics are async while publisher uses sync .emit
  for (const topic of addedTopics) {
    const postG = postByT.get(topic);
    if (postG.hasSyncEmit && !postG.hasAsyncEmit) {
      deltas.push({
        kind: 'added_topic_sync_check',
        topic,
        droppedKeys: [],
        addedKeys: [...postG.topKeys],
        replacementTopics: [],
        postHasSyncEmit: true,
      });
    }
  }

  if (deltas.length === 0) return null;

  const targetTopics = new Set(deltas.map((d) => d.topic));
  const subs = findSubscribersForTopics(filesMap, relPath, topicMap, targetTopics);
  if (subs.length === 0) return null;

  const findings = [];
  for (const sub of subs) {
    const d = deltas.find((x) => x.topic === sub.topicCanonical);
    if (!d) continue;

    if (d.kind === 'topic_dropped') {
      const repl = d.replacementTopics.length
        ? `; publisher now emits [${d.replacementTopics.map((t) => `'${t}'`).join(', ')}]`
        : '; publisher no longer emits this topic';
      findings.push({
        subscriberPath: sub.path,
        line: sub.line,
        topic: sub.topicCanonical,
        detail: `${sub.path}:${sub.line} -> subscribes to superseded topic '${sub.topicCanonical}' (${sub.topicRaw})${repl}${sub.isAsyncHandler && d.postHasSyncEmit ? ' [async listener on sync .emit()]' : ''}`,
      });
      continue;
    }

    const referencedDropped = d.droppedKeys.filter((k) => new RegExp(`\\b${k}\\b`).test(sub.handlerBody));
    const asyncMismatch = sub.isAsyncHandler && d.postHasSyncEmit;

    if (referencedDropped.length > 0 || asyncMismatch) {
      const parts = [];
      if (referencedDropped.length > 0) {
        const addedDesc = d.addedKeys.length
          ? ` (publisher replaced with [${d.addedKeys.map((k) => (d.nestedByTop?.has(k) ? `${k}: { ${d.nestedByTop.get(k).join(', ')} }` : k)).join(', ')}])`
          : '';
        parts.push(`reads dropped payload key(s) [${referencedDropped.join(', ')}]${addedDesc}`);
      }
      if (asyncMismatch) {
        parts.push(`registers \`async\` handler while publisher calls un-awaited synchronous \`.emit()\``);
      }
      findings.push({
        subscriberPath: sub.path,
        line: sub.line,
        topic: sub.topicCanonical,
        detail: `${sub.path}:${sub.line} -> listener on '${sub.topicCanonical}' ${parts.join(' AND ')}`,
      });
    }
  }

  if (findings.length === 0) return null;

  const topicKey = [...new Set(findings.map((f) => f.topic))].sort().join(',');
  const key = `pubsub:${relPath}:${topicKey}`;

  const proseText =
    `\n\n[modulator: pubsub-contract-reminder] Event emission contract changed in ${relPath}. ` +
    `Search the repository for decoupled event listeners or subscribers on the affected topic(s) ` +
    `(which may share no direct import edge with ${relPath}) and update their payload field projections, ` +
    `topic bindings, or async dispatch handling before finishing.`;

  const sliceLines = findings.slice(0, 5).map((f) => `  - ${f.detail}`);
  const sliceText =
    `\n\n[modulator: pubsub-subscriber-contract] Event emission contract changed in ${relPath}; ` +
    `decoupled workspace subscribers (zero direct import edge) break on the old topic/payload contract:\n` +
    `${sliceLines.join('\n')}\n` +
    `Inspect and update decoupled subscriber handlers/dispatch before finishing.`;

  return {
    key,
    findings,
    proseText,
    sliceText,
  };
}

export function buildPubSubContractNote(cwd, rawEditedPath, prevContent, nextContent) {
  if (!cwd || !rawEditedPath || typeof prevContent !== 'string' || typeof nextContent !== 'string') {
    return null;
  }
  const rootAbs = resolve(cwd);
  const editedAbs = resolve(rootAbs, rawEditedPath);
  const relPath = posix.normalize(relative(rootAbs, editedAbs).replace(/\\/g, '/'));
  if (!relPath || relPath.startsWith('..') || !JS_EXTS.has(extname(relPath).toLowerCase()) || isTestPath(relPath)) {
    return null;
  }
  const delta = analyzePubSubContractDelta(rootAbs, relPath, prevContent, nextContent);
  if (!delta) return null;
  return {
    key: delta.key,
    text: delta.sliceText.trim(),
  };
}
