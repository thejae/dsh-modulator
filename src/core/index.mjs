// Barrel exports for Pi Modulator v2 Core Decision Engine & Conflict Resolver.
// Pure Node >=22.19 ESM: zero external deps, zero I/O, zero clock reads, zero model calls.

export { ENGINE_VERSION, Engine, createEngine } from './engine.mjs';
export {
  buildCombinedRefusalMessage,
  compareCandidates,
  resolveFinishCandidates,
  resolveStartCandidates,
  resolveToolCallCandidates,
  resolveToolResultCandidates,
} from './conflicts.mjs';
export {
  armOrResetObligation,
  computeUnresolvedStateHash,
  evaluateObligationsForEvent,
  finalizeObligationsOnFinish,
  getUnresolvedFinishObligations,
  hasOpenObligations,
  linkRecordToObligation,
  markObligationDeliveryFailed,
} from './obligations.mjs';
export {
  boundedId,
  buildDirectCost,
  buildTotalCostSnapshot,
  buildTraceForEvent,
  checkParentTaskBudget,
  createDetectorStateView,
  createSessionState,
  estimateTokens,
  getOrCreateRuleState,
  getOrCreateTurnBudget,
  hasInterruptingReason,
  mergeTraceIncompleteReasons,
  updateSessionFromEvent,
} from './state.mjs';
