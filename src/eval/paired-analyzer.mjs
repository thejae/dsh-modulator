// Paired Full-Run Analyzer for Pi Modulator v2 (Plan Step 4 & Timing/Frontier Protocol Section 4).
// Compares paired randomized runs (rule enabled vs disabled, or arm A vs arm B)
// holding other rules fixed, tracks budget substitution across freed turn-cap slots,
// computes task passes gained/lost, seeded deterministic task-clustered bootstrap CIs,
// Cost Per Passing Task INCLUDING failed attempts (CPP), and explicit verdict classification:
//   - 'benefit'
//   - 'harm'
//   - 'retire_no_practical_benefit'
//   - 'not_enough_runs'

import { latestRecords } from './records.mjs';
import {
  createSeededRng,
  mean,
  median,
  pairedTInterval95,
  roundTo,
  sampleStdDev,
  sortedQuantile,
} from './stats.mjs';

export const PAIRED_VERDICTS = Object.freeze({
  BENEFIT: 'benefit',
  HARM: 'harm',
  RETIRE_NO_PRACTICAL_BENEFIT: 'retire_no_practical_benefit',
  NOT_ENOUGH_RUNS: 'not_enough_runs',
});

const BUDGET_SUPPRESSION_REASONS = new Set([
  'turn_budget_exhausted',
  'start_budget_exhausted',
  'cost_budget_exhausted',
  'time_budget_exhausted',
]);

function normalizeRunsInput({ runs, pairs, armA, armB }) {
  if (Array.isArray(runs)) {
    return runs;
  }
  if (Array.isArray(pairs)) {
    const flat = [];
    for (let i = 0; i < pairs.length; i += 1) {
      const p = pairs[i];
      if (!p?.armA && !p?.armB) {
        throw new TypeError(`analyzePairedRuns: pair ${i} has neither arm`);
      }
      const taskId = p.task_id ?? `task-${i + 1}`;
      const repeat = p.repeat ?? 1;
      if (p.armA) flat.push({ ...p.armA, task_id: taskId, repeat, arm: armA });
      if (p.armB) flat.push({ ...p.armB, task_id: taskId, repeat, arm: armB });
    }
    return flat;
  }
  throw new TypeError('analyzePairedRuns: expected "runs" array or "pairs" array');
}

function hasUnrecoveredFault(run) {
  // A legacy infra_error alone denotes a final failure. An explicit false
  // allows a recovered retry to keep its final grade and all attempts' spend.
  const unrecovered = run.unrecovered_infra_error ?? run.unrecoveredInfraError;
  return unrecovered ?? run.infra_error ?? run.infraError ?? false;
}

function hasRawFault(run) {
  return run.infra_error === true || run.infraError === true || hasUnrecoveredFault(run);
}

function parsePassIndicator(run) {
  if (run.timed_out === true || run.timedOut === true || run.cancelled === true || hasUnrecoveredFault(run) ||
      run.workflow_complete === false || run.workflowComplete === false ||
      run.within_budget === false || run.withinBudget === false) {
    return 0;
  }
  if (run.pass === true || run.pass === 1) return 1;
  if (run.pass === false || run.pass === 0) return 0;
  return null;
}

function parseSpend(run) {
  const raw = run.spend_usd ?? run.cost_usd;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return null;
  }
  return raw;
}

function parseWallMs(run) {
  const raw = run.wall_ms ?? run.elapsed_ms;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null;
  return raw;
}

function rulesMatch(a, b, candidateRuleId) {
  const sigA = a.other_rules_signature;
  const sigB = b.other_rules_signature;
  if (sigA != null || sigB != null) {
    if (typeof sigA !== 'string' || typeof sigB !== 'string' || !sigA.trim() || sigA.trim() !== sigB.trim()) return false;
  }
  const idsA = a.active_rule_ids;
  const idsB = b.active_rule_ids;
  if (idsA == null && idsB == null) return !candidateRuleId || sigA != null;
  const valid = (ids) => Array.isArray(ids) && ids.every((id) => typeof id === 'string' && id.trim());
  if (!valid(idsA) || !valid(idsB)) return false;
  if (candidateRuleId && (!idsA.includes(candidateRuleId) || idsB.includes(candidateRuleId))) return false;
  const key = (ids) => JSON.stringify(ids.filter((id) => id !== candidateRuleId).sort());
  return key(idsA) === key(idsB);
}

function turnKey(record) {
  return `${record.phase}#${record.opportunity.turn}`;
}

