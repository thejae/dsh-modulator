// Opt-in cross-model second look for `modulator-harness build --second-look`.
// After the self-review passes, one tool-less request to another model names the
// parts of the spec or task most likely to hide a remaining defect. The builder
// gets them as a targeted check, not as findings, and the build never waits on it.
import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, posix, relative, resolve, sep } from 'node:path';
import { clipText } from '../adapters/pi/isolated-review.mjs';
import { isGuardEnabled } from '../config/builtin-guards.mjs';
import { isTestFilePath } from '../habit-guards.mjs';
import { hangupStopsRun } from '../hangup.mjs';
import { coneDependencyLines } from './cone-dependencies.mjs';

// Larger specs and changes skip the second look cleanly.
export const SECOND_LOOK_MAX_CHARS = 600_000;
export const SECOND_LOOK_TIMEOUT_MS = 10 * 60_000;
// Marks the message in a saved session, so `continue` does not ask twice.
export const SECOND_LOOK_MARK = '[modulator second-look]';
const MAX_PICKS = 3;
const CONE_MAX_LINES = 55;
const CONE_MAX_FILES = 400;
const CONE_MAX_FILE_BYTES = 256 * 1024;
const CONE_SKIP_DIRS = new Set([
  '.git', '.hg', '.svn', '.next', '.nuxt', '.cache', '.turbo', '.venv', 'venv',
  'node_modules', '_build', 'deps', 'dist', 'build', 'target', 'coverage', 'vendor', '__pycache__',
]);
const RE_CONE_SOURCE = /\.(?:[cm]?[jt]sx?|exs?|py|go|rs|sql)$/i;
// These get imported definitions only, so they are not among the files searched for callers.
const RE_CONE_IMPORTS_ONLY = /\.(?:java|kt|cs)$/i;
const CONE_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'switch', 'case', 'return', 'throw', 'try', 'catch',
  'const', 'let', 'var', 'function', 'class', 'new', 'typeof', 'instanceof', 'require', 'module', 'exports',
]);

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const CONE_FALLBACK_MAX_VISITS = 800;

function collectConeFiles(cwd, { rank = null, maxVisits = Infinity } = {}) {
  const root = resolve(cwd);
  const files = [];
  const queue = [root];
  let visits = 0;
  while (queue.length > 0 && files.length < CONE_MAX_FILES) {
    if (rank) {
      if (visits >= maxVisits) break;
      queue.sort((a, b) => rank(relative(root, b).split(sep)) - rank(relative(root, a).split(sep)));
    }
    visits += 1;
    const dir = queue.shift();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const subdirs = [];
    for (const entry of entries) {
      if (files.length >= CONE_MAX_FILES) break;
      if (entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!CONE_SKIP_DIRS.has(entry.name)) subdirs.push(full);
      } else if (entry.isFile() && RE_CONE_SOURCE.test(entry.name)) {
        const rel = relative(root, full).split(sep).join('/');
        if (isTestFilePath(rel)) continue;
        try {
          if (lstatSync(full).size <= CONE_MAX_FILE_BYTES) files.push({ rel, full });
        } catch {
          // skip unreadable
        }
      }
    }
    queue.push(...subdirs);
  }
  return files;
}

function changedSourcePathsFromDiff(diff, extensions = RE_CONE_SOURCE) {
  const paths = new Set();
  for (const m of String(diff ?? '').matchAll(/^diff --git a\/(.+?) b\/(.+?)$/gm)) {
    const candidate = m[2].replace(/^"|"$/g, '');
    if (extensions.test(candidate) && !isTestFilePath(candidate)) {
      paths.add(candidate);
    }
  }
  return [...paths].sort();
}

/**
 * Extract a bounded, deterministic 1-hop interface slice (`<= maxLines`) for a
 * tool-less second look: untouched workspace callers of modified exports and
 * signatures/returns of untouched local dependencies imported by modified files.
 */
function resolveConeRelativeModule(fromRel, spec, fileMap) {
  const dir = fromRel.includes('/') ? fromRel.slice(0, fromRel.lastIndexOf('/')) : '';
  const cand = posix.normalize(dir ? `${dir}/${spec}` : spec);
  const probes = [
    cand,
    `${cand}.js`,
    `${cand}.mjs`,
    `${cand}.cjs`,
    `${cand}.ts`,
    `${cand}.tsx`,
    `${cand}/index.js`,
    `${cand}/index.mjs`,
    `${cand}/index.ts`,
  ];
  return probes.find((p) => fileMap.has(p)) ?? null;
}

function extractConstDeclarationBlocks(depLines, wantedSyms) {
  const wantedBlocks = [];
  const otherBlocks = [];

  for (let i = 0; i < depLines.length; i += 1) {
    const t = depLines[i].trim();
    const m = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(t);
    if (!m) continue;
    const sym = m[1];
    const block = [`  L${i + 1}: ${t.slice(0, 140)}`];

    let depth = 0;
    let quote = null;
    const countDelims = (lineStr) => {
      for (let k = 0; k < lineStr.length; k += 1) {
        const ch = lineStr[k];
        if (quote) {
          if (ch === '\\') k += 1;
          else if (ch === quote) quote = null;
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
          quote = ch;
          continue;
        }
        if (ch === '/' && lineStr[k + 1] === '/') break;
        if (ch === '{' || ch === '[' || ch === '(') depth += 1;
        else if (ch === '}' || ch === ']' || ch === ')') depth = Math.max(0, depth - 1);
      }
    };
    countDelims(t);
    let endIdx = i;
    while (depth > 0 && endIdx + 1 < depLines.length && block.length < 6) {
      endIdx += 1;
      const nextTrim = depLines[endIdx].trim();
      if (nextTrim) block.push(`  L${endIdx + 1}: ${nextTrim.slice(0, 140)}`);
      countDelims(nextTrim);
    }
    i = endIdx;

    if (wantedSyms.has(sym)) wantedBlocks.push(...block);
    else if (/^export\s+/.test(t)) otherBlocks.push(...block);
  }

  return { wantedBlocks, otherBlocks };
}

