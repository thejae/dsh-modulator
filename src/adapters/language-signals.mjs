import { introduced, previousText } from './edit-evidence.mjs';
import { checkJson } from './pi/observations.mjs';
import { stackDependencies } from './framework-context.mjs';

// Ignore common quoted examples and comments. These checks are hints, not
// parsers. In particular, template expressions and raw strings can be missed.
const nonCode = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`/g;

function tsRisk(text) {
  let directives = 0;
  const code = text.replace(nonCode, token => {
    if (/^\/\/\/?\s*@ts-(?:ignore|nocheck)\b/.test(token)) directives++;
    return ' ';
  });
  return directives + (code.match(/\bas\s+(?:any\b|unknown\s+as\b)/g)?.length ?? 0);
}

function declaresTypescript(text) {
  const pkg = JSON.parse(text);
  const version = pkg?.dependencies?.typescript ?? pkg?.devDependencies?.typescript;
  return typeof version === 'string' && version.trim();
}

function typescript(context) {
  const pkg = context.owner('tsconfig.json', 'package.json');
  const configured = pkg && (pkg.name === 'package.json'
    ? declaresTypescript(pkg.text)
    : pkg.text.replace(nonCode, ' ').trimStart().startsWith('{') && checkJson(pkg.text).parse_ok !== false);
  if (!configured) return 'no owning TypeScript project';
  if (!context.input) return 'requires the old and new edit text';
  return introduced(context, tsRisk) || 'no confirmed increase in TypeScript suppressions or casts';
}

// Rust permits nested block comments. A lifetime such as 'a is not a
// quoted string, so only match individual character literals here.
function rustCode(text) {
  const tokens = /\/\/[^\n]*|\/\*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])'/g;
  const markers = /\/\*|\*\//g;
  let code = '';
  let start = 0;
  for (let token; (token = tokens.exec(text)); ) {
    code += text.slice(start, token.index) + ' ';
    if (token[0] === '/*') {
      markers.lastIndex = tokens.lastIndex;
      let depth = 1;
      while (depth) {
        const next = markers.exec(text);
        if (!next) return '';
        depth += next[0] === '/*' ? 1 : -1;
      }
      tokens.lastIndex = markers.lastIndex;
    }
    start = tokens.lastIndex;
  }
  return code + text.slice(start);
}

function blockEnd(code, open) {
  let depth = 1;
  for (let i = open + 1; i < code.length; i++) {
    if (code[i] === '{') depth++;
    if (code[i] === '}' && --depth === 0) return i + 1;
  }
  return -1;
}

function rustRisk(text) {
  const code = rustCode(text);
  // Skip the annotated item only. Production functions can follow inline
  // test modules or a separate #[cfg(test)] mod tests; declaration.
  const items = /#\s*\[\s*(?:cfg\s*\(\s*test\s*\)|(?:\w+::)*test)\s*\][^{;]*[;{]|\bfn\b[^{;]*[;{]/g;
  let count = 0;
  for (let item; (item = items.exec(code)); ) {
    if (item[0].endsWith(';')) continue;
    const end = blockEnd(code, items.lastIndex - 1);
    if (end < 0) break;
    if (!item[0].startsWith('#') && /->\s*(?:[\w:]+::)?Result\s*</.test(item[0])) {
      const body = code.slice(items.lastIndex, end);
      count += body.match(/\.\s*(?:unwrap|expect)\s*\(|\bpanic!\s*\(/g)?.length ?? 0;
    }
    items.lastIndex = end;
  }
  return count;
}

function rust(context) {
  const manifest = context.owner('Cargo.toml');
  if (!manifest?.relative.startsWith('src/') || !/^\s*\[package\]/m.test(manifest.text)) {
    return 'outside a Cargo package source tree';
  }
  if (!context.input) return 'requires the old and new edit text';
  return introduced(context, rustRisk) || 'no confirmed new panic site in a Result function';
}

function appRouter({ owner }) {
  const pkg = owner('package.json');
  if (!pkg || !/^(?:src\/)?app\/(?:.*\/)?(?:page|layout)\.[jt]sx?$/.test(pkg.relative)) {
    return 'outside an App Router page or layout';
  }
  const deps = stackDependencies(pkg.text);
  if (!deps.next || deps.expo) return 'missing or ambiguous router';
  return true;
}

function boundaryCode(text) {
  // A semicolon inside an example cannot start an import. Keep string
  // boundaries so a previous import cannot swallow the next one's bindings.
  return text.replace(nonCode, token => {
    if (token.startsWith('/')) return ' ';
    return /^["'](?:use client|server-only|next\/(?:headers|server))["']$/.test(token) ? token : '""';
  });
}

function serverImport(code, headersOnly = false) {
  if (/(?:^|;)[ \t]*import\s*["']server-only["']/m.test(code)) return true;
  const imports = /(?:^|;)[ \t]*import\b([^;"']{1,240})\bfrom\s*["']next\/(headers|server)["']/gm;
  for (const [, clause, module] of code.matchAll(imports)) {
    if (headersOnly && module !== 'headers') continue;
    const binding = clause.trim();
    if (/^type\b/.test(binding)) continue;
    const named = /^\{([^{}]*)\}$/.exec(binding);
    if (!named || named[1].split(',').some(part => part.trim() && !/^type\s/.test(part.trim()))) return true;
  }
  return false;
}

function serverPage(context) {
  const project = appRouter(context);
  if (project !== true) return project;
  const code = boundaryCode(context.source());
  if (/^[ \t]*["']use client["']/m.test(code)) return 'already a client component';
  return serverImport(code) || 'no explicit server import';
}

// Catch either side of a conflict being added, without blaming a later edit.
function clientConflict(text) {
  const code = boundaryCode(text);
  if (!/^\s*["']use client["'][ \t]*(?:;|\r?\n|$)/.test(code)) return 0;
  return serverImport(code, true) ? 1 : 0;
}

function nextClientServer(context) {
  const project = appRouter(context);
  if (project !== true) return project;
  if (!context.input) return 'requires the old and new edit text';
  return introduced(context, clientConflict) || 'no new client and server import conflict';
}

// A small list of native modules for which permission or plugin configuration
// can matter. Avoid guessing from an arbitrary expo-* package name.
const nativeModules = [
  'expo-audio', 'expo-camera', 'expo-contacts', 'expo-image-picker', 'expo-local-authentication',
  'expo-location', 'expo-notifications', 'expo-secure-store',
];

function expoDependency(context) {
  if (!context.input) return 'requires the old and new edit text';
  const before = previousText(context);
  if (!before) return 'no verified dependency edit';
  const old = JSON.parse(before);
  const current = JSON.parse(context.source());
  const app = pkg => ['expo', 'react-native'].every(name => typeof pkg?.dependencies?.[name] === 'string' &&
    pkg.dependencies[name].trim());
  if (!app(old) || !app(current)) return 'not an existing Expo app';
  const excluded = current.expo?.install?.exclude ?? [];
  if (!Array.isArray(excluded)) return 'unrecognized Expo exclusions';
  const changed = nativeModules.some(name => {
    const version = current.dependencies[name];
    return typeof version === 'string' && /^[~^]?\d+(?:\.\d+){0,2}$/.test(version) &&
      version !== old.dependencies[name] && !excluded.includes(name);
  });
  return changed || 'no included native module version changed';
}

export const languageChecks = [
  { signal: 'typescript-safety', path: /\.[cm]?tsx?$/, tools: ['edit'], check: typescript },
  { signal: 'rust-error', path: /\.rs$/, tools: ['edit'], check: rust },
  { signal: 'next-client-server', path: /(?:^|\/)(?:page|layout)\.[jt]sx?$/, tools: ['edit'], check: nextClientServer },
  { signal: 'expo-native-dependency', supersedes: 'pnpm-choice', path: /(?:^|\/)package\.json$/, tools: ['edit'], dependency: 'expo', check: expoDependency },
  { signal: 'next-boundary', path: /\.[jt]sx?$/, tools: ['read'], check: serverPage },
];
