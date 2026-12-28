// $0-LLM (<2ms) Dijkstra Acquire-Release Control-Flow Exit-Symmetry Post-Edit Guard.
// Detects functions invoking both an acquisition primitive (lock/lease/tx/slot/checkout)
// and a paired release/rollback primitive where an early return, throw, unguarded await,
// or 1-hop imported throwing helper bypasses cleanup located outside finally/catch.

import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, posix, relative, resolve } from 'node:path';

const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
const TEST_PATH_RE = /(?:^|\/)(?:test|tests|__tests__|fixtures?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const SKIP_DIRS = new Set([
  '.git', 'node_modules', '_build', 'deps', 'dist', 'build', 'out',
  'target', '.next', '.nuxt', '.cache', 'vendor', 'coverage', 'tmp',
]);
const MAX_SCAN_FILES = 320;
const MAX_SCAN_BYTES = 160 * 1024;

const TX_ACQUIRE_RE =
  /\b((?:begin|start|open)(?:Tx|Transaction)[A-Za-z0-9_$]*)\s*\(|([A-Za-z_$][\w$]*\.(?:beginTx|beginTransaction|startTransaction))\s*\(/g;
const TX_COMMIT_RE =
  /\b(commit(?:Tx|Transaction)?[A-Za-z0-9_$]*)\s*\(|([A-Za-z_$][\w$]*\.(?:commit|commitTx|commitTransaction))\s*\(/g;
const TX_ROLLBACK_RE =
  /\b((?:rollback|abort)(?:Tx|Transaction)?[A-Za-z0-9_$]*)\s*\(|([A-Za-z_$][\w$]*\.(?:rollback|rollbackTx|rollbackTransaction|abortTx|abortTransaction))\s*\(/g;

const RES_ACQUIRE_RE =
  /\b((?:acquire|lock|takeLease|checkout|borrow|rent|enter|reserveSlot|markInflight|allocateStaging|openHandle)[A-Za-z0-9_$]*)\s*\(|([A-Za-z_$][\w$]*\.(?:acquire|lock|checkout|borrow|enter|reserveSlot|markInflight))\s*\(/g;
const RES_RELEASE_RE =
  /\b((?:release|unlock|dropLease|checkin|returnClient|leave|freeSlot|clearInflight|cleanupStaging|closeHandle|dispose)[A-Za-z0-9_$]*)\s*\(|([A-Za-z_$][\w$]*\.(?:release|unlock|checkin|leave|freeSlot|clearInflight|cleanup|close|dispose))\s*\(/g;

function normalizePosix(p) {
  return posix.normalize(String(p ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, ''));
}

function maskCommentsAndStrings(rawSource) {
  const chars = [...rawSource];
  let i = 0;
  const n = chars.length;
  while (i < n) {
    const c = chars[i];
    const next = chars[i + 1];
    if (c === '/' && next === '/') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i += 2;
      while (i < n && chars[i] !== '\n') {
        chars[i] = ' ';
        i += 1;
      }
      continue;
    }
    if (c === '/' && next === '*') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i += 2;
      while (i < n && !(chars[i] === '*' && chars[i + 1] === '/')) {
        if (chars[i] !== '\n') chars[i] = ' ';
        i += 1;
      }
      if (i < n) {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        i += 2;
      }
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      i += 1;
      while (i < n && chars[i] !== quote) {
        if (chars[i] === '\\' && i + 1 < n) {
          if (chars[i] !== '\n') chars[i] = ' ';
          i += 1;
          if (chars[i] !== '\n') chars[i] = ' ';
          i += 1;
          continue;
        }
        if (chars[i] !== '\n') chars[i] = ' ';
        i += 1;
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  return chars.join('');
}

function findMatchingDelim(masked, openIdx, openChar, closeChar) {
  let depth = 0;
  for (let i = openIdx; i < masked.length; i += 1) {
    if (masked[i] === openChar) depth += 1;
    else if (masked[i] === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function lineAtOffset(source, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i += 1) {
    if (source[i] === '\n') line += 1;
  }
  return line;
}

function extractFunctions(masked) {
  const fns = [];
  const fnRe =
    /(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(|(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/g;
  let m;
  while ((m = fnRe.exec(masked)) !== null) {
    const fnName = m[1] || m[2];
    const openParen = masked.indexOf('(', m.index);
    if (openParen < 0) continue;
    const closeParen = findMatchingDelim(masked, openParen, '(', ')');
    if (closeParen < 0) continue;
    let cursor = closeParen + 1;
    while (cursor < masked.length && /\s/.test(masked[cursor])) cursor += 1;
    if (masked.slice(cursor, cursor + 2) === '=>') {
      cursor += 2;
      while (cursor < masked.length && /\s/.test(masked[cursor])) cursor += 1;
    }
    if (masked[cursor] !== '{') continue;
    const closeBrace = findMatchingDelim(masked, cursor, '{', '}');
    if (closeBrace < 0) continue;
    fns.push({ fnName, bodyStart: cursor, bodyEnd: closeBrace + 1 });
  }
  return fns;
}

function parseTryConstructsInBody(maskedBody) {
  const constructs = [];
  const tryRe = /\btry\b/g;
  let m;
  while ((m = tryRe.exec(maskedBody)) !== null) {
    let cur = m.index + 3;
    while (cur < maskedBody.length && /\s/.test(maskedBody[cur])) cur += 1;
    if (maskedBody[cur] !== '{') continue;
    const tryStart = cur;
    const tryEnd = findMatchingDelim(maskedBody, tryStart, '{', '}');
    if (tryEnd < 0) continue;

    let after = tryEnd + 1;
    while (after < maskedBody.length && /\s/.test(maskedBody[after])) after += 1;

    let catchStart = null;
    let catchEnd = null;
    if (maskedBody.slice(after, after + 5) === 'catch' && !/[\w$]/.test(maskedBody[after + 5] ?? '')) {
      after += 5;
      while (after < maskedBody.length && /\s/.test(maskedBody[after])) after += 1;
      if (maskedBody[after] === '(') {
        const cp = findMatchingDelim(maskedBody, after, '(', ')');
        if (cp < 0) continue;
        after = cp + 1;
        while (after < maskedBody.length && /\s/.test(maskedBody[after])) after += 1;
      }
      if (maskedBody[after] === '{') {
        catchStart = after;
        catchEnd = findMatchingDelim(maskedBody, catchStart, '{', '}');
        if (catchEnd < 0) continue;
        after = catchEnd + 1;
        while (after < maskedBody.length && /\s/.test(maskedBody[after])) after += 1;
      }
    }

    let finallyStart = null;
    let finallyEnd = null;
    if (maskedBody.slice(after, after + 7) === 'finally' && !/[\w$]/.test(maskedBody[after + 7] ?? '')) {
      after += 7;
      while (after < maskedBody.length && /\s/.test(maskedBody[after])) after += 1;
      if (maskedBody[after] === '{') {
        finallyStart = after;
        finallyEnd = findMatchingDelim(maskedBody, finallyStart, '{', '}');
        if (finallyEnd < 0) continue;
      }
    }

    constructs.push({
      keywordIdx: m.index,
      tryStart,
      tryEnd: tryEnd + 1,
      catchStart,
      catchEnd: catchEnd !== null ? catchEnd + 1 : null,
      finallyStart,
      finallyEnd: finallyEnd !== null ? finallyEnd + 1 : null,
    });
  }
  return constructs;
}

function maskNestedCallbacks(maskedBody) {
  const chars = [...maskedBody];
  const innerRe = /\bfunction\b[^{]*\{|\([^()]*\)\s*=>\s*\{|[A-Za-z_$][\w$]*\s*=>\s*\{/g;
  let m;
  while ((m = innerRe.exec(maskedBody)) !== null) {
    if (m.index === 0) continue;
    const braceIdx = maskedBody.indexOf('{', m.index);
    if (braceIdx <= 0) continue;
    const closeIdx = findMatchingDelim(maskedBody, braceIdx, '{', '}');
    if (closeIdx < 0) continue;
    for (let k = braceIdx + 1; k < closeIdx; k += 1) {
      if (chars[k] !== '\n') chars[k] = ' ';
    }
  }
  return chars.join('');
}

function enclosingBlockStart(maskedBody, idx) {
  let depth = 0;
  for (let i = idx - 1; i >= 0; i -= 1) {
    if (maskedBody[i] === '}') depth += 1;
    else if (maskedBody[i] === '{') {
      if (depth === 0) return i;
      depth -= 1;
    }
  }
  return 0;
}

function hasMatchInRange(regex, text, start, end) {
  const slice = text.slice(start, end);
  const rx = new RegExp(regex.source, regex.flags);
  return rx.test(slice);
}

function firstMatches(regex, text) {
  const rx = new RegExp(regex.source, regex.flags);
  const out = [];
  let m;
  while ((m = rx.exec(text)) !== null) {
    out.push({ index: m.index, sym: (m[1] || m[2] || '').trim() });
  }
  return out;
}

function collectWorkspaceJsFiles(cwd) {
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
      if (!ent.isFile() || !JS_EXTS.has(extname(ent.name).toLowerCase()) || TEST_PATH_RE.test(rel)) continue;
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

function resolveRelativeTarget(fromRel, spec, filesMap) {
  const dir = fromRel.includes('/') ? fromRel.slice(0, fromRel.lastIndexOf('/')) : '';
  const base = normalizePosix(posix.join(dir, spec.trim()));
  for (const cand of [base, `${base}.mjs`, `${base}.js`, `${base}.ts`, `${base}.tsx`, `${base}.cjs`]) {
    if (filesMap.has(cand)) return cand;
  }
  return null;
}

function resolveImportedThrowingHelpers(editedPath, rawSource, filesMap) {
  const throwingLocals = new Map();
  for (const m of rawSource.matchAll(/(?:^|\n)[ \t]*import[ \t]+\{([^}]*)\}[ \t]+from[ \t]+['"](\.[^'"]+)['"]/g)) {
    const target = resolveRelativeTarget(editedPath, m[2], filesMap);
    if (!target || target.includes('/infra/')) continue;
    const tSrc = filesMap.get(target) ?? '';
    const tMasked = maskCommentsAndStrings(tSrc);
    const tFns = extractFunctions(tMasked);
    for (const part of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      const [orig, alias] = part.split(/\s+as\s+/).map((x) => x.trim());
      if (!orig) continue;
      const fnDef = tFns.find((f) => f.fnName === orig);
      if (!fnDef) continue;
      const fnBody = tMasked.slice(fnDef.bodyStart, fnDef.bodyEnd);
      if (/\bthrow\b/.test(fnBody)) {
        throwingLocals.set(alias || orig, { file: target, line: lineAtOffset(tSrc, fnDef.bodyStart) });
      }
    }
  }
  return throwingLocals;
}

function resolveCollaboratorLockInvariant(editedPath, nextText, acqSym, filesMap) {
  const baseSym = acqSym.includes('.') ? acqSym.split('.').pop() : acqSym;
  const receiverSym = acqSym.includes('.') ? acqSym.split('.')[0] : null;
  const candidateFiles = [];

  for (const m of nextText.matchAll(/(?:^|\n)[ \t]*import[ \t]+\{([^}]*)\}[ \t]+from[ \t]+['"](\.[^'"]+)['"]/g)) {
    const resolved = resolveRelativeTarget(editedPath, m[2], filesMap);
    if (!resolved) continue;
    const importedNames = m[1]
      .split(',')
      .map((s) => s.trim().split(/\s+as\s+/))
      .map(([orig, local]) => ({ orig: orig?.trim(), local: (local || orig)?.trim() }));
    if (importedNames.some((x) => x.local === baseSym || x.orig === baseSym || x.local === receiverSym)) {
      candidateFiles.unshift(resolved);
    } else if (resolved.includes('/infra/')) {
      candidateFiles.push(resolved);
    }
  }

  for (const p of candidateFiles) {
    const src = filesMap.get(p) ?? '';
    const lines = src.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const t = lines[i].trim();
      if (/throw\s+new\s+\w*Error\s*\(/.test(t)) {
        const prev = i > 0 ? lines[i - 1].trim() : '';
        const combined = !/^if\s*\(/.test(t) && /^if\s*\(/.test(prev) ? `${prev} ${t}` : t;
        const lineNum = !/^if\s*\(/.test(t) && /^if\s*\(/.test(prev) ? i : i + 1;
        return { file: p, line: lineNum, snippet: combined.slice(0, 110) };
      }
    }
  }
  return null;
}

export function buildAcquireReleaseExitNote(cwd, rawEditedPath, nextText) {
  if (!cwd || !rawEditedPath || typeof nextText !== 'string' || !nextText) return null;

  // Fast <0.01ms exit when file has no acquire/transaction primitives
  if (!new RegExp(TX_ACQUIRE_RE.source).test(nextText) && !new RegExp(RES_ACQUIRE_RE.source).test(nextText)) {
    return null;
  }

  const rootAbs = resolve(cwd);
  const editedAbs = resolve(rootAbs, rawEditedPath);
  const editedRel = normalizePosix(relative(rootAbs, editedAbs));
  if (!editedRel || editedRel.startsWith('..') || !JS_EXTS.has(extname(editedRel).toLowerCase()) || TEST_PATH_RE.test(editedRel)) {
    return null;
  }

  const rawLines = nextText.split('\n');
  const masked = maskCommentsAndStrings(nextText);
  const fns = extractFunctions(masked);
  if (fns.length === 0) return null;

  // Only scan workspace once we confirm at least one function contains both acquire and paired release/rollback
  const hasCandidateFn = fns.some((fn) => {
    const body = maskNestedCallbacks(masked.slice(fn.bodyStart, fn.bodyEnd));
    const hasTxPair =
      firstMatches(TX_ACQUIRE_RE, body).length > 0 &&
      (firstMatches(TX_COMMIT_RE, body).length > 0 || firstMatches(TX_ROLLBACK_RE, body).length > 0);
    const hasResPair =
      firstMatches(RES_ACQUIRE_RE, body).length > 0 && firstMatches(RES_RELEASE_RE, body).length > 0;
    return hasTxPair || hasResPair;
  });
  if (!hasCandidateFn) return null;

  const filesMap = collectWorkspaceJsFiles(rootAbs);
  filesMap.set(editedRel, nextText);
  const importedThrowers = resolveImportedThrowingHelpers(editedRel, nextText, filesMap);
  const throwerNames = [...importedThrowers.keys()];
  const throwerCallRe =
    throwerNames.length > 0
      ? new RegExp(`\\b(${throwerNames.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\s*\\(`, 'g')
      : null;

  const hits = [];

  for (const fn of fns) {
    const bodyMasked = maskNestedCallbacks(masked.slice(fn.bodyStart, fn.bodyEnd));
    const tries = parseTryConstructsInBody(bodyMasked);

    // 1. Transaction acquire -> commit/rollback symmetry
    for (const acq of firstMatches(TX_ACQUIRE_RE, bodyMasked)) {
      const commits = firstMatches(TX_COMMIT_RE, bodyMasked).filter((c) => c.index > acq.index);
      const rollbacks = firstMatches(TX_ROLLBACK_RE, bodyMasked).filter((r) => r.index > acq.index);
      if (commits.length === 0 && rollbacks.length === 0) continue;

      const firstCleanup = [...commits, ...rollbacks].sort((a, b) => a.index - b.index)[0];
      const acqLineEnd = bodyMasked.indexOf('\n', acq.index);
      const scanStart = acqLineEnd >= 0 ? acqLineEnd + 1 : acq.index + acq.sym.length;

      const hasFinallyRollback = tries.some((tf) => {
        if (tf.finallyStart === null) return false;
        if (!hasMatchInRange(TX_ROLLBACK_RE, bodyMasked, tf.finallyStart, tf.finallyEnd)) return false;
        if (acq.index >= tf.tryStart && acq.index < tf.tryEnd) return true;
        if (acq.index < tf.keywordIdx) {
          return !/\b(?:return|throw|await)\b/.test(bodyMasked.slice(scanStart, tf.keywordIdx));
        }
        return false;
      });
      if (hasFinallyRollback) continue;

      let bypass = null;
      const commitBound = commits[0]?.index ?? bodyMasked.length;
      const exitCandidates = [];
      for (const em of bodyMasked.matchAll(/\b(return|throw|await)\b/g)) {
        exitCandidates.push({ index: em.index, kw: em[1], sym: em[1] });
      }
      if (throwerCallRe) {
        for (const hm of bodyMasked.matchAll(new RegExp(throwerCallRe.source, 'g'))) {
          exitCandidates.push({ index: hm.index, kw: 'helper_throw', sym: hm[1] });
        }
      }
      exitCandidates.sort((a, b) => a.index - b.index);

      for (const tm of exitCandidates) {
        if (tm.index < scanStart || tm.index >= commitBound) continue;
        const blockStart = enclosingBlockStart(bodyMasked, tm.index);
        if (hasMatchInRange(TX_ROLLBACK_RE, bodyMasked, blockStart, tm.index) && (tm.kw === 'return' || tm.kw === 'throw')) {
          continue;
        }
        if (tm.kw === 'return') {
          const inSafeCatchOrFinally = tries.some(
            (tf) =>
              (tf.catchStart !== null && tm.index >= tf.catchStart && tm.index < tf.catchEnd &&
                hasMatchInRange(TX_ROLLBACK_RE, bodyMasked, tf.catchStart, tm.index)) ||
              (tf.finallyStart !== null && tm.index >= tf.tryStart && tm.index < (tf.catchEnd ?? tf.tryEnd) &&
                hasMatchInRange(TX_ROLLBACK_RE, bodyMasked, tf.finallyStart, tf.finallyEnd)),
          );
          if (!inSafeCatchOrFinally) {
            bypass = { index: tm.index, reason: `early \`return\` exits without rolling back active transaction \`${acq.sym}\`` };
            break;
          }
        } else {
          const coveredByRollback = tries.some(
            (tf) =>
              tm.index >= tf.tryStart &&
              tm.index < tf.tryEnd &&
              ((tf.finallyStart !== null && hasMatchInRange(TX_ROLLBACK_RE, bodyMasked, tf.finallyStart, tf.finallyEnd)) ||
                (tf.catchStart !== null && hasMatchInRange(TX_ROLLBACK_RE, bodyMasked, tf.catchStart, tf.catchEnd))),
          );
          if (!coveredByRollback) {
            const hMeta = tm.kw === 'helper_throw' ? importedThrowers.get(tm.sym) : null;
            bypass = {
              index: tm.index,
              reason:
                tm.kw === 'throw'
                  ? `\`throw\` exits without rolling back active transaction \`${acq.sym}\``
                  : tm.kw === 'helper_throw'
                    ? `\`${tm.sym}()\` (${hMeta.file}:L${hMeta.line}) can throw without rolling back active transaction \`${acq.sym}\``
                    : `unguarded \`await\` rejection bypasses transaction rollback for \`${acq.sym}\``,
            };
            break;
          }
        }
      }

      if (bypass) {
        const acqAbsLine = lineAtOffset(nextText, fn.bodyStart + acq.index);
        const bypassAbsLine = lineAtOffset(nextText, fn.bodyStart + bypass.index);
        const cleanupAbsLine = lineAtOffset(nextText, fn.bodyStart + firstCleanup.index);
        hits.push({
          fnName: fn.fnName,
          kind: 'tx',
          acqSym: acq.sym,
          acqLine: acqAbsLine,
          acqSnippet: (rawLines[acqAbsLine - 1] ?? '').trim().slice(0, 95),
          bypassLine: bypassAbsLine,
          bypassSnippet: (rawLines[bypassAbsLine - 1] ?? '').trim().slice(0, 95),
          bypassReason: bypass.reason,
          releaseLine: cleanupAbsLine,
          releaseSnippet: (rawLines[cleanupAbsLine - 1] ?? '').trim().slice(0, 95),
          collaborator: resolveCollaboratorLockInvariant(editedRel, nextText, acq.sym, filesMap),
        });
      }
    }

    // 2. Scoped resource acquire -> release symmetry
    for (const acq of firstMatches(RES_ACQUIRE_RE, bodyMasked)) {
      const releases = firstMatches(RES_RELEASE_RE, bodyMasked).filter((r) => r.index > acq.index);
      if (releases.length === 0) continue;

      const acqLineEnd = bodyMasked.indexOf('\n', acq.index);
      const scanStart = acqLineEnd >= 0 ? acqLineEnd + 1 : acq.index + acq.sym.length;

      const hasCoveringFinallyRelease = tries.some((tf) => {
        if (tf.finallyStart === null) return false;
        if (!hasMatchInRange(RES_RELEASE_RE, bodyMasked, tf.finallyStart, tf.finallyEnd)) return false;
        if (acq.index >= tf.tryStart && acq.index < tf.tryEnd) return true;
        if (acq.index < tf.keywordIdx) {
          return !/\b(?:return|throw|await)\b/.test(bodyMasked.slice(scanStart, tf.keywordIdx));
        }
        return false;
      });
      if (hasCoveringFinallyRelease) continue;

      const lastRelease = releases[releases.length - 1];
      let bypass = null;

      const exitCandidates = [];
      for (const em of bodyMasked.matchAll(/\b(return|throw|await)\b/g)) {
        exitCandidates.push({ index: em.index, kw: em[1], sym: em[1] });
      }
      if (throwerCallRe) {
        for (const hm of bodyMasked.matchAll(new RegExp(throwerCallRe.source, 'g'))) {
          exitCandidates.push({ index: hm.index, kw: 'helper_throw', sym: hm[1] });
        }
      }
      exitCandidates.sort((a, b) => a.index - b.index);

      for (const em of exitCandidates) {
        if (em.index < scanStart || em.index >= lastRelease.index) continue;
        const blockStart = enclosingBlockStart(bodyMasked, em.index);
        if (hasMatchInRange(RES_RELEASE_RE, bodyMasked, blockStart, em.index) && (em.kw === 'return' || em.kw === 'throw')) {
          continue;
        }

        if (em.kw === 'return') {
          const coveredByFinally = tries.some(
            (tf) =>
              em.index >= tf.tryStart &&
              em.index < (tf.catchEnd ?? tf.tryEnd) &&
              tf.finallyStart !== null &&
              hasMatchInRange(RES_RELEASE_RE, bodyMasked, tf.finallyStart, tf.finallyEnd),
          );
          if (!coveredByFinally) {
            bypass = { index: em.index, reason: `early \`return\` bypasses \`${lastRelease.sym}\` cleanup` };
            break;
          }
        } else {
          const coveredByCatchOrFinally = tries.some(
            (tf) =>
              em.index >= tf.tryStart &&
              em.index < tf.tryEnd &&
              ((tf.finallyStart !== null && hasMatchInRange(RES_RELEASE_RE, bodyMasked, tf.finallyStart, tf.finallyEnd)) ||
                (tf.catchStart !== null && hasMatchInRange(RES_RELEASE_RE, bodyMasked, tf.catchStart, tf.catchEnd))),
          );
          if (!coveredByCatchOrFinally) {
            const hMeta = em.kw === 'helper_throw' ? importedThrowers.get(em.sym) : null;
            bypass = {
              index: em.index,
              reason:
                em.kw === 'throw'
                  ? `\`throw\` bypasses \`${lastRelease.sym}\` cleanup`
                  : em.kw === 'helper_throw'
                    ? `\`${em.sym}()\` (${hMeta.file}:L${hMeta.line}) can throw, bypassing \`${lastRelease.sym}\` cleanup`
                    : `unguarded \`await\` rejection bypasses \`${lastRelease.sym}\` cleanup`,
            };
            break;
          }
        }
      }

      if (bypass) {
        const acqAbsLine = lineAtOffset(nextText, fn.bodyStart + acq.index);
        const bypassAbsLine = lineAtOffset(nextText, fn.bodyStart + bypass.index);
        const releaseAbsLine = lineAtOffset(nextText, fn.bodyStart + lastRelease.index);
        hits.push({
          fnName: fn.fnName,
          kind: 'resource',
          acqSym: acq.sym,
          acqLine: acqAbsLine,
          acqSnippet: (rawLines[acqAbsLine - 1] ?? '').trim().slice(0, 95),
          bypassLine: bypassAbsLine,
          bypassSnippet: (rawLines[bypassAbsLine - 1] ?? '').trim().slice(0, 95),
          bypassReason: bypass.reason,
          releaseLine: releaseAbsLine,
          releaseSnippet: (rawLines[releaseAbsLine - 1] ?? '').trim().slice(0, 95),
          collaborator: resolveCollaboratorLockInvariant(editedRel, nextText, acq.sym, filesMap),
        });
      }
    }
  }

  if (hits.length === 0) return null;

  const h = hits[0];
  const linesOut = [
    `[modulator: acquire-release-exit-leak] Unguarded exit after resource acquisition in '${editedRel}' (\`${h.fnName}\`):`,
    `- Acquired at ${editedRel}:L${h.acqLine}: \`${h.acqSnippet}\``,
    `- Bypassing exit at ${editedRel}:L${h.bypassLine}: \`${h.bypassSnippet}\` (${h.bypassReason})`,
    `- Unguarded cleanup at ${editedRel}:L${h.releaseLine}: \`${h.releaseSnippet}\` (outside \`finally\`/\`catch\`)`,
  ];
  if (h.collaborator) {
    linesOut.push(`- Collaborator lock invariant at ${h.collaborator.file}:L${h.collaborator.line}: \`${h.collaborator.snippet}\``);
  }
  linesOut.push(
    h.kind === 'tx'
      ? `Wrap post-\`${h.acqSym}\` logic so every early \`return\`, \`throw\`, and \`await\` rolls back uncommitted transactions (via \`try/catch\` or \`try/finally\`) before exiting.`
      : `Wrap post-\`${h.acqSym}\` logic in \`try { ... } finally { ... }\` so every early \`return\`, \`throw\`, and \`await\` releases the resource.`,
  );

  return {
    key: `${editedRel}::${h.fnName}::${h.acqSym}`,
    text: linesOut.join('\n'),
  };
}
