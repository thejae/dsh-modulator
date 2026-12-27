// Only the manifest's own directory can supply a lock. In particular a
// workspace lock alone says nothing about an unrelated nested project.
import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { previousText } from './edit-evidence.mjs';

function managerEvidence(absPath, declared, lock, conflicts) {
  const stat = name => lstatSync(join(dirname(absPath), name), { throwIfNoEntry: false });
  const local = stat(lock);
  if (local && !local.isFile()) return 'invalid local lockfile';
  if (!declared && !local) return 'no local manager evidence';
  if (conflicts.some(stat)) return 'conflicting lockfiles';
  return true;
}

function uv({ source, absPath }) {
  // A description can include an entire sample pyproject.toml. Ignore
  // multiline strings and interpret managed only in the uv section.
  const text = source().replace(/#.*|("""|''')[\s\S]*?(?:\1|$)/g, '');
  let section = '';
  let declared = false;
  let project = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      section = line;
      declared ||= /^\[tool\.uv(?:\.[\w-]+)*\]$|^\[\[tool\.uv(?:\.[\w-]+)+\]\]$/.test(section);
      project ||= section === '[project]';
    }
    const setting = /^(?:([\w.]+)\.)?managed\s*=\s*(.*)$/.exec(line);
    if (setting && [section.slice(1, -1), setting[1]].filter(Boolean).join('.') === 'tool.uv' && setting[2] !== 'true') {
      return 'project management disabled or ambiguous';
    }
  }
  if (!declared && !project) return 'no Python project section';
  return managerEvidence(absPath, declared, 'uv.lock', ['poetry.lock', 'pdm.lock', 'Pipfile.lock']);
}

function pnpm({ source, absPath }) {
  let pkg;
  try {
    pkg = JSON.parse(source());
  } catch {
    return 'unreadable package manifest';
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return 'invalid package manifest';
  const manager = pkg.packageManager;
  const engines = pkg.devEngines?.packageManager;
  if (engines !== undefined) {
    const choices = Array.isArray(engines) ? engines : [engines];
    if (!choices.length || choices.some(entry => entry?.name !== 'pnpm')) return 'different or unknown manager in devEngines';
  }
  if (manager !== undefined && (typeof manager !== 'string' || !/^pnpm@\d+(?:\.\d+){0,2}(?:[-+][\w.+-]+)?$/.test(manager))) {
    return 'different or unknown package manager';
  }
  return managerEvidence(absPath, manager !== undefined, 'pnpm-lock.yaml',
    ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'bun.lock', 'bun.lockb']);
}

export const composeNames = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];

