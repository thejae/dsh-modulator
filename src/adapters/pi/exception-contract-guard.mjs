// Deterministic $0-LLM (<2ms) Goodenough (1975) / Liskov-Wing (1994) exception-contract post-edit guard.
// Fires strictly when an exported JS/TS function either:
//   Mode A: changes its thrown domain error class / `.code` discriminant while sibling callers
//           still match the dropped class or error code in catch filters; or
//   Mode B: transitions from returning `null`/`false`/`undefined` to throwing a domain error
//           while sibling callers invoke it outside any `try { ... } catch` block.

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

const BUILTIN_VALIDATION_ERRORS = new Set([
  'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'URIError',
]);

function escapeRx(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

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

function collectWorkspaceErrorClassCodes(filesMap) {
  const classToCode = new Map();
  for (const src of filesMap.values()) {
    for (const m of src.matchAll(/\bclass\s+([A-Za-z0-9_$]+)\s+extends\s+[A-Za-z0-9_$]+\s*\{([\s\S]*?)\n\}/g)) {
      const codeM = /\bthis\.code\s*=\s*(['"`])([^'"`]+)\1/.exec(m[2]);
      if (codeM) classToCode.set(m[1], codeM[2]);
    }
  }
  return classToCode;
}

export function extractExportedExceptionProfiles(sourceText, classToCode = new Map()) {
  const profiles = new Map();
  const src = String(sourceText ?? '');
  const fnRx =
    /export\s+(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\([^)]*\)\s*\{|export\s+const\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>\s*\{/g;

  for (const m of src.matchAll(fnRx)) {
    const fnName = m[1] || m[2];
    const braceIdx = m.index + m[0].lastIndexOf('{');
    const body = extractBalancedBlock(src, braceIdx);

    const thrownClasses = new Set();
    const errorCodes = new Set();
    for (const tm of body.matchAll(/\bthrow\s+new\s+([A-Za-z0-9_$]+)\s*\(/g)) {
      const cls = tm[1];
      if (!BUILTIN_VALIDATION_ERRORS.has(cls)) {
        thrownClasses.add(cls);
        if (classToCode.has(cls)) errorCodes.add(classToCode.get(cls));
      }
    }
    for (const cm of body.matchAll(/\bcode\s*[:=]\s*(['"`])([A-Z0-9_]+)\1/g)) {
      errorCodes.add(cm[2]);
    }

    const returnsNullOrFalse = /\breturn\s+(?:null|false|undefined)\s*;/.test(body);
    profiles.set(fnName, {
      fnName,
      thrownClasses: [...thrownClasses].sort(),
      errorCodes: [...errorCodes].sort(),
      returnsNullOrFalse,
    });
  }
  return profiles;
}

function findTrySpans(source) {
  const spans = [];
  for (const m of source.matchAll(/\btry\s*\{/g)) {
    const openIdx = m.index + m[0].lastIndexOf('{');
    const block = extractBalancedBlock(source, openIdx);
    spans.push([openIdx, openIdx + block.length]);
  }
  return spans;
}

function indexToLine(source, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function findTransitiveCallers(editedPath, fnName, filesMap) {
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

  const callers = [];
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
    if (localNames.size > 0) callers.push({ path: p, source: src, localNames: [...localNames] });
  }
  return callers;
}

export function buildExceptionContractNote(cwd, relPath, prevContent, nextContent) {
  if (!cwd || !relPath || isTestFilePath(relPath) || !JS_EXTS.has(extname(relPath).toLowerCase())) {
    return null;
  }
  if (typeof prevContent !== 'string' || typeof nextContent !== 'string') return null;

  // Quick pre-filter before scanning workspace files
  const quickPre = extractExportedExceptionProfiles(prevContent);
  const quickPost = extractExportedExceptionProfiles(nextContent);
  let hasCandidateChange = false;
  for (const [fnName, pre] of quickPre.entries()) {
    const post = quickPost.get(fnName);
    if (!post) continue;
    const clsChanged = pre.thrownClasses.join(',') !== post.thrownClasses.join(',');
    const codeChanged = pre.errorCodes.join(',') !== post.errorCodes.join(',');
    if (clsChanged || codeChanged) {
      hasCandidateChange = true;
      break;
    }
  }
  if (!hasCandidateChange) return null;

  const filesMap = collectJsWorkspaceFiles(cwd);
  filesMap.set(relPath, nextContent);
  const classToCode = collectWorkspaceErrorClassCodes(filesMap);

  const preProfiles = extractExportedExceptionProfiles(prevContent, classToCode);
  const postProfiles = extractExportedExceptionProfiles(nextContent, classToCode);

  for (const [fnName, pre] of preProfiles.entries()) {
    const post = postProfiles.get(fnName);
    if (!post) continue;

    const droppedClasses = pre.thrownClasses.filter((c) => !post.thrownClasses.includes(c));
    const addedClasses = post.thrownClasses.filter((c) => !pre.thrownClasses.includes(c));
    const droppedCodes = pre.errorCodes.filter((c) => !post.errorCodes.includes(c));
    const addedCodes = post.errorCodes.filter((c) => !pre.errorCodes.includes(c));

    const isModeA =
      (droppedClasses.length > 0 && addedClasses.length > 0) ||
      (droppedCodes.length > 0 && addedCodes.length > 0);
    const isModeB =
      !isModeA &&
      addedClasses.length > 0 &&
      pre.thrownClasses.length === 0 &&
      pre.returnsNullOrFalse &&
      !post.returnsNullOrFalse;

    if (!isModeA && !isModeB) continue;

    const callers = findTransitiveCallers(relPath, fnName, filesMap);
    const staleSites = [];

    if (isModeA) {
      for (const caller of callers) {
        const mentionsAdded =
          addedClasses.some((c) => caller.source.includes(c)) ||
          addedCodes.some((c) => caller.source.includes(c));
        if (mentionsAdded) continue;
        const lines = caller.source.split(/\r?\n/);
        for (let idx = 0; idx < lines.length; idx += 1) {
          const ln = lines[idx];
          const matchesDroppedClass = droppedClasses.some(
            (c) => ln.includes(`instanceof ${c}`) || ln.includes(`.name === '${c}'`) || ln.includes(`.name === "${c}"`),
          );
          const matchesDroppedCode = droppedCodes.some(
            (code) => ln.includes(`'${code}'`) || ln.includes(`"${code}"`),
          );
          if (matchesDroppedClass || matchesDroppedCode) {
            staleSites.push({
              path: caller.path,
              line: idx + 1,
              localAlias: caller.localNames[0],
              snippet: ln.trim().slice(0, 120),
            });
          }
        }
      }
    } else if (isModeB) {
      for (const caller of callers) {
        const trySpans = findTrySpans(caller.source);
        const lines = caller.source.split(/\r?\n/);
        for (const localFn of caller.localNames) {
          const callRx = new RegExp(`\\b${escapeRx(localFn)}\\s*\\(`, 'g');
          for (const cm of caller.source.matchAll(callRx)) {
            if (trySpans.some(([s, e]) => cm.index >= s && cm.index <= e)) continue;
            const callLine = indexToLine(caller.source, cm.index);
            const snippet = lines
              .slice(Math.max(0, callLine - 1), Math.min(lines.length, callLine + 3))
              .map((s) => s.trim())
              .filter(Boolean)
              .join(' ')
              .slice(0, 120);
            staleSites.push({ path: caller.path, line: callLine, localAlias: localFn, snippet });
          }
        }
      }
    }

    if (staleSites.length === 0) continue;

    const transitionLabel = isModeA
      ? `thrown error contract changed (${[...droppedClasses, ...droppedCodes].join('/')} -> ${[...addedClasses, ...addedCodes].join('/')})`
      : `failure contract changed from returning null/false to throwing ${addedClasses.join('/')}`;

    const header = isModeA
      ? `[Modulator: Exception-Boundary Drift] \`${fnName}\` (${relPath}) ${transitionLabel}, leaving ${staleSites.length} untouched catch filter(s) matching the removed error discriminant:`
      : `[Modulator: Uncaught Nullable->Throw Transition] \`${fnName}\` (${relPath}) ${transitionLabel}, leaving ${staleSites.length} un-try/catched caller(s) still branching on null/false:`;

    const siteLines = staleSites
      .slice(0, 8)
      .map((s) => `  - ${s.path}:${s.line} (via \`${s.localAlias}\`): ${s.snippet}`);

    return {
      key: `${relPath}:${fnName}:${addedClasses.join(',')}:${staleSites.map((s) => `${s.path}:${s.line}`).join(',')}`,
      text: [header, ...siteLines].join('\n'),
    };
  }

  return null;
}
