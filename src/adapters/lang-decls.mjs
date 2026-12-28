// Declaration index for Go, Rust, C/C++, Java, C#, Kotlin, PHP and JavaScript/TypeScript, and
// through script-decls.mjs for scripts, SQL and markup. A wrong end is worse than no entry, so a
// file that does not balance yields no declarations at all. For all but the last, one pass blanks
// comments, literals and preprocessor lines across the whole file and a second matches braces on
// what is left. JavaScript and TypeScript need regex, template and JSX context, so they have
// their own lexer and statement reader below.

import { SCRIPT_READERS } from './script-decls.mjs';

const GO = { quotes: '"\'`', decl: goDecl };
const RUST = {
  quotes: '"\'', nestedComments: true, multiline: true, lifetimes: true, decl: rustDecl,
  raw: (before) => {
    const m = /(?:^|\W)[bc]?r(#*)$/.exec(before);
    return m && `"${m[1]}`;
  },
};
const C = {
  quotes: '"\'', preprocessor: true, splices: true, digitSeparators: true, decl: cDecl,
  raw: (before, rest) => {
    const m = /(?:^|\W)(?:u8|[uUL])?R$/.test(before) && /^"([^()\\\s]{0,16})\(/.exec(rest);
    return m ? `)${m[1]}"` : null;
  },
};
const JAVA = { quotes: '"\'', textBlocks: true, decl: javaDecl };
// `literal` describes a string that the defaults would misread; `hole` matches what opens an
// interpolation in it. In C#, `{{` is a brace and `{x:…}` ends its code at the colon.
const CSHARP = {
  quotes: '"\'', preprocessor: true, formats: true, decl: csDecl,
  literal: (line, i) => {
    if (line[i] !== '"') return null;
    const prefix = /[$@]*$/.exec(line.slice(Math.max(0, i - 8), i))[0];
    const raw = !prefix.includes('@') && /^"{3,}/.exec(line.slice(i))?.[0];
    if (raw) return { close: raw, spans: true };
    const verbatim = prefix.includes('@');
    return { close: '"', escapes: !verbatim, doubled: verbatim, spans: verbatim, hole: prefix.includes('$') && /\{\{?/y };
  },
};
// Kotlin ends statements at line ends, so literals leave a mark and it has its own reader.
const KOTLIN = {
  quotes: '"\'', nestedComments: true, backticks: true, marksLiterals: true,
  literal: (line, i) => {
    if (line[i] !== '"') return null;
    const raw = line.startsWith('"""', i);
    // In `$$"…"` only `$${` opens an interpolation.
    const dollars = /\$*$/.exec(line.slice(Math.max(0, i - 8), i))[0].length || 1;
    return { close: raw ? '"""' : '"', escapes: !raw, spans: raw, hole: new RegExp(`${'\\$'.repeat(dollars)}\\{`, 'y') };
  },
};
const PHP = {
  quotes: '"\'`', markup: true, hashComments: true, heredocs: true, decl: phpDecl,
  literal: (line, i) => ({ close: line[i], escapes: true, spans: true, hole: line[i] !== "'" && /\{(?=\$)|\$\{/y }),
};

const LANGS = {
  '.go': GO, '.rs': RUST, '.java': JAVA,
  '.c': C, '.h': C, '.cc': C, '.cpp': C, '.cxx': C, '.hpp': C, '.hh': C, '.hxx': C,
  '.cs': CSHARP, '.kt': KOTLIN, '.kts': KOTLIN, '.php': PHP,
};

const TOKEN = /'?[\p{L}_$][\p{L}\p{M}\p{N}_$]*|\d[\w'.]*|::|->|=>|==|!=|<=|>=|<<|&&|\|\||\.\.\.|\S/gu;
// C++ only: `operator==`, `operator()` and the like are one name.
const C_TOKEN = new RegExp(`operator\\b\\s*(?:\\(\\)|\\[\\]|[-+*/%^&|~!=<>,]+)?|${TOKEN.source}`, 'gu');
const IDENT = /^[\p{L}_$]/u;
CSHARP.token = new RegExp(`@[\\p{L}_][\\p{L}\\p{N}_]*|${C_TOKEN.source}`, 'gu');
KOTLIN.token = new RegExp(`\`[^\`]*\`|${TOKEN.source}`, 'gu');
C.token = C_TOKEN;

// A signature needs only the start of a line. Reading a minified line once per function takes seconds.
const startOfLine = (line) => line.slice(0, 400).trim();

// Returns the lines with everything that is not code replaced by spaces (columns kept).
function blankNonCode(lines, lang) {
  let close = null; // delimiter of the open string literal
  let escapes = false;
  let spans = false; // the open literal may cross lines
  let hole = null; // what opens an interpolation in the open literal
  let doubled = false; // a doubled delimiter is part of the open literal
  const holes = []; // the literals around the interpolation being read
  let comment = 0; // block comment depth
  let lineComment = false; // a `//` comment continued by a backslash
  let directive = false; // inside a preprocessor line and its continuations
  let markup = lang.markup; // outside `<?php … ?>`
  let heredoc = null; // matches the line that closes the open heredoc
  const directives = [];
  const code = lines.map((line, row) => {
    const continued = line.endsWith('\\');
    if (lineComment) {
      lineComment = continued;
      directive &&= continued;
      return ' '.repeat(line.length);
    }
    if (lang.preprocessor && !close && !comment && !directive && /^\s*#/.test(line)) {
      directives.push({ row, text: line });
      // Where no backslash continues a directive, nothing in it opens anything.
      if (!lang.splices) return ' '.repeat(line.length);
      directive = true;
    }
    let out = '';
    let kept = 0;
    const blank = (from, to) => {
      out += line.slice(kept, from) + ' '.repeat(Math.min(to, line.length) - from);
      kept = Math.min(to, line.length);
    };
    const put = (at, ch) => {
      blank(at, at);
      out += ch;
      kept = at + 1;
    };
    let i = 0;
    if (heredoc) {
      const end = heredoc.exec(line);
      if (end) heredoc = null;
      i = end ? end[0].length : line.length;
      blank(0, i);
    }
    while (i < line.length) {
      const at = i;
      const ch = line[i];
      if (markup) {
        const tag = /<\?(?:php(?!\w)|=)/i.exec(line.slice(i));
        i = tag ? i + tag.index + tag[0].length : line.length;
        markup = !tag;
      } else if (comment) {
        if (ch === '*' && line[i + 1] === '/') { comment -= 1; i += 2; }
        else if (lang.nestedComments && ch === '/' && line[i + 1] === '*') { comment += 1; i += 2; }
        else i += 1;
      } else if (close) {
        if (hole) hole.lastIndex = i;
        const opened = hole && hole.exec(line)?.[0];
        if (escapes && ch === '\\') i += 2;
        else if (opened) {
          i += opened.length;
          if (opened !== '{{') {
            holes.push({ close, escapes, spans, hole, doubled, depth: 0 });
            close = null;
          }
        } else if (line.startsWith(close, i)) {
          i += close.length;
          if (doubled && line[i] === close) i += 1;
          else {
            // A raw Kotlin string may end in quotes of its own.
            if (lang === KOTLIN && close === '"""') while (line[i] === '"') i += 1;
            close = null;
            if (lang.marksLiterals && !holes.length) {
              blank(at, i - 1);
              put(i - 1, '~');
              continue;
            }
          }
        } else i += 1;
      } else if (lang.markup && ch === '?' && line[i + 1] === '>') {
        // A closing tag also ends the statement.
        put(i, ';');
        markup = true;
        i += 1;
        continue;
      } else if ((ch === '/' && line[i + 1] === '/') || (lang.hashComments && ch === '#' && line[i + 1] !== '[')) {
        lineComment = lang.splices && continued;
        const tag = lang.markup ? line.indexOf('?>', i) : -1;
        i = tag < 0 ? line.length : tag;
      } else if (ch === '/' && line[i + 1] === '*') {
        comment = 1;
        i += 2;
      } else if (lang.heredocs && line.startsWith('<<<', i)) {
        const label = /^<<<[ \t]*["']?([\p{L}_][\p{L}\p{N}_]*)/u.exec(line.slice(i))?.[1];
        if (label) heredoc = new RegExp(`^\\s*${label}(?![\\p{L}\\p{N}_])`, 'u');
        i = label ? line.length : i + 3;
        if (!label) continue;
      } else if (lang.backticks && ch === '`') {
        // A quoted name stays, whatever characters it holds.
        i = line.indexOf('`', i + 1) + 1 || i + 1;
        if (!holes.length) continue;
      } else if (lang.quotes.includes(ch)) {
        const literal = lang.literal?.(line, i);
        if (literal) {
          ({ close, escapes = false, spans = false, hole = null, doubled = false } = literal);
          i += close.length;
        } else {
          const raw = ch === '"' && lang.raw?.(line.slice(Math.max(0, i - 20), i), line.slice(i, i + 20));
          if (ch === "'" && lang.lifetimes && line[i + 1] !== '\\' &&
              line[i + 1 + (line.codePointAt(i + 1) > 0xffff ? 2 : 1)] !== "'") {
            i += 1;
            continue;
          }
          if (ch === "'" && lang.digitSeparators && isInNumber(line, i)) {
            i += 1;
            continue;
          }
          const textBlock = lang.textBlocks && line.startsWith('"""', i);
          close = raw || (textBlock ? '"""' : ch);
          escapes = !raw && ch !== '`';
          spans = Boolean(raw || textBlock || lang.multiline || ch === '`');
          hole = null;
          doubled = false;
          i += textBlock ? 3 : 1;
        }
        if (lang.marksLiterals && !holes.length) {
          put(at, '"');
          blank(at + 1, i);
          continue;
        }
      } else {
        i += 1;
        const inner = holes.at(-1);
        if (!inner) continue;
        if ('([{'.includes(ch)) inner.depth += 1;
        else if (inner.depth) inner.depth -= ')]}'.includes(ch) ? 1 : 0;
        else if (ch === '}' || (lang.formats && ch === ':' && line[i] !== ':' && line[i - 2] !== ':')) {
          ({ close, escapes, spans, hole, doubled } = holes.pop());
        }
      }
      blank(at, i);
    }
    out += line.slice(kept);
    if (close && !spans && !continued) close = null;
    if (!directive) return out;
    directive = continued || comment > 0;
    return ' '.repeat(line.length);
  });
  if (lang.preprocessor) dropUnbalancedBranches(code, directives);
  return code;
}

function isInNumber(line, i) {
  let j = i;
  while (j > 0 && /[\w']/.test(line[j - 1])) j -= 1;
  return /\d/.test(line[j]) && j < i;
}

// `#if` rule: every branch is kept while the branches balance on their own. An `#elif` or
// `#else` branch is blanked when it or the first branch leaves a brace or paren open, so
// only the first branch counts. A `#if 0` branch is always blanked.
function dropUnbalancedBranches(code, directives) {
  const open = [];
  const blank = ([from, to]) => {
    for (let row = from; row < to; row += 1) code[row] = ' '.repeat(code[row].length);
  };
  const unbalanced = ([from, to]) => {
    let braces = 0;
    let parens = 0;
    for (let row = from; row < to; row += 1) {
      for (const ch of code[row]) {
        if (ch === '{') braces += 1;
        else if (ch === '}') braces -= 1;
        else if (ch === '(') parens += 1;
        else if (ch === ')') parens -= 1;
      }
    }
    return braces !== 0 || parens !== 0;
  };
  for (const { row, text } of directives) {
    const word = /^\s*#\s*(\w+)/.exec(text)?.[1];
    if (word === 'if' || word === 'ifdef' || word === 'ifndef') {
      open.push({ marks: [row], dead: /^\s*#\s*if\s+0\b/.test(text) });
    } else if (word === 'else' || word?.startsWith('elif')) {
      open.at(-1)?.marks.push(row);
    } else if (word === 'endif' && open.length) {
      const { marks, dead } = open.pop();
      const ends = [...marks.slice(1), row];
      const branches = marks.map((mark, n) => [mark + 1, ends[n]]);
      if (dead) blank(branches.shift());
      const [first, ...others] = branches;
      if (!first) continue;
      const firstOpen = unbalanced(first);
      for (const branch of others) if (firstOpen || unbalanced(branch)) blank(branch);
    }
  }
}

function tokenize(code, lang) {
  const tokens = [];
  code.forEach((line, row) => {
    for (const m of line.matchAll(lang.token ?? TOKEN)) tokens.push({ t: m[0], line: row + 1 });
  });
  return tokens;
}

export function closingIndex(tokens, from, open, close) {
  let depth = 0;
  for (let i = from; i < tokens.length; i += 1) {
    if (tokens[i].t === open) depth += 1;
    else if (tokens[i].t === close && (depth -= 1) === 0) return i;
  }
  return tokens.length - 1;
}

// Index of the last token of an annotation or attribute starting at `i`, or -1.
function attributeEnd(tokens, i, lang, atStart) {
  const t = tokens[i].t;
  const next = tokens[i + 1]?.t;
  if (lang === CSHARP && atStart && t === '[') return closingIndex(tokens, i, '[', ']');
  if (lang === PHP && t === '#' && next === '[') return closingIndex(tokens, i + 1, '[', ']');
  if (lang === JAVA && t === '@' && next !== 'interface') {
    let j = i + 1;
    while (tokens[j + 1]?.t === '.') j += 2;
    return tokens[j + 1]?.t === '(' ? closingIndex(tokens, j + 1, '(', ')') : j;
  }
  if (lang === RUST && t === '#') {
    const bracket = next === '!' ? i + 2 : i + 1;
    return tokens[bracket]?.t === '[' ? closingIndex(tokens, bracket, '[', ']') : -1;
  }
  if (lang === C && t === '[' && next === '[') return closingIndex(tokens, i, '[', ']');
  if (lang === C && /^(?:__attribute__|__declspec|alignas)$/.test(t) && next === '(') {
    return closingIndex(tokens, i + 1, '(', ')');
  }
  return -1;
}

// Each `*Decl` classifies the `{` that follows `head` inside `parent`: a declaration
// ({ name, at }, `container` when its body holds more declarations), `{ expr: true }` when
// the braces are part of the header itself, or anything else for an ordinary block.

function goDecl(head, parent) {
  const last = head.at(-1)?.t;
  const literalType = last === 'struct' || last === 'interface';
  let i = head[0]?.t === 'func' ? 1 : -1;
  if (i === 1) {
    if (literalType) return { expr: true };
    if (head[i]?.t === '(') i = closingIndex(head, i, '(', ')') + 1;
    return head[i] ? { name: head[i].t, at: head[i] } : {};
  }
  i = head[0]?.t === 'type' ? 1 : parent.typeGroup ? 0 : -1;
  if (i >= 0 && literalType && head[i]) {
    let j = i + 1;
    // Type parameters need two tokens; `[]struct` and `[4]struct` are not struct types.
    if (head[j]?.t === '[') {
      const end = closingIndex(head, j, '[', ']');
      if (end - j > 2) j = end + 1;
    }
    if (j === head.length - 1) return { name: head[i].t, at: head[i] };
  }
  return literalType ? { expr: true } : {};
}

export function rustItem(head) {
  let i = 0;
  while (/^(?:pub|default|unsafe|async|const|extern|auto|safe|gen)$/.test(head[i]?.t)) {
    i += head[i].t === 'pub' && head[i + 1]?.t === '(' ? closingIndex(head, i + 1, '(', ')') - i + 1 : 1;
  }
  const kind = head[i]?.t;
  const at = head[kind === 'macro_rules' ? i + 2 : i + 1];
  if (kind === 'impl') {
    let depth = 0;
    let name = null;
    for (const { t } of head.slice(i + 1)) {
      if (t === '<') depth += 1;
      else if (t === '>') depth -= 1;
      else if (depth) continue;
      else if (t === 'where') break;
      else if (t === 'for') name = null;
      else if (IDENT.test(t) && t !== 'dyn' && t !== 'mut') name = t;
    }
    return { kind, name: name ?? 'impl', at: head[i] };
  }
  if (!/^(?:fn|struct|enum|union|trait|mod|macro_rules)$/.test(kind) || !at || !IDENT.test(at.t)) return null;
  return { kind, name: at.t, at };
}

function rustDecl(head) {
  const item = rustItem(head);
  if (!item) return {};
  // Const generic braces: `Foo<{ N }>` or `const N: usize = { 4 }`.
  if (/^[<=]$/.test(head.at(-1).t)) return { expr: true };
  return { name: item.name, at: item.at, container: /^(?:impl|trait|mod)$/.test(item.kind) };
}

function javaDecl(head, parent) {
  if (parent.constants) return {}; // enum constant bodies are anonymous classes
  let depth = 0;
  let method = null;
  for (let i = 0; i < head.length; i += 1) {
    const t = head[i].t;
    if (t === '(') {
      if (!depth && !method && IDENT.test(head[i - 1]?.t ?? '')) method = head[i - 1];
      depth += 1;
    } else if (t === ')') depth -= 1;
    else if (depth) continue;
    else if (t === '=') return {};
    else if (/^(?:class|interface|enum|record)$/.test(t) && IDENT.test(head[i + 1]?.t ?? '')) {
      return { name: head[i + 1].t, at: head[i + 1], container: true, constants: t === 'enum', record: t === 'record' };
    }
  }
  if (method) return { name: method.t, at: method };
  const last = head.at(-1);
  return parent.record && last?.t === parent.name ? { name: last.t, at: last } : {};
}

const NOT_FUNCTION_NAMES = new Set(['if', 'for', 'while', 'switch', 'catch', 'decltype', 'noexcept', 'throw', 'sizeof', 'requires', 'return']);

function cDecl(head, parent) {
  let angle = 0;
  let parens = 0;
  let name = null;
  let templateName = -1; // `f` in the specialization `f<int>(`
  let key = -1; // class/struct/union/enum keyword
  let colon = -1;
  for (let i = 0; i < head.length; i += 1) {
    const t = head[i].t;
    const prev = head[i - 1]?.t ?? '';
    if (t === '<' && !parens && IDENT.test(prev)) {
      if (!angle) templateName = i - 1;
      angle += 1;
    } else if (t === '>' && angle) angle -= 1;
    else if (angle) continue;
    else if (t === '(') {
      const at = prev === '>' && templateName >= 0 && head[templateName].t !== 'template' ? templateName : i - 1;
      const word = head[at]?.t ?? '';
      if (!parens && name === null && colon < 0 && IDENT.test(word) && !NOT_FUNCTION_NAMES.has(word)) name = at;
      parens += 1;
    } else if (t === ')') parens -= 1;
    else if (parens) continue;
    else if (t === '=') return {};
    else if (t === ':' && colon < 0) colon = i;
    else if (t === 'namespace') {
      return { name: head.slice(i + 1).map((h) => h.t).join('') || t, at: head[i], container: true };
    } else if (key < 0 && /^(?:class|struct|union|enum)$/.test(t)) key = i;
  }
  if (name !== null) {
    // `: member{x}` in a constructor initializer list is not the body.
    if (colon > name && /^(?:>|[\p{L}_$].*)$/u.test(head.at(-1).t)) return { expr: true };
    const prev = head[name - 1]?.t;
    const prefix = prev === '~' || prev === 'operator' ? prev : '';
    return {
      name: `${prefix}${prefix === 'operator' ? ' ' : ''}${head[name].t}`, at: head[name],
      tryBlock: head.at(-1).t === 'try' || head.some((h, i) => h.t === 'try' && head[i + 1]?.t === ':'),
    };
  }
  if (head.length === 1 && head[0].t === 'extern') return { name: 'extern', at: head[0], container: true };
  if (key < 0) return {};
  const tags = head.slice(key + 1, colon > key ? colon : head.length);
  const templated = tags.findIndex((h) => h.t === '<');
  const tag = (templated < 0 ? tags : tags.slice(0, templated))
    .findLast((h) => IDENT.test(h.t) && !/^(?:final|class|struct)$/.test(h.t));
  // An untagged struct nested in another one is just a field of it.
  if (!tag && parent.record) return {};
  const isEnum = head[key].t === 'enum';
  return { name: tag?.t ?? null, at: tag ?? head[key], container: !isEnum, record: !isEnum };
}

// Words before a `(` that are not a method name; the modifiers come before a tuple type.
const CS_NOT_NAMES = new Set([...NOT_FUNCTION_NAMES, ...('foreach lock using fixed when public private protected ' +
  'internal static readonly async ref new unsafe override virtual abstract sealed partial extern required').split(' ')]);

// `arrow` marks an expression-bodied method, which ends at its `;`.
function csDecl(head) {
  let depth = 0;
  let method = null;
  for (let i = 0; i < head.length; i += 1) {
    const t = head[i].t;
    if (t === '(' || t === '[') {
      if (!depth && !method && t === '(') {
        let at = i - 1;
        if (head[at]?.t === '?') at -= 1; // `operator int?(`
        if (head[at]?.t === '>') { // `Name<T>(`
          for (let angles = 0; at >= 0; at -= 1) {
            angles += head[at].t === '>' ? 1 : head[at].t === '<' ? -1 : 0;
            if (!angles) break;
          }
          at -= 1;
        }
        const word = head[at]?.t ?? '';
        if (/^@?[\p{L}_]/u.test(word) && !CS_NOT_NAMES.has(word)) method = head[at];
      }
      depth += 1;
    } else if (t === ')' || t === ']') depth -= 1;
    else if (depth) continue;
    // Braces after these belong to an initializer or an expression body.
    else if (t === '=') return { expr: true };
    else if (t === '=>') return { expr: true, ...(method && { arrow: true, name: method.t, at: method }) };
    else if (!method && t === 'namespace') {
      return { name: head.slice(i + 1).map((h) => h.t).join(''), at: head[i], container: true };
    } else if (!method && /^(?:class|struct|interface|enum|record)$/.test(t) &&
        IDENT.test(head[i + 1]?.t ?? '') && !/^(?:class|struct)$/.test(head[i + 1].t)) {
      return { name: head[i + 1].t, at: head[i + 1], container: true };
    }
  }
  return method ? { name: method.t, at: method } : {};
}

const PHP_MODIFIER = /^(?:public|protected|private|static|abstract|final|readonly)$/i;

function phpDecl(head) {
  // Functions guarded by `if (!function_exists(…))` are still the file's own.
  if (/^(?:if|else|elseif)$/i.test(head[0]?.t)) return { container: true };
  let i = 0;
  while (PHP_MODIFIER.test(head[i]?.t)) i += 1;
  const word = head[i]?.t.toLowerCase();
  if (word === 'function') {
    const at = head[i + 1]?.t === '&' ? head[i + 2] : head[i + 1];
    return IDENT.test(at?.t ?? '') ? { name: at.t, at } : {};
  }
  if (/^(?:class|interface|trait|enum)$/.test(word)) return { name: head[i + 1]?.t, at: head[i], container: true };
  if (word === 'namespace') return { name: head.slice(i + 1).map((h) => h.t).join(''), at: head[i], container: true };
  const anonymous = head.find((h, k) => h.t === 'class' && head[k - 1]?.t === 'new');
  return anonymous ? { name: 'class', at: anonymous, container: true } : {};
}

// --- Kotlin ---

const KT_MODIFIERS = new Set(('public private protected internal open final abstract override suspend inline operator ' +
  'infix tailrec external actual expect data sealed inner enum annotation value companion').split(' '));
const KT_DECLARES = /^(?:fun|val|var|class|interface|object|typealias|init)$/;
// A line that ends, or that begins, with one of these is not the end of an expression.
const KT_OPEN = /^(?:=|\+|-|\*|\/|%|&&|\|\||\.|:|,|->|==|!=|<=|>=|<|else|in|is|as|throw|try|by|if|when)$/;
const KT_LEADS = /^(?:\.|&&|\|\||::|else|as|catch|finally)$/;
// A name or a value. Two or more in a row on one line are operands and infix functions in turn.
const KT_WORD = /^(?!(?:as|is|in|return|throw|else|object)$)[\p{L}\p{N}_`~]/u;

// Declarations are found by keyword. Every other bracketed group is skipped whole, so lambdas,
// initializers, accessors and anonymous objects are never read as members.
function kotlinDecls(tokens, lines) {
  const mate = []; // for each opening bracket, the index of the one closing it
  const openOf = []; // and the reverse
  const open = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const { t } = tokens[i];
    if (t === '(' || t === '[' || t === '{') open.push(i);
    else if (t === ')' || t === ']' || t === '}') {
      const from = open.pop();
      if (tokens[from]?.t !== (t === ')' ? '(' : t === ']' ? '[' : '{')) return [];
      mate[from] = i;
      openOf[i] = from;
    }
  }
  if (open.length) return [];
  const decls = [];
  const t = (i) => tokens[i]?.t ?? '';
  const newLine = (i) => tokens[i].line > tokens[i - 1].line;

  // The `{` or `=` opening the body of the header read up to `i`, else the header's last token.
  // Only a class header goes on to a primary constructor on a later line.
  const headerEnd = (i, stop, isClass) => {
    for (let k = i + 1, angles = 0; k < stop; k += 1) {
      if (t(k) === '{' || t(k) === '=') return k;
      if (t(k) === ';' || KT_DECLARES.test(t(k)) || (newLine(k) && !angles &&
          !/^(?::|,|\.|where|by)$/.test(t(k)) &&
          !(isClass && (/^(?:\(|constructor|@)$/.test(t(k)) || KT_MODIFIERS.has(t(k)))) &&
          !/^(?::|,|\.|->|&|where|by|constructor)$/.test(t(k - 1)))) return k - 1;
      angles += t(k) === '<' ? 1 : t(k) === '>' ? -1 : 0;
      k = mate[k] ?? k;
    }
    return stop - 1;
  };

  const closesCondition = (k) => t(k) === ')' && /^(?:if|when|for|while)$/.test(t(openOf[k] - 1));

  // Whether the line ending at `i` stops at an infix function: 1, 0, or -1 when a bracketed
  // group in the row leaves that open.
  const infixAt = (i) => {
    let row = 1;
    for (let k = i; KT_WORD.test(t(k)) && !newLine(k); k -= 1, row += 1) {
      if (t(k) === '~') k -= 1; // a literal is the marks at its two ends
      if (/^[)\]}]$/.test(t(k - 1)) && !closesCondition(k - 1)) return -1;
      if (!KT_WORD.test(t(k - 1))) break;
    }
    return row % 2 ? 0 : 1;
  };

  // The last token of the expression after the `=` at `i`, or -1 when that is not certain.
  const expressionEnd = (i, stop) => {
    for (let next = i + 1; next < stop && t(next) !== ';'; next = i + 1) {
      // No expression holds a named declaration outside brackets.
      if (/^(?:fun|val|var)$/.test(t(next)) && t(next + 1) !== '(') return t(i) === '=' || !newLine(next) ? -1 : i;
      if (newLine(next) && t(next) !== '~') {
        const last = t(i);
        const word = t(next);
        const at = (last === ')' ? openOf[i] : i) - 2; // of the `@`, when the line ends in an annotation
        const infix = infixAt(i);
        // The shared lexer splits `as?` and keeps `1..` in a single numeric token.
        const continuesOperator = (last === '?' && t(i - 1) === 'as') || /^\d.*\.\.$/.test(last);
        const continues = KT_LEADS.test(word) || (word === '?' && /^[.:]$/.test(t(next + 1))) || infix === 1 ||
          continuesOperator ||
          (t(at) === '@' && (newLine(at) || KT_OPEN.test(t(at - 1)))) ||
          (KT_OPEN.test(last) && !(/^[+-]$/.test(last) && t(i - 1) === last)) ||
          closesCondition(i);
        // A lambda may open on its own line, and `>` may compare or close type arguments.
        if (!continues) {
          const unsure = infix < 0 || word === '{' ||
            (last === '>' && !KT_DECLARES.test(word) && !KT_MODIFIERS.has(word) && word !== '@');
          return unsure ? -1 : i;
        }
      }
      i = mate[next] ?? next;
    }
    return i;
  };

  const emit = (name, at, from, to) => {
    const startLine = tokens[from].line;
    const sig = lines.slice(startLine - 1, tokens[at].line).map(startOfLine).join(' ')
      .replace(/\s*\{$/, '').slice(0, 88);
    decls.push({ name: name.replaceAll('`', ''), startLine, endLine: tokens[to].line, sig });
  };

  // Records the declarations of one body and returns how many there were.
  const walk = (i, stop) => {
    const before = decls.length;
    for (; i < stop; i += 1) {
      if (mate[i] !== undefined) { i = mate[i]; continue; }
      const word = t(i);
      if (t(i - 1) === '::' || t(i - 1) === '.') continue;
      let from = t(i - 1) === 'fun' ? i - 1 : i; // `fun interface`
      // A soft keyword may also be the name that ends the line before.
      while (KT_MODIFIERS.has(t(from - 1)) && (!newLine(from) ||
          (from === 1 || newLine(from - 1)) && !KT_OPEN.test(t(from - 2)))) from -= 1;

      if (word === 'fun' && t(i + 1) !== 'interface') {
        // The name is the word before the parameter list, after any receiver type.
        for (let k = i + 1, angles = 0; k < stop && t(k) !== '{' && t(k) !== '=' && !/^(?:fun|val|var|class)$/.test(t(k)); k += 1) {
          if (t(k) === '<') angles += 1;
          else if (t(k) === '>') angles -= 1;
          else if (t(k) === '(') {
            if (!angles && k > i + 1 && /^[\p{L}_`]/u.test(t(k - 1))) {
              const body = headerEnd(mate[k], stop);
              const end = t(body) === '{' ? mate[body] : t(body) === '=' ? expressionEnd(body, stop) : -1;
              if (end >= 0) emit(t(k - 1), k - 1, from, end);
              i = end >= 0 ? end : body;
              break;
            }
            k = mate[k];
          }
        }
      } else if (word === 'constructor' && t(i + 1) === '(') {
        const after = mate[i + 1] + 1;
        // Anything else after the parameters belongs to a primary constructor.
        if (t(after) === ':' ? !/^(?:this|super)$/.test(t(after + 1)) : t(after) !== '{') continue;
        const body = headerEnd(after - 1, stop);
        if (t(body) === '{') emit(word, i, from, mate[body]);
        i = t(body) === '{' ? mate[body] : body;
      } else if (word === 'class' || word === 'interface' || word === 'object') {
        const named = /^[\p{L}_`]/u.test(t(i + 1)) && !newLine(i + 1);
        if (!named && word === 'object' && t(i - 1) !== 'companion') continue; // anonymous
        const at = named ? i + 1 : i;
        const body = headerEnd(at, stop, true);
        i = body;
        if (t(body) !== '{') continue;
        if (!walk(body + 1, mate[body])) emit(named ? t(at) : 'Companion', at, from, mate[body]);
        i = mate[body];
      }
    }
    return decls.length - before;
  };

  walk(0, tokens.length);
  return decls.sort((a, b) => a.startLine - b.startLine);
}

// `G_DEFINE_TYPE(a, b)` or `BOOST_AUTO_TEST_SUITE(x)` with no `;` is not the start of the
// next definition. Only upper-case names count as such macros.
function followsBareMacroCall(head, token) {
  const last = head.at(-1);
  if (last?.t !== ')' || token.line === last.line || !IDENT.test(token.t)) return false;
  let depth = 0;
  const open = head.findLastIndex((h) => {
    if (h.t === ')') depth += 1;
    else if (h.t === '(') depth -= 1;
    return depth === 0;
  });
  return /^[A-Z][A-Z0-9_]+$/.test(head[open - 1]?.t ?? '');
}

// --- JavaScript and TypeScript ---

const JS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx']);
const JS_MAX_NESTING = 100; // of templates and JSX, which the lexer reads recursively
const CLASS_SPLIT_LINES = 60; // a longer class or namespace is listed by its members

// Sticky patterns, each tried at the lexer position.
const JS_SPACE = /(?:\s+|\/\/.*|\/\*[\s\S]*?\*\/)+/y;
const JS_WORD = /#?[\p{L}\p{Nl}_$][\p{L}\p{N}\p{M}\p{Pc}$\u200c\u200d]*/uy;
const JS_NUMBER = /\.?\d(?:[eE][+-]|[\w.])*/y;
const JS_SOLO = '(){}[];,:'; // never part of a longer token
const JS_PUNCT = /=>|\.\.\.|\?\.(?!\d)|\+\+|--|&&|\|\||\?\?|[\s\S]/y;
const JS_STRING = /'(?:[^'\\\n]|\\[\s\S])*'|"(?:[^"\\\n]|\\[\s\S])*"/y;
const JS_REGEX = /\/(?![*/])(?:[^\\/[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/y;
const JS_TEMPLATE_TEXT = /(?:[^`\\$]|\\[\s\S]|\$(?!\{))*/y;
const JSX_NAME = /[\p{L}_$][\p{L}\p{N}_$.:-]*/uy;
const JSX_STRING = /"[^"]*"|'[^']*'/y;
const JSX_TEXT = /[^<>{}]*/y;

const WORD = /^#?[\p{L}\p{Nl}_$]/u;
const NUMBER = /^\.?\d/;
const VALUE_AFTER = new Set('return typeof instanceof in of new delete void throw case do else yield await default extends'.split(' '));
const BLOCK_AFTER = new Set([')', '=>', ';', '{', '}', '>', 'else', 'do']);
const CLOSERS = new Map([[')', '('], [']', '['], ['}', '{']]);
// Words that cannot end a statement, and words that continue one from a new line.
const OPEN_WORDS = new Set(('const let var new typeof keyof extends implements instanceof in as satisfies export default ' +
  'await delete infer readonly function class enum interface else').split(' '));
const CONTINUE_WORDS = new Set('in instanceof extends implements else catch finally while from'.split(' '));
const DECL_WORDS = new Set('export import const let var function class interface type enum declare abstract namespace async'.split(' '));
// A `{` after one of these opens an object type, not a body.
const TYPE_AFTER = new Set([':', '|', '&', '<', ',', '=>', '(', '[', '?', '=', 'extends', 'is', 'infer', 'keyof', 'readonly']);
const MEMBER_MODIFIERS = new Set('public private protected static readonly abstract override async declare accessor get set *'.split(' '));

// Whether a value may start here, which decides between a regex or JSX element and an operator.
function expectsValue(tokens) {
  const prev = tokens.at(-1);
  if (!prev) return true;
  const { t } = prev;
  if (t === '"' || NUMBER.test(t)) return false;
  if (WORD.test(t)) return VALUE_AFTER.has(t) && tokens.at(-2)?.t !== '.';
  if (t === ')') return prev.opener.control;
  if (t === '}') return !prev.opener.object;
  if (t === '!') return !prev.postfix;
  return t !== ']' && t !== '++' && t !== '--';
}

// Code tokens of the file. A string, template, regex or JSX element is one `"` token, and each
// opening bracket holds the index of its `mate`. Throws SyntaxError on anything unterminated,
// and RangeError past the nesting limit, which also stops the retries in `element`.
function lexJs(text, jsx) {
  let pos = text.startsWith('#!') ? text.indexOf('\n') + 1 || text.length : 0;
  let nesting = 0;
  const notJsx = new Set();
  const match = (pattern) => {
    pattern.lastIndex = pos;
    if (!pattern.test(text)) return null; // `test` allocates no match array
    const from = pos;
    pos = pattern.lastIndex;
    return text.slice(from, pos);
  };
  const fail = () => { throw new SyntaxError('unlexable'); };
  const nest = (read) => {
    nesting += 1;
    if (nesting > JS_MAX_NESTING) throw new RangeError('nested too deeply');
    read();
    nesting -= 1;
  };
  const expect = (literal) => {
    if (!text.startsWith(literal, pos)) fail();
    pos += literal.length;
  };

  // Reads to the end of the text, or to the `}` closing an enclosing `${` or JSX `{`.
  function code(nested) {
    const tokens = [];
    const open = [];
    for (;;) {
      const next = text.charCodeAt(pos);
      if (next <= 32 || next === 47 || next > 127) match(JS_SPACE); // whitespace or `/`
      if (pos >= text.length) {
        if (nested || open.length) fail();
        return tokens;
      }
      const from = pos;
      const ch = text[pos];
      let t = '"';
      let string;
      if (ch === '"' || ch === "'") string = match(JS_STRING) ?? fail();
      else if (ch === '`') nest(template);
      else if (text.startsWith('/*', pos)) fail();
      else if (JS_SOLO.includes(ch)) {
        t = ch;
        pos += 1;
      } else if (!(ch === '/' && expectsValue(tokens) && match(JS_REGEX)) &&
          !(ch === '<' && jsx && expectsValue(tokens) && element())) {
        t = match(JS_WORD) ?? match(JS_NUMBER) ?? match(JS_PUNCT);
      }
      const prev = tokens.at(-1);
      const token = { t, from, to: pos, text: string };
      if (t === '!') token.postfix = prev?.to === from && !expectsValue(tokens);
      if (t === '(' || t === '[' || t === '{') {
        token.control = /^(?:if|while|for|with)$/.test(prev?.t) || (prev?.t === 'await' && tokens.at(-2)?.t === 'for');
        token.object = Boolean(prev) && !BLOCK_AFTER.has(prev.t) && expectsValue(tokens);
        open.push(token);
      } else if (CLOSERS.has(t)) {
        const opener = open.pop();
        if (!opener && nested && t === '}') return tokens;
        if (opener?.t !== CLOSERS.get(t)) fail();
        opener.mate = tokens.length;
        token.opener = opener;
      }
      tokens.push(token);
    }
  }

  function template() {
    pos += 1;
    for (;;) {
      match(JS_TEMPLATE_TEXT);
      if (text[pos] === '`') break;
      expect('${');
      code(true);
    }
    pos += 1;
  }

  // Consumes a JSX element, or nothing when `<` turns out to be something else, such as the
  // type parameters of `<T,>(x: T) => x`.
  function element() {
    const from = pos;
    const outer = nesting;
    if (notJsx.has(from)) return false;
    try {
      nest(jsxElement);
      return true;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      notJsx.add(from);
      pos = from;
      nesting = outer;
      return false;
    }
  }

  function jsxElement() {
    expect('<');
    match(JS_SPACE);
    const name = match(JSX_NAME) ?? '';
    if (name) {
      for (let depth = text[pos] === '<' ? 1 : 0; depth; ) { // type arguments
        pos += 1;
        if (pos >= text.length) fail();
        if (text[pos] === '<') depth += 1;
        else if (text[pos] === '>' && text[pos - 1] !== '=') depth -= 1;
        if (!depth) pos += 1;
      }
      for (;;) {
        match(JS_SPACE);
        if (text.startsWith('/>', pos)) {
          pos += 2;
          return;
        }
        if (text[pos] === '>') break;
        if (text[pos] === '{') {
          pos += 1;
          code(true);
          continue;
        }
        if (!match(JSX_NAME)) fail();
        match(JS_SPACE);
        if (text[pos] !== '=') continue;
        pos += 1;
        match(JS_SPACE);
        if (text[pos] === '{') {
          pos += 1;
          code(true);
        } else if (text[pos] === '<') nest(jsxElement);
        else if (!match(JSX_STRING)) fail();
      }
    }
    expect('>');
    for (;;) {
      match(JSX_TEXT);
      if (text[pos] === '{') {
        pos += 1;
        code(true);
      } else if (text.startsWith('</', pos)) {
        pos += 2;
        match(JS_SPACE);
        if ((match(JSX_NAME) ?? '') !== name) fail();
        match(JS_SPACE);
        expect('>');
        return;
      } else if (text[pos] === '<') nest(jsxElement);
      else fail();
    }
  }

  const tokens = code(false);
  let row = 1;
  let newline = text.indexOf('\n');
  const rowAt = (offset) => {
    for (; newline >= 0 && newline < offset; newline = text.indexOf('\n', newline + 1)) row += 1;
    return row;
  };
  for (const token of tokens) {
    token.line = rowAt(token.from);
    token.end = rowAt(token.to - 1);
  }
  return tokens;
}

// `minor` marks data and type entries, which an outline that cannot show everything drops first.
function jsDecls(tokens, lines, includeNested) {
  const decls = [];
  const t = (i) => tokens[i]?.t ?? '';
  const sameLine = (i) => tokens[i + 1]?.line === tokens[i].end;
  const skip = (i) => tokens[i]?.mate ?? i; // the last token of the group starting at `i`

  const afterAngles = (i, stop) => {
    for (let depth = 0; i < stop; i = skip(i) + 1) {
      if (t(i) === '<') depth += 1;
      else if (t(i) === '>' && (depth -= 1) === 0) return i + 1;
    }
    return stop;
  };

  // Whether a statement without a semicolon ends after token `i`.
  const breaksAfter = (i) => {
    const next = tokens[i + 1];
    if (!next) return true;
    if (next.line === tokens[i].end) return false;
    const s = next.t;
    if (!(WORD.test(s) || NUMBER.test(s) || /^(?:"|@|\+\+|--)$/.test(s)) || CONTINUE_WORDS.has(s)) return false;
    const last = t(i);
    if (last === '>') return DECL_WORDS.has(s); // closes type arguments, or compares
    if (last === '!') return Boolean(tokens[i].postfix);
    if (/^(?:\)|\]|\}|"|\+\+|--)$/.test(last) || NUMBER.test(last)) return true;
    if (!WORD.test(last)) return false;
    return !OPEN_WORDS.has(last) || t(i - 1) === '.' || t(i - 1) === '?.' || (last === 'const' && t(i - 1) === 'as');
  };

  const statementEnd = (i, stop) => {
    for (; i < stop; i += 1) {
      i = skip(i);
      if (t(i) === ';' || breaksAfter(i)) return i;
    }
    return stop - 1;
  };

  // The `{` opening a body after a heritage clause or return type, or -1 when there is none.
  const bodyBrace = (i, stop) => {
    for (; i < stop; i += 1) {
      if (t(i) === '{' && !TYPE_AFTER.has(t(i - 1))) return i;
      i = skip(i);
      if (t(i) === ';' || (t(i + 1) !== '{' && breaksAfter(i))) break;
    }
    return -1;
  };

  // The body after the parameter list opening at `i`, or -1 for an overload or abstract one.
  const functionBody = (i, stop) => {
    if (t(i) !== '(') return -1;
    const after = skip(i) + 1;
    if (t(after) === '{') return after;
    return t(after) === ':' ? bodyBrace(after + 1, stop) : -1;
  };

  // A function, arrow or class, or one call taking one, such as `memo(() => {})`.
  const isFunction = (i, stop, wrapped) => {
    if (t(i) === 'async' && t(i + 1) !== '=>') i += 1;
    if (t(i) === 'class') return true;
    if (t(i) === 'function') {
      while (i < stop && t(i) !== '(') i += 1;
      const body = functionBody(i, stop);
      return body < 0 || t(skip(body) + 1) !== '('; // an immediately called function is not one
    }
    if (WORD.test(t(i)) && t(i + 1) === '=>') return true;
    const params = t(i) === '<' ? afterAngles(i, stop) : i;
    if (t(params) === '(') {
      let after = skip(params) + 1;
      if (t(after) === ':') while (after < stop && t(after) !== '=>') after = skip(after) + 1;
      return after < stop && t(after) === '=>';
    }
    if (wrapped || !WORD.test(t(i))) return false;
    let open = i + 1;
    while ((t(open) === '.' || t(open) === '?.') && WORD.test(t(open + 1))) open += 2;
    if (t(open) === '<') open = afterAngles(open, stop);
    if (t(open) !== '(') return false;
    const close = skip(open);
    if (close < stop - 1 && !/^(?:;|as|satisfies)$/.test(t(close + 1))) return false;
    for (let k = open + 1; k < close; k += 1) {
      if (isFunction(k, close, true)) return true;
      while (k < close && t(k) !== ',') k = skip(k) + 1;
    }
    return false;
  };

  // The token after the `=`, ignoring type parameter defaults in the annotation before it.
  const initializer = (i, end) => {
    for (let angles = 0; i <= end; i = skip(i) + 1) {
      if (t(i) === '<') angles += 1;
      else if (t(i) === '>') angles -= 1;
      else if (t(i) === '=' && !angles) return i + 1;
    }
    return -1;
  };

  const afterDecorators = (i, stop) => {
    while (t(i) === '@') {
      i += 2;
      while (i < stop && t(i) === '.') i += 2;
      if (i < stop && t(i) === '(') i = skip(i) + 1;
      if (i >= stop) throw new SyntaxError('decorator without a declaration');
    }
    return i;
  };

  const emit = (name, at, from, to, minor) => {
    const startLine = tokens[from].line;
    const sig = lines.slice(startLine - 1, tokens[at].line).map(startOfLine).join(' ')
      .replace(/\s*(?:=>\s*)?\{$/, '').slice(0, 88);
    decls.push({ name, startLine, endLine: tokens[to].end, sig, ...(minor && { minor: true }) });
  };

  // For an outline, split only containers too long to be shown whole. Edit hints use
  // both the container and its members to find the innermost declaration at a line.
  const container = (name, at, from, body, members) => {
    const close = skip(body);
    const count = decls.length;
    if (includeNested) emit(name, at, from, close);
    if (includeNested || tokens[close].end - tokens[from].line >= CLASS_SPLIT_LINES) members(body + 1, close);
    if (decls.length === count) emit(name, at, from, close);
  };

  const classMembers = (i, stop) => {
    for (; i < stop; i += 1) {
      const from = afterDecorators(i, stop);
      i = from;
      while (MEMBER_MODIFIERS.has(t(i)) && i + 1 < stop && !/^[(=;:<?!]$/.test(t(i + 1))) i += 1;
      if (t(i) === '{') { i = skip(i); continue; } // static block
      if (t(i) === ';') continue;
      const nameEnd = skip(i);
      const name = tokens.slice(i, nameEnd + 1).map((token) => token.text ?? token.t).join('');
      let params = nameEnd + 1;
      if (t(params) === '?' || t(params) === '!') params += 1;
      if (t(params) === '<') params = afterAngles(params, stop);
      const body = functionBody(params, stop);
      if (body >= 0) {
        const close = skip(body);
        emit(name, i, from, close);
        if (includeNested) walk(body + 1, close);
        i = close;
        continue;
      }
      const end = statementEnd(t(params) === '(' ? skip(params) : nameEnd, stop);
      const value = t(params) === '(' ? -1 : initializer(nameEnd + 1, end);
      if (value >= 0 && isFunction(value, end + 1)) emit(name, i, from, end);
      i = end;
    }
  };

  // Reads the statement at `i`, records it if it declares something, and returns its last token.
  const statement = (i, stop) => {
    const from = afterDecorators(i, stop);
    let k = from;
    if (t(k) === 'export') k += 1;
    const isDefault = k > from && t(k) === 'default';
    if (isDefault) k += 1;
    while (/^(?:declare|abstract|async)$/.test(t(k)) && WORD.test(t(k + 1)) && sameLine(k)) k += 1;
    const word = t(k);
    const named = WORD.test(t(k + 1)) && sameLine(k);

    if (word === 'function') {
      let at = t(k + 1) === '*' ? k + 2 : k + 1;
      const name = WORD.test(t(at)) ? t(at) : null;
      let params = name ? at + 1 : at;
      if (t(params) === '<') params = afterAngles(params, stop);
      const body = functionBody(params, stop);
      if (body < 0) return statementEnd(t(params) === '(' ? skip(params) : k, stop); // overload
      if (!name) at = k;
      const close = skip(body);
      emit(name ?? 'default', at, from, close);
      if (includeNested) walk(body + 1, close);
      return close;
    }
    if (word === 'class' || (word === 'interface' && named)) {
      const at = WORD.test(t(k + 1)) && !/^(?:extends|implements)$/.test(t(k + 1)) ? k + 1 : k;
      const body = bodyBrace(k + 1, stop);
      if (body < 0) return statementEnd(k, stop);
      const name = at > k ? t(at) : 'default';
      if (word === 'class') container(name, at, from, body, classMembers);
      else emit(name, at, from, skip(body), true);
      return skip(body);
    }
    const isEnum = word === 'const' && t(k + 1) === 'enum';
    if ((word === 'enum' && named) || isEnum) {
      const at = k + (isEnum ? 2 : 1);
      if (t(at + 1) === '{') {
        emit(t(at), at, from, skip(at + 1), true);
        return skip(at + 1);
      }
    }
    const isModule = /^(?:namespace|module)$/.test(word) && (named || (t(k + 1) === '"' && sameLine(k)));
    if (isModule || (word === 'global' && t(k + 1) === '{')) {
      let body = k + 1;
      while (body < stop && (WORD.test(t(body)) || t(body) === '.' || t(body) === '"')) body += 1;
      if (t(body) !== '{') return statementEnd(k, stop);
      const name = tokens.slice(isModule ? k + 1 : k, body).map((token) => token.text ?? token.t).join('');
      container(name, k, from, body, walk);
      return skip(body);
    }
    const end = statementEnd(k, stop);
    const long = tokens[end].end - tokens[from].line >= 2;
    if (word === 'type' && named && /^[=<]$/.test(t(k + 2))) {
      if (long) emit(t(k + 1), k + 1, from, end, true);
    } else if (word === 'const' || word === 'let' || word === 'var') {
      const value = initializer(k + 1, end);
      if (value < 0) return end;
      let at = k + 1;
      // A destructuring pattern is named after its first binding.
      if (!WORD.test(t(at))) while (at < skip(k + 1) && !(WORD.test(t(at)) && t(at + 1) !== ':')) at += 1;
      const code = isFunction(value, end + 1);
      if (code || (word === 'const' && long)) emit(t(at), at, from, end, !code);
    } else if (isDefault) {
      const code = isFunction(k, end + 1);
      if (code || long) emit('default', k, from, end, !code);
    }
    return end;
  };

  function walk(i, stop) {
    for (; i < stop; i += 1) i = statement(i, stop);
  }

  walk(0, tokens.length);
  return decls;
}

function indexJsDecls(ext, lines, includeNested) {
  try {
    return jsDecls(lexJs(lines.join('\n'), !/^\.[mc]?ts$/.test(ext)), lines, includeNested);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof RangeError) return [];
    throw error;
  }
}

/**
 * The code as [{ t, line }] with comments and literals gone, or null for other extensions,
 * including JavaScript and TypeScript, which do not use this scanner.
 */
export function langTokens(ext, lines) {
  const lang = LANGS[ext];
  return lang ? tokenize(blankNonCode(lines, lang), lang) : null;
}

/**
 * Returns [{ name, startLine, endLine, sig, minor? }] (1-based, inclusive), or null for
 * other extensions. In JavaScript and TypeScript, includeNested adds inner declarations
 * for callers that look up the declaration containing a line.
 */
export function indexLangDecls(ext, lines, tokens = langTokens(ext, lines), { includeNested = false } = {}) {
  if (JS_EXTENSIONS.has(ext)) return indexJsDecls(ext, lines, includeNested);
  if (Object.hasOwn(SCRIPT_READERS, ext)) return SCRIPT_READERS[ext](lines);
  const lang = LANGS[ext];
  if (!lang) return null;
  if (lang === KOTLIN) return kotlinDecls(tokens, lines);
  const decls = [];
  const stack = [{ container: true, members: 0 }];
  let head = []; // tokens of the statement being read at container level
  let parens = 0;

  const emit = (name, at, endLine) => {
    const startLine = head[0].line;
    const sig = lines.slice(startLine - 1, at.line).map(startOfLine).join(' ')
      .replace(/\s*\{$/, '').slice(0, 88);
    decls.push({ name, startLine, endLine, sig });
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const { t, line } = token;
    const top = stack.at(-1);
    if (t === '{') {
      if (!top.container) {
        stack.push({});
        continue;
      }
      const found = parens > 0 ? { expr: true } : lang.decl(head, top);
      stack.push({ ...found, members: 0, head, parens });
      head = [];
      parens = 0;
    } else if (t === '}') {
      if (stack.length === 1) return [];
      const frame = stack.pop();
      if (frame.expr) {
        ({ head, parens } = frame);
        head.push({ t, line });
        continue;
      }
      if (!stack.at(-1).container) continue;
      if (frame.at) {
        head = frame.head;
        // A function-try-block ends with its last handler.
        while (frame.tryBlock && tokens[i + 1]?.t === 'catch') {
          i = closingIndex(tokens, closingIndex(tokens, i + 2, '(', ')') + 1, '{', '}');
          if (tokens[i].t !== '}') return [];
        }
        if (!frame.members) {
          const after = tokens[i + 1]?.t ?? '';
          emit(frame.name ?? (IDENT.test(after) ? after : 'anonymous'), frame.at, tokens[i].line);
        }
        stack.at(-1).members += frame.members || 1;
      } else if (frame.container) stack.at(-1).members += frame.members;
      head = [];
      parens = 0;
    } else if (top.container) {
      const skip = attributeEnd(tokens, i, lang, !head.length);
      if (skip >= 0) {
        i = skip;
        continue;
      }
      // Go has no semicolons: a new line outside parentheses starts a new statement.
      if (lang === GO && !parens && head.length && line > head.at(-1).line) head = [];
      if (lang === C && !parens && followsBareMacroCall(head, token)) head = [];
      if (lang === GO && t === '(' && head.length === 1 && head[0].t === 'type') {
        top.typeGroup = true;
        head = [];
        continue;
      }
      if (t === '(' || t === '[') parens += 1;
      else if (t === ')' || t === ']') parens -= 1;
      if (parens < 0 && top.typeGroup) {
        top.typeGroup = false;
        head = [];
        parens = 0;
      } else if (t === ';' && parens <= 0) {
        // Rust tuple and unit structs and C# `=>` methods are whole definitions without braces.
        const item = lang === RUST ? rustItem(head) : lang === CSHARP && csDecl(head);
        if (item && (item.kind === 'struct' || item.arrow)) {
          emit(item.name, item.at, line);
          top.members += 1;
        }
        top.constants = false;
        head = [];
        parens = 0;
      } else if (t === ':' && lang === C && /^(?:public|private|protected|signals|slots|Q_SIGNALS|Q_SLOTS)$/.test(head.at(-1)?.t)) {
        head = [];
      } else {
        head.push(token);
      }
    }
  }
  return stack.length === 1 ? decls.sort((a, b) => a.startLine - b.startLine) : [];
}
