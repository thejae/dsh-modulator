// Deterministic $0-LLM Turn-1 Lynch directory-district & Freeman static
// in-degree hub-centrality topology summary for multi-file repositories.

import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { extname, join, posix } from 'node:path';
import { isTestFilePath } from '../habit-guards.mjs';

const SKIP_DIRS = new Set([
  '.git', 'node_modules', '_build', 'deps', 'dist', 'build', 'target',
  '.next', '.nuxt', '.cache', 'vendor', 'coverage', 'tmp', '.elixir_ls',
  '__pycache__', '.venv', 'venv',
]);
const SOURCE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.jsx', '.ex', '.py',
  '.go', '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.hxx',
  '.java', '.kt', '.rs', '.php', '.lua', '.sh', '.bash', '.ps1', '.psm1', '.scss',
]);
const MANIFESTS = new Set(['go.mod', 'Cargo.toml', 'composer.json']);
const MAX_SCAN_FILES = 360;
const MAX_SCAN_BYTES = 160 * 1024;
// These imports sit at the top, so a larger file of theirs still counts them from its head.
const RE_HEAD_ONLY = /\.(?:go|c|h|cc|cpp|cxx|hpp|hh|hxx|java|kt)$/i;
const MAX_HEAD_BYTES = 16 * 1024;
const MAX_SCAN_DIRS = 400;
// Java and Kotlin packages nest deeply with few files each, so their source roots have a limit of their own.
const RE_JVM_ROOT = /(?:^|\/)src\/[^/]+\/(?:java|kotlin)(?:\/|$)/;
const MAX_JVM_DIRS = 2500;
const MAX_NAMES_CHARS = 48; // Long names must not push other hubs past the byte limit.

// The match starts at the quote, which is rare, and looks behind for the statement that owns it.
// Line prefixes use [^\S\n]: \s would cross newlines and rescan every run of blank lines.
const RE_JS_REL_IMPORT =
  /['"](?=\.)(?<=(?:^[^\S\n]*import\s+(?:[^'"]+\sfrom\s+)?|^[^\S\n]*export\s+(?:\*|\{[^}]*\})\s+from\s+|\brequire\s*\(\s*)['"])(\.[^'"]+)['"]/gm;
const RE_JS_EXPORT_NAME =
  /^[^\S\n]*export\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm;
const RE_EX_DEFMODULE = /^[^\S\n]*defmodule\s+([A-Z][A-Za-z0-9_.]*)\s+do\b/m;
const RE_EX_ALIAS = /^[^\S\n]*(?:alias|import|use)\s+([A-Z][A-Za-z0-9_.]*)(?:\.\{([^}]+)\})?/gm;
const RE_EX_PUBLIC_DEF = /^[^\S\n]*def\s+([a-z_][a-z0-9_?!]*)\s*(?:\(|do)/gm;
// Comments and strings, removed first so that import lines in a docstring do not count.
export const RE_PY_NOT_CODE = /#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g;
const RE_PY_IMPORT =
  /(?:^|[;:])[^\S\n]*(?:from[^\S\n]+(\.*)([\w.]*)[^\S\n]*\bimport\b[^\S\n]*(\([^)]*\)|[^\n;]+)|import[^\S\n]+([^\n;]+))/gm;
const RE_PY_PUBLIC_DEF = /^(?:(?:async[^\S\n]+)?def|class)[^\S\n]+([A-Za-z]\w*)/gm;
// Imports come before all declarations, so every string up to the first one is an import path.
const RE_GO_HEADER = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"([^"\n]*)"|`([^`]*)`|\b(?:func|type|var|const)\b/g;
const RE_GO_EXPORT_NAME = /^(?:func|type)[^\S\n]+([A-Z]\w*)/gm;
const RE_GO_MODULE = /^[^\S\n]*module[^\S\n]+"?([^\s"]+)/m;
// Comments and strings are matched so that an include or a comment opener inside one is skipped.
const RE_C_INCLUDE =
  /\/\/[^\n]*|\/\*[\s\S]*?\*\/|^[^\S\n]*#[^\S\n]*include[^\S\n]*(?:"([^"\n]+)"|<([^>\n]+)>)|"(?:\\.|[^"\\\n])*"/gm;

// In the patterns below, comments and strings are matched so that what they hold is skipped, and
// an unclosed one runs on, so no text is scanned twice.
// Java and Kotlin imports come before the first declaration, where the scan stops.
const RE_JVM_HEADER =
  /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|(?![\s\S]))|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|^[^\S\n]*package[^\S\n]+(\w+(?:\.\w+)*)[^\n]*|^[^\S\n]*import[^\S\n]+(?:static[^\S\n]+)?(\w+(?:\.\w+)*)(\.\*)?|(?<![:.\w])(class|interface|enum|record|object|fun|va[lr]|typealias)\b/gm;
