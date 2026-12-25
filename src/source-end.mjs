// Tells whether source text stops in the middle of something: an open bracket or block, a string
// or a block comment. It reads the text once and never runs or loads it.
//
// This is a small lexer, not a parser. A message about a valid file makes a model damage it, so
// the scan gives up (`null`) as soon as the text does not read as the lexer expects.

import { posix } from 'node:path';

const MAX_CHARS = 256 * 1024;
const PAIRS = { '(': ')', '[': ']', '{': '}' };
const RE_WORD = /[\p{L}\p{N}\p{M}_$]+/uy;
const RE_NUMBER = /\d[\w]*\.?\w*/y;
const RE_RUST_CHAR = /'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]{1,8}\}|.)|[^\\'\n])'/uy;
const RE_RAW_STRING = /(?:r|br|cr)(#{0,255})"/y;
const RE_SIGIL = /~(?:([a-z])|[A-Z][A-Z0-9]*)("""|'''|["'/|([{<])/y;
const RE_CHAR_LITERAL = /\?(?:\\[^]|[^\\\s])/uy;
const RE_PYTHON_PREFIX = /^(?:[rub]|br|rb|([ft]|[ft]r|r[ft]))$/i;
// A Python statement cannot end in one of these. `*` can: `from module import *`.
const RE_PYTHON_OPEN_END = /(?:[:=+\-/%&|^]|(?<![.\d])\.)$/;
// A slash after these words starts a regular expression. After the last group it can be either.
const RE_JS_OPERATOR_WORD =
  /^(?:return|typeof|instanceof|in|new|delete|void|throw|case|do|else|default|extends)$/;
const RE_JS_CONTEXTUAL_WORD = /^(?:of|yield|await)$/;
const RE_JS_CONDITION_WORD = /^(?:if|while|for|with)$/;

const LANGUAGES = {
  '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.ts': 'ts', '.mts': 'ts', '.cts': 'ts',
  '.py': 'python', '.go': 'go', '.rs': 'rust', '.ex': 'elixir', '.exs': 'elixir',
};

/** The language of a path that `checkSourceEnd` covers. */
export function sourceLanguage(path) {
  return LANGUAGES[posix.extname(path).toLowerCase()];
}

/**
 * Parse fields for a file excerpt, or null when the format is not covered or the text cannot be
 * read with confidence. `parse_ok: true` means that nothing is open at the end, not that the code
 * compiles.
 */
export function checkSourceEnd(path, text) {
  const language = sourceLanguage(path);
  if (!language || text.length > MAX_CHARS) return null;
  const open = findOpen(language, text);
  if (!open) return null;
  if (!open.length) return { parse_ok: true };
  const { name, at } = open.at(-1);
  const line = text.slice(0, at).split('\n').length;
  const others = open.length > 1 ? `; ${open.length} are open in total` : '';
  const missing = name === 'statement' ? 'complete' : 'closed';
  return { parse_ok: false, parse_error: `the file ends before the ${name} on line ${line} is ${missing}${others}` };
}

// What is still open at the end of the text, outermost first, or null when unsure.
function findOpen(language, text) {
  const js = language === 'js' || language === 'ts';
  const elixir = language === 'elixir';
  const python = language === 'python';
  const end = text.length;
  const stack = [];
  let i = text.startsWith('#!') && text[2] !== '[' ? lineEnd(0) : 0;
  let last = 0; // end of the last token that is not a comment
  let word = ''; // the last token, when it is a word
  // JavaScript only: whether the last token ends a value, so that `/` divides. null is unknown.
  let value = false;

  function lineEnd(from) {
    const at = text.indexOf('\n', from);
    return at === -1 ? end : at;
  }
  const startsLine = at => {
    while (text[at - 1] === ' ' || text[at - 1] === '\t') at--;
    return !at || text[at - 1] === '\n';
  };
  const match = re => {
    re.lastIndex = i;
    return re.exec(text);
  };
  const openAtEnd = (name, at) => [...stack, { name, at }];
  // Position after the closing quote, `end + 1` when there is none, or -1 for a line break.
  const skipQuoted = (from, quote, multiline = false) => {
    for (let at = from; at < end; at++) {
      if (text[at] === '\\') at++;
      else if (text[at] === '\n' && !multiline) return -1;
      else if (text.startsWith(quote, at)) return at + quote.length;
    }
    return end + 1;
  };

  while (i < end) {
    const c = text[i];
    const top = stack.at(-1);

    if (top?.quote) { // inside a string that can contain code
      if (c === '\\') i += 2;
      else if (text.startsWith(top.quote, i) && (!top.heredoc || startsLine(i))) {
        i += top.quote.length;
        stack.pop();
        value = true;
        word = '';
        last = i;
      } else if (top.code && text.startsWith(top.code, i)) {
        stack.push({ close: '}', name: `"${top.code}"`, at: i });
        i += top.code.length;
        value = false;
        word = '';
      } else i++;
      continue;
    }

    if (/\s/.test(c)) { i++; continue; }
    if ((python || elixir) ? c === '#' : c === '/' && text[i + 1] === '/') {
      i = lineEnd(i);
      continue;
    }
    if (!python && !elixir && c === '/' && text[i + 1] === '*') {
      const start = i;
      const mark = language === 'rust' ? /\/\*|\*\//g : /\*\//g; // Rust comments can be nested
      mark.lastIndex = i + 2;
      for (let depth = 1; depth;) {
        const found = mark.exec(text);
        if (!found) return openAtEnd('comment', start);
        depth += found[0] === '/*' ? 1 : -1;
      }
      i = mark.lastIndex;
      continue;
    }

    const start = i;
    const previousWord = word;
    word = '';

    // Literals that only one language has.
    if (language === 'rust') {
      const raw = match(RE_RAW_STRING);
      if (raw) {
        const close = text.indexOf('"' + raw[1], i + raw[0].length);
        if (close === -1) return openAtEnd('string', start);
        i = last = close + 1 + raw[1].length;
        continue;
      }
      if (c === "'") {
        i = last = i + (match(RE_RUST_CHAR)?.[0].length ?? 1); // otherwise a lifetime
        continue;
      }
    }
    if (elixir) {
      const sigil = match(RE_SIGIL);
      const quote = sigil?.[2] ?? /^(?:"""|'''|["'])/.exec(text.slice(i, i + 3))?.[0];
      if (quote) {
        stack.push({
          quote: { ...PAIRS, '<': '>' }[quote] ?? quote,
          heredoc: quote.length === 3,
          code: !sigil || sigil[1] ? '#{' : null,
          name: 'string',
          at: start,
        });
        i += sigil?.[0].length ?? quote.length;
        continue;
      }
      const char = c === '?' && match(RE_CHAR_LITERAL);
      if (char) {
        i = last = i + char[0].length;
        continue;
      }
    }

    if (js && c === '`') {
      stack.push({ quote: '`', code: '${', name: 'template string', at: start });
      i++;
      continue;
    }
    if (language === 'go' && c === '`') {
      const close = text.indexOf('`', i + 1);
      if (close === -1) return openAtEnd('string', start);
      i = last = close + 1;
      continue;
    }
    if (c === '"' || c === "'") {
      const triple = python && text.startsWith(c.repeat(3), i);
      const quote = triple ? c.repeat(3) : c;
      i = skipQuoted(i + quote.length, quote, triple || language === 'rust');
      if (i === -1) return null;
      if (i > end) return openAtEnd('string', start);
      // Since Python 3.12 the code in an f-string can contain the same quotes.
      if (python && RE_PYTHON_PREFIX.exec(previousWord)?.[1] && last === start &&
          !closesFields(text.slice(start + quote.length, i - quote.length))) return null;
      last = i;
      value = true;
      continue;
    }

    if (js && c === '/') {
      if (value === null) return null;
      if (!value) {
        i = regexEnd(text, i);
        if (i === -1) return null;
        value = true;
      } else {
        i++;
        value = false;
      }
      last = i;
      continue;
    }

    const token = (js && /\d/.test(c) && match(RE_NUMBER)) || match(RE_WORD);
    if (token) {
      word = token[0];
      i += word.length;
      last = i;
      const member = text[start - 1] === '.' && text[start - 2] !== '.';
      if (js) {
        value = member || (RE_JS_CONTEXTUAL_WORD.test(word) ? null : !RE_JS_OPERATOR_WORD.test(word));
        if (member) word = '';
      }
      if (elixir) {
        if (/[?!]/.test(text[i]) && text[i + 1] !== '=') i++;
        const atom = /[:@.]/.test(text[start - 1] ?? '') && text.slice(start - 2, start) !== '::';
        const key = text[i] === ':' && text[i + 1] !== ':';
        if (i - start === word.length && !atom && !key) {
          if (word === 'do' || word === 'fn') stack.push({ close: 'end', name: `"${word}"`, at: start });
          else if (word === 'end' && stack.pop()?.close !== 'end') return null;
        }
      }
      continue;
    }

    i++;
    if (PAIRS[c]) {
      stack.push({ close: PAIRS[c], name: `"${c}"`, at: start, condition: RE_JS_CONDITION_WORD.test(previousWord) });
      value = false;
    } else if (c === ')' || c === ']' || c === '}') {
      if (top?.close !== c) return null;
      stack.pop();
      // `if (x) /re/` against `(x) / 2`, and the end of a block against the end of an object.
      value = c === '}' ? null : !(c === ')' && top.condition);
    } else if (js && (c === '+' || c === '-') && text[i] === c) {
      i++; // `++` and `--` can stand on either side of a value
    } else if (js && c === '!' && value && text[i] !== '=') {
      // TypeScript's `value!`
    } else {
      // JSX has its own rules for text and quotes.
      if (language === 'js' && c === '<' && value !== true && /[\w$>]/.test(text[i] ?? '')) return null;
      value = false;
    }
    last = i;
  }

  if (python && !stack.length && RE_PYTHON_OPEN_END.test(text.slice(Math.max(0, last - 2), last))) {
    return openAtEnd('statement', last - 1);
  }
  return stack;
}

function regexEnd(text, start) {
  let inClass = false;
  for (let i = start + 1; i < text.length && text[i] !== '\n'; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '[') inClass = true;
    else if (text[i] === ']') inClass = false;
    else if (text[i] === '/' && !inClass) return i + 1;
  }
  return -1;
}

function closesFields(body) {
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '{' && !depth && body[i + 1] === '{') i++;
    else if (body[i] === '{') depth++;
    else if (body[i] === '}' && depth) depth--;
  }
  return depth === 0;
}
