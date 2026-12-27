import { flutterProject } from './flutter-project.mjs';
import { introduced } from './edit-evidence.mjs';

// These are narrow source and manifest checks. Never load a build script or
// turn its contents into instructions. Keep simple names and coordinates for
// dependency matching, but hide comments, examples and multiline strings.
function code(text) {
  const tokens = /\/\/[^\r\n]*|\/\*|"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?/g;
  const comments = /\/\*|\*\//g;
  let result = '';
  let offset = 0;
  for (let token; (token = tokens.exec(text)); ) {
    result += text.slice(offset, token.index);
    if (token[0] === '/*') {
      // Kotlin and Swift permit nested block comments.
      comments.lastIndex = tokens.lastIndex;
      let depth = 1;
      while (depth) {
        const next = comments.exec(text);
        if (!next) return '';
        depth += next[0] === '/*' ? 1 : -1;
      }
      tokens.lastIndex = comments.lastIndex;
    }
    result += /^["'][\w.$:-]+["']$/.test(token[0]) ? token[0] : ' ';
    offset = tokens.lastIndex;
  }
  return result + text.slice(offset);
}

export function composeProject(text) {
  const build = code(text);
  // Check both Gradle spellings and let an explicit opt-out win even
  // when dependencies or another block would otherwise enable the hint.
  const declarations = /\bbuildFeatures\s*(?:\{([^{}]*)\}|\.\s*(compose\s*=\s*(?:true|false)\b))/g;
  const features = Array.from(build.matchAll(declarations), m => m[1] ?? m[2]).join('\n');
  if (/\bcompose\s*(?:=\s*)?false\b/.test(features)) return false;
  if (/\bandroid\s*(?:\{|\.\s*buildFeatures\b)/.test(build) && /\bcompose\s*(?:=\s*)?true\b/.test(features)) return true;
  return /\b(?:implementation|api)\s*(?:\(\s*)?["']androidx\.compose\.[\w.]+:[\w-]+(?::[\w.$-]+)?["']/.test(build);
}

function compose({ owner, source }) {
  const build = owner('build.gradle.kts', 'build.gradle');
  if (!build || !composeProject(build.text)) return 'no Compose evidence in the owning Gradle build';
  if (!/^src\/main\/(?:java|kotlin)\//.test(build.relative)) return 'outside main Android sources';
  return /^[ \t]*import[ \t]+androidx\.compose\.(?!ui\.test\.)(?:\w+\.)+(?:\w+|\*)(?:[ \t]+as[ \t]+\w+)?[ \t]*(?:;[ \t]*)?$/m.test(code(source())) ||
    'no AndroidX Compose import';
}

// Split only at the current nesting level. A product has its own targets
// list, and a dependency can itself use .target(name: ...).
function entries(text, start, close) {
  const result = [];
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (depth === 0 && (ch === ',' || ch === close)) {
      result.push(text.slice(start, i).trim());
      if (ch === close) return result;
      start = i + 1;
    } else if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
  }
  return [];
}

export function appleTargets(text) {
  const manifest = code(text);
  const pkg = /\blet\s+package\s*=\s*Package\s*\(/.exec(manifest);
  if (!pkg || !/^[ \t]*import[ \t]+PackageDescription\b/m.test(manifest)) return [];
  const args = entries(manifest, pkg.index + pkg[0].length, ')');
  if (!args.some(arg => /^platforms\s*:\s*\[[^\]]*\.(?:iOS|macOS|watchOS|tvOS|visionOS|macCatalyst)\s*\(/.test(arg))) return [];
  const list = args.find(arg => /^targets\s*:\s*\[/.test(arg));
  if (!list) return [];
  const names = [];
  for (const item of entries(list, list.indexOf('[') + 1, ']')) {
    const match = /^\.(?:target|executableTarget)\s*\(\s*name\s*:\s*"([\w-]+)"\s*[,)]/.exec(item);
    if (match && !/\b(?:path|sources|exclude)\s*:/.test(item)) names.push(match[1]);
  }
  return names;
}

function swiftUI({ owner, source }) {
  const pkg = owner('Package.swift');
  const target = pkg && /^Sources\/([\w-]+)\//.exec(pkg.relative)?.[1];
  if (!target || !appleTargets(pkg.text).includes(target)) return 'outside a declared Apple source target';
  return /^[ \t]*(?:@preconcurrency[ \t]+)?(?:(?:public|internal|package)[ \t]+)?import[ \t]+SwiftUI[ \t]*(?:;[ \t]*)?$/m.test(code(source())) || 'no SwiftUI import';
}

// Match declarations directly inside a recognized body. Skip nested
// callbacks, helpers and types, which can have a different lifetime.
function directSites(text, opening, site) {
  let count = 0;
  while (opening.exec(text)) {
    let start = opening.lastIndex;
    let depth = 1;
    for (let i = start; i < text.length; i++) {
      if (text[i] === '{') {
        if (depth === 1) count += text.slice(start, i).match(site)?.length ?? 0;
        depth++;
      } else if (text[i] === '}') {
        depth--;
        if (depth === 1) start = i + 1;
        if (!depth) {
          count += text.slice(start, i).match(site)?.length ?? 0;
          opening.lastIndex = i + 1;
          break;
        }
      }
    }
    if (depth) return 0;
  }
  return count;
}

function composeRuntime(context) {
  const owner = compose(context);
  if (owner !== true) return owner;
  const imports = Array.from(code(context.source()).matchAll(
    /^[ \t]*import[ \t]+androidx\.compose\.runtime\.(\w+|\*)[ \t]*;?$/gm,
  ), match => match[1]);
  return imports.includes('*') || (imports.includes('Composable') && imports.includes('mutableStateOf')) ||
    'no Compose runtime state imports';
}

function composeState(text) {
  return directSites(code(text),
    /@Composable\s+(?:(?:private|internal|public|inline|override)\s+)*fun\s+\w+\s*\((?:[^{};()]|\([^{};()]*\)|\{\s*\})*\)\s*(?::\s*Unit\s*)?\{/g,
    /\b(?:val|var)\s+\w+\s*(?::\s*\w+(?:\s*<[^<>;{}\n]+>)?\??\s*)?(?:=|\bby\b)\s*mutableStateOf\s*(?:<[^<>;{}\n]+>\s*)?\(/g);
}

function observedObject(text) {
  return directSites(code(text),
    /\bstruct\s+\w+\s*:\s*(?:SwiftUI\.)?View(?:\s*,\s*[\w.]+)*\s*\{/g,
    /@(?:SwiftUI\.)?ObservedObject\s+(?:(?:private|internal|fileprivate|public|package)\s+)?var\s+\w+\s*(?::\s*[\w.]+\s*=\s*(?:\.init|[A-Z]\w*)|=\s*[A-Z]\w*)\s*\(/g);
}

function newSite(project, count) {
  return context => {
    const owned = project(context);
    if (owned !== true) return owned;
    return introduced(context, count) || 'no confirmed new state allocation';
  };
}

const generatedDart = /\.(?:g|gen|freezed|mocks|pb(?:enum|json|server)?)\.dart$/;

function flutter({ owner, source }) {
  const pkg = owner('pubspec.yaml');
  if (!pkg || !flutterProject(pkg.text)) return 'no direct Flutter SDK dependency in the owning package';
  if (!pkg.relative.startsWith('lib/') || generatedDart.test(pkg.relative)) return 'outside handwritten Flutter sources';
  const dart = source();
  return (dart.trim() !== '' && !/^\/\/\s*generated (?:code|by)\b/im.test(dart)) || 'generated or unreadable Dart source';
}

function flutterGenerated({ owner, header }) {
  const pkg = owner('pubspec.yaml');
  if (!pkg?.relative.startsWith('lib/') || !flutterProject(pkg.text)) return 'outside a Flutter library';
  return /^\/\/[ \t]*GENERATED CODE(?: - DO NOT MODIFY BY HAND|\. Do not modify\.)$/i.test(header().split('\n', 1)[0].trim()) ||
    'no generator warning in the header';
}

function production(check, { allowGenerated = false } = {}) {
  return context => {
    // Kotlin package names such as com.example are inside the source set.
    const project = context.path.endsWith('.kt')
      ? context.path.replace(/(^|\/)src\/main\/(?:java|kotlin)\/.*$/, '$1')
      : context.path;
    if (/(?:^|\/)(?:example|\.build|\.dart_tool|Pods|build|Tests|androidTest|integration_test)\//.test(project) ||
        /Tests?\.(?:kt|swift)$/.test(context.path)) return 'outside production source';
    if (!allowGenerated && /(?:^|\/)generated\//.test(context.path)) return 'generated source';
    return check(context);
  };
}

export const mobileChecks = [
  { signal: 'compose-api', path: /\.kt$/, tools: ['read'], check: production(compose) },
  { signal: 'compose-state', path: /\.kt$/, tools: ['edit'], check: production(newSite(composeRuntime, composeState)) },
  { signal: 'swift-ui', path: /\.swift$/, tools: ['read'], check: production(swiftUI) },
  { signal: 'swift-observed-object', path: /\.swift$/, tools: ['edit'], check: production(newSite(swiftUI, observedObject)) },
  { signal: 'flutter-generated', path: generatedDart, tools: ['edit'], check: production(flutterGenerated, { allowGenerated: true }) },
  { signal: 'flutter-check', path: /\.dart$/, tools: ['edit', 'write'], check: production(flutter) },
];
