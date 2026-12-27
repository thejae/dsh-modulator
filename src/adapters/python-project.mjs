// Read a small subset of pyproject.toml. Callers bound the source read.
// Never treat a quoted example, a comment or a nested table in a dependency
// array (e.g. { include-group = "pytest" }) as a tool declaration.
const tools = ['pytest', 'ruff', 'mypy', 'pyright'];
const requirement = /^\s*(pytest|ruff|mypy|pyright)(?:\[[\w., -]+\])?\s*(?:[<>=~!;@].*)?$/i;

function* statements(source) {
  // Sticky matching stops at an unfinished string. A multiline string can
  // contain entire tables. Skip it even if it looks like a requirement.
  const tokens = /#[^\n]*|"""(?:\\[\s\S]|"(?!"")|[^"\\])*"{3,5}|'''[\s\S]*?'{3,5}|"(?!"")(?:\\.|[^"\\\n])*"|'(?!'')[^'\n]*'|[^#'"\n[\]{}]+|[\n[\]{}]/gy;
  const closing = [];
  let line = '', dependencies;
  while (tokens.lastIndex < source.length) {
    const match = tokens.exec(source);
    if (!match) return;
    let part = match[0];
    if (part[0] === '#') continue;
    if (part === '\n') {
      if (closing.length) continue;
      if (line.trim()) yield { line: line.trim(), dependencies };
      line = '';
      dependencies = undefined;
      continue;
    }
    if (part[0] === '"' || part[0] === "'") {
      const literal = part.slice(1, -1);
      if (dependencies && closing.length === 1) {
        const name = requirement.exec(literal)?.[1];
        if (name) dependencies.add(name.toLowerCase());
      }
      // Preserve simple quoted keys, and hide example text in all other strings.
      part = /^[\w-]+$/.test(literal) ? literal : '?';
    }
    if (part === '[' && !closing.length && /=\s*$/.test(line)) dependencies = new Set();
    if (part === '[' || part === '{') closing.push(part === '[' ? ']' : '}');
    if ((part === ']' || part === '}') && part !== closing.pop()) return;
    if (closing.length > 16) return;
    if (!dependencies) line += part;
  }
  if (!closing.length && line.trim()) yield { line: line.trim(), dependencies };
}

function dependencyList(table, key) {
  return (table === 'project' && key === 'dependencies') ||
    table === 'project.optional-dependencies' || table === 'dependency-groups' ||
    table === 'tool.pdm.dev-dependencies' || (table === 'tool.uv' && key === 'dev-dependencies') ||
    (/^tool\.hatch\.envs\.[\w-]+$/.test(table) && /^(?:extra-)?dependencies$/.test(key));
}

export function pythonProject(source) {
  if (!/pytest|ruff|mypy|pyright/i.test(source)) return { checks: '', pytest: false, mypy: false };
  const listed = new Set();
  let table = '', mypy = false;
  for (const { line, dependencies } of statements(source)) {
    if (line.startsWith('[')) {
      // Table names allow horizontal whitespace around bare key segments.
      const header = line.replace(/[ \t]+/g, (spaces, offset) =>
        '[.'.includes(line[offset - 1]) || '.]'.includes(line[offset + spaces.length]) ? '' : spaces);
      table = /^\[([\w.-]+)\]$/.exec(header)?.[1] ?? '';
      const tool = /^\[\[?tool\.(pytest|mypy|ruff|pyright)(?:\.[\w-]+)*\]\]?$/.exec(header)?.[1];
      if (tool) listed.add(tool);
      mypy ||= table === 'tool.mypy';
      continue;
    }
    const key = /^([\w-]+)\s*=/.exec(line)?.[1];
    if (!key || (!dependencies && line.endsWith('='))) continue;
    if (dependencies && dependencyList(table, key)) {
      for (const name of dependencies) listed.add(name);
    }
    if (/^tool\.poetry\.(?:dev-|group\.[\w-]+\.)?dependencies$/.test(table) && tools.includes(key.toLowerCase())) {
      listed.add(key.toLowerCase());
    }
  }
  // A declared mypy dependency is useful in start facts. Only a configuration
  // establishes a project check. Pytest can use its discovery defaults.
  return { checks: tools.filter(name => listed.has(name)).join(', '), pytest: listed.has('pytest'), mypy };
}
