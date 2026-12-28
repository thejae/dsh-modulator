/**
 * Zero-LLM (< 2ms) Dorothy E. Denning (1976, CACM "A Lattice Model of Secure Information Flow")
 * Cross-File Source-to-Sink Taint Slicer for `onToolResult` post-`edit`/`write` in
 * `src/adapters/pi/pi-hooks.mjs` (lines 1596-1680).
 *
 * Traces newly added or modified dynamic argument forwarding from edited route/controller/service
 * modules across 1-2-hop direct and barrel-re-exported collaborators on disk into four unguarded
 * high-privilege sinks:
 *   1. `sql_identifier_interpolation` (`SELECT / ORDER BY / WHERE ... ${col}`)
 *   2. `filesystem_path_traversal` (`join/resolve` -> `fs.readFileSync/writeFileSync/...` without confinement)
 *   3. `shell_command_injection` (`execSync/exec(\`... \${arg}\`)` shell interpolation)
 *   4. `prototype_pollution_merge` (recursive `target[key] = ...` merge without `__proto__/constructor/prototype` guard)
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

function resolveExportDefinition(startPath, exportedName, filesMap, visited = new Set()) {
  const visitKey = `${startPath}::${exportedName}`;
  if (visited.has(visitKey)) return null;
  visited.add(visitKey);

  const src = filesMap.get(startPath);
  if (!src) return null;
  const fileSet = new Set(filesMap.keys());

  const directFnRx = new RegExp(
    `export\\s+(?:async\\s+)?function\\s+${exportedName}\\s*\\(([^)]*)\\)\\s*\\{|` +
      `export\\s+const\\s+${exportedName}\\s*=\\s*(?:async\\s*)?\\(([^)]*)\\)\\s*=>\\s*\\{`
  );
  const dm = directFnRx.exec(src);
  if (dm) {
    const braceIdx = dm.index + dm[0].lastIndexOf('{');
    return {
      defPath: startPath,
      origName: exportedName,
      params: (dm[1] ?? dm[2] ?? '').trim(),
      body: extractBalancedDelimited(src, braceIdx, '{', '}'),
      declOffset: dm.index,
      source: src,
    };
  }

  for (const rm of src.matchAll(/export\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    const nextPath = resolveRelativeJs(startPath, rm[2], fileSet);
    if (!nextPath) continue;
    for (const item of rm[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      const sm = /^([A-Za-z0-9_$]+)(?:\s+as\s+([A-Za-z0-9_$]+))?$/.exec(item);
      if (sm && (sm[2] || sm[1]) === exportedName) {
        const hit = resolveExportDefinition(nextPath, sm[1], filesMap, visited);
        if (hit) return hit;
      }
    }
  }

  for (const wm of src.matchAll(/export\s*\*\s*from\s*['"]([^'"]+)['"]/g)) {
    const nextPath = resolveRelativeJs(startPath, wm[1], fileSet);
    if (!nextPath) continue;
    const hit = resolveExportDefinition(nextPath, exportedName, filesMap, visited);
    if (hit) return hit;
  }

  return null;
}

function collectImportedCallTargets(relPath, sourceText, filesMap) {
  const fileSet = new Set(filesMap.keys());
  const bindings = new Map();

  for (const m of sourceText.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    const targetPath = resolveRelativeJs(relPath, m[2], fileSet);
    if (!targetPath) continue;
    for (const item of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      const sm = /^([A-Za-z0-9_$]+)(?:\s+as\s+([A-Za-z0-9_$]+))?$/.exec(item);
      if (!sm) continue;
      const resolved = resolveExportDefinition(targetPath, sm[1], filesMap);
      if (resolved) bindings.set(sm[2] || sm[1], resolved);
    }
  }
  return bindings;
}

function findPolicyHelpersForKind(filesMap, sinkKind) {
  const hints = [];
  for (const [p, src] of filesMap.entries()) {
    if (isTestPath(p)) continue;
    for (const m of src.matchAll(/export\s+(?:const|function)\s+([A-Za-z0-9_$]+)/g)) {
      const sym = m[1];
      if (
        sinkKind === 'sql_identifier_interpolation' &&
        /(?:ALLOWED_|PERMITTED_|VALID_|SORT_|COLUMNS|FIELDS|DIRECTIONS)/i.test(sym)
      ) {
        hints.push(`\`${sym}\` in ${p}`);
      } else if (
        sinkKind === 'filesystem_path_traversal' &&
        /(?:confine|safePath|withinRoot|sandbox|resolveSafe|ALLOWED_EXT)/i.test(sym)
      ) {
        hints.push(`\`${sym}\` in ${p}`);
      } else if (
        sinkKind === 'shell_command_injection' &&
        /(?:ALLOWED_|SAFE_|VALID_|ALGORITHMS|FLAGS|FORMATS)/i.test(sym)
      ) {
        hints.push(`\`${sym}\` in ${p}`);
      } else if (
        sinkKind === 'prototype_pollution_merge' &&
        /(?:FORBIDDEN_|PROTO|UNSAFE_KEYS|DANGEROUS_KEYS|isSafeKey)/i.test(sym)
      ) {
        hints.push(`\`${sym}\` in ${p}`);
      }
    }
  }
  return hints.slice(0, 2);
}

function extractParamNames(paramsText) {
  const names = [];
  for (const m of String(paramsText ?? '').matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
    const tok = m[1];
    if (!['true', 'false', 'null', 'undefined', 'new', 'typeof'].includes(tok)) {
      names.push(tok);
    }
  }
  return names;
}

function splitTopArgs(argText) {
  const out = [];
  let depth = 0;
  let q = null;
  let esc = false;
  let start = 0;
  for (let i = 0; i < argText.length; i += 1) {
    const ch = argText[i];
    if (q) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') q = ch;
    else if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ',' && depth === 0) {
      out.push(argText.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = argText.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function isDynamicArgExpr(expr) {
  const cleaned = String(expr ?? '')
    .replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, '')
    .replace(/\b(?:true|false|null|undefined)\b/g, '');
  return /[A-Za-z_$][A-Za-z0-9_$.]*/.test(cleaned);
}