function summarizeBudgetSubstitution(pairedCells, candidateRuleId) {
  const byRule = new Map();
  let candidateDeliveriesA = 0;
  let candidateDeliveriesB = 0;
  let candidateSelectedA = 0;
  let candidateSelectedB = 0;
  let totalDirectDisplacements = 0;
  let totalTurnSlotSubstitutions = 0;
  let pairsWithRecords = 0;

  function ensureRule(ruleId) {
    let entry = byRule.get(ruleId);
    if (!entry) {
      entry = {
        rule_id: ruleId,
        delivered_armA: 0,
        delivered_armB: 0,
        extra_deliveries_when_disabled: 0,
        selected_armA: 0,
        selected_armB: 0,
        budget_suppressed_armA: 0,
        budget_suppressed_armB: 0,
        freed_budget_suppressions: 0,
        direct_slot_displacements: 0,
        same_turn_substitutions: 0,
        injected_bytes_armA: 0,
        injected_bytes_armB: 0,
        extra_injected_bytes_when_disabled: 0,
      };
      byRule.set(ruleId, entry);
    }
    return entry;
  }

  for (const cell of pairedCells) {
    const recsA = Array.isArray(cell.a.records) ? latestRecords(cell.a.records) : [];
    const recsB = Array.isArray(cell.b.records) ? latestRecords(cell.b.records) : [];
    if (recsA.length > 0 || recsB.length > 0) pairsWithRecords += 1;

    const candidateTurnsA = new Set();
    const budgetSuppressedTurnsA = new Map(); // rule_id -> Set(phase and turn)

    for (const r of recsA) {
      const ruleId = r?.opportunity?.rule_id;
      if (!ruleId) continue;
      const delivered = r.delivery?.status === 'delivered';
      const selected = r.decision?.status === 'selected';
      const isBudgetSupp =
        r.decision?.status === 'suppressed' &&
        BUDGET_SUPPRESSION_REASONS.has(r.decision?.suppression_reason);

      if (candidateRuleId && ruleId === candidateRuleId) {
        if (selected) candidateSelectedA += 1;
        if (delivered) {
          candidateDeliveriesA += 1;
          candidateTurnsA.add(turnKey(r));
        }
        continue;
      }

      const entry = ensureRule(ruleId);
      if (selected) entry.selected_armA += 1;
      if (delivered) {
        entry.delivered_armA += 1;
        entry.injected_bytes_armA += Number(r.delivery?.injected_bytes ?? 0);
      }
      if (isBudgetSupp) {
        entry.budget_suppressed_armA += 1;
        let turns = budgetSuppressedTurnsA.get(ruleId);
        if (!turns) {
          turns = new Set();
          budgetSuppressedTurnsA.set(ruleId, turns);
        }
        if (r.decision.suppression_reason === 'turn_budget_exhausted') turns.add(turnKey(r));

        if (candidateRuleId && r.decision?.budget_slot_consumer_rule_id === candidateRuleId) {
          entry.direct_slot_displacements += 1;
          totalDirectDisplacements += 1;
        }
      }
    }

    const deliveredTurnsB = new Map();
    for (const r of recsB) {
      const ruleId = r?.opportunity?.rule_id;
      if (!ruleId) continue;
      const delivered = r.delivery?.status === 'delivered';
      const selected = r.decision?.status === 'selected';
      const isBudgetSupp =
        r.decision?.status === 'suppressed' &&
        BUDGET_SUPPRESSION_REASONS.has(r.decision?.suppression_reason);

      if (candidateRuleId && ruleId === candidateRuleId) {
        if (selected) candidateSelectedB += 1;
        if (delivered) candidateDeliveriesB += 1;
        continue;
      }

      const entry = ensureRule(ruleId);
      if (selected) entry.selected_armB += 1;
      if (delivered) {
        entry.delivered_armB += 1;
        entry.injected_bytes_armB += Number(r.delivery?.injected_bytes ?? 0);
        let turns = deliveredTurnsB.get(ruleId);
        if (!turns) {
          turns = new Set();
          deliveredTurnsB.set(ruleId, turns);
        }
        turns.add(turnKey(r));
      }
      if (isBudgetSupp) {
        entry.budget_suppressed_armB += 1;
      }
    }

    // Detect turns where candidateRuleId consumed a slot in armA, rule X was budget-suppressed
    // on that turn in armA, and rule X got delivered in the same phase and turn in armB.
    for (const [ruleId, suppTurns] of budgetSuppressedTurnsA.entries()) {
      const delivB = deliveredTurnsB.get(ruleId);
      if (!delivB) continue;
      const entry = ensureRule(ruleId);
      for (const t of suppTurns) {
        if (delivB.has(t) && candidateTurnsA.has(t)) {
          entry.same_turn_substitutions += 1;
          totalTurnSlotSubstitutions += 1;
        }
      }
    }
  }

  let totalExtraDeliveries = 0;
  const rulesList = [];
  for (const entry of byRule.values()) {
    entry.extra_deliveries_when_disabled = entry.delivered_armB - entry.delivered_armA;
    entry.freed_budget_suppressions = entry.budget_suppressed_armA - entry.budget_suppressed_armB;
    entry.extra_injected_bytes_when_disabled = entry.injected_bytes_armB - entry.injected_bytes_armA;
    if (entry.extra_deliveries_when_disabled > 0) {
      totalExtraDeliveries += entry.extra_deliveries_when_disabled;
    }
    rulesList.push(entry);
  }

  rulesList.sort((a, b) => {
    if (b.direct_slot_displacements !== a.direct_slot_displacements) {
      return b.direct_slot_displacements - a.direct_slot_displacements;
    }
    if (b.extra_deliveries_when_disabled !== a.extra_deliveries_when_disabled) {
      return b.extra_deliveries_when_disabled - a.extra_deliveries_when_disabled;
    }
    return a.rule_id < b.rule_id ? -1 : a.rule_id > b.rule_id ? 1 : 0;
  });

  const byRuleObj = Object.create(null);
  for (const item of [...rulesList].sort((a, b) => (a.rule_id < b.rule_id ? -1 : 1))) {
    byRuleObj[item.rule_id] = item;
  }

  const topSubstituting = rulesList.filter(
    (r) =>
      r.direct_slot_displacements > 0 ||
      r.same_turn_substitutions > 0 ||
      r.extra_deliveries_when_disabled > 0 ||
      r.freed_budget_suppressions > 0,
  );

  return {
    candidate_rule_id: candidateRuleId ?? null,
    pairs_with_records: pairsWithRecords,
    candidate_selected_armA: candidateSelectedA,
    candidate_selected_armB: candidateSelectedB,
    candidate_deliveries_armA: candidateDeliveriesA,
    candidate_deliveries_armB: candidateDeliveriesB,
    total_direct_displacements: totalDirectDisplacements,
    total_same_turn_substitutions: totalTurnSlotSubstitutions,
    total_extra_deliveries_when_disabled: totalExtraDeliveries,
    top_substituting_rules: topSubstituting,
    by_rule: byRuleObj,
  };
}

