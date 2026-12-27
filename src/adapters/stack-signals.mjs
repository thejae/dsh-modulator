// A hint is eligible only in its owning project. Keep the adapter's source
// reads bounded and local. Record tags, never source text, in signal facts.
import { closeSync, lstatSync, openSync, readSync } from 'node:fs';
import { join, posix } from 'node:path';
import { readSmallFileInsideCheckout, resolveInsideCheckout } from './pi/observations.mjs';
import { previousText } from './edit-evidence.mjs';
import { tailwindChecks } from './tailwind-signals.mjs';
import { webChecks } from './web-signals.mjs';
import { languageChecks } from './language-signals.mjs';
import { stackDependencies, versionFacts } from './framework-context.mjs';
import { toolingChecks } from './tooling-signals.mjs';
import { buildToolChecks } from './build-tool-signals.mjs';
import { mobileChecks } from './mobile-signals.mjs';
import { schemaChecks } from './schema-signals.mjs';
import { openapiChecks } from './openapi-signals.mjs';

const SKIP = new Set([
  '.git', 'node_modules', 'vendor', 'deps', '_build', 'dist', '.next', '.expo',
  'test', 'tests', '__tests__', 'fixtures', '__fixtures__', 'examples',
]);

// The first marker wins even when it cannot be read. A malformed or linked
// manifest must never let a nested project inherit an ancestor's tools.
function nearest(root, path, names) {
  for (let dir = posix.dirname(path); ; dir = posix.dirname(dir)) {
    for (const name of names) {
      const file = posix.join(dir, name);
      const stat = lstatSync(join(root, file), { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isFile()) return null;
      const data = readSmallFileInsideCheckout(root, file);
      if (!data) return null;
      return { name, dir, text: data.text, relative: posix.relative(dir, path) };
    }
    if (dir === '.') return null;
  }
}

// Generated bindings can be many megabytes. Stop at the last complete
// comment line in a bounded prefix rather than reading the whole file.
function header(path) {
  if (!lstatSync(path).isFile()) return '';
  const fd = openSync(path, 'r');
  try {
    const bytes = Buffer.alloc(16 * 1024);
    const size = readSync(fd, bytes, 0, bytes.length, 0);
    return bytes.toString('utf8', 0, size).replace(/^\uFEFF/, '');
  } finally {
    closeSync(fd);
  }
}

function generatedGo({ owner, absPath }) {
  const mod = owner('go.mod');
  if (!mod || !/^\s*module[ \t]+\S/m.test(mod.text)) return 'missing owning Go module';
  return hasGeneratedHeader(header(absPath)) || 'no generated header';
}

function hasGeneratedHeader(start) {
  // Only a standard marker in the leading comment region counts. In
  // particular, a string literal embedded in a generator is not evidence.
  const comments = /\s+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gy;
  for (const match of start.matchAll(comments)) {
    if ((match.index === 0 || start[match.index - 1] === '\n') &&
        /^\/\/ Code generated .* DO NOT EDIT\.$/.test(match[0]) &&
        /[\r\n]/.test(start[match.index + match[0].length])) return true;
  }
  return false;
}

function goBody(text) {
  const code = text.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`[^`]*`/g,
    token => token.startsWith('/') ? ' ' : token);
  const declaration = /^\s*package[ \t]+\w+\b/.exec(code);
  return declaration ? code.slice(declaration[0].length).trim() : null;
}

function goGeneratedEdit(context) {
  const eligible = generatedGo(context);
  if (eligible !== true) return eligible;
  if (!context.input) return 'requires the old and new edit text';
  const before = previousText(context);
  if (before === null || !hasGeneratedHeader(before.replace(/^\uFEFF/, ''))) return 'no confirmed edit to existing Go output';
  const prior = goBody(before);
  const body = goBody(context.source());
  return (prior !== null && body !== null && prior !== body) || 'no generated Go body change';
}

function* clientGenerators(text) {
  const schema = text.replace(/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g, '');
  const generators = schema.matchAll(/^[ \t]*generator\s+\w+\s*\{([^{}]*)\}/gm);
  for (const [, body] of generators) {
    if (/^[ \t]*provider\s*=\s*"prisma-client(?:-js)?"[ \t]*$/m.test(body)) yield body;
  }
}

function prismaPackage(owner) {
  const pkg = owner('package.json');
  if (!pkg) return 'missing owning package';
  const deps = stackDependencies(pkg.text);
  return deps.prisma || deps['@prisma/client'] ? pkg : 'no Prisma dependency in this package';
}

function prismaClient({ owner, source }) {
  const pkg = prismaPackage(owner);
  if (typeof pkg === 'string') return pkg;
  if (!/^(?:prisma\/)?schema\.prisma$/.test(pkg.relative)) return 'outside default schema locations';
  const text = source(null);
  if (text === null) return 'unavailable Prisma schema (unreadable or larger than 1 MiB)';
  return !clientGenerators(text).next().done || 'no Prisma client generator';
}

// Require a generated banner and a literal destination in the same package.
// Resolve only the known schema locations on disk, never an output string.
function prismaOutput(context) {
  const pkg = prismaPackage(context.owner);
  if (typeof pkg === 'string') return pkg;
  const banner = /^\s*\/\*\s*!!! This is code generated by Prisma\. Do not edit directly\. !!!\s*\*\//i;
  const current = context.source();
  if (!banner.test(current)) return 'no Prisma generated header';
  if (!context.input) return 'requires the old and new edit text';
  const before = previousText(context);
  if (!before || !banner.test(before) || before.trim() === current.trim()) return 'no confirmed change to existing Prisma output';
  for (const dir of ['.', 'prisma']) {
    const base = posix.join(pkg.dir, dir);
    const schemaPath = posix.join(base, 'schema.prisma');
    const schema = readSmallFileInsideCheckout(context.root, schemaPath);
    if (schema?.relPath !== schemaPath) continue;
    if (dir !== '.' && lstatSync(join(context.root, base, 'package.json'), { throwIfNoEntry: false })) continue;
    for (const body of clientGenerators(schema.text)) {
      if (body.match(/^[ \t]*provider\s*=/gm)?.length !== 1 || body.match(/^[ \t]*output\s*=/gm)?.length !== 1) continue;
      const path = /^[ \t]*output\s*=\s*"([.\w/-]+)"[ \t]*$/m.exec(body)?.[1];
      if (!path || posix.isAbsolute(path)) continue;
      const output = posix.join(dir, path).replace(/\/$/, '');
      if (output === '.' || output === '..' || output.startsWith('../')) continue;
      if (pkg.relative.startsWith(output + '/')) return true;
    }
  }
  return 'outside declared Prisma client output';
}

const checks = [
  ...languageChecks,
  ...webChecks,
  ...tailwindChecks,
  { signal: 'go-generated-edit', path: /\.go$/, tools: ['edit'], supersedes: 'go-generate', check: goGeneratedEdit },
  { signal: 'prisma-output-edit', path: /\.[cm]?[jt]s$/, tools: ['edit'], check: prismaOutput },
  ...toolingChecks,
  ...buildToolChecks,
  ...mobileChecks,
  ...schemaChecks,
  ...openapiChecks,
  { signal: 'go-generate', path: /\.go$/, tools: ['read', 'edit', 'write'], check: generatedGo },
  { signal: 'prisma-client', path: /\.prisma$/, tools: ['edit', 'write'], check: prismaClient },
];

export function inspectStackFile(root, file, tool, enabled = () => true, input, canSupersede = () => true) {
  const applicable = checks.filter(c => enabled(c.signal));
  if (!applicable.length) return [];
  const { ok, relPath, absPath } = resolveInsideCheckout(root, file);
  const parts = ok ? relPath.split('/') : [];
  const skipped = !ok || parts.length > 32 || parts.some(part => SKIP.has(part)) ||
    /(?:_test|\.spec|\.test|\.d)\.[^.]+$/.test(relPath);
  const owners = new Map();
  const versions = new Map();
  let content, dependencies;
  const context = {
    root,
    input,
    path: relPath,
    absPath,
    tool,
    owner(...names) {
      const key = names.join('/');
      if (!owners.has(key)) owners.set(key, nearest(root, relPath, names));
      return owners.get(key);
    },
    version(name) {
      if (!versions.has(name)) {
        const pkg = context.owner('package.json');
        if (!pkg) return {};
        dependencies ??= stackDependencies(pkg.text);
        versions.set(name, versionFacts(root, pkg.dir, name, dependencies[name]));
      }
      return versions.get(name);
    },
    source(fallback = '') {
      // An empty file is still readable. Cache failed reads separately.
      if (content === undefined) content = readSmallFileInsideCheckout(root, relPath)?.text ?? null;
      return content ?? fallback;
    },
    header: () => header(absPath),
  };
  const superseded = new Map();
  const rows = applicable.map(({ signal, path, tools, check, dependency, supersedes }) => {
    if (skipped || !path.test(relPath)) return { signal, matched: false, reason: 'outside source scope' };
    if (!tools.includes(tool)) return { signal, matched: false, reason: 'different operation' };
    try {
      const result = check(context);
      if (result !== true) return { signal, matched: false, reason: result };
      const hit = { signal, matched: true, reason: 'matched' };
      if (dependency) hit.version = context.version(dependency);
      if (supersedes && canSupersede(signal, supersedes)) superseded.set(supersedes, signal);
      return hit;
    } catch {
      return { signal, matched: false, reason: 'unavailable project evidence' };
    }
  });
  // Resolve after checking enabled signals so registration order cannot
  // suppress a fallback, and preserve the reason for inspection.
  if (!superseded.size) return rows;
  return rows.map(row => row.matched && superseded.has(row.signal)
    ? { signal: row.signal, matched: false, reason: 'superseded by ' + superseded.get(row.signal) }
    : row);
}

export function stackFileFacts(engine, root, role, tool, path, input, model) {
  if (role !== 'build' || !path || !['read', 'edit', 'write'].includes(tool) ||
      !engine.usesDetector?.('stack_signal', {}, { model, role })) return {};
  const enabled = signal => engine.usesDetector('stack_signal', { signal }, { model, role });
  const ordinary = signal => engine.usesDetector('stack_signal', { signal }, { model: null });
  // A more specific profile signal must never remove an ordinary pack's fallback.
  const checks = inspectStackFile(root, path, tool, enabled, input,
    (signal, fallback) => ordinary(signal) || !ordinary(fallback));
  return signalFacts(checks);
}

export function signalFacts(checks) {
  const hits = checks.filter(c => c.matched);
  if (!hits.length) return {};
  const facts = { stack_signals: hits.map(c => c.signal) };
  for (const { signal, version } of hits) {
    const prefix = signal.replaceAll('-', '_');
    for (const [key, value] of Object.entries(version ?? {})) facts[prefix + '_' + key] = value;
  }
  return facts;
}
