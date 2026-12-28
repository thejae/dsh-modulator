// $0-LLM (<2ms) Fielding URI-Template HTTP Route-to-Consumer Contract Guard.
// Detects server HTTP route contract changes (status codes, response body fields/envelopes,
// required req.query/req.body fields, structured error objects) and surfaces unadapted
// decoupled HTTP callers (SDKs, BFF loaders, fetch/client modules) matched via normalized
// URI templates even when zero ESM import edges exist between server and client.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix, relative, resolve } from 'node:path';

const SOURCE_EXT_RE = /\.[cm]?[jt]sx?$/i;
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|fixtures?)\/|\.(?:test|spec|unit)\.[A-Za-z0-9]+$/i;
const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.turbo',
  '.cache',
  'tmp',
]);
const MAX_SCAN_FILES = 400;
const MAX_FILE_BYTES = 128 * 1024;
const MAX_CONSUMERS = 4;

export function normalizeUriPathTemplate(rawUrlOrPath) {
  let s = String(rawUrlOrPath ?? '').trim();
  if (!s) return null;
  s = s.replace(/^\$\{[^}]+\}/, '').replace(/^https?:\/\/[^/]+/i, '');
  const qIdx = s.indexOf('?');
  if (qIdx !== -1) s = s.slice(0, qIdx);
  if (!s.startsWith('/')) return null;

  const segs = s
    .split('/')
    .filter(Boolean)
    .map((seg) => {
      if (
        seg.startsWith(':') ||
        /^\{[^}]+\}$/.test(seg) ||
        /^\$\{[^}]+\}$/.test(seg) ||
        seg === '([^/]+)' ||
        seg.includes('${')
      ) {
        return '*';
      }
      return seg;
    });

  return segs.length > 0 ? '/' + segs.join('/') : null;
}

