// Deterministic $0-LLM MESI partial-read state coherence radar for Pi builds.
// Tracks 1-indexed read windows per file and, when an `edit` modifies state fields or
// shared symbols in a partially read non-test file (>= 80 lines, >= 30% unread), surfaces
// unread peer methods/functions in the same file that share that state.

import { lstatSync, readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { countBraceDelta } from './fisheye-read.mjs';
import { indexLangDecls, langTokens } from '../lang-decls.mjs';
import { resolveInsideCheckout } from './observations.mjs';
import { isTestFilePath } from '../../habit-guards.mjs';

export const MIN_UNREAD_LINES = 80;
export const MIN_UNREAD_RATIO = 0.30;
const MAX_SNAPSHOT_BYTES = 512 * 1024;

const STOPWORDS = new Set([
  'src', 'lib', 'app', 'mjs', 'cjs', 'tsx', 'jsx', 'test', 'tests', 'spec',
  'export', 'import', 'from', 'default', 'function', 'async', 'await', 'const', 'let', 'var',
  'class', 'struct', 'enum', 'trait', 'type', 'interface', 'impl', 'def', 'defp', 'defmodule',
  'func', 'pub', 'fn', 'return', 'throw', 'raise', 'true', 'false', 'null', 'nil', 'none',
  'undefined', 'this', 'self', 'super', 'new', 'void', 'end', 'do', 'when', 'with', 'case',
  'cond', 'else', 'elif', 'then', 'for', 'while', 'switch', 'break', 'continue', 'try', 'catch',
  'get', 'set', 'calc', 'compute', 'build', 'make', 'create', 'handle', 'process', 'check',
  'verify', 'validate', 'format', 'render', 'parse', 'resolve', 'update', 'value', 'data',
  'item', 'items', 'list', 'map', 'index', 'error', 'result', 'state', 'opts', 'options',
  'params', 'args', 'config', 'ctx', 'context', 'req', 'res', 'conn', 'socket', 'assigns',
]);

const RE_JS_METHOD_OR_FN =
  /^\s*(?:export\s+)?(?:async\s+)?(?:function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^)]*)\)|([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^)]*)\)\s*\{)/;
const RE_EX_FN = /^\s*(defp?)\s+([a-z_][A-Za-z0-9_?!]*)\s*(\([^)]*\))?/;
const RE_PY_FN = /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/;
const CONTROL_KW = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'else', 'return', 'new']);

