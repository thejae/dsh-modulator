// File-level framework evidence. Only adapters read the checkout. The detector
// can replay a decision later using the same bounded facts.
import { lstatSync } from 'node:fs';
import { join, posix } from 'node:path';
import { isReleaseVersion } from '../detectors/framework.mjs';
import { readSmallFileInsideCheckout, resolveInsideCheckout } from './pi/observations.mjs';

const IGNORED = new Set([
  '.git', '.next', '.expo', 'node_modules', 'vendor', 'deps', '_build', 'dist',
  'test', 'tests', '__tests__', 'fixtures', '__fixtures__', 'examples',
]);

export function stackDependencies(text) {
  try {
    const pkg = JSON.parse(text);
    const dependencies = {};
    if ([pkg?.dependencies, pkg?.devDependencies].some(deps => Object.hasOwn(deps ?? {}, 'typescript'))) {
      dependencies.typescript = true;
    }
    for (const name of ['next', 'expo', 'prisma', '@prisma/client', 'react', '@angular/core', 'vue', 'convex', 'valdi_core',
      'tailwindcss', '@tailwindcss/cli']) {
      const value = pkg?.dependencies?.[name] ?? pkg?.devDependencies?.[name];
      if (typeof value === 'string' && value.trim()) dependencies[name] = value;
    }
    return dependencies;
  } catch {
    return {};
  }
}

function frameworkForFile(file, dependencies) {
  const app = /^(?:src\/)?app\//.test(file);
  const next = dependencies.next && (app || /^(?:src\/)?pages\//.test(file) ||
    /^(?:next\.config|(?:src\/)?(?:middleware|proxy|instrumentation))\.[cm]?[jt]s$/.test(file));
  const expo = dependencies.expo && (app || /^(?:App\.[jt]sx?|app\.config\.[jt]s)$/.test(file));
  // Both routers use app/. Don't guess which framework owns a shared route.
  if (next && expo) return null;
  return next ? 'next' : expo ? 'expo' : null;
}

// Inspect only the first matching installation, including hoisted dependencies.
// A local broken link, malformed manifest or non-release version rules out guessing
// from a more distant installation. Never import project code or run a package manager.
function installedVersion(root, dir, name) {
  for (;;) {
    const pkg = posix.join(dir, 'node_modules', name);
    if (!resolveInsideCheckout(root, pkg, { literal: true }).ok) return null;
    if (lstatSync(join(root, pkg), { throwIfNoEntry: false })) {
      const file = readSmallFileInsideCheckout(root, posix.join(pkg, 'package.json'));
      if (!file) return null;
      try {
        const info = JSON.parse(file.text);
        return info?.name === name && isReleaseVersion(info.version) ? info.version : null;
      } catch {
        return null;
      }
    }
    if (dir === '.') return null;
    dir = posix.dirname(dir);
  }
}

export function versionFacts(root, dir, name, range) {
  const version = installedVersion(root, dir, name);
  const declared = /^[~^]?(\d{1,4})(?:\.\d{1,5}){0,2}$/.exec(range);
  return {
    ...(version ? { installed_version: version } : {}),
    ...(declared ? { declared_major: Number(declared[1]) } : {}),
  };
}

export function frameworkFacts(engine, cwd, role, tool, path, model) {
  if (role !== 'build' || !path || !['read', 'edit', 'write'].includes(tool) ||
      !engine.usesDetector?.('framework_source', {}, { model, role })) return {};
  const { ok, relPath } = resolveInsideCheckout(cwd, path);
  if (!ok || !/\.[cm]?[jt]sx?$/.test(relPath) || /\.(?:spec|test|d)\.[cm]?[jt]sx?$/.test(relPath)) return {};
  const segments = relPath.split('/');
  if (segments.length > 32 || segments.some(part => IGNORED.has(part))) return {};

  try {
    for (let dir = posix.dirname(relPath); ; dir = posix.dirname(dir)) {
      const manifest = posix.join(dir, 'package.json');
      const stat = lstatSync(join(cwd, manifest), { throwIfNoEntry: false });
      if (stat) {
        // Stop even for an unreadable manifest or a package with no matching dependency.
        if (!stat.isFile()) return {};
        const file = readSmallFileInsideCheckout(cwd, manifest);
        if (!file) return {};
        const deps = stackDependencies(file.text);
        const name = frameworkForFile(dir === '.' ? relPath : relPath.slice(dir.length + 1), deps);
        if (!name) return {};
        return {
          js_framework: name === 'next' ? 'nextjs' : 'expo',
          ...versionFacts(cwd, dir, name, deps[name]),
        };
      }
      if (dir === '.') return {};
    }
  } catch {
    // Missing or unreadable project metadata cannot justify framework guidance.
    return {};
  }
}
