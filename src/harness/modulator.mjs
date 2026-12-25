// Wire the rule engine to the harness loop through the Pi hook controller,
// which has no Pi imports of its own.
import { createPiAdapter, createPiHookController, buildPiAdapterCapabilities } from '../adapters/pi/index.mjs';
import { computePackDigest } from '../contracts/index.mjs';
import { createEngine } from '../core/index.mjs';
import { createDefaultRegistry } from '../detectors/index.mjs';
import { fileCheckRules } from '../adapters/stack-session.mjs';
import { createTrustStore, discoverPacks, enginePackOptions, resolvePacks } from '../packs/index.mjs';

// The harness's `bash` tool already stops every command after 120 seconds by default.
const NOT_APPLICABLE = ['limit-root-search-time', 'limit-test-time', 'limit-command-time'];
// Both rules advise on tools or batching that a bash-only loop does not have.
const NEEDS_FILE_TOOLS = ['use-edit-tools', 'batch-calls'];
// Detectors that need only the messages. After a session without saved events, the
// earlier state of every other rule is unknown.
const DECIDED_BY_MESSAGES = new Set([
  'always', 'broad_traversal_blocked', 'edit_applied', 'edit_did_not_match', 'edit_succeeded', 'native_edit',
  'path_found', 'path_not_found', 'shell_rewrote_source', 'single_call_streak', 'single_lookup_streak',
  'batched_turn', 'long_shell_output', 'output_over',
]);
// The default single pass would accept a repair that nobody reviewed.
const REVIEW_PASSES = 3;

// The bundled review rule runs once per session and skips some models by name.
// Nobody watches this session, so review every build and every repair. A team
// pack is approved by digest and stays as its team wrote it.
function reviewEveryBuild(loaded) {
  if (loaded.layer !== 'universal') return loaded;
  const pack = structuredClone(loaded.pack);
  for (const rule of pack.rules) {
    if (!rule.do?.review) continue;
    delete rule.when.model;
    rule.limit = { ...rule.limit, per_session: REVIEW_PASSES };
  }
  pack.digest = computePackDigest(pack);
  return { ...loaded, pack, digest: pack.digest };
}

export async function startModulator({
  role, mode, cwd, repoPath, stacks, stateDir, scratchDir, model, sessionId, reviewDepth, reviewRunner, onDelivery, onWarning,
  fileTools = false, saved = null,
}) {
  const registry = createDefaultRegistry();
  const discovered = discoverPacks({ repoPath, stacks, registry, includeFailedTeamPacks: true });
  discovered.packs = discovered.packs.map(reviewEveryBuild);
  const disabledRules = [...new Set([
    ...NOT_APPLICABLE,
    ...(fileTools ? [] : NEEDS_FILE_TOOLS),
    ...(discovered.config?.disabled_rules ?? []),
    ...(process.env.MODULATOR_DISABLE_RULES ?? '').split(',').map(id => id.trim()).filter(Boolean),
  ])];
  const resolution = resolvePacks(discovered.packs, {
    registry,
    capabilities: buildPiAdapterCapabilities({
      budgets: { retries: { max_review_passes_per_session: REVIEW_PASSES } },
    }),
    trustStore: createTrustStore({ stateDir }),
    repoPath,
    interactive: false,
    disabledRules,
    model,
    repoBudgets: discovered.config?.budgets ?? null,
    sessionId,
  });
  if (!discovered.ok || !resolution.ok) {
    throw new Error(`Modulator packs failed to activate: ${[...new Set([...discovered.errors, ...resolution.errors])].join('; ')}`);
  }
  for (const warning of resolution.warnings ?? []) onWarning(warning);

  const budgets = resolution.effectiveBudgets.effective;
  const adapter = createPiAdapter({ cwd, scratchDir, registry, mode, reviewRunner, budgets });
  const engine = createEngine({
    ...enginePackOptions(discovered, resolution),
    disabledRules,
    registry,
    capabilities: adapter.getCapabilities(),
  });
  const gates = new Set(resolution.activeRules.filter(({ rule }) => rule.if_ignored?.refuse).map(({ rule }) => rule.id));
  let openGates = [];
  const events = [];
  const controller = createPiHookController({
    adapter, engine, cwd, role, mode, reviewDepth, onDelivery, onWarning,
    retainEvents: false,
    fixHelp: null,
    rejectionHelp: 'Write one line per rejection in your final reply. For a requirement conflict use Rejected <number>: "<exact words from the task>". For a factual error use Rejected <number> evidence: <path>:<line>: <exact source text, 8+ characters>. The user must verify your interpretation.',
    // Modulator refuses once per unresolved state, then accepts the finish and
    // retires what was open. Record it first: an unattended run must not
    // report an ignored gate as success.
    onEvent(event) {
      if (role === 'build') events.push(structuredClone(event));
      if (mode !== 'active' || event.type !== 'finish' || event.finish_status !== 'accepted') return;
      openGates = [...new Set(engine.getOpenObligations(sessionId).map(open => open.rule_id).filter(id => gates.has(id)))];
    },
    observeElixir: resolution.activeRules.some(({ rule }) =>
      rule.when?.detector === 'elixir_source_edited' ||
      rule.expect?.detector === 'elixir_compile_or_test_passed_for_head'),
    fileRules: fileCheckRules(resolution.activeRules),
    observeTypeScript: resolution.activeRules.some(({ rule }) =>
      ['ts_source_edited', 'node_esm_ts_import_error'].includes(rule.when?.detector) ||
      ['ts_typecheck_passed_for_head', 'esm_import_fixed_cleanly'].includes(rule.expect?.detector)),
  });
  await controller.onSessionStart({ session_id: sessionId, role, mode, model, review_depth: reviewDepth }, { cwd });
  const start = {};
  await controller.onBeforeAgentStart(start);
  const lastReview = saved ? controller.restore(saved.events, saved.turns) : null;
  openGates = [];

  /** Rules whose state from before this run is not known. */
  function unrestoredChecks() {
    // Without an earlier final reply there was no finish attempt and no self-review.
    const mayHaveFinished = saved.messages.some(({ role: from, content }) =>
      from === 'assistant' && !content.some(block => block.type === 'toolCall'));
    const open = new Set(engine.getOpenObligations(sessionId).map(({ rule_id }) => rule_id));
    return resolution.activeRules.filter(({ rule }) => {
      const { event, detector, role: roles } = rule.when;
      if (event === 'start' || (roles && ![roles].flat().includes(role))) return false;
      // What a pending import fix must match is not part of the events.
      if (saved.observed) return rule.expect?.detector === 'esm_import_fixed_cleanly' && open.has(rule.id);
      if (event === 'finish' && !mayHaveFinished) return false;
      return Boolean(rule.expect?.command) ||
        [detector, rule.expect?.detector].some(name => name && !DECIDED_BY_MESSAGES.has(name));
    }).map(({ rule }) => rule.id);
  }

  return {
    controller,
    parentLimits: budgets.parent_task_limits,
    reviewRequired: mode === 'active' && resolution.activeRules.some(
      ({ pack_layer, rule }) => pack_layer === 'universal' && rule.id === 'fresh-self-review',
    ),
    startText: Object.values(start.systemPromptOptions?.sections ?? {}).join('\n\n'),
    openGates: () => openGates,
    lastReview,
    unrestoredChecks: saved?.turns && mode !== 'off' ? unrestoredChecks() : [],
    events: mode === 'off' ? null : events,
  };
}