function splitLines(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const raw = text.replace(/\r\n/g, '\n').split('\n');
  if (raw.length > 1 && raw.at(-1) === '') raw.pop();
  return raw;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function readBoundedCheckoutText(cwd, targetPath, maxBytes = MAX_SNAPSHOT_BYTES) {
  const res = resolveInsideCheckout(cwd, targetPath);
  if (!res.ok) return null;
  try {
    const stat = lstatSync(res.absPath, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.size > maxBytes) return null;
    return readFileSync(res.absPath, 'utf8');
  } catch {
    return null;
  }
}

export function recordReadWindow(readDirectory, relPath, startLine, endLine) {
  if (!relPath || !Number.isFinite(startLine) || !Number.isFinite(endLine) || endLine < startLine) return;
  if (!readDirectory.has(relPath)) readDirectory.set(relPath, []);
  readDirectory.get(relPath).push([Math.max(1, Math.floor(startLine)), Math.floor(endLine)]);
}

// Pi appends pagination instructions outside the requested range. A stored
// preview can then retain disjoint source lines within that range.
export function recordDeliveredRead(readDirectory, storedReads, {
  cwd, path, startLine, limit, rawText, truncation, result,
}) {
  const lines = splitLines(rawText);
  let count = Math.min(lines.length, Number.isInteger(limit) ? limit : Infinity,
    truncation?.outputLines ?? Infinity);
  if (count <= 0) return 0;

  const origin = storedReads.get(path);
  if (origin) {
    // A saved read can outlive its checkout revision. Credit a reread only
    // where the original source still matches the retrieved slice.
    count = Math.min(count, origin.count - startLine + 1);
    if (count <= 0) return 0;
    path = origin.path;
    startLine += origin.startLine - 1;
    const current = splitLines(readBoundedCheckoutText(cwd, path));
    if (lines.slice(0, count).some((line, i) => line !== current[startLine + i - 1])) return 0;
  } else if (result?.storedArtifactPath) {
    storedReads.set(result.storedArtifactPath, { path, startLine, count });
  }
  if (result?.retainedReadLines) {
    for (const line of result.retainedReadLines) {
      if (line > count) continue;
      const at = startLine + line - 1;
      recordReadWindow(readDirectory, path, at, at);
    }
  } else {
    recordReadWindow(readDirectory, path, startLine, startLine + count - 1);
  }
  return count;
}

export function adjustReadWindowsAfterEdit(readDirectory, relPath, prevContent, nextContent) {
  const intervals = readDirectory.get(relPath);
  if (!intervals || intervals.length === 0) return;
  const a = splitLines(prevContent);
  const b = splitLines(nextContent);
  const delta = b.length - a.length;
  if (delta === 0) return;
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix += 1;
  const editStartLine = prefix + 1;
  const adjusted = intervals.map(([lo, hi]) => {
    if (hi < editStartLine) return [lo, hi];
    if (lo > editStartLine) return [Math.max(1, lo + delta), Math.max(1, hi + delta)];
    return [lo, Math.max(lo, hi + delta)];
  });
  readDirectory.set(relPath, adjusted);
}

export function computeUnreadCoverage(totalLines, readIntervals = []) {
  if (totalLines <= 0) return { unreadRanges: [], unreadCount: 0, unreadRatio: 0, readMask: new Uint8Array(1) };
  const readMask = new Uint8Array(totalLines + 1);
  for (const [lo, hi] of readIntervals) {
    const s = Math.max(1, lo);
    const e = Math.min(totalLines, hi);
    for (let i = s; i <= e; i += 1) readMask[i] = 1;
  }
  const unreadRanges = [];
  let unreadCount = 0;
  let curStart = null;
  for (let i = 1; i <= totalLines; i += 1) {
    if (!readMask[i]) {
      unreadCount += 1;
      if (curStart === null) curStart = i;
    } else if (curStart !== null) {
      unreadRanges.push([curStart, i - 1]);
      curStart = null;
    }
  }
  if (curStart !== null) unreadRanges.push([curStart, totalLines]);
  return { unreadRanges, unreadCount, unreadRatio: unreadCount / totalLines, readMask };
}

function extractModifiedTokens(relPath, prevContent, nextContent) {
  const oldLines = splitLines(prevContent);
  const newLines = splitLines(nextContent);
  const oldSet = new Set(oldLines.map((l) => l.trim()));
  const changedNew = newLines.filter((l) => !oldSet.has(l.trim()));
  if (changedNew.length === 0) return { stateProps: [], sharedTokens: [] };

  const ext = extname(relPath).toLowerCase();
  const isPy = ext === '.py';
  const isEx = ext === '.ex';

  const stateProps = [];
  const stateRe = isPy
    ? /\bself\.(_?[A-Za-z][A-Za-z0-9_]*)\b(?!\s*\()/g
    : /\bthis\.(_?[A-Za-z][A-Za-z0-9_$]*)\b(?!\s*\()/g;
  const seenState = new Set();
  for (const ln of changedNew) {
    for (const m of ln.matchAll(stateRe)) {
      const tok = `${isPy ? 'self' : 'this'}.${m[1]}`;
      if (!seenState.has(tok)) {
        seenState.add(tok);
        stateProps.push(tok);
      }
    }
  }

  const sharedTokens = [];
  const seenTok = new Set();
  if (isEx) {
    for (const ln of changedNew) {
      for (const m of ln.matchAll(/@([a-z_][a-z0-9_]{3,})\b|\b([a-z][a-z0-9_]{4,})\s*\(/g)) {
        const tok = m[1] ? `@${m[1]}` : m[2];
        if (!STOPWORDS.has(tok) && !seenTok.has(tok)) {
          seenTok.add(tok);
          sharedTokens.push(tok);
        }
      }
    }
  } else if (stateProps.length === 0) {
    const moduleDecls = new Set();
    for (const ln of newLines) {
      const dm = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]{3,})\b/.exec(ln);
      if (dm && !STOPWORDS.has(dm[1].toLowerCase())) moduleDecls.add(dm[1]);
    }
    for (const ln of changedNew) {
      for (const m of ln.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]{3,})\b/g)) {
        if (moduleDecls.has(m[1]) && !seenTok.has(m[1])) {
          seenTok.add(m[1]);
          sharedTokens.push(m[1]);
        }
      }
    }
  }

  return { stateProps: stateProps.slice(0, 6), sharedTokens: sharedTokens.slice(0, 8) };
}

// Do not attribute the next method's mutations to its neighbors. Bound the
// search even for an incomplete declaration in the middle of a repair.
function peerBody(lines, start, ext) {
  const limit = Math.min(lines.length, start + 128);
  const indent = lines[start].search(/\S/);
  if (ext === '.py' || ext === '.ex') {
    for (let i = start + 1; i < limit; i++) {
      const column = lines[i].search(/\S/);
      if (column < 0 || column > indent || lines[i][column] === '#') continue;
      if (ext === '.py' || /^\s*(?:end\b|def\w*\s|@)/.test(lines[i])) return lines.slice(start, i);
    }
    return lines.slice(start, limit);
  }
  if (/^\.[cm]?[jt]sx?$/.test(ext)) {
    let depth = 0;
    let opened = false;
    for (let i = start; i < limit; i++) {
      const line = i === start ? lines[i].slice(lines[i].indexOf(')') + 1) : lines[i];
      if (line.includes('{')) opened = true;
      depth += countBraceDelta(line);
      // A brace in a regex can throw off the count. Also require a closing
      // brace at the end of the declaration or on its outer indentation.
      if (opened && depth <= 0 && (i === start || line.search(/\S/) <= indent) &&
          /}\s*(?:[,;]\s*)?(?:\/\/.*)?$/.test(line)) {
        return lines.slice(start, i + 1);
      }
    }
  }
  return lines.slice(start, start + 32);
}

