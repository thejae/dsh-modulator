import { lstatSync } from 'node:fs';
import { posix } from 'node:path';
import { readSmallFileInsideCheckout, resolveInsideCheckout } from './pi/observations.mjs';
import { previousText } from './edit-evidence.mjs';

const skip = /(?:^|\/)(?:docs?|samples?|examples?|build|dist|__tests__|__pycache__|\.gradle|\.venv|venv|site-packages|\.ruff_cache)\//;
const properties = 'gradle/wrapper/gradle-wrapper.properties';
const settings = ['settings.gradle.kts', 'settings.gradle'];
export const gradleLaunchers = ['gradlew', 'gradlew.bat'];
export const ruffConfigs = ['.ruff.toml', 'ruff.toml', 'pyproject.toml'];

// Never run scripts or inspect JAR contents. An in-checkout link to a
// neighboring package is also insufficient to establish ownership.
function regular(root, path) {
  const file = resolveInsideCheckout(root, path, { literal: true });
  if (!file.ok || file.relPath !== path) return false;
  const stat = lstatSync(file.absPath, { throwIfNoEntry: false });
  return stat?.isFile() && stat.size > 0;
}

function read(root, path) {
  const file = readSmallFileInsideCheckout(root, path, 128 * 1024);
  return file?.relPath === path ? file.text : '';
}

// Recognize a literal versioned distribution on HTTPS, including local
// mirrors. Ignore ambiguous properties, continuations and dynamic versions.
function distribution(text) {
  const fields = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(?:#|!|$)/.test(line)) continue;
    const field = /^\s*(\w+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!field || fields.has(field[1]) || line.endsWith('\\')) return null;
    fields.set(field[1], field[2]);
  }
  const url = fields.get('distributionUrl')?.replace('\\:', ':');
  const pin = /^https:\/\/[\w.-]+(?::\d+)?\/(?:[\w.-]+\/)*(gradle-\d+\.\d+(?:\.\d+)?-(?:bin|all)\.zip)$/.exec(url);
  const sum = fields.get('distributionSha256Sum');
  if (!pin || (sum !== undefined && !/^[\da-f]{64}$/i.test(sum))) return null;
  return { name: pin[1], sum: sum?.toLowerCase() };
}

