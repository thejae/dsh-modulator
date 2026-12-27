import { lstatSync } from 'node:fs';
import { frameworkFacts } from '../adapters/framework-context.mjs';
import { inspectStackFile, signalFacts } from '../adapters/stack-signals.mjs';
import { projectPath, resolveInsideCheckout } from '../adapters/pi/observations.mjs';
import { globMatch } from '../contracts/index.mjs';

const fileRule = rule => ['stack_signal', 'framework_source'].includes(rule.when.detector);

// Use literal CLI paths, including leading @. Refuse ambiguous spellings that
// file tools would expand to another target, even if both files are local.
function resolveFile(root, file) {
  const target = resolveInsideCheckout(root, file, { literal: true });
  if (!target.ok || /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(file + target.relPath)) return null;
  const path = projectPath(root, file, value => value);
  if (resolveInsideCheckout(root, path).absPath !== target.absPath) return null;
  try {
    return lstatSync(target.absPath).isFile() ? { path, real: target.relPath } : null;
  } catch {
    return null;
  }
}

function explainRule(when, target, input, checks, registry) {
  const silent = reason => ({ status: 'silent', reason });
  if (when.role && ![when.role].flat().includes('build')) return silent('different role');
  if (when.tool && !when.tool.includes(input.tool)) return silent('different operation');
  if (when.command) return silent('requires a command');
  if (when.path && ![when.path].flat().some(p => globMatch(p, target.path) || globMatch(p, target.real))) {
    return silent('outside rule path');
  }

  const { signal, framework, major } = when.params;
  if (signal) {
    const check = checks.find(row => row.signal === signal);
    if (!check || check.reason.startsWith('unavailable')) {
      return { status: 'unavailable', reason: check?.reason ?? 'unavailable project evidence' };
    }
    if (!check.matched) return silent(check.reason);
  } else if (input.observations.facts.js_framework !== framework) {
    return silent(`no unambiguous ${framework} source in the owning package`);
  }

  // Test only the detector's file predicates. There is no execution result,
  // event stream, engine session, or proposed edit in this inspection.
  const result = registry.getDetector(when.detector).run(input, null, when.params);
  if (!result.matched) return silent(major ? `requires installed major ${major}` : 'insufficient evidence');
  return {
    status: 'evidence',
    reason: signal ? `matched ${signal} in the owning project` : `${framework} source`,
    ...(result.facts?.framework_version && { version: result.facts.framework_version }),
  };
}

export function explainStackFile({ root, file, operation = 'read', adapter, discovered, resolution, registry }) {
  const target = resolveFile(root, file);
  if (!target) return { ok: false, error: 'Expected an existing regular file inside the repository with a safe path.' };
  if (!discovered.ok || !resolution.ok) {
    return { ok: false, error: 'Rule activation failed. Run explain without --file for pack diagnostics.' };
  }

  const active = resolution.activeRules.filter(({ rule }) => fileRule(rule));
  const usesDetector = name => active.some(({ rule }) => rule.when.detector === name);
  const signals = new Set(active.map(({ rule }) => rule.when.params.signal).filter(Boolean));
  const checks = inspectStackFile(root, target.path, operation, signal => signals.has(signal));
  const facts = {
    ...frameworkFacts({ usesDetector }, root, 'build', operation, target.path),
    ...signalFacts(checks),
  };
  const input = { path: target.path, tool: operation, observations: { facts } };
  const rules = active.map(({ rule, pack_id }) => ({
    rule_id: rule.id, pack_id,
    ...explainRule(rule.when, target, input, checks, registry),
    ...(rule.when.model && !resolution.model && { model_pending: true }),
  }));
  // Disabled and replaced definitions have no active predicate. Match their
  // origins as well as their IDs so a replacement can't inherit old evidence.
  for (const { rule_id, pack_id, source_path, status, disabled_by } of resolution.explain) {
    if (status !== 'disabled' && status !== 'overridden') continue;
    const pack = discovered.packs.find(p => p.pack_id === pack_id && p.source_path === source_path);
    const rule = pack?.pack.rules.find(r => r.id === rule_id);
    if (rule && fileRule(rule)) {
      rules.push({ rule_id, pack_id, status, reason: disabled_by ?? 'replaced by another pack' });
    }
  }
  return {
    ok: true, file: target.real, adapter, operation, role: 'build', rules,
    ...(resolution.packs.some(pack => pack.status === 'skipped_unapproved') && { unapproved_packs_skipped: true }),
    ...(!rules.length && { reason: 'No file-specific stack rules were loaded. Check stack selection and pack discovery.' }),
  };
}

export function formatStackFile(report) {
  if (!report.ok) return `Error: ${report.error}\n`;
  const lines = [
    `Build evidence for ${report.file} (${report.adapter}, ${report.operation})`,
    'Current file only. Delivery depends on a successful tool result and session policy.',
  ];
  if (report.unapproved_packs_skipped) lines.push('Unapproved packs omitted. Run explain without --file for pack diagnostics.');
  if (report.reason) lines.push(report.reason);
  for (const { status, rule_id, pack_id, reason, version, model_pending } of report.rules) {
    lines.push(`  [${status}] ${rule_id} (${pack_id}) — ${reason}` +
      (version ? `, ${version}` : '') + (model_pending ? ' (use --model to check eligibility)' : ''));
  }
  return lines.join('\n') + '\n';
}