const RE_RS_NOT_CODE =
  /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|(?![\s\S]))|\br(#*)"[\s\S]*?(?:"\1|(?![\s\S]))|"[^"\\]*(?:\\[\s\S][^"\\]*)*"?|'(?:\\[^'\n]*|[^'\\\n])'/g;
const RE_RS_STATEMENT = /^([^\S\n]*)(?:pub(?:\([^)\n]*\))?[^\S\n]+)?(?:use\s|mod[^\S\n]+(\w+)[^\S\n]*;)/gm;
const RE_PHP_IMPORT =
  /(?:\/\/|#)[^\n]*|\/\*[\s\S]*?(?:\*\/|(?![\s\S]))|<<<[^\S\n]*["']?(\w+)[\s\S]*?(?:\n[^\S\n]*\1\b|(?![\s\S]))|^use[^\S\n]+(?:(?:function|const)[^\S\n]+)?([\w\\]+)(?:\{([^{};]*)\})?|(?<![\w$>:])(?:require|include)(?:_once)?\b[^\S\n]*\(?[^\S\n]*(__DIR__[^\S\n]*\.[^\S\n]*)?(?:'([^'\n]*)'|"([^"\n$]*)")(?=[^\S\n]*[);])|'[^'\\]*(?:\\[\s\S][^'\\]*)*'?|"[^"\\]*(?:\\[\s\S][^"\\]*)*"?/gm;
const RE_LUA_REQUIRE =
  /--\[(=*)\[[\s\S]*?(?:\]\1\]|(?![\s\S]))|--[^\n]*|\[(=*)\[[\s\S]*?(?:\]\2\]|(?![\s\S]))|(?<![\w.:])require\b[^\S\n]*[(,]?[^\S\n]*(["'])([\w./-]+)\3(?![^\S\n]*\.\.)|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?/g;
// `require "table"` names the built-in library, not a local table.lua.
const RE_LUA_BUILTIN = /^(?:bit|coroutine|debug|ffi|io|jit|math|os|package|string|table|utf8)$/;
const RE_SH_SOURCE =
  /(?:^|(?<=[\s;&|()]))#[^\n]*|(?<!<)<<-?[^\S\n]*(["']?)([A-Za-z_][\w-]*)\1(?=$|[\s;&|()<>])|(?:^|[;&|{(]|\b(?:then|do|else)\b)[^\S\n]*(?:source|\.)[^\S\n]+(?:"((?:\$\((?:[^()\n]|\([^()\n]*\))*\)|[^"\n$]|\$(?!\())*)"|'([^'\n]*)'|((?:\$\{[^}\n]*\}|\$\([^()\n]*\)|[^\s;&|()<>"'])+))|\\.|"(?:\\[\s\S]|[^"\\])*"?|'[^']*'?/gm;
const RE_SH_HEREDOC_END = /^\t*([A-Za-z_][\w-]*)\r?$/gm;
const RE_SH_VARIABLES = /^(?:(?:\$\{[^}]*\}|\$\((?:[^()]|\([^()]*\))*\)|\$\w+)\/+)+/;
const RE_PS_IMPORT =
  /<#[\s\S]*?(?:#>|(?![\s\S]))|#[^\n]*|(?:^|[;{(|])[^\S\n]*(?:\.(?=[^\S\n])|Import-Module\b(?:[^\S\n]+-\w+)*)[^\S\n]+["']?((?:\$PSScriptRoot|\.\.?)[\\/][^\s"';|(){}]+)/gim;
const RE_SCSS_IMPORT =
  /\/\*[\s\S]*?(?:\*\/|(?![\s\S]))|\/\/[^\n]*|@(?:use|forward|import)\b[^\S\n]*((?:["'][^"'\n]*["'][^\S\n]*,?\s*)+)|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?/g;
// The names shown beside a hub of an added language.
const EXPORT_NAMES = [
  [/\.java$/, /^[^\S\n]*public\s[^=(\n]*?\b([a-z]\w*)[^\S\n]*\(/gm],
  [/\.kt$/, /^(?:(?:public|expect|actual|abstract|open|sealed|data|inline|value|enum|annotation|suspend|operator|infix|const)[^\S\n]+)*(?:fun\b[^(=\n]*?\b(\w+)[^\S\n]*\(|(?:class|interface|object|typealias)[^\S\n]+(\w+))/gm],
  [/\.rs$/, /^pub[^\S\n]+(?:(?:async|unsafe|const)[^\S\n]+)*(?:fn|struct|enum|trait|type|const|static)[^\S\n]+(\w+)/gm],
  [/\.php$/, /^[^\S\n]*(?:public[^\S\n]+)?(?:static[^\S\n]+)?function[^\S\n]+&?([A-Za-z]\w*)/gm],
  [/\.lua$/, /^(?:function[^\S\n]+(?:\w+[.:])*|\w+\.(?=\w+[^\S\n]*=[^\S\n]*function\b))([A-Za-z]\w*)/gm],
  [/\.(?:sh|bash)$/, /^(?:function[^\S\n]+)?([A-Za-z_][\w:.-]*)[^\S\n]*\(\)/gm],
  [/\.psm?1$/i, /^[^\S\n]*function[^\S\n]+([\w-]+)/gim],
  [/\.scss$/, /^@(?:mixin|function)[^\S\n]+([A-Za-z][\w-]*)/gm],
];

function readHead(abs, bytes) {
  let fd;
  try {
    fd = openSync(abs, 'r');
    const head = Buffer.alloc(bytes);
    return head.toString('utf8', 0, readSync(fd, head, 0, head.length, 0));
  } catch {
    return '';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readSource(abs) {
  try {
    const large = lstatSync(abs).size > MAX_SCAN_BYTES;
    if (large && !RE_HEAD_ONLY.test(abs)) return null;
    const text = large ? readHead(abs, MAX_HEAD_BYTES) : readFileSync(abs, 'utf8');
    return text.includes('\u0000') ? null : text;
  } catch {
    return null;
  }
}

const readModuleLine = (abs) => RE_EX_DEFMODULE.exec(readHead(abs, 4096))?.[0] ?? '';

// Breadth-first, so the directory limit drops the deepest directories.
export function listSources(cwd, extensions = SOURCE_EXTS) {
  const paths = [];
  const goMods = [];
  const manifests = [];
  const dirs = [''];
  let scanned = 0;
  let jvmScanned = 0;
  for (const relDir of dirs) {
    if (RE_JVM_ROOT.test(relDir) ? jvmScanned++ >= MAX_JVM_DIRS : scanned++ >= MAX_SCAN_DIRS) continue;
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
        if (!SKIP_DIRS.has(ent.name) && !ent.name.startsWith('.')) dirs.push(rel);
      } else if (ent.isFile() && extensions.has(extname(ent.name).toLowerCase())) {
        paths.push(rel);
      } else if (ent.isFile() && MANIFESTS.has(ent.name)) {
        (ent.name === 'go.mod' ? goMods : manifests).push(rel);
      }
    }
  }
  return { paths, goMods, manifests };
}

// Above the file cap, reads an even stride of the list, so each directory is sampled in proportion.
// Unread files stay import targets: '' for them, or the defmodule line that names an Elixir module.
function collectWorkspaceFiles(cwd) {
  let { paths, goMods, manifests } = listSources(cwd);
  // A few helper scripts would shift the sample of the main languages, so the languages in
  // IMPORTS_BY_EXT count only when together they are a tenth of the sources.
  const added = (p) => Object.hasOwn(IMPORTS_BY_EXT, extname(p).slice(1).toLowerCase());
  if (paths.filter(added).length * 10 < paths.length) paths = paths.filter((p) => !added(p));
  const stride = Math.max(1, paths.length / MAX_SCAN_FILES);
  const files = new Map();
  let picked = 0;
  for (let i = 0; i < paths.length; i++) {
    const rel = paths[i];
    const abs = join(cwd, rel);
    let text = null;
    if (i === Math.floor(picked * stride)) {
      picked += 1;
      text = readSource(abs);
    }
    // Below the cap, a path that gave no text (unreadable, binary or too large) stays out.
    if (text !== null) files.set(rel, text);
    else if (stride > 1) files.set(rel, rel.endsWith('.ex') ? readModuleLine(abs) : '');
  }
  return { files, goMods, manifests, sampled: stride > 1 };
}

const dirOf = (path) => path.slice(0, Math.max(0, path.lastIndexOf('/')));

function joinPath(base, spec) {
  const parts = [];
  for (const seg of `${base}/${spec}`.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

function localPath(base, spec) {
  if (posix.isAbsolute(spec)) return;
  const path = posix.normalize(base ? `${base}/${spec}` : spec).replace(/\/$/, '');
  if (path !== '..' && !path.startsWith('../')) return path === '.' ? '' : path;
}

const pythonCode = (src) => src.replace(RE_PY_NOT_CODE, ' ').replace(/\\\r?\n/g, ' ');

function exportedNames(cwd, paths) {
  const names = new Set();
  for (const path of paths) {
    let src = readSource(join(cwd, path)) ?? '';
    let re = null;
    if (path.endsWith('.ex')) re = RE_EX_PUBLIC_DEF;
    else if (path.endsWith('.go')) re = RE_GO_EXPORT_NAME;
    else if (path.endsWith('.py')) {
      re = RE_PY_PUBLIC_DEF;
      src = pythonCode(src);
    } else if (/\.(?:mjs|js|cjs|mts|cts|ts|tsx|jsx)$/.test(path)) re = RE_JS_EXPORT_NAME;
    else re = EXPORT_NAMES.find(([ext]) => ext.test(path))?.[1];
    if (!re) continue;
    for (const match of src.matchAll(re)) {
      const name = match[1] ?? match[2];
      if ([...names, name].join(', ').length > MAX_NAMES_CHARS) return [...names];
      names.add(name);
      if (names.size >= 3) return [...names];
    }
  }
  return [...names];
}

function resolveRelativeJs(fromFile, spec, fileSet) {
  const stem = joinPath(dirOf(fromFile), spec);
  const candidates = [
    stem,
    stem.replace(/\.js$/, '.ts'),
    stem.replace(/\.mjs$/, '.mts'),
    stem.replace(/\.cjs$/, '.cts'),
    `${stem}.mjs`, `${stem}.js`, `${stem}.ts`, `${stem}.tsx`, `${stem}.cjs`,
    `${stem}/index.mjs`, `${stem}/index.js`, `${stem}/index.ts`,
  ];
  return candidates.find((c) => fileSet.has(c)) ?? null;
}

// Each language turns one file's text into the files, or Go package directories, that it imports.
// A target may repeat or not exist; the caller counts each known target once per importer.
function jsImports(path, src, { fileSet }) {
  return Array.from(src.matchAll(RE_JS_REL_IMPORT), (im) => resolveRelativeJs(path, im[1], fileSet));
}

function elixirImports(path, src, { elixirModules }) {
  const targets = [];
  for (const [, prefix, group] of src.matchAll(RE_EX_ALIAS)) {
    const mods = group ? group.split(',').map((s) => `${prefix}.${s.trim()}`) : [prefix];
    for (const mod of mods) targets.push(elixirModules.get(mod));
  }
  return targets;
}

function pythonModule(stem, fileSet) {
  if (stem && fileSet.has(`${stem}.py`)) return `${stem}.py`;
  const init = joinPath(stem, '__init__.py');
  return fileSet.has(init) ? init : null;
}

// `onName(local, file, name)` reports bindings. A null file marks an unresolved import,
// and a null name marks a binding to the module itself.
export function pythonImports(path, src, { fileSet }, onName) {
  const targets = [];
  if (!src.includes('import')) return targets;
  // An absolute name can start at any directory above the importer, nearest first, or at src/.
  const dirs = dirOf(path).split('/').filter(Boolean);
  // A directory inside a package is not a start: `import logging` there is the standard library.
  const roots = dirs.map((_, i) => dirs.slice(0, dirs.length - i).join('/'))
    .filter((dir) => !fileSet.has(`${dir}/__init__.py`));
  roots.push('', 'src');
  // [name, 'as', alias] for each listed item.
  const listed = (text) => text.replace(/[()]/g, ' ').split(',').map((s) => s.trim().split(/\s+/)).filter(([name]) => name);
  for (const [, dots, from = '', names, plain] of pythonCode(src).matchAll(RE_PY_IMPORT)) {
    if (plain !== undefined) {
      for (const [name, , alias] of listed(plain)) {
        let target = null;
        for (const root of roots) {
          target = pythonModule(joinPath(root, name.replaceAll('.', '/')), fileSet);
          if (target) break;
        }
        if (target) targets.push(target);
        onName?.(alias ?? name, target, null);
      }
      continue;
    }
    if (dots.length > dirs.length + 1) continue;
    const bases = dots ? [dirs.slice(0, dirs.length - dots.length + 1).join('/')] : roots;
    const items = listed(names);
    let found;
    for (const base of bases) {
      const mod = joinPath(base, from.replaceAll('.', '/'));
      // A listed name is a submodule if there is one, and otherwise comes from the module itself.
      const candidates = items.map(([name, , alias]) => {
        const submodule = name !== '*' && pythonModule(joinPath(mod, name), fileSet);
        return { name, alias, submodule, file: submodule || pythonModule(mod, fileSet) };
      });
      if (!candidates.some(({ file }) => file)) continue;
      found = candidates;
      break;
    }
    if (found) {
      for (const { name, alias, submodule, file } of found) {
        if (file) targets.push(file);
        onName?.(alias ?? name, file, submodule ? null : name);
      }
    } else if (onName) {
      for (const [name, , alias] of items) onName(alias ?? name, null, name);
    }
  }
  return targets;
}

// `onImport(directory, index)` reports where each local import path starts.
export function goImports(path, src, { goModules }, onImport) {
  const targets = [];
  for (const { 0: token, 1: quoted, 2: raw, index } of src.matchAll(RE_GO_HEADER)) {
    const spec = quoted ?? raw;
    if (spec === undefined) {
      if (token.startsWith('/')) continue;
      break;
    }
    const mod = goModules.find((m) => spec === m.name || spec.startsWith(`${m.name}/`));
    if (!mod) continue;
    const dir = joinPath(mod.dir, spec.slice(mod.name.length));
    targets.push(dir);
    onImport?.(dir, index);
  }
  return targets;
}

const pathsEnding = (byName, suffix) => (byName.get(suffix.slice(suffix.lastIndexOf('/') + 1)) ?? [])
  .filter((p) => p === suffix || p.endsWith(`/${suffix}`));

function cImports(path, src, { fileSet, byName }) {
  const targets = [];
  if (!src.includes('include')) return targets;
  for (const [, quoted, angled] of src.matchAll(RE_C_INCLUDE)) {
    const spec = quoted ?? angled;
    if (spec === undefined) continue;
    if (quoted) {
      const near = joinPath(dirOf(path), quoted);
      if (fileSet.has(near)) {
        targets.push(near);
        continue;
      }
    } else if (!angled.includes('/')) continue; // <stdio.h> names a system header.
    const matches = pathsEnding(byName, spec);
    if (matches.length === 1) targets.push(matches[0]);
  }
  return targets;
}

function jvmImports(path, src, { byName, jvmPackage }) {
  const targets = [];
  for (const [, , spec, wildcard, declaration] of src.matchAll(RE_JVM_HEADER)) {
    if (declaration) break;
    if (!spec || wildcard) continue;
    const parts = spec.split('.');
    let hits;
    do {
      hits = ['java', 'kt'].flatMap((ext) => pathsEnding(byName, `${parts.join('/')}.${ext}`));
      parts.pop();
      const packageName = parts.join('.');
      hits = hits.filter((p) => jvmPackage(p) === packageName);
      // A static member or nested type has no file of its own: try the type that holds it.
    } while (!hits.length && /^[A-Z]/.test(parts.at(-1) ?? ''));
    if (hits.length === 1) targets.push(hits[0]);
  }
  return targets;
}

// `{a::{b, c}, d}` lists one path per leaf.
export function rustUsePaths(tree, { keepAliases = false } = {}) {
  const paths = [];
  const prefix = [];
  let leaf = '';
  for (const token of tree.match(/[{},]|[^{},]+/g) ?? []) {
    if (token === '{') prefix.push(leaf);
    else if (token !== ',' && token !== '}') {
      leaf = keepAliases ? token.trim().replace(/\s*::\s*/g, '::').replace(/\s+as\s+/g, ' as ')
        : token.replace(/\sas\s+\w+|\s/g, '');
      continue;
    } else if (leaf) paths.push(prefix.join('') + leaf);
    if (token === '}') prefix.pop();
    leaf = '';
  }
  if (leaf) paths.push(leaf);
  return paths;
}

// The longest run of segments that names a module file; what follows are items inside it.
// With none, the items are in the file of `base` itself.
function rustModuleFile(base, segs, fileSet) {
  for (let n = Math.min(segs.length, 8); n > 0; n--) {
    const stem = joinPath(base, segs.slice(0, n).join('/'));
    const hits = [`${stem}.rs`, `${stem}/mod.rs`].filter((f) => fileSet.has(f));
    if (hits.length) return hits.length === 1 ? hits[0] : undefined;
  }
  const roots = [`${base}.rs`, ...['mod.rs', 'lib.rs', 'main.rs'].map((f) => joinPath(base, f))]
    .filter((f) => fileSet.has(f));
  if (roots.length === 1) return roots[0];
}

function rustImports(path, src, { fileSet, crates, head }) {
  const targets = [];
  const code = src.replace(RE_RS_NOT_CODE, ' ');
  const statements = [...code.matchAll(RE_RS_STATEMENT)];
  const children = new Set(statements.map((m) => m[2]).filter(Boolean));
  const own = crates.find((c) => path.startsWith(`${c.src}/`) && !path.startsWith(`${c.src}/bin/`));
  const here = /(?:^|\/)(?:lib|main|mod)\.rs$/.test(path) ? dirOf(path) : path.slice(0, -3);
  let done = 0;
  for (const { 0: found, 1: indent, 2: child, index } of statements) {
    if (child || index < done) continue;
    const end = code.indexOf(';', index);
    if (end < 0) break;
    done = end;
    if (end - index > 4000) continue;
    for (const use of rustUsePaths(code.slice(index + found.length, end))) {
      const segs = use.split('::').filter(Boolean);
      // Indented `self` and `super` belong to an inline module, often the tests.
      const local = !indent && (segs[0] === 'self' || segs[0] === 'super' || children.has(segs[0]));
      let base = local ? here : segs[0] === 'crate' ? own?.src : crates.find((c) => c.name === segs[0])?.src;
      if (base === undefined) continue;
      if (!local || segs[0] === 'self') segs.shift();
      for (; local && segs[0] === 'super'; segs.shift()) base = dirOf(base);
      const target = rustModuleFile(base, segs, fileSet);
      // `#[path]` can put a module elsewhere, so check that `super` really declares this file.
      const above = local && base !== here && target && [`${base}.rs`, joinPath(base, 'mod.rs'), joinPath(base, 'lib.rs'), joinPath(base, 'main.rs')].includes(target);
      const name = here.slice(here.lastIndexOf('/') + 1);
      if (!above || Array.from(head(target).matchAll(/\bmod\s+(\w+)\s*;/g), (m) => m[1]).includes(name)) targets.push(target);
    }
  }
  return targets;
}

function phpImports(path, src, { fileSet, byName, composers }) {
  const targets = [];
  const prefixes = composers.filter((c) => !c.dir || path.startsWith(`${c.dir}/`)).flatMap((c) => c.psr4);
  const addClass = (name) => {
    for (const [prefix, dirs] of prefixes) {
      if (!name.startsWith(prefix)) continue;
      const file = `${name.slice(prefix.length).replaceAll('\\', '/')}.php`;
      const hits = dirs.map((dir) => joinPath(dir, file)).filter((f) => fileSet.has(f));
      if (hits.length) return hits.length === 1 && targets.push(hits[0]);
    }
    const hits = name.includes('\\') ? pathsEnding(byName, `${name.replaceAll('\\', '/')}.php`) : [];
    return hits.length === 1 && targets.push(hits[0]);
  };
  for (const [, , name, group, fromDir, single, double] of src.matchAll(RE_PHP_IMPORT)) {
    const file = single ?? double;
    if (file !== undefined) {
      const target = localPath(dirOf(path), fromDir ? file.replace(/^\/+/, '') : file);
      if (target) targets.push(target);
    }
    if (name === undefined) continue;
    const items = group === undefined ? [''] : group.split(',').map((s) => s.trim().replace(/^(?:function|const)\s+|\s+as\s[\s\S]*$/g, ''));
    for (const item of items) if (group === undefined || item) addClass(`${name}${item}`.replace(/^\\/, ''));
  }
  return targets;
}

function luaImports(path, src, { byName }) {
  const targets = [];
  if (!src.includes('require')) return targets;
  for (const [, , , , spec] of src.matchAll(RE_LUA_REQUIRE)) {
    if (!spec || RE_LUA_BUILTIN.test(spec)) continue;
    const module = spec.replaceAll('.', '/');
    let hits = [...pathsEnding(byName, `${module}.lua`), ...pathsEnding(byName, `${module}/init.lua`)];
    // `require "cjson"` is an installed library even when some directory holds a cjson.lua.
    if (!module.includes('/')) hits = hits.filter((f) => /^(?:(?:lib|lua|src|script)\/)?[^/]+(?:\/init)?\.lua$/.test(f));
    if (hits.length === 1) targets.push(hits[0]);
  }
  return targets;
}

function shellHeredocEnds(src) {
  const ends = new Map();
  for (const match of src.matchAll(RE_SH_HEREDOC_END)) {
    const [, label] = match;
    const positions = ends.get(label) ?? [];
    positions.push(match.index + match[0].length);
    ends.set(label, positions);
  }
  for (const positions of ends.values()) positions.reverse();
  return ends;
}

function shellImports(path, src, { fileSet, byName }) {
  const targets = [];
  const pattern = new RegExp(RE_SH_SOURCE);
  let ends;
  let match;
  while ((match = pattern.exec(src)) !== null) {
    const [, , label, double, single, bare] = match;
    if (label !== undefined) {
      // Index closing lines once. An unmatched opener could be a Bash bit shift.
      ends ??= shellHeredocEnds(src);
      const positions = ends.get(label);
      if (positions) {
        while (positions.length && positions.at(-1) <= pattern.lastIndex) positions.pop();
        if (positions.length) pattern.lastIndex = positions.pop();
      }
      continue;
    }
    const spec = double ?? single ?? bare;
    if (spec === undefined) continue;
    const rest = single === undefined ? spec.replace(RE_SH_VARIABLES, '') : spec;
    if (/^[/~]|\$/.test(rest)) continue;
    // What a variable holds is unknown, so only the rest of the path can name the file.
    const hits = rest === spec
      ? [...new Set([localPath(dirOf(path), spec), localPath('', spec)])].filter((f) => fileSet.has(f))
      : pathsEnding(byName, rest.replace(/^(?:\.\.?\/)+/, ''));
    if (hits.length === 1) targets.push(hits[0]);
  }
  return targets;
}

function powershellImports(path, src, { fileSet }) {
  const targets = [];
  for (const [, spec] of src.matchAll(RE_PS_IMPORT)) {
    if (!spec) continue;
    const target = localPath(dirOf(path), spec.replaceAll('\\', '/').replace(/^\$PSScriptRoot/i, '.'));
    if (!target) continue;
    const name = target.slice(target.lastIndexOf('/') + 1);
    const hits = [target, `${target}.psm1`, `${target}.ps1`, `${target}/${name}.psm1`].filter((f) => fileSet.has(f));
    if (hits.length === 1) targets.push(hits[0]);
  }
  return targets;
}

function scssImports(path, src, { fileSet }) {
  const targets = [];
  for (const [, list = ''] of src.matchAll(RE_SCSS_IMPORT)) {
    for (const [, spec] of list.matchAll(/["']([^"'\n]*)["']/g)) {
      if (/^(?:~|[a-z]+:|\/)|\.css$/.test(spec)) continue;
      const target = localPath(dirOf(path), spec.replace(/\.scss$/, ''));
      if (!target) continue;
      const name = target.slice(target.lastIndexOf('/') + 1);
      const hits = [`${target}.scss`, joinPath(dirOf(target), `_${name}.scss`), `${target}/_index.scss`, `${target}/index.scss`]
        .filter((f) => fileSet.has(f));
      if (hits.length === 1) targets.push(hits[0]);
    }
  }
  return targets;
}

const IMPORTS_BY_EXT = {
  java: jvmImports, kt: jvmImports, rs: rustImports, php: phpImports, lua: luaImports,
  sh: shellImports, bash: shellImports, ps1: powershellImports, psm1: powershellImports, scss: scssImports,
};

function importsFor(path) {
  if (path.endsWith('.ex')) return elixirImports;
  if (path.endsWith('.py')) return pythonImports;
  if (path.endsWith('.go')) return goImports;
  if (/\.(?:c|h|cc|cpp|cxx|hpp|hh|hxx)$/i.test(path)) return cImports;
  if (/\.(?:mjs|js|cjs|mts|cts|ts|tsx|jsx)$/.test(path)) return jsImports;
  return IMPORTS_BY_EXT[extname(path).slice(1).toLowerCase()] ?? null;
}

/** The local Go modules, longest name first so that a nested module wins. */
export function goModuleList(cwd, goMods) {
  return goMods
    .map((p) => ({ dir: dirOf(p), name: RE_GO_MODULE.exec(readSource(join(cwd, p)) ?? '')?.[1] }))
    .filter((m) => m.name)
    .sort((a, b) => b.name.length - a.name.length);
}

/** The local Rust crates, deepest first so that a nested crate owns its files. */
function crateList(cwd, manifests) {
  return manifests.filter((p) => p.endsWith('Cargo.toml'))
    .map((p) => {
      const name = /^\[package\][\s\S]*?^name[^\S\n]*=[^\S\n]*"([^"\n]+)"/m.exec(readSource(join(cwd, p)) ?? '')?.[1];
      return { name: name?.replaceAll('-', '_'), src: joinPath(dirOf(p), 'src') };
    })
    .sort((a, b) => b.src.length - a.src.length);
}

/** Each composer.json's PSR-4 prefixes, longest first; the deepest file comes first. */
function composerList(cwd, manifests) {
  return manifests.filter((p) => p.endsWith('composer.json'))
    .map((p) => {
      let json;
      try {
        json = JSON.parse(readSource(join(cwd, p)));
      } catch {
        // not JSON
      }
      const prefixes = new Map();
      for (const map of [json?.autoload?.['psr-4'], json?.['autoload-dev']?.['psr-4']]) {
        for (const [prefix, dirs] of Object.entries(map ?? {})) {
          const paths = [dirs].flat().filter((d) => typeof d === 'string')
            .map((d) => localPath(dirOf(p), d)).filter((d) => d !== undefined);
          prefixes.set(prefix, [...new Set([...(prefixes.get(prefix) ?? []), ...paths])]);
        }
      }
      const psr4 = [...prefixes].sort((a, b) => b[0].length - a[0].length);
      return { dir: dirOf(p), psr4 };
    })
    .sort((a, b) => b.dir.length - a.dir.length);
}

// What the import readers look paths up in. `files` holds text that is already read.
function importIndex(cwd, paths, manifests, files = new Map()) {
  const byName = new Map();
  for (const p of paths) {
    const name = p.slice(p.lastIndexOf('/') + 1);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(p);
  }
  const head = (p) => files.get(p) || readHead(join(cwd, p), 4096);
  const jvmPackages = new Map();
  const jvmPackage = (p) => {
    if (!jvmPackages.has(p)) {
      let packageName = '';
      for (const [, declaredPackage, , , declaration] of head(p).matchAll(RE_JVM_HEADER)) {
        if (declaration) break;
        if (declaredPackage) {
          packageName = declaredPackage;
          break;
        }
      }
      jvmPackages.set(p, packageName);
    }
    return jvmPackages.get(p);
  };
  return {
    fileSet: new Set(paths), byName, head, jvmPackage,
    crates: crateList(cwd, manifests), composers: composerList(cwd, manifests),
  };
}

/** `(path, text)` to the local files that the text of `path` imports, by the rules of the hub summary. */
export function localImportReader(cwd) {
  const { paths, manifests } = listSources(cwd);
  const index = importIndex(cwd, paths, manifests);
  return (path, src) => (importsFor(path)?.(path, src, index) ?? []).filter((target) => index.fileSet.has(target));
}

export function buildHubTopologySummary(cwd, { maxBytes = 420 } = {}) {
  if (!cwd || maxBytes < 64) return '';
  const { files, goMods, manifests, sampled } = collectWorkspaceFiles(cwd);
  if (files.size < 4) return '';

  const allPaths = [...files.keys()].sort();
  const nonTestPaths = allPaths.filter((p) => !isTestFilePath(p));
  if (nonTestPaths.length < 3) return '';

  const districtCounts = new Map();
  for (const p of nonTestPaths) {
    if (!p.includes('/')) continue;
    const segs = p.split('/');
    const d = segs.length >= 3 ? `${segs[0]}/${segs[1]}` : segs[0];
    districtCounts.set(d, (districtCounts.get(d) ?? 0) + 1);
  }
  const districts = [...districtCounts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, 6)
    .map(([d, c]) => `${d}(${c})`);

  const inDegree = new Map(nonTestPaths.map((p) => [p, 0]));
  const elixirModules = new Map();

  for (const p of nonTestPaths) {
    if (!p.endsWith('.ex')) continue;
    const m = RE_EX_DEFMODULE.exec(files.get(p) ?? '');
    if (m) elixirModules.set(m[1], p);
  }

  // Go imports name a package, so its directory is counted and printed instead of a file.
  const goPackages = new Map();
  for (const p of nonTestPaths) {
    if (!p.endsWith('.go')) continue;
    const dir = dirOf(p);
    if (!goPackages.has(dir)) goPackages.set(dir, []);
    goPackages.get(dir).push(p);
  }
  for (const dir of goPackages.keys()) inDegree.set(dir, 0);
  const index = { ...importIndex(cwd, allPaths, manifests, files), elixirModules, goModules: goModuleList(cwd, goMods) };
  for (const p of allPaths) {
    const targets = importsFor(p)?.(p, files.get(p) ?? '', index);
    for (const target of new Set(targets)) {
      if (target !== p && inDegree.has(target)) inDegree.set(target, inDegree.get(target) + 1);
    }
  }

  const hubs = [...inDegree]
    .map(([path, deg]) => ({ path, deg }))
    .filter((h) => h.deg >= 2)
    .sort((a, b) => b.deg - a.deg || (a.path < b.path ? -1 : 1))
    .slice(0, 4);

  if (hubs.length === 0 && districts.length === 0) return '';

  const lines = ['Repository hub topology:'];
  if (districts.length > 0) lines.push(`districts: ${districts.join(', ')}`);
  if (hubs.length > 0) {
    lines.push('hubs:');
    for (const h of hubs) {
      // Read again: the hub may be one the sample left unread.
      const names = exportedNames(cwd, goPackages.get(h.path) ?? [h.path]);
      const symText = names.length ? ` [${names.join(', ')}]` : '';
      // A sample misses importers, so its count is only a lower bound.
      lines.push(`- ${h.path || '.'} (in${sampled ? '>=' : '='}${h.deg})${symText}`);
    }
  }

  const out = [];
  let used = 0;
  for (const ln of lines) {
    const add = Buffer.byteLength(ln) + (out.length ? 1 : 0);
    if (used + add > maxBytes) break;
    out.push(ln);
    used += add;
  }
  return out.length >= 2 ? out.join('\n') : '';
}