function computeCoreMetrics(tasks, armA, armB, resamples, seed) {
  const m = tasks.length;
  if (m === 0) {
    return null;
  }

  let totalRunsA = 0;
  let totalRunsB = 0;
  let totalPassesA = 0;
  let totalPassesB = 0;
  let totalSpendA = 0;
  let totalSpendB = 0;
  let spendMissing = false;
  const wallMsA = [];
  const wallMsB = [];

  let tasksGained = 0;
  let tasksLost = 0;
  let tasksTied = 0;
  let runPassesGained = 0;
  let runPassesLost = 0;

  const taskPassRatesA = [];
  const taskPassRatesB = [];
  const taskDiffs = [];

  for (const t of tasks) {
    const rCount = t.cells.length;
    let pA = 0;
    let pB = 0;
    for (const c of t.cells) {
      totalRunsA += 1;
      totalRunsB += 1;
      pA += c.passA;
      pB += c.passB;
      if (c.passA > c.passB) runPassesGained += 1;
      else if (c.passA < c.passB) runPassesLost += 1;

      if (c.spendA === null || c.spendB === null) {
        spendMissing = true;
      } else {
        totalSpendA += c.spendA;
        totalSpendB += c.spendB;
      }
      if (c.wallA !== null) wallMsA.push(c.wallA);
      if (c.wallB !== null) wallMsB.push(c.wallB);
    }

    totalPassesA += pA;
    totalPassesB += pB;

    const rateA = pA / rCount;
    const rateB = pB / rCount;
    const diff = rateA - rateB;
    taskPassRatesA.push(rateA);
    taskPassRatesB.push(rateB);
    taskDiffs.push(diff);

    if (rateA > rateB) tasksGained += 1;
    else if (rateA < rateB) tasksLost += 1;
    else tasksTied += 1;
  }

  const armPassRateA = mean(taskPassRatesA);
  const armPassRateB = mean(taskPassRatesB);
  const passDiff = mean(taskDiffs);

  const cppA = spendMissing ? null : totalPassesA > 0 ? totalSpendA / totalPassesA : Infinity;
  const cppB = spendMissing ? null : totalPassesB > 0 ? totalSpendB / totalPassesB : Infinity;
  const cppRatioPoint =
    !spendMissing &&
    Number.isFinite(cppA) &&
    Number.isFinite(cppB) &&
    cppB > 0
      ? cppA / cppB
      : null;

  // Task-clustered bootstrap (Protocol Section 4.3):
  // Sample M tasks with replacement, retaining all repeats and both arms for each sampled task.
  const rng = createSeededRng(seed);
  const bootDiffs = new Array(resamples);
  const bootCppA = new Array(resamples);
  const bootCppB = new Array(resamples);
  const bootCppRatios = [];
  let unboundedCppAResamples = 0;
  let unboundedCppBResamples = 0;
  let unavailableRatioResamples = 0;

  // Precompute per-task sums for O(B * M) fast bootstrap.
  const taskSums = tasks.map((t) => {
    const rCount = t.cells.length;
    let pA = 0;
    let pB = 0;
    let sA = 0;
    let sB = 0;
    for (const c of t.cells) {
      pA += c.passA;
      pB += c.passB;
      if (!spendMissing) {
        sA += c.spendA;
        sB += c.spendB;
      }
    }
    return {
      diff: pA / rCount - pB / rCount,
      passesA: pA,
      passesB: pB,
      spendA: sA,
      spendB: sB,
    };
  });

  for (let b = 0; b < resamples; b += 1) {
    let sumDiff = 0;
    let bPassesA = 0;
    let bPassesB = 0;
    let bSpendA = 0;
    let bSpendB = 0;

    for (let k = 0; k < m; k += 1) {
      const idx = Math.floor(rng() * m);
      const ts = taskSums[idx];
      sumDiff += ts.diff;
      bPassesA += ts.passesA;
      bPassesB += ts.passesB;
      if (!spendMissing) {
        bSpendA += ts.spendA;
        bSpendB += ts.spendB;
      }
    }

    bootDiffs[b] = sumDiff / m;

    if (!spendMissing) {
      const cA = bPassesA > 0 ? bSpendA / bPassesA : Infinity;
      const cB = bPassesB > 0 ? bSpendB / bPassesB : Infinity;
      bootCppA[b] = cA;
      bootCppB[b] = cB;
      if (!Number.isFinite(cA)) unboundedCppAResamples += 1;
      if (!Number.isFinite(cB)) unboundedCppBResamples += 1;

      if (Number.isFinite(cA) && Number.isFinite(cB) && cB > 0) {
        bootCppRatios.push(cA / cB);
      } else {
        unavailableRatioResamples += 1;
      }
    }
  }

  bootDiffs.sort((a, b) => a - b);
  const diffCi95 = {
    low: roundTo(sortedQuantile(bootDiffs, 0.025), 6),
    high: roundTo(sortedQuantile(bootDiffs, 0.975), 6),
    width: roundTo(sortedQuantile(bootDiffs, 0.975) - sortedQuantile(bootDiffs, 0.025), 6),
  };
  const diffCi99 = {
    low: roundTo(sortedQuantile(bootDiffs, 0.005), 6),
    high: roundTo(sortedQuantile(bootDiffs, 0.995), 6),
    width: roundTo(sortedQuantile(bootDiffs, 0.995) - sortedQuantile(bootDiffs, 0.005), 6),
  };

  let cppACi95 = { available: false, low: null, high: null, unbounded_upper: false, zero_pass_resamples: 0 };
  let cppBCi95 = { available: false, low: null, high: null, unbounded_upper: false, zero_pass_resamples: 0 };
  let cppRatioCi95 = {
    available: false,
    low: null,
    high: null,
    unavailable_resamples: spendMissing ? resamples : unavailableRatioResamples,
  };

  if (!spendMissing) {
    bootCppA.sort((a, b) => a - b);
    bootCppB.sort((a, b) => a - b);
    const aLow = sortedQuantile(bootCppA, 0.025);
    const aHigh = sortedQuantile(bootCppA, 0.975);
    const bLow = sortedQuantile(bootCppB, 0.025);
    const bHigh = sortedQuantile(bootCppB, 0.975);

    cppACi95 = {
      available: true,
      low: Number.isFinite(aLow) ? roundTo(aLow, 6) : Infinity,
      high: Number.isFinite(aHigh) ? roundTo(aHigh, 6) : Infinity,
      unbounded_upper: unboundedCppAResamples > 0 || !Number.isFinite(aHigh),
      zero_pass_resamples: unboundedCppAResamples,
    };
    cppBCi95 = {
      available: true,
      low: Number.isFinite(bLow) ? roundTo(bLow, 6) : Infinity,
      high: Number.isFinite(bHigh) ? roundTo(bHigh, 6) : Infinity,
      unbounded_upper: unboundedCppBResamples > 0 || !Number.isFinite(bHigh),
      zero_pass_resamples: unboundedCppBResamples,
    };

    // Protocol Section 4.3 rule 5: require finite CPPs and strictly positive reference CPP
    // in BOTH original data AND EVERY resample.
    if (cppRatioPoint !== null && unavailableRatioResamples === 0) {
      bootCppRatios.sort((a, b) => a - b);
      cppRatioCi95 = {
        available: true,
        low: roundTo(sortedQuantile(bootCppRatios, 0.025), 6),
        high: roundTo(sortedQuantile(bootCppRatios, 0.975), 6),
        unavailable_resamples: 0,
      };
    }
  }

  const sdDiff = sampleStdDev(taskDiffs);
  const tInterval = pairedTInterval95(taskDiffs);

  return {
    arm_a: armA,
    arm_b: armB,
    tasks_count: m,
    runs_per_arm: totalRunsA,
    arms: {
      [armA]: {
        pass_rate: roundTo(armPassRateA, 6),
        total_passes: totalPassesA,
        total_runs: totalRunsA,
        total_spend_usd: spendMissing ? null : roundTo(totalSpendA, 6),
        mean_spend_usd: spendMissing ? null : roundTo(totalSpendA / totalRunsA, 6),
        cpp_usd: cppA === null ? null : Number.isFinite(cppA) ? roundTo(cppA, 6) : Infinity,
        cpp_ci95: cppACi95,
        median_wall_ms: wallMsA.length ? roundTo(median(wallMsA), 2) : null,
      },
      [armB]: {
        pass_rate: roundTo(armPassRateB, 6),
        total_passes: totalPassesB,
        total_runs: totalRunsB,
        total_spend_usd: spendMissing ? null : roundTo(totalSpendB, 6),
        mean_spend_usd: spendMissing ? null : roundTo(totalSpendB / totalRunsB, 6),
        cpp_usd: cppB === null ? null : Number.isFinite(cppB) ? roundTo(cppB, 6) : Infinity,
        cpp_ci95: cppBCi95,
        median_wall_ms: wallMsB.length ? roundTo(median(wallMsB), 2) : null,
      },
    },
    pass_difference: {
      point_estimate: roundTo(passDiff, 6),
      ci95: diffCi95,
      ci99: diffCi99,
      paired_t_ci95: tInterval,
      task_diff_sd: sdDiff != null ? roundTo(sdDiff, 6) : null,
      tasks_gained: tasksGained,
      tasks_lost: tasksLost,
      tasks_tied: tasksTied,
      run_passes_gained: runPassesGained,
      run_passes_lost: runPassesLost,
      net_run_passes: totalPassesA - totalPassesB,
    },
    cost_comparison: {
      spend_complete: !spendMissing,
      cpp_a: cppA === null ? null : Number.isFinite(cppA) ? roundTo(cppA, 6) : Infinity,
      cpp_b: cppB === null ? null : Number.isFinite(cppB) ? roundTo(cppB, 6) : Infinity,
      cpp_ratio: cppRatioPoint !== null ? roundTo(cppRatioPoint, 6) : null,
      cpp_ratio_ci95: cppRatioCi95,
    },
  };
}

