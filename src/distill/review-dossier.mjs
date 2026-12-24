// Plain-English Team Review Dossier Generator for Pi Modulator v2 (Plan Step 6).
// Produces a structured dossier and PR-ready Markdown document covering evidence turns,
// rule diff, detector/capability requirements, silent-trial plan, and rollback/retirement criteria.
// Pure Node >=22.19 ESM, zero external dependencies.

import {
  DEFAULT_CAPABILITIES,
  PACK_PRECEDENCE,
  requiredCapabilitiesForRule,
} from '../contracts/index.mjs';
import { createDefaultRegistry } from '../detectors/index.mjs';
import { redactEvidence } from './evidence.mjs';

function escapeCell(raw) {
  return String(raw ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim();
}

/**
 * Produce a clean, deterministic unified line diff between two JSON strings
 * using an LCS table (suitable for small rule JSON objects).
 */
export function buildUnifiedLineDiff(beforeText, afterText, { beforeLabel = 'previous', afterLabel = 'proposed' } = {}) {
  const a = beforeText ? beforeText.split('\n') : [];
  const b = afterText ? afterText.split('\n') : [];

  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));

  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const lines = [`--- ${beforeLabel}`, `+++ ${afterLabel}`];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      lines.push(` ${a[i]}`);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      lines.push(`-${a[i]}`);
      i += 1;
    } else {
      lines.push(`+${b[j]}`);
      j += 1;
    }
  }
  while (i < m) {
    lines.push(`-${a[i]}`);
    i += 1;
  }
  while (j < n) {
    lines.push(`+${b[j]}`);
    j += 1;
  }
  return lines.join('\n');
}

function findOverriddenRule(ruleId, existingPacks = []) {
  if (!ruleId || !Array.isArray(existingPacks)) return null;
  for (const layer of PACK_PRECEDENCE) {
    for (const entry of existingPacks) {
      const pack = entry?.pack ?? entry;
      if (!pack || pack.layer !== layer || !Array.isArray(pack.rules)) continue;
      const found = pack.rules.find((r) => r?.id === ruleId);
      if (found) {
        return {
          pack_id: pack.pack_id,
          pack_layer: pack.layer,
          pack_version: pack.version,
          rule: structuredClone(found),
        };
      }
    }
  }
  return null;
}

/**
 * Build a structured review dossier combining the mined failure cluster, drafted team rule pack,
 * detector/capability metadata, layering impact, silent-trial plan, and rollback/retirement criteria.
 *
 * @param {{
 *   cluster: object,
 *   draft: object,
 *   registry?: import('../contracts/types.mjs').RegistryInterface,
 *   existingPacks?: Array<object>,
 *   silentTrialConfig?: {
 *     targetTasks?: string,
 *     maxFalsePositiveRate?: number,
 *     maxUnknownRate?: number,
 *     minTriggerRate?: number,
 *     minBaselineMissRate?: number,
 *     maxBaselineCompliance?: number,
 *     minCheckpointLift?: number,
 *   },
 * }} options
 */
