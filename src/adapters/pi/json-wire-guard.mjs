// Deterministic $0-LLM (<2ms) Herlihy & Liskov (1982 TOPLAS) JSON wire-boundary guard.
// Fires strictly when an edit to an exported JS/TS producer introduces a non-JSON-idempotent
// runtime value (`Set`, `Map`, `BigInt`, `Date`, `RegExp`, `Uint8Array`, or non-`toJSON()`
// workspace class instance) whose untouched direct or barrel-aliased consumer crosses a
// plain `JSON.stringify` / `JSON.parse` / `.json()` wire sink without a custom replacer.

import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { isTestFilePath } from '../../habit-guards.mjs';

const SKIP_DIRS = new Set([
  '.git', 'node_modules', '_build', 'deps', 'dist', 'build', 'target',
  '.next', '.nuxt', '.cache', 'vendor', 'coverage', 'tmp',
]);
const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
const MAX_SCAN_FILES = 320;
const MAX_SCAN_BYTES = 160 * 1024;

const BUILTIN_CTOR_EXCLUDE = new Set([
  'Set', 'Map', 'Date', 'RegExp', 'Uint8Array', 'Array', 'Object',
  'Number', 'String', 'Boolean', 'Promise', 'URL',
]);

const RE_NON_JSON_CODEC = /\b(?:SuperJSON|superjson|devalue|structuredClone)\b/;

