// $0-LLM (<2ms) Codd Relational Schema-Query Coupling Post-Edit Guard.
// Diffs CREATE TABLE / ALTER TABLE definitions between prevEditContent and nextText,
// resolves SQL table literals and 1-hop `${TABLES.<KEY>}` constant maps across untouched
// workspace modules, and surfaces unupdated INSERT writers, stale SQL column queries,
// and 2-hop SELECT * -> row.<removedCol> projections.

import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, posix, relative, resolve } from 'node:path';
import { isTestFilePath } from '../../habit-guards.mjs';

const SCAN_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx', '.sql',
  '.py', '.go', '.rs', '.ex', '.exs', '.java', '.kt', '.kts', '.cs', '.php', '.lua', '.sh', '.bash', '.zsh', '.ps1', '.psm1',
  '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.hxx',
]);
const SOURCE_EXT_RE = /\.[cm]?[jt]sx?$/i;
const TEST_PATH_RE = /(?:^|\/)(?:test|tests|__tests__|fixtures?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const MIGRATION_PATH_RE = /(?:^|\/)(?:migrations|migrate)\//;
const SQL_TEXT_RE = /\b(?:INSERT\s+INTO|SELECT|UPDATE|FROM|JOIN|CREATE\s+TABLE)\b/i;
const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '_build',
  'deps',
  'dist',
  'build',
  'out',
  'target',
  '.next',
  '.nuxt',
  '.cache',
  'vendor',
  'coverage',
  'tmp',
]);
const MAX_SCAN_FILES = 320;
const MAX_SCAN_OPENS = 2000;
const MAX_SCAN_BYTES = 160 * 1024;
// Another table can have a column of the same name, and names such as `email` are everyday words,
// so SQL that uses the changed table must be nearby.
const TABLE_NEAR_LINES = 8;

// Test files (including fixtures and per-language conventions such as _test.go) are never targets.
function isTestPath(p) {
  return TEST_PATH_RE.test(p) || isTestFilePath(p);
}

// JS/TS and .sql files are always collected: JS files without SQL still feed import and constant parsing.
function isSourceOrSqlPath(p) {
  return SOURCE_EXT_RE.test(p) || /\.sql$/i.test(p);
}

