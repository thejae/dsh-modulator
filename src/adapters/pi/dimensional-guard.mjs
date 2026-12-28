// $0-LLM (<2ms) Percy Bridgman (1922) Dimensional-Unit Seam Slicer
// Targets onToolResult post-edit/write in src/adapters/pi/pi-hooks.mjs.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, posix, relative, resolve } from 'node:path';

const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
const JS_FILE_RE = /\.[cm]?[jt]sx?$/i;
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec|specs|fixtures?)\/|\.(?:test|spec|unit)\.[A-Za-z0-9]+$/i;
const SKIP_DIRS = new Set([
  '.git', 'node_modules', '_build', 'deps', 'dist', 'build', 'out',
  'target', '.next', '.nuxt', '.cache', 'vendor', 'coverage', 'tmp',
]);
const MAX_SCAN_FILES = 320;
const MAX_SCAN_BYTES = 160 * 1024;
const FAST_UNIT_HINT_RE = /(?:ms|millis|millisecond|sec|second|min|minute|cent|usd|dollar|bps|basispoints|pct|percent|ratio|byte|kb|kib|kilobyte|mb|mib|megabyte)/i;

const UNIT_TOKENS = new Map([
  // TIME (base = ms)
  ['ms', { dim: 'TIME', unit: 'ms', factor: 1 }],
  ['millis', { dim: 'TIME', unit: 'ms', factor: 1 }],
  ['millisecond', { dim: 'TIME', unit: 'ms', factor: 1 }],
  ['milliseconds', { dim: 'TIME', unit: 'ms', factor: 1 }],
  ['sec', { dim: 'TIME', unit: 's', factor: 1000 }],
  ['secs', { dim: 'TIME', unit: 's', factor: 1000 }],
  ['second', { dim: 'TIME', unit: 's', factor: 1000 }],
  ['seconds', { dim: 'TIME', unit: 's', factor: 1000 }],
  ['min', { dim: 'TIME', unit: 'min', factor: 60000 }],
  ['mins', { dim: 'TIME', unit: 'min', factor: 60000 }],
  ['minute', { dim: 'TIME', unit: 'min', factor: 60000 }],
  ['minutes', { dim: 'TIME', unit: 'min', factor: 60000 }],
  // MONEY (base = cents)
  ['cent', { dim: 'MONEY', unit: 'cents', factor: 1 }],
  ['cents', { dim: 'MONEY', unit: 'cents', factor: 1 }],
  ['usd', { dim: 'MONEY', unit: 'usd', factor: 100 }],
  ['dollar', { dim: 'MONEY', unit: 'usd', factor: 100 }],
  ['dollars', { dim: 'MONEY', unit: 'usd', factor: 100 }],
  // RATE (base = bps)
  ['bps', { dim: 'RATE', unit: 'bps', factor: 1 }],
  ['basispoints', { dim: 'RATE', unit: 'bps', factor: 1 }],
  ['pct', { dim: 'RATE', unit: 'pct', factor: 100 }],
  ['percent', { dim: 'RATE', unit: 'pct', factor: 100 }],
  ['percentage', { dim: 'RATE', unit: 'pct', factor: 100 }],
  ['ratio', { dim: 'RATE', unit: 'ratio', factor: 10000 }],
  // STORAGE (base = bytes)
  ['byte', { dim: 'STORAGE', unit: 'bytes', factor: 1 }],
  ['bytes', { dim: 'STORAGE', unit: 'bytes', factor: 1 }],
  ['kb', { dim: 'STORAGE', unit: 'kb', factor: 1024 }],
  ['kib', { dim: 'STORAGE', unit: 'kb', factor: 1024 }],
  ['kilobytes', { dim: 'STORAGE', unit: 'kb', factor: 1024 }],
  ['mb', { dim: 'STORAGE', unit: 'mb', factor: 1048576 }],
  ['mib', { dim: 'STORAGE', unit: 'mb', factor: 1048576 }],
  ['megabytes', { dim: 'STORAGE', unit: 'mb', factor: 1048576 }],
]);