export function extractServerRoutes(source) {
  const routes = [];
  const text = String(source ?? '');

  // Pattern 1: { method: "GET", path: "/v1/..." }
  for (const m of text.matchAll(/method\s*:\s*["']([A-Z]+)["']\s*,\s*path\s*:\s*["']([^"']+)["']/g)) {
    const norm = normalizeUriPathTemplate(m[2]);
    if (norm) routes.push({ method: m[1].toUpperCase(), rawPath: m[2], normalizedPath: norm });
  }

  // Pattern 2: router/app/server/fastify/hono.<verb>("/v1/...", ...)
  for (const m of text.matchAll(/\b(?:router|app|server|fastify|hono)\.(get|post|put|patch|delete)\s*\(\s*["']([^"']+)["']/gi)) {
    const norm = normalizeUriPathTemplate(m[2]);
    if (norm) routes.push({ method: m[1].toUpperCase(), rawPath: m[2], normalizedPath: norm });
  }

  const dedup = new Map();
  for (const r of routes) dedup.set(`${r.method} ${r.normalizedPath}`, r);
  return [...dedup.values()];
}

export function extractClientHttpCalls(source) {
  const calls = [];
  const lines = String(source ?? '').split('\n');
  lines.forEach((line, idx) => {
    // 1. httpRequest("METHOD", `...` | "...")
    let m = /\bhttpRequest\s*\(\s*["']([A-Z]+)["']\s*,\s*(?:`([^`]+)`|["']([^"']+)["'])/.exec(line);
    if (m) {
      const rawUrl = m[2] ?? m[3];
      const norm = normalizeUriPathTemplate(rawUrl);
      const qPart = rawUrl.includes('?') ? rawUrl.slice(rawUrl.indexOf('?') + 1) : '';
      if (norm) {
        calls.push({ method: m[1].toUpperCase(), rawUrl, normalizedPath: norm, queryRaw: qPart, lineNumber: idx + 1 });
      }
      return;
    }

    // 2. (apiClient|client|http|axios|ky|got).<verb>(`...` | "...")
    m = /\b(?:apiClient|client|httpClient|http|axios|ky|got)\.(get|post|put|patch|delete)\s*\(\s*(?:`([^`]+)`|["']([^"']+)["'])/i.exec(line);
    if (m) {
      const rawUrl = m[2] ?? m[3];
      const norm = normalizeUriPathTemplate(rawUrl);
      const qPart = rawUrl.includes('?') ? rawUrl.slice(rawUrl.indexOf('?') + 1) : '';
      if (norm) {
        calls.push({ method: m[1].toUpperCase(), rawUrl, normalizedPath: norm, queryRaw: qPart, lineNumber: idx + 1 });
      }
      return;
    }

    // 3. fetch(`...` | "...", { method: "..." })
    m = /\bfetch\s*\(\s*(?:`([^`]+)`|["']([^"']+)["'])/.exec(line);
    if (m) {
      const rawUrl = m[1] ?? m[2];
      const norm = normalizeUriPathTemplate(rawUrl);
      if (norm) {
        const windowText = lines.slice(idx, Math.min(lines.length, idx + 4)).join(' ');
        const mm = /\bmethod\s*:\s*["']([A-Za-z]+)["']/.exec(windowText);
        const method = (mm ? mm[1] : 'GET').toUpperCase();
        const qPart = rawUrl.includes('?') ? rawUrl.slice(rawUrl.indexOf('?') + 1) : '';
        calls.push({ method, rawUrl, normalizedPath: norm, queryRaw: qPart, lineNumber: idx + 1 });
      }
    }
  });
  return calls;
}

function extractBodyObjectKeys(source) {
  const keys = new Set();
  const text = String(source ?? '');
  for (const m of text.matchAll(/(?:\bbody\s*:\s*|\.(?:json|send)\s*\(\s*)\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g)) {
    const inner = m[1];
    const stripped = inner.replace(/:\s*\{[^{}]*\}/g, ': null');
    for (const part of stripped.split(',')) {
      const km = part.trim().match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::|$)/);
      if (km) keys.add(km[1]);
    }
  }
  return keys;
}

function extractSuccessStatuses(source) {
  const statuses = new Set();
  const text = String(source ?? '');
  for (const m of text.matchAll(/\bstatus\s*:\s*(2\d\d)\b|\.(?:status|code)\s*\(\s*(2\d\d)\s*\)/g)) {
    statuses.add(Number(m[1] ?? m[2]));
  }
  return [...statuses].sort((a, b) => a - b);
}

function extractReqAccessKeys(source, kind) {
  const keys = new Set();
  const re = new RegExp(`\\breq\\.${kind}(?:\\?\\.|\\.)([A-Za-z_$][A-Za-z0-9_$]*)`, 'g');
  for (const m of String(source ?? '').matchAll(re)) {
    keys.add(m[1]);
  }
  return keys;
}

function hasStructuredErrorObject(source) {
  return /\berror\s*:\s*\{\s*code\s*:/.test(String(source ?? ''));
}

export function detectHttpRouteContractDelta(beforeSrc, afterSrc) {
  const routes = extractServerRoutes(afterSrc);
  if (routes.length === 0) return null;

  const beforeKeys = extractBodyObjectKeys(beforeSrc);
  const afterKeys = extractBodyObjectKeys(afterSrc);
  const removedBodyKeys = [...beforeKeys].filter((k) => !afterKeys.has(k));
  const addedBodyKeys = [...afterKeys].filter((k) => !beforeKeys.has(k));

  const beforeStatuses = extractSuccessStatuses(beforeSrc);
  const afterStatuses = extractSuccessStatuses(afterSrc);
  const oldStatus = beforeStatuses.find((s) => !afterStatuses.includes(s)) ?? null;
  const newStatus = afterStatuses.find((s) => !beforeStatuses.includes(s)) ?? null;

  const beforeQuery = extractReqAccessKeys(beforeSrc, 'query');
  const afterQuery = extractReqAccessKeys(afterSrc, 'query');
  const addedQueryKeys = [...afterQuery].filter((k) => !beforeQuery.has(k));

  const beforeReqBody = extractReqAccessKeys(beforeSrc, 'body');
  const afterReqBody = extractReqAccessKeys(afterSrc, 'body');
  const addedReqBodyKeys = [...afterReqBody].filter((k) => !beforeReqBody.has(k));

  const structuredErrorAdded = !hasStructuredErrorObject(beforeSrc) && hasStructuredErrorObject(afterSrc);

  const hasDelta =
    removedBodyKeys.length > 0 ||
    addedBodyKeys.length > 0 ||
    (oldStatus !== null && newStatus !== null) ||
    addedQueryKeys.length > 0 ||
    addedReqBodyKeys.length > 0 ||
    structuredErrorAdded;

  if (!hasDelta) return null;

  return {
    routes,
    removedBodyKeys,
    addedBodyKeys,
    oldStatus,
    newStatus,
    addedQueryKeys,
    addedReqBodyKeys,
    structuredErrorAdded,
  };
}

function consumerNeedsMigration(consumerSrc, call, delta) {
  const reasons = [];
  for (const rk of delta.removedBodyKeys) {
    const directBodyPropRe = new RegExp(
      `\\.body(?:\\?\\.|\\.)${rk}\\b|\\{[^{}]*\\b${rk}\\b[^{}]*\\}\\s*=\\s*[A-Za-z0-9_$]+\\.body\\b`,
    );
    if (directBodyPropRe.test(consumerSrc)) {
      reasons.push(`projects old field '.body.${rk}'`);
    }
  }
  if (delta.oldStatus !== null && delta.newStatus !== null) {
    if (new RegExp(`\\.status\\s*(?:===|!==)\\s*${delta.oldStatus}\\b`).test(consumerSrc)) {
      reasons.push(`checks old HTTP status ${delta.oldStatus} (now ${delta.newStatus})`);
    }
  }
  for (const qk of delta.addedQueryKeys) {
    if (!new RegExp(`\\b${qk}=`).test(call.queryRaw) && !consumerSrc.includes(`${qk}=`)) {
      reasons.push(`omits required query parameter '${qk}'`);
    }
  }
  for (const bk of delta.addedReqBodyKeys) {
    if (!new RegExp(`\\b${bk}\\b`).test(consumerSrc)) {
      reasons.push(`omits required request body field '${bk}'`);
    }
  }
  if (delta.structuredErrorAdded) {
    if (/\.error\.(?:toUpperCase|toLowerCase|slice|includes|startsWith)\b|typeof\s+[^=]+\.error\s*===\s*["']string["']/.test(consumerSrc)) {
      reasons.push(`treats 'body.error' as plain string instead of '{ code, message }'`);
    }
  }
  for (const ak of delta.addedBodyKeys) {
    if ((ak === 'data' || ak === 'payload' || ak === 'result') && !new RegExp(`\\.body(?:\\?\\.|\\.)${ak}\\b`).test(consumerSrc)) {
      reasons.push(`has not unwrapped new '.body.${ak}' response envelope`);
    }
  }
  return reasons;
}

function collectWorkspaceJsFiles(rootDir) {
  const files = [];
  const walk = (absDir, relDir, depth) => {
    if (depth > 8 || files.length >= MAX_SCAN_FILES) return;
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (files.length >= MAX_SCAN_FILES) break;
      if (ent.name.startsWith('.') && ent.name !== '.env') continue;
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        walk(join(absDir, ent.name), rel, depth + 1);
      } else if (ent.isFile() && SOURCE_EXT_RE.test(ent.name) && !TEST_FILE_RE.test(rel)) {
        files.push(rel);
      }
    }
  };
  walk(rootDir, '', 0);
  return files;
}

export function buildHttpRouteContractNote(cwd, rawEditedPath, beforeSrc, afterSrc) {
  if (!cwd || !rawEditedPath || typeof beforeSrc !== 'string' || typeof afterSrc !== 'string') return null;
  const rootAbs = resolve(cwd);
  const editedAbs = resolve(rootAbs, rawEditedPath);
  const editedRel = posix.normalize(relative(rootAbs, editedAbs).replace(/\\/g, '/'));
  if (!editedRel || editedRel.startsWith('..') || !SOURCE_EXT_RE.test(editedRel) || TEST_FILE_RE.test(editedRel)) {
    return null;
  }

  const delta = detectHttpRouteContractDelta(beforeSrc, afterSrc);
  if (!delta) return null;

  const routeKeys = new Set(delta.routes.map((r) => `${r.method} ${r.normalizedPath}`));
  const files = collectWorkspaceJsFiles(rootAbs);
  const affectedConsumers = [];

  for (const fp of files) {
    if (fp === editedRel) continue;
    const abs = join(rootAbs, fp);
    let src;
    try {
      const st = statSync(abs);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
      src = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    // Skip files that only define server routes rather than calling HTTP endpoints.
    const calls = extractClientHttpCalls(src);
    if (calls.length === 0) continue;

    for (const c of calls) {
      if (!routeKeys.has(`${c.method} ${c.normalizedPath}`)) continue;
      const reasons = consumerNeedsMigration(src, c, delta);
      if (reasons.length === 0) continue;

      const lines = src.split('\n');
      const start = Math.max(0, c.lineNumber - 1);
      const end = Math.min(lines.length, c.lineNumber + 4);
      const snippet = [];
      for (let ln = start; ln < end; ln++) {
        if (lines[ln].trim()) snippet.push(`    L${ln + 1}: ${lines[ln].trim().slice(0, 140)}`);
      }
      affectedConsumers.push({
        file: fp,
        line: c.lineNumber,
        reasons,
        snippet: snippet.slice(0, 4),
      });
      if (affectedConsumers.length >= MAX_CONSUMERS) break;
    }
    if (affectedConsumers.length >= MAX_CONSUMERS) break;
  }

  if (affectedConsumers.length === 0) return null;

  const routeSig = delta.routes.map((r) => `${r.method} ${r.normalizedPath}`).join(', ');
  const lines = [
    `[HTTP route consumer guard — ${routeSig}]`,
    `Unadapted decoupled HTTP consumers matching normalized URI template:`,
  ];
  for (const c of affectedConsumers) {
    lines.push(`  - ${c.file}:${c.line} (${c.reasons.join('; ')}):`);
    lines.push(...c.snippet);
  }
  return {
    key: `${editedRel}::${routeSig}`,
    text: lines.join('\n'),
  };
}
