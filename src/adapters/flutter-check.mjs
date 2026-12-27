// The strict profile observes only direct Flutter packages and commands.
// It never invokes Flutter, FVM or a package manager.
import { posix } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { splitShellCommand } from '../shell-command.mjs';
import { flutterProject } from './flutter-project.mjs';

// Replay only the failures still owed on each snapshot. Partial passes
// must be earned together in the current session.
export function applyFlutterResult(shared, [digest, folder, kind, outcome]) {
  const failures = kind === 'analyze' ? (shared.failedAnalyses ??= new Set()) : shared.failedTestDigests;
  const key = digest + ':' + folder;
  if (outcome === 'failed') failures.add(key);
  if (outcome === 'passed') failures.delete(key);
}

export function restoreFlutterState(check, start, later) {
  const { prefix, projects } = check;
  // Resume replaces the start event. Prefer the baseline carried forward
  // by the first recorded edit or command, even after multiple resumes.
  const original = later.find(facts => facts[`${prefix}_baseline_projects`]);
  const saved = original ?? start;
  const dirs = saved[`${prefix}_baseline_projects`];
  const hashes = saved[`${prefix}_baseline_sources`];
  if (!Array.isArray(dirs) || !Array.isArray(hashes) || dirs.length !== hashes.length) return false;
  check.savedBaseline = Boolean(original);
  const current = projects.baseline;
  projects.baseline = new Map(dirs.map((dir, index) => [dir, hashes[index]]));
  projects.digest = null;
  // As in the live scan, support-only edits must not open a check.
  if (current?.size === dirs.length && dirs.every(dir => current.get(dir) === projects.baseline.get(dir))) {
    check.lastDigest = check.baselineDigest;
  }
  for (const facts of later) {
    const result = facts[`${prefix}_flutter_result`];
    if (Array.isArray(result)) applyFlutterResult(check.shared, result);
  }
  return true;
}

const excluded = /(?:^|\/)(?:example|examples|test|tests|integration_test|build|generated|vendor|\.dart_tool)\//;

// Every pubspec stops inheritance, including a plain Dart or malformed one.
// Include tests and configuration in the receipt digest, but keep them out
// of the per-package source comparison that decides which packages need work.
export function flutterScope(files, isInput, present, readConfig, baseline) {
  const roots = new Set();
  const owners = new Set();
  const supporting = new Set();
  const launchers = new Map();
  for (const file of files) {
    if (posix.basename(file) !== 'pubspec.yaml') continue;
    if (file.startsWith('/') || file.split('/').length > 32 || roots.size >= 200) return { incomplete: true };
    if (present(file)) roots.add(posix.dirname(file));
  }
  const nearest = file => {
    for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
      if (roots.has(dir)) return dir;
      if (dir === '.' || dir === '/') return null;
    }
  };
  const sources = new Map();
  const flutter = new Map();
  for (const file of files) {
    if (!isInput(file) || excluded.test(file)) continue;
    const dir = nearest(file);
    if (!dir || !posix.relative(dir, file).startsWith('lib/')) continue;
    if (!flutter.has(dir)) flutter.set(dir, flutterProject(readConfig(posix.join(dir, 'pubspec.yaml')) ?? ''));
    if (!flutter.get(dir)) continue;
    sources.set(file, dir);
    owners.add(dir);
  }

  // Staging the deletion of the last source also removes its path from
  // git ls-files. Keep the existing package as an empty source snapshot
  // while its pubspec still declares Flutter, including for pre-run scans.
  for (const dir of baseline?.keys() ?? []) {
    if (owners.has(dir) || !roots.has(dir)) continue;
    if (flutterProject(readConfig(posix.join(dir, 'pubspec.yaml')) ?? '')) owners.add(dir);
  }

  const ancestors = new Map();
  for (const dir of owners) {
    let launcher = 'flutter';
    // FVM can pin a whole workspace or just one package. Include ignored
    // pins too: they still change which SDK a package uses.
    for (let here = dir; ; here = posix.dirname(here)) {
      if (!ancestors.has(here)) {
        const pin = ['.fvmrc', '.fvm/fvm_config.json'].map(name => posix.join(here, name)).find(present);
        if (pin) supporting.add(pin);
        ancestors.set(here, Boolean(pin));
      }
      if (ancestors.get(here)) launcher = 'fvm';
      if (here === '.') break;
    }
    launchers.set(dir, launcher);
  }
  for (const file of files) {
    if (ancestors.has(posix.dirname(file)) && /^(?:pubspec(?:_overrides)?\.yaml|pubspec\.lock|analysis_options\.yaml)$/.test(posix.basename(file))) {
      supporting.add(file);
    } else if (/(?:^|\/)test\/.+\.dart$/.test(file)) {
      const dir = nearest(file);
      if (owners.has(dir) && posix.relative(dir, file).startsWith('test/')) supporting.add(file);
    }
  }
  return { owners, supporting, launchers, owner: file => sources.get(file) };
}

// One unmasked result per receipt. A chain of checks cannot attribute a
// summary to one folder. The host's simple timeout wrapper is harmless.
export function flutterCommand(segments, command) {
  if (!segments.length || segments.length > 2 ||
      segments.some(s => s.expands || s.dynamicPath || s.masked || s.filters.length)) return false;
  // The general parser can skip a sourced activation script. The strict
  // profile requires every shell command to be accounted for.
  if (splitShellCommand(command)?.commands.length !== segments.length) return false;
  if (segments.length === 2 && (segments[0].tokens[0] !== 'cd' || segments[0].tokens.length !== 2 ||
      !/^cd[ \t]/.test(segments[0].raw.trim()))) return false;
  return /^(?:g?timeout[ \t]+\d+(?:\.\d+)?[smhd]?[ \t]+)?(?:fvm[ \t]+)?flutter[ \t]+(?:analyze|test)(?:[ \t]+--no-pub)?$/.test(segments.at(-1).raw.trim());
}

function summary(output) {
  return stripVTControlCharacters(output.slice(-4096)).trim().split(/[\r\n]/).at(-1).trim();
}

export function flutterProof(tokens, output = '') {
  const last = summary(output);
  return tokens.includes('test')
    ? /^(?:[\d:]+\s+)?\+[1-9]\d*(?:\s+~\d+)?: All tests passed!$/.test(last)
    : /^No issues found!(?: \(ran in [^)]+\))?$/.test(last);
}

// No tests selected is neither a successful test nor a failed suite.
// A package with no tests can still run the analyzer.
export function flutterEmptySuite(output = '') {
  if (/Some tests failed\.|\+\d+[^\r\n]* -[1-9]\d*:|\bError:/i.test(output.slice(-4096))) return false;
  return /^(?:No tests (?:ran|were found|found)|Test directory "test" (?:not found|does not appear to contain any test files))\.?$/.test(summary(output));
}

// A failing child process can itself log a missing command or exit 127.
// Only a shell diagnostic for the expected launcher excuses the check.
export function flutterLauncherMissing(program, exitCode, output = '') {
  if (exitCode !== 127 || output.length > 1024) return false;
  const match = /^(?:[^:\r\n]+: )*(?:(flutter|fvm): (?:command )?not found|command not found: (flutter|fvm))$/i.exec(
    stripVTControlCharacters(output).trim());
  return Boolean(match && (match[1] ?? match[2]) === program);
}
