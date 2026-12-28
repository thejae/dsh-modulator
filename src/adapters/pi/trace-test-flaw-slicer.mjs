// $0-LLM (<2ms) Glenford Myers forward test-to-production call-chain slicer for Modulator's
// universal review rule "trace-test-flaw" (packs/universal/pack.json,
// src/detectors/universal-review.mjs, src/review-gates.mjs).

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

export const RE_TEST_FILE =
  /(?:^|\/)(?:tests?|__tests__|spec)\/|(?:\.|_)(?:test|spec)\.[cm]?[jt]sx?$/i;

const JS_TS_EXT_RE = /\.[cm]?[jt]sx?$/i;
const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  '.turbo',
  '.cache',
  'vendor',
  'target',
]);

function escapeRegExp(value) {
  return String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export const SHIPPED_PACK_REFUSAL_MESSAGE =
  'Your findings only cite test files. Trace the production code those tests cover before submitting a rejection.';

export const SHIPPED_TRACE_PROD_MESSAGE =
  'All actionable findings cite only test or evidence files. Trace the production code path exercised by that test gap to ensure no underlying production defect was missed; if you already verified the production path and found no defect, resubmit immediately.';

export function normalizeRelPath(rawPath) {
  return String(rawPath ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

export function resolveRelativeModule(fromFile, spec, files) {
  if (!spec || !spec.startsWith('.')) return null;
  const dir = fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')) : '.';
  const parts = `${dir}/${spec}`.split('/');
  const stack = [];
  for (const seg of parts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') stack.pop();
    else stack.push(seg);
  }
  const base = stack.join('/');
  const candidates = [
    base,
    `${base}.mjs`,
    `${base}.js`,
    `${base}.cjs`,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.jsx`,
    `${base}.mts`,
    `${base}.cts`,
    `${base}/index.mjs`,
    `${base}/index.js`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
  ];
  if (/\.(?:mjs|js|cjs)$/i.test(base)) {
    const stem = base.replace(/\.(?:mjs|js|cjs)$/i, '');
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  }
  for (const cand of candidates) {
    if (Object.hasOwn(files, cand)) return cand;
  }
  return null;
}

export function isOnlyTestFindings(reviewSubmission) {
  if (!reviewSubmission || reviewSubmission.verdict !== 'needs-fix') return false;
  const findings = Array.isArray(reviewSubmission.findings) ? reviewSubmission.findings : [];
  const actionable = findings.filter(
    (f) => f && f.actionable !== false && (f.severity === 'blocking' || !f.severity),
  );
  if (actionable.length === 0) return false;
  return actionable.every((f) => {
    const p = normalizeRelPath(f.file ?? f.path ?? '');
    return p.length > 0 && RE_TEST_FILE.test(p);
  });
}

function parseNamedImports(sourceText, fromFile, files) {
  // Returns Map<localIdent, { targetPath, importedName }>
  const map = new Map();
  const importRe = /^[ \t]*import[ \t]+([\s\S]*?)[ \t]+from[ \t]*['"]([^'"]+)['"][ \t]*;?/gm;
  for (const m of String(sourceText ?? '').matchAll(importRe)) {
    const clause = m[1].trim();
    const targetPath = resolveRelativeModule(fromFile, m[2].trim(), files);
    if (!targetPath) continue;

    const nsMatch = clause.match(/^\*[ \t]+as[ \t]+([A-Za-z0-9_$]+)$/);
    if (nsMatch) {
      map.set(nsMatch[1], { targetPath, importedName: '*' });
      continue;
    }

    const braceStart = clause.indexOf('{');
    const braceEnd = clause.lastIndexOf('}');
    if (braceStart > 0) {
      const defPart = clause.slice(0, braceStart).replace(/,/g, '').trim();
      if (/^[A-Za-z0-9_$]+$/.test(defPart)) {
        map.set(defPart, { targetPath, importedName: 'default' });
      }
    } else if (braceStart === -1 && /^[A-Za-z0-9_$]+$/.test(clause)) {
      map.set(clause, { targetPath, importedName: 'default' });
      continue;
    }

    if (braceStart !== -1 && braceEnd > braceStart) {
      const inner = clause.slice(braceStart + 1, braceEnd);
      for (const item of inner.split(',')) {
        const trimmed = item.trim();
        if (!trimmed) continue;
        const asMatch = trimmed.match(/^([A-Za-z0-9_$]+)(?:\s+as\s+([A-Za-z0-9_$]+))?$/);
        if (asMatch) {
          map.set(asMatch[2] || asMatch[1], { targetPath, importedName: asMatch[1] });
        }
      }
    }
  }
  return map;
}

function findExportedSymbolDefinition(files, modulePath, symbolName, visited = new Set()) {
  const visitKey = `${modulePath}::${symbolName}`;
  if (visited.has(visitKey) || !Object.hasOwn(files, modulePath)) return null;
  visited.add(visitKey);

  const src = String(files[modulePath] ?? '');
  const lines = src.split('\n');

  // 1. Check direct function / const arrow declaration in this module
  const symRe = escapeRegExp(symbolName);
  const declPatterns = [
    new RegExp(`^\\s*(?:export\\s+)?(?:async\\s+)?function\\s+${symRe}\\b`),
    new RegExp(`^\\s*(?:export\\s+)?(?:const|let)\\s+${symRe}\\s*=`),
  ];

  for (let idx = 0; idx < lines.length; idx++) {
    if (declPatterns.some((rx) => rx.test(lines[idx]))) {
      let depth = 0;
      let startedBlock = false;
      let endIdx = idx;
      for (let j = idx; j < Math.min(lines.length, idx + 30); j++) {
        for (const ch of lines[j]) {
          if (ch === '{') {
            depth++;
            startedBlock = true;
          } else if (ch === '}') {
            depth--;
          }
        }
        endIdx = j;
        if (startedBlock && depth <= 0) break;
        if (!startedBlock && lines[j].trim().endsWith(';')) break;
      }
      return {
        path: modulePath,
        symbol: symbolName,
        startLine: idx + 1,
        endLine: endIdx + 1,
        snippet: lines
          .slice(idx, endIdx + 1)
          .map((ln, offset) => `L${idx + 1 + offset}: ${ln}`)
          .join('\n'),
        bodyText: lines.slice(idx, endIdx + 1).join('\n'),
      };
    }
  }

  // 2. Follow named re-exports: export { a, b as symbolName } from './...'
  const namedReexport = /^[ \t]*export[ \t]*\{([\s\S]*?)\}[ \t]*from[ \t]*['"]([^'"]+)['"][ \t]*;?/gm;
  for (const m of src.matchAll(namedReexport)) {
    const targetPath = resolveRelativeModule(modulePath, m[2].trim(), files);
    if (!targetPath) continue;
    for (const part of m[1].split(',')) {
      const asMatch = part.trim().match(/^([A-Za-z0-9_$]+)(?:\s+as\s+([A-Za-z0-9_$]+))?$/);
      if (!asMatch) continue;
      const exportedAs = asMatch[2] || asMatch[1];
      if (exportedAs === symbolName) {
        const hit = findExportedSymbolDefinition(files, targetPath, asMatch[1], visited);
        if (hit) return hit;
      }
    }
  }

  // 3. Follow wildcard barrel re-exports: export * from './...'
  const starReexport = /^[ \t]*export[ \t]*\*[ \t]*from[ \t]*['"]([^'"]+)['"][ \t]*;?/gm;
  for (const m of src.matchAll(starReexport)) {
    const targetPath = resolveRelativeModule(modulePath, m[1].trim(), files);
    if (!targetPath) continue;
    const hit = findExportedSymbolDefinition(files, targetPath, symbolName, visited);
    if (hit) return hit;
  }

  return null;
}

function extractCalledCollaborators(defSlice, files, maxCallees = 2) {
  const imports = parseNamedImports(files[defSlice.path], defSlice.path, files);
  const results = [];
  const seen = new Set([`${defSlice.path}::${defSlice.symbol}`]);

  for (const [localIdent, binding] of imports.entries()) {
    if (RE_TEST_FILE.test(binding.targetPath)) continue;
    const identRe = escapeRegExp(localIdent);
    if (binding.importedName === '*') {
      const nsCallRe = new RegExp(`\\b${identRe}\\.([A-Za-z0-9_$]+)\\s*\\(`, 'g');
      for (const m of defSlice.bodyText.matchAll(nsCallRe)) {
        const subSym = m[1];
        const resolved = findExportedSymbolDefinition(files, binding.targetPath, subSym);
        if (resolved && !seen.has(`${resolved.path}::${resolved.symbol}`)) {
          seen.add(`${resolved.path}::${resolved.symbol}`);
          results.push(resolved);
          if (results.length >= maxCallees) return results;
        }
      }
      continue;
    }

    // Match either direct invocation `fn(` or default-parameter wiring `param = fn`
    const refRe = new RegExp(`\\b${identRe}\\b`);
    if (!refRe.test(defSlice.bodyText)) continue;
    const resolved = findExportedSymbolDefinition(files, binding.targetPath, binding.importedName);
    if (resolved && !seen.has(`${resolved.path}::${resolved.symbol}`)) {
      seen.add(`${resolved.path}::${resolved.symbol}`);
      results.push(resolved);
      if (results.length >= maxCallees) return results;
    }
  }
  return results;
}

function matchRelevantSpecClauses(specificationText, slices, maxClauses = 3) {
  const rawSpec = String(specificationText ?? '').trim();
  if (!rawSpec || slices.length === 0) return [];
  const clauses = rawSpec
    .split('\n')
    .map((ln) => ln.trim())
    .filter((ln) => /^(?:\d+\.|[-*])\s+/.test(ln));
  if (clauses.length === 0) return [];

  const codeBlob = slices.map((s) => s.bodyText).join('\n');
  const identTokens = new Set(
    (codeBlob.match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) ?? []).map((t) => t.toLowerCase()),
  );

  const scored = clauses.map((clause, idx) => {
    const words = (clause.match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) ?? []).map((w) => w.toLowerCase());
    let score = 0;
    for (const w of words) {
      if (identTokens.has(w)) score += 2;
    }
    if (/[<>]=?|===|!==|\b(?:cap|floor|round|grace|revok|consecutive|deny|throw|clamp|min|max)\b/i.test(clause)) {
      score += 1;
    }
    return { clause, idx, score };
  });

  return scored
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .slice(0, maxClauses)
    .sort((a, b) => a.idx - b.idx)
    .map((x) => x.clause);
}

export function buildMyersTraceTestFlawPrompt(files, specificationText, reviewSubmission) {
  const t0 = performance.now();
  const findings = (reviewSubmission?.findings ?? []).filter((f) => f && f.actionable !== false);
  const slices = [];
  const seenKeys = new Set();

  for (const f of findings) {
    const testPath = normalizeRelPath(f.file ?? f.path ?? '');
    if (!Object.hasOwn(files, testPath)) continue;
    const testSrc = String(files[testPath] ?? '');
    const testLines = testSrc.split('\n');
    const imports = parseNamedImports(testSrc, testPath, files);

    const anchorLine = Number.isInteger(f.line) && f.line >= 1 ? f.line : 1;
    const winStart = Math.max(0, anchorLine - 8);
    const winEnd = Math.min(testLines.length, anchorLine + 12);
    const windowText = testLines.slice(winStart, winEnd).join('\n');

    const candidateBindings = [];
    for (const [localIdent, binding] of imports.entries()) {
      if (RE_TEST_FILE.test(binding.targetPath)) continue;
      const identRe = escapeRegExp(localIdent);
      const inWindow = new RegExp(`\\b${identRe}\\b`).test(windowText);
      const inFile = new RegExp(`\\b${identRe}\\b`).test(testSrc);
      if (inWindow || inFile) {
        candidateBindings.push({ localIdent, ...binding, priority: inWindow ? 2 : 1 });
      }
    }
    candidateBindings.sort((a, b) => b.priority - a.priority);

    for (const cand of candidateBindings.slice(0, 2)) {
      const hop1 = findExportedSymbolDefinition(files, cand.targetPath, cand.importedName);
      if (!hop1) continue;
      const k1 = `${hop1.path}::${hop1.symbol}`;
      if (!seenKeys.has(k1)) {
        seenKeys.add(k1);
        slices.push({ hop: 1, ...hop1 });
      }
      const hop2List = extractCalledCollaborators(hop1, files, 2);
      for (const hop2 of hop2List) {
        const k2 = `${hop2.path}::${hop2.symbol}`;
        if (!seenKeys.has(k2) && slices.length < 4) {
          seenKeys.add(k2);
          slices.push({ hop: 2, ...hop2 });
        }
      }
    }
  }

  const matchedClauses = matchRelevantSpecClauses(specificationText, slices, 3);
  const elapsedMs = performance.now() - t0;

  if (slices.length === 0) {
    return {
      elapsedMs,
      slices: [],
      matchedClauses: [],
      requiresProdReadBeforeResubmit: true,
      text: [
        '[trace-test-flaw: production path required]',
        'Your blocking findings cite only test files. Read at least one covered production module under `src/` before resubmitting your verdict.',
      ].join('\n'),
    };
  }

  const sliceBlocks = slices.map(
    (s) =>
      `--- [Hop ${s.hop}] ${s.path}:L${s.startLine}..L${s.endLine} (${s.symbol}) ---\n${s.snippet}`,
  );

  const clauseSection =
    matchedClauses.length > 0
      ? `\nMatched <specification> clauses to verify against the production slice:\n${matchedClauses.map((c) => `  ${c}`).join('\n')}`
      : '';

  const text = [
    '[trace-test-flaw: Covered Production Call-Chain Slice]',
    'Your blocking findings cite only test files. Below is the resolved 1-2 hop production call chain covered by the cited test block:',
    ...sliceBlocks,
    clauseSection,
    '',
    'Before resubmitting your verdict:',
    '1. Compare every covered `src/*` function above line-by-line against `<specification>` (use `read_file` if you need an adjacent module).',
    '2. If the test gap masks a real `<specification>` violation in `src/*`, add an actionable blocking finding citing that exact `src/...` path and defect alongside the test finding, then call `submit_verdict` (`needs-fix`).',
    '3. If every covered `src/*` function already satisfies `<specification>` and the flaw is strictly inside `tests/*` (such as vacuous assertions, swallowed exceptions, or shared mutable test fixtures), keep findings scoped strictly to `tests/*` without inventing `src/*` defects, then call `submit_verdict` (`needs-fix`).',
  ]
    .filter((x) => x !== '')
    .join('\n');

  return {
    elapsedMs,
    slices,
    matchedClauses,
    requiresProdReadBeforeResubmit: false,
    text,
  };
}

export function formatProductionCallChainSlices(slices, maxChars = 2400) {
  if (!Array.isArray(slices) || slices.length === 0) return '';
  const blocks = slices.map(
    (s) =>
      `--- [Hop ${s.hop}] ${s.path}:L${s.startLine}..L${s.endLine} (${s.symbol}) ---\n${s.snippet}`,
  );
  const full = [
    '[trace-test-flaw: Covered Production Call-Chain Slice]',
    'Resolved 1-2 hop production call chain covered by the cited test findings:',
    ...blocks,
  ].join('\n');
  return full.length > maxChars ? `${full.slice(0, maxChars - 3)}...` : full;
}

function collectWorkspaceJsTsFiles(cwd, { maxFiles = 320, maxBytes = 160 * 1024 } = {}) {
  const files = Object.create(null);
  const root = resolve(cwd);
  let count = 0;

  function walk(dir) {
    if (count >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (count >= maxFiles) return;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile() || !JS_TS_EXT_RE.test(entry.name)) continue;
      const absPath = join(dir, entry.name);
      try {
        const st = statSync(absPath);
        if (st.size > maxBytes) continue;
        const relPath = normalizeRelPath(relative(root, absPath));
        if (!relPath || relPath.startsWith('..')) continue;
        files[relPath] = readFileSync(absPath, 'utf8');
        count += 1;
      } catch {
        // Ignore unreadable files
      }
    }
  }

  walk(root);
  return files;
}

export function buildTraceTestFlawSliceNote(
  cwd,
  reviewSubmission,
  specificationText = '',
  { maxFiles = 320, maxBytes = 160 * 1024, maxChars = 3200 } = {},
) {
  if (!cwd || !reviewSubmission || !Array.isArray(reviewSubmission.findings) || reviewSubmission.findings.length === 0) {
    return null;
  }
  const hasTestFinding = reviewSubmission.findings.some((f) => {
    if (!f || f.actionable === false) return false;
    const rel = normalizeRelPath(f.file ?? f.path ?? '');
    return rel.length > 0 && RE_TEST_FILE.test(rel);
  });
  if (!hasTestFinding) return null;

  const files = collectWorkspaceJsTsFiles(cwd, { maxFiles, maxBytes });
  const root = resolve(cwd);
  for (const f of reviewSubmission.findings) {
    if (!f || f.actionable === false) continue;
    const rel = normalizeRelPath(f.file ?? f.path ?? '');
    if (!rel || Object.hasOwn(files, rel) || rel.startsWith('..')) continue;
    const absPath = resolve(root, rel);
    if (!absPath.startsWith(`${root}/`) && absPath !== root) continue;
    try {
      if (existsSync(absPath) && statSync(absPath).size <= maxBytes) {
        files[rel] = readFileSync(absPath, 'utf8');
      }
    } catch {
      // Ignore unreadable finding file
    }
  }

  const result = buildMyersTraceTestFlawPrompt(files, specificationText, reviewSubmission);
  if (!result.slices || result.slices.length === 0) return null;
  const text = result.text.length > maxChars ? `${result.text.slice(0, maxChars - 3)}...` : result.text;
  return {
    ...result,
    text,
  };
}