/**
 * Analyze paired randomized full runs comparing `armA` (e.g. candidate rule enabled)
 * against `armB` (e.g. candidate rule disabled), holding other rules fixed.
 * Each assignment supplies its final pass and cumulative spend across attempts.
 * Set infra_error for a fault and unrecovered_infra_error=false for a successful retry.
 * Explicit workflow_complete=false or within_budget=false overrides a positive grade.
 *
 * @param {object} params
 * @param {object[]} [params.runs]
 * @param {object[]} [params.pairs]
 * @param {string} [params.armA='enabled']
 * @param {string} [params.armB='disabled']
 * @param {string | null} [params.candidateRuleId=null]
 * @param {object} [params.config]
 * @param {number} [params.config.repeats] Registered repeats per task, numbered from 1.
 * @param {number} [params.config.maxCppRatio] Required for a single-rule benefit verdict.
 * @param {number} [params.config.nonInferiorityMargin] Use a non-inferiority comparison.
 */
export function analyzePairedRuns({
  runs,
  pairs,
  armA = 'enabled',
  armB = 'disabled',
  candidateRuleId = null,
  config = {},
} = {}) {
  const flatRuns = normalizeRunsInput({ runs, pairs, armA, armB });
  const resamples = Number.isSafeInteger(config.resamples) && config.resamples >= 100
    ? config.resamples
    : 10_000;
  const seed = Number.isSafeInteger(config.seed) ? config.seed : 20260401;
  const minTasks = Number.isSafeInteger(config.minTasks) && config.minTasks >= 1
    ? config.minTasks
    : 10;
  const practicalBenefitMargin = typeof config.practicalBenefitMargin === 'number'
    ? config.practicalBenefitMargin
    : 0.05;
  const maxWidthForRetire = typeof config.maxWidthForRetire === 'number'
    ? config.maxWidthForRetire
    : 0.10;
  const maxInfraErrorRate = typeof config.maxInfraErrorRate === 'number'
    ? config.maxInfraErrorRate
    : 0.05;
  const maxInfraErrorGap = typeof config.maxInfraErrorGap === 'number'
    ? config.maxInfraErrorGap
    : 0.02;
  const scheduleComplete = config.scheduleComplete !== false;
  const stopReason = config.stopReason ?? null;
  const interimHarmStopped = config.interimHarmStopped === true;
  const maxCppRatio = config.maxCppRatio ?? null;
  const enforceCostHarmGate = maxCppRatio !== null || config.enforceCostHarmGate === true;
  const nonInferiorityMargin = config.nonInferiorityMargin ?? null;
  const targetHalfWidth = typeof config.targetHalfWidth === 'number' && config.targetHalfWidth > 0
    ? config.targetHalfWidth
    : 0.05;

  const integrityIssues = [];
  if (config.repeats != null && (!Number.isSafeInteger(config.repeats) || config.repeats < 1)) {
    throw new RangeError('analyzePairedRuns: repeats must be a positive integer');
  }
  if (maxCppRatio !== null && (!Number.isFinite(maxCppRatio) || maxCppRatio < 0)) {
    throw new RangeError('analyzePairedRuns: maxCppRatio must be finite and nonnegative');
  }
  if (nonInferiorityMargin !== null && (!Number.isFinite(nonInferiorityMargin) ||
    nonInferiorityMargin < 0 || nonInferiorityMargin > 1)) {
    throw new RangeError('analyzePairedRuns: nonInferiorityMargin must be between 0 and 1');
  }
  const taskMap = new Map();
  let rawFaultsA = 0;
  let rawFaultsB = 0;
  let infraErrorsA = 0;
  let infraErrorsB = 0;
  let countA = 0;
  let countB = 0;

  for (let i = 0; i < flatRuns.length; i += 1) {
    const run = flatRuns[i];
    if (!run || typeof run !== 'object') {
      integrityIssues.push(`Run at index ${i} is not an object`);
      continue;
    }
    if (run.arm !== armA && run.arm !== armB) continue;
    if (typeof run.task_id !== 'string' || !run.task_id.trim()) {
      integrityIssues.push(`Run at index ${i} is missing valid task_id`);
      continue;
    }
    const repeat = run.repeat ?? 1;
    if (!Number.isSafeInteger(repeat) || repeat < 1) {
      integrityIssues.push(`Invalid repeat for ${run.task_id} at index ${i}`);
      continue;
    }
    let taskEntry = taskMap.get(run.task_id);
    if (!taskEntry) {
      taskEntry = new Map();
      taskMap.set(run.task_id, taskEntry);
    }
    let cell = taskEntry.get(repeat);
    if (!cell) {
      cell = { task_id: run.task_id, repeat, a: null, b: null };
      taskEntry.set(repeat, cell);
    }

    if (run.arm === armA) {
      if (cell.a) {
        integrityIssues.push(`Duplicate run for (${run.task_id}, repeat=${repeat}, arm=${armA})`);
      } else {
        cell.a = run;
        countA += 1;
        if (hasRawFault(run)) rawFaultsA += 1;
        if (hasUnrecoveredFault(run)) infraErrorsA += 1;
      }
    } else {
      if (cell.b) {
        integrityIssues.push(`Duplicate run for (${run.task_id}, repeat=${repeat}, arm=${armB})`);
      } else {
        cell.b = run;
        countB += 1;
        if (hasRawFault(run)) rawFaultsB += 1;
        if (hasUnrecoveredFault(run)) infraErrorsB += 1;
      }
    }
  }

  const tasks = [];
  const cleanTasks = [];
  const allPairedCells = [];
  let missingSpendCount = 0;
  let unpairedCells = 0;
  let otherRulesMismatches = 0;
  const expectedRepeats = config.repeats ??
    [...taskMap.values()].reduce((max, repeats) => Math.max(max, repeats.size), 0);

  for (const taskId of [...taskMap.keys()].sort()) {
    const repeatMap = taskMap.get(taskId);
    // Both arms may be missing from a repeat, leaving no unpaired cell to detect.
    if (scheduleComplete && !interimHarmStopped &&
        (repeatMap.size !== expectedRepeats || [...repeatMap.keys()].some((r) => r > expectedRepeats))) {
      integrityIssues.push(`Expected repeats 1 through ${expectedRepeats} for ${taskId}`);
    }
    const cells = [];
    const cleanCells = [];

    for (const repeat of [...repeatMap.keys()].sort((x, y) => Number(x) - Number(y))) {
      const cell = repeatMap.get(repeat);
      if (!cell.a || !cell.b) {
        unpairedCells += 1;
        integrityIssues.push(`Unpaired cell for (${taskId}, repeat=${repeat})`);
        continue;
      }

      const passA = parsePassIndicator(cell.a);
      const passB = parsePassIndicator(cell.b);
      if (passA === null || passB === null) {
        integrityIssues.push(`Invalid pass indicator for (${taskId}, repeat=${repeat})`);
        continue;
      }

      const spendA = parseSpend(cell.a);
      const spendB = parseSpend(cell.b);
      if (spendA === null || spendB === null) {
        missingSpendCount += 1;
        integrityIssues.push(`Missing or invalid spend_usd for (${taskId}, repeat=${repeat})`);
      }

      if (!rulesMatch(cell.a, cell.b, candidateRuleId)) {
        otherRulesMismatches += 1;
        integrityIssues.push(
          `Inconsistent or missing rule assignments for ${armA} and ${armB} on (${taskId}, repeat=${repeat})`,
        );
      }

      const normalizedCell = {
        task_id: taskId,
        repeat,
        a: cell.a,
        b: cell.b,
        passA,
        passB,
        spendA,
        spendB,
        wallA: parseWallMs(cell.a),
        wallB: parseWallMs(cell.b),
        hasInfraError: hasUnrecoveredFault(cell.a) || hasUnrecoveredFault(cell.b),
      };
      cells.push(normalizedCell);
      allPairedCells.push(normalizedCell);
      if (!normalizedCell.hasInfraError) {
        cleanCells.push(normalizedCell);
      }
    }

    if (cells.length > 0) {
      tasks.push({ task_id: taskId, cells });
    }
    if (cleanCells.length > 0) {
      cleanTasks.push({ task_id: taskId, cells: cleanCells });
    }
  }

  const infraRateA = countA > 0 ? roundTo(infraErrorsA / countA, 6) : 0;
  const infraRateB = countB > 0 ? roundTo(infraErrorsB / countB, 6) : 0;
  const infraGap = roundTo(Math.abs(infraRateA - infraRateB), 6);

  const primary = computeCoreMetrics(tasks, armA, armB, resamples, seed);
  const infraSensitivity =
    (infraErrorsA > 0 || infraErrorsB > 0) && cleanTasks.length > 0
      ? computeCoreMetrics(cleanTasks, armA, armB, resamples, seed)
      : null;

  const budgetSubstitution = summarizeBudgetSubstitution(allPairedCells, candidateRuleId);

  // Verdict classification strictly following Protocol Section 4.6 Order 1..7.
  const verdictReasons = [];
  let verdict = PAIRED_VERDICTS.NOT_ENOUGH_RUNS;
  let ruleOrderTriggered = 7;

  const hasInvalidData =
    integrityIssues.length > 0 ||
    missingSpendCount > 0 ||
    unpairedCells > 0 ||
    otherRulesMismatches > 0 ||
    !primary;
  const infraDegraded =
    infraRateA > maxInfraErrorRate ||
    infraRateB > maxInfraErrorRate ||
    infraGap > maxInfraErrorGap;

  if (hasInvalidData || tasks.length < minTasks || infraDegraded) {
    verdict = PAIRED_VERDICTS.NOT_ENOUGH_RUNS;
    ruleOrderTriggered = 1;
    if (hasInvalidData) {
      verdictReasons.push(`Data integrity checks failed (${integrityIssues.length} issue(s))`);
    }
    if (tasks.length < minTasks) {
      verdictReasons.push(`Only ${tasks.length} completed paired task(s); minimum ${minTasks} required`);
    }
    if (infraDegraded) {
      verdictReasons.push(
        `Infrastructure error guard triggered (${armA}=${(infraRateA * 100).toFixed(1)}%, ${armB}=${(infraRateB * 100).toFixed(1)}%, gap=${(infraGap * 100).toFixed(1)} pp)`,
      );
    }
  } else if (interimHarmStopped) {
    verdict = PAIRED_VERDICTS.HARM;
    ruleOrderTriggered = 2;
    verdictReasons.push('Comparison stopped by prespecified 99% interim harm boundary');
  } else if (!scheduleComplete) {
    verdict = PAIRED_VERDICTS.NOT_ENOUGH_RUNS;
    ruleOrderTriggered = 3;
    verdictReasons.push(
      stopReason ? `Incomplete registered schedule: ${stopReason}` : 'Incomplete registered schedule',
    );
  } else {
    const { point_estimate: delta, ci95 } = primary.pass_difference;
    const ratioCi = primary.cost_comparison.cpp_ratio_ci95;

    const isNonInferiority = nonInferiorityMargin !== null;
    const harmBoundary = isNonInferiority ? -nonInferiorityMargin : 0;
    const passHarm = ci95.high < harmBoundary;
    const costHarm = enforceCostHarmGate && ratioCi.available && ratioCi.low > 1;
    const passGateCleared = isNonInferiority
      ? ci95.low >= harmBoundary
      : delta >= practicalBenefitMargin && ci95.low > 0;
    const costGateRequired = candidateRuleId !== null || maxCppRatio !== null;
    const costGateCleared = !costGateRequired ||
      (maxCppRatio !== null && ratioCi.available && ratioCi.high <= maxCppRatio);
    const interval = `95% pass difference interval [${fmtPp(ci95.low)}, ${fmtPp(ci95.high)}]`;

    if (passHarm || costHarm) {
      verdict = PAIRED_VERDICTS.HARM;
      ruleOrderTriggered = 4;
      if (passHarm) verdictReasons.push(`${interval} lies below ${fmtPp(harmBoundary)}`);
      if (costHarm) verdictReasons.push(`95% CPP ratio lower bound (${ratioCi.low.toFixed(3)}) exceeds 1.0`);
    } else if (passGateCleared && costGateCleared) {
      verdict = PAIRED_VERDICTS.BENEFIT;
      ruleOrderTriggered = 5;
      verdictReasons.push(isNonInferiority
        ? `${interval} meets the non-inferiority boundary of ${fmtPp(harmBoundary)}`
        : `Pass difference ${fmtPp(delta)} meets the ${fmtPp(practicalBenefitMargin)} threshold and the ${interval} excludes zero`);
      if (costGateRequired) {
        verdictReasons.push(`95% CPP ratio upper bound (${ratioCi.high.toFixed(3)}) is within the ceiling of ${maxCppRatio}`);
      }
    } else if (!isNonInferiority && ci95.width <= maxWidthForRetire && ci95.high < practicalBenefitMargin) {
      verdict = PAIRED_VERDICTS.RETIRE_NO_PRACTICAL_BENEFIT;
      ruleOrderTriggered = 6;
      verdictReasons.push(`${interval} rules out a gain of ${fmtPp(practicalBenefitMargin)}`);
    } else {
      if (!passGateCleared) {
        verdictReasons.push(isNonInferiority
          ? `${interval} crosses the non-inferiority boundary of ${fmtPp(harmBoundary)}`
          : `Pass difference ${fmtPp(delta)} with ${interval} does not establish a practical gain of ${fmtPp(practicalBenefitMargin)}`);
      }
      if (costGateRequired && maxCppRatio === null) {
        verdictReasons.push('Single-rule promotion requires a registered CPP ratio ceiling');
      } else if (costGateRequired && !ratioCi.available) {
        verdictReasons.push(`Required CPP ratio unavailable in ${ratioCi.unavailable_resamples} of ${resamples} resamples`);
      } else if (costGateRequired && ratioCi.high > maxCppRatio) {
        verdictReasons.push(`95% CPP ratio upper bound (${ratioCi.high.toFixed(3)}) exceeds the ceiling of ${maxCppRatio}`);
      }
    }
  }

  // Section 4.4 precision planning estimate when inconclusive.
  const sdD = primary?.pass_difference?.task_diff_sd ?? null;
  const estimatedTasksForTargetWidth =
    sdD != null && sdD > 0
      ? Math.ceil(((1.96 * sdD) / targetHalfWidth) ** 2)
      : null;

  return {
    candidate_rule_id: candidateRuleId,
    arm_a: armA,
    arm_b: armB,
    bootstrap: {
      resamples,
      seed,
      method: 'task_clustered_percentile',
    },
    thresholds: {
      min_tasks: minTasks,
      practical_benefit_margin: practicalBenefitMargin,
      max_width_for_retire: maxWidthForRetire,
      max_infra_error_rate: maxInfraErrorRate,
      max_infra_error_gap: maxInfraErrorGap,
      max_cpp_ratio: maxCppRatio,
      non_inferiority_margin: nonInferiorityMargin,
      repeats: expectedRepeats,
    },
    integrity: {
      ok: !hasInvalidData && !infraDegraded,
      issues: integrityIssues,
      unpaired_cells: unpairedCells,
      missing_spend_count: missingSpendCount,
      other_rules_mismatches: otherRulesMismatches,
      infra_errors: {
        [armA]: { raw_count: rawFaultsA, count: infraErrorsA, rate: infraRateA },
        [armB]: { raw_count: rawFaultsB, count: infraErrorsB, rate: infraRateB },
        gap: infraGap,
        degraded: infraDegraded,
      },
    },
    primary,
    infra_sensitivity: infraSensitivity,
    budget_substitution: budgetSubstitution,
    precision_guidance: {
      achieved_ci95_width: primary?.pass_difference?.ci95?.width ?? null,
      target_half_width: targetHalfWidth,
      estimated_tasks_for_target_width: estimatedTasksForTargetWidth,
      additional_tasks_needed:
        estimatedTasksForTargetWidth != null
          ? Math.max(0, estimatedTasksForTargetWidth - tasks.length)
          : null,
    },
    verdict,
    verdict_order: ruleOrderTriggered,
    verdict_reasons: verdictReasons,
  };
}