// Lines that are comments in the languages in SCAN_EXTS. `#{` and `#[` are interpolation and attributes.
function isCommentLine(trimmedLine) {
  return /^(?:\/\/|--|\/\*|\*|#(?![{[]))/.test(trimmedLine);
}

// Keep line breaks so findings still point to the original source lines.
function stripScriptLineComments(text, ext) {
  if (ext === '.lua') return text.replace(/^[^\S\r\n]*--[^\r\n]*/gm, '');
  if (ext === '.ps1' || ext === '.psm1') return text.replace(/^[^\S\r\n]*#[^\r\n]*/gm, '');
  return text;
}

function normalizePosix(p) {
  return posix.normalize(String(p ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, ''));
}

function stripSqlComments(sql) {
  return String(sql ?? '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/--[^\n]*/g, '');
}

function splitTopLevelCommas(body) {
  const parts = [];
  let cur = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i];
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    if (c === '(') {
      depth += 1;
      cur += c;
    } else if (c === ')') {
      depth = Math.max(0, depth - 1);
      cur += c;
    } else if (c === ',' && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
    } else {
      cur += c;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function parseColumnClause(clause) {
  const trimmed = clause.trim();
  if (!trimmed) return null;
  if (/^(?:PRIMARY\s+KEY|FOREIGN\s+KEY|UNIQUE\b|CHECK\b|CONSTRAINT\b)/i.test(trimmed)) {
    return { isTableConstraint: true, raw: trimmed };
  }
  const m = /^["'`]?([A-Za-z_][\w]*)["'`]?\s+([\s\S]+)$/.exec(trimmed);
  if (!m) return null;
  const colName = m[1].toLowerCase();
  const rest = m[2].trim();
  const notNull = /\bNOT\s+NULL\b/i.test(rest);
  const hasDefault = /\bDEFAULT\b/i.test(rest);
  const isPrimaryKey = /\bPRIMARY\s+KEY\b/i.test(rest);
  const checkMatch = /\bCHECK\s*\(([\s\S]+)\)/i.exec(rest);
  return {
    isTableConstraint: false,
    name: colName,
    raw: rest.replace(/\s+/g, ' '),
    notNull,
    hasDefault,
    isPrimaryKey,
    checkExpr: checkMatch ? checkMatch[1].replace(/\s+/g, ' ').trim() : null,
  };
}

export function parseSqlTables(rawText) {
  const clean = stripSqlComments(rawText);
  const tables = new Map();

  const headerRe = /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["'`]?([A-Za-z_][\w]*)["'`]?\s*\(/gi;
  let m;
  while ((m = headerRe.exec(clean)) !== null) {
    const tableName = m[1].toLowerCase();
    const openIdx = m.index + m[0].length - 1;
    let depth = 0;
    let quote = null;
    let closeIdx = -1;
    for (let i = openIdx; i < clean.length; i += 1) {
      const c = clean[i];
      if (quote) {
        if (c === quote) quote = null;
        continue;
      }
      if (c === "'" || c === '"') {
        quote = c;
        continue;
      }
      if (c === '(') depth += 1;
      else if (c === ')') {
        depth -= 1;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      }
    }
    if (closeIdx < 0) continue;
    const body = clean.slice(openIdx + 1, closeIdx);
    const columns = new Map();
    const tableChecks = [];
    for (const part of splitTopLevelCommas(body)) {
      const parsed = parseColumnClause(part);
      if (!parsed) continue;
      if (parsed.isTableConstraint) {
        if (/\bCHECK\s*\(/i.test(parsed.raw)) {
          tableChecks.push(parsed.raw.replace(/\s+/g, ' ').trim());
        }
      } else {
        columns.set(parsed.name, parsed);
      }
    }
    tables.set(tableName, { name: tableName, columns, tableChecks });
  }

  const alterRe = /\bALTER\s+TABLE\s+["'`]?([A-Za-z_][\w]*)["'`]?\s+([^;`"\n]+)/gi;
  let am;
  while ((am = alterRe.exec(clean)) !== null) {
    const tName = am[1].toLowerCase();
    const action = am[2].trim();
    if (!tables.has(tName)) {
      tables.set(tName, { name: tName, columns: new Map(), tableChecks: [] });
    }
    const tbl = tables.get(tName);
    const addM = /^ADD\s+(?:COLUMN\s+)?([\s\S]+)$/i.exec(action);
    if (addM) {
      const parsed = parseColumnClause(addM[1]);
      if (parsed && !parsed.isTableConstraint) tbl.columns.set(parsed.name, parsed);
      continue;
    }
    const renM = /^RENAME\s+(?:COLUMN\s+)?["'`]?([A-Za-z_][\w]*)["'`]?\s+TO\s+["'`]?([A-Za-z_][\w]*)["'`]?/i.exec(
      action,
    );
    if (renM) {
      const oldCol = renM[1].toLowerCase();
      const newCol = renM[2].toLowerCase();
      const prev = tbl.columns.get(oldCol);
      tbl.columns.delete(oldCol);
      tbl.columns.set(
        newCol,
        prev
          ? { ...prev, name: newCol }
          : { isTableConstraint: false, name: newCol, raw: 'TEXT', notNull: false, hasDefault: false, isPrimaryKey: false, checkExpr: null },
      );
      continue;
    }
    const dropM = /^DROP\s+(?:COLUMN\s+)?["'`]?([A-Za-z_][\w]*)["'`]?/i.exec(action);
    if (dropM) {
      tbl.columns.delete(dropM[1].toLowerCase());
    }
  }

  return tables;
}

export function diffSqlSchemaTables(prevText, nextText) {
  if (!/\b(?:CREATE|ALTER)\s+TABLE\b/i.test(`${prevText ?? ''}\n${nextText ?? ''}`)) {
    return [];
  }
  const prevTables = parseSqlTables(prevText);
  const nextTables = parseSqlTables(nextText);
  const diffs = [];

  for (const [tableName, nextTbl] of nextTables.entries()) {
    const prevTbl = prevTables.get(tableName);
    if (!prevTbl) continue;

    const addedRequiredCols = [];
    const removedCols = [];
    const tightenedCheckCols = [];

    for (const [colName, nextCol] of nextTbl.columns.entries()) {
      const prevCol = prevTbl.columns.get(colName);
      const isRequiredNoDefault = nextCol.notNull && !nextCol.hasDefault && !nextCol.isPrimaryKey;
      if (!prevCol) {
        if (isRequiredNoDefault) addedRequiredCols.push(colName);
      } else {
        const wasRequiredNoDefault = prevCol.notNull && !prevCol.hasDefault && !prevCol.isPrimaryKey;
        if (isRequiredNoDefault && !wasRequiredNoDefault) {
          addedRequiredCols.push(colName);
        }
        if (nextCol.checkExpr && nextCol.checkExpr !== prevCol.checkExpr) {
          tightenedCheckCols.push(colName);
        }
      }
    }

    for (const colName of prevTbl.columns.keys()) {
      if (!nextTbl.columns.has(colName)) {
        removedCols.push(colName);
      }
    }

    const tableChecksChanged =
      JSON.stringify(prevTbl.tableChecks) !== JSON.stringify(nextTbl.tableChecks) &&
      nextTbl.tableChecks.length > 0;

    if (
      addedRequiredCols.length > 0 ||
      removedCols.length > 0 ||
      tightenedCheckCols.length > 0 ||
      tableChecksChanged
    ) {
      diffs.push({
        table: tableName,
        addedRequiredCols,
        removedCols,
        tightenedCheckCols,
        tableChecksChanged,
        diffKey: `${tableName}:+${addedRequiredCols.join(',')}:-${removedCols.join(',')}:chk=${tightenedCheckCols.join(',')}/${tableChecksChanged}`,
      });
    }
  }

  return diffs;
}

function collectWorkspaceSqlAndJsFiles(cwd) {
  const files = new Map();
  const stack = [''];
  let opened = 0;
  while (stack.length > 0 && files.size < MAX_SCAN_FILES && opened < MAX_SCAN_OPENS) {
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
      const ext = extname(ent.name).toLowerCase();
      if (!ent.isFile() || !SCAN_EXTS.has(ext) || isTestPath(rel)) {
        continue;
      }
      if (opened >= MAX_SCAN_OPENS) break;
      const abs = join(cwd, rel);
      try {
        const st = lstatSync(abs);
        if (st.size > MAX_SCAN_BYTES) continue;
        opened += 1;
        const rawText = readFileSync(abs, 'utf8');
        if (rawText.includes('\u0000')) continue;
        const text = stripScriptLineComments(rawText, ext);
        // Non-JS files without SQL are read but not kept, so they do not use the file budget.
        if (isSourceOrSqlPath(rel) || SQL_TEXT_RE.test(text)) files.set(rel, text);
      } catch {
        continue;
      }
      if (files.size >= MAX_SCAN_FILES) break;
    }
  }
  return files;
}

function extractRelativeImports(fromFile, source) {
  const code = String(source ?? '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  const targets = [];
  for (const m of code.matchAll(
    /(?:^|\n)[ \t]*(?:import|export)[ \t]+(?:[\s\S]*?[ \t]+from[ \t]+)?['"](\.[^'"]+)['"]/g,
  )) {
    targets.push(normalizePosix(posix.join(posix.dirname(fromFile), m[1].trim())));
  }
  return targets;
}

function lineNumberAt(text, index) {
  return String(text ?? '').slice(0, Math.max(0, index)).split('\n').length;
}

function findRemovedColumnProjection(source, colName, tableName) {
  // `table.column` is SQL text, not a row read.
  const paramNames = new Set([tableName, 'input', 'req', 'request', 'params', 'options', 'opts', 'payload']);
  for (const pm of String(source ?? '').matchAll(/\bfunction\s+[A-Za-z_$][\w$]*\s*\(([^)]*)\)/g)) {
    for (const p of pm[1].split(',').map((s) => s.trim().split(/\s*=/)[0].trim())) {
      if (/^[A-Za-z_$][\w$]*$/.test(p)) paramNames.add(p);
    }
  }
  const lines = String(source ?? '').split('\n');
  const dotRe = new RegExp(`\\b([A-Za-z_$][\\w$]*)\\s*\\.\\s*${colName}\\b`);
  const destructureRe = new RegExp(`\\{[^}\\n]*\\b${colName}\\b[^}\\n]*\\}\\s*=\\s*([A-Za-z_$][\\w$]*)`);
  const bracketRe = new RegExp(`\\b([A-Za-z_$][\\w$]*)\\s*\\[\\s*['"\`]${colName}['"\`]\\s*\\]`);
  for (let i = 0; i < lines.length; i += 1) {
    const ln = lines[i].trim();
    if (!ln || isCommentLine(ln)) continue;
    const dm = dotRe.exec(ln);
    if (dm && !paramNames.has(dm[1])) return { line: i + 1, snippet: ln.slice(0, 90) };
    const dsm = destructureRe.exec(ln);
    if (dsm && !paramNames.has(dsm[1])) return { line: i + 1, snippet: ln.slice(0, 90) };
    const bm = bracketRe.exec(ln);
    if (bm && !paramNames.has(bm[1])) return { line: i + 1, snippet: ln.slice(0, 90) };
  }
  return null;
}

function collectWorkspaceStringConstants(filesMap) {
  const constMap = new Map();
  for (const [p, src] of filesMap.entries()) {
    if (!SOURCE_EXT_RE.test(p) || isTestPath(p)) continue;
    for (const m of src.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*['"]([A-Za-z_][\w]*)['"]/g)) {
      constMap.set(m[1], m[2].toLowerCase());
    }
    for (const om of src.matchAll(
      /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:Object\.freeze\s*\(\s*)?\{([\s\S]*?)\}/g,
    )) {
      const objName = om[1];
      const body = om[2];
      for (const kv of body.matchAll(/([A-Za-z_$][\w$]*)\s*:\s*['"]([A-Za-z_][\w]*)['"]/g)) {
        constMap.set(`${objName}.${kv[1]}`, kv[2].toLowerCase());
      }
    }
  }
  return constMap;
}

function resolveInterpolatedTableNames(source, constMap) {
  if (!source.includes('${')) return source;
  return source.replace(/\$\{\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s*\}/g, (full, expr) =>
    constMap.has(expr) ? constMap.get(expr) : full,
  );
}

export function buildSchemaQueryCouplingNote(cwd, rawEditedPath, prevText, nextText) {
  if (!cwd || !rawEditedPath || typeof prevText !== 'string' || typeof nextText !== 'string') {
    return null;
  }
  // Fast <0.01ms exit for all non-DDL edits
  const tableDiffs = diffSqlSchemaTables(prevText, nextText);
  if (tableDiffs.length === 0) return null;

  const rootAbs = resolve(cwd);
  const editedAbs = resolve(rootAbs, rawEditedPath);
  const editedRel = normalizePosix(relative(rootAbs, editedAbs));
  if (!editedRel || editedRel.startsWith('..') || isTestPath(editedRel)) {
    return null;
  }

  const filesMap = collectWorkspaceSqlAndJsFiles(rootAbs);
  filesMap.set(editedRel, nextText);

  const constMap = collectWorkspaceStringConstants(filesMap);
  const importersOf = new Map();
  for (const [p, src] of filesMap.entries()) {
    if (!SOURCE_EXT_RE.test(p) || isTestPath(p)) continue;
    for (const target of extractRelativeImports(p, src)) {
      const resolved =
        filesMap.has(target)
          ? target
          : ['.mjs', '.js', '.ts', '.tsx', '.cjs'].map((ext) => `${target}${ext}`).find((c) => filesMap.has(c)) ??
            null;
      if (!resolved) continue;
      if (!importersOf.has(resolved)) importersOf.set(resolved, []);
      importersOf.get(resolved).push(p);
    }
  }

  const findings = [];
  const diffKeys = [];

  for (const d of tableDiffs) {
    diffKeys.push(d.diffKey);
    const tbl = d.table;
    const insertRe = new RegExp(
      `\\bINSERT\\s+(?:OR\\s+\\w+\\s+)?INTO\\s+["'\`]?${tbl}["'\`]?\\s*(?:\\(([\\s\\S]*?)\\))?\\s*(?:VALUES|SELECT)\\b`,
      'gi',
    );
    const selectStarRe = new RegExp(
      `\\bSELECT\\s+(?:[A-Za-z_]\\w*\\.\\*|\\*)\\s+FROM\\s+["'\`]?${tbl}["'\`]?\\b`,
      'gi',
    );
    const touchesTableSqlRe = new RegExp(`\\b(?:FROM|JOIN|UPDATE)\\s+["'\`]?${tbl}["'\`]?\\b`, 'i');

    const tableNameRe = new RegExp(`\\b${tbl}\\b`, 'i');
    // Also matches query builders such as From("t"), but not a Python `from t import`.
    const tableUseRe = new RegExp(`\\b(?:FROM|JOIN|UPDATE|INTO)[\\s("'\`]+${tbl}\\b(?!\\s+import\\b)|\\b${tbl}\\.\\w`, 'i');

    for (const [p, rawSrc] of [...filesMap.entries()].sort()) {
      // Migrations are history: their INSERTs and columns were correct when they ran, so they are never warning targets.
      if (p === editedRel || isTestPath(p) || MIGRATION_PATH_RE.test(p)) continue;
      const src = resolveInterpolatedTableNames(rawSrc, constMap);
      if (!tableNameRe.test(src)) continue;

      let im;
      insertRe.lastIndex = 0;
      while ((im = insertRe.exec(src)) !== null) {
        const line = lineNumberAt(src, im.index);
        const rawColList = im[1];
        if (typeof rawColList === 'string') {
          const cols = rawColList
            .split(',')
            .map((c) => c.trim().replace(/^["'`]|["'`]$/g, '').toLowerCase())
            .filter(Boolean);
          const colSet = new Set(cols);
          const missingReq = d.addedRequiredCols.filter((c) => !colSet.has(c));
          const staleRemoved = d.removedCols.filter((c) => colSet.has(c));
          if (missingReq.length > 0) {
            findings.push(
              `- [Unupdated INSERT Writer] ${p}:L${line}: \`INSERT INTO ${tbl} (${cols.join(', ')})\` omits required NOT NULL column(s) [${missingReq.join(', ')}]`,
            );
          }
          if (staleRemoved.length > 0) {
            findings.push(
              `- [Stale INSERT Column] ${p}:L${line}: \`INSERT INTO ${tbl} (${cols.join(', ')})\` writes removed column(s) [${staleRemoved.join(', ')}]`,
            );
          }
          if (
            missingReq.length === 0 &&
            staleRemoved.length === 0 &&
            (d.tightenedCheckCols.length > 0 || d.tableChecksChanged)
          ) {
            findings.push(
              `- [CHECK-Coupled INSERT Writer] ${p}:L${line}: verify \`INSERT INTO ${tbl}\` values satisfy updated CHECK constraint`,
            );
          }
        } else if (d.addedRequiredCols.length > 0 || d.removedCols.length > 0) {
          findings.push(
            `- [Positional INSERT Writer] ${p}:L${line}: positional \`INSERT INTO ${tbl} VALUES (...)\` affected by schema column change`,
          );
        }
      }

      if (d.removedCols.length > 0 && touchesTableSqlRe.test(src)) {
        const lines = src.split('\n');
        for (const oldCol of d.removedCols) {
          const wordRe = new RegExp(`\\b${oldCol}\\b`, 'i');
          for (let i = 0; i < lines.length; i += 1) {
            const ln = lines[i].trim();
            if (!ln || isCommentLine(ln)) continue;
            if (/^\s*INSERT\s+/i.test(ln)) continue;
            const near = () => lines.slice(Math.max(0, i - TABLE_NEAR_LINES), i + TABLE_NEAR_LINES + 1).join('\n');
            if (wordRe.test(ln) && tableUseRe.test(near())) {
              findings.push(
                `- [Stale SQL Query/Projection] ${p}:L${i + 1}: \`${ln.slice(0, 85)}\` still references removed column \`${oldCol}\``,
              );
              break;
            }
          }
        }
      }

      if (d.removedCols.length > 0) {
        selectStarRe.lastIndex = 0;
        const sm = selectStarRe.exec(src);
        if (sm) {
          const qLine = lineNumberAt(src, sm.index);
          const candidateConsumers = [p, ...(importersOf.get(p) ?? [])];
          for (const oldCol of d.removedCols) {
            for (const consumerFile of candidateConsumers) {
              if (MIGRATION_PATH_RE.test(consumerFile)) continue;
              const proj = findRemovedColumnProjection(filesMap.get(consumerFile) ?? '', oldCol, tbl);
              if (proj) {
                const hopDesc =
                  consumerFile === p
                    ? `${p}:L${proj.line}`
                    : `${p}:L${qLine} (\`SELECT * FROM ${tbl}\`) -> ${consumerFile}:L${proj.line}`;
                findings.push(
                  `- [SELECT * Downstream Projection] ${hopDesc}: \`${proj.snippet}\` reads removed column \`.${oldCol}\` (undefined)`,
                );
              }
            }
          }
        }
      }
    }
  }

  const uniqueFindings = [...new Set(findings)].slice(0, 6);
  if (uniqueFindings.length === 0) return null;

  return {
    key: `${editedRel}::${diffKeys.join('|')}`,
    text: [
      `[modulator: schema-query-coupling] Schema edit on '${editedRel}' leaves coupled workspace SQL writers/readers out of sync:`,
      ...uniqueFindings,
      'Inspect and update coupled writers/queries/projectors before finishing.',
    ].join('\n'),
  };
}