export function splitIdentifierTokens(ident) {
  return String(ident ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const SHORT_ABBREV_UNITS = new Set(['ms', 'sec', 'secs', 'min', 'mins', 'usd', 'bps', 'pct', 'kb', 'kib', 'mb', 'mib']);

export function inferUnitFromIdentifier(ident) {
  const toks = splitIdentifierTokens(ident);
  if (toks.length === 0) return null;
  // Single bare token like `min` in `Math.min` is not a dimensional variable name
  if (toks.length === 1 && SHORT_ABBREV_UNITS.has(toks[0])) return null;
  // Scan right-to-left because unit suffixes sit at the tail (e.g. maxErrorPct -> pct, cooldownMinutes -> minutes)
  for (let i = toks.length - 1; i >= 0; i--) {
    const hit = UNIT_TOKENS.get(toks[i]);
    if (hit) return hit;
  }
  return null;
}

function resolveRelativePath(rel, fromFile) {
  if (!rel.startsWith('.')) return null;
  const dir = posix.dirname(fromFile);
  return posix.normalize(`${dir}/${rel}`);
}

export function buildWorkspaceDimensionalTable(workspaceFiles) {
  const directConsts = new Map(); // `${file}::${symbol}` -> { unitInfo, defLine, defSnippet }
  const directFuncPropUnits = new Map(); // `${file}::${fnName}` -> Map(propName -> { unitInfo, defFile, defLine, defSnippet })

  // Pass 1: Direct exported constants & functions returning object literals referencing constants
  for (const [fp, src] of Object.entries(workspaceFiles)) {
    if (!JS_FILE_RE.test(fp) || TEST_FILE_RE.test(fp)) continue;
    const lines = src.split('\n');
    const localConsts = new Map();

    lines.forEach((ln, idx) => {
      const cm = /\b(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/.exec(ln);
      if (cm) {
        const u = inferUnitFromIdentifier(cm[1]);
        if (u) {
          const entry = { unitInfo: u, defFile: fp, defLine: idx + 1, defSnippet: ln.trim() };
          localConsts.set(cm[1], entry);
          if (ln.includes('export ')) directConsts.set(`${fp}::${cm[1]}`, entry);
        }
      }
    });

    // Check imported constants inside producer files (1 hop, e.g. oauth-upstream importing DEFAULT_TOKEN_LIFETIME_SEC)
    for (const im of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
      const target = resolveRelativePath(im[2], fp);
      if (!target || !workspaceFiles[target]) continue;
      const tLines = workspaceFiles[target].split('\n');
      for (const part of im[1].split(',')) {
        const bm = part.trim().match(/^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/);
        if (!bm) continue;
        const orig = bm[1];
        const loc = bm[2] || bm[1];
        const u = inferUnitFromIdentifier(orig);
        if (u) {
          const lnIdx = tLines.findIndex((l) => l.includes(orig));
          localConsts.set(loc, {
            unitInfo: u,
            defFile: target,
            defLine: lnIdx >= 0 ? lnIdx + 1 : 1,
            defSnippet: lnIdx >= 0 ? tLines[lnIdx].trim() : orig,
          });
        }
      }
    }

    // Inspect exported functions returning `{ prop: IDENT }`
    for (const fm of src.matchAll(/export\s+function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^)]*\)\s*\{([\s\S]*?)\}/g)) {
      const fnName = fm[1];
      const body = fm[2];
      const propMap = new Map();
      for (const rm of body.matchAll(/([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
        const prop = rm[1];
        const rhsIdent = rm[2];
        const found = localConsts.get(rhsIdent) ?? (inferUnitFromIdentifier(rhsIdent) ? {
          unitInfo: inferUnitFromIdentifier(rhsIdent),
          defFile: fp,
          defLine: 1,
          defSnippet: `${prop}: ${rhsIdent}`,
        } : null);
        if (found) propMap.set(prop, found);
      }
      if (propMap.size > 0) directFuncPropUnits.set(`${fp}::${fnName}`, propMap);
    }
  }

  // Pass 2: Barrel re-exports (`export * from` and `export { ... } from`)
  for (let hop = 0; hop < 2; hop++) {
    for (const [fp, src] of Object.entries(workspaceFiles)) {
      if (!JS_FILE_RE.test(fp) || TEST_FILE_RE.test(fp)) continue;
      for (const sm of src.matchAll(/export\s*\*\s*from\s*['"]([^'"]+)['"]/g)) {
        const target = resolveRelativePath(sm[1], fp);
        if (!target) continue;
        for (const [k, v] of [...directConsts.entries()]) {
          if (k.startsWith(`${target}::`)) directConsts.set(`${fp}::${k.split('::')[1]}`, v);
        }
        for (const [k, v] of [...directFuncPropUnits.entries()]) {
          if (k.startsWith(`${target}::`)) directFuncPropUnits.set(`${fp}::${k.split('::')[1]}`, v);
        }
      }
      for (const nm of src.matchAll(/export\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
        const target = resolveRelativePath(nm[2], fp);
        if (!target) continue;
        for (const part of nm[1].split(',')) {
          const bm = part.trim().match(/^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/);
          if (!bm) continue;
          const orig = bm[1];
          const asName = bm[2] || bm[1];
          if (directConsts.has(`${target}::${orig}`)) directConsts.set(`${fp}::${asName}`, directConsts.get(`${target}::${orig}`));
          if (directFuncPropUnits.has(`${target}::${orig}`)) directFuncPropUnits.set(`${fp}::${asName}`, directFuncPropUnits.get(`${target}::${orig}`));
        }
      }
    }
  }

  return { directConsts, directFuncPropUnits };
}

function parseExportedFunctions(source) {
  const fns = [];
  const text = String(source ?? '');
  for (const m of text.matchAll(/export\s+function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^)]*)\)\s*\{([\s\S]*?)\n\}/g)) {
    const name = m[1];
    const rawParams = m[2]
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => p.split('=')[0].trim());
    const body = m[3];
    const lineOffset = text.slice(0, m.index).split('\n').length;

    const paramUnits = rawParams.map((p) => ({
      name: p,
      unitInfo: inferUnitFromIdentifier(p),
    }));

    // Infer return unit from fn name, or arithmetic return expressions (excluding boolean predicates!)
    const isBooleanPredicateName = /^(?:is|can|should|has)[A-Z]/.test(name);
    let returnUnit = isBooleanPredicateName ? null : inferUnitFromIdentifier(name);
    if (!returnUnit && !isBooleanPredicateName) {
      for (const rl of body.split('\n')) {
        if (!/\breturn\b/.test(rl)) continue;
        const afterReturn = rl.slice(rl.indexOf('return') + 6);
        // Skip boolean comparison returns or `return 0;` guard lines
        if (/(?:<=|>=|===|!==|<|>|&&|\|\|)/.test(afterReturn) || /^\s*0\s*;?\s*$/.test(afterReturn)) continue;
        for (const idMatch of afterReturn.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
          const u = inferUnitFromIdentifier(idMatch[1]);
          if (u) {
            returnUnit = u;
            break;
          }
        }
      }
    }

    fns.push({ name, params: paramUnits, returnUnit, body, line: lineOffset });
  }
  return fns;
}