export function buildReviewDossier({
  cluster,
  draft,
  registry = createDefaultRegistry(),
  existingPacks = [],
  silentTrialConfig = {},
} = {}) {
  if (!cluster || typeof cluster !== 'object') {
    throw new TypeError('buildReviewDossier: expected "cluster" object');
  }
  if (!draft || typeof draft !== 'object' || !draft.rule) {
    throw new TypeError('buildReviewDossier: expected "draft" object containing a drafted rule');
  }

  cluster = redactEvidence(cluster);
  const rule = redactEvidence(draft.rule);
  const pack = draft.pack;
  const triggerDetectorName = rule.when?.detector ?? null;
  const expectDetectorName = rule.expect?.detector ?? null;
  const triggerDetector = triggerDetectorName ? registry.getDetector(triggerDetectorName) : null;
  const expectDetector = expectDetectorName ? registry.getDetector(expectDetectorName) : null;

  const transformName =
    typeof rule.do?.change === 'string'
      ? rule.do.change
      : typeof rule.do?.change?.transform === 'string'
        ? rule.do.change.transform
        : null;
  const transformDef = transformName ? registry.getTransform(transformName) : null;

  const requiredCaps = requiredCapabilitiesForRule(rule);
  const overrideTarget = draft.previous_rule
    ? {
        pack_id: pack?.pack_id ?? 'team-local-rules',
        pack_layer: 'team',
        pack_version: pack?.version ?? '0.1.0',
        rule: draft.previous_rule,
      }
    : findOverriddenRule(rule.id, existingPacks);

  const beforeJson = overrideTarget ? JSON.stringify(redactEvidence(overrideTarget.rule), null, 2) : '';
  const afterJson = JSON.stringify(rule, null, 2);
  const ruleDiff = buildUnifiedLineDiff(beforeJson, afterJson, {
    beforeLabel: overrideTarget
      ? `${overrideTarget.pack_id}@${overrideTarget.pack_version} [${overrideTarget.pack_layer}] (${overrideTarget.rule.id})`
      : '/dev/null (new team rule)',
    afterLabel: `${pack?.pack_id ?? 'team-local-rules'}@${pack?.version ?? '0.1.0'} [team] (${rule.id})`,
  });

  const silentPlan = {
    target_tasks: silentTrialConfig.targetTasks ?? '10-15 fresh local development tasks',
    observer_api: 'createEngine({ packs: activePacks, silentObserverRules: [candidateRule], ... })',
    max_false_positive_rate: silentTrialConfig.maxFalsePositiveRate ?? 0.05,
    audit_sample_cap: 30,
    max_unknown_rate: silentTrialConfig.maxUnknownRate ?? 0.10,
    min_trigger_rate: silentTrialConfig.minTriggerRate ?? 0.15,
    min_baseline_miss_rate: silentTrialConfig.minBaselineMissRate ?? 0.25,
    max_baseline_compliance: silentTrialConfig.maxBaselineCompliance ?? 0.90,
    min_checkpoint_lift: silentTrialConfig.minCheckpointLift ?? 0.20,
    screen_command: `node scripts/screen-checkpoints.mjs --rule-id ${rule.id} --events silent-events.jsonl --records observer-records.jsonl --concurrency 4 --max-spend-usd 1.00 --dry-run`,
  };

  const rollbackCriteria = [
    {
      trigger: 'Non-interference violation during silent trial',
      action: 'Block rollout immediately; fix observer/engine isolation before retrying.',
    },
    {
      trigger: `False-positive rate >= ${(silentPlan.max_false_positive_rate * 100).toFixed(0)}% on audited opportunities`,
      action: 'Revise trigger predicates/detector narrowing or drop the rule.',
    },
    {
      trigger: `Unknown/unmeasured outcome rate >= ${(silentPlan.max_unknown_rate * 100).toFixed(0)}%`,
      action: 'Do not promote; improve adapter observation capture first.',
    },
    {
      trigger: `Baseline compliance already >= ${(silentPlan.max_baseline_compliance * 100).toFixed(0)}% without the rule`,
      action: 'Retire immediately — insufficient headroom to justify prompt or complexity cost.',
    },
    {
      trigger: `1-turn checkpoint screen shows < +${(silentPlan.min_checkpoint_lift * 100).toFixed(0)} pp next-turn lift or introduces new tool errors`,
      action: 'Drop or revise the rule before spending on paired full runs.',
    },
    {
      trigger: 'Paired full runs return verdict `harm` or `retire_no_practical_benefit`',
      action: 'Remove rule from `.modulator/pack.json`, revoke pack digest in trust store, or add rule ID to `.modulator/config.json` `disabled_rules`.',
    },
  ];

  return {
    rule_id: rule.id,
    pack_id: pack?.pack_id ?? 'team-local-rules',
    pack_layer: 'team',
    pack_version: pack?.version ?? '0.1.0',
    pack_digest: draft.digest ?? pack?.digest ?? null,
    pack_path_hint: draft.pack_path_hint ?? '.modulator/pack.json',
    draft_source: draft.source ?? 'unknown',
    ready_for_silent_trial: Boolean(draft.ok),
    rationale: redactEvidence(draft.rationale ?? cluster.summary ?? ''),
    validation: {
      ok: Boolean(draft.validation?.ok),
      errors: redactEvidence(draft.validation?.errors ?? []),
    },
    security: {
      ok: draft.security ? Boolean(draft.security.ok) : true,
      errors: redactEvidence(draft.security?.errors ?? []),
    },
    lint: {
      ok: draft.lint ? Boolean(draft.lint.ok) : true,
      errors: redactEvidence(draft.lint?.errors ?? []),
      warnings: redactEvidence(draft.lint?.warnings ?? []),
    },
    cluster_summary: {
      cluster_id: cluster.cluster_id ?? null,
      kind: cluster.kind ?? null,
      summary: cluster.summary ?? '',
      occurrence_count: cluster.occurrence_count ?? 0,
      session_count: cluster.session_count ?? 0,
      recurrence_rate: cluster.recurrence_rate ?? null,
      path_pattern: cluster.path_pattern ?? null,
      tools: [...(cluster.tools ?? [])],
      truncated_citations_count: cluster.truncated_citations_count ?? 0,
    },
    evidence_turns: (cluster.citations ?? []).map(({ command, ...citation }) => citation),
    layering: {
      precedence: [...PACK_PRECEDENCE],
      action: overrideTarget
        ? `Replaces existing rule "${overrideTarget.rule.id}" from ${overrideTarget.pack_id}@${overrideTarget.pack_version} [${overrideTarget.pack_layer}]`
        : 'Adds a net-new team rule in `.modulator/pack.json` (no universal or stack rule overridden)',
      overridden_origin: overrideTarget
        ? {
            pack_id: overrideTarget.pack_id,
            pack_layer: overrideTarget.pack_layer,
            pack_version: overrideTarget.pack_version,
          }
        : null,
    },
    rule: structuredClone(rule),
    rule_diff: ruleDiff,
    requirements: {
      trigger_detector: triggerDetectorName
        ? {
            name: triggerDetectorName,
            registered: Boolean(triggerDetector),
            description: triggerDetector?.description ?? 'Unregistered detector',
            events: triggerDetector?.events ?? null,
            params: rule.when?.params ?? null,
          }
        : null,
      expect_detector: expectDetectorName
        ? {
            name: expectDetectorName,
            registered: Boolean(expectDetector),
            supports_expect: Boolean(expectDetector?.supportsExpect),
            description: expectDetector?.description ?? 'Unregistered detector',
            within_turns: rule.expect?.within_turns ?? null,
          }
        : null,
      expect_command: rule.expect?.command ?? null,
      if_ignored_refusal: rule.if_ignored?.refuse ?? null,
      transform: transformName
        ? {
            name: transformName,
            registered: Boolean(transformDef),
            target: transformDef?.target ?? null,
            description: transformDef?.description ?? 'Unregistered transform',
          }
        : null,
      adapter_capabilities: requiredCaps,
      default_adapter_supported: requiredCaps.every((c) => DEFAULT_CAPABILITIES[c] === true),
    },
    silent_trial_plan: silentPlan,
    rollback_criteria: rollbackCriteria,
  };
}

