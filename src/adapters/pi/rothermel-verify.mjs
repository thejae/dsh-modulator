// $0-LLM (<3ms) Rothermel Scoped Post-Edit Verification & RDEPS Affected Test Cone Gate.
// Combines comment/whitespace-normalized executable JS diffing, in-process ESM syntax
// and named-import pre-screening, and reverse-import affected test-cone detection to catch
// real syntax/import breaks and unrun downstream regression tests before build completion.

import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, posix } from 'node:path';
import vm from 'node:vm';
import { resolveInsideCheckout } from './observations.mjs';
import { isTestFilePath } from '../../habit-guards.mjs';

const SKIP_DIRS = new Set([
  '.git', 'node_modules', '_build', 'deps', 'dist', 'build', 'out',
  'target', '.next', '.nuxt', '.cache', 'vendor', 'coverage', 'tmp',
]);
const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
const SOURCE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.ex', '.py', '.go', '.rs']);
const MAX_SCAN_FILES = 360;
const MAX_FILE_BYTES = 256 * 1024;

function readBounded(cwd, relPath) {
  const res = resolveInsideCheckout(cwd, relPath);
  if (!res.ok) return null;
  try {
    const st = lstatSync(res.absPath, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size > MAX_FILE_BYTES) return null;
    const text = readFileSync(res.absPath, 'utf8');
    return text.includes('\u0000') ? null : text;
  } catch {
    return null;
  }
}

function collectJsFiles(cwd) {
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
        if (st.size > 160 * 1024) continue;
        const text = readFileSync(abs, 'utf8');
        if (!text.includes('\u0000')) files.set(rel, text);
      } catch {
        continue;
      }
    }
  }
  return files;
}