function expectedConversionTokens(unitA, unitB) {
  const ratio = Math.round(Math.max(unitA.factor, unitB.factor) / Math.min(unitA.factor, unitB.factor));
  if (ratio === 1000) return ['1000', '1_000', '1e3'];
  if (ratio === 60000) return ['60000', '60_000', '60 * 1000', '60 * 1_000', '1000 * 60'];
  if (ratio === 100) return ['100', '0.01', '1e2'];
  if (ratio === 10000) return ['10000', '10_000', '1e4'];
  if (ratio === 1024) return ['1024', '1_024', '<< 10', '>> 10'];
  if (ratio === 1048576) return ['1048576', '1_048_576', '1024 * 1024', '1_024 * 1_024', '<< 20'];
  return [String(ratio)];
}

function hasScaleConversion(exprOrSnippet, unitA, unitB) {
  const norm = String(exprOrSnippet ?? '').replace(/\s+/g, ' ');
  for (const tok of expectedConversionTokens(unitA, unitB)) {
    // Require conversion token to appear with arithmetic operator (*, /, <<, >>)
    const esc = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (tok.includes('<<') || tok.includes('>>') || tok.includes('*')) {
      if (norm.includes(tok)) return true;
    } else if (new RegExp(`(?:\\*|\\/)\\s*${esc}\\b|\\b${esc}\\s*\\*`).test(norm)) {
      return true;
    }
  }
  return false;
}