function scanUnreadPeers(relPath, nextContent, readMask, stateProps, sharedTokens) {
  const lines = splitLines(nextContent);
  const ext = extname(relPath).toLowerCase();
  const isEx = ext === '.ex';
  const isPy = ext === '.py';
  const peers = [];
  const seenNames = new Set();

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    if (readMask[lineNo]) continue;

    let name = null;
    let sig = null;
    if (isEx) {
      const m = RE_EX_FN.exec(lines[i]);
      if (!m) continue;
      name = m[2];
      sig = `${m[1]} ${m[2]}${m[3] || ''}`;
    } else if (isPy) {
      const m = RE_PY_FN.exec(lines[i]);
      if (!m) continue;
      name = m[1];
      sig = `${m[1]}(${m[2].trim()})`;
    } else {
      const m = RE_JS_METHOD_OR_FN.exec(lines[i]);
      if (!m) continue;
      name = m[1] || m[3];
      if (!name || CONTROL_KW.has(name)) continue;
      const params = (m[2] ?? m[4] ?? '').trim();
      sig = `${name}(${params.slice(0, 48)})`;
    }
    if (!name || seenNames.has(name)) continue;

    const bodyLines = peerBody(lines, i, ext);
    const bodyText = bodyLines.join('\n');

    if (stateProps.length > 0) {
      const mutates = new Set();
      const reads = new Set();
      const stateRe = isPy
        ? /\bself\.(_?[A-Za-z][A-Za-z0-9_]*)\b(?!\s*\()/g
        : /\bthis\.(_?[A-Za-z][A-Za-z0-9_$]*)\b(?!\s*\()/g;
      for (const bl of bodyLines) {
        for (const pm of bl.matchAll(stateRe)) {
          const tok = `${isPy ? 'self' : 'this'}.${pm[1]}`;
          const after = bl.slice(pm.index + pm[0].length);
          if (/^\s*(?:=(?!=)|[+-]=|\.(?:clear|delete|set|add|reset|push|splice)\s*\()/.test(after)) {
            mutates.add(tok);
          } else {
            reads.add(tok);
          }
        }
      }
      const total = new Set([...mutates, ...reads]);
      const touchesEdited = stateProps.some((p) => total.has(p));
      if (touchesEdited || total.size >= 2 || mutates.size >= 1) {
        seenNames.add(name);
        const parts = [];
        if (mutates.size) parts.push(`mutates: ${[...mutates].slice(0, 4).join(', ')}`);
        const readOnly = [...reads].filter((r) => !mutates.has(r));
        if (readOnly.length) parts.push(`reads: ${readOnly.slice(0, 4).join(', ')}`);
        peers.push({ lineNo, sig, detail: parts.join(' | '), priority: touchesEdited ? 2 : 1 });
      }
    } else if (sharedTokens.length > 0) {
      const matched = sharedTokens.filter((tok) => {
        if (tok.startsWith('@')) return bodyText.includes(tok);
        return new RegExp(`\\b${escapeRegExp(tok)}\\b`).test(bodyText);
      });
      if (matched.length > 0) {
        seenNames.add(name);
        peers.push({
          lineNo,
          sig,
          detail: `references: ${matched.slice(0, 4).join(', ')}`,
          priority: matched.length,
        });
      }
    }
  }

  peers.sort((a, b) => b.priority - a.priority || a.lineNo - b.lineNo);
  return peers.slice(0, 5);
}

// Go, PHP, C# and C++ are held to a stricter rule than the text scan above: a peer is a method
// of the same type which shares a field that the edit or the peer writes.
const GO_RECEIVER = /^func\s*\(\s*(?:([\p{L}_][\p{L}\p{N}_]*)\s+)?\*?\s*([\p{L}_][\p{L}\p{N}_]*)/u;
const GO_FIELD_LINE = /^\s*([\p{L}_][\p{L}\p{N}_]*(?:\s*,\s*[\p{L}_][\p{L}\p{N}_]*)*)[ \t]+(?!\/\/)[^\s=]/u;
const words = (text) => new Set(text.split(' '));
// Per language: what reaches a member, calls on a field that change it, and functions that
// change their first argument.
const STATE_LANGS = {
  go: {
    member: words('.'),
    mutators: words('push insert remove clear extend put add set pop drain take replace ' +
      'Push Insert Remove Clear Put Add Set Pop Delete Store Swap CompareAndSwap LoadOrStore LoadAndDelete'),
    changers: words('delete clear'),
  },
  php: {
    member: words('->'),
    mutators: words('add set push put pop remove delete clear reset append insert offsetSet offsetUnset'),
    changers: words('unset array_push array_pop array_shift array_unshift array_splice ' +
      'sort rsort usort uasort uksort asort arsort ksort krsort shuffle'),
  },
  cs: {
    member: words('.'),
    mutators: words('Add AddRange Insert Remove RemoveAt RemoveAll RemoveRange Clear TryAdd TryRemove ' +
      'Enqueue Dequeue TryDequeue Push Pop TryPop Set'),
    changers: new Set(),
  },
  cpp: {
    member: words('. ->'),
    mutators: words('push_back emplace_back push_front emplace try_emplace insert insert_or_assign erase ' +
      'clear resize assign swap push pop pop_back pop_front reset store fetch_add fetch_sub merge append'),
    changers: words('swap move sort stable_sort shuffle reverse iota fill'),
  },
};
const STATE_EXTS = new Map([['.go', 'go'], ['.php', 'php'], ['.cs', 'cs'],
  ...['.cpp', '.cc', '.cxx', '.hpp', '.hh', '.hxx', '.h'].map((ext) => [ext, 'cpp'])]);
const NAME = /^@?[\p{L}_]/u;
const TYPE_WORD = /^(?:class|struct|trait|interface|record|enum)$/i;
// Words that can stand before a name without declaring it.
const NOT_A_TYPE = words('return await throw in is new case out ref yield else typeof and or not as when ' +
  'do delete sizeof goto co_await co_return co_yield');
// `m_name` and `name_` are members by convention in C++.
const CPP_MEMBER = /^(?:m_\w+|[A-Za-z]\w*(?<!_)_)$/;

// For each opening bracket, the index of the one closing it.
function bracketMates(tokens) {
  const mate = [];
  const open = { '(': [], '[': [], '{': [] };
  const opens = { ')': '(', ']': '[', '}': '{' };
  tokens.forEach(({ t }, i) => {
    if (t === '(' || t === '[' || t === '{') open[t].push(i);
    else if (t === ')' || t === ']' || t === '}') {
      const from = open[opens[t]].pop();
      if (from !== undefined) mate[from] = i;
    }
  });
  return mate;
}

// The class-like bodies of a file, in the order they open.
function typeBodies(kind, tokens, mate) {
  const at = (i) => tokens[i]?.t ?? '';
  // Not `Foo::class`, `<class T>` or the constraint `where T : class`.
  const opensType = (i) => TYPE_WORD.test(at(i)) && !/^(?:::|->|\.|<|,|:)$/.test(at(i - 1));
  const types = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (!opensType(i)) continue;
    let name = at(i - 1) === 'new' ? at(i) : '';
    let named = Boolean(name);
    let arity = 0; // C# tells `Queue<T>` from `Queue`
    // The body is the first `{`; a `;` or `=` first means there is none.
    for (let k = i + 1; k < tokens.length; k += 1) {
      const t = at(k);
      if (t === '{') {
        if (name && types.at(-1)?.open !== k) types.push({ name, arity, open: k, close: mate[k] ?? tokens.length });
        break;
      }
      // Stopping at the next one keeps the whole pass linear.
      if (t === ';' || t === '=' || t === '}' || t === ')' || opensType(k)) break;
      if (t === '(' || t === '[') {
        // In C++ a parameter list here makes it a function which returns the type.
        if (kind === 'cpp' && t === '(' && named) break;
        k = mate[k] ?? tokens.length;
      } else if (/^(?::|<|where|extends|implements)$/.test(t)) {
        if (kind === 'cs' && t === '<' && !named) {
          arity = 1;
          for (let j = k + 1; j < tokens.length && !/^[>{;]$/.test(at(j)); j += 1) {
            if (at(j) === '[') j = mate[j] ?? tokens.length;
            else if (at(j) === ',') arity += 1;
          }
        }
        named = true;
      } else if (!named && NAME.test(t) && t !== 'final' && !TYPE_WORD.test(t)) name = t;
    }
  }
  return types;
}

function qualifiedName(parent, name) {
  return parent ? `${parent}::${name}` : name;
}

function typedScopes(kind, tokens, mate, types) {
  const at = (i) => tokens[i]?.t ?? '';
  const scopes = new Map(types.map((type) => [type.open, type]));
  const namespaceSeparator = { cpp: '::', cs: '.', php: '\\' }[kind];
  const around = [];
  const scopeAt = [];
  let fileNamespace = '';
  for (let i = 0; i < tokens.length; i += 1) {
    while (around.length && around.at(-1).close < i) around.pop();
    const parent = around.at(-1);
    if (at(i) === 'namespace' && !parent?.type && at(i - 1) !== 'using') {
      const parts = [];
      let j = i + 1;
      while (NAME.test(at(j))) {
        parts.push(at(j++));
        if (at(j) !== namespaceSeparator) break;
        j += 1;
      }
      const name = kind === 'cpp' && !parts.length ? '<anonymous>' : parts.join('::');
      if (at(j) === '{') {
        scopes.set(j, { namespace: qualifiedName(parent?.namespace ?? fileNamespace, name), close: mate[j] ?? tokens.length });
      } else if (at(j) === ';' && kind !== 'cpp') {
        fileNamespace = name;
      }
    }
    const scope = scopes.get(i);
    if (scope) {
      if (scope.name) {
        scope.namespace = parent?.namespace ?? fileNamespace;
        const name = scope.name === 'class' ? `class@${i}` : scope.name + (scope.arity ? `\`${scope.arity}` : '');
        scope.type = qualifiedName(parent?.type ?? scope.namespace, name);
      }
      around.push(scope);
    }
    scopeAt[i] = around.at(-1) ?? fileNamespace;
  }
  return scopeAt;
}

// Words that end a return type or stand before it, and so never qualify a name.
const CPP_BUILTIN = /^(?:void|bool|char|char8_t|char16_t|char32_t|wchar_t|short|int|long|signed|unsigned|float|double|auto|const|volatile|inline|constexpr|consteval)$/;

// Resolve out-of-line C++ methods to the same qualified identity as inline methods.
function cppOwner(tokens, end, namespace, knownTypes) {
  const at = (i) => tokens[i]?.t ?? '';
  const parts = [];
  for (let i = end; i >= 0;) {
    if (at(i) === '>') {
      let depth = 1;
      while (i > 0 && depth) {
        i -= 1;
        depth += at(i) === '>' ? 1 : at(i) === '<' ? -1 : 0;
      }
      i -= 1;
    }
    if (!NAME.test(at(i))) break;
    parts.unshift(at(i));
    if (at(i - 1) !== '::') break;
    i -= 2;
    // `void ::A::Queue::Reset()` starts at the global scope.
    if (CPP_BUILTIN.test(at(i)) || !(NAME.test(at(i)) || at(i) === '>')) return parts.join('::');
  }
  const name = parts.join('::');
  const local = qualifiedName(namespace, name);
  let candidate = local;
  for (let parent = namespace; parent;) {
    if (knownTypes.has(candidate)) return candidate;
    parent = parent.slice(0, Math.max(0, parent.lastIndexOf('::')));
    candidate = qualifiedName(parent, name);
  }
  return knownTypes.has(name) ? name : local;
}

// The methods of each type, and into `fieldDecls` the fields that types declare in this file.
function typedMethods(kind, decls, tokens, mate, first, fieldDecls) {
  const at = (i) => tokens[i]?.t ?? '';
  const methods = [];
  const types = typeBodies(kind, tokens, mate);
  const scopeAt = typedScopes(kind, tokens, mate, types);
  const knownTypes = new Set(types.map(({ type }) => type));
  for (const type of types) declaredFields(kind, type.type, tokens, mate, type.open, fieldDecls);
  for (const decl of decls) {
    // The name stands in the header, outside any brackets.
    let i = first[decl.startLine] ?? tokens.length;
    while (i < tokens.length && at(i) !== decl.name && at(i) !== '{' && at(i) !== ';') {
      i = (at(i) === '(' || at(i) === '[' ? mate[i] ?? tokens.length : i) + 1;
    }
    if (at(i) !== decl.name) continue;
    const scope = scopeAt[i];
    let type = scope?.type;
    if (kind === 'cpp' && at(i - 1) === '::') {
      const namespace = typeof scope === 'string' ? scope : scope.namespace;
      type = cppOwner(tokens, i - 2, namespace, knownTypes);
    }
    if (!type) continue;
    const ctor = kind === 'php' ? /^__construct$/i.test(decl.name) : decl.name === type.split('::').at(-1).replace(/`\d+$/, '');
    methods.push({ ...decl, type, ctor });
  }
  return methods;
}

// Fields declared directly in the type body that opens at `open`.
function declaredFields(kind, type, tokens, mate, open, fieldDecls) {
  const at = (i) => tokens[i]?.t ?? '';
  const end = mate[open] ?? tokens.length;
  let no = false; // the statement cannot declare a field
  let value = false; // past its `=`
  let angles = 0; // generic arguments in the declaration
  let time = false; // its type answers changes with a new value
  const add = (i) => {
    const name = at(i).replace(/^\$/, '');
    if (NAME.test(name)) fieldDecls.set(`${type}.${name}`, { line: tokens[i].line, time, typed: at(i - 1) === name });
  };
  for (let i = open + 1; i < end; i += 1) {
    const t = at(i);
    if (t === '(' || t === '[') {
      no ||= t === '(' && !value;
      i = mate[i] ?? end;
    } else if (kind === 'php') {
      if (t === '{') i = mate[i] ?? end;
      else if (t[0] === '$' && /^[=;,]$/.test(at(i + 1))) add(i);
    } else if (t === ';') {
      if (!no && !value) add(i - 1);
      no = value = time = false;
      angles = 0;
    } else if (t === '<' && !value) {
      angles += 1;
    } else if (t === '>' && angles) {
      angles -= 1;
    } else if (t === ',' && !angles && !no && NAME.test(at(i + 1)) && /^[=;,]$/.test(at(i + 2))) {
      if (!value) add(i - 1);
      value = false;
    } else if (t === '{') {
      const close = mate[i] ?? end;
      if (value) i = close;
      else {
        // An auto-property in C#, a brace initializer in C++.
        const holds = kind === 'cs' ? /^(?:get|set|init)$/.test(at(i + 1)) && at(i + 2) === ';' : at(close + 1) === ';';
        if (!no && holds) add(i - 1);
        i = close;
        no = time = false;
      }
    } else if (t === '=') {
      if (!no && !value) add(i - 1);
      value = true;
    } else if (/^(?:=>|const|using|delegate|event|typedef|operator|class|struct|enum|interface|record|namespace|friend)$/.test(t)) {
      no = true;
    } else if (/^(?:DateTime(?:Offset)?|TimeSpan|Immutable\w+)$/.test(t)) time = true;
  }
}

function scanState(ext, prevContent, nextContent, readMask) {
  const kind = STATE_EXTS.get(ext);
  const lang = STATE_LANGS[kind];
  const none = { touched: [], peers: [] };
  const prev = splitLines(prevContent);
  const lines = splitLines(nextContent);
  // Changed lines are those the edit added or rewrote, not ones that only moved within its span.
  let head = 0;
  while (head < prev.length && head < lines.length && prev[head] === lines[head]) head += 1;
  let tail = 0;
  while (tail < prev.length - head && tail < lines.length - head && prev.at(-1 - tail) === lines.at(-1 - tail)) tail += 1;
  const old = new Map();
  for (const line of prev.slice(head, prev.length - tail)) old.set(line.trim(), (old.get(line.trim()) ?? 0) + 1);
  const changed = new Set();
  for (let i = head; i < lines.length - tail; i += 1) {
    const left = old.get(lines[i].trim());
    if (left) old.set(lines[i].trim(), left - 1);
    else changed.add(i + 1);
  }

  const allTokens = langTokens(ext, lines);
  const decls = indexLangDecls(ext, lines, allTokens);
  const mate = bracketMates(allTokens);
  const first = [];
  const past = [];
  allTokens.forEach(({ line }, i) => {
    first[line] ??= i;
    past[line] = i + 1;
  });

  const fieldDecls = new Map(); // `Type.field` -> { line, time, typed }
  let methods = [];
  if (kind === 'go') {
    for (const decl of decls) {
      const receiver = GO_RECEIVER.exec(decl.sig);
      if (receiver) {
        methods.push({ ...decl, receiver: receiver[1], type: receiver[2] });
      } else if (/\bstruct\b/.test(decl.sig)) {
        for (let line = decl.startLine + 1; line < decl.endLine; line += 1) {
          const field = GO_FIELD_LINE.exec(lines[line - 1]);
          const time = /\btime\.Time\b/.test(lines[line - 1]);
          for (const name of field?.[1].split(',') ?? []) fieldDecls.set(`${decl.name}.${name.trim()}`, { line, time });
        }
      }
    }
  } else {
    methods = typedMethods(kind, decls, allTokens, mate, first, fieldDecls);
  }
  // Minified code puts many methods on one line, and each would be read in full.
  const span = (method) => past[method.endLine] - first[method.startLine];
  if (methods.reduce((sum, method) => sum + span(method), 0) > 2 * allTokens.length) return none;
  const methodKeys = new Set(methods.map((method) => `${method.type}.${method.name}`));

  // Each field access in one method, and whether the code around it writes it.
  const usesOf = (method) => {
    const { receiver, type } = method;
    const base = first[method.startLine];
    const tokens = allTokens.slice(base, past[method.endLine]);
    const at = (i) => tokens[i]?.t ?? '';
    const closing = (i) => Math.min((mate[base + i] ?? Infinity) - base, tokens.length - 1);
    const declared = (name) => fieldDecls.get(`${type}.${name}`);
    // A name alone is a field if the type declares it here, or C++ convention says so.
    const bare = (name) => (kind === 'cs' || kind === 'cpp') && NAME.test(name) &&
      (declared(name) ? !declared(name).typed : kind === 'cpp' && CPP_MEMBER.test(name));
    // A parameter or local of the same name hides the field for the whole method.
    const hidden = new Set();
    if (kind === 'cs' || kind === 'cpp') {
      tokens.forEach(({ t }, i) => {
        if (!bare(t) || /^(?:\.|->|::)$/.test(at(i - 1))) return;
        // `Type *name` declares; `return *name` and `(&name` do not.
        let j = i - 1;
        while (at(j) === '*' || at(j) === '&') j -= 1;
        const before = at(j);
        const after = at(i + 1);
        const typed = /^[>\]?]$/.test(before)
          ? /^[=;,){]$/.test(after) || (after === ':' && before !== '?')
          : NAME.test(before) && !NOT_A_TYPE.has(before) && /^(?:[=;,){([:]|in)$/.test(after);
        if (typed || after === '=>') hidden.add(t);
      });
    }
    // The access that starts at `i`: the token holding the field, the field, and how it is written.
    const accessAt = (i) => {
      const t = at(i);
      const before = at(i - 1);
      const dot = at(i + 1);
      if (kind === 'go') return t === receiver && before !== '.' && dot === '.' && [i + 2, at(i + 2), `${receiver}.${at(i + 2)}`];
      if (kind === 'php') {
        if (t === '$this') return dot === '->' && [i + 2, at(i + 2), `$this->${at(i + 2)}`];
        const name = at(i + 2);
        return /^(?:self|static)$/i.test(t) && dot === '::' && name[0] === '$' && [i + 2, name.slice(1), `${t}::${name}`];
      }
      const arrow = kind === 'cs' ? '.' : '->';
      if (t === 'this') return dot === arrow && [i + 2, at(i + 2), `this${arrow}${at(i + 2)}`];
      if (!bare(t) || hidden.has(t) || /^(?:\.|->|::)$/.test(before) || dot === '(' || dot === '::' || NAME.test(dot)) return null;
      // A named argument.
      if (dot === ':' && /^[(,]$/.test(before)) return null;
      // A member named in an object initializer belongs to the object being made.
      if (dot === '=' && /^[{,(]$/.test(before)) {
        let k = i + 2;
        while (k < tokens.length && !/^[,;})]$/.test(at(k))) k = (/^[([{]$/.test(at(k)) ? closing(k) : k) + 1;
        if (at(k) !== ';') return null;
      }
      return [i, t, t];
    };
    const uses = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const access = accessAt(i);
      if (!access) continue;
      const [nameAt, field, label] = access;
      const key = `${type}.${field}`;
      // Not a field: a type assertion, a call or a method value such as `r.handle`.
      if (!NAME.test(field) || at(nameAt + 1) === '(' || (kind !== 'php' && methodKeys.has(key))) continue;
      // Step over `[k]`, `.g` and further assignment targets (`r.a, err =`) to what acts on the field.
      let k = nameAt + 1;
      let listed = false;
      // Bounded, so a long list of targets is not walked once from each of them.
      for (let steps = 0; steps < 32; steps += 1) {
        if (at(k) === '[') k = closing(k) + 1;
        else if (kind === 'cs' && /^[?!]$/.test(at(k)) && /^[.[]$/.test(at(k + 1))) k += 1;
        else if (lang.member.has(at(k)) && at(k + 2) !== '(') k += 2;
        else if (kind === 'go' && at(k) === ',') {
          k += at(k + 1) === '*' ? 3 : 2;
          listed = true;
        } else break;
      }
      const called = !listed && lang.member.has(at(k)) ? at(k + 1) : '';
      const operator = at(k) + at(k + 1);
      const before = at(i - 1);
      const write =
        (before === '(' && lang.changers.has(at(i - 2))) ||
        // The address is handed out, unless only to be compared.
        (before === '&' && /^(?:[(,=:{[]|return)$/.test(at(i - 2)) && !/^[!=]=$/.test(at(k))) ||
        (kind === 'cs' && (before === 'ref' || before === 'out')) ||
        // `++x`; Go has only the form after the name.
        (kind !== 'go' && /^[+-]$/.test(before) && at(i - 2) === before) ||
        (called
          // A `time.Time.Add` or an immutable collection returns a new value.
          ? lang.mutators.has(called) && !(declared(field)?.time && (kind === 'cs' || called === 'Add'))
          : at(k) === '=' || /^(?:(?:[-+*/%&|^]|<<|>>)=|\+\+|--|\.=)$/.test(operator) ||
            /^(?:&\^=|\?\?=)$/.test(operator + at(k + 2)));
      uses.push({ field, key, label, line: tokens[nameAt].line, write });
      i = nameAt;
    }
    return uses;
  };

  const changedThrough = [0]; // changed lines up to each line
  for (let line = 1; line <= lines.length; line += 1) changedThrough[line] = changedThrough[line - 1] + changed.has(line);
  const edited = new Map(); // `Type.field` -> { write, name }
  const editedMethods = new Set();
  for (const method of methods) {
    if (changedThrough[method.endLine] === changedThrough[method.startLine - 1]) continue;
    editedMethods.add(method);
    for (const use of usesOf(method)) {
      if (!changed.has(use.line)) continue;
      edited.set(use.key, { write: use.write || edited.get(use.key)?.write, name: use.label });
    }
  }
  // Outside methods only a changed field declaration counts.
  for (const [key, { line }] of fieldDecls) if (changed.has(line) && !edited.has(key)) edited.set(key, {});
  if (!edited.size) return none;
  const names = new Set([...edited.keys()].map((key) => key.slice(key.indexOf('.') + 1)));
  const named = ({ t }) => names.has(t[0] === '$' && kind === 'php' ? t.slice(1) : t);
  // Most methods name none of the fields, which is cheap to see.
  const mentions = (method) => {
    for (let i = first[method.startLine]; i < past[method.endLine]; i += 1) if (named(allTokens[i])) return true;
    return false;
  };

  const peers = [];
  for (const method of methods) {
    if (method.ctor || editedMethods.has(method) || readMask[method.startLine] || !mentions(method)) continue;
    const uses = usesOf(method).filter((use) => edited.has(use.key));
    const written = new Set(uses.filter((use) => use.write).map((use) => use.field));
    // Two readers of a field that nothing here writes are not coupled.
    const coupled = uses.filter((use) => written.has(use.field) || edited.get(use.key).write);
    if (!coupled.some((use) => !readMask[use.line])) continue;
    const shared = [...new Set(coupled.map((use) => use.field))];
    const labels = new Map(coupled.map((use) => [use.field, use.label]));
    peers.push({
      lineNo: method.startLine,
      sig: method.sig.replace(/\($/, '(…)'),
      detail: [['mutates', shared.filter((f) => written.has(f))], ['reads', shared.filter((f) => !written.has(f))]]
        .filter(([, fields]) => fields.length)
        .map(([verb, fields]) => `${verb}: ${fields.slice(0, 4).map((f) => labels.get(f)).join(', ')}`)
        .join(' | '),
      writes: written.size > 0,
      count: shared.length,
      touched: shared.map((field) => edited.get(`${method.type}.${field}`).name ?? labels.get(field)),
    });
  }
  peers.sort((a, b) => b.writes - a.writes || b.count - a.count || a.lineNo - b.lineNo);
  const top = peers.slice(0, 5);
  return { touched: [...new Set(top.flatMap((peer) => peer.touched))], peers: top };
}

export function buildUnreadCoherenceNote(relPath, prevContent, nextContent, readDirectory) {
  if (!relPath || isTestFilePath(relPath) || typeof prevContent !== 'string' || typeof nextContent !== 'string') {
    return null;
  }
  const ext = extname(relPath).toLowerCase();
  // Only these have a scan: the state scan, and a text scan that would take any other language for JavaScript.
  if (!STATE_EXTS.has(ext) && !/^\.(?:ex|py|[cm]?[jt]s|[jt]sx|vue|svelte)$/.test(ext)) return null;
  const totalLines = splitLines(nextContent).length;
  if (totalLines < MIN_UNREAD_LINES) return null;

  const cov = computeUnreadCoverage(totalLines, readDirectory.get(relPath) ?? []);
  if (cov.unreadRatio < MIN_UNREAD_RATIO) return null;

  let touched;
  let peers;
  if (STATE_EXTS.has(ext)) {
    ({ touched, peers } = scanState(ext, prevContent, nextContent, cov.readMask));
  } else {
    const { stateProps, sharedTokens } = extractModifiedTokens(relPath, prevContent, nextContent);
    if (stateProps.length === 0 && sharedTokens.length === 0) return null;
    peers = scanUnreadPeers(relPath, nextContent, cov.readMask, stateProps, sharedTokens);
    touched = stateProps.length ? stateProps : sharedTokens;
  }
  if (peers.length === 0) return null;

  const pct = Math.round(cov.unreadRatio * 100);
  const rangeTxt = cov.unreadRanges.slice(0, 4).map(([a, b]) => `${a}-${b}`).join(', ');
  const touchedTxt = touched.slice(0, 3).join(', ');
  const bullets = peers.map((p) => `  - L${p.lineNo}: ${p.sig} — ${p.detail}`);
  const jumpOffset = Math.max(1, peers[0].lineNo - 3);

  return {
    key: `${relPath}:${peers.map((p) => p.lineNo).join(',')}`,
    text: [
      `State coherence radar — you edited (${touchedTxt}) in ${relPath} while lines ${rangeTxt} (${pct}% of ${totalLines} lines) remain unread. Unread peer methods/functions:`,
      ...bullets,
      `Read ${relPath} around offset ${jumpOffset} if these peer functions must stay coherent with your change.`,
    ].join('\n'),
  };
}