function compose({ source }) {
  const lines = source().split(/\r?\n/).map(line => line.split('#', 1)[0].trimEnd()).filter(Boolean);
  const start = lines.indexOf('services:');
  if (start === -1) return 'no services map';
  const service = /^( +)[\w.-]+:\s*(?:&[\w.-]+\s*)?(\{.*\})?$/.exec(lines[start + 1] ?? '');
  if (!service) return 'no service declaration';
  if (service[2]) return /^\{\s*[\w.-]+:/.test(service[2]) || 'empty service map';
  const property = /^( +)(?:[\w.-]+|<<):(?:\s|$)/.exec(lines[start + 2] ?? '');
  return Boolean(property && property[1].length > service[1].length) || 'no service configuration';
}

function terraform({ source, absPath, path }) {
  let dir = dirname(absPath);
  const marker = name => lstatSync(join(dir, name), { throwIfNoEntry: false });
  if (marker('terragrunt.hcl')) return 'different infrastructure runner';
  // A version selector can govern a whole tree of modules. The relative
  // path bounds the search at the checkout, including for linked files.
  for (let remaining = path.split('/').length; remaining > 0; remaining--) {
    if (marker('.tofu-version') || marker('.opentofu-version')) return 'OpenTofu version selector';
    const local = marker('.terraform-version');
    if (local && !local.isFile()) return 'invalid Terraform version selector';
    if (local) break;
    dir = dirname(dir);
  }
  // Require an actual leading block after comments.
  const text = source().replace(/^(?:\s+|(?:#|\/\/)[^\n]*|\/\*[\s\S]*?\*\/)+/, '');
  return /^(?:terraform|locals|moved|removed|import|(?:module|provider|variable|output)\s+"[\w-]+"|(?:resource|data)\s+"[\w-]+"\s+"[\w-]+")\s*\{/.test(text) ||
    'no Terraform configuration block';
}

function uvLock(context) {
  const manifest = context.owner('pyproject.toml');
  if (manifest?.relative !== 'uv.lock' || uv({ absPath: context.absPath, source: () => manifest.text }) !== true) {
    return 'no owning uv project';
  }
  const text = context.source();
  return (/^version\s*=\s*\d+\s*$/m.test(text) && /^\[\[package\]\]\s*$/m.test(text)) || 'no resolved package records';
}

function managerChange(context) {
  const before = previousText(context);
  if (!before || pnpm({ absPath: context.absPath, source: () => before }) !== true ||
      !lstatSync(join(dirname(context.absPath), 'pnpm-lock.yaml'), { throwIfNoEntry: false })?.isFile()) {
    return 'no unambiguous prior pnpm project with a local lock';
  }
  const manager = JSON.parse(context.source())?.packageManager;
  return (typeof manager === 'string' && /^(?:npm|yarn|bun)@\d+(?:\.\d+){0,2}(?:[-+][\w.+-]+)?$/.test(manager)) ||
    'no change to another manager';
}

// Only compare short, literal ports under services.<name>.ports. Include
// the service and protocol so an unrelated mapping cannot account for a change.
function portBindings(text) {
  const bindings = new Map();
  const parents = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(?:^|\s)#.*$/, '').trimEnd();
    if (!line) continue;
    const value = line.trimStart();
    const indent = line.length - value.length;
    while (parents.length && parents.at(-1).indent >= indent) {
      // A YAML sequence can align its dashes with the owning key.
      const parent = parents.at(-1);
      if (parent.indent === indent && parent.key === 'ports' && value.startsWith('- ')) break;
      parents.pop();
    }
    if (parents.length === 3 && parents[0].indent === 0 && parents[0].key === 'services' &&
        parents[1].key && parents[2].key === 'ports') {
      const item = /^- +(["']?)(?:(127\.0\.0\.1|0\.0\.0\.0):)?(\d{1,5}:\d{1,5})(?:\/(tcp|udp))?\1$/.exec(value);
      if (item) {
        const key = [parents[1].key, item[3], item[4] ?? 'tcp'].join('/');
        bindings.set(key, bindings.has(key) ? null : item[2] === '127.0.0.1');
      }
    }
    parents.push({ indent, key: /^([\w.-]+):(?:\s+&[\w.-]+)?$/.exec(value)?.[1] });
  }
  return bindings;
}

function composePort(context) {
  const before = previousText(context);
  if (!before || compose(context) !== true) return 'no verifiable Compose edit';
  const prior = portBindings(before);
  for (const [key, loopback] of portBindings(context.source())) {
    if (loopback === false && prior.get(key) === true) return true;
  }
  return 'no loss of explicit loopback binding';
}

function hcl(text) {
  // Preserve quoted labels and comment delimiters inside strings.
  return text.replace(/"(?:\\.|[^"\\\r\n])*"|#[^\r\n]*|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)/g,
    token => token.startsWith('"') ? token : ' ');
}

function resources(text) {
  const declarations = /^[ \t]*resource[ \t]+"([\w-]+)"[ \t]+"([\w-]+)"\s*\{/gm;
  return new Set(Array.from(text.matchAll(declarations), m => m[1] + '.' + m[2]));
}

function terraformAddress(context) {
  const before = previousText(context);
  if (!before || terraform(context) !== true) return 'no verifiable Terraform edit';
  const prior = hcl(before);
  const current = hcl(context.source());
  // Heredoc contents can look exactly like configuration.
  if (prior.includes('<<') || current.includes('<<')) return 'possible heredoc';
  const accounted = resources(current);
  const migrations = /^[ \t]*(?:moved|removed)\s*\{\s*from\s*=\s*([\w-]+\.[\w-]+)(?=\s|\})/gm;
  for (const match of current.matchAll(migrations)) accounted.add(match[1]);
  for (const address of resources(prior)) if (!accounted.has(address)) return true;
  return 'no unexplained resource address change';
}

const files = ['read', 'edit', 'write'];
const packageJson = /(?:^|\/)package\.json$/;
const composeFile = /(?:^|\/)(?:docker-)?compose\.ya?ml$/;
const terraformFile = /\.tf$/;
const nonProject = /(?:^|\/)(?:docs?|samples?|examples?|dist|\.next|\.expo|__tests__|\.terraform|\.terragrunt-cache|\.venv|venv|site-packages)\//;
export const toolingPath = path => !nonProject.test(path) && !/(?:_test|\.spec|\.test|\.d)\.tf$/.test(path);
export const toolingProjectChecks = [
  { stack: 'uv', signal: 'python-env', path: /(?:^|\/)pyproject\.toml$/, tools: files, check: uv },
  { stack: 'pnpm', signal: 'pnpm-choice', path: packageJson, tools: files, check: pnpm },
  { stack: 'docker-compose', signal: 'docker-compose', path: composeFile, tools: files, check: compose },
  { stack: 'terraform', signal: 'terraform-plan', path: terraformFile, tools: ['edit', 'write'], check: terraform },
].map(scoped);

function scoped({ check, ...descriptor }) {
  return {
    ...descriptor,
    check(context) {
      if (!toolingPath(context.path)) return 'outside project files';
      try {
        return check(context);
      } catch {
        return 'unavailable tooling evidence';
      }
    },
  };
}

// A hook that reopens a project after a successful native edit can also
// check the exact replacement during discovery for that one event.
export const pnpmManagerChange = scoped({ signal: 'pnpm-manager-change', path: packageJson, tools: ['edit'], check: managerChange });
export const toolingChecks = [
  ...toolingProjectChecks,
  scoped({ signal: 'uv-lock-edit', path: /(?:^|\/)uv\.lock$/, tools: ['edit'], check: uvLock }),
  pnpmManagerChange,
  scoped({ signal: 'compose-port-binding', supersedes: 'docker-compose', path: composeFile, tools: ['edit'], check: composePort }),
  scoped({ signal: 'terraform-address', supersedes: 'terraform-plan', path: terraformFile, tools: ['edit'], check: terraformAddress }),
];