function dynamicParamNamesForCall(defParams, modifiedCalls) {
  const paramList = splitTopArgs(String(defParams ?? ''));
  if (paramList.length === 0 || !Array.isArray(modifiedCalls) || modifiedCalls.length === 0) {
    return new Set(extractParamNames(defParams));
  }
  const dyn = new Set();
  for (const callBlock of modifiedCalls) {
    const args = splitTopArgs(callBlock.slice(1, -1));
    for (let i = 0; i < paramList.length; i += 1) {
      const pSpec = paramList[i];
      if (pSpec.startsWith('...')) {
        if (args.slice(i).some(isDynamicArgExpr)) {
          for (const n of extractParamNames(pSpec)) dyn.add(n);
        }
        break;
      }
      if (i < args.length && isDynamicArgExpr(args[i])) {
        const lhs = pSpec.split('=')[0];
        for (const n of extractParamNames(lhs)) dyn.add(n);
      }
    }
  }
  return dyn;
}

function stripSanitizedPathSegments(segmentExpr) {
  return String(segmentExpr ?? '')
    .replace(
      /\b(?:[A-Za-z_$][\w$]*\.)?(?:basename|fileKey|hash|sha256|sha1|md5|createHash|slugify|sanitize\w*|encodeURIComponent|safeKey|safeFilename)\s*\([^()]*\)/gi,
      '""',
    )
    .replace(/(['"])(?:\\.|(?!\1)[^\\])*\1/g, '""');
}

function findUntrustedPathJoinLine(def, taintedParams) {
  const body = def.body;
  const pathCallRx = /(?<![.\w$])(?:join|resolve)\s*\(|\bpath\.(?:join|resolve)\s*\(/g;
  const paramList = [...taintedParams];
  if (paramList.length === 0) return null;

  for (const m of body.matchAll(pathCallRx)) {
    const openP = m.index + m[0].lastIndexOf('(');
    const callArgs = extractBalancedDelimited(body, openP, '(', ')').slice(1, -1);
    const segs = splitTopArgs(callArgs);
    // Trailing segments after base directory are the traversal surface; if only 1 arg, check it too.
    const checkSegs = segs.length > 1 ? segs.slice(1) : segs;
    for (const seg of checkSegs) {
      const unsanitized = stripSanitizedPathSegments(seg);
      const hitsParam = paramList.some((p) => {
        const esc = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`\\b${esc}\\b`).test(unsanitized);
      });
      if (hitsParam) {
        const lineOffset = body.slice(0, m.index).split('\n').length - 1;
        const lines = body.split('\n');
        return {
          line: indexToLine(def.source, def.declOffset) + lineOffset,
          snippet: (lines[lineOffset] ?? '').trim().slice(0, 105),
        };
      }
    }
  }
  return null;
}

function findPrototypePollutionLine(def) {
  const body = def.body;
  const keyVars = new Set();
  for (const m of body.matchAll(/\bfor\s*\(\s*(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+in\b/g)) {
    keyVars.add(m[1]);
  }
  for (const m of body.matchAll(/\bfor\s*\(\s*(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+of\s+Object\.keys\s*\(/g)) {
    keyVars.add(m[1]);
  }
  for (const m of body.matchAll(/\bfor\s*\(\s*(?:const|let|var)\s*\[\s*([A-Za-z_$][A-Za-z0-9_$]*)\b[^\]]*\]\s+of\s+Object\.entries\s*\(/g)) {
    keyVars.add(m[1]);
  }
  for (const m of body.matchAll(/\bObject\.keys\s*\([^)]*\)\s*\.forEach\s*\(\s*\(?\s*([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
    keyVars.add(m[1]);
  }
  for (const m of body.matchAll(/\bObject\.entries\s*\([^)]*\)\s*\.forEach\s*\(\s*\(\s*\[\s*([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
    keyVars.add(m[1]);
  }
  if (keyVars.size === 0) return null;

  const lines = body.split('\n');
  for (const keyVar of keyVars) {
    const esc = keyVar.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const assignRx = new RegExp(`(?<![\\w$])[A-Za-z_$][\\w$.]*\\[\\s*${esc}\\s*\\]\\s*=(?!=)`);
    for (let i = 0; i < lines.length; i += 1) {
      if (assignRx.test(lines[i])) {
        return {
          line: indexToLine(def.source, def.declOffset) + i,
          snippet: lines[i].trim().slice(0, 105),
        };
      }
    }
  }
  return null;
}

function detectUnguardedSinksInDef(def, callerSourceText, filesMap, depth = 0, taintedParams = null) {
  const sinks = [];
  const body = def.body;
  const activeTainted = taintedParams ?? new Set(extractParamNames(def.params));
  const stripImports = (s) =>
    String(s ?? '').replace(/^\s*(?:import|export)\b[^\n]*\bfrom\s*['"][^'"]+['"];?/gm, '');
  const combinedGuardScope = `${stripImports(callerSourceText)}\n${stripImports(def.source)}`;
  const lines = body.split('\n');

  const findSinkLine = (rx) => {
    for (let i = 0; i < lines.length; i += 1) {
      if (rx.test(lines[i])) {
        return {
          line: indexToLine(def.source, def.declOffset) + i,
          snippet: lines[i].trim().slice(0, 105),
        };
      }
    }
    return { line: indexToLine(def.source, def.declOffset), snippet: lines[0].trim().slice(0, 105) };
  };

  // 1. SQL identifier / clause template interpolation (`SELECT ... ORDER BY ${col}`)
  const hasSqlInterp = /`[\s\S]*?\b(?:SELECT|INSERT|UPDATE|DELETE|ORDER\s+BY|GROUP\s+BY|WHERE|FROM)\b[\s\S]*?\$\{[^}]+\}[\s\S]*?`/i.test(body);
  if (hasSqlInterp) {
    const hasAllowlistGuard =
      /\.(?:has|includes)\s*\(/.test(combinedGuardScope) &&
      /\bthrow\s+new\b/.test(combinedGuardScope);
    if (!hasAllowlistGuard) {
      const loc = findSinkLine(/\b(?:SELECT|ORDER\s+BY|WHERE|FROM)\b.*\$\{|\$\{.*(?:col|field|sort|dir|order|filter)/i);
      sinks.push({
        kind: 'sql_identifier_interpolation',
        sinkPath: def.defPath,
        origName: def.origName,
        line: loc.line,
        snippet: loc.snippet,
        explanation: 'interpolates dynamic identifier/clause directly into SQL template without allowlist validation',
      });
    }
  }

  // 2. Shell command string interpolation (`execSync(\`... \${arg}\`)` / `exec(\`... \${arg}\`)`)
  const hasShellInterp = /\b(?:execSync|exec)\s*\(\s*`[\s\S]*?\$\{[^}]+\}[\s\S]*?`/.test(body);
  if (hasShellInterp) {
    const loc = findSinkLine(/\b(?:execSync|exec)\s*\(/);
    sinks.push({
      kind: 'shell_command_injection',
      sinkPath: def.defPath,
      origName: def.origName,
      line: loc.line,
      snippet: loc.snippet,
      explanation: 'interpolates dynamic argument into shell command string (`execSync`/`exec`) instead of `execFileSync` argument array + path/token validation',
    });
  }

  // 3. Filesystem path traversal (`path.join/resolve` with unsanitized dynamic param -> fs I/O without confinement)
  const hasFsAccess = /\b(?:readFileSync|writeFileSync|appendFileSync|unlinkSync|rmSync|readFile|writeFile|createReadStream)\s*\(/.test(body);
  if (hasFsAccess) {
    const hasConfinementGuard =
      /\brelative\s*\(/.test(combinedGuardScope) ||
      /\.startsWith\s*\(\s*[A-Za-z0-9_$.]+\s*\+?\s*(?:sep|['"`]\/)/.test(combinedGuardScope) ||
      /\.(?:includes|startsWith)\s*\(\s*['"`]\.\.(?:[/\\])?['"`]\s*\)/.test(combinedGuardScope);
    if (!hasConfinementGuard) {
      const loc = findUntrustedPathJoinLine(def, activeTainted);
      if (loc) {
        sinks.push({
          kind: 'filesystem_path_traversal',
          sinkPath: def.defPath,
          origName: def.origName,
          line: loc.line,
          snippet: loc.snippet,
          explanation: 'joins/resolves dynamic path into filesystem I/O without `path.resolve` + `path.relative` root-prefix confinement (`../` traversal escapes root)',
        });
      }
    }
  }

  // 4. Prototype pollution recursive object merge (`target[key] = ...` where `key` is bound by Object.keys/entries/for..in without `__proto__/constructor/prototype` check)
  const protoLoc = findPrototypePollutionLine(def);
  if (protoLoc) {
    const hasProtoGuard =
      /__proto__/.test(combinedGuardScope) &&
      /\bprototype\b/.test(combinedGuardScope) &&
      /\bconstructor\b/.test(combinedGuardScope);
    if (!hasProtoGuard) {
      sinks.push({
        kind: 'prototype_pollution_merge',
        sinkPath: def.defPath,
        origName: def.origName,
        line: protoLoc.line,
        snippet: protoLoc.snippet,
        explanation: 'writes dynamic property keys (`target[key] = ...`) in recursive merge without rejecting `__proto__`, `constructor`, and `prototype`',
      });
    }
  }

  // Chase 2nd-hop workspace helper calls if no direct sink found at hop 1 (or in addition to hop 1)
  if (sinks.length === 0 && depth < 1) {
    const subBindings = collectImportedCallTargets(def.defPath, def.source, filesMap);
    for (const [subLocal, subDef] of subBindings.entries()) {
      const esc = subLocal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`\\b${esc}\\s*\\(`).test(body)) {
        const subSinks = detectUnguardedSinksInDef(subDef, combinedGuardScope, filesMap, depth + 1, null);
        for (const s of subSinks) sinks.push(s);
      }
    }
  }

  return sinks;
}

export function analyzeCrossFileSinkTaint(filesOrCwd, relPath, prevContent, nextContent) {
  if (!relPath || isTestPath(relPath) || !JS_EXTS.has(extname(relPath).toLowerCase())) {
    return null;
  }
  if (typeof prevContent !== 'string' || typeof nextContent !== 'string' || prevContent === nextContent) {
    return null;
  }

  const filesMap = toFilesMap(filesOrCwd);
  filesMap.set(relPath, nextContent);

  const bindings = collectImportedCallTargets(relPath, nextContent, filesMap);
  if (bindings.size === 0) return null;

  const findings = [];
  const seenKeys = new Set();

  for (const [callToken, def] of bindings.entries()) {
    const esc = callToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const callRx = new RegExp(`\\b${esc}\\s*\\(`, 'g');

    // Check whether a call site to `callToken(...)` in `nextContent` was added or had its arguments changed relative to `prevContent`
    const extractCalls = (src) => {
      const set = new Set();
      for (const m of src.matchAll(new RegExp(`\\b${esc}\\s*\\(`, 'g'))) {
        const openP = m.index + m[0].lastIndexOf('(');
        set.add(extractBalancedDelimited(src, openP, '(', ')'));
      }
      return set;
    };

    const prevCalls = extractCalls(prevContent);
    const nextCalls = [...extractCalls(nextContent)];
    const modifiedCalls = nextCalls.filter((c) => !prevCalls.has(c));
    if (modifiedCalls.length === 0) continue;

    // Ensure at least one modified call passes a dynamic (non-literal) identifier/expression
    const passesDynamicArg = modifiedCalls.some((argsBlock) => {
      const inner = argsBlock.slice(1, -1).trim();
      return /[A-Za-z_$][A-Za-z0-9_$.]*/.test(
        inner.replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, '').replace(/\b(?:true|false|null|undefined)\b/g, '')
      );
    });
    if (!passesDynamicArg) continue;

    const taintedParams = dynamicParamNamesForCall(def.params, modifiedCalls);
    const sinks = detectUnguardedSinksInDef(def, nextContent, filesMap, 0, taintedParams);
    for (const s of sinks) {
      const fk = `${s.sinkPath}::${s.kind}`;
      if (seenKeys.has(fk)) continue;
      seenKeys.add(fk);

      const policyHints = findPolicyHelpersForKind(filesMap, s.kind);
      const hintStr = policyHints.length > 0 ? ` [existing repo policy: ${policyHints.join(', ')}]` : '';

      findings.push({
        callToken,
        ...s,
        detail: `\`${callToken}(...)\` -> ${s.sinkPath}:${s.line} [${s.kind}]: ${s.explanation} (\`${s.snippet}\`)${hintStr}`,
      });
    }
  }

  if (findings.length === 0) return null;

  const dedupeId = findings.map((f) => `${f.sinkPath}:${f.kind}`).sort().join('|');
  const key = `denning-sink:${relPath}:${dedupeId}`;

  const proseText =
    `\n\n[modulator: crossfile-sink-reminder] Dynamic parameter forwarded from ${relPath} into a downstream collaborator. ` +
    `Inspect downstream helpers for unvalidated SQL identifier interpolation, filesystem path-traversal confinement, ` +
    `shell command string interpolation, or recursive object-merge prototype keys, and enforce strict validation/rejection before finishing.`;

  const sliceLines = findings.slice(0, 4).map((f) => `  - ${f.detail}`);
  const sliceText =
    `\n\n[modulator: crossfile-unvalidated-sink] Dynamic input forwarded in ${relPath} reaches an unguarded downstream sink (1-2 hops away):\n` +
    `${sliceLines.join('\n')}\n` +
    `Inspect the downstream sink module and enforce strict allowlist/confinement/safe-exec/key validation (throwing on invalid or unsafe inputs) before finishing.`;

  return {
    key,
    findings,
    proseText,
    sliceText,
  };
}

export function buildCrossFileSinkTaintNote(cwd, rawEditedPath, prevContent, nextContent) {
  if (!cwd || !rawEditedPath || typeof prevContent !== 'string' || typeof nextContent !== 'string') {
    return null;
  }
  // Fast <0.01ms exit when edited file has no relative imports
  if (!/(?:^|\n)[ \t]*import\b[\s\S]*?from[ \t]+['"]\.[^'"]+['"]/.test(nextContent)) {
    return null;
  }
  const rootAbs = resolve(cwd);
  const editedAbs = resolve(rootAbs, rawEditedPath);
  const relPath = posix.normalize(relative(rootAbs, editedAbs).replace(/\\/g, '/'));
  if (!relPath || relPath.startsWith('..') || !JS_EXTS.has(extname(relPath).toLowerCase()) || isTestPath(relPath)) {
    return null;
  }
  const hit = analyzeCrossFileSinkTaint(rootAbs, relPath, prevContent, nextContent);
  if (!hit) return null;
  return {
    key: hit.key,
    text: hit.sliceText.trim(),
  };
}
