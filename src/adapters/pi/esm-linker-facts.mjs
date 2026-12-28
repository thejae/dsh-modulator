// Deterministic $0-LLM (<4ms) Cardelli Node.js ESM link-interface fact resolver.
// On Node ESM linker failures (ERR_MODULE_NOT_FOUND, ERR_PACKAGE_PATH_NOT_EXPORTED,
// ERR_UNSUPPORTED_DIR_IMPORT, dynamic CJS named-export SyntaxError, missing ESM export),
// walks reachable local ESM imports from the failing importer and surfaces up to 6 broken
// link edges with disk targets, package.json#exports subpaths, and CJS/ESM export shapes.

import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, extname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveInsideCheckout } from './observations.mjs';

const MAX_MANIFESTS = 64;
const MAX_SOURCE_FILES = 40;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_FACTS = 6;

export const RE_NODE_ESM_LINKER_ERR =
  /\b(?:ERR_MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|ERR_UNSUPPORTED_DIR_IMPORT)\b|Named export '[^']+' not found\. The requested module '[^']+' is a CommonJS module|does not provide an export named '[^']+'/;

function normalizePosix(p) {
  const raw = String(p ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const parts = [];
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

function readBoundedText(cwd, targetPath, maxBytes = MAX_FILE_BYTES) {
  const res = resolveInsideCheckout(cwd, targetPath);
  if (!res.ok) return null;
  try {
    const st = lstatSync(res.absPath, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size > maxBytes) return null;
    const text = readFileSync(res.absPath, 'utf8');
    if (text.includes('\u0000')) return null;
    return { relPath: res.relPath, text };
  } catch {
    return null;
  }
}

export function usesBundlerModuleResolution(cwd) {
  const tsconfig = readBoundedText(cwd, 'tsconfig.json', 64 * 1024);
  if (!tsconfig) return false;
  return /"moduleResolution"\s*:\s*"bundler"/i.test(tsconfig.text);
}

function listWorkspacePackageManifests(cwd) {
  const manifests = [];
  const seen = new Set();
  const addManifest = (rel) => {
    const norm = normalizePosix(rel);
    if (!norm || seen.has(norm) || manifests.length >= MAX_MANIFESTS) return;
    const loaded = readBoundedText(cwd, norm, 128 * 1024);
    if (!loaded) return;
    seen.add(norm);
    manifests.push(loaded);
  };

  addManifest('package.json');
  const rootPkg = manifests[0];
  const candidateDirs = new Set(['packages', 'apps', 'libs']);

  if (rootPkg) {
    try {
      const parsed = JSON.parse(rootPkg.text);
      const rawWs = Array.isArray(parsed?.workspaces)
        ? parsed.workspaces
        : Array.isArray(parsed?.workspaces?.packages)
          ? parsed.workspaces.packages
          : [];
      for (const pattern of rawWs) {
        if (typeof pattern !== 'string' || pattern.startsWith('!')) continue;
        const clean = pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
        if (!clean.includes('*')) {
          addManifest(`${clean}/package.json`);
        } else {
          const baseDir = clean.split('*')[0].replace(/\/+$/, '');
          if (baseDir) candidateDirs.add(baseDir);
        }
      }
    } catch {
      // Ignore malformed root package.json
    }
  }

  for (const dirRel of candidateDirs) {
    const res = resolveInsideCheckout(cwd, dirRel);
    if (!res.ok) continue;
    let entries;
    try {
      entries = readdirSync(res.absPath, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.isSymbolicLink() || ent.name.startsWith('.')) continue;
      addManifest(`${dirRel}/${ent.name}/package.json`);
      if (manifests.length >= MAX_MANIFESTS) break;
    }
  }

  return manifests;
}

export function indexWorkspacePackages(cwd) {
  const byName = new Map();
  const byDir = new Map();
  for (const { relPath, text } of listWorkspacePackageManifests(cwd)) {
    let pkg;
    try {
      pkg = JSON.parse(text);
    } catch {
      continue;
    }
    if (!pkg || typeof pkg !== 'object') continue;
    const dir = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';
    const info = {
      name: typeof pkg.name === 'string' ? pkg.name : null,
      dir,
      manifestPath: relPath,
      type: pkg.type === 'module' ? 'module' : 'commonjs',
      exportsField: pkg.exports,
      mainField: typeof pkg.main === 'string' ? pkg.main : 'index.js',
    };
    byDir.set(dir, info);
    if (info.name) byName.set(info.name, info);
  }
  return { byName, byDir };
}

function getFileModuleFormat(relPath, pkgIndex) {
  if (relPath.endsWith('.mjs')) return 'esm';
  if (relPath.endsWith('.cjs')) return 'cjs';
  if (relPath.endsWith('.js')) {
    const parts = relPath.split('/');
    parts.pop();
    while (true) {
      const dir = parts.join('/');
      if (pkgIndex.byDir.has(dir)) {
        return pkgIndex.byDir.get(dir).type === 'module' ? 'esm' : 'cjs';
      }
      if (parts.length === 0) break;
      parts.pop();
    }
  }
  return 'cjs';
}

function findMatchingBrace(code, openIdx) {
  let depth = 0;
  let q = null;
  for (let i = openIdx; i < code.length; i += 1) {
    const ch = code[i];
    if (q) {
      if (ch === '\\') i += 1;
      else if (ch === q) q = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      q = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function inspectCjsExports(source) {
  const code = String(source).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const staticNamed = new Set();
  let isDynamic = false;

  for (const m of code.matchAll(/\b(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=(?!=)/g)) {
    staticNamed.add(m[1]);
  }
  const objAssign = code.match(/\bmodule\.exports\s*=\s*\{([\s\S]*?)\}\s*;?/);
  if (objAssign) {
    for (const km of objAssign[1].matchAll(/(?:^|,)\s*([A-Za-z_$][\w$]*)\s*(?::|,|$)/gm)) {
      staticNamed.add(km[1]);
    }
  } else if (/\bmodule\.exports\s*=(?!=)/.test(code)) {
    isDynamic = true;
  }

  const hintKeys = new Set([...staticNamed]);
  for (const rm of code.matchAll(/\breturn\s*\{/g)) {
    const openIdx = rm.index + rm[0].lastIndexOf('{');
    const closeIdx = findMatchingBrace(code, openIdx);
    if (closeIdx > openIdx) {
      const inner = code.slice(openIdx + 1, closeIdx);
      for (const km of inner.matchAll(/^\s*([A-Za-z_$][\w$]*)\s*(?:\([^)]*\)\s*\{|:)/gm)) {
        if (km[1] !== 'return') hintKeys.add(km[1]);
      }
    }
  }

  return { isDynamic, staticNamed, hintKeys: [...hintKeys].slice(0, 8) };
}

function resolveRelativePath(fromFile, spec) {
  const base = normalizePosix(fromFile).split('/');
  base.pop();
  for (const seg of spec.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') base.pop();
    else base.push(seg);
  }
  return base.join('/');
}

function computeRelativeImport(fromFile, toFile) {
  const rel = posix.relative(dirname(normalizePosix(fromFile)), normalizePosix(toFile));
  return rel.startsWith('.') ? rel : `./${rel}`;
}

export function parseEsmImports(source) {
  const code = String(source).replace(/\/\*[\s\S]*?\*\//g, '');
  const imports = [];
  for (const m of code.matchAll(/^\s*import\s+([\s\S]*?)\s+from\s*['"]([^'"]+)['"]\s*;?/gm)) {
    const clause = m[1].trim();
    const spec = m[2].trim();
    const named = [];
    if (!clause.startsWith('*')) {
      const bIdx = clause.indexOf('{');
      if (bIdx >= 0) {
        const cIdx = clause.indexOf('}', bIdx);
        const inside = cIdx >= 0 ? clause.slice(bIdx + 1, cIdx) : '';
        for (const part of inside.split(',').map((s) => s.trim()).filter(Boolean)) {
          const [orig] = part.split(/\s+as\s+/).map((s) => s.trim());
          if (orig && orig !== 'default') named.push(orig);
        }
      }
    }
    imports.push({ spec, named });
  }
  for (const m of code.matchAll(/^\s*export\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]\s*;?/gm)) {
    const named = [];
    for (const part of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      const [orig] = part.split(/\s+as\s+/).map((s) => s.trim());
      if (orig && orig !== 'default') named.push(orig);
    }
    imports.push({ spec: m[2].trim(), named });
  }
  return imports;
}

function inspectEsmExports(cwd, relPath, cache, seen = new Set()) {
  if (seen.has(relPath)) return new Set();
  seen.add(relPath);
  const src = getCachedText(cwd, relPath, cache);
  if (src == null) return new Set();
  const code = src.replace(/\r\n?/g, '\n');
  const names = new Set();
  for (const m of code.matchAll(/^\s*export\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm)) {
    names.add(m[1]);
  }
  if (/^\s*export\s+default\b/m.test(code)) names.add('default');
  for (const m of code.matchAll(/^\s*export\s*\{([^}]*)\}(?:\s*from\s*['"]([^'"]+)['"])?\s*;?/gm)) {
    for (const part of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      const [orig, alias] = part.split(/\s+as\s+/).map((s) => s.trim());
      if (alias || orig) names.add(alias || orig);
    }
  }
  for (const m of code.matchAll(/^\s*export\s*\*\s*from\s*['"]([^'"]+)['"]\s*;?/gm)) {
    if (m[1].startsWith('.')) {
      const subPath = resolveRelativePath(relPath, m[1]);
      for (const sym of inspectEsmExports(cwd, subPath, cache, seen)) {
        if (sym !== 'default') names.add(sym);
      }
    }
  }
  return names;
}

function getCachedText(cwd, relPath, cache) {
  const norm = normalizePosix(relPath);
  if (cache.has(norm)) return cache.get(norm);
  if (cache.size >= MAX_SOURCE_FILES) return null;
  const loaded = readBoundedText(cwd, norm);
  const val = loaded ? loaded.text : null;
  cache.set(norm, val);
  return val;
}

function describeTargetInterface(cwd, targetPath, fmt, cache) {
  const src = getCachedText(cwd, targetPath, cache);
  if (src == null) return 'missing on disk';
  if (fmt === 'cjs') {
    const info = inspectCjsExports(src);
    if (info.isDynamic || info.staticNamed.size === 0) {
      const keys = info.hintKeys.length ? `; keys: [${info.hintKeys.join(', ')}]` : '';
      return `dynamic CommonJS — use default import + destructure${keys}`;
    }
    return `static CommonJS exports: [${[...info.staticNamed].slice(0, 8).join(', ')}]`;
  }
  const esm = [...inspectEsmExports(cwd, targetPath, cache)].slice(0, 8);
  return `ESM exports: [${esm.join(', ')}]`;
}

function extractEntryCandidates(cwd, outputText) {
  const out = [];
  const seen = new Set();
  const tryAdd = (raw) => {
    if (!raw) return;
    let candidate = raw.trim().replace(/^['"`(]+|['"`):,\s]+$/g, '');
    candidate = candidate.replace(/:\d+(?::\d+)?$/, '');
    if (candidate.startsWith('file://')) {
      try {
        candidate = fileURLToPath(candidate);
      } catch {
        return;
      }
    }
    const ext = extname(candidate).toLowerCase();
    if (!['.mjs', '.js', '.cjs'].includes(ext)) return;
    const res = resolveInsideCheckout(cwd, candidate);
    if (!res.ok || seen.has(res.relPath)) return;
    seen.add(res.relPath);
    out.push(res.relPath);
  };

  // Recover standalone Node SyntaxError header URL (e.g., `file:///path/file.mjs:1\nimport ...\n^\nSyntaxError: ...`)
  const headerRe =
    /^(file:\/\/[^\r\n]+):(\d+)\r?\n([^\r\n]+)\r?\n[ \t]*\^+\r?\nSyntaxError: (?:Named export '[^']+' not found\. )?The requested module '([^']+)' (?:is a CommonJS module|does not provide an export named ')/gm;
  for (const hm of outputText.matchAll(headerRe)) {
    const [, url, lineNo, citedLine, spec] = hm;
    let filePath;
    try {
      filePath = fileURLToPath(url);
    } catch {
      continue;
    }
    const loaded = readBoundedText(cwd, filePath);
    if (!loaded) continue;
    const diskLine = loaded.text.split(/\r?\n/)[Number(lineNo) - 1];
    if (diskLine !== citedLine) continue;
    if (!parseEsmImports(citedLine).some((imp) => imp.spec === spec)) continue;
    tryAdd(url);
  }

  for (const m of outputText.matchAll(/\bimported from\s+([^\s\r\n'"]+)/g)) tryAdd(m[1]);
  for (const m of outputText.matchAll(/\bat\s+(?:[^\s()]+\s+\()?((?:file:\/\/|\/|\.?\/)?[^\s():\r\n]+\.(?:mjs|js|cjs))(?:[:\d)]|$)/g)) {
    tryAdd(m[1]);
  }
  return out;
}

function resolveImportEdge(cwd, pkgIndex, fromFile, imp, cache) {
  const { spec, named } = imp;
  let targetFile = null;

  if (spec.startsWith('.')) {
    const rel = resolveRelativePath(fromFile, spec);
    if (getCachedText(cwd, rel, cache) != null) {
      targetFile = rel;
    } else {
      return { ok: false, kind: 'relative', stem: rel.replace(/\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/, '') };
    }
  } else {
    const parts = spec.split('/');
    const pkgName = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    const subRest = spec.startsWith('@') ? parts.slice(2).join('/') : parts.slice(1).join('/');
    const pkg = pkgIndex.byName.get(pkgName);
    if (!pkg) {
      // External node_modules or builtin package — skip cleanly unless workspace package
      return { ok: true, external: true };
    }
    const reqSub = subRest ? `./${subRest}` : '.';
    if (pkg.exportsField !== undefined) {
      let entry = null;
      if (typeof pkg.exportsField === 'string') {
        if (reqSub === '.') entry = pkg.exportsField;
      } else if (pkg.exportsField && typeof pkg.exportsField === 'object') {
        if (Object.hasOwn(pkg.exportsField, reqSub)) entry = pkg.exportsField[reqSub];
      }
      const relTarget =
        typeof entry === 'string'
          ? entry
          : entry && typeof entry === 'object'
            ? (entry.import ?? entry.node ?? entry.default ?? null)
            : null;
      if (!relTarget) {
        return { ok: false, kind: 'pkg-exports', pkg };
      }
      targetFile = normalizePosix(pkg.dir ? `${pkg.dir}/${relTarget}` : relTarget);
    } else {
      const rel = subRest || pkg.mainField;
      targetFile = normalizePosix(pkg.dir ? `${pkg.dir}/${rel}` : rel);
    }
    if (getCachedText(cwd, targetFile, cache) == null) {
      return { ok: false, kind: 'pkg-exports', pkg };
    }
  }

  const format = getFileModuleFormat(targetFile, pkgIndex);
  if (named.length > 0) {
    if (format === 'cjs') {
      const info = inspectCjsExports(getCachedText(cwd, targetFile, cache) ?? '');
      for (const sym of named) {
        if (!info.staticNamed.has(sym)) {
          return { ok: false, kind: 'export-shape', targetFile, format };
        }
      }
    } else {
      const esm = inspectEsmExports(cwd, targetFile, cache);
      for (const sym of named) {
        if (!esm.has(sym)) {
          return { ok: false, kind: 'export-shape', targetFile, format };
        }
      }
    }
  }

  return { ok: true, targetFile, format };
}

export function buildEsmLinkerFactsNote(cwd, outputText) {
  if (!cwd || typeof outputText !== 'string' || !RE_NODE_ESM_LINKER_ERR.test(outputText)) {
    return null;
  }
  if (usesBundlerModuleResolution(cwd)) return null;

  const entries = extractEntryCandidates(cwd, outputText);
  if (entries.length === 0) return null;

  const pkgIndex = indexWorkspacePackages(cwd);
  const cache = new Map();
  const visited = new Set();
  const queue = [...entries];
  const factLines = [];

  while (queue.length > 0 && factLines.length < MAX_FACTS) {
    const cur = queue.shift();
    if (visited.has(cur)) continue;
    visited.add(cur);
    const src = getCachedText(cwd, cur, cache);
    if (src == null) continue;
    if (getFileModuleFormat(cur, pkgIndex) !== 'esm') continue;

    for (const imp of parseEsmImports(src)) {
      const res = resolveImportEdge(cwd, pkgIndex, cur, imp, cache);
      if (res.ok) {
        if (!res.external && res.format === 'esm' && res.targetFile) queue.push(res.targetFile);
        continue;
      }

      if (res.kind === 'relative') {
        const candidates = [
          `${res.stem}.mjs`, `${res.stem}.js`, `${res.stem}.cjs`,
          `${res.stem}/index.mjs`, `${res.stem}/index.js`, `${res.stem}/index.cjs`,
        ];
        const found = candidates.find((c) => getCachedText(cwd, c, cache) != null);
        if (found) {
          const relFromCur = computeRelativeImport(cur, found);
          const fmt = getFileModuleFormat(found, pkgIndex);
          const iface = describeTargetInterface(cwd, found, fmt, cache);
          factLines.push(`- ${cur} ('${imp.spec}'): disk target is '${relFromCur}' [${iface}]`);
          if (fmt === 'esm') queue.push(found);
        } else {
          factLines.push(`- ${cur} ('${imp.spec}'): no matching module at '${res.stem}.*'`);
        }
      } else if (res.kind === 'pkg-exports') {
        const pkg = res.pkg;
        const allowed = [];
        if (typeof pkg.exportsField === 'string') {
          allowed.push({
            spec: pkg.name,
            target: normalizePosix(pkg.dir ? `${pkg.dir}/${pkg.exportsField}` : pkg.exportsField),
          });
        } else if (pkg.exportsField && typeof pkg.exportsField === 'object') {
          for (const [sub, val] of Object.entries(pkg.exportsField)) {
            const rel = typeof val === 'string' ? val : (val?.import ?? val?.node ?? val?.default ?? null);
            if (!rel) continue;
            const fullSpec = sub === '.' ? pkg.name : `${pkg.name}/${sub.replace(/^\.\//, '')}`;
            allowed.push({
              spec: fullSpec,
              target: normalizePosix(pkg.dir ? `${pkg.dir}/${rel}` : rel),
            });
          }
        }
        const summary = allowed
          .slice(0, 4)
          .map((a) => {
            const fmt = getFileModuleFormat(a.target, pkgIndex);
            if (fmt === 'esm') queue.push(a.target);
            return `'${a.spec}' -> ${a.target} (${describeTargetInterface(cwd, a.target, fmt, cache)})`;
          })
          .join('; ');
        if (summary) {
          factLines.push(`- ${cur} ('${imp.spec}'): ${pkg.name} ESM-importable subpaths: ${summary}`);
        }
      } else if (res.kind === 'export-shape') {
        const iface = describeTargetInterface(cwd, res.targetFile, res.format, cache);
        factLines.push(`- ${cur} ('${imp.spec}'): target ${res.targetFile} [${iface}]`);
      }
      if (factLines.length >= MAX_FACTS) break;
    }
  }

  if (factLines.length === 0) return null;
  const text = `Node ESM linker facts (disk + package.json#exports + CJS/ESM export shape):\n${factLines.join('\n')}`;
  return { key: factLines.join('|'), text };
}
