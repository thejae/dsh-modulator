import { introduced } from './edit-evidence.mjs';
import { stackDependencies } from './framework-context.mjs';

export const bazelFiles = ['MODULE.bazel', 'WORKSPACE.bazel', 'WORKSPACE', 'BUILD.bazel', 'BUILD'];

export function valdiBuild(text) {
  // Check actual declarations. A comment mentioning Valdi is not a target.
  const code = text.replace(/#[^\r\n]*/g, '');
  return /^[ \t]*valdi_module\s*\(/m.test(code) ||
    /^[ \t]*(?:bazel_dep|module|workspace)\s*\(\s*name\s*=\s*["']valdi["']/m.test(code) ||
    /^[ \t]*load\s*\(\s*["']@valdi\/\//m.test(code);
}

// Keep the names of direct value imports and check calls outside comments,
// strings and examples in templates. Deliberately skip aliases and namespaces.
function imports(text) {
  const modules = new Map();
  const tokens = /^[ \t]*import\s+(?:[\w$]+\s*,\s*)?\{([^{};]{1,2048})\}\s*from\s*["']([^"'\s]+)["']|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|(?![\s\S]))|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*(?:`|(?![\s\S]))/gm;
  const code = text.replace(tokens, (_, bindings, name) => {
    if (bindings) {
      if (!modules.has(name)) modules.set(name, new Set());
      for (const binding of bindings.split(',')) {
        const local = binding.trim();
        if (/^[\w$]+$/.test(local)) modules.get(name).add(local);
      }
    }
    return ' ';
  });
  const has = (module, binding) => modules.get(module)?.has(binding);
  return { code, has };
}

function inPackage(name, match) {
  return ({ owner, source }) => {
    const pkg = owner('package.json');
    if (!pkg || !stackDependencies(pkg.text)[name]) return 'no owning dependency on ' + name;
    const text = source();
    if (!text || text.length > 256 * 1024) return 'unavailable or oversized source';
    return match(text, pkg.relative);
  };
}

const react = inPackage('react', text => {
  if (!text.includes('valdi_core/src/Component')) return true;
  const { has } = imports(text);
  if (has('valdi_core/src/Component', 'Component') || has('valdi_core/src/Component', 'StatefulComponent')) return 'ambiguous TSX component';
  return true;
});

function reactEffect(context) {
  const owner = react(context);
  if (owner !== true) return owner;
  return hookCalls(context.source(), (_, match) => /Effect$/.test(match[1])) > 0 ||
    'no call to an imported React effect';
}

const angular = inPackage('@angular/core', text => {
  const { code, has } = imports(text);
  return (has('@angular/core', 'Component') && /@Component\s*\(\s*\{/.test(code)) ||
    'no Angular component declaration';
});

function* setupScripts(text) {
  const sfc = text.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  for (const section of sfc.split(/<script\b/).slice(1)) {
    const block = /^([^>]{0,512})>([\s\S]*?)<\/script\s*>/.exec(section);
    if (!block) continue;
    const [, attrs, body] = block;
    if (/(?:^|\s)setup(?:\s|$)/.test(attrs)) yield imports(body).code;
  }
}

const vue = inPackage('vue', text => {
  for (const code of setupScripts(text)) {
    if (/(?<![\w$.])defineProps\s*[<(]/.test(code)) return true;
  }
  return 'no props declaration in a script setup block';
});

function hasGeneratedBinding(has, fn, file) {
  const depth = file.split('/').length - 2;
  const server = (depth ? '../'.repeat(depth) : './') + '_generated/server';
  return has(server, fn) || has(server + '.js', fn);
}

const convex = inPackage('convex', (text, file) => {
  if (!file.startsWith('convex/') || file.includes('/_generated/')) return 'outside Convex function sources';
  const { code, has } = imports(text);
  for (const [, fn] of code.matchAll(/(?<![\w$.])(query|mutation|action|internalQuery|internalMutation|internalAction|httpAction)\s*\(/g)) {
    if (hasGeneratedBinding(has, fn, file)) return true;
  }
  return 'no function registered through the generated server';
});

function valdi({ owner, source }) {
  const markers = [...bazelFiles, 'package.json'];
  const nearest = owner(...markers);
  // A workspace file and the actual build target can be siblings. A
  // package boundary still prevents inheriting an unrelated ancestor.
  if (!nearest || !markers.some(name => {
    const marker = owner(name);
    if (marker?.dir !== nearest.dir) return false;
    return name === 'package.json' ? Boolean(stackDependencies(marker.text).valdi_core) : valdiBuild(marker.text);
  })) return 'no owning Valdi target';
  const text = source();
  if (!text || text.length > 256 * 1024) return 'unavailable or oversized source';
  const { code, has } = imports(text);
  for (const [, base] of code.matchAll(/\bextends\s+((?:Stateful)?Component)\b/g)) {
    if (has('valdi_core/src/Component', base)) return true;
  }
  return 'no imported Valdi base class';
}

// Keep the operation-specific checks independent of a prior reminder. A
// reader may have looked at another file or entered the session mid-edit.
function newRisk(scope, count, reason) {
  return context => {
    const evidence = scope(context);
    if (evidence !== true) return evidence;
    if (!context.input) return 'requires the old and new edit text';
    return introduced(context, text => count(text, context)) || reason;
  };
}

function hookCalls(text, accept) {
  const { code, has } = imports(text);
  let count = 0;
  for (const call of code.matchAll(/(?<![\w$.])(use(?:Effect|LayoutEffect|State|Reducer|Memo|Callback|Ref|Context))\s*(?:<[^;()]{1,128}>\s*)?\(/g)) {
    if (has('react', call[1]) && accept(code, call)) count++;
  }
  return count;
}

function conditionalHooks(text) {
  return hookCalls(text, (code, call) => {
    // Keep line endings for semicolon-free returns. Match one balanced
    // level inside the condition so a later log() cannot be part of it.
    const prefix = code.slice(Math.max(0, call.index - 384), call.index)
      .replace(/\b(?:const|let|var)\s+(?:\w+|\[[\w,\s]+\])\s*=\s*$/, '').trimEnd();
    return /\bif\s*\((?:[^(){};]|\([^(){};]*\))*\)\s*(?:\{|\{\s*return\b[^;{}\r\n]*;?\s*\}|return\b[^;{}\r\n]*;?)?$/.test(prefix);
  });
}

function asyncEffects(text) {
  return hookCalls(text, (code, call) => /Effect$/.test(call[1]) &&
    /^\s*async\s*(?:function\b|\(\s*\)\s*=>)/.test(code.slice(call.index + call[0].length, call.index + call[0].length + 96)));
}

// Visit direct properties of a bounded object literal, skipping nested values.
// A spread or computed property could supply or replace the evidence.
function properties(code, start, method) {
  const fields = new Map();
  let depth = 0;
  let begin = start;
  for (let i = start; i < Math.min(code.length, start + 8192); i++) {
    const ch = code[i];
    if (depth === 0 && (ch === ',' || ch === '}')) {
      const part = code.slice(begin, i).trim();
      if (part) {
        const match = /^(\w+)\s*(?::\s*([\s\S]*))?$/.exec(part) ?? method?.exec(part);
        if (!match || fields.has(match[1])) return null;
        fields.set(match[1], match[2] ?? '');
      }
      if (ch === '}') return fields;
      begin = i + 1;
    } else if ('{[('.includes(ch)) depth++;
    else if ('}])'.includes(ch) && --depth < 0) return null;
  }
  return null;
}

function moduleImports(text) {
  const { code, has } = imports(text);
  if (!has('@angular/core', 'Component')) return 0;
  let count = 0;
  for (const match of code.matchAll(/@Component\s*\(\s*\{/g)) {
    const fields = properties(code, match.index + match[0].length);
    if (fields?.get('standalone') === 'false' && fields.has('imports')) count++;
  }
  return count;
}

function propMutations(text) {
  let count = 0;
  for (const code of setupScripts(text)) {
    const aliases = new Map();
    for (const [, name, fields] of code.matchAll(/\bconst\s+(\w+)\s*=\s*defineProps\s*[<(]\s*(?:\{([^{}]{0,4096})\})?/g)) {
      const arrays = new Set();
      // A router or a history object may also offer push and pop. For
      // those methods require an array field in this declaration.
      for (const [, field] of (fields ?? '').matchAll(/(?:^|[,;\n])\s*(\w+)\??\s*:\s*(?:Array\b|[\w.]+\s*\[\s*\])/g)) {
        arrays.add(field);
      }
      aliases.set(name, arrays);
    }
    for (const [, name, field, method] of code.matchAll(/(?<![\w$.])(\w+)\s*\.\s*(\w+)\s*(?:=(?![=>])|\.\s*(sort|reverse|splice|push|pop|shift|unshift)\s*\()/g)) {
      if (!aliases.has(name)) continue;
      if ((method === 'push' || method === 'pop') && !aliases.get(name).has(field)) continue;
      count++;
    }
  }
  return count;
}

function unvalidatedHandlers(text, context) {
  const file = context.owner('package.json').relative;
  const { code, has } = imports(text);
  const method = /^(?:async\s+)?(handler)\s*(\([\s\S]*)$/;
  let count = 0;
  for (const match of code.matchAll(/\bexport\s+const\s+\w+\s*=\s*(query|mutation|action)\s*\(\s*\{/g)) {
    const fn = match[1];
    if (!hasGeneratedBinding(has, fn, file)) continue;
    const fields = properties(code, match.index + match[0].length, method);
    if (!fields || fields.has('args')) continue;
    const handler = fields.get('handler') ?? '';
    const params = handler
      .replace(/^(?:async\b\s*)?(?:function\b\s*(?:[\w$]+\s*)?)?/, '')
      .replace(/^\(\s*\{[\w$,:\s]*\}/, '(context');
    // Only accept a simple context type. A comma inside a generic or tuple
    // would otherwise look like a second argument.
    if (/^\(\s*[\w$]+\s*(?::\s*[\w$.]+\s*)?,\s*(?:[A-Za-z_$]|\{)/.test(params)) count++;
  }
  return count;
}

const reactOrder = newRisk(react, conditionalHooks, 'no confirmed new hook after a guard');
const asyncEffect = newRisk(react, asyncEffects, 'no confirmed new async effect callback');
const angularScope = newRisk(angular, moduleImports, 'no confirmed new imports on a non-standalone component');
const vueMutation = newRisk(vue, propMutations, 'no confirmed new prop mutation');
const convexArgs = newRisk(convex, unvalidatedHandlers, 'no confirmed new public handler missing args');
const valdiHook = newRisk(valdi, text => hookCalls(text, () => true), 'no confirmed new React hook in Valdi');

// The first read is early enough to guide an edit. No intervention on scans
// of package metadata or when a source file happens to have a UI extension.
export const webChecks = [
  { signal: 'react-hooks', dependency: 'react', path: /\.[jt]sx?$/, tools: ['read'], check: reactEffect },
  { signal: 'angular-components', dependency: '@angular/core', path: /\.ts$/, tools: ['read'], check: angular },
  { signal: 'vue-api', dependency: 'vue', path: /\.vue$/, tools: ['read'], check: vue },
  { signal: 'convex-docs', dependency: 'convex', path: /\.[jt]s$/, tools: ['read'], check: convex },
  { signal: 'valdi-api', path: /\.tsx$/, tools: ['read'], check: valdi },
  { signal: 'react-hook-order', path: /\.[jt]sx?$/, tools: ['edit'], check: reactOrder },
  { signal: 'react-async-effect', path: /\.[jt]sx?$/, tools: ['edit'], check: asyncEffect },
  { signal: 'angular-import-scope', path: /\.ts$/, tools: ['edit'], check: angularScope },
  { signal: 'vue-prop-mutation', path: /\.vue$/, tools: ['edit'], check: vueMutation },
  { signal: 'convex-arguments', path: /\.[jt]s$/, tools: ['edit'], check: convexArgs },
  { signal: 'valdi-react-hook', path: /\.tsx$/, tools: ['edit'], check: valdiHook },
];