/**
 * Render a review dossier as a plain-English Markdown document for team review.
 *
 * @param {object} dossier - Output from `buildReviewDossier(...)`
 * @returns {string}
 */
export function renderReviewDossierMarkdown(dossier) {
  if (!dossier || typeof dossier !== 'object' || !dossier.rule_id) {
    throw new TypeError('renderReviewDossierMarkdown: expected dossier object from buildReviewDossier()');
  }

  const lines = [];
  const cs = dossier.cluster_summary;
  const req = dossier.requirements;
  const plan = dossier.silent_trial_plan;

  lines.push(`# Team Rule Review Dossier: \`${dossier.rule_id}\``);
  lines.push('');
  lines.push(`- **Target pack:** \`${dossier.pack_id}@${dossier.pack_version}\` (\`${dossier.pack_path_hint}\`, layer \`${dossier.pack_layer}\`)`);
  lines.push(`- **Canonical pack digest:** \`${dossier.pack_digest ?? 'unavailable'}\``);
  lines.push(`- **Draft source:** \`${dossier.draft_source}\``);
  lines.push(`- **Ready for silent trial:** ${dossier.ready_for_silent_trial ? 'YES' : 'NO (fix validation/lint errors first)'}`);
  lines.push(`- **Rationale:** ${dossier.rationale || cs.summary}`);
  lines.push('');

  // Validation & Anti-Contamination summary
  lines.push('## Validation & Anti-Contamination Checks');
  lines.push('');
  lines.push(`- **Schema & registry validation:** ${dossier.validation.ok ? 'PASS' : `FAIL (${dossier.validation.errors.length} error(s))`}`);
  lines.push(`- **Privilege/security boundary:** ${dossier.security.ok ? 'PASS (declarative rule data only; no tool or spend expansion)' : `FAIL (${dossier.security.errors.length} error(s))`}`);
  lines.push(`- **Generalizability & anti-contamination lint:** ${dossier.lint.ok ? 'PASS' : `FAIL (${dossier.lint.errors.length} error(s))`}${dossier.lint.warnings.length ? ` (${dossier.lint.warnings.length} warning(s))` : ''}`);
  for (const err of [...dossier.validation.errors, ...dossier.security.errors, ...dossier.lint.errors]) {
    lines.push(`  - Error: ${err}`);
  }
  for (const warn of dossier.lint.warnings) {
    lines.push(`  - Warning: ${warn}`);
  }
  lines.push('');

  // Section 1: Evidence Turns
  lines.push('## 1. Evidence Turns');
  lines.push('');
  lines.push(
    `Mined cluster \`${cs.cluster_id ?? 'n/a'}\` (${cs.kind ?? 'failure'}): **${cs.occurrence_count} occurrence(s)** across **${cs.session_count} session(s)**${cs.recurrence_rate != null ? ` (${(cs.recurrence_rate * 100).toFixed(1)}% of sessions)` : ''}.`,
  );
  if (cs.path_pattern) {
    lines.push(`Generalized path pattern: \`${cs.path_pattern}\``);
  }
  lines.push('');

  if (dossier.evidence_turns.length > 0) {
    lines.push('| Session | Phase / Role | Turn (Seq) | Tool | Path / Command | Detector / Status | Excerpt |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');
    for (const c of dossier.evidence_turns) {
      const target = c.path ?? c.command ?? '-';
      const signal = c.detector ?? c.response_status ?? c.rule_id ?? '-';
      lines.push(
        `| \`${escapeCell(c.session_id)}\` | ${escapeCell(c.phase)} / ${escapeCell(c.role)} | ${c.turn} (${c.seq}) | ${escapeCell(c.tool ?? '-')} | \`${escapeCell(target)}\` | ${escapeCell(signal)} | ${escapeCell(c.excerpt)} |`,
      );
    }
    if (cs.truncated_citations_count > 0) {
      lines.push('');
      lines.push(`> Showing top ${dossier.evidence_turns.length} evidence turn(s); ${cs.truncated_citations_count} additional occurrence(s) omitted for brevity.`);
    }
  } else {
    lines.push('_No individual turn citations were recorded on this cluster._');
  }
  lines.push('');

  // Section 2: Rule Diff & Layering Impact
  lines.push('## 2. Rule Diff & Layering Impact');
  lines.push('');
  lines.push(`- **Precedence:** \`${dossier.layering.precedence.join(' > ')}\``);
  lines.push(`- **Impact:** ${dossier.layering.action}`);
  lines.push('');
  lines.push('```diff');
  lines.push(dossier.rule_diff);
  lines.push('```');
  lines.push('');

  // Section 3: Detector, Transform & Capability Requirements
  lines.push('## 3. Detector & Adapter Capability Requirements');
  lines.push('');
  if (req.trigger_detector) {
    lines.push(
      `- **Trigger detector:** \`${req.trigger_detector.name}\` (${req.trigger_detector.registered ? 'registered' : 'MISSING'}) — ${req.trigger_detector.description}`,
    );
    if (req.trigger_detector.params) {
      lines.push(`  - Trigger params: \`${JSON.stringify(req.trigger_detector.params)}\``);
    }
  }
  if (req.expect_detector) {
    const winStr = req.expect_detector.within_turns != null ? ` within ${req.expect_detector.within_turns} turn(s)` : ' before finish';
    lines.push(
      `- **Expectation detector:** \`${req.expect_detector.name}\` (${req.expect_detector.registered && req.expect_detector.supports_expect ? 'registered expect detector' : 'INVALID'})${winStr} — ${req.expect_detector.description}`,
    );
  } else if (req.expect_command) {
    lines.push(`- **Expectation command:** \`${req.expect_command}\``);
  } else {
    lines.push('- **Expectation detector:** None (advisory/transform action with no open obligation)');
  }
  if (req.if_ignored_refusal) {
    lines.push(`- **Finish escalation (\`if_ignored.refuse\`):** "${req.if_ignored_refusal}"`);
  }
  if (req.transform) {
    lines.push(
      `- **Built-in transform:** \`${req.transform.name}\` (target: \`${req.transform.target ?? 'unknown'}\`) — ${req.transform.description}`,
    );
  }
  lines.push(
    `- **Required adapter capabilities:** ${req.adapter_capabilities.length ? req.adapter_capabilities.map((c) => `\`${c}\``).join(', ') : 'none'}`,
  );
  lines.push('- **Fail-closed guarantee:** Adapters missing any required capability reject activation rather than silently downgrading a refusal to advice.');
  lines.push(
    `- **Repository trust approval:** Activating \`.modulator/pack.json\` requires explicit approval bound to the canonical repository path and exact digest \`${dossier.pack_digest ?? 'sha256:...'}\`. Any edit invalidates approval and fails closed in non-interactive runs.`,
  );
  lines.push('');

  // Section 4: Silent-Trial Plan
  lines.push('## 4. Silent-Trial & Screening Plan');
  lines.push('');
  lines.push(`1. **Stage 1 — Isolated silent trial (${plan.target_tasks}):** Observe \`${dossier.rule_id}\` via \`${plan.observer_api}\` alongside the active universal/stack packs.`);
  lines.push('   - **Non-interference gate:** Confirm identical model-visible bytes, tool actions, turn budgets, and finish decisions with the observer present vs absent.');
  lines.push(`   - **False-positive audit:** Inspect up to ${plan.audit_sample_cap} triggered opportunities (seeded sample above ${plan.audit_sample_cap}) and require < ${(plan.max_false_positive_rate * 100).toFixed(0)}% false positives.`);
  lines.push(`   - **Observability gate:** Require < ${(plan.max_unknown_rate * 100).toFixed(0)}% unknown or unmeasured outcomes.`);
  lines.push(`   - **Headroom gate:** Require triggers on >= ${(plan.min_trigger_rate * 100).toFixed(0)}% of tasks and baseline miss rate >= ${(plan.min_baseline_miss_rate * 100).toFixed(0)}%; retire immediately if baseline compliance is already >= ${(plan.max_baseline_compliance * 100).toFixed(0)}%.`);
  lines.push(`2. **Stage 2 — Cheap 1-turn checkpoint screening:** Replay saved pre-trigger baseline misses enabled vs disabled for one continuation turn (require >= +${(plan.min_checkpoint_lift * 100).toFixed(0)} pp next-turn conversion lift and 0 new tool errors):`);
  lines.push('');
  lines.push('   ```bash');
  lines.push(`   ${plan.screen_command}`);
  lines.push('   ```');
  lines.push('');
  lines.push('3. **Stage 3 — Paired full runs on fresh tasks:** Compare active pack + candidate vs active pack alone in randomized order holding other rules, tools, and outer budgets fixed. Keep only on positive 95% CI with acceptable cost-per-pass ratio.');
  lines.push('');

  // Section 5: Rollback & Retirement Criteria
  lines.push('## 5. Rollback & Retirement Criteria');
  lines.push('');
  lines.push('| Trigger Condition | Required Action |');
  lines.push('| --- | --- |');
  for (const item of dossier.rollback_criteria) {
    lines.push(`| ${escapeCell(item.trigger)} | ${escapeCell(item.action)} |`);
  }
  lines.push('');
  lines.push('**Rollback procedure:**');
  lines.push(`1. Remove \`${dossier.rule_id}\` from \`${dossier.pack_path_hint}\` (or add \`"${dossier.rule_id}"\` to \`.modulator/config.json\` \`disabled_rules\` for immediate local disablement).`);
  lines.push(`2. Revoke digest \`${dossier.pack_digest ?? 'sha256:...'}\` in the local trust store so older checkouts cannot reactivate the retired revision.`);
  lines.push('3. Re-run `explain` to verify the rule is inactive and record the retirement decision alongside the paired evaluation report.');
  lines.push('');

  return `${lines.join('\n')}`;
}