export function normalizeExecutableJs(source) {
  const s = String(source ?? '').replace(/\r\n/g, '\n');
  let out = '';
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    const next = s[i + 1];
    if (c === '/' && next === '/') {
      i += 2;
      while (i < s.length && s[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && next === '*') {
      i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const q = c;
      out += c;
      i += 1;
      while (i < s.length) {
        const ch = s[i];
        out += ch;
        i += 1;
        if (ch === '\\' && i < s.length) {
          out += s[i];
          i += 1;
          continue;
        }
        if (ch === q) break;
      }
      continue;
    }
    out += c;
    i += 1;
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function checkInProcessEsmSyntax(filePath, source, absPath = null) {
  if (!/\.[cm]?js$/i.test(filePath)) return null;
  const norm = String(source ?? '').replace(/\r\n/g, '\n');
  const stripped = norm
    .replace(/^[ \t]*import[ \t]+[\s\S]*?[ \t]+from[ \t]+['"][^'"]+['"][ \t]*;?/gm, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/^[ \t]*import[ \t]+['"][^'"]+['"][ \t]*;?/gm, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/^[ \t]*export[ \t]+\*[ \t]+from[ \t]+['"][^'"]+['"][ \t]*;?/gm, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/^[ \t]*export[ \t]*\{[^}]*\}[ \t]*(?:from[ \t]+['"][^'"]+['"])?[ \t]*;?/gm, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/^[ \t]*export[ \t]+default[ \t]+/gm, 'void ')
    .replace(/^[ \t]*export[ \t]+(?=(?:async[ \t]+)?(?:function|class|const|let|var)\b)/gm, '');
  try {
    new vm.Script(`(async function(){\n${stripped}\n})`, { filename: filePath });
    return null;
  } catch (err) {
    // Confirm vm.Script positives against Node's real parser (`node --check`) when absPath
    // is available so valid ESM constructs (`import.meta`, template literals containing `export`,
    // etc.) produce zero false syntax alarms.
    if (absPath) {
      try {
        execFileSync(process.execPath, ['--check', absPath], {
          encoding: 'utf8',
          timeout: 1500,
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true,
        });
        return null;
      } catch (nodeErr) {
        if (nodeErr?.code === 'ETIMEDOUT' || nodeErr?.code === 'ENOENT') return null;
        const stderrLine = String(nodeErr?.stderr ?? '')
          .split(/\r?\n/)
          .find((l) => /SyntaxError:/i.test(l));
        return stderrLine
          ? `SyntaxError in ${filePath}: ${stderrLine.replace(/^.*SyntaxError:\s*/i, '').trim()}`
          : `SyntaxError in ${filePath}: ${err?.message ?? 'parse failure'}`;
      }
    }
    return `SyntaxError in ${filePath}: ${err?.message ?? 'parse failure'}`;
  }
}

function extractEsmExports(source) {
  const code = String(source ?? '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const names = new Set();
  for (const m of code.matchAll(/^\s*export\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm)) {
    names.add(m[1]);
  }
  if (/^\s*export\s+default\b/m.test(code)) names.add('default');
  for (const m of code.matchAll(/^\s*export\s*\{([^}]*)\}/gm)) {
    for (const part of m[1].split(',').map((x) => x.trim()).filter(Boolean)) {
      const [orig, alias] = part.split(/\s+as\s+/).map((x) => x.trim());
      if (alias || orig) names.add(alias || orig);
    }
  }
  return names;
}

function resolveRelJs(fromFile, spec, fileSet) {
  const base = posix.normalize(posix.join(posix.dirname(fromFile), spec));
  const cands = [
    base,
    base.replace(/\.js$/, '.ts'),
    base.replace(/\.js$/, '.tsx'),
    base.replace(/\.mjs$/, '.mts'),
    `${base}.mjs`,
    `${base}.js`,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.jsx`,
    `${base}/index.mjs`,
    `${base}/index.js`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
  ];
  return cands.find((c) => fileSet.has(c)) ?? null;
}

export function classifyVerifiedTestsFromCommand(command) {
  const cmd = String(command ?? '').trim();
  if (!cmd) return { isTestRun: false, isFullSuite: false, testPaths: [] };
  const isNodeTest = /\bnode\b[^\n;&|]*\s--test\b/.test(cmd);
  const isNpmTest = /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b/.test(cmd);
  const isVitestJest = /\b(?:vitest|jest|mocha)\b/.test(cmd);
  const isDenoTest = /\bdeno\s+test\b/.test(cmd);
  const isMixTest = /\bmix\s+test\b/.test(cmd);
  const isPytest = /\bpytest\b/.test(cmd);
  const isCargoTest = /\bcargo\s+test\b/.test(cmd);
  const isGoTest = /\bgo\s+test\b/.test(cmd);
  if (!isNodeTest && !isNpmTest && !isVitestJest && !isDenoTest && !isMixTest && !isPytest && !isCargoTest && !isGoTest) {
    return { isTestRun: false, isFullSuite: false, testPaths: [] };
  }
  const hasFilter = /--test-name-pattern|-t\b|-k\b|--only\b|--grep\b/.test(cmd);
  const explicitFiles = [
    ...cmd.matchAll(/(?:^|\s)((?:\.\/)?[^\s'"]+(?:\.(?:test|spec)\.[cm]?[jt]sx?|_test\.exs|_test\.py|_test\.go))/g),
  ].map((m) => posix.normalize(m[1].replace(/^\.\//, '')));
  const isFullSuite = !hasFilter && explicitFiles.length === 0;
  return { isTestRun: true, isFullSuite, testPaths: explicitFiles };
}

export function evaluateRothermelVerifyGate({
  cwd,
  editedSinceCheck,
  lastCheckedContent,
  allEditedSources,
  verifiedTestFiles,
}) {
  if (!cwd) return null;

  const uncheckedSemantic = [];
  for (const rel of [...editedSinceCheck].sort()) {
    if (!SOURCE_EXTS.has(extname(rel).toLowerCase()) || isTestFilePath(rel)) continue;
    const cur = readBounded(cwd, rel);
    if (cur == null) continue;
    const prev = lastCheckedContent.get(rel);
    const isJs = /\.[cm]?[jt]sx?$/i.test(rel);
    if (prev === undefined) {
      uncheckedSemantic.push(rel);
    } else if (isJs ? normalizeExecutableJs(cur) !== normalizeExecutableJs(prev) : cur !== prev) {
      uncheckedSemantic.push(rel);
    }
  }

  const allModifiedNonTest = [...allEditedSources].filter(
    (rel) => SOURCE_EXTS.has(extname(rel).toLowerCase()) && !isTestFilePath(rel),
  );
  if (uncheckedSemantic.length === 0 && (verifiedTestFiles.has('__FULL__') || allModifiedNonTest.length === 0)) {
    return null;
  }

  const jsFiles = collectJsFiles(cwd);
  const fileSet = new Set(jsFiles.keys());
  const staticIssues = [];

  for (const rel of uncheckedSemantic) {
    if (/\.[cm]?js$/i.test(rel) && jsFiles.has(rel)) {
      const syn = checkInProcessEsmSyntax(rel, jsFiles.get(rel), join(cwd, rel));
      if (syn) staticIssues.push(syn);
    }
  }

  // Build reverse-import graph across JS/TS files
  const reverseImporters = new Map();
  const edges = [];
  for (const [p, src] of jsFiles.entries()) {
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const m of code.matchAll(/(?:^|\n)[ \t]*(?:import|export)[ \t]+([\s\S]*?)[ \t]+from[ \t]+['"](\.[^'"]+)['"]/g)) {
      const target = resolveRelJs(p, m[2].trim(), fileSet);
      if (!target) continue;
      if (!reverseImporters.has(target)) reverseImporters.set(target, new Set());
      reverseImporters.get(target).add(p);
      const clause = m[1].trim();
      const named = [];
      const bIdx = clause.indexOf('{');
      if (!clause.startsWith('*') && bIdx >= 0) {
        const cIdx = clause.indexOf('}', bIdx);
        const inside = cIdx >= 0 ? clause.slice(bIdx + 1, cIdx) : '';
        for (const part of inside.split(',').map((x) => x.trim()).filter(Boolean)) {
          const clean = part.replace(/^type\s+/, '');
          const [orig] = clean.split(/\s+as\s+/).map((x) => x.trim());
          if (orig && orig !== 'default') named.push(orig);
        }
      }
      edges.push({ fromFile: p, target, named });
    }
  }

  const semanticSet = new Set(uncheckedSemantic);
  for (const e of edges) {
    if (!semanticSet.has(e.fromFile) && !semanticSet.has(e.target)) continue;
    if (!/\.[cm]?js$/i.test(e.target) || !jsFiles.has(e.target)) continue;
    const targetSrc = jsFiles.get(e.target);
    // Skip files with wildcard re-exports (`export * from`) to avoid false ImportError
    if (/^\s*export\s+\*\s+from\b/m.test(targetSrc)) continue;
    const exports = extractEsmExports(targetSrc);
    if (exports.size === 0) continue; // skip CJS files
    for (const sym of e.named) {
      if (!exports.has(sym)) {
        staticIssues.push(
          `ImportError: ${e.fromFile} imports '${sym}' from '${e.target}', which exports [${[...exports].slice(0, 6).join(', ')}]`,
        );
      }
    }
  }

  // BFS reverse-import cone from modified JS/TS files
  const seeds = uncheckedSemantic.length > 0 ? uncheckedSemantic : allModifiedNonTest;
  const visited = new Set(seeds);
  const queue = [...seeds];
  const affectedTests = new Set();
  while (queue.length > 0) {
    const cur = queue.shift();
    if (isTestFilePath(cur)) affectedTests.add(cur);
    const parents = reverseImporters.get(cur);
    if (!parents) continue;
    for (const p of parents) {
      if (!visited.has(p)) {
        visited.add(p);
        queue.push(p);
      }
    }
  }

  const unrunAffected =
    verifiedTestFiles.has('__FULL__') && uncheckedSemantic.length === 0
      ? []
      : [...affectedTests]
          .filter((t) => uncheckedSemantic.length > 0 || !verifiedTestFiles.has(t))
          .sort()
          .slice(0, 5);

  // Stay silent unless static pre-screen caught a real syntax/import error OR a concrete
  // reverse-imported downstream test file remains unrun after semantic edits.
  if (staticIssues.length === 0 && unrunAffected.length === 0) {
    return null;
  }

  const lines = ['[Rothermel post-edit verification]'];
  if (staticIssues.length > 0) {
    lines.push('Static pre-screen caught error(s) in your unchecked edits:');
    for (const issue of staticIssues.slice(0, 4)) lines.push(`  - ${issue}`);
  }
  if (uncheckedSemantic.length > 0) {
    lines.push(`Semantically modified source file(s) not checked since last edit: ${uncheckedSemantic.slice(0, 5).join(', ')}`);
  }
  if (unrunAffected.length > 0) {
    const hasTs = unrunAffected.some((t) => /\.[cm]?tsx?$/i.test(t) || /\.jsx$/i.test(t));
    if (hasTs) {
      lines.push(`Run affected downstream regression test(s) (using the repository test runner) before finishing: ${unrunAffected.join(' ')}`);
    } else {
      lines.push(`Run affected downstream regression test(s) before finishing: node --test ${unrunAffected.join(' ')}`);
    }
  }
  return lines.join('\n');
}
