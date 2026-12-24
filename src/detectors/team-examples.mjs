// Team example detectors for Pi Modulator v2.
// Implements `rollback_verified` from the plan's "One team rule" section.
// Verifies trusted adapter test-result observations matching the edited migration
// and current revision — NEVER accepts naive command prefixes.

import { globMatch } from '../contracts/patterns.mjs';
import {
  collectTestRuns,
  detectorResult,
  extractOrigin,
  getChangedFiles,
  getLatestDiffSha256,
  hasMissingObservation,
  isCancelledOrTimedOut,
  latestRunsForRevision,
  latestRunStatus,
  normalizePath,
  unknownResult,
} from './helpers.mjs';
import { testCheckKey } from '../shell-command.mjs';

const RE_ROLLBACK_CASE = /\b(?:down|rollback|revert)\b/i;

function getCurrentMigrationRevision(event, state) {
  const facts = event?.observations?.facts;
  if (typeof facts?.migration_revision_sha256 === 'string' && facts.migration_revision_sha256.length > 0) {
    return facts.migration_revision_sha256;
  }
  return getLatestDiffSha256(event, state);
}

function getTargetMigrationPath(event, state, origin) {
  if (typeof origin?.path === 'string' && origin.path.trim()) {
    return normalizePath(origin.path);
  }
  const factPath = event?.observations?.facts?.migration_path;
  if (typeof factPath === 'string' && factPath.trim()) {
    return normalizePath(factPath);
  }
  const changed = getChangedFiles(event, state);
  if (Array.isArray(changed)) {
    const migrations = changed.filter((f) => globMatch('**/migrations/**', f) || globMatch('db/migrations/**', f));
    if (migrations.length === 1) {
      return migrations[0];
    }
  }
  return null;
}

export const TEAM_EXAMPLE_DETECTORS = Object.freeze([
  Object.freeze({
    name: 'rollback_verified',
    description:
      'Expectation detector verifying a trusted adapter test-result observation proving rollback succeeded for the edited migration and current revision (never a naive command prefix).',
    events: ['tool_result', 'finish'],
    supportsExpect: true,
    run: (event, state, paramsOrOrigin) => {
      if (isCancelledOrTimedOut(event)) return unknownResult();
      if (hasMissingObservation(event, ['test_runs', 'git', 'rollback'])) {
        return unknownResult();
      }

      const origin = extractOrigin(state, paramsOrOrigin);
      const currentRevision = getCurrentMigrationRevision(event, state);
      const targetMigration = getTargetMigrationPath(event, state, origin);

      if (!currentRevision || !targetMigration) {
        return unknownResult();
      }

      const runs = collectTestRuns(event, state).filter(({ event: ev }) =>
        origin?.seq == null || ev.seq > origin.seq);
      if (!runs.length) return unknownResult();

      const latest = latestRunsForRevision(runs, currentRevision, (run) =>
        normalizePath(run.target) === targetMigration ? testCheckKey(run.command) : null);
      if (!latest.length) {
        return runs.some(({ run }) => !run.target?.trim()) ? unknownResult() : detectorResult(false);
      }

      const status = latestRunStatus(latest);
      if (!status.matched) return status;
      for (const { event: observed, run } of latest) {
        // An event-wide flag cannot identify one of several runs. A named
        // rollback case is self-contained even when the adapter batches runs.
        const facts = observed.observations.facts;
        const soleRun = observed.observations.test_runs.length === 1;
        const boundFlag = soleRun && facts?.rollback_check_verified === true &&
          (!facts.migration_path || normalizePath(facts.migration_path) === targetMigration);
        if (boundFlag || run.passed_cases?.some((name) => RE_ROLLBACK_CASE.test(name))) {
          return detectorResult(true);
        }
      }
      return unknownResult();
    },
  }),
]);