function wrapper(root, dir, launchers = gradleLaunchers) {
  const path = name => posix.join(dir, name);
  if (skip.test(path(properties)) || !regular(root, path('gradle/wrapper/gradle-wrapper.jar'))) return null;
  const pin = distribution(read(root, path(properties)));
  if (!pin) return null;
  const launcher = launchers.some(name => {
    const text = read(root, path(name)).replace(/^[ \t]*(?:#|@?rem\b|::).*$/gim, '');
    return /gradle[\\/]wrapper[\\/]gradle-wrapper\.jar/.test(text) &&
      /org\.gradle\.wrapper\.GradleWrapperMain\b|(?:^|\s)-jar\s/m.test(text);
  });
  if (!launcher || ![...settings, 'build.gradle.kts', 'build.gradle'].some(name => regular(root, path(name)))) return null;
  return pin;
}

// Allow a standalone license before the first statement. Kotlin and Groovy
// disagree on nested comments, so never guess where a nested header ends.
function settingsLines(text) {
  const lines = [];
  let inHeader = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (inHeader || (!lines.length && line.startsWith('/*'))) {
      const body = inHeader ? line : line.slice(2);
      if (body.includes('/*')) return null;
      const end = body.indexOf('*/');
      if (end !== -1 && end + 2 !== body.length) return null;
      inHeader = end === -1;
      continue;
    }
    if (!line || line.startsWith('//')) continue;
    if (/projectDir|includeBuild|\/\*|"""|'''/.test(line)) return null;
    lines.push(raw);
  }
  return inHeader ? null : lines;
}

function gradle({ root, path, owner }) {
  const project = owner(...settings, ...gradleLaunchers);
  if (!project || skip.test(path) || !regular(root, path)) return 'outside a Gradle build';
  if (project.relative.includes('/')) {
    // Only the default layout of a directly included subproject is clear.
    const child = /^([\w-]+)\/build\.gradle(?:\.kts)?$/.exec(project.relative)?.[1];
    const lines = child && settings.includes(project.name) && settingsLines(project.text);
    if (!lines) return 'ambiguous Gradle subproject';
    const included = lines.some(raw => {
      if (raw.length > 4096) return false;
      const line = raw.split('//', 1)[0].trim();
      const args = /^include\s*\(([^()]*)\)\s*;?$/.exec(line) ?? /^include\s+(["'][^();]*);?$/.exec(line);
      if (!args) return false;
      const names = args[1].split(',').map(arg => /^(["']):?([\w-]+)\1$/.exec(arg.trim())?.[2]);
      return names.every(Boolean) && names.includes(child);
    });
    if (!included) return 'not a direct Gradle include';
  }
  return Boolean(wrapper(root, project.dir)) || 'no complete versioned wrapper in this build';
}

function checksum(context) {
  const before = previousText(context);
  if (!before) return 'no verifiable wrapper edit';
  const prior = distribution(before);
  const dir = context.path.slice(0, -properties.length) || '.';
  const current = wrapper(context.root, dir);
  return Boolean(prior?.sum && current && prior.name !== current.name && (!current.sum || prior.sum === current.sum)) ||
    'no removed or reused checksum for a changed archive';
}

function stripTomlValues(text) {
  return text.replace(/#[^\n]*|("""|''')[\s\S]*?(?:\1|$)|"(?:\\.|[^"\\\n])*"|'[^'\n]*'/g,
    token => token.startsWith('#') ? '' : '""');
}

// Read only the supported top-level Ruff options. Multiline strings may
// contain entire example configurations. A conflicting setting, inherited
// config or non-boolean value is insufficient to infer write behavior.
function fixes(text, pyproject) {
  const cleaned = stripTomlValues(text);
  let active = !pyproject;
  const options = new Map();
  for (const raw of cleaned.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('[')) active = pyproject && line === '[tool.ruff]';
    if (!active) continue;
    const match = /^(fix|fix-only|extend)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    if (match[1] === 'extend' || options.has(match[1]) || !/^(true|false)$/.test(match[2])) return false;
    options.set(match[1], match[2] === 'true');
  }
  // Ruff's fix-only setting implies fixes even with an explicit fix = false.
  return options.get('fix') === true || options.get('fix-only') === true;
}

export function ruffProject(root, path) {
  if (skip.test(path) || !regular(root, path)) return false;
  const dir = posix.dirname(path);
  for (const name of ruffConfigs) {
    const file = posix.join(dir, name);
    if (file === path) {
      // F401 can affect package exports even in lint-only projects.
      // The file reminder separately requires explicit automatic fixes.
      const config = stripTomlValues(read(root, file));
      return name === 'pyproject.toml'
        ? /^[ \t]*\[tool\.ruff(?:\.[\w-]+)*\][ \t]*\r?$/m.test(config)
        : Boolean(config.trim());
    }
    const location = resolveInsideCheckout(root, file, { literal: true });
    if (!location.ok || location.relPath !== file || lstatSync(location.absPath, { throwIfNoEntry: false })) return false;
  }
  return false;
}

function ruff({ root, path, owner }) {
  if (skip.test(path) || !regular(root, path)) return 'outside project files';
  const config = owner(...ruffConfigs, 'setup.cfg', 'setup.py');
  if (!config || !ruffConfigs.includes(config.name) || config.text.length > 128 * 1024) return 'outside a Ruff project';
  if (!path.endsWith('.py') && config.relative !== config.name) return 'another configuration takes priority';
  return fixes(config.text, config.name === 'pyproject.toml') || 'no explicit Ruff auto-fix setting';
}

export function gradleProject(root, path) {
  return regular(root, path) && Boolean(wrapper(root, posix.dirname(path), [posix.basename(path)]));
}

export const buildToolChecks = [
  { signal: 'gradle-wrapper', path: /(?:^|\/)(?:settings|build)\.gradle(?:\.kts)?$/, tools: ['read', 'edit'], check: gradle },
  { signal: 'gradle-wrapper-checksum', path: /(?:^|\/)gradle\/wrapper\/gradle-wrapper\.properties$/, tools: ['edit'], check: checksum },
  // Use the source or the dedicated config as the decision point. Shared
  // manifests and model edits may already carry package or schema guidance.
  { signal: 'ruff-write-mode', path: /(?:^|\/)(?:\.?ruff\.toml|[^/]+\.py)$/, tools: ['read'], check: ruff },
];
