import { introduced, previousText } from './edit-evidence.mjs';

// Static evidence only. Do not import project code, run a package manager
// or inspect database state to decide whether to offer migration guidance.
const ignored = /(?:^|\/)(?:examples?|samples?|docs?|spec|fixtures?|templates?|\.venv|venv|site-packages)\//i;
const withoutDocstrings = text => text.replace(/("""|''')[\s\S]*?(?:\1|$)/g, '');
const djangoRequirement = /^django(?:\[[\w,.-]+\])?(?:\s*(?:==|!=|~=|>=?|<=?)\s*[\w.*+-]+(?:,\s*(?:==|!=|~=|>=?|<=?)\s*[\w.*+-]+)*)?$/i;

// Match a complete literal array, including the closing bracket. A
// requirements string can itself contain a comma and extras in brackets.
function hasDjango(list) {
  const item = /\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')\s*(,|\])/y;
  let found = false;
  let next;
  while ((next = item.exec(list))) {
    found ||= djangoRequirement.test(next[1] ?? next[2]);
    const rest = list.slice(item.lastIndex);
    if (next[3] === ']') return found && /^[ \t]*(?:\r?\n|$)/.test(rest);
    if (/^\s*\][ \t]*(?:\r?\n|$)/.test(rest)) return found;
  }
  return false;
}

function djangoDependency(text) {
  // A tool section or dev extra mentioning Django does not establish an app.
  const sections = withoutDocstrings(text).replace(/#[^\n]*/g, '').split(/(?=^[ \t]*\[[\w.-]+\][ \t]*$)/m);
  for (const section of sections) {
    if (/^\s*\[tool\.poetry\.dependencies\][ \t]*(?:\r?\n|$)/.test(section) &&
        /^[ \t]*django\s*=\s*(["'])[^"'\r\n]+\1[ \t]*$/im.test(section)) return true;
    if (!/^\s*\[project\][ \t]*(?:\r?\n|$)/.test(section)) continue;
    const start = /^[ \t]*dependencies\s*=\s*\[/m.exec(section);
    if (start && hasDjango(section.slice(start.index + start[0].length))) return true;
  }
  return false;
}

export function djangoProject(name, text, path) {
  if (ignored.test(path)) return false;
  if (name === 'manage.py') {
    return /^[ \t]*from django\.core\.management import execute_from_command_line\b/m.test(withoutDocstrings(text));
  }
  if (name === 'pyproject.toml') return djangoDependency(text);
  if (name === 'requirements.txt') return text.split(/\r?\n/).some(line => djangoRequirement.test(line.split('#')[0].trim()));
  return false;
}

// A Gemfile can print setup instructions in a heredoc. A migration may
// also contain arbitrary Ruby examples or SQL that is not a class header.
function rubyCode(text) {
  const lines = [];
  let end;
  for (const line of text.split(/\r?\n/)) {
    if (end) {
      if (end === '=end' ? /^=end\b/.test(line) : line.trim() === end) end = null;
      continue;
    }
    if (/^__END__\s*$/.test(line)) break;
    if (/^=begin\b/.test(line)) {
      end = '=end';
      continue;
    }
    const heredoc = /(?:^|[ \t=(,])<<[-~]?(["']?)([a-zA-Z_]\w*)\1(?=[\s,.)]|$)/.exec(line.split('#')[0]);
    if (heredoc) end = heredoc[2];
    else lines.push(line);
  }
  return lines.join('\n');
}

export function railsProject(text, path) {
  if (ignored.test(path)) return false;
  return rubyCode(text).split(/\r?\n/).some(line => {
    const declaration = line.split('#')[0].trim();
    const args = /^gem\((.*)\)$/.exec(declaration)?.[1] ?? /^gem\s+(.+)$/.exec(declaration)?.[1];
    return args && /^\s*(["'])rails\1(?:\s*,\s*(["'])[^"']+\2)*\s*$/.test(args);
  });
}

function importsModel(text) {
  const code = withoutDocstrings(text).replace(/#[^\r\n]*/g, '');
  if (/^[ \t]*import[ \t]+django\.db\.models(?=[ \t,;]|$)/m.test(code)) return true;
  const imports = /^[ \t]*from[ \t]+django\.db(\.models)?[ \t]+import\b[ \t]*(?:\(([^()]*)\)|([^;\r\n]*))/gm;
  for (const [, direct, grouped, single] of code.matchAll(imports)) {
    const names = (grouped ?? single).split(',').map(item => item.trim().split(/\s+/)[0]);
    if (!direct && names.includes('models')) return true;
    if (direct && names.some(name => /^(?:Model|ForeignKey|\w*Field)$/.test(name))) return true;
  }
  return false;
}

function djangoOwner({ owner, path }) {
  if (ignored.test(path)) return 'outside application code';
  const markers = ['manage.py', 'pyproject.toml', 'requirements.txt'];
  const project = owner(...markers, 'setup.cfg', 'setup.py', 'Pipfile');
  if (!project) return 'missing Python project';
  // A tool-only pyproject.toml can sit beside requirements.txt. Never
  // borrow a declaration from another folder across this boundary.
  const declared = markers.some(name => {
    const file = name === project.name ? project : owner(name);
    return file?.dir === project.dir && djangoProject(name, file.text, path);
  });
  return declared || 'no owning Django project';
}

function djangoSchema(context) {
  const project = djangoOwner(context);
  if (project !== true) return project;
  return importsModel(context.source()) || 'no Django model import';
}

// Search only direct elements of Migration.operations. In particular, a
// state-only removal in SeparateDatabaseAndState need not drop any data.
function djangoRemovals(text) {
  const code = withoutDocstrings(text).replace(/#[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g,
    token => token.startsWith('#') ? '' : '""');
  if (!/^from[ \t]+django\.db[ \t]+import[ \t]+(?:models,[ \t]*)?migrations(?=[ \t]*(?:,|$))/m.test(code)) return 0;
  const header = /^class Migration\(migrations\.Migration\):[ \t]*$/m.exec(code);
  if (!header) return 0;
  const body = code.slice(header.index + header[0].length).split(/^\S/m, 1)[0];
  const list = /^([ \t]+)operations[ \t]*=[ \t]*\[/m.exec(body);
  if (!list || list[1] !== /^([ \t]+)\S/m.exec(body)?.[1]) return 0;

  let start = list.index + list[0].length;
  let count = 0;
  let depth = 0;
  for (let i = start; i < body.length; i++) {
    const c = body[i];
    if (!depth && (c === ',' || c === ']')) {
      const operation = body.slice(start, i).trim();
      if (/^migrations\.(?:RemoveField|DeleteModel)\s*\(\s*(?:(?:name|model_name)\s*=\s*)?""[\s\S]*\)$/.test(operation)) count++;
      if (c === ']') return count;
      start = i + 1;
    } else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
  }
  return 0;
}

function djangoRemoval(context) {
  const project = djangoOwner(context);
  if (project !== true) return project;
  return introduced(context, djangoRemovals) || 'no new direct Django removal';
}

const migrationClass = /^[ \t]*class\s+[\w:]+\s*<\s*(?:::)?ActiveRecord::Migration(?:\[[\d.]+\])?[ \t]*(?:[;#]|$)/m;
const schemaDefinition = /^[ \t]*ActiveRecord::Schema(?:\[[\d.]+\])?\.define\b/m;
const rubyTokens = /#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[ \t]+/g;

// Limit this to the conventional indentation of a forward migration.
// A down method or the down branch of a reversible block is a different risk.
function railsRemovals(text) {
  const code = rubyCode(text).replace(rubyTokens, token => {
    if (token.startsWith('#')) return '';
    if (/^\s/.test(token)) return token;
    return /^["']\w+["']$/.test(token) ? '""' : '?';
  });
  const header = migrationClass.exec(code);
  if (!header) return 0;
  const base = header[0].search(/\S/);
  let method;
  let body;
  let count = 0;
  for (const line of code.slice(header.index + header[0].length).split('\n')) {
    const indent = line.search(/\S/);
    if (indent < 0) continue;
    if (indent <= base) break;
    if (method !== undefined && indent <= method) method = undefined;
    const statement = line.trim();
    if (/^def (?:self\.)?(?:up|change)(?:\(\))?$/.test(statement)) {
      method = indent;
      body = undefined;
      continue;
    }
    if (method === undefined) continue;
    body ??= indent;
    if (indent !== body) continue;
    // A postfix condition can restrict a removal to rollback. Simple
    // existence guards still drop the data when the target is present.
    const call = statement.replace(/\sif\s+(?:column|table)_exists\?\([^()]*\)$/, '');
    if (/\s(?:if|unless)\s/.test(call)) continue;
    if (/^drop_table[ \t(]+(?::\w+|"")(?=\s*(?:,|\)|$|do\b))/.test(call) ||
        /^remove_columns?[ \t(]+(?::\w+|"")\s*,\s*(?::\w+|"")(?=\s*(?:,|\)|$))/.test(call)) count++;
  }
  return count;
}

function snapshotShape(text) {
  const code = rubyCode(text);
  const header = schemaDefinition.exec(code);
  if (!header || !/^# This file is auto-generated from the current state of the database\./m.test(code)) return null;
  const lines = [];
  const base = header[0].search(/\S/);
  for (const line of code.slice(header.index).split('\n').slice(1)) {
    if (line.search(/\S/) === base && line.trim() === 'end') return JSON.stringify(lines);
    if (!/^\s*(?:create_table\b|add_(?:index|foreign_key|check_constraint)\b|t\.\w+\b)/.test(line)) continue;
    // Ignore formatting and comments while retaining spaces in string defaults.
    lines.push(line.replace(rubyTokens, token => /^["']/.test(token) ? token : ''));
  }
  return null;
}

function changedSnapshot(context) {
  const before = previousText(context);
  if (before === null) return false;
  const previous = snapshotShape(before);
  const current = snapshotShape(context.source());
  return previous !== null && current !== null && previous !== current;
}

// Select one reminder per operation. An earlier general read reminder
// should not consume the more specific edit reminder.
function railsCheck(signal) {
  return context => {
    const { owner, path, source, tool } = context;
    if (ignored.test(path)) return 'outside application code';
    const project = owner('Gemfile', 'gems.rb');
    if (!project || !railsProject(project.text, path)) return 'no owning Rails application';
    if (project.relative === 'db/schema.rb') {
      if (!schemaDefinition.test(rubyCode(source()))) return 'no Active Record schema';
      if (signal === 'rails-migration') return true;
      return (tool === 'edit' && changedSnapshot(context)) || 'different Rails operation';
    }
    if (!/^db\/migrate\/\d{3,14}_\w+\.rb$/.test(project.relative)) return 'outside Rails migration directory';
    if (!migrationClass.test(rubyCode(source()))) return 'no Active Record migration';
    if (signal === 'rails-migration') return true;
    return (tool === 'edit' && introduced(context, railsRemovals)) || 'different Rails operation';
  };
}

export const schemaChecks = [
  { signal: 'django-schema', path: /(?:^|\/)models(?:\/\w+)?\.py$/, tools: ['edit', 'write'], check: djangoSchema },
  { signal: 'django-removal', path: /(?:^|\/)migrations\/\d{3,}_\w+\.py$/, tools: ['edit'], check: djangoRemoval },
  { signal: 'rails-migration', path: /(?:^|\/)db\/(?:schema|migrate\/\d{3,14}_\w+)\.rb$/, tools: ['read', 'edit'], check: railsCheck('rails-migration') },
  { signal: 'rails-removal', supersedes: 'rails-migration', path: /(?:^|\/)db\/migrate\/\d{3,14}_\w+\.rb$/, tools: ['edit'], check: railsCheck('rails-removal') },
  { signal: 'rails-snapshot-edit', supersedes: 'rails-migration', path: /(?:^|\/)db\/schema\.rb$/, tools: ['edit'], check: railsCheck('rails-snapshot-edit') },
];
