// The part of the second look's interface cone outside JS/TS, which is in second-look.mjs:
// the definitions, in untouched files, of the local names that added lines import and use.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, posix } from 'node:path';
import { goImports, goModuleList, listSources, localImportReader, pythonImports, RE_PY_NOT_CODE, rustUsePaths } from '../adapters/hub-topology.mjs';
import { closingIndex, indexLangDecls, langTokens, rustItem } from '../adapters/lang-decls.mjs';
import { isTestFilePath } from '../habit-guards.mjs';

const MAX_LINES_PER_FILE = 10;
const MAX_SIGNATURE_LINES = 4;
const MAX_ENTRY_LINES = 6;
const RE_ONLY_CLOSERS = /^[)\]}]+[,;:]?$/;

/** New-file line numbers of the added lines, per path. */
function addedLines(diff) {
  const byPath = new Map();
  let added = null;
  let line = 0;
  for (const text of diff.split('\n')) {
    if (text.startsWith('diff --git ')) {
      added = new Set();
      byPath.set(/ b\/(.+?)$/.exec(text)?.[1].replace(/"$/, ''), added);
      line = 0;
    } else if (text.startsWith('@@')) line = Number(/\+(\d+)/.exec(text)?.[1] ?? 0);
    else if (added && line) {
      if (text[0] === '+') added.add(line);
      if (text[0] === '+' || text[0] === ' ') line += 1;
    }
  }
  return byPath;
}

// Files the breadth-first scan did not reach are read here. Names are matched against directory
// listings, so a path stays inside the checkout, follows no symlink and keeps its case.
function checkoutReader(cwd, fileMap, maxFileBytes) {
  const listings = new Map();
  const list = (dir) => {
    if (!listings.has(dir)) {
      let entries = [];
      try {
        entries = readdirSync(join(cwd, dir), { withFileTypes: true });
      } catch {
        // not a directory
      }
      listings.set(dir, new Map(entries.map((entry) => [entry.name, entry])));
    }
    return listings.get(dir);
  };
  const has = (rel) => {
    if (fileMap.has(rel)) return true;
    const parts = rel.split('/');
    const inside = parts.every((part, i) => {
      const entry = list(parts.slice(0, i).join('/')).get(part);
      return i === parts.length - 1 ? entry?.isFile() : entry?.isDirectory();
    });
    try {
      return inside && lstatSync(join(cwd, rel)).size <= maxFileBytes;
    } catch {
      return false;
    }
  };
  const read = (rel) => {
    if (fileMap.has(rel)) return fileMap.get(rel);
    try {
      return has(rel) ? readFileSync(join(cwd, rel), 'utf8') : null;
    } catch {
      return null;
    }
  };
  return { has, read, list };
}

// Fields the added lines read come first, so the limit cuts the others: `Owner.field`,
// then any `.field`, then the bare name.
const usedFirst = (lines, words, owner) => {
  const score = ([, text]) => {
    const field = /\w+/.exec(text)?.[0];
    if (words.has(`${owner}.${field}`)) return 3;
    if (words.has(`.${field}`)) return 2;
    return words.has(field) ? 1 : 0;
  };
  return [...lines].sort((a, b) => score(b) - score(a));
};
const byLine = (lines) => lines.sort((a, b) => a[0] - b[0]);

/** The non-blank lines `from`..`to` (0-based) that say more than a closing bracket. */
function entryLines(raw, from, to, max) {
  const out = [];
  for (let i = from; i <= to && out.length < max; i += 1) {
    const text = raw[i]?.trim();
    if (text && !RE_ONLY_CLOSERS.test(text)) out.push([i + 1, text.slice(0, 140)]);
  }
  return out;
}

// Python source with comments and strings blanked, f-string fields kept, split into logical
// statements. `scope` lists the enclosing `def` and `class` statements.
function pythonFile(src) {
  const open = new Set(); // lines that end inside a string
  let row = 0;
  let seen = 0;
  const code = src.replace(RE_PY_NOT_CODE, (match, offset) => {
    while (seen < offset) if (src[seen++] === '\n') row += 1;
    for (let i = 0, at = row; i < match.length; i += 1) if (match[i] === '\n') open.add(at++);
    const blank = (text) => text.replace(/[^\n]/g, ' ');
    if (match[0] === '#' || !/(?<!\w)(?:[rR]?[fF]|[fF][rR])$/.test(src.slice(Math.max(0, offset - 3), offset))) {
      return blank(match);
    }
    return match.replace(/\{\{|\}\}|\{([^{}]*)\}|[^\n]/g, (token, field) =>
      field === undefined ? blank(token) : ` ${field.replace(/'[^'\n]*'|"[^"\n]*"/g, blank)} `);
  });
  const lines = code.split('\n');
  const statements = [];
  const scope = [];
  let current = null;
  let depth = 0;
  lines.forEach((line, i) => {
    if (!current) {
      if (!line.trim()) return;
      const indent = line.search(/\S/);
      while (scope.length && scope.at(-1).indent >= indent) scope.pop();
      current = { start: i, indent, scope: [...scope], text: '' };
    }
    current.text += `${line}\n`;
    for (const ch of line) {
      if ('([{'.includes(ch)) depth += 1;
      else if (')]}'.includes(ch)) depth -= 1;
    }
    if (depth > 0 || open.has(i) || /\\\s*$/.test(line)) return;
    current.end = i;
    statements.push(current);
    if (/^\s*(?:async\s+)?(?:def|class)\b/.test(current.text)) scope.push(current);
    current = null;
    depth = 0;
  });
  return { raw: src.split('\n'), lines, statements };
}

/** The lines that define module-level `name`, or null. */
function pythonDefinition({ raw, statements }, name, words) {
  const top = statements.filter((s) => !s.scope.some((o) => /^\s*(?:async\s+)?(?:def|class)\b/.test(o.text)));
  const least = (found) => found.filter((s) => s.indent === Math.min(...found.map((f) => f.indent)));
  const declared = new RegExp(`^\\s*(?:async\\s+)?(?:def|class)\\s+${name}\\b`);
  const assigned = new RegExp(`^\\s*(?:\\w+\\s*,\\s*)*${name}(?:\\s*,\\s*\\w+)*\\s*(?::|=(?!=))`);
  // The last `def` wins over `@overload` stubs; the first assignment is the one that says most.
  const found = least(top.filter((s) => declared.test(s.text))).at(-1) ?? least(top.filter((s) => assigned.test(s.text)))[0];
  if (!found) return null;
  if (!/^\s*class\b/.test(found.text)) {
    return entryLines(raw, found.start, found.end, /^\s*(?:async\s+)?def\b/.test(found.text) ? MAX_SIGNATURE_LINES : MAX_ENTRY_LINES);
  }
  const body = statements.filter((s) => s.scope.at(-1) === found);
  const direct = body.filter((s) => s.indent === body[0].indent);
  const header = entryLines(raw, found.start, found.end, MAX_SIGNATURE_LINES);
  const init = direct.find((s) => /^\s*def\s+__init__\b/.test(s.text));
  const signature = init ? entryLines(raw, init.start, init.end, MAX_SIGNATURE_LINES) : [];
  const fields = direct.filter((s) => /^\s*(?!__)[A-Za-z_]\w*\s*(?::|=(?!=))/.test(s.text))
    .flatMap((s) => entryLines(raw, s.start, s.start, 1));
  // The constructor's parameters matter most, then the class-level fields.
  return byLine([...header, ...signature, ...usedFirst(fields, words, name)].slice(0, MAX_ENTRY_LINES));
}

/** Whether `owner` (a `def`, a `class`, or undefined for the module) gives `name` a value other than by importing it. */
function pythonBinds({ statements }, owner, name) {
  const binds = new RegExp([
    // An assignment, also after `if x:` on one line, in a chain, or to several targets.
    `^\\s*(?:(?:if|elif|else|for|while|with|try|except|finally)\\b.*:\\s*)?(?:[\\w.]+\\s*=\\s*)*[(\\[]?\\s*(?:\\*?\\w+\\s*,\\s*)*\\*?${name}\\b(?:\\s*,\\s*\\*?\\w+)*\\s*,?\\s*[)\\]]?\\s*(?::[^=\\n]*)?=(?!=)`,
    `^\\s*(?:async\\s+)?(?:def|class)\\s+${name}\\b`,
    `\\bfor\\s[^:]*?\\b${name}\\b[^:]*?\\sin\\b`,
    `\\bas\\s+${name}\\b`,
    `\\b${name}\\s*:=`,
  ].join('|'));
  const parameter = new RegExp(`(?:\\(|,)\\s*\\*{0,2}${name}\\s*(?=[,:=)])`);
  return Boolean(owner && isPythonFunction(owner) && parameter.test(owner.text)) || statements.some((s) =>
    s.scope.at(-1) === owner && !/^\s*(?:from|import)\b/.test(s.text) && binds.test(s.text));
}

const isPythonFunction = (statement) => /^\s*(?:async\s+)?def\b/.test(statement.text);

/** Answers `check(scope, name)` once per pair: a function can use one name thousands of times. */
function oncePerScope(check) {
  const byScope = new Map();
  return (scope, name) => {
    if (!byScope.has(scope)) byScope.set(scope, new Map());
    const known = byScope.get(scope);
    if (!known.has(name)) known.set(name, check(scope, name));
    return known.get(name);
  };
}

function pythonUses(rel, added, reader, parsed, words, report) {
  const file = parsed(rel);
  if (!file) return;
  const index = { fileSet: reader };
  const namesOf = (path, src) => {
    const names = new Map();
    const stars = [];
    pythonImports(path, src, index, (local, target, name) => {
      if (local === '*') {
        if (target) stars.push(target);
      } else names.set(local, { target, name });
    });
    return { names, stars };
  };
  // A function-local import binds in that function, and class imports bind in the class
  // body. Neither should replace a module import used elsewhere.
  const imports = new Map();
  for (const statement of file.statements) {
    if (!/\bimport\b/.test(statement.text)) continue;
    const { names } = namesOf(rel, statement.text);
    if (!names.size) continue;
    const scope = statement.scope.at(-1);
    if (!imports.has(scope)) imports.set(scope, new Map());
    for (const [local, binding] of names) {
      const known = imports.get(scope).get(local);
      // Two branches can import one name from different places; neither is certain.
      const same = !known || (known.target === binding.target && known.name === binding.name);
      imports.get(scope).set(local, same ? binding : { target: null, name: null });
    }
  }
  if (!imports.size) return;
  const roots = new Set([...imports.values()].flatMap((names) => [...names.keys()].map((local) => local.split('.')[0])));

  // `__init__.py` may only re-export the name; follow that one hop.
  const locate = (target, name) => {
    const lines = parsed(target) && pythonDefinition(parsed(target), name, words);
    if (lines) return { path: target, name, lines };
    if (posix.basename(target) !== '__init__.py' || !parsed(target)) return null;
    const { names, stars } = namesOf(target, reader.read(target));
    const hit = names.get(name);
    const places = hit ? [[hit.target, hit.name]] : stars.map((star) => [star, name]);
    for (const [path, original] of places) {
      const found = path && original && parsed(path) && pythonDefinition(parsed(path), original, words);
      if (found) return { path, name: original, lines: found };
    }
    return null;
  };

  const binds = oncePerScope((owner, name) => pythonBinds(file, owner, name));
  for (const statement of file.statements) {
    if (/^\s*(?:from|import)\b/.test(statement.text)) continue;
    // A class namespace is visible in its own body, but it does not enclose a method.
    const scope = [...statement.scope].reverse();
    const visible = [...scope.filter((owner, i) => i === 0 || isPythonFunction(owner)), undefined];
    for (let i = statement.start; i <= statement.end; i += 1) {
      if (!added.has(i + 1)) continue;
      for (const match of file.lines[i].matchAll(/(?<![\w.])[A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*/g)) {
        const parts = match[0].split(/\s*\.\s*/);
        if (!roots.has(parts[0])) continue;
        const before = file.lines[i].slice(0, match.index);
        // A keyword argument, an assignment target and a new definition are not uses.
        if (/\b(?:def|class)\s+$/.test(before)) continue;
        if (parts.length === 1 && /^\s*=(?!=)/.test(file.lines[i].slice(match.index + match[0].length))) continue;
        if (isPythonFunction(statement) && binds(statement, parts[0])) continue;
        let binding;
        let length;
        for (const owner of visible) {
          // A reassignment can replace the import, so its signature may be the wrong one.
          if (binds(owner, parts[0])) break;
          const names = imports.get(owner);
          for (length = parts.length; names && length > 0; length -= 1) {
            binding = names.get(parts.slice(0, length).join('.'));
            if (binding) break;
          }
          if (binding) break;
        }
        if (!binding?.target) continue;
        let { target, name } = binding;
        if (name === null) {
          let rest = parts.slice(length);
          if (rest.length > 1 && posix.basename(target) === '__init__.py') {
            const submodule = posix.join(posix.dirname(target), `${rest[0]}.py`);
            if (reader.has(submodule)) [target, rest] = [submodule, rest.slice(1)];
          }
          [name] = rest;
        }
        if (name) report(locate(target, name));
      }
    }
  }
}

/** Top-level Go names (no methods) with the lines that declare them. */
function goDeclarations(src, words) {
  const raw = src.split('\n');
  const tokens = langTokens('.go', raw);
  const codeLines = new Set(tokens.map((token) => token.line));
  const source = raw.map((line, i) => (codeLines.has(i + 1) ? line : ''));
  const found = new Map();
  const add = (name, from, to, max) => {
    if (!found.has(name)) found.set(name, entryLines(source, tokens[from].line - 1, tokens[to].line - 1, max));
  };
  // Another package cannot use an unexported field, so only the others are listed.
  const addType = (name, from, to) => {
    const [header, ...body] = entryLines(source, tokens[from].line - 1, tokens[to].line - 1, Infinity);
    if (!found.has(name)) {
      const fields = body.filter(([, text]) => !/^[\p{Ll}_][\p{L}\p{N}_]*(?![\p{L}\p{N}_.])/u.test(text));
      found.set(name, byLine([header, ...usedFirst(fields, words, name).slice(0, MAX_ENTRY_LINES - 1)]));
    }
  };
  // Last token of the statement that starts at `i`.
  const statementEnd = (i) => {
    let depth = 0;
    for (let j = i; j < tokens.length; j += 1) {
      const { t, line } = tokens[j];
      if (t === '(' || t === '[' || t === '{') depth += 1;
      else if (t === ')' || t === ']' || t === '}') depth -= 1;
      if (depth <= 0 && tokens[j + 1]?.line !== line && !/^(?:[-+*/%&|^<>=!.,:]|<<|&&|\|\|)$/.test(t)) return j;
    }
    return tokens.length - 1;
  };
  const spec = (kind, keyword, from, to) => {
    if (kind === 'type') addType(tokens[from].t, keyword, to);
    else add(tokens[from].t, keyword, to, MAX_ENTRY_LINES);
    for (let j = from + 1; kind !== 'type' && tokens[j]?.t === ','; j += 2) add(tokens[j + 1].t, keyword, to, MAX_ENTRY_LINES);
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const { t, line } = tokens[i];
    if (tokens[i - 1]?.line === line || !/^(?:func|type|const|var)$/.test(t)) {
      if (t === '{') i = closingIndex(tokens, i, '{', '}');
      continue;
    }
    if (t === 'func') {
      let j = i + 1;
      const name = tokens[j]?.t === '(' ? null : tokens[j]?.t;
      if (!name) j = closingIndex(tokens, j, '(', ')') + 1;
      // Find the body's brace: parameter lists and `struct{}` results come before it.
      for (; j + 1 < tokens.length; j += 1) {
        const next = tokens[j + 1];
        if (next.t === '(' || next.t === '[') j = closingIndex(tokens, j + 1, next.t, next.t === '(' ? ')' : ']') - 1;
        else if (next.t === '{' && /^(?:struct|interface)$/.test(tokens[j].t)) j = closingIndex(tokens, j + 1, '{', '}') - 1;
        else if (next.t === '{' || next.line !== tokens[j].line) break;
      }
      const brace = tokens[j + 1]?.t === '{';
      if (name) add(name, i, brace ? j + 1 : j, MAX_SIGNATURE_LINES);
      i = brace ? closingIndex(tokens, j + 1, '{', '}') : j;
    } else if (tokens[i + 1]?.t === '(') {
      const close = closingIndex(tokens, i + 1, '(', ')');
      for (let j = i + 2; j < close; j += 1) {
        const end = statementEnd(j);
        spec(t, j, j, end);
        j = end;
      }
      i = close;
    } else if (tokens[i + 1]) {
      const end = statementEnd(i);
      spec(t, i, i + 1, end);
      i = end;
    }
  }
  return found;
}

function goUses(rel, added, reader, goModules, declarations, report) {
  const src = reader.read(rel);
  if (src === null) return;
  const sources = (dir) => [...reader.list(dir).keys()].sort()
    .filter((name) => name.endsWith('.go') && !name.endsWith('_test.go'))
    .map((name) => posix.join(dir, name))
    .filter((path) => !/^\/\/go:build ignore\b/m.test(reader.read(path) ?? '//go:build ignore'));
  const packageName = (dir) => {
    for (const path of sources(dir)) {
      const name = /^package\s+(\w+)/m.exec(reader.read(path).replace(/\/\*[\s\S]*?\*\//g, ''))?.[1];
      if (name) return name;
    }
    return null;
  };
  const packages = new Map();
  goImports(rel, src, { goModules }, (dir, index) => {
    const before = src.slice(src.lastIndexOf('\n', index) + 1, index);
    const alias = /([A-Za-z_]\w*|\.)[^\S\n]+$/.exec(before)?.[1];
    packages.set(alias && alias !== 'import' ? alias : packageName(dir), dir);
  });
  if (!packages.size) return;

  const lines = src.split('\n');
  const tokens = langTokens('.go', lines);
  const functions = indexLangDecls('.go', lines, tokens);
  // A package name is always followed by `.`; any other use in the function is a local.
  const isLocal = oncePerScope((fn, alias) => tokens.some((token, j) =>
    token.t === alias && token.line >= fn.startLine && token.line <= fn.endLine
      && tokens[j - 1]?.t !== '.' && tokens[j + 1]?.t !== '.' && !(tokens[j + 1]?.t === ':' && tokens[j + 2]?.t !== '=')));
  const definitionsByDir = new Map();
  const definition = (dir, name) => {
    if (!definitionsByDir.has(dir)) definitionsByDir.set(dir, new Map());
    const definitions = definitionsByDir.get(dir);
    if (!definitions.has(name)) {
      let match = null;
      for (const path of sources(dir)) {
        const text = reader.read(path);
        const lines = text.includes(name) && declarations(path, text).get(name);
        if (!lines) continue;
        if (match) {
          // Build constraints can select different contracts. An alphabetical choice
          // could show a declaration from a file that the caller cannot use.
          match = null;
          break;
        }
        match = { path, name, lines };
      }
      definitions.set(name, match);
    }
    return definitions.get(name);
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const alias = tokens[i].t;
    const member = tokens[i + 2];
    if (!packages.has(alias) || tokens[i - 1]?.t === '.' || tokens[i + 1]?.t !== '.') continue;
    if (!member || !added.has(member.line) || !/^\p{Lu}/u.test(member.t)) continue;
    const fn = functions.find((d) => d.startLine <= member.line && d.endLine >= member.line);
    if (fn && isLocal(fn, alias)) continue;
    report(definition(packages.get(alias), member.t));
  }
}

// --- Java, Kotlin, Rust and C# ---

const RE_NAME = /^[\p{L}_]/u;
const RE_TYPE_NAME = /^\p{Lu}/u;
const RE_TYPE_WORD = /^(?:class|interface|enum|record|object|struct|trait|union)$/;
// A type's header goes on to the next line after or before one of these.
const RE_HEADER_JOINS = /^(?:[:,.<&=+(]|extends|implements|permits|where|constructor)$/;
const MAX_HEADER_TOKENS = 200;
const RE_CS_VISIBLE = /^(?:public|internal|protected)$/;

/** The code tokens, the types and Rust `impl` blocks, and the other declarations of one file. */
function typedFile(ext, src) {
  const raw = src.split('\n');
  let tokens = langTokens(ext, raw);
  // C#: read `a?.b` and `a!.b` as `a.b`.
  if (ext === '.cs') tokens = tokens.filter(({ t }, i) => !((t === '?' || t === '!') && tokens[i + 1]?.t === '.'));
  const closer = new Map();
  const open = [];
  tokens.forEach(({ t }, i) => {
    if (t === '{') open.push(i);
    else if (t === '}') closer.set(open.pop(), i);
  });
  const firstOnLine = new Map();
  tokens.forEach(({ line }, i) => {
    if (!firstOnLine.has(line)) firstOnLine.set(line, i);
  });
  const types = [];
  tokens.forEach(({ t, line }, i) => {
    const prev = tokens[i - 1]?.t ?? '';
    const impl = ext === '.rs' && t === 'impl' && !/^(?:[:(,<&=+]|->)$/.test(prev);
    if (!impl && !(RE_TYPE_WORD.test(t) && RE_NAME.test(tokens[i + 1]?.t ?? '') && !/^(?:\.|::)$/.test(prev))) return;
    // `object` is a type name in C#, and `where T : class where U` and `record struct X` declare no type here.
    if (ext === '.cs' && (t === 'object' || /^(?:where|class|struct)$/.test(tokens[i + 1]?.t))) return;
    let end = i;
    let depth = 0;
    for (let j = i + 1; j < tokens.length && j < i + MAX_HEADER_TOKENS; j += 1) {
      const next = tokens[j].t;
      if (!depth && j > i + 1 && tokens[j].line > tokens[j - 1].line
          && !RE_HEADER_JOINS.test(next) && !RE_HEADER_JOINS.test(tokens[j - 1].t) && next !== '{') break;
      end = j;
      if (next === '(') depth += 1;
      else if (next === ')') depth -= 1;
      else if (!depth && (next === '{' || next === ';')) break;
    }
    const name = impl ? rustItem(tokens.slice(i, end))?.name : tokens[i + 1].t;
    const last = tokens[closer.get(end) ?? end].line;
    const traitImpl = impl && tokens.slice(i, end).some((token) => token.t === 'for');
    types.push({ name, kind: t, impl, traitImpl, from: line, headerTo: tokens[end].line, to: last });
  });

  // A type that holds another has members, so that only the innermost types list their bodies.
  types.forEach((type, i) => {
    if (types[i + 1]?.from <= type.to && types[i + 1].from > type.from) type.hasMembers = true;
  });
  const headers = new Set(types.map((type) => `${type.from}:${type.name}`));
  const decls = (indexLangDecls(ext, raw, tokens) ?? []).filter((decl) => !headers.has(`${decl.startLine}:${decl.name}`));
  const enclosing = [];
  let next = 0;
  for (const decl of decls) {
    while (next < types.length && types[next].from <= decl.startLine) enclosing.push(types[next++]);
    while (enclosing.length && enclosing.at(-1).to < decl.startLine) enclosing.pop();
    decl.owner = enclosing.at(-1);
    if (decl.owner) decl.owner.hasMembers = true;
  }
  const code = new Set(tokens.map((token) => token.line));
  // A brace on a line of its own says nothing.
  const source = raw.map((line, i) => (code.has(i + 1) && line.trim() !== '{' ? line : ''));
  return { ext, raw, tokens, firstOnLine, types, decls, source };
}

/** The signature of a declaration, or null when other files cannot use it. */
function declarationLines({ ext, tokens, firstOnLine, source }, decl) {
  let i = firstOnLine.get(decl.startLine);
  if (i === undefined) return null;
  const words = new Set();
  for (let depth = 0; i + 1 < tokens.length && tokens[i + 1].line <= decl.endLine; i += 1) {
    const { t } = tokens[i];
    words.add(t);
    if (t === '(') depth += 1;
    else if (t === ')') depth -= 1;
    else if (!depth && (t === '{' || t === '=')) break;
  }
  // A C# member without an access modifier is private, except in an interface.
  if (ext === '.cs' && decl.owner?.kind !== 'interface' && ![...words].some((word) => RE_CS_VISIBLE.test(word))) return null;
  if (words.has('private') || (decl.owner?.impl && !decl.owner.traitImpl && !words.has('pub'))) return null;
  return entryLines(source, decl.startLine - 1, tokens[i].line - 1, MAX_SIGNATURE_LINES);
}

/** A type's header, followed by its fields or variants when it declares nothing else. */
function typeLines({ ext, source }, type, accessed) {
  const header = entryLines(source, type.from - 1, type.headerTo - 1, MAX_SIGNATURE_LINES);
  if (type.hasMembers) return header;
  const shared = ext === '.cs' && /^(?:class|struct)$/.test(type.kind) ? /^(?:public|internal|protected)\b/ : /^(?!private\b)/;
  const body = entryLines(source, type.headerTo, type.to - 1, Infinity).filter(([, text]) => shared.test(text));
  const read = ([, text]) => Number((text.match(/\w+/g) ?? []).some((word) => accessed.has(word)));
  return byLine([...header, ...body.sort((a, b) => read(b) - read(a))].slice(0, MAX_ENTRY_LINES));
}

/**
 * Name -> the definitions it stands for in one file: its types and top-level declarations under
 * their own names, and the members of a type under `Type.member`.
 */
function definitionsOf(file, accessed) {
  const found = new Map();
  const add = (name, lines) => {
    if (lines) found.set(name, [...(found.get(name) ?? []), ...lines].slice(0, MAX_ENTRY_LINES));
  };
  for (const type of file.types) {
    if (!type.impl) add(type.name, typeLines(file, type, accessed));
  }
  for (const decl of file.decls) add(decl.owner ? `${decl.owner.name}.${decl.name}` : decl.name, declarationLines(file, decl));
  return found;
}

/**
 * The import statements of one file: each bound name with the local files its statements
 * resolve to, and the lines that the statements cover.
 */
function importBindings(rel, { raw, tokens }, imports, publicOnly = false) {
  const rust = /\.rs$/i.test(rel);
  const bindings = new Map();
  const lines = new Set();
  const modules = new Set(tokens.flatMap((token, i) => (token.t === 'mod' && tokens[i + 2]?.t === ';' ? [tokens[i + 1].t] : [])));
  for (let i = 0; i < tokens.length; i += 1) {
    const { t, line } = tokens[i];
    if (!(rust ? t === 'use' || (t === 'mod' && tokens[i + 2]?.t === ';') : t === 'import' && tokens[i - 1]?.line !== line)) continue;
    let end = i;
    while (tokens[end + 1] && tokens[end].t !== ';' && (rust || tokens[end + 1].line === line)) end += 1;
    const statement = tokens.slice(i, end + 1);
    const skipped = publicOnly && tokens[i - 1]?.t !== 'pub';
    i = end;
    if (skipped) continue;
    const bind = (bound, name, text) => {
      if (!bound || bound === '_') return;
      if (!bindings.has(bound)) bindings.set(bound, []);
      for (const path of imports(rel, text)) {
        if (path !== rel) bindings.get(bound).push({ path, name });
      }
    };
    if (rust) {
      const useEnd = statement.at(-1).t === ';' ? -1 : statement.length;
      const paths = t === 'mod' ? [statement[1].t]
        : rustUsePaths(statement.slice(1, useEnd).map((token) => token.t).join(' '), { keepAliases: true });
      const indent = /^[^\S\n]*/.exec(raw[line - 1])[0];
      for (const leaf of paths) {
        const [path, alias] = leaf.split(' as ');
        const segments = path.split('::');
        if (segments.at(-1) === 'self') segments.pop();
        const name = segments.at(-1);
        if (!RE_NAME.test(name ?? '')) continue;
        // Supply only the matching child declaration so the reader resolves this leaf alone.
        const child = segments[0];
        const declaration = modules.has(child) ? `mod ${child};\n` : '';
        bind(alias ?? name, name, `${declaration}${indent}use ${segments.join('::')};`);
      }
    } else {
      const spec = statement.slice(statement[1]?.t === 'static' ? 2 : 1).map((token) => token.t);
      if (spec.at(-1) === ';') spec.pop();
      const as = spec.indexOf('as');
      const alias = as < 0 ? null : spec[as + 1];
      const parts = as < 0 ? spec : spec.slice(0, as);
      const name = parts.at(-1);
      if (RE_NAME.test(name ?? '')) bind(alias ?? name, name, `import ${parts.join('')};`);
    }
    for (const token of statement) lines.add(token.line);
  }
  return { bindings, lines };
}

// Read only namespace declarations and unaliased namespace imports from code tokens.
function csharpDirectives(tokens) {
  const directives = [];
  tokens.forEach(({ t, line }, i) => {
    if ((t !== 'using' && t !== 'namespace') || !RE_NAME.test(tokens[i + 1]?.t ?? '')) return;
    const parts = [tokens[i + 1].t];
    let end = i + 2;
    while (tokens[end]?.t === '.' && RE_NAME.test(tokens[end + 1]?.t ?? '')) {
      parts.push(tokens[end + 1].t);
      end += 2;
    }
    const terminator = tokens[end]?.t;
    if (terminator === ';' || (t === 'namespace' && terminator === '{')) {
      directives.push({ kind: t, parts, from: line, to: tokens[end].line });
    }
  });
  return directives;
}

// A C# `using` binds no names. A type is looked up in the files named after it, and bound when
// those that declare it do so in one namespace that this file sees.
function bindNamespaces(rel, { tokens }, named, own, parsed) {
  const visible = new Set(['']);
  const lines = new Set();
  for (const { kind, parts, from, to } of csharpDirectives(tokens)) {
    if (kind === 'using') visible.add(parts.join('.'));
    else parts.slice(0, 16).forEach((part, i) => visible.add(parts.slice(0, i + 1).join('.')));
    for (let line = from; line <= to; line += 1) lines.add(line);
  }
  const bindings = new Map();
  for (const name of new Set(tokens.map((token) => token.t))) {
    const files = named.get(name);
    if (!files || own.has(name)) continue;
    const declaring = files.filter((path) => path !== rel && parsed(path)?.types.has(name) && visible.has(parsed(path).space));
    if (new Set(declaring.map((path) => parsed(path).space)).size === 1) bindings.set(name, declaring.map((path) => ({ path, name })));
  }
  return { bindings, lines };
}

// Java and Kotlin need no import for a type of the same package, so each other type name is
// resolved as if the file imported it from there.
function bindSamePackage(rel, src, { tokens }, imports, own, bindings) {
  const here = /^[ \t\uFEFF]*package[^\S\n]+([\w.]+)/m.exec(src)?.[1];
  if (!here) return;
  for (const name of new Set(tokens.map((token) => token.t))) {
    if (!RE_TYPE_NAME.test(name) || bindings.has(name) || own.has(name)) continue;
    const targets = imports(rel, `import ${here}.${name};`).filter((target) => target !== rel);
    if (targets.length) bindings.set(name, targets.map((path) => ({ path, name })));
  }
}

/**
 * `(name, line)` to the type that the file declares for the variable `name` there: in the
 * enclosing function, or else outside every function. Null unless all declarations agree.
 */
function receiverTypes(ext, { tokens, decls }) {
  const functions = [];
  for (const decl of decls) for (let line = decl.startLine; line <= decl.endLine; line += 1) functions[line] = decl;
  const positions = new Map();
  tokens.forEach(({ t }, i) => {
    if (!positions.has(t)) positions.set(t, []);
    positions.get(t).push(i);
  });
  const at = (i) => tokens[i]?.t ?? '';
  // The first type name of the path that starts at token `i`.
  const named = (i) => {
    while (/^(?:&|mut|dyn|impl|new)$|^'/.test(at(i))) i += 1;
    while (at(i + 1) === '::' && !RE_TYPE_NAME.test(at(i))) i += 2;
    return RE_TYPE_NAME.test(at(i)) ? at(i) : null;
  };
  // What the token at `i` declares its name as: a type, null when unknown, or undefined.
  const declaredAt = (i) => {
    if (at(i + 1) === '->' || at(i - 1) === '|') return null;
    if (ext === '.java' || ext === '.cs') {
      let j = i - 1;
      // `Name?` is a nullable type, unless it is the condition of `a ? b : c`.
      while (j >= i - 40 && (at(j) === '[' || at(j) === ']' || (ext === '.cs' && at(j) === '?' && at(i + 1) !== ':'))) j -= 1;
      if (at(j) === '>') for (let angles = 0; j >= i - 40; j -= 1) {
        angles += at(j) === '>' ? 1 : at(j) === '<' ? -1 : 0;
        if (!angles) { j -= 1; break; }
      }
      const ends = ext === '.cs' ? /^(?:[=;,):{]|=>|in)$/ : /^(?:[=;,):])$/;
      if (!ends.test(at(i + 1)) || !RE_NAME.test(at(j))) return undefined;
      if (at(j) === 'var') return at(i + 1) === '=' && at(i + 2) === 'new' ? named(i + 2) : null;
      return RE_TYPE_NAME.test(at(j)) ? at(j) : undefined;
    }
    if (at(i + 1) === ':') return named(i + 2);
    return /^(?:var|val|let|mut)$/.test(at(i - 1)) ? (at(i + 1) === '=' ? named(i + 2) : null) : undefined;
  };
  const byName = new Map();
  const declarations = (name) => {
    if (byName.has(name)) return byName.get(name);
    const scopes = new Map();
    for (const i of positions.get(name) ?? []) {
      const type = declaredAt(i);
      if (type === undefined) continue;
      const scope = functions[tokens[i].line];
      if (!scopes.has(scope)) scopes.set(scope, new Set());
      scopes.get(scope).add(type);
    }
    byName.set(name, scopes);
    return scopes;
  };
  return (name, line) => {
    const scopes = declarations(name);
    const types = scopes.get(functions[line]) ?? scopes.get(undefined);
    return types?.size === 1 ? [...types][0] : null;
  };
}

function typedUses(rel, added, reader, imports, parsed, named, report) {
  const ext = extname(rel).toLowerCase();
  const src = reader.read(rel);
  if (src === null) return;
  const file = typedFile(ext, src);
  const { tokens } = file;
  const csharp = ext === '.cs';
  const ownTypes = new Set(file.types.filter((type) => !type.impl).map((type) => type.name));
  const own = new Set([...ownTypes, ...file.decls.map((decl) => decl.name)]);
  const { bindings, lines } = csharp ? bindNamespaces(rel, file, named, own, parsed) : importBindings(rel, file, imports);
  if (ext === '.java' || ext === '.kt') bindSamePackage(rel, src, file, imports, own, bindings);
  if (!bindings.size) return;
  const receiver = receiverTypes(ext, file);

  // The one file, of those the statements for `bound` import, that defines `name`. A Rust crate
  // or module root may only re-export it; follow that one hop.
  const locate = (bound, definitionName = ({ name }) => name) => {
    const candidates = new Map();
    const add = (binding) => {
      const { path } = binding;
      const name = definitionName(binding);
      const lines = name && parsed(path)?.definitions.get(name);
      if (!lines) return false;
      candidates.set(`${path}\0${name}`, { path, name, lines });
      return true;
    };
    for (const binding of bindings.get(bound) ?? []) {
      if (!add(binding) && /(?:^|\/)(?:lib|mod)\.rs$/.test(binding.path)) {
        for (const further of parsed(binding.path)?.reexports().get(binding.name) ?? []) add(further);
      }
    }
    return candidates.size === 1 ? candidates.values().next().value : null;
  };
  // `bound.member`, where `bound` is a type or a Rust module.
  const member = (bound, memberName) =>
    locate(bound, ({ name }) => `${name}.${memberName}`) ??
    locate(bound, ({ path, name }) => {
      const module = path.endsWith('/mod.rs') ? posix.basename(posix.dirname(path)) : posix.basename(path, '.rs');
      return module === name ? memberName : null;
    });

  tokens.forEach(({ t, line }, i) => {
    if (lines.has(line) || !RE_NAME.test(t)) return;
    const prev = tokens[i - 1]?.t;
    const dotted = prev === '.' || prev === '::';
    const next = tokens[i + 1]?.t;
    const after = tokens[i + 2];
    if ((next === '.' || next === '::') && after && added.has(after.line) && RE_NAME.test(after.t)) {
      const ownReceiver = dotted && /^(?:this|self)$/.test(tokens[i - 2]?.t);
      // In C# a property often bears the name of a type, so a declared type wins over the name.
      const isProperty = csharp && (receiver(t, line) ?? t) !== t;
      if (!dotted && bindings.has(t) && !ownTypes.has(t) && !isProperty) report(member(t, after.t));
      else if ((!dotted || ownReceiver) && tokens[i + 3]?.t === '(') {
        const type = receiver(t, line);
        if (type && bindings.has(type) && !ownTypes.has(type)) report(member(type, after.t));
      }
    }
    if (dotted || !added.has(line) || !bindings.has(t) || ownTypes.has(t)) return;
    if (prev === 'new') report(locate(t, ({ name }) => `${name}.${name}`));
    // A lower-case name is a function: without a call, it can be a variable that shares the name.
    if (own.has(t) || (!RE_TYPE_NAME.test(t) && !/^[({]$/.test(next))) return;
    // A name bound by a static or function import is a member of the imported type.
    report(locate(t) ?? (next === '(' ? locate(t, ({ path, name }) => {
      const owner = posix.basename(path, extname(path));
      return owner !== name ? `${owner}.${name}` : null;
    }) : null));
  });
}

/**
 * One entry per wanted definition in an untouched file, as { path, name, uses, lines },
 * ordered by path and then by use count. `lines` holds [line number, text] pairs.
 */
export function findConeDependencies(cwd, diff, { changedPaths, fileMap, maxFileBytes }) {
  const sources = changedPaths.filter((path) => /\.(?:py|go|java|kt|rs|cs)$/i.test(path));
  if (!sources.length) return [];
  const reader = checkoutReader(cwd, fileMap, maxFileBytes);
  const changed = new Set(changedPaths);
  const added = addedLines(diff);
  const memo = (build) => {
    const cache = new Map();
    return (path, ...args) => {
      if (!cache.has(path)) cache.set(path, build(path, ...args));
      return cache.get(path);
    };
  };
  const python = memo((path) => {
    const src = reader.read(path);
    return src === null ? null : pythonFile(src);
  });
  // Every name, `.member` and `Owner.member` on the added lines.
  const addedText = diff.match(/^\+.*$/gm)?.join('\n') ?? '';
  const words = new Set([/\w+/g, /\.\w+/g, /(?=\b(\w+\.\w+))/g]
    .flatMap((pattern) => Array.from(addedText.matchAll(pattern), (match) => match[1] ?? match[0])));
  const go = memo((path, src) => goDeclarations(src, words));
  const goModules = sources.some((path) => path.endsWith('.go')) ? goModuleList(cwd, listSources(cwd).goMods) : [];
  const accessed = new Set(addedText.match(/(?<=\.|::)\w+/g));
  const imports = sources.some((path) => /\.(?:java|kt|rs)$/i.test(path)) ? localImportReader(cwd) : null;
  const typed = memo((path) => {
    const src = reader.read(path);
    if (src === null) return null;
    const ext = extname(path).toLowerCase();
    const file = typedFile(ext, src);
    const namespace = ext === '.cs'
      ? csharpDirectives(file.tokens).find(({ kind }) => kind === 'namespace')
      : undefined;
    let reexports;
    return {
      types: new Set(file.types.map((type) => type.name)),
      space: namespace?.parts.join('.') ?? '',
      definitions: definitionsOf(file, accessed),
      reexports: () => (reexports ??= importBindings(path, file, imports, true).bindings),
    };
  });

  // C#: the files under each name, without test files. `Name.Part.cs` holds a part of `Name`.
  const named = new Map();
  if (sources.some((path) => /\.cs$/i.test(path))) {
    for (const path of listSources(cwd, new Set(['.cs'])).paths) {
      if (isTestFilePath(path)) continue;
      const name = posix.basename(path).split('.')[0];
      if (!named.has(name)) named.set(name, []);
      named.get(name).push(path);
    }
  }

  const wanted = new Map();
  const report = (definition) => {
    if (!definition || changed.has(definition.path)) return;
    const key = `${definition.path}\0${definition.name}`;
    if (!wanted.has(key)) wanted.set(key, { ...definition, uses: 0 });
    wanted.get(key).uses += 1;
  };
  for (const rel of sources) {
    if (!added.get(rel)?.size) continue;
    if (rel.endsWith('.go')) goUses(rel, added.get(rel), reader, goModules, go, report);
    else if (/\.(?:java|kt|rs|cs)$/i.test(rel)) typedUses(rel, added.get(rel), reader, imports, typed, named, report);
    else pythonUses(rel, added.get(rel), reader, python, words, report);
  }
  return [...wanted.values()].sort((a, b) =>
    a.path.localeCompare(b.path) || b.uses - a.uses || a.lines[0][0] - b.lines[0][0]);
}

/** Path -> the cone lines of its wanted definitions, at most MAX_LINES_PER_FILE. */
export function coneDependencyLines(cwd, diff, options) {
  const byPath = new Map();
  for (const { path, lines } of findConeDependencies(cwd, diff, options)) {
    const out = byPath.get(path) ?? [];
    byPath.set(path, [...out, ...lines.map(([n, text]) => `  L${n}: ${text}`)].slice(0, MAX_LINES_PER_FILE));
  }
  return byPath;
}