function splitCallArgs(argStr) {
  const args = [];
  let cur = '';
  let depth = 0;
  for (const ch of argStr) {
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth === 0) {
      args.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) args.push(cur.trim());
  return args;
}

function fileImportsEditedModule(callerSrc, callerPath, editedPath, workspaceFiles) {
  // Direct import or 1-hop barrel import
  for (const m of callerSrc.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    const resolved = resolveRelativePath(m[2], callerPath);
    if (!resolved) continue;
    if (resolved === editedPath) return true;
    const barrelSrc = workspaceFiles[resolved];
    if (typeof barrelSrc === 'string') {
      for (const bm of barrelSrc.matchAll(/export\s*(?:\*|\{[^}]+\})\s*from\s*['"]([^'"]+)['"]/g)) {
        if (resolveRelativePath(bm[1], resolved) === editedPath) return true;
      }
    }
  }
  return false;
}

export function scanDimensionalUnitMismatches(workspaceFiles, editedPath, beforeSrc, afterSrc) {
  if (!JS_FILE_RE.test(editedPath) || TEST_FILE_RE.test(editedPath)) return [];

  const beforeFns = new Map(parseExportedFunctions(beforeSrc).map((f) => [f.name, f]));
  const afterFns = parseExportedFunctions(afterSrc);
  if (afterFns.length === 0) return [];

  const { directConsts, directFuncPropUnits } = buildWorkspaceDimensionalTable(workspaceFiles);
  const mismatches = [];

  // 1 & 2: Scan 1-2-hop downstream callers for parameter & return-value dimensional mismatches
  for (const fn of afterFns) {
    const prevFn = beforeFns.get(fn.name);

    for (const [fp, src] of Object.entries(workspaceFiles)) {
      if (fp === editedPath || !JS_FILE_RE.test(fp) || TEST_FILE_RE.test(fp)) continue;
      if (!fileImportsEditedModule(src, fp, editedPath, workspaceFiles)) continue;

      // Collect local/imported symbol units inside caller
      const callerSymUnits = new Map();
      for (const im of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
        const target = resolveRelativePath(im[2], fp);
        if (!target) continue;
        for (const part of im[1].split(',')) {
          const bm = part.trim().match(/^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/);
          if (!bm) continue;
          const orig = bm[1];
          const loc = bm[2] || bm[1];
          const hit = directConsts.get(`${target}::${orig}`);
          if (hit) callerSymUnits.set(loc, hit.unitInfo);
          else {
            const u = inferUnitFromIdentifier(orig);
            if (u) callerSymUnits.set(loc, u);
          }
        }
      }

      const lines = src.split('\n');
      lines.forEach((ln, idx) => {
        const callRe = new RegExp(`\\b${fn.name}\\s*\\(([^)]*)\\)`);
        const cm = callRe.exec(ln);
        if (!cm) return;
        const callArgs = splitCallArgs(cm[1]);

        // Seam 1: Parameter unit mismatch
        fn.params.forEach((p, pIdx) => {
          if (!p.unitInfo || pIdx >= callArgs.length) return;
          const argExpr = callArgs[pIdx];
          let argUnit = null;
          for (const idm of argExpr.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
            argUnit = callerSymUnits.get(idm[1]) ?? inferUnitFromIdentifier(idm[1]);
            if (argUnit && argUnit.dim === p.unitInfo.dim) break;
          }
          if (
            argUnit &&
            argUnit.dim === p.unitInfo.dim &&
            argUnit.unit !== p.unitInfo.unit &&
            !hasScaleConversion(argExpr, argUnit, p.unitInfo)
          ) {
            mismatches.push({
              kind: 'caller_arg_unit_mismatch',
              dimension: p.unitInfo.dim,
              fnName: fn.name,
              editedFile: editedPath,
              editedLine: fn.line,
              editedDesc: `${fn.name}(..., ${p.name}) expects ${p.unitInfo.dim}[${p.unitInfo.unit}]`,
              otherFile: fp,
              otherLine: idx + 1,
              otherDesc: `passes '${argExpr}' in ${argUnit.dim}[${argUnit.unit}] without conversion`,
              snippet: lines
                .slice(Math.max(0, idx - 1), Math.min(lines.length, idx + 2))
                .map((s, o) => `    L${Math.max(0, idx - 1) + o + 1}: ${s.trim()}`)
                .filter((s) => !s.endsWith(': ')),
            });
          }
        });

        // Seam 2: Return unit mismatch (edited function's return unit changed while caller combines it with old unit)
        if (fn.returnUnit && prevFn?.returnUnit && prevFn.returnUnit.unit !== fn.returnUnit.unit) {
          // Check call line and immediate next line (excluding `function <Name>` declaration headers)
          const windowText = lines
            .slice(idx, Math.min(lines.length, idx + 2))
            .join(' ')
            .replace(/\bfunction\s+[A-Za-z_$][A-Za-z0-9_$]*/g, '');
          let callerTargetUnit = null;
          for (const idm of windowText.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
            if (idm[1] === fn.name) continue;
            // Skip arguments inside fn(...) itself
            if (cm[1].includes(idm[1])) continue;
            const u = inferUnitFromIdentifier(idm[1]);
            if (u && u.dim === fn.returnUnit.dim) {
              callerTargetUnit = u;
              break;
            }
          }
          if (
            callerTargetUnit &&
            callerTargetUnit.unit !== fn.returnUnit.unit &&
            !hasScaleConversion(windowText, callerTargetUnit, fn.returnUnit)
          ) {
            mismatches.push({
              kind: 'caller_return_unit_mismatch',
              dimension: fn.returnUnit.dim,
              fnName: fn.name,
              editedFile: editedPath,
              editedLine: fn.line,
              editedDesc: `${fn.name}(...) returns ${fn.returnUnit.dim}[${fn.returnUnit.unit}]`,
              otherFile: fp,
              otherLine: idx + 1,
              otherDesc: `combines return value with ${callerTargetUnit.dim}[${callerTargetUnit.unit}] without conversion`,
              snippet: lines
                .slice(Math.max(0, idx - 1), Math.min(lines.length, idx + 2))
                .map((s, o) => `    L${Math.max(0, idx - 1) + o + 1}: ${s.trim()}`)
                .filter((s) => !s.endsWith(': ')),
            });
          }
        }
      });
    }

    // 3. Upstream Imported Producer / Config Unit Mismatch inside editedPath
    for (const im of afterSrc.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
      const target = resolveRelativePath(im[2], editedPath);
      if (!target) continue;
      for (const part of im[1].split(',')) {
        const bm = part.trim().match(/^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/);
        if (!bm) continue;
        const orig = bm[1];
        const loc = bm[2] || bm[1];
        if (!fn.body.includes(loc)) continue;

        const propMap = directFuncPropUnits.get(`${target}::${orig}`);
        if (propMap) {
          for (const [propName, propOrigin] of propMap.entries()) {
            if (!new RegExp(`\\.${propName}\\b`).test(fn.body)) continue;
            // Find local unit of the same dimension in fn parameters/name
            const localMatch =
              fn.params.map((p) => p.unitInfo).find((u) => u && u.dim === propOrigin.unitInfo.dim) ??
              (fn.returnUnit?.dim === propOrigin.unitInfo.dim ? fn.returnUnit : null);
            if (!localMatch || localMatch.unit === propOrigin.unitInfo.unit) continue;

            // Check if the expression/body converts propOrigin.unitInfo -> localMatch
            // Special check for RATE bps (factor 1, /10000) flowing into pct (/100) formula:
            let converted = false;
            if (propOrigin.unitInfo.dim === 'RATE' && propOrigin.unitInfo.unit === 'bps' && localMatch.unit === 'pct') {
              const propLine = fn.body.split('\n').find((l) => l.includes(`.${propName}`)) ?? '';
              converted =
                /\b10_?000\b/.test(fn.body) ||
                new RegExp(`\\.${propName}\\s*\\/\\s*100\\b`).test(propLine) ||
                (fn.body.match(/\/\s*100\b/g) ?? []).length >= 2;
            } else {
              converted = hasScaleConversion(fn.body, propOrigin.unitInfo, localMatch);
            }

            if (!converted) {
              mismatches.push({
                kind: 'upstream_producer_unit_mismatch',
                dimension: localMatch.dim,
                fnName: fn.name,
                editedFile: editedPath,
                editedLine: fn.line,
                editedDesc: `${fn.name} operates in ${localMatch.dim}[${localMatch.unit}] but reads '${orig}().${propName}'`,
                otherFile: propOrigin.defFile,
                otherLine: propOrigin.defLine,
                otherDesc: `upstream '${propName}' is defined in ${propOrigin.unitInfo.dim}[${propOrigin.unitInfo.unit}]`,
                snippet: [`    L${propOrigin.defLine}: ${propOrigin.defSnippet}`],
              });
            }
          }
        }
      }
    }
  }

  return mismatches;
}

