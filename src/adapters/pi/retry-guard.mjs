/**
 * Zero-LLM (< 2ms) Pat Helland (2012, CACM "Idempotence Is Not a Medical Condition") &
 * Garcia-Molina / Salem (1987, Sagas) Retry Side-Effect Amplification Slicer for
 * `onToolResult` post-`edit`/`write` in `src/adapters/pi/pi-hooks.mjs` (lines 1596-1675).
 *
 * Detects newly introduced or modified bounded retry scopes (`for`/`while` + `try/catch` or
 * `withRetry(...)`) that invoke 1-2-hop imported/barrel-re-exported collaborators performing
 * unguarded non-idempotent state mutations (`+=`, `-=`, `++`, `.push()`, `.set()`, `.add()`).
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
  const bindings = new Map(); // callToken -> { defPath, origName, params, body, declOffset, source }

  for (const m of sourceText.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    const targetPath = resolveRelativeJs(relPath, m[2], fileSet);
    if (!targetPath) continue;
    for (const item of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      const sm = /^([A-Za-z0-9_$]+)(?:\s+as\s+([A-Za-z0-9_$]+))?$/.exec(item);
      if (!sm) continue;
      const exported = sm[1];
      const local = sm[2] || sm[1];
      const resolved = resolveExportDefinition(targetPath, exported, filesMap);
      if (resolved) bindings.set(local, resolved);
    }
  }

  for (const nm of sourceText.matchAll(/import\s*\*\s*as\s+([A-Za-z0-9_$]+)\s+from\s*['"]([^'"]+)['"]/g)) {
    const ns = nm[1];
    const targetPath = resolveRelativeJs(relPath, nm[2], fileSet);
    if (!targetPath) continue;
    const targetSrc = filesMap.get(targetPath) || '';
    for (const em of targetSrc.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z0-9_$]+)|export\s+const\s+([A-Za-z0-9_$]+)/g)) {
      const fn = em[1] || em[2];
      const resolved = resolveExportDefinition(targetPath, fn, filesMap);
      if (resolved) bindings.set(`${ns}.${fn}`, resolved);
    }
  }

  return bindings;
}

export function extractRetryScopes(sourceText) {
  const src = String(sourceText ?? '');
  const scopes = [];

  for (const m of src.matchAll(/\b(?:for|while)\s*\(/g)) {
    const openParen = m.index + m[0].lastIndexOf('(');
    const cond = extractBalancedDelimited(src, openParen, '(', ')');
    const afterCondIdx = openParen + cond.length;
    const rest = src.slice(afterCondIdx);
    const braceRel = /^\s*\{/.exec(rest);
    if (!braceRel) continue;
    const openBrace = afterCondIdx + braceRel[0].lastIndexOf('{');
    const body = extractBalancedDelimited(src, openBrace, '{', '}');
    const looksLikeRetry =
      /\btry\s*\{/.test(body) &&
      /\bcatch\b/.test(body) &&
      (/\b(?:attempt|attempts|retry|retries|maxAttempts|maxRetries|tries|backoff)\b/i.test(cond) ||
        /\b(?:attempt|attempts|retry|retries|retryable)\b/i.test(body));
    if (looksLikeRetry) {
      scopes.push({ line: indexToLine(src, m.index), startOffset: m.index, body });
    }
  }

  for (const wm of src.matchAll(/\b(?:withRetry|retryAsync|executeWithRetry|runWithRetry|retry)\s*\(/g)) {
    const openParen = wm.index + wm[0].lastIndexOf('(');
    const callBlock = extractBalancedDelimited(src, openParen, '(', ')');
    scopes.push({ line: indexToLine(src, wm.index), startOffset: wm.index, body: callBlock });
  }

  return scopes;
}

function collectFreshLocalVars(fnBody) {
  const locals = new Set();
  for (const m of String(fnBody ?? '').matchAll(
    /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:new\s+(?:Set|Map|WeakSet|WeakMap|Array)\s*\(|\[|\{|Object\.create\s*\(|Array\.from\s*\(|\d|['"`])/g,
  )) {
    locals.add(m[1]);
  }
  return locals;
}

function inspectCollaboratorSideEffects(def, filesMap = null, depth = 0) {
  const lines = def.body.split('\n');
  const freshLocals = collectFreshLocalVars(def.body);
  const mutations = [];
  for (let i = 0; i < lines.length; i += 1) {
    const t = lines[i].trim();
    if (!t || t.startsWith('//')) continue;
    if (/^for\s*\(/.test(t)) continue;

    const collMatch = /\b([A-Za-z_$][A-Za-z0-9_$]*)(?:\.[A-Za-z0-9_$]+)*\.(?:push|unshift|splice|set|add|delete)\s*\(/.exec(t);
    const hasCollectionMut = Boolean(collMatch) && !freshLocals.has(collMatch[1]);

    const arithMatch = /\b([A-Za-z_$][A-Za-z0-9_$]*)(?:\.[A-Za-z0-9_$.[\]]+)?\s*(?:\+=|-=|\+\+|--)/.exec(t);
    const hasArithMut = Boolean(arithMatch) && !freshLocals.has(arithMatch[1]);

    if (hasCollectionMut || hasArithMut) {
      const absLine = indexToLine(def.source, def.declOffset) + i;
      mutations.push({ path: def.defPath, line: absLine, snippet: t.slice(0, 96) });
    }
  }

  let idempotencyMatch = /\b(idempotencyKey|dedupeKey|operationId|idempotentKey)\b/.exec(
    `${def.params} ${def.body}`
  );
  const siblingCompensators = [];
  const compRx =
    /export\s+(?:async\s+)?function\s+((?:release|rollback|refund|revert|cancel|compensate|undo|abort|restore|cleanup|free)[A-Za-z0-9_$]*)\s*\(([^)]*)\)/g;
  for (const cm of def.source.matchAll(compRx)) {
    if (cm[1] !== def.origName) {
      siblingCompensators.push(`${cm[1]}(${cm[2].trim()})`);
    }
  }

  if (mutations.length === 0 && filesMap && depth < 1) {
    const subBindings = collectImportedCallTargets(def.defPath, def.source, filesMap);
    for (const [subToken, subDef] of subBindings.entries()) {
      const escaped = subToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`\\b${escaped}\\s*\\(`).test(def.body)) {
        const subProf = inspectCollaboratorSideEffects(subDef, filesMap, depth + 1);
        for (const m of subProf.mutations) mutations.push(m);
        if (!idempotencyMatch && subProf.idempotencyParam) {
          idempotencyMatch = [subProf.idempotencyParam, subProf.idempotencyParam];
        }
        for (const sc of subProf.siblingCompensators) siblingCompensators.push(sc);
      }
    }
  }

  return {
    mutations,
    idempotencyParam: idempotencyMatch ? idempotencyMatch[1] : null,
    siblingCompensators,
  };
}

export function analyzeRetrySideEffectAmplification(filesOrCwd, relPath, prevContent, nextContent) {
  if (!relPath || isTestPath(relPath) || !JS_EXTS.has(extname(relPath).toLowerCase())) {
    return null;
  }
  if (typeof prevContent !== 'string' || typeof nextContent !== 'string' || prevContent === nextContent) {
    return null;
  }

  const prevScopes = extractRetryScopes(prevContent);
  const nextScopes = extractRetryScopes(nextContent);
  if (nextScopes.length === 0) return null;

  const prevBodies = new Set(prevScopes.map((s) => s.body));
  const changedScopes = nextScopes.filter((s) => !prevBodies.has(s.body));
  if (changedScopes.length === 0) return null;

  const filesMap = toFilesMap(filesOrCwd);
  filesMap.set(relPath, nextContent);
  const bindings = collectImportedCallTargets(relPath, nextContent, filesMap);
  if (bindings.size === 0) return null;

  const findings = [];
  const seenCollabs = new Set();

  for (const scope of changedScopes) {
    for (const [callToken, def] of bindings.entries()) {
      const escaped = callToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const callRx = new RegExp(`\\b${escaped}\\s*\\(`, 'g');
      for (const cm of scope.body.matchAll(callRx)) {
        const openParen = cm.index + cm[0].lastIndexOf('(');
        const callArgsText = extractBalancedDelimited(scope.body, openParen, '(', ')');
        const profile = inspectCollaboratorSideEffects(def, filesMap);
        if (profile.mutations.length === 0) continue;

        // If the call inside the retry loop already passes the collaborator's idempotency parameter AND no uncompensated mutation remains, skip only if no compensator is needed or key is passed
        if (profile.idempotencyParam && new RegExp(`\\b${profile.idempotencyParam}\\b`).test(callArgsText) && profile.siblingCompensators.length === 0) {
          continue;
        }

        const collabKey = `${def.defPath}::${def.origName}`;
        if (seenCollabs.has(collabKey)) continue;
        seenCollabs.add(collabKey);

        const seenPathsForCall = new Set();
        const distinctMuts = profile.mutations.filter((m) => {
          const p = m.path || def.defPath;
          if (seenPathsForCall.has(p)) return false;
          seenPathsForCall.add(p);
          return true;
        });

        const hints = [];
        if (profile.idempotencyParam && !new RegExp(`\\b${profile.idempotencyParam}\\b`).test(callArgsText)) {
          hints.push(`accepts \`${profile.idempotencyParam}\` not passed at call site`);
        }
        if (profile.siblingCompensators.length > 0) {
          hints.push(`compensator(s): \`${profile.siblingCompensators.slice(0, 2).join('`, `')}\``);
        }
        const hintSuffix = hints.length > 0 ? ` [${hints.join('; ')}]` : '';

        for (const mut of distinctMuts.slice(0, 3)) {
          const mutPath = mut.path || def.defPath;
          findings.push({
            mode: 'inloop',
            callToken,
            defPath: mutPath,
            origName: def.origName,
            mutLine: mut.line,
            detail: `\`${callToken}(...)\` -> ${mutPath}:${mut.line} mutates state on every retry (\`${mut.snippet}\`)${hintSuffix}`,
          });
        }
      }

      // Mode B: Collaborator called BEFORE retry loop in the same workflow without invoking its sibling compensator on terminal retry failure
      const prefixWindow = nextContent.slice(Math.max(0, scope.startOffset - 1200), scope.startOffset);
      if (!callRx.test(scope.body) && new RegExp(`\\b${escaped}\\s*\\(`).test(prefixWindow)) {
        const profile = inspectCollaboratorSideEffects(def, filesMap);
        if (profile.mutations.length > 0 && profile.siblingCompensators.length > 0) {
          const anyCompCalled = profile.siblingCompensators.some((sig) => {
            const compName = sig.split('(')[0].trim();
            return new RegExp(`\\b${compName}\\s*\\(`).test(nextContent);
          });
          const collabKey = `preloop::${def.defPath}::${def.origName}`;
          if (!anyCompCalled && !seenCollabs.has(collabKey)) {
            seenCollabs.add(collabKey);
            const primaryMut = profile.mutations[0];
            const mutPath = primaryMut.path || def.defPath;
            findings.push({
              mode: 'preloop',
              callToken,
              defPath: mutPath,
              origName: def.origName,
              mutLine: primaryMut.line,
              detail: `\`${callToken}(...)\` -> ${mutPath}:${primaryMut.line} mutates state before retry loop (\`${primaryMut.snippet}\`) without calling compensator \`${profile.siblingCompensators[0]}\` in a catch block when retries exhaust`,
            });
          }
        }
      }
    }
  }

  if (findings.length === 0) return null;

  const symKey = findings.map((f) => `${f.mode}:${f.origName}`).sort().join(',');
  const key = `retry-sideeffect:${relPath}:${symKey}`;

  const proseText =
    `\n\n[modulator: retry-idempotency-reminder] Retry loop edited in ${relPath} around collaborator calls. ` +
    `Verify that every state mutation executed inside the retry scope is idempotent across transient retries ` +
    `(or hoisted/deferred outside the failing attempt) and cleanly rolled back or avoided when all retry attempts fail.`;

  const sliceLines = findings.slice(0, 5).map((f) => `  - ${f.detail}`);
  const sliceText =
    `\n\n[modulator: retry-sideeffect-amplification] Retry scope in ${relPath} invokes non-idempotent state-mutating collaborator(s) on every attempt:\n` +
    `${sliceLines.join('\n')}\n` +
    `Re-executing non-idempotent mutations amplifies side effects Kx across transient failures and leaks state when retries exhaust. Hoist pre-allocations with terminal-failure rollback, defer post-gateway records until after gateway success, or pass idempotency keys.`;

  return {
    key,
    findings,
    proseText,
    sliceText,
  };
}

export function buildRetrySideEffectNote(cwd, rawEditedPath, prevContent, nextContent) {
  if (!cwd || !rawEditedPath || typeof prevContent !== 'string' || typeof nextContent !== 'string') {
    return null;
  }
  const rootAbs = resolve(cwd);
  const editedAbs = resolve(rootAbs, rawEditedPath);
  const relPath = posix.normalize(relative(rootAbs, editedAbs).replace(/\\/g, '/'));
  if (!relPath || relPath.startsWith('..') || !JS_EXTS.has(extname(relPath).toLowerCase()) || isTestPath(relPath)) {
    return null;
  }
  const hit = analyzeRetrySideEffectAmplification(rootAbs, relPath, prevContent, nextContent);
  if (!hit) return null;
  return {
    key: hit.key,
    text: hit.sliceText.trim(),
  };
}
