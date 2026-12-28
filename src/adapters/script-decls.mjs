// Declaration readers for Lua, shell, PowerShell, SQL, CSS/SCSS and HTML, used by lang-decls.mjs.
// Every one returns [] when anything is left open.

const lineBreaks = (text) => text.split('\n').length - 1;

const entry = (lines, name, startLine, endLine, at = startLine) => ({
  name, startLine, endLine,
  // A minified line is cut before it is trimmed.
  sig: lines.slice(startLine - 1, at).map((l) => l.slice(0, 200).trim()).join(' ').replace(/\s*[{(]$/, '').slice(0, 88),
});

// Every match of `pattern`, which must leave nothing out, with its line.
function* linedMatches(text, pattern) {
  let line = 1;
  for (const { 0: t, index } of text.matchAll(pattern)) {
    yield { t, line, index };
    line += lineBreaks(t);
  }
}

// Blanks, comments, long strings, strings, words and the rest. A comment or string that
// does not end is left as its opening alone.
const LUA = /\s+|--\[(=*)\[[\s\S]*?\]\1\]|--\[=*\[|--.*|\[(=*)\[[\s\S]*?\]\2\]|\[=*\[|"(?:[^"\\\n]|\\z\s*(?!\s)|\\(?!z)[\s\S])*"|'(?:[^'\\\n]|\\z\s*(?!\s)|\\(?!z)[\s\S])*'|[\w\u0080-\uffff]+|\.{2,3}|[=~<>]=|::|[\s\S]/g;
const LUA_CLOSE = new Map([['(', ')'], ['{', '}'], ['[', ']'], ['if', 'end'], ['do', 'end'], ['function', 'end'], ['repeat', 'until']]);
const LUA_ENDS = new Set(LUA_CLOSE.values());

function luaDecls(lines) {
  const tokens = [];
  for (const token of linedMatches(lines.join('\n').replace(/^#.*/, ''), LUA)) {
    if (/^(?:["']|(?:--)?\[=*\[)$/.test(token.t)) return [];
    if (!/^(?:\s|--)/.test(token.t)) tokens.push(token);
  }
  const t = (i) => tokens[i]?.t ?? '';
  const decls = [];
  const stack = []; // open blocks and brackets

  // The name and first line of the function at `i`, or nothing for an anonymous one.
  const declared = (i) => {
    let from = i;
    let to = i + 1;
    if (t(to) !== '(') {
      while (t(to + 1) === '.' || t(to + 1) === ':') to += 2;
    } else {
      // `a.b = function`, or a field of the table that the file returns or assigns.
      if (t(i - 1) !== '=') return null;
      from = i - 2;
      while (t(from - 1) === '.') from -= 2;
      if (!/^[A-Za-z_]/.test(t(from))) return null;
      const field = stack.at(-1)?.close === '}';
      if (field ? !(stack.length === 1 && stack[0].module && /^[{,;]$/.test(t(from - 1))) : t(from - 1) === ',') return null;
      to = i - 2;
    }
    const name = tokens.slice(from === i ? i + 1 : from, to + 1).map((token) => token.t).join('');
    return { name, line: tokens[t(from - 1) === 'local' ? from - 1 : from].line };
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const word = tokens[i].t;
    const close = LUA_CLOSE.get(word);
    if (close) {
      const found = word === 'function' && !stack.some((frame) => frame.function) && declared(i);
      const module = word === '{' && !stack.length && /^(?:return|=)$/.test(t(i - 1));
      stack.push({ close, function: word === 'function', module, ...found });
    } else if (LUA_ENDS.has(word)) {
      const frame = stack.pop();
      if (frame?.close !== word) return [];
      if (frame.name) decls.push(entry(lines, frame.name, frame.line, tokens[i].line));
    }
  }
  return stack.length ? [] : decls;
}

// What one step reads in code, in "…", in ${…} and in ((…)).
const SHELL = {
  code: /\\[\s\S]|\$'(?:[^'\\]|\\[\s\S])*'|'[^']*'|\$\(\(|\(\(|\$\(|\$\{|<<<|<<-?|;;&?|;&|[\n;&|()<>"`]|[ \t\r]+|(?:[^\s\\'"`$;&|()<>]|\$(?![({']))+|\$/y,
  '"': /\\[\s\S]|\$\(\(|\$\(|\$\{|[`"]|[^"\\$`]+|\$/y,
  '}': /\\[\s\S]|\$'(?:[^'\\]|\\[\s\S])*'|'[^'\n]*'|\$\(\(|\$\(|\$\{|[`"}]|[^}\\'"`$]+|[$']/y,
  '))': /\\[\s\S]|\$\(\(|\$\(|\$\{|[`"()]|[^\\$`"()]+|\$/y,
};
const SHELL_OPENS = { '$((': '))', '((': '))', '$(': ')', '${': '}', '"': '"', '`': '`' };
// Words after which a `{` or `}` is still a keyword.
const SHELL_LEADS = /^(?:then|do|else|elif|if|while|until|time|fi|done|!)$/;

function shellDecls(lines) {
  const text = `${lines.join('\n')}\n`;
  const decls = [];
  const stack = [{}];
  const heredocs = [];
  let line = 1;
  let command = true; // a keyword or function name may stand here
  let header = null; // a function header waiting for its body
  let i = 0;
  const read = (pattern) => {
    pattern.lastIndex = i;
    const found = pattern.exec(text);
    if (found) {
      i += found[0].length;
      line += lineBreaks(found[0]);
    }
    return found;
  };
  const close = () => {
    const frame = stack.pop();
    if (frame.name && !stack.some((outer) => outer.name)) decls.push(entry(lines, frame.name, frame.line, line));
    return frame;
  };

  while (i < text.length) {
    const top = stack.at(-1);
    const mode = SHELL[top.close] ? top.close : 'code';
    if (mode === 'code' && text[i] === '#' && /^[\s;&|()<>]?$/.test(text[i - 1] ?? '')) {
      i = text.indexOf('\n', i);
      continue;
    }
    const t = read(SHELL[mode])?.[0];
    if (!t) return [];
    if (/^[ \t\r]|^\\\n/.test(t)) continue;
    const body = header && t !== '\n' ? header : null;
    if (body) header = null;

    if (t === top.close && (t === '"' || t === '`' || t === '}') && mode !== 'code') {
      stack.pop();
      command = false;
    } else if (mode === '))' && (t === '(' || t === ')')) {
      if (t === '(') stack.push({ close: '))', depth: true });
      else if (top.depth) stack.pop();
      else if (text[i] === ')') {
        stack.pop();
        i += 1;
        command = /^[ \t]*\{\s/.test(text.slice(i, i + 40)); // `for ((…)) {`
      }
      else return [];
    } else if (mode === 'code' && t === '`' && top.close === '`') {
      stack.pop();
      command = false;
    } else if (Object.hasOwn(SHELL_OPENS, t)) {
      command = t === '$(' || t === '`';
      stack.push({ close: SHELL_OPENS[t], value: command });
    } else if (mode !== 'code') {
      continue;
    } else if (t === '\n') {
      for (const { word, tabs } of heredocs.splice(0)) {
        let found;
        do {
          found = read(/([^\n]*)\n/y)?.[1];
          if (found === undefined) return [];
        } while ((tabs ? found.replace(/^\t+/, '') : found) !== word);
      }
      command = true;
    } else if (/^[;&|]/.test(t)) {
      if (top.esac && t.length > 1) top.pattern = true;
      command = true;
    } else if (t === '(') {
      // A case pattern may open with a paren of its own; `@(a|b)` nests.
      if (!top.pattern || /[@?*+!]/.test(text[i - 2])) stack.push({ close: ')', ...body });
      command = true;
    } else if (t === ')') {
      if (top.pattern) top.pattern = false;
      else if (top.close !== ')') return [];
      command = top.esac ? true : !close().value;
    } else if (t === '<<' || t === '<<-') {
      const word = read(/[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|()<>'"`\\]+))/y);
      if (word) heredocs.push({ word: word[1] ?? word[2] ?? word[3], tabs: t === '<<-' });
      command = false;
    } else if (/^[<>]/.test(t)) {
      command = false;
    } else if (command && t === 'case') {
      stack.push({ close: 'esac', esac: true });
      command = false;
    } else if (top.esac && !top.in && t === 'in') {
      top.in = top.pattern = true;
      command = true;
    } else if (command && top.esac && t === 'esac') {
      stack.pop();
    } else if (top.pattern) {
      command = false;
    } else if (command && (t === '{' || t === '}') && /[\s;&|()<>]/.test(text[i])) {
      if (t === '{') stack.push({ close: '{', ...body }); // not `}`, which reads as `${…}`
      else if (top.close !== '{') return [];
      else close();
    } else if (command) {
      const at = line;
      const named = t === 'function' ? read(/[ \t]+([^\s;&|()<>'"`$\\]+)(?:[ \t]*\([ \t]*\))?/y)?.[1]
        : /^[^=$]+$/.test(t) && read(/[ \t]*\([ \t]*\)/y) && t;
      if (named) header = { name: named, line: at };
      else command = SHELL_LEADS.test(t);
    }
  }
  return stack.length === 1 && !heredocs.length ? decls : [];
}

// Blanks, comments, here-strings, strings, `${name}`, escapes, brackets and words.
const PS_CODE = /\s+|<#[\s\S]*?#>|<#|#.*|@"[ \t]*\n(?:[^\n]*\n)*?"@|@'[ \t]*\n(?:[^\n]*\n)*?'@|@["'](?=[ \t]*\n)|'[^']*(?:''[^']*)*'|\$\{[^{}`]*(?:`[\s\S][^{}`]*)*\}|`[\s\S]|--%.*|[(){}[\]"';,|&=<>]|[^\s#(){}[\]"';,|&=<>`][^\s(){}[\]"';,|&=<>`]*|[\s\S]/y;
const PS_TEXT = /`[\s\S]|""|\$\(|"|[^"`$]+|\$/y;
const PS_CLOSE = new Map([['(', ')'], ['{', '}'], ['[', ']']]);

function psDecls(lines) {
  const text = lines.join('\n');
  const tokens = []; // brackets hold the index of their `mate`
  const stack = [];
  let line = 1;
  for (let i = 0; i < text.length; ) {
    const quoted = stack.at(-1)?.close === '"';
    const pattern = quoted ? PS_TEXT : PS_CODE;
    pattern.lastIndex = i;
    const t = pattern.exec(text)?.[0];
    if (!t || /^(?:<#|@["']|')$/.test(t) && !quoted) return [];
    i += t.length;
    if (quoted) {
      if (t === '"') stack.pop();
      else if (t === '$(') stack.push({ close: ')' });
    } else if (t === '"') {
      stack.push({ close: '"' });
      tokens.push({ t, line });
    } else if (!/^(?:\s|#|<#|`\s)/.test(t)) {
      if (PS_CLOSE.has(t)) stack.push({ close: PS_CLOSE.get(t), at: tokens.length });
      else if (t === ')' || t === '}' || t === ']') {
        const open = stack.pop();
        if (open?.close !== t) return [];
        if (open.at === undefined) continue; // the end of `$(` in a string
        tokens[open.at].mate = tokens.length;
        tokens.push({ t, line, mate: open.at });
        continue;
      }
      tokens.push({ t, line });
    }
    line += lineBreaks(t);
  }
  if (stack.length) return [];

  const decls = [];
  const word = (i) => tokens[i]?.t.toLowerCase() ?? '';
  const starts = (i) => !i || tokens[i - 1].line < tokens[i].line || /^[;{}]$/.test(word(i - 1));
  const emit = (from, name, body) => decls.push(
    entry(lines, tokens[name].t, tokens[from].line, tokens[tokens[body].mate].line, tokens[name].line));
  const methods = (i, stop) => {
    for (; i < stop; i += 1) {
      if (word(i) === '(') {
        let body = tokens[i].mate + 1;
        if (word(body) === ':') body = tokens[body + 2]?.mate + 1; // `: base(…)`
        if (word(body) === '{') {
          let from = i - 1;
          while (/^(?:static|hidden|\])$/.test(word(from - 1))) from = word(from - 1) === ']' ? tokens[from - 1].mate : from - 1;
          emit(from, i - 1, body);
          i = tokens[body].mate;
          continue;
        }
      }
      if (PS_CLOSE.has(word(i))) i = tokens[i].mate;
    }
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const keyword = word(i);
    if (!/^(?:function|filter|class)$/.test(keyword) || !starts(i)) continue;
    let body = i + 2;
    if (keyword === 'class') while (body < tokens.length && word(body) !== '{') body += 1;
    else if (word(body) === '(') body = tokens[body].mate + 1;
    if (word(body) !== '{') continue;
    if (keyword === 'class') methods(body + 1, tokens[body].mate);
    else emit(i, i + 1, body);
    i = tokens[body].mate;
  }
  return decls;
}

// Blanks, comments, strings, quoted names, dollar bodies, psql commands, words and the rest.
const SQL = /\s+|--.*|\/\*|[eE]'(?:[^'\\]|\\[\s\S]|'')*'|'[^']*(?:''[^']*)*'|"[^"]*(?:""[^"]*)*"|(\$(?:[A-Za-z_]\w*)?\$)[\s\S]*?\1|\$(?:[A-Za-z_]\w*)?\$|\\;|\\.*|[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*|\d+|[\s\S]/y;
const SQL_PREFIX = /^(?:or|replace|global|local|temp|temporary|unlogged|recursive|materialized|constraint)$/;

function sqlDecls(lines) {
  const text = lines.join('\n');
  const found = [];
  let statement = [];
  let parens = 0;
  let atomic = 0; // open BEGIN ATOMIC and CASE blocks
  let line = 1;
  let i = 0;
  const skipTo = (end) => { // moves past a match of `end`, or returns false
    end.lastIndex = i;
    if (!end.test(text)) return false;
    line += lineBreaks(text.slice(i, end.lastIndex));
    i = end.lastIndex;
    return true;
  };
  const finish = () => {
    const words = statement.map(({ t }) => t.toLowerCase());
    let k = 1;
    while (SQL_PREFIX.test(words[k])) k += 1;
    const kind = words[0] === 'create' && /^(?:table|view|function|procedure|trigger|type)$/.test(words[k]) && words[k];
    if (!kind || line - statement[0].line < 2) return;
    // Dialects with bare bodies hold `;` of their own, so a routine must show how it ends.
    if (/^(?:function|procedure)$/.test(kind) && !words.some((w) => w === 'return' || w === 'atomic' || /^e?'|^\$/.test(w))) return;
    if (words.includes('begin') && !words.includes('atomic')) return;
    if (kind === 'trigger' && !words.includes('execute')) return;
    k += words[k + 1] === 'if' ? 4 : 1;
    let name = statement[k]?.t ?? '';
    for (; words[k + 1] === '.'; k += 2) name += `.${statement[k + 2]?.t ?? ''}`;
    found.push({ kind, ...entry(lines, name, statement[0].line, line, statement[k]?.line) });
  };
  while (i < text.length) {
    SQL.lastIndex = i;
    const t = SQL.exec(text)[0];
    i += t.length;
    if (t === '/*') {
      for (let depth = 1; depth; ) {
        if (!skipTo(/\/\*|\*\//g)) return [];
        depth += text[i - 1] === '*' ? 1 : -1;
      }
      continue;
    }
    if (/^(?:'|"|\$(?:[A-Za-z_]\w*)?\$)$/.test(t)) return [];
    // Of the psql commands, only `\;` and the `\g` family end a statement.
    if (!/^(?:\s|--|\\(?!;|g(?:set|exec|x)?\b))/.test(t)) {
      if ((t === ';' || t[0] === '\\') && parens <= 0 && !atomic) {
        finish();
        const copied = statement[0]?.t.toLowerCase() === 'copy' && statement.some((w) => w.t.toLowerCase() === 'stdin');
        statement = [];
        if (copied && !skipTo(/^\\\.$/gm)) return [];
      } else {
        const lower = t.toLowerCase();
        // Dialects that need no `;` leave the statement before without a certain end.
        if (/^(?:create|go)$/.test(lower) && statement.length && statement.at(-1).line < line && parens <= 0 && !atomic &&
            (lower === 'create' || lines[line - 1].trim().length === 2)) statement = [];
        if (t === '(') parens += 1;
        else if (t === ')' && (parens -= 1) < 0) return [];
        else if (lower === 'atomic' && statement.at(-1)?.t.toLowerCase() === 'begin') atomic = 1;
        else if (atomic && (lower === 'case' || lower === 'begin')) atomic += 1;
        else if (atomic && lower === 'end') atomic -= 1;
        statement.push({ t, line });
      }
    }
    line += lineBreaks(t);
  }
  if (parens || atomic) return [];
  const functions = found.some(({ kind }) => kind === 'function' || kind === 'procedure');
  return found.map(({ kind, ...decl }) => (functions && (kind === 'table' || kind === 'type') ? { ...decl, minor: true } : decl));
}

// Blanks, comments, strings, unquoted url(), interpolation, words and the rest.
const CSS_TOKENS = /\s+|\/\*[\s\S]*?\*\/|\/\*|'(?:[^'\\\n]|\\[\s\S])*'|url\(\s*[^\s"'()#][^\s()]*\s*\)|#\{|\\[\s\S]|[\w-]+|[\s\S]/;
const CSS_STRING = /"(?:[^"\\\n]|\\[\s\S])*"/;
// A hash followed by an opening brace can only start interpolation inside an SCSS string.
const SCSS_STRING = /"(?:#\{(?:[^{}"']|"[^"\n]*"|'[^'\n]*')*\}|[^"#\\\n]|#(?!\{)|\\[\s\S])*"/;
const SCSS_COMMENT = /\/\/.*/;
const CSS = new RegExp([CSS_STRING, CSS_TOKENS].map((pattern) => pattern.source).join('|'), 'g');
const SCSS = new RegExp([SCSS_COMMENT, SCSS_STRING, CSS_TOKENS].map((pattern) => pattern.source).join('|'), 'g');
const CSS_GROUP_LINES = 60; // a longer @media, @layer or @supports block is listed by its rules

function cssDecls(lines, comments = CSS) {
  const text = lines.join('\n');
  const root = { close: null, rules: [] };
  const stack = [root];
  let head = null; // the first token of the statement being read
  for (const token of linedMatches(text, comments)) {
    const { t, line, index } = token;
    if (/^(?:\s|\/\*[\s\S]|\/\/.)|^\/\/$/.test(t)) continue;
    if (t === '"' || t === "'" || t === '/*') return [];
    const top = stack.at(-1);
    if (t === '{' || t === '#{' || t === '(') {
      const block = t === '{' && !top.inline;
      stack.push({ close: t === '(' ? ')' : '}', inline: t !== '{' || top.inline, rules: [], ...(block && { head: head ?? token, at: line, index }) });
      head = block ? null : head ?? token;
    } else if (t === '}' || t === ')') {
      if (top.close !== t) return [];
      stack.pop();
      if (!top.head) continue;
      const name = text.slice(top.head.index, top.index).replace(/\/\*[\s\S]*?\*\/|\s\/\/.*/g, '').replace(/\s+/g, ' ').trim();
      stack.at(-1).rules.push({ ...entry(lines, name, top.head.line, line, top.at), rules: top.rules });
      head = null;
    } else if (t === ';' && !top.inline) head = null;
    else head ??= token;
  }
  if (stack.length > 1) return [];
  const listed = (rules) => rules.flatMap(({ rules: inner, ...rule }) => (
    /^@(?:media|layer|supports)\b/i.test(rule.name) && rule.endLine - rule.startLine >= CSS_GROUP_LINES && inner.length
      ? listed(inner) : [rule]));
  const decls = listed(root.rules);
  const callable = (decl) => /^@(?:mixin|function)\b/.test(decl.name);
  return decls.some(callable) ? decls.map((decl) => (callable(decl) ? decl : { ...decl, minor: true })) : decls;
}

// Comments, elements that hold raw text, tags with their quoted attributes, and the rest.
const HTML = /<!--[\s\S]*?-->|<!--|<(script|style|textarea|title)(?![\w:-])(?:"[^"]*"|'[^']*'|[^"'<>])*>[\s\S]*?<\/\1\s*>|<\/?[A-Za-z][\w:-]*(?:"[^"]*"|'[^']*'|[^"'<>])*>|[^<]+|</gi;
// The elements worth reading whole. None of them may leave out its end tag.
const HTML_UNITS = /^(?:section|form|table|script|style|nav|header|footer|main|article|template)$/;
const HTML_SPLIT_LINES = 60; // a longer element is listed by the units inside it

function htmlDecls(lines) {
  const open = [{ units: [] }];
  const close = ({ name, line, units }, endLine) => {
    const split = endLine - line >= HTML_SPLIT_LINES && units.length;
    open.at(-1).units.push(...(split || endLine - line < 2 ? units : [entry(lines, name, line, endLine)]));
  };
  for (const { t, line } of linedMatches(lines.join('\n'), HTML)) {
    const [, slash, tag = ''] = /^<(\/?)([A-Za-z][\w:-]*)/.exec(t) ?? [];
    const name = tag.toLowerCase();
    // A raw text element is one token, so a lone opening tag was never closed.
    const raw = !slash && /^(?:script|style|textarea|title)$/.test(name);
    if (t === '<!--' || (raw && !new RegExp(`</${name}\\s*>$`, 'i').test(t))) return [];
    if (!HTML_UNITS.test(name)) continue;
    if (raw) close({ name, line, units: [] }, line + lineBreaks(t));
    else if (!slash) open.push({ name, line, units: [] });
    else if (open.at(-1).name !== name) return [];
    else close(open.pop(), line + lineBreaks(t));
  }
  return open.length === 1 ? open[0].units : [];
}

/** Extension -> (lines) => [{ name, startLine, endLine, sig, minor? }] (1-based, inclusive). */
export const SCRIPT_READERS = {
  '.lua': luaDecls, '.sh': shellDecls, '.bash': shellDecls, '.zsh': shellDecls, '.ps1': psDecls, '.psm1': psDecls,
  '.sql': sqlDecls, '.css': (lines) => cssDecls(lines), '.scss': (lines) => cssDecls(lines, SCSS),
  '.html': htmlDecls, '.htm': htmlDecls,
};