function collectWorkspaceJsFiles(cwd) {
  const files = {};
  let count = 0;
  const stack = [''];
  while (stack.length > 0 && count < MAX_SCAN_FILES) {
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
      if (!ent.isFile() || !JS_EXTS.has(extname(ent.name).toLowerCase()) || TEST_FILE_RE.test(rel)) continue;
      const abs = join(cwd, rel);
      try {
        const st = lstatSync(abs);
        if (st.size > MAX_SCAN_BYTES) continue;
        const text = readFileSync(abs, 'utf8');
        if (!text.includes('\u0000')) {
          files[rel] = text;
          count += 1;
        }
      } catch {
        continue;
      }
      if (count >= MAX_SCAN_FILES) break;
    }
  }
  return files;
}

export function buildDimensionalSeamNote(cwd, rawEditedPath, beforeSrc, afterSrc) {
  if (!cwd || !rawEditedPath || typeof beforeSrc !== 'string' || typeof afterSrc !== 'string') {
    return null;
  }
  if (!FAST_UNIT_HINT_RE.test(afterSrc)) return null;

  const rootAbs = resolve(cwd);
  const editedAbs = resolve(rootAbs, rawEditedPath);
  const editedRel = posix.normalize(relative(rootAbs, editedAbs).replace(/\\/g, '/'));
  if (!editedRel || editedRel.startsWith('..') || !JS_FILE_RE.test(editedRel) || TEST_FILE_RE.test(editedRel)) {
    return null;
  }

  const workspaceFiles = collectWorkspaceJsFiles(rootAbs);
  workspaceFiles[editedRel] = afterSrc;
  const mismatches = scanDimensionalUnitMismatches(workspaceFiles, editedRel, beforeSrc, afterSrc);
  if (mismatches.length === 0) return null;

  const sig = [...new Set(mismatches.map((m) => `${editedRel}::${m.fnName}::${m.dimension}`))].join('|');
  const lines = ['[modulator: dimensional-unit-seam] Potential cross-file dimensional unit mismatch detected:'];
  for (const m of mismatches.slice(0, 4)) {
    lines.push(`  - ${m.editedFile}:${m.editedLine} (${m.editedDesc})`);
    lines.push(`    conflicts with ${m.otherFile}:${m.otherLine} (${m.otherDesc}):`);
    lines.push(...m.snippet.slice(0, 3));
  }
  return {
    key: sig,
    text: lines.join('\n'),
  };
}