export function extractInterfaceCone(cwd, diff, { maxLines = CONE_MAX_LINES, disabledRules = [] } = {}) {
  if (!cwd || typeof diff !== 'string' || !diff.trim() || maxLines <= 0) return '';
  const changedPaths = changedSourcePathsFromDiff(diff);
  const importsOnly = changedSourcePathsFromDiff(diff, RE_CONE_IMPORTS_ONLY);
  if (!changedPaths.length && !importsOnly.length) return '';

  let allFiles = changedPaths.length ? collectConeFiles(cwd) : [];
  if (
    changedPaths.length === 1 &&
    allFiles.length === CONE_MAX_FILES &&
    !allFiles.some((f) => f.rel === changedPaths[0])
  ) {
    const dirs = changedPaths[0].split('/').slice(0, -1);
    const rank = (parts) => {
      let n = 0;
      while (n < dirs.length && parts[n] === dirs[n]) n += 1;
      return n;
    };
    const nearby = collectConeFiles(cwd, { rank, maxVisits: CONE_FALLBACK_MAX_VISITS });
    if (nearby.some((f) => f.rel === changedPaths[0])) {
      allFiles = nearby;
    }
  }
  const fileMap = new Map();
  for (const { rel, full } of allFiles) {
    try {
      fileMap.set(rel, readFileSync(full, 'utf8'));
    } catch {
      // skip unreadable
    }
  }

  const changedSet = new Set(changedPaths);
  const exportedSymbols = new Set();
  const exportsByFile = new Map();
  const importedSymsByDep = new Map();
  const addImportedWanted = (dep, sym) => {
    if (!importedSymsByDep.has(dep)) importedSymsByDep.set(dep, new Set());
    if (sym) importedSymsByDep.get(dep).add(sym);
  };

  for (const rel of changedPaths) {
    const src = fileMap.get(rel);
    if (!src) continue;
    const ext = extname(rel).toLowerCase();
    const fileSyms = new Set();

    if (/\.[cm]?[jt]sx?$/.test(ext)) {
      for (const m of src.matchAll(/module\.exports\s*=\s*\{([^}]+)\}/g)) {
        for (const tok of m[1].split(',')) {
          const sym = tok.split(':')[0].trim();
          if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(sym) && !CONE_KEYWORDS.has(sym)) {
            exportedSymbols.add(sym);
            fileSyms.add(sym);
          }
        }
      }
      for (const m of src.matchAll(/exports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/g)) {
        if (!CONE_KEYWORDS.has(m[1])) {
          exportedSymbols.add(m[1]);
          fileSyms.add(m[1]);
        }
      }
      for (const m of src.matchAll(/^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/gm)) {
        if (!CONE_KEYWORDS.has(m[1])) {
          exportedSymbols.add(m[1]);
          fileSyms.add(m[1]);
        }
      }
      for (const m of src.matchAll(/^\s*export\s*\{([^}]+)\}/gm)) {
        for (const part of m[1].split(',')) {
          const segs = part.trim().split(/\s+as\s+/).map((s) => s.trim()).filter(Boolean);
          const exported = segs[1] ?? segs[0];
          if (exported && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(exported) && !CONE_KEYWORDS.has(exported)) {
            exportedSymbols.add(exported);
            fileSyms.add(exported);
          }
        }
      }
      for (const m of src.matchAll(/^\s*import\s*\{([^}]+)\}\s*from\s*['"](\.[^'"]+)['"]/gm)) {
        const hit = resolveConeRelativeModule(rel, m[2], fileMap);
        if (!hit) continue;
        addImportedWanted(hit, null);
        for (const part of m[1].split(',')) {
          const orig = part.trim().split(/\s+as\s+/)[0]?.trim();
          if (orig && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(orig)) addImportedWanted(hit, orig);
        }
      }
      for (const m of src.matchAll(/^\s*import\s*\*\s*as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s*['"](\.[^'"]+)['"]/gm)) {
        const hit = resolveConeRelativeModule(rel, m[2], fileMap);
        if (!hit) continue;
        addImportedWanted(hit, null);
        const ns = m[1];
        for (const pm of src.matchAll(new RegExp(`\\b${escapeRegExp(ns)}\\.([A-Za-z_$][A-Za-z0-9_$]*)\\b`, 'g'))) {
          addImportedWanted(hit, pm[1]);
        }
      }
      for (const m of src.matchAll(/(?:require\(\s*|from\s+)['"](\.[^'"]+)['"]/g)) {
        const hit = resolveConeRelativeModule(rel, m[1], fileMap);
        if (hit) addImportedWanted(hit, null);
      }
    } else if (ext === '.ex') {
      for (const m of src.matchAll(/^\s*def\s+([a-z_][A-Za-z0-9_?!]*)\s*(?:\(|do\b|,)/gm)) {
        if (m[1].length >= 3) {
          exportedSymbols.add(m[1]);
          fileSyms.add(m[1]);
        }
      }
    } else if (ext === '.py') {
      for (const m of src.matchAll(/^(?:async\s+)?(?:def|class)\s+([A-Za-z][A-Za-z0-9_]*)\b/gm)) {
        if (m[1].length >= 3) {
          exportedSymbols.add(m[1]);
          fileSyms.add(m[1]);
        }
      }
    } else if (ext === '.go') {
      for (const m of src.matchAll(/^func\s+(?:\([^)]*\)\s*)?([A-Z][A-Za-z0-9_]*)\s*\(/gm)) {
        exportedSymbols.add(m[1]);
        fileSyms.add(m[1]);
      }
    } else if (ext === '.rs') {
      for (const m of src.matchAll(/^[ \t]*pub(?:\([^)]*\))?\s+(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\b/gm)) {
        if (m[1].length >= 3) {
          exportedSymbols.add(m[1]);
          fileSyms.add(m[1]);
        }
      }
    }
    exportsByFile.set(rel, fileSyms);
  }

  // Propagate exported symbols across up to 2 barrel re-export hops in untouched JS/TS files
  const providerExports = new Map();
  for (const [rel, syms] of exportsByFile.entries()) {
    const map = new Map();
    for (const s of syms) map.set(s, { originSym: s, viaBarrel: null });
    providerExports.set(rel, map);
  }

  const pureBarrelFiles = new Set();
  for (let hop = 0; hop < 2; hop += 1) {
    for (const [rel, src] of fileMap.entries()) {
      if (changedSet.has(rel) || !/\.[cm]?[jt]sx?$/i.test(extname(rel))) continue;
      const localFromProvider = new Map();
      for (const m of src.matchAll(/^\s*import\s*\{([^}]+)\}\s*from\s*['"](\.[^'"]+)['"]/gm)) {
        const target = resolveConeRelativeModule(rel, m[2], fileMap);
        if (!target || !providerExports.has(target)) continue;
        const pMap = providerExports.get(target);
        for (const part of m[1].split(',')) {
          const [orig, local = orig] = part.trim().split(/\s+as\s+/).map((s) => s.trim());
          if (orig && pMap.has(orig)) {
            localFromProvider.set(local, { originSym: pMap.get(orig).originSym });
          }
        }
      }

      let addedBarrelExport = false;
      const ensureMap = () => {
        if (!providerExports.has(rel)) providerExports.set(rel, new Map());
        return providerExports.get(rel);
      };

      for (const m of src.matchAll(/^\s*export\s*\{([^}]+)\}\s*from\s*['"](\.[^'"]+)['"]/gm)) {
        const target = resolveConeRelativeModule(rel, m[2], fileMap);
        if (!target || !providerExports.has(target)) continue;
        const pMap = providerExports.get(target);
        const rMap = ensureMap();
        for (const part of m[1].split(',')) {
          const [orig, alias = orig] = part.trim().split(/\s+as\s+/).map((s) => s.trim());
          if (orig && pMap.has(orig)) {
            rMap.set(alias, {
              originSym: pMap.get(orig).originSym,
              viaBarrel: `${rel}: ${pMap.get(orig).originSym} as ${alias}`,
            });
            addedBarrelExport = true;
          }
        }
      }

      for (const m of src.matchAll(/^\s*export\s*\*\s*(?:as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+)?from\s*['"](\.[^'"]+)['"]/gm)) {
        const target = resolveConeRelativeModule(rel, m[2], fileMap);
        if (!target || !providerExports.has(target)) continue;
        const pMap = providerExports.get(target);
        const rMap = ensureMap();
        const ns = m[1];
        if (ns) {
          for (const [expSym, info] of pMap.entries()) {
            rMap.set(`${ns}.${expSym}`, {
              originSym: info.originSym,
              viaBarrel: `${rel}: * as ${ns} (${info.originSym})`,
              namespaceSym: ns,
              memberSym: expSym,
            });
          }
        } else {
          for (const [expSym, info] of pMap.entries()) {
            rMap.set(expSym, {
              originSym: info.originSym,
              viaBarrel: `${rel}: * (${info.originSym})`,
            });
          }
        }
        addedBarrelExport = true;
      }

      for (const m of src.matchAll(/^\s*export\s*\{([^}]+)\}\s*;?\s*$/gm)) {
        for (const part of m[1].split(',')) {
          const [local, alias = local] = part.trim().split(/\s+as\s+/).map((s) => s.trim());
          if (local && localFromProvider.has(local)) {
            const info = localFromProvider.get(local);
            ensureMap().set(alias, {
              originSym: info.originSym,
              viaBarrel: `${rel}: ${info.originSym} as ${alias}`,
            });
            addedBarrelExport = true;
          }
        }
      }

      if (addedBarrelExport) {
        const nonExportLines = src
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('//') && !l.startsWith('export ') && !l.startsWith('import '));
        if (nonExportLines.length === 0) pureBarrelFiles.add(rel);
      }
    }
  }

  // 2. Build untouched imported dependency contracts (export const + function/class/return) first so callers never starve them
  const depLinesByPath = coneDependencyLines(cwd, diff, {
    changedPaths: [...changedPaths, ...importsOnly], fileMap, maxFileBytes: CONE_MAX_FILE_BYTES,
  });
  for (const [depPath, wantedSyms] of importedSymsByDep) {
    if (changedSet.has(depPath)) continue;
    const depLines = (fileMap.get(depPath) || '').split(/\r?\n/);
    const { wantedBlocks, otherBlocks } = extractConstDeclarationBlocks(depLines, wantedSyms);
    const sigLines = [];
    for (let i = 0; i < depLines.length; i += 1) {
      const t = depLines[i].trim();
      if (/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+|^(?:export\s+)?class\s+|^return\s+|^module\.exports\s*=/.test(t)) {
        sigLines.push(`  L${i + 1}: ${t.slice(0, 140)}`);
      }
    }
    const combined = [...wantedBlocks, ...sigLines, ...otherBlocks].slice(0, 10);
    if (combined.length > 0) depLinesByPath.set(depPath, combined);
  }
  const depSectionLines = [...depLinesByPath]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .flatMap(([depPath, lines]) => [`// Untouched imported dependency: ${depPath}`, ...lines]);

  // 1. Build untouched workspace caller/consumer blocks, prioritizing real 1/2-hop callers over pass-through barrels
  const directPatterns = [...exportedSymbols].slice(0, 30).map((sym) => new RegExp(`\\b${escapeRegExp(sym)}\\b`));
  const realCallerBlocks = [];
  const barrelBlocks = [];

  for (const [rel, src] of fileMap.entries()) {
    if (changedSet.has(rel)) continue;
    const localPatterns = [...directPatterns];
    const viaAnnotations = new Set();

    if (/\.[cm]?[jt]sx?$/i.test(extname(rel))) {
      for (const m of src.matchAll(/^\s*import\s*\{([^}]+)\}\s*from\s*['"](\.[^'"]+)['"]/gm)) {
        const target = resolveConeRelativeModule(rel, m[2], fileMap);
        if (!target || !providerExports.has(target)) continue;
        const pMap = providerExports.get(target);
        for (const part of m[1].split(',')) {
          const [imported, local = imported] = part.trim().split(/\s+as\s+/).map((s) => s.trim());
          if (!imported) continue;
          if (pMap.has(imported)) {
            const info = pMap.get(imported);
            localPatterns.push(new RegExp(`\\b${escapeRegExp(local)}\\b`));
            if (info.viaBarrel) viaAnnotations.add(info.viaBarrel);
          } else {
            for (const info of pMap.values()) {
              if (info.namespaceSym === imported && info.memberSym) {
                localPatterns.push(new RegExp(`\\b${escapeRegExp(local)}\\.${escapeRegExp(info.memberSym)}\\b`));
                if (info.viaBarrel) viaAnnotations.add(info.viaBarrel);
              }
            }
          }
        }
      }
      for (const m of src.matchAll(/^\s*import\s*\*\s*as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s*['"](\.[^'"]+)['"]/gm)) {
        const target = resolveConeRelativeModule(rel, m[2], fileMap);
        if (!target || !providerExports.has(target)) continue;
        const pMap = providerExports.get(target);
        const ns = m[1];
        for (const [expSym, info] of pMap.entries()) {
          if (!expSym.includes('.')) {
            localPatterns.push(new RegExp(`\\b${escapeRegExp(ns)}\\.${escapeRegExp(expSym)}\\b`));
            if (info.viaBarrel) viaAnnotations.add(info.viaBarrel);
          }
        }
      }
    }

    if (localPatterns.length === 0) continue;

    const lines = src.split(/\r?\n/);
    const hitIndices = [];
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!pureBarrelFiles.has(rel) && viaAnnotations.size > 0 && trimmed.startsWith('import ')) continue;
      if (localPatterns.some((rx) => rx.test(lines[i]))) hitIndices.push(i);
    }
    if (!hitIndices.length) continue;

    const snippetSet = new Set();
    const radiusAfter = pureBarrelFiles.has(rel) ? 1 : 4;
    for (const idx of hitIndices) {
      for (let k = Math.max(0, idx - 1); k <= Math.min(lines.length - 1, idx + radiusAfter); k += 1) snippetSet.add(k);
    }
    const maxPerCaller = pureBarrelFiles.has(rel) ? 4 : 14;
    const ordered = [...snippetSet].sort((a, b) => a - b).slice(0, maxPerCaller);
    const viaSuffix = viaAnnotations.size > 0 ? ` (via ${[...viaAnnotations][0]})` : '';
    const block = [
      `// Untouched workspace caller/consumer: ${rel}${viaSuffix}`,
      ...ordered.map((k) => `  L${k + 1}: ${lines[k].slice(0, 140)}`),
    ];
    if (pureBarrelFiles.has(rel)) barrelBlocks.push(block);
    else realCallerBlocks.push(block);
  }

  const reservedDepCap = Math.min(depSectionLines.length, Math.min(22, Math.floor(maxLines * 0.42)));
  const callerBudget = maxLines - reservedDepCap;

  const outCallerLines = [];
  for (const block of [...realCallerBlocks, ...barrelBlocks]) {
    if (outCallerLines.length >= callerBudget) break;
    const avail = callerBudget - outCallerLines.length;
    if (avail >= 2) outCallerLines.push(...block.slice(0, avail));
  }

  const remainingForDeps = maxLines - outCallerLines.length;
  const outLines = [...outCallerLines, ...depSectionLines.slice(0, remainingForDeps)];

