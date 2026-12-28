// $0-LLM (<2ms) Missing-Path Alias & Morphologically-Decompounded Stem Resolver.
// Resolves package.json#imports, tsconfig.json#paths, monorepo workspace packages,
// compiled dist/build/out/lib -> src/ mappings, and morphological sub-token IDF
// matches when ENOENT occurs on a non-existent directory or aliased path.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, posix, relative, resolve } from 'node:path';

const SOURCE_EXT_RE = /\.(?:[cm]?js|tsx?|jsx|py|go|rs|ex|exs|rb|java|kt)$/i;
const MAX_READ_EXPORTS_FILES = 250;
const MAX_EXPORT_FILE_BYTES = 64 * 1024;
const STOP_TOKENS = new Set(['src', 'dist', 'build', 'lib', 'out', 'packages', 'apps', 'index', 'mjs', 'cjs', 'js', 'ts', 'tsx', 'jsx']);

export function decompoundStemTokens(str) {
  const cleaned = String(str ?? '')
    .replace(/\.(?:[cm]?js|tsx?|jsx|json)$/gi, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase();

  const rawTokens = cleaned.split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
  const stems = new Set();
  for (const tok of rawTokens) {
    if (STOP_TOKENS.has(tok)) continue;
    stems.add(tok);
    const norm = tok.replace(/(?:er|or|ing|tion|s)$/, '');
    if (norm.length >= 3) stems.add(norm);
  }
  return [...stems];
}

function readJsonLoose(absPath) {
  try {
    if (!existsSync(absPath)) return null;
    const raw = readFileSync(absPath, 'utf8');
    try {
      return JSON.parse(raw);
    } catch {
      // Tolerate JSONC comments and trailing commas (common in tsconfig.json).
      const stripped = raw
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
        .replace(/,\s*([}\]])/g, '$1');
      return JSON.parse(stripped);
    }
  } catch {
    return null;
  }
}

function extractModuleExports(src) {
  const names = new Set();
  const text = String(src ?? '');
  for (const m of text.matchAll(/\bexport\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z0-9_$]+)/g)) {
    names.add(m[1]);
  }
  for (const m of text.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
    for (const part of m[1].split(',')) {
      const sm = part.trim().match(/^([A-Za-z0-9_$]+)(?:\s+as\s+([A-Za-z0-9_$]+))?$/);
      if (sm) names.add(sm[2] || sm[1]);
    }
  }
  return [...names];
}

