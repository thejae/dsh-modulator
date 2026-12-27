import { previousText } from './edit-evidence.mjs';

// A package script is evidence for a specific input, never its output or
// other stylesheets. Accept a single invocation with literal arguments.
function cliInput(command, major) {
  if (typeof command !== 'string' || command.length > 2048 || /[\r\n]/.test(command)) return null;
  const args = command.trim().split(/[ \t]+/);
  const npx = args[0] === 'npx';
  if (npx) args.shift();
  const bin = args.shift();
  if (bin !== (npx && major === 4 ? '@tailwindcss/cli' : 'tailwindcss')) return null;
  let input, output;
  while (args.length) {
    const flag = args.shift();
    if (['-w', '--watch', '-m', '--minify'].includes(flag)) continue;
    const path = args.shift()?.replace(/^\.\//, '');
    if (!path || !/^(?:\w[\w.-]*\/)*\w[\w.-]*\.css$/.test(path)) return null;
    if (!input && ['-i', '--input'].includes(flag)) input = path;
    else if (!output && ['-o', '--output'].includes(flag)) output = path;
    else return null;
  }
  return input && input !== output ? input : null;
}

function declaredMajor(pkg, name) {
  const values = [pkg.dependencies, pkg.devDependencies]
    .filter(deps => Object.hasOwn(deps ?? {}, name)).map(deps => deps[name]);
  if (values.length !== 1 || typeof values[0] !== 'string') return null;
  return Number(/^[~^]?([34])(?:\.(?:0|[1-9]\d{0,4})){0,2}$/.exec(values[0])?.[1]) || null;
}

export function tailwindProject(text) {
  let pkg;
  try { pkg = JSON.parse(text); } catch { return null; }
  const scripts = pkg?.scripts;
  if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return null;
  const major = declaredMajor(pkg, 'tailwindcss');
  if (!major || (major === 4 && declaredMajor(pkg, '@tailwindcss/cli') !== 4)) return null;
  if (major === 3 && (Object.hasOwn(pkg.dependencies ?? {}, '@tailwindcss/cli') ||
      Object.hasOwn(pkg.devDependencies ?? {}, '@tailwindcss/cli'))) return null;
  const inputs = new Set();
  for (const [name, command] of Object.entries(scripts)) {
    if (!/^(?:build|dev|watch)(?::(?:css|styles|tailwind))?$/.test(name)) continue;
    const input = cliInput(command, major);
    if (input) inputs.add(input);
  }
  return inputs.size === 1 ? { major, path: [...inputs][0] } : null;
}

// Read a small subset of CSS. Skip strings, comments and block bodies so
// example text cannot establish or conceal an active top-level directive.
// Additional imports could supply their own @config. Leave those graphs out.
function directives(css) {
  if (!css || css.length > 128 * 1024) return null;
  const token = /\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^/"'\\{};]+|\/(?!\*)|[{};]/gy;
  let depth = 0, consumed = 0, statement = '', config = false;
  const layers = [];
  let imported = false, block = false;
  for (const [part] of css.matchAll(token)) {
    consumed += part.length;
    if (part === '}') {
      if (--depth < 0) return null;
    } else if (depth) {
      if (part === '{') depth++;
      if (!/^["'/]/.test(part) && /@(config|import|tailwind)\b/i.test(part)) return null;
    } else if (part === '{' || part === ';') {
      const line = statement.trim();
      statement = '';
      if (part === '{') {
        if (!line || /@(config|import|tailwind)\b/i.test(line)) return null;
        if (!imported && /^@theme\b/i.test(line)) return null;
        block = true;
        depth++;
      } else if (/^@import\s+(["'])tailwindcss\1$/.test(line)) {
        if (block || imported || config || layers.length) return null;
        imported = true;
      } else if (/^@config\s+(["'])[#\w./-]+\1$/.test(line)) {
        if (config) return null;
        config = true;
      } else {
        const layer = /^@tailwind\s+(base|components|utilities)$/.exec(line);
        if (!layer) return null;
        layers.push(layer[1]);
      }
    } else {
      statement += part.startsWith('/*') ? ' ' : part;
    }
  }
  if (consumed !== css.length || depth || statement.trim()) return null;
  if (imported && !layers.length) return { major: 4, config };
  if (!imported && layers.join(' ') === 'base components utilities') return { major: 3, config };
  return null;
}

function stylesheet(context) {
  const pkg = context.owner('package.json');
  const project = pkg && tailwindProject(pkg.text);
  if (!project || project.path !== pkg.relative) return 'no unique CLI input here in owning package scripts';
  const { major } = project;
  for (const name of major === 4 ? ['tailwindcss', '@tailwindcss/cli'] : ['tailwindcss']) {
    const version = context.version(name);
    if (version.declared_major !== major || !version.installed_version?.startsWith(major + '.')) {
      return 'missing or conflicting installed Tailwind version';
    }
  }
  const current = directives(context.source());
  if (current?.major !== major) return 'no unambiguous matching Tailwind directives';
  return current;
}

// Reuse the evidence only within this one file operation.
const inspected = new WeakMap();
function entry(signal, tool, decide) {
  return {
    signal, path: /\.css$/, tools: [tool], dependency: 'tailwindcss',
    check(context) {
      if (!inspected.has(context)) inspected.set(context, stylesheet(context));
      const result = inspected.get(context);
      return typeof result === 'string' ? result : decide(result, context);
    },
  };
}

export const tailwindChecks = [
  entry('tailwind-v3-entry', 'read', current => current.major === 3 || 'not a v3 entry'),
  entry('tailwind-v4-entry', 'read', current => (current.major === 4 && !current.config) || 'not a v4 entry without @config'),
  entry('tailwind-v4-compat', 'read', current => (current.major === 4 && current.config) || 'no explicit v4 compatibility config'),
  entry('tailwind-config-removed', 'edit', (current, context) => {
    if (current.major !== 4 || current.config) return 'not a v4 entry without @config';
    const before = directives(previousText(context));
    return (before?.major === 4 && before.config) || 'no confirmed removal of a v4 @config';
  }),
];