const CONE_CALL_HEADER = '// Untouched workspace caller/consumer: ';
const CONE_DEP_HEADER = '// Untouched imported dependency: ';
const RE_CONE_CALL_EXPR = /\b([A-Za-z_$][\w$]*)\s*\(/g;

function importedProducerBindings(text, relPath, changedSet, symbols) {
  const names = new Map();
  const symSet = new Set(symbols);
  for (const m of text.matchAll(/^\s*import\s*\{([^}]+)\}\s*from\s*['"](\.[^'"]+)['"]/gm)) {
    const base = posix.normalize(posix.join(posix.dirname(relPath), m[2]));
    const candidates = [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, `${base}.ts`, `${base}.tsx`, `${base}/index.js`, `${base}/index.mjs`, `${base}/index.ts`];
    const producer = candidates.find((c) => changedSet.has(c));
    if (!producer) continue;
    for (const item of m[1].split(',')) {
      const [orig, local = orig] = item.trim().split(/\s+as\s+/).map((s) => s.trim());
      if (orig && symSet.has(orig)) names.set(local, producer);
    }
  }
  return names;
}

function rotateProducerCallSites(stockText, fileMap, changedSet, symbols, maxLines) {
  const queues = new Map();
  for (const [rel, text] of fileMap.entries()) {
    if (changedSet.has(rel)) continue;
    const bindings = importedProducerBindings(text, rel, changedSet, symbols);
    if (bindings.size === 0) continue;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const shown = lines[i].slice(0, 140);
      for (const [, name] of shown.matchAll(RE_CONE_CALL_EXPR)) {
        const producer = bindings.get(name);
        if (!producer) continue;
        if (!queues.has(producer)) queues.set(producer, []);
        const list = queues.get(producer);
        if (list.length >= 128) break;
        list.push({
          title: `${CONE_CALL_HEADER}${rel}`,
          site: `  L${i + 1}: ${shown}`,
          next: i + 1 < lines.length ? `  L${i + 2}: ${lines[i + 1].slice(0, 140)}` : null,
        });
        break;
      }
    }
  }
  if (queues.size < 2) return stockText;

  const original = new Map();
  let title;
  for (const line of stockText.split('\n')) {
    if (line.startsWith('// ')) {
      title = line;
      original.set(title, new Set());
    } else if (title) {
      original.get(title).add(line);
    }
  }

  const kept = new Map();
  let count = 0;
  const add = (key, line = null) => {
    if (!kept.has(key)) {
      kept.set(key, new Set());
      count += 1;
    }
    if (line && !kept.get(key).has(line)) {
      kept.get(key).add(line);
      count += 1;
    }
  };

  for (const [key, lines] of original.entries()) {
    if (key.startsWith(CONE_DEP_HEADER)) add(key);
    for (const line of lines) {
      if (key.startsWith(CONE_DEP_HEADER) || /[\w$]\s*\(/.test(line)) add(key, line);
    }
  }

  const reserved = count;
  const limit = Math.min(maxLines, reserved + 18);
  for (let i = 0; ; i += 1) {
    let emitted = false;
    for (const list of queues.values()) {
      const item = list[i];
      if (!item) continue;
      emitted = true;
      if (kept.get(item.title)?.has(item.site)) continue;
      const cost =
        Number(!kept.has(item.title)) +
        1 +
        Number(Boolean(item.next && !kept.get(item.title)?.has(item.next)));
      if (count + cost > limit) continue;
      add(item.title, item.site);
      add(item.title, item.next);
    }
    if (!emitted) break;
  }

  if (count === reserved) return stockText;

  for (const [key, lines] of original.entries()) {
    for (const line of lines) {
      if (count + 1 + Number(!kept.has(key)) <= maxLines) add(key, line);
    }
  }

  const lineNum = (s) => Number(/^  L(\d+):/.exec(s)?.[1] ?? 0);
  return [...kept.entries()]
    .flatMap(([k, lines]) => [k, ...[...lines].sort((a, b) => lineNum(a) - lineNum(b))])
    .slice(0, maxLines)
    .join('\n');
}