function fmtPct(v) {
  if (v == null || !Number.isFinite(v)) return 'n/a';
  return `${(v * 100).toFixed(1)}%`;
}

function fmtPp(v) {
  if (v == null || !Number.isFinite(v)) return 'n/a';
  return `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)} pp`;
}

function fmtCpp(v) {
  if (v == null) return 'n/a';
  if (v === Infinity) return '∞ (0 passes)';
  return `$${v.toFixed(4)}`;
}

/**
 * Render a plain-English Markdown report for a paired full-run analysis.
 */
export function renderPairedAnalysisMarkdown(analysis) {
  const p = analysis.primary;
  const aStats = p?.arms?.[analysis.arm_a];
  const bStats = p?.arms?.[analysis.arm_b];
  const title = analysis.candidate_rule_id
    ? `Paired Full-Run Analysis: \`${analysis.candidate_rule_id}\` (${analysis.arm_a} vs ${analysis.arm_b})`
    : `Paired Full-Run Analysis (${analysis.arm_a} vs ${analysis.arm_b})`;

  const lines = [
    `# ${title}`,
    '',
    `- **Verdict:** \`${analysis.verdict}\` (Section 4.6 rule #${analysis.verdict_order})`,
    ...analysis.verdict_reasons.map((r) => `- **Reason:** ${r}`),
    '',
  ];

  if (p) {
    lines.push('## Arm Outcomes & Cost Per Passing Task (Including Failed Attempts)');
    lines.push('');
    lines.push('| Arm | Pass Rate | Passes / Runs | Total Spend | Mean Spend / Run | CPP (incl. failures) |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    lines.push(
      `| ${analysis.arm_a} | ${fmtPct(aStats.pass_rate)} | ${aStats.total_passes}/${aStats.total_runs} | ${fmtCpp(aStats.total_spend_usd)} | ${fmtCpp(aStats.mean_spend_usd)} | ${fmtCpp(aStats.cpp_usd)} |`,
    );
    lines.push(
      `| ${analysis.arm_b} | ${fmtPct(bStats.pass_rate)} | ${bStats.total_passes}/${bStats.total_runs} | ${fmtCpp(bStats.total_spend_usd)} | ${fmtCpp(bStats.mean_spend_usd)} | ${fmtCpp(bStats.cpp_usd)} |`,
    );
    lines.push('');
    lines.push(
      `**Paired Difference (${analysis.arm_a} - ${analysis.arm_b}):** ${fmtPp(p.pass_difference.point_estimate)} | 95% task-clustered bootstrap CI (${analysis.bootstrap.resamples} resamples, seed ${analysis.bootstrap.seed}): [${fmtPp(p.pass_difference.ci95.low)}, ${fmtPp(p.pass_difference.ci95.high)}]`,
    );
    lines.push(
      `**Tasks:** ${p.tasks_count} paired (${p.pass_difference.tasks_gained} gained, ${p.pass_difference.tasks_lost} lost, ${p.pass_difference.tasks_tied} tied) | Run passes: +${p.pass_difference.run_passes_gained} / -${p.pass_difference.run_passes_lost}`,
    );
    if (p.cost_comparison.cpp_ratio_ci95.available) {
      lines.push(
        `**CPP Ratio (${analysis.arm_a} / ${analysis.arm_b}):** ${p.cost_comparison.cpp_ratio.toFixed(3)} (95% CI [${p.cost_comparison.cpp_ratio_ci95.low.toFixed(3)}, ${p.cost_comparison.cpp_ratio_ci95.high.toFixed(3)}])`,
      );
    } else {
      lines.push(
        `**CPP Ratio (${analysis.arm_a} / ${analysis.arm_b}):** unavailable (${p.cost_comparison.cpp_ratio_ci95.unavailable_resamples} zero-pass/undefined resamples)`,
      );
    }
  }

  const sub = analysis.budget_substitution;
  if (sub.top_substituting_rules.length > 0) {
    lines.push('');
    lines.push('## Budget Substitution (Freed Turn-Cap Slots)');
    lines.push('');
    lines.push('| Rule | Direct Displacements | Same-Turn Substitutions | Extra Deliveries When Disabled | Freed Budget Suppressions |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const r of sub.top_substituting_rules) {
      lines.push(
        `| ${r.rule_id} | ${r.direct_slot_displacements} | ${r.same_turn_substitutions} | ${r.extra_deliveries_when_disabled >= 0 ? '+' : ''}${r.extra_deliveries_when_disabled} | ${r.freed_budget_suppressions} |`,
      );
    }
  }

  return `${lines.join('\n')}\n`;
}
