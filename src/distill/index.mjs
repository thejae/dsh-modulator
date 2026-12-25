// Barrel exports for Pi Modulator v2 Local Distillation Workflow (Step 6).
// Pure Node >=22.19 ESM, zero external dependencies.

export {
  DETECTOR_EXPECTATION_HINTS,
  FAILURE_SIGNAL_DETECTORS,
  derivePathPattern,
  ingestTranscripts,
  mineFailures,
  mineTranscriptFiles,
  normalizeErrorSignature,
} from './failure-miner.mjs';

export {
  DEFAULT_FORBIDDEN_BENCHMARK_TERMS,
  LINT_ERROR_CODES,
  buildDeterministicRuleDraft,
  buildDraftPrompt,
  draftRule,
  lintRuleGeneralizability,
  validateDraftPack,
} from './rule-drafter.mjs';

export {
  buildReviewDossier,
  buildUnifiedLineDiff,
  renderReviewDossierMarkdown,
} from './review-dossier.mjs';

export { compareHabits, sessionHabits } from './habits.mjs';

export { detectSource, importSession } from './session-import.mjs';

export {
  DISTILL_RECOMMENDATIONS,
  SILENT_TRIAL_VERDICTS,
  decideRuleLifecycle,
  renderLifecycleSummaryMarkdown,
  runDistillationLifecycle,
  runParallelCheckpointScreen,
  runSilentTrial,
} from './lifecycle.mjs';