function parseDiffRemovedAndHunkText(diff) {
  const minusLines = [];
  const hunkLines = [];
  for (const line of String(diff ?? '').split(/\r?\n/)) {
    if (line.startsWith('diff --git ') || line.startsWith('---') || line.startsWith('+++') || line.startsWith('@@')) continue;
    if (line.startsWith('-')) {
      minusLines.push(line.slice(1));
      hunkLines.push(line.slice(1));
    } else if (line.startsWith('+') || line.startsWith(' ')) {
      hunkLines.push(line.slice(1));
    }
  }
  return { removedDiffText: minusLines.join('\n'), diffHunkText: hunkLines.join('\n') };
}

function extractBalancedSlice(text, openIdx, openCh, closeCh) {
  let depth = 0;
  let quote = null;
  let esc = false;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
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

function splitTopLevelCallArgs(argBody) {
  const out = [];
  let dP = 0;
  let dB = 0;
  let dK = 0;
  let q = null;
  let esc = false;
  let start = 0;
  for (let i = 0; i < argBody.length; i += 1) {
    const ch = argBody[i];
    if (q) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') q = ch;
    else if (ch === '(') dP += 1;
    else if (ch === ')') dP -= 1;
    else if (ch === '{') dB += 1;
    else if (ch === '}') dB -= 1;
    else if (ch === '[') dK += 1;
    else if (ch === ']') dK -= 1;
    else if (ch === ',' && dP === 0 && dB === 0 && dK === 0) {
      out.push(argBody.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = argBody.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function charIndexToLineIndex(text, charIdx) {
  let ln = 0;
  for (let i = 0; i < charIdx && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) ln += 1;
  }
  return ln;
}

function collectSeamTopicConstants(fileMap) {
  const map = new Map();
  for (const [rel, src] of fileMap.entries()) {
    if (!/\.[cm]?[jt]sx?$/i.test(extname(rel))) continue;
    for (const m of src.matchAll(/(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:Object\.freeze\s*\(\s*)?\{/g)) {
      const obj = m[1];
      const braceIdx = m.index + m[0].lastIndexOf('{');
      const block = extractBalancedSlice(src, braceIdx, '{', '}');
      for (const pm of block.matchAll(/\b([A-Za-z_$][\w$]*)\s*:\s*(['"`])([^'"`$]+)\2/g)) {
        map.set(`${obj}.${pm[1]}`, pm[3]);
        if (/^[A-Z0-9_]+$/.test(pm[1])) map.set(pm[1], pm[3]);
      }
    }
    for (const sm of src.matchAll(/(?:export\s+)?const\s+([A-Z][A-Z0-9_]{2,})\s*=\s*(['"`])([^'"`$]+)\2/g)) {
      map.set(sm[1], sm[3]);
    }
  }
  return map;
}

function resolveSeamTopicCanonical(expr, topicMap) {
  const t = String(expr ?? '').trim();
  const lit = /^(['"`])([^'"`$]+)\1$/.exec(t);
  if (lit) return lit[2];
  if (topicMap.has(t)) return topicMap.get(t);
  const tail = t.includes('.') ? t.split('.').pop() : null;
  if (tail && topicMap.has(tail)) return topicMap.get(tail);
  return t;
}

function stripSeamTopicVersion(canonical) {
  return String(canonical ?? '').replace(/\.v\d+$/i, '');
}

function extractPubSubSeamBlocks(fileMap, changedSet, removedDiffText, alreadySurfacedCallers) {
  const topicMap = collectSeamTopicConstants(fileMap);
  const targetCanonicals = new Set();
  const targetStems = new Set();
  const emitRx = /\b([A-Za-z0-9_$.]+)\.(emit|emitAsync|publish|publishAsync|dispatch|dispatchAsync|notify)\s*\(/g;

  const harvestEmits = (src) => {
    for (const m of src.matchAll(emitRx)) {
      const pIdx = m.index + m[0].lastIndexOf('(');
      const args = splitTopLevelCallArgs(extractBalancedSlice(src, pIdx, '(', ')').slice(1, -1));
      if (!args[0]) continue;
      const can = resolveSeamTopicCanonical(args[0], topicMap);
      if (can) {
        targetCanonicals.add(can);
        targetStems.add(stripSeamTopicVersion(can));
      }
    }
  };

  for (const rel of changedSet) {
    const src = fileMap.get(rel);
    if (src) harvestEmits(src);
  }
  if (removedDiffText) harvestEmits(removedDiffText);
  if (targetCanonicals.size === 0) return [];

  const subRx = /\b([A-Za-z0-9_$.]+)\.(on|once|addListener|subscribe|register|handle)\s*\(/g;
  const blocks = [];

  for (const [rel, src] of fileMap.entries()) {
    if (changedSet.has(rel) || alreadySurfacedCallers.has(rel)) continue;
    if (!/\.[cm]?[jt]sx?$/i.test(extname(rel))) continue;
    const lines = src.split(/\r?\n/);
    const pickedLineIdxs = new Set();
    const matchedTopics = new Set();

    for (const m of src.matchAll(subRx)) {
      const pIdx = m.index + m[0].lastIndexOf('(');
      const paren = extractBalancedSlice(src, pIdx, '(', ')');
      const args = splitTopLevelCallArgs(paren.slice(1, -1));
      if (args.length < 2) continue;
      const subCan = resolveSeamTopicCanonical(args[0], topicMap);
      if (!targetCanonicals.has(subCan) && !targetStems.has(stripSeamTopicVersion(subCan))) continue;

      matchedTopics.add(subCan);
      const startLn = charIndexToLineIndex(src, m.index);
      const endLn = Math.min(lines.length - 1, charIndexToLineIndex(src, pIdx + paren.length));
      for (let k = startLn; k <= Math.min(endLn, startLn + 7); k += 1) {
        if (lines[k].trim()) pickedLineIdxs.add(k);
      }

      const handlerTrim = args[1].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(handlerTrim)) {
        const safeHandler = escapeRegExp(handlerTrim);
        const fnRx = new RegExp(
          `^(?:export\\s+)?(?:async\\s+)?function\\s+${safeHandler}\\b|^(?:const|let)\\s+${safeHandler}\\s*=`,
        );
        for (let i = 0; i < lines.length; i += 1) {
          if (fnRx.test(lines[i].trim())) {
            for (let k = i; k <= Math.min(lines.length - 1, i + 5); k += 1) {
              if (lines[k].trim()) pickedLineIdxs.add(k);
            }
            break;
          }
        }
      }
    }

    if (pickedLineIdxs.size > 0) {
      const ordered = [...pickedLineIdxs].sort((a, b) => a - b).slice(0, 9);
      blocks.push([
        `// Untouched zero-import pub/sub subscriber: ${rel} (topic: ${[...matchedTopics].join(', ')})`,
        ...ordered.map((k) => `  L${k + 1}: ${lines[k].slice(0, 140)}`),
      ]);
    }
  }
  return blocks;
}

function normalizeSeamUriTemplate(rawPath) {
  let s = String(rawPath ?? '').trim();
  if (!s) return null;
  s = s.replace(/^\$\{[^}]+\}/, '').replace(/^https?:\/\/[^/]+/i, '');
  const qIdx = s.indexOf('?');
  if (qIdx !== -1) s = s.slice(0, qIdx);
  if (!s.startsWith('/')) return null;
  const segs = s
    .split('/')
    .filter(Boolean)
    .map((seg) => {
      if (seg.startsWith(':') || /^\{[^}]+\}$/.test(seg) || seg.includes('${') || seg === '([^/]+)') {
        return '*';
      }
      return seg;
    });
  return segs.length > 0 ? '/' + segs.join('/') : null;
}

function extractSeamServerHttpRoutes(text) {
  const routes = [];
  const src = String(text ?? '');
  for (const m of src.matchAll(/\bmethod\s*:\s*['"]([A-Za-z]+)['"]\s*,\s*path\s*:\s*['"]([^'"]+)['"]/g)) {
    const norm = normalizeSeamUriTemplate(m[2]);
    if (norm) routes.push({ method: m[1].toUpperCase(), norm });
  }
  for (const m of src.matchAll(/\b(?:router|app|server|fastify|hono|api)\.(get|post|put|patch|delete)\s*\(\s*['"]([^'"]+)['"]/gi)) {
    const norm = normalizeSeamUriTemplate(m[2]);
    if (norm) routes.push({ method: m[1].toUpperCase(), norm });
  }
  for (const m of src.matchAll(/\b(?:addRoute|registerRoute|defineRoute|route)\s*\(\s*['"]([A-Za-z]+)['"]\s*,\s*['"]([^'"]+)['"]/gi)) {
    const norm = normalizeSeamUriTemplate(m[2]);
    if (norm) routes.push({ method: m[1].toUpperCase(), norm });
  }
  return routes;
}

function extractSeamClientHttpSites(src) {
  const text = String(src ?? '');
  const sites = [];

  for (const m of text.matchAll(
    /\b(?:httpRequest|requestJson|sendRequest|callApi)\s*\(\s*['"]([A-Za-z]+)['"]\s*,\s*(?:`([^`]+)`|['"]([^'"]+)['"])/g,
  )) {
    const norm = normalizeSeamUriTemplate(m[2] ?? m[3]);
    if (norm) sites.push({ method: m[1].toUpperCase(), norm, lineIdx: charIndexToLineIndex(text, m.index) });
  }

  for (const m of text.matchAll(
    /\b(?:(?:this\.)?(?:apiClient|client|httpClient|http|sdkClient|bffClient|transport|axios|ky))\.(get|post|put|patch|delete)\s*\(\s*(?:`([^`]+)`|['"]([^'"]+)['"])/gi,
  )) {
    const norm = normalizeSeamUriTemplate(m[2] ?? m[3]);
    if (norm) sites.push({ method: m[1].toUpperCase(), norm, lineIdx: charIndexToLineIndex(text, m.index) });
  }

  for (const m of text.matchAll(/\bfetch\s*\(\s*(?:`([^`]+)`|['"]([^'"]+)['"])/g)) {
    const norm = normalizeSeamUriTemplate(m[1] ?? m[2]);
    if (norm) {
      const win = text.slice(m.index, Math.min(text.length, m.index + 260));
      const mm = /\bmethod\s*:\s*['"]([A-Za-z]+)['"]/.exec(win);
      sites.push({
        method: (mm ? mm[1] : 'GET').toUpperCase(),
        norm,
        lineIdx: charIndexToLineIndex(text, m.index),
      });
    }
  }
  return sites;
}

function extractHttpSeamBlocks(fileMap, changedSet, removedDiffText, diffHunkText, alreadySurfacedCallers) {
  const hunkKeys = new Set();
  for (const r of extractSeamServerHttpRoutes(diffHunkText)) {
    hunkKeys.add(`${r.method} ${r.norm}`);
  }
  const targetKeys = new Set(hunkKeys);
  const targetPaths = new Set();
  const harvest = (src) => {
    for (const r of extractSeamServerHttpRoutes(src)) {
      targetKeys.add(`${r.method} ${r.norm}`);
      targetPaths.add(r.norm);
    }
  };
  for (const rel of changedSet) {
    const src = fileMap.get(rel);
    if (src) harvest(src);
  }
  if (removedDiffText) harvest(removedDiffText);
  if (targetKeys.size === 0) return [];

  const primaryBlocks = [];
  const secondaryBlocks = [];
  for (const [rel, src] of fileMap.entries()) {
    if (changedSet.has(rel) || alreadySurfacedCallers.has(rel)) continue;
    if (!/\.[cm]?[jt]sx?$/i.test(extname(rel))) continue;
    if (extractSeamServerHttpRoutes(src).length > 0 && extractSeamClientHttpSites(src).length === 0) continue;
    const sites = extractSeamClientHttpSites(src).filter(
      (s) => targetKeys.has(`${s.method} ${s.norm}`) || targetPaths.has(s.norm),
    );
    if (sites.length === 0) continue;

    const hitsHunkRoute = sites.some((s) => hunkKeys.has(`${s.method} ${s.norm}`));
    const lines = src.split(/\r?\n/);
    const picked = new Set();
    const labels = new Set();
    for (const s of sites) {
      labels.add(`${s.method} ${s.norm}`);
      const lo = Math.max(0, s.lineIdx - 1);
      const hi = Math.min(lines.length - 1, s.lineIdx + 10);
      for (let k = lo; k <= hi; k += 1) {
        if (lines[k].trim()) picked.add(k);
      }
    }
    const ordered = [...picked].sort((a, b) => a - b).slice(0, 11);
    const block = [
      `// Untouched zero-import HTTP consumer: ${rel} (${[...labels].join(', ')})`,
      ...ordered.map((k) => `  L${k + 1}: ${lines[k].slice(0, 140)}`),
    ];
    if (hitsHunkRoute) primaryBlocks.push(block);
    else secondaryBlocks.push(block);
  }
  return [...primaryBlocks, ...secondaryBlocks];
}

const SEAM_SQL_STOP_TABLES = new Set(['select', 'where', 'values', 'set', 'table', 'index', 'exists', 'not', 'into']);

function extractSeamModifiedSqlTables(src) {
  const tables = new Set();
  const text = String(src ?? '');
  const patterns = [
    /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["'`]?([A-Za-z_][\w]*)["'`]?/gi,
    /\bALTER\s+TABLE\s+["'`]?([A-Za-z_][\w]*)["'`]?/gi,
    /\bINSERT\s+(?:OR\s+(?:REPLACE|IGNORE|ABORT|FAIL|ROLLBACK)\s+)?INTO\s+["'`]?([A-Za-z_][\w]*)["'`]?/gi,
    /\bUPDATE\s+["'`]?([A-Za-z_][\w]*)["'`]?\s+SET\b/gi,
  ];
  for (const rx of patterns) {
    for (const m of text.matchAll(rx)) {
      const tbl = m[1].toLowerCase();
      if (tbl.length >= 3 && !SEAM_SQL_STOP_TABLES.has(tbl)) tables.add(tbl);
    }
  }
  return tables;
}

function extractSqlSeamBlocks(fileMap, changedSet, removedDiffText, alreadySurfacedCallers) {
  const targetTables = new Set();
  for (const rel of changedSet) {
    const src = fileMap.get(rel);
    if (src) {
      for (const t of extractSeamModifiedSqlTables(src)) targetTables.add(t);
    }
  }
  if (removedDiffText) {
    for (const t of extractSeamModifiedSqlTables(removedDiffText)) targetTables.add(t);
  }
  if (targetTables.size === 0) return [];

  const blocks = [];
  for (const [rel, src] of fileMap.entries()) {
    if (changedSet.has(rel) || alreadySurfacedCallers.has(rel)) continue;
    const lines = src.split(/\r?\n/);
    const picked = new Set();
    const hitTables = new Set();

    for (const tbl of targetTables) {
      const tblRx = new RegExp(`\\b(?:FROM|JOIN|INTO|UPDATE)\\s+["'\`]?${escapeRegExp(tbl)}["'\`]?\\b`, 'i');
      if (!tblRx.test(src)) continue;
      for (let i = 0; i < lines.length; i += 1) {
        if (tblRx.test(lines[i])) {
          hitTables.add(tbl);
          const lo = Math.max(0, i - 1);
          const hi = Math.min(lines.length - 1, i + 9);
          for (let k = lo; k <= hi; k += 1) {
            if (lines[k].trim()) picked.add(k);
          }
        }
      }
      for (let i = 0; i < lines.length; i += 1) {
        if (/\b(?:row|record|item|r)\.[A-Za-z_][\w]*\b/.test(lines[i])) {
          picked.add(i);
        }
      }
    }

    if (picked.size > 0) {
      const ordered = [...picked].sort((a, b) => a - b).slice(0, 10);
      blocks.push([
        `// Untouched zero-import SQL table consumer: ${rel} (table: ${[...hitTables].join(', ')})`,
        ...ordered.map((k) => `  L${k + 1}: ${lines[k].slice(0, 140)}`),
      ]);
    }
  }
  return blocks;
}

function splitConeIntoBlocks(coneText) {
  const callerBlocks = [];
  const depBlocks = [];
  if (!coneText || !coneText.trim()) return { callerBlocks, depBlocks };
  let cur = null;
  let curKind = null;
  for (const line of coneText.split('\n')) {
    if (line.startsWith('// Untouched imported dependency:')) {
      if (cur) (curKind === 'dep' ? depBlocks : callerBlocks).push(cur);
      cur = [line];
      curKind = 'dep';
    } else if (line.startsWith('// ')) {
      if (cur) (curKind === 'dep' ? depBlocks : callerBlocks).push(cur);
      cur = [line];
      curKind = 'caller';
    } else if (cur) {
      cur.push(line);
    }
  }
  if (cur) (curKind === 'dep' ? depBlocks : callerBlocks).push(cur);
  return { callerBlocks, depBlocks };
}

function packConeBlocksFairly(blocks, budget) {
  if (budget <= 0 || blocks.length === 0) return [];
  const activeCount = Math.min(blocks.length, Math.floor(budget / 2));
  if (activeCount === 0) return [];
  const selected = blocks.slice(0, activeCount).map((b) => [b[0]]);
  let used = activeCount;
  let cursor = 1;
  while (used < budget) {
    let added = false;
    for (let bIdx = 0; bIdx < activeCount && used < budget; bIdx += 1) {
      if (cursor < blocks[bIdx].length) {
        selected[bIdx].push(blocks[bIdx][cursor]);
        used += 1;
        added = true;
      }
    }
    if (!added) break;
    cursor += 1;
  }
  return selected.flat();
}

function mergeZeroImportSeamCone(stockCone, fileMap, changedSet, diff, maxLines) {
  const alreadySurfacedCallers = new Set();
  for (const m of stockCone.matchAll(/^\/\/ Untouched workspace caller\/consumer:\s*([^\s(]+)/gm)) {
    alreadySurfacedCallers.add(m[1].trim());
  }
  const { removedDiffText, diffHunkText } = parseDiffRemovedAndHunkText(diff);
  const seamBlocks = [
    ...extractPubSubSeamBlocks(fileMap, changedSet, removedDiffText, alreadySurfacedCallers),
    ...extractHttpSeamBlocks(fileMap, changedSet, removedDiffText, diffHunkText, alreadySurfacedCallers),
    ...extractSqlSeamBlocks(fileMap, changedSet, removedDiffText, alreadySurfacedCallers),
  ];
  if (seamBlocks.length === 0) return stockCone;

  const { callerBlocks, depBlocks } = splitConeIntoBlocks(stockCone);
  const seamRawLen = seamBlocks.reduce((s, b) => s + b.length, 0);
  const depRawLen = depBlocks.reduce((s, b) => s + b.length, 0);
  const callerRawLen = callerBlocks.reduce((s, b) => s + b.length, 0);

  const seamReserve = Math.min(seamRawLen, Math.max(18, Math.floor(maxLines * 0.52)));
  const depReserve = Math.min(depRawLen, Math.floor(maxLines * 0.22));
  const callerReserve = Math.min(callerRawLen, maxLines - seamReserve - depReserve);

  let leftover = maxLines - (seamReserve + depReserve + callerReserve);
  const seamExtra = Math.min(Math.max(0, seamRawLen - seamReserve), leftover);
  leftover -= seamExtra;
  const callerExtra = Math.min(Math.max(0, callerRawLen - callerReserve), leftover);
  leftover -= callerExtra;
  const depExtra = Math.min(Math.max(0, depRawLen - depReserve), leftover);

  const seamLines = packConeBlocksFairly(seamBlocks, seamReserve + seamExtra);
  const callerLines = packConeBlocksFairly(callerBlocks, callerReserve + callerExtra);
  const depLines = packConeBlocksFairly(depBlocks, depReserve + depExtra);

  return [...seamLines, ...callerLines, ...depLines].slice(0, maxLines).join('\n');
}

  const rawCone = outLines.slice(0, maxLines).join('\n');
  const importCone =
    outLines.length >= maxLines && changedSet.size >= 2
      ? rotateProducerCallSites(rawCone, fileMap, changedSet, [...exportedSymbols].slice(0, 30), maxLines)
      : rawCone;

  if (!isGuardEnabled('second-look-zero-import-seams', { disabledRules })) return importCone;
  return mergeZeroImportSeamCone(importCone, fileMap, changedSet, diff, maxLines);
}

/** Headings a second look may choose from: numbered ones when the spec has at least three. */
export function specSections(markdown) {
  if (typeof markdown !== 'string' || !markdown.trim()) return [];
  const headings = [];
  let fence = null;
  for (const line of markdown.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && (!fence || (marker[0] === fence[0] && marker.length >= fence.length))) {
      fence = fence ? null : marker;
    } else if (!fence) {
      const heading = /^#{2,4} +(.+?)\s*$/.exec(line)?.[1];
      if (heading) headings.push(heading);
    }
  }
  const numbered = headings.filter(heading => /^\d+(\.\d+)+\.? /.test(heading));
  return numbered.length >= 3 ? numbered : headings;
}

/**
 * Build the one prompt for the second look. A task with at least three section
 * headings is a spec, and the model names sections. Any other task is checked by
 * its requirements. Returns null for an empty change or one over the size limit.
 */
export function buildSecondLookPrompt({ task, diff, interfaceCone = '' }) {
  if (typeof diff !== 'string' || !diff.trim()) return null;
  task = typeof task === 'string' ? task : '';
  const cone = typeof interfaceCone === 'string' ? interfaceCone.trim() : '';
  if (task.length + diff.length + cone.length > SECOND_LOOK_MAX_CHARS) return null;
  const coneNote = cone
    ? ' A deterministic 1-hop `<interface_cone>` slice of untouched callers and imported helpers is included after `<change>`; audit `<change>` against both the rules and those caller/dependency contracts.'
    : '';
  const sections = specSections(task);
  if (sections.length >= 3) {
    return {
      mode: 'sections',
      prompt: [
        `Below are a specification and an engineer's change that implements it. The change has already passed initial checks, so focus only on subtle or combined requirements that may still be broken.${coneNote}`,
        'You have no tools and cannot open files. Everything you need is below, so answer in this one reply.',
        'Choose 0 to 3 sections of the specification whose rules this change clearly still breaks. Read the code carefully against the rules, including exact values, error paths, caller/dependency contracts, and how rules combine. Do not choose a section only because it is long or important. If no rule violation is evidenced by the code below, abstain with {"sections":[]} rather than guessing. Copy each title exactly from this list:',
        sections.map(section => `- ${section}`).join('\n'),
        'Reply with JSON only, most likely first: {"sections":[{"title":"...","rule":"the rule most likely broken","why":"what in the code may break it"}]} or {"sections":[]}',
        task,
        `<change>\n${diff}\n</change>`,
        cone ? `<interface_cone>\n${cone}\n</interface_cone>` : '',
        'Now reply once with the JSON described at the top, and nothing after it.',
      ].filter(Boolean).join('\n\n'),
    };
  }
  return {
    mode: 'requirements',
    prompt: [
      `Below are a task and an engineer's change that implements it. The change has already passed initial checks, so focus only on subtle or combined requirements that may still be broken.${coneNote}`,
      'You have no tools and cannot open files. Everything you need is below, so answer in this one reply.',
      'Choose 0 to 3 requirements or behaviors in the task that this change clearly still breaks. Read the code carefully against the task, including exact values, error paths, caller/dependency contracts, and how requirements combine. Do not choose a requirement only because it is long or important. If no requirement violation is evidenced by the code below, abstain with {"requirements":[]} rather than guessing. Quote each requirement from the task as closely as you can.',
      'Reply with JSON only, most likely first: {"requirements":[{"requirement":"...","why":"what in the code may break it"}]} or {"requirements":[]}',
      `<task>\n${task}\n</task>`,
      `<change>\n${diff}\n</change>`,
      cone ? `<interface_cone>\n${cone}\n</interface_cone>` : '',
      'Now reply once with the JSON described at the top, and nothing after it.',
    ].filter(Boolean).join('\n\n'),
  };
}

/** Parse the first complete JSON object in `text`. Some models add notes or repeat it. */
function firstJsonObject(text) {
  const start = text.indexOf('{');
  let depth = 0;
  let quoted = false;
  for (let i = start; i >= 0 && i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '\\') i += 1;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{') depth += 1;
    else if (char === '}' && (depth -= 1) === 0) return JSON.parse(text.slice(start, i + 1));
  }
  throw new Error('No complete JSON object');
}

const FIELDS = {
  sections: { key: 'sections', fields: { title: 240, rule: 600, why: 1200 } },
  requirements: { key: 'requirements', fields: { requirement: 600, why: 1200 } },
};

/** Return 0 to 3 valid picks from a tool-less assistant reply (`[]` for explicit abstention), or null. */
export function parseSecondLookPicks(message, mode) {
  const shape = FIELDS[mode];
  if (!shape || message?.role !== 'assistant' || message.stopReason !== 'stop' || !Array.isArray(message.content)) return null;
  const text = message.content.filter(block => block?.type === 'text').map(block => block.text).join('\n');
  let picks;
  try {
    picks = firstJsonObject(text)[shape.key];
  } catch {
    return null;
  }
  if (!Array.isArray(picks)) return null;
  if (picks.length === 0) return [];
  const names = Object.keys(shape.fields);
  const valid = picks
    .filter(pick => names.every(name => typeof pick?.[name] === 'string' && pick[name].trim()))
    .slice(0, MAX_PICKS)
    .map(pick => Object.fromEntries(names.map(name => [name, clipText(pick[name].trim(), shape.fields[name])])));
  return valid.length ? valid : null;
}

/** Word the picks as a targeted check that leaves conforming code alone. */
export function formatSecondLookMessage({ model, mode, picks }) {
  if (mode === 'sections') {
    return [
      `${SECOND_LOOK_MARK} A separate reviewer${model ? ` (${model})` : ''} read the specification and your current changes without running code, and chose the parts most likely to hide a remaining defect:`,
      ...picks.map((pick, i) => `${i + 1}. Section "${pick.title}"\n   Rule: ${pick.rule}\n   Why to check: ${pick.why}`),
      'For each part above, re-read that section of the specification, check every rule against your code (including exact values, error cases, and how rules combine), and fix anything that breaks the specification. Leave code that already follows the specification as it is, then finish.',
    ].join('\n');
  }
  return [
    `${SECOND_LOOK_MARK} A separate reviewer${model ? ` (${model})` : ''} read the task and your current changes without running code, and chose the requirements most likely to hide a remaining defect:`,
    ...picks.map((pick, i) => `${i + 1}. Requirement: ${pick.requirement}\n   Why to check: ${pick.why}`),
    'For each requirement above, re-read it in the task, check your code against it (including exact values, error cases, and how requirements combine), and fix anything that breaks it. Leave code that already follows the specification as it is, then finish.',
  ].join('\n');
}

/**
 * The change as one diff against HEAD, new untracked files included. It is read
 * once, so later edits do not change what the second look saw. Reading changes
 * neither the index nor the object store.
 */
export function changeSnapshot(cwd, { maxChars = SECOND_LOOK_MAX_CHARS, deadline = Infinity } = {}) {
  const parts = [];
  function append(text) {
    maxChars -= text.length;
    if (maxChars < 0) throw new Error('The task and change exceed the size limit.');
    parts.push(text);
  }
  const git = (args, codes = [0]) => {
    const remaining = Math.ceil(deadline - Date.now());
    if (remaining <= 0) throw new Error('The time limit for reading the change was reached.');
    const run = spawnSync('git', args, {
      cwd, encoding: 'utf8', timeout: Math.min(remaining, 10_000), maxBuffer: 8 * 1024 * 1024, detached: !hangupStopsRun,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (run.error) throw run.error;
    if (!codes.includes(run.status)) throw new Error(`git ${args[0]} exited with ${run.status ?? run.signal}`);
    return run.stdout;
  };
  const flags = ['--no-ext-diff', '--no-textconv', '--no-color'];
  append(git(['diff', ...flags, 'HEAD', '--']));
  for (const path of git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)) {
    const diff = git(['diff', ...flags, '--no-index', '--', '/dev/null', path], [0, 1]);
    append(diff);
  }
  return parts.join('');
}

/**
 * Ask `secondLook.complete` once, with no tools. Each provider attempt is charged
 * to `spend` before the next. Resolves to a record for result.json and events.jsonl;
 * `message` is set only when there is something for the builder to check.
 * Never throws: an error, a timeout, the spending limit or an empty answer skip it.
 */
export async function runSecondLook({ secondLook, task, cwd, spend, signal, remainingMs, sessionId, disabledRules = [] }) {
  const startedAt = Date.now();
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };
  const record = {
    model: secondLook.model, ...(secondLook.thinking && { thinking: secondLook.thinking }),
    status: 'skipped', mode: null, picks: [], cost_usd: 0,
  };
  const done = (status, fields = {}) => ({
    ...record, status, ...fields, cost_usd: usage.cost.total, usage, elapsed_ms: Date.now() - startedAt,
  });

  const deadline = startedAt + Math.min(SECOND_LOOK_TIMEOUT_MS, remainingMs);
  let request;
  try {
    const maxChars = SECOND_LOOK_MAX_CHARS - (typeof task === 'string' ? task.length : 0);
    const diff = changeSnapshot(cwd, { maxChars, deadline });
    const interfaceCone = extractInterfaceCone(cwd, diff, { disabledRules });
    request = buildSecondLookPrompt({ task, diff, interfaceCone });
  } catch (error) {
    return done('skipped', { reason: `The change could not be read: ${error.message}` });
  }
  if (!request) return done('skipped', { reason: 'The change is empty or the task and change exceed the size limit.' });
  record.mode = request.mode;

  const timeoutMs = Math.min(secondLook.timeoutMs ?? SECOND_LOOK_TIMEOUT_MS, Math.floor(deadline - Date.now()));
  if (!(timeoutMs > 0)) return done('skipped', { reason: 'The time limit leaves no time for a second look.' });
  const callSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const context = {
    systemPrompt: 'You check a code change against its requirements. You have no tools. Answer in one reply.',
    messages: [{ role: 'user', content: request.prompt, timestamp: Date.now() }],
  };
  async function attempt() {
    callSignal.throwIfAborted();
    if (spend.usd >= spend.limit) throw new Error('Spending limit reached before the second look.');
    const reply = await secondLook.complete(context, { signal: callSignal, sessionId });
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) usage[key] += reply?.usage?.[key] ?? 0;
    const cost = reply?.usage?.cost?.total ?? 0;
    usage.cost.total += cost;
    spend.usd += cost;
    return reply;
  }

  let reply;
  try {
    reply = await (secondLook.retry ?? (fn => fn()))(attempt, callSignal);
  } catch (error) {
    if (signal.aborted) return done('failed', { error: 'The run stopped during the second look.' });
    if (callSignal.aborted) return done('failed', { error: `The second look timed out after ${timeoutMs} ms.` });
    return done('failed', { error: error?.message ?? String(error) });
  }
  if (reply?.stopReason === 'error' || reply?.stopReason === 'aborted') {
    return done('failed', { error: reply.errorMessage ?? 'The second-look request failed.' });
  }
  if (spend.usd >= spend.limit) {
    return done('skipped', { reason: `The second look reached the spending limit of $${spend.limit.toFixed(2)}.` });
  }
  const picks = parseSecondLookPicks(reply, request.mode);
  if (picks === null) return done('failed', { error: `The second look named no ${request.mode}.` });
  if (picks.length === 0) return done('abstained', { picks: [] });
  const message = formatSecondLookMessage({ model: secondLook.model, mode: request.mode, picks });
  return { ...done('delivered', { picks }), message };
}