function matchWildcardPattern(pattern, target, replacementTemplate) {
  if (typeof pattern !== 'string' || typeof replacementTemplate !== 'string') return null;
  const starIdx = pattern.indexOf('*');
  if (starIdx === -1) {
    return pattern === target ? replacementTemplate.replace(/^\.\//, '') : null;
  }
  const pre = pattern.slice(0, starIdx);
  const post = pattern.slice(starIdx + 1);
  if (target.length < pre.length + post.length) return null;
  if (!target.startsWith(pre) || !target.endsWith(post)) return null;
  const captured = target.slice(pre.length, target.length - post.length);
  return replacementTemplate.replace('*', captured).replace(/^\.\//, '');
}

function snapCandidateToExistingFile(candidateRel, allFilesSet, allFiles) {
  const clean = posix.normalize(String(candidateRel ?? '').replace(/\\/g, '/')).replace(/^\.\//, '');
  if (!clean || clean.startsWith('..')) return [];
  if (allFilesSet.has(clean)) return [clean];
  const baseNoExt = clean.replace(/\.(?:[cm]?js|tsx?|jsx)$/, '');
  const hits = [];
  for (const ext of ['.mjs', '.ts', '.tsx', '.js', '.jsx', '.cjs', '/index.mjs', '/index.ts', '/index.js']) {
    if (allFilesSet.has(baseNoExt + ext)) hits.push(baseNoExt + ext);
  }
  if (hits.length > 0) return hits;

  const dir = posix.dirname(baseNoExt);
  const leafTokens = decompoundStemTokens(posix.basename(baseNoExt));
  if (dir && dir !== '.' && leafTokens.length > 0) {
    for (const f of allFiles) {
      if (!f.startsWith(`${dir}/`)) continue;
      const fToks = new Set(decompoundStemTokens(posix.basename(f)));
      if (leafTokens.some((t) => fToks.has(t))) hits.push(f);
    }
  }
  return hits;
}

function normalizeTargetPath(cwd, rawMissingPath) {
  let s = String(rawMissingPath ?? '').trim().replace(/\\/g, '/');
  if (!s) return '';
  if (cwd && isAbsolute(s)) {
    const rel = relative(resolve(cwd), resolve(s)).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      s = rel;
    }
  }
  return s.replace(/^\.\//, '');
}

export function resolveAliasMatches(cwd, allFiles, rawMissingPath) {
  const aliasMatches = new Map();
  if (!cwd || !Array.isArray(allFiles) || allFiles.length === 0) return aliasMatches;
  const target = normalizeTargetPath(cwd, rawMissingPath);
  if (!target) return aliasMatches;
  const allFilesSet = new Set(allFiles);

  // 1. package.json#imports (#*)
  if (allFilesSet.has('package.json')) {
    const pkg = readJsonLoose(join(cwd, 'package.json'));
    if (pkg && typeof pkg.imports === 'object' && pkg.imports !== null) {
      for (const [pat, dest] of Object.entries(pkg.imports)) {
        const destStr = typeof dest === 'string' ? dest : dest?.default ?? dest?.node ?? dest?.import;
        if (typeof destStr !== 'string') continue;
        const probes = target.startsWith('#') ? [target] : [target, `#${target}`];
        for (const probe of probes) {
          const mapped = matchWildcardPattern(pat, probe, destStr);
          if (!mapped) continue;
          for (const f of snapCandidateToExistingFile(mapped, allFilesSet, allFiles)) {
            if (!aliasMatches.has(f)) aliasMatches.set(f, `package.json#imports "${pat}"`);
          }
        }
      }
    }
  }

  // 2. tsconfig.json#compilerOptions.paths (@*)
  if (allFilesSet.has('tsconfig.json')) {
    const ts = readJsonLoose(join(cwd, 'tsconfig.json'));
    const pathsObj = ts?.compilerOptions?.paths;
    if (pathsObj && typeof pathsObj === 'object') {
      const baseUrl = String(ts?.compilerOptions?.baseUrl ?? '.').replace(/^\.$|^\.\//, '');
      for (const [pat, targets] of Object.entries(pathsObj)) {
        for (const dest of Array.isArray(targets) ? targets : []) {
          if (typeof dest !== 'string') continue;
          const mapped = matchWildcardPattern(pat, target, baseUrl ? `${baseUrl}/${dest}` : dest);
          if (!mapped) continue;
          for (const f of snapCandidateToExistingFile(mapped, allFilesSet, allFiles)) {
            if (!aliasMatches.has(f)) aliasMatches.set(f, `tsconfig#paths "${pat}"`);
          }
        }
      }
    }
  }

  // 3. Monorepo packages/*/package.json and apps/*/package.json#name (@scope/pkg/subpath)
  for (const fp of allFiles) {
    if (!/^(?:packages|apps)\/[^/]+\/package\.json$/.test(fp)) continue;
    const subPkg = readJsonLoose(join(cwd, fp));
    const pkgName = typeof subPkg?.name === 'string' ? subPkg.name : null;
    if (!pkgName) continue;
    if (target === pkgName || target.startsWith(`${pkgName}/`)) {
      const pkgDir = posix.dirname(fp);
      const rest = target === pkgName ? 'index' : target.slice(pkgName.length + 1);
      for (const cand of [`${pkgDir}/src/${rest}`, `${pkgDir}/${rest}`]) {
        for (const f of snapCandidateToExistingFile(cand, allFilesSet, allFiles)) {
          if (!aliasMatches.has(f)) aliasMatches.set(f, `workspace package "${pkgName}"`);
        }
      }
    }
  }

  // 4. Compiled dist/|build/|out/|lib/ -> src/ or packages/*/src/
  const distStripped = target.replace(/^(?:dist|build|out|lib)\//, '');
  if (distStripped !== target) {
    for (const f of snapCandidateToExistingFile(`src/${distStripped}`, allFilesSet, allFiles)) {
      if (!aliasMatches.has(f)) aliasMatches.set(f, 'dist->src mapping');
    }
    const pkgSrcDirs = new Set();
    for (const fp of allFiles) {
      const m = /^((?:packages|apps)\/[^/]+\/src)\//.exec(fp);
      if (m) pkgSrcDirs.add(m[1]);
    }
    for (const dir of pkgSrcDirs) {
      for (const f of snapCandidateToExistingFile(`${dir}/${posix.basename(distStripped)}`, allFilesSet, allFiles)) {
        if (!aliasMatches.has(f)) aliasMatches.set(f, 'dist->package/src mapping');
      }
    }
  }

  return aliasMatches;
}

export function rankMissingPathCandidates(allFiles, rawMissingPath, { cwd = null, maxResults = 6 } = {}) {
  if (!Array.isArray(allFiles) || allFiles.length === 0) return [];
  const target = normalizeTargetPath(cwd, rawMissingPath);
  if (!target) return [];

  const aliasMatches = cwd ? resolveAliasMatches(cwd, allFiles, target) : new Map();
  const queryTokens = decompoundStemTokens(target);
  const readExports = Boolean(cwd && allFiles.length <= MAX_READ_EXPORTS_FILES && queryTokens.length > 0);

  const fileDocData = allFiles.map((file) => {
    let exports = [];
    if (readExports && SOURCE_EXT_RE.test(file) && /\.[cm]?[jt]sx?$/i.test(file)) {
      try {
        const abs = join(cwd, file);
        const st = statSync(abs);
        if (st.isFile() && st.size <= MAX_EXPORT_FILE_BYTES) {
          exports = extractModuleExports(readFileSync(abs, 'utf8'));
        }
      } catch {
        // Ignore unreadable files.
      }
    }
    const tokens = new Set([
      ...decompoundStemTokens(file),
      ...exports.flatMap((e) => decompoundStemTokens(e)),
    ]);
    return { file, exports, tokens };
  });

  const df = new Map();
  for (const qt of queryTokens) {
    let count = 0;
    for (const d of fileDocData) if (d.tokens.has(qt)) count += 1;
    df.set(qt, count);
  }

  const N = allFiles.length || 1;
  const targetDir = posix.dirname(target) === '.' ? '' : posix.dirname(target);
  const scored = fileDocData
    .map((d) => {
      let score = aliasMatches.has(d.file) ? 200 : 0;
      const fDir = posix.dirname(d.file) === '.' ? '' : posix.dirname(d.file);
      if (targetDir && fDir === targetDir) score += 80;
      else if (targetDir && (fDir.startsWith(`${targetDir}/`) || targetDir.startsWith(`${fDir}/`))) score += 35;

      let matchedSubtokens = 0;
      for (const qt of queryTokens) {
        if (d.tokens.has(qt)) {
          matchedSubtokens += 1;
          score += 15 * Math.log(1 + N / (1 + (df.get(qt) ?? 0)));
        }
      }
      if (matchedSubtokens >= 2) score += 25;
      return {
        file: d.file,
        exports: d.exports,
        aliasReason: aliasMatches.get(d.file) ?? null,
        score,
      };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));

  return scored.slice(0, maxResults);
}

export function findNearestExistingAncestor(cwd, rawMissingPath) {
  if (!cwd || typeof cwd !== 'string') return null;
  const rootAbs = resolve(cwd);
  if (!existsSync(rootAbs)) return null;

  const target = normalizeTargetPath(cwd, rawMissingPath);
  if (!target) return '.';

  let cur = posix.dirname(target);
  while (cur && cur !== '.' && cur !== '/') {
    const abs = resolve(rootAbs, cur);
    const rel = relative(rootAbs, abs).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      try {
        if (statSync(abs).isDirectory()) return rel;
      } catch {
        // Keep walking up.
      }
    }
    const next = posix.dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  return '.';
}