function collectJsWorkspaceFiles(cwd) {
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

function resolveRelativeJs(fromFile, spec, fileSet) {
  if (!spec.startsWith('.')) return null;
  const dir = fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')) : '';
  const out = [];
  for (const seg of `${dir}/${spec}`.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  const stem = out.join('/');
  const candidates = [
    stem,
    stem.replace(/\.js$/, '.ts'),
    stem.replace(/\.mjs$/, '.mts'),
    `${stem}.mjs`, `${stem}.js`, `${stem}.ts`, `${stem}.tsx`, `${stem}.cjs`,
    `${stem}/index.mjs`, `${stem}/index.js`, `${stem}/index.ts`,
  ];
  return candidates.find((c) => fileSet.has(c)) ?? null;
}

function extractBalancedBlock(text, openBraceIdx) {
  let depth = 0;
  let inStr = null;
  let esc = false;
  for (let i = openBraceIdx; i < text.length; i += 1) {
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
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(openBraceIdx, i + 1);
    }
  }
  return text.slice(openBraceIdx);
}

function collectNonToJsonClasses(filesMap) {
  const nonJson = new Set();
  for (const src of filesMap.values()) {
    for (const m of src.matchAll(/\bclass\s+([A-Z][A-Za-z0-9_$]*)\s*(?:extends\s+[A-Za-z0-9_$]+\s*)?\{/g)) {
      const cls = m[1];
      if (cls.endsWith('Error')) continue;
      const body = extractBalancedBlock(src, m.index + m[0].lastIndexOf('{'));
      if (!/\btoJSON\s*\(/.test(body)) nonJson.add(cls);
    }
  }
  return nonJson;
}

export function extractExportedWireProfiles(sourceText, nonJsonClasses = new Set()) {
  const profiles = new Map();
  const src = String(sourceText ?? '');
  const fnRx =
    /export\s+(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\([^)]*\)\s*\{|export\s+const\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>\s*\{/g;

  for (const m of src.matchAll(fnRx)) {
    const fnName = m[1] || m[2];
    const body = extractBalancedBlock(src, m.index + m[0].lastIndexOf('{'));
    const wireTypes = new Set();
    if (/\bnew\s+Set\s*\(/.test(body)) wireTypes.add('Set');
    if (/\bnew\s+Map\s*\(/.test(body)) wireTypes.add('Map');
    if (/\bBigInt\s*\(|\b\d+n\b/.test(body)) wireTypes.add('BigInt');
    if (/\bnew\s+Date\s*\(/.test(body)) wireTypes.add('Date');
    if (/\bnew\s+RegExp\s*\(/.test(body)) wireTypes.add('RegExp');
    if (/\bnew\s+Uint8Array\s*\(|\bUint8Array\.from\s*\(/.test(body)) wireTypes.add('Uint8Array');

    for (const cm of body.matchAll(/\bnew\s+([A-Z][A-Za-z0-9_$]*)\s*\(/g)) {
      const cls = cm[1];
      const prefix = body.slice(Math.max(0, cm.index - 10), cm.index);
      if (/\bthrow\s+$/.test(prefix) || cls.endsWith('Error')) continue;
      if (!BUILTIN_CTOR_EXCLUDE.has(cls) && nonJsonClasses.has(cls)) {
        wireTypes.add(`ClassInstance:${cls}`);
      }
    }
    profiles.set(fnName, { fnName, wireTypes: [...wireTypes].sort() });
  }
  return profiles;
}

function hasCustomJsonReplacer(source) {
  for (const m of String(source ?? '').matchAll(/\bJSON\.stringify\s*\(/g)) {
    const openIdx = m.index + m[0].lastIndexOf('(');
    let depth = 0;
    let inStr = null;
    let esc = false;
    let topCommas = 0;
    let secondArgStart = -1;
    let secondArgEnd = -1;
    for (let i = openIdx; i < source.length; i += 1) {
      const ch = source[i];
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
      if (ch === '(' || ch === '{' || ch === '[') depth += 1;
      else if (ch === ')' || ch === '}' || ch === ']') {
        depth -= 1;
        if (depth === 0) {
          if (secondArgStart >= 0 && secondArgEnd < 0) secondArgEnd = i;
          break;
        }
      } else if (ch === ',' && depth === 1) {
        topCommas += 1;
        if (topCommas === 1) secondArgStart = i + 1;
        else if (topCommas === 2) secondArgEnd = i;
      }
    }
    if (secondArgStart >= 0) {
      const arg2 = source.slice(secondArgStart, secondArgEnd >= 0 ? secondArgEnd : source.length).trim();
      if (arg2 && arg2 !== 'null' && arg2 !== 'undefined') return true;
    }
  }
  return false;
}

function findTransitiveConsumers(editedPath, fnName, filesMap) {
  const fileSet = new Set(filesMap.keys());
  const providerSymbols = new Map([[editedPath, new Set([fnName])]]);

  for (const [p, src] of filesMap.entries()) {
    if (p === editedPath) continue;
    for (const m of src.matchAll(/export\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
      if (resolveRelativeJs(p, m[2], fileSet) !== editedPath) continue;
      for (const spec of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
        const sm = /^([A-Za-z0-9_$]+)(?:\s+as\s+([A-Za-z0-9_$]+))?$/.exec(spec);
        if (sm && sm[1] === fnName) {
          if (!providerSymbols.has(p)) providerSymbols.set(p, new Set());
          providerSymbols.get(p).add(sm[2] || sm[1]);
        }
      }
    }
    for (const m of src.matchAll(/export\s*\*\s*from\s*['"]([^'"]+)['"]/g)) {
      if (resolveRelativeJs(p, m[1], fileSet) === editedPath) {
        if (!providerSymbols.has(p)) providerSymbols.set(p, new Set());
        providerSymbols.get(p).add(fnName);
      }
    }
  }

  const consumers = [];
  for (const [p, src] of filesMap.entries()) {
    if (p === editedPath || isTestFilePath(p)) continue;
    const localNames = new Set();
    for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
      const target = resolveRelativeJs(p, m[2], fileSet);
      const allowed = target ? providerSymbols.get(target) : null;
      if (!allowed) continue;
      for (const spec of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
        const sm = /^([A-Za-z0-9_$]+)(?:\s+as\s+([A-Za-z0-9_$]+))?$/.exec(spec);
        if (sm && allowed.has(sm[1])) localNames.add(sm[2] || sm[1]);
      }
    }
    if (localNames.size > 0) consumers.push({ path: p, source: src, localNames: [...localNames] });
  }
  return consumers;
}

export function buildJsonWireBoundaryNote(cwd, relPath, prevContent, nextContent) {
  if (!cwd || !relPath || isTestFilePath(relPath) || !JS_EXTS.has(extname(relPath).toLowerCase())) {
    return null;
  }
  if (typeof prevContent !== 'string' || typeof nextContent !== 'string') return null;

  const quickPre = extractExportedWireProfiles(prevContent);
  const quickPost = extractExportedWireProfiles(nextContent);
  let hasNewBuiltinOrCtor = false;
  for (const [fnName, post] of quickPost.entries()) {
    const pre = quickPre.get(fnName);
    if (!pre) continue;
    if (post.wireTypes.some((t) => !pre.wireTypes.includes(t))) {
      hasNewBuiltinOrCtor = true;
      break;
    }
  }
  if (!hasNewBuiltinOrCtor && !/\bnew\s+[A-Z][A-Za-z0-9_$]*\s*\(/.test(nextContent)) return null;

  const filesMap = collectJsWorkspaceFiles(cwd);
  filesMap.set(relPath, nextContent);
  const nonJsonClasses = collectNonToJsonClasses(filesMap);

  const preProfiles = extractExportedWireProfiles(prevContent, nonJsonClasses);
  const postProfiles = extractExportedWireProfiles(nextContent, nonJsonClasses);

  for (const [fnName, post] of postProfiles.entries()) {
    const pre = preProfiles.get(fnName);
    if (!pre) continue;
    const addedTypes = post.wireTypes.filter((t) => !pre.wireTypes.includes(t));
    if (addedTypes.length === 0) continue;

    const consumers = findTransitiveConsumers(relPath, fnName, filesMap);
    const sinkHits = [];
    for (const c of consumers) {
      if (RE_NON_JSON_CODEC.test(c.source) || hasCustomJsonReplacer(c.source)) continue;
      const lines = c.source.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        if (/\bJSON\.(?:stringify|parse)\s*\(|\.(?:json)\s*\(/.test(lines[i])) {
          sinkHits.push({
            path: c.path,
            line: i + 1,
            alias: c.localNames[0],
            snippet: lines[i].trim().slice(0, 110),
          });
        }
      }
    }

    if (sinkHits.length === 0) continue;
    const typesText = addedTypes.join(', ');
    const lines = sinkHits
      .slice(0, 6)
      .map((s) => `  - ${s.path}:${s.line} (via \`${s.alias}\`): ${s.snippet}`);
    return {
      key: `${relPath}:${fnName}:${typesText}:${sinkHits.map((s) => `${s.path}:${s.line}`).join(',')}`,
      text: [
        `[Modulator: JSON Wire-Boundary Drift] \`${fnName}\` (${relPath}) introduced non-JSON-idempotent type(s) [${typesText}] (Set/Map erase to "{}", BigInt throws in JSON.stringify, Date/Uint8Array/classes lose prototype) reaching ${sinkHits.length} plain JSON wire sink(s):`,
        ...lines,
        'Convert to JSON-safe values at the boundary (or add toJSON()/replacer+reviver) so serialization stays lossless.',
      ].join('\n'),
    };
  }

  return null;
}
