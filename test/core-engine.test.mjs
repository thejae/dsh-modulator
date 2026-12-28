import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ENGINE_CONTRACT_VERSION,
  SCHEMA_VERSIONS,
  assertImplementsEngine,
  computePackDigest,
  createMemoryRecordSink,
  createRegistry,
  createStubAdapter,
  createStubAdapterCapabilities,
  createStubRegistry,
  validateRecord,
} from '../src/contracts/index.mjs';

import {
  ENGINE_VERSION,
  Engine,
  buildTraceForEvent,
  createEngine,
  mergeTraceIncompleteReasons,
} from '../src/core/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = resolve(HERE, 'fixtures');
const CORE_DIR = resolve(HERE, '../src/core');

function loadFixture(name) {
  return JSON.parse(readFileSync(resolve(FIXTURES_DIR, name), 'utf8'));
}

function makePack(layer, packId, rules, extra = {}) {
  const pack = {
    schema_version: SCHEMA_VERSIONS.RULE_PACK,
    pack_id: packId,
    layer,
    version: '1.0.0',
    owner: 'test-suite',
    rules,
    ...extra,
  };
  pack.digest = computePackDigest(pack);
  return pack;
}

function makeEvent(overrides = {}) {
  return {
    schema_version: SCHEMA_VERSIONS.EVENT,
    session_id: 'sess-test-1',
    phase: 'build-1',
    role: 'build',
    turn: 0,
    seq: 0,
    type: 'start',
    model: 'openrouter/deepseek/deepseek-v3.2:thinking',
    call_id: null,
    ...overrides,
  };
}

function assertAllRecordsValid(engine) {
  const recs = engine.getRecords();
  for (const rec of recs) {
    const res = validateRecord(rec);
    assert.equal(res.ok, true, `Record ${rec.record_id} failed validateRecord: ${res.errors.join('; ')}`);
  }
  return recs;
}

function runWithAdapter(engine, adapter, event) {
  const decision = engine.evaluate(event);
  const outcomes = adapter.applyDecision(decision, event);
  if (outcomes.length > 0) {
    engine.reportDelivery(outcomes);
  }
  return { decision, outcomes };
}

describe('Core Engine purity, contract conformance, and fail-closed activation (Guarantees 1-2)', () => {
  it('keeps src/core/ strictly pure: zero I/O, zero clock reads, zero randomness, zero external deps', () => {
    const files = readdirSync(CORE_DIR).filter((f) => f.endsWith('.mjs'));
    assert.ok(files.length >= 4, 'Expected modular files under src/core/');

    const forbidden = [
      /\bDate\.now\b/,
      /\bnew\s+Date\b/,
      /\bperformance\.now\b/,
      /\bprocess\.hrtime\b/,
      /\bMath\.random\b/,
      /['"]node:fs['"]/,
      /['"]node:http['"]/,
      /['"]node:https['"]/,
      /['"]node:child_process['"]/,
      /\bfetch\s*\(/,
    ];

    for (const file of files) {
      const source = readFileSync(resolve(CORE_DIR, file), 'utf8');
      for (const pat of forbidden) {
        assert.equal(pat.test(source), false, `src/core/${file} must not match forbidden pattern ${pat}`);
      }
    }
  });

  it('conforms to assertImplementsEngine for both createEngine() and new Engine()', () => {
    const registry = createStubRegistry();
    const capabilities = createStubAdapterCapabilities();
    const universal = loadFixture('pack.universal.valid.json');

    const fnEngine = createEngine({ packs: [universal], registry, capabilities });
    const clsEngine = new Engine({ packs: [universal], registry, capabilities });

    assert.equal(assertImplementsEngine(fnEngine), true);
    assert.equal(assertImplementsEngine(clsEngine), true);
    assert.equal(fnEngine.version, ENGINE_CONTRACT_VERSION);
    assert.equal(clsEngine.version, ENGINE_VERSION);
  });

  it('fails closed on missing capability, unapproved team pack, unknown detector, and invalid events (never downgrades refusals)', () => {
    const registry = createStubRegistry();
    const fullCaps = loadFixture('adapter-capabilities.valid.json');
    const limitedCaps = loadFixture('adapter-capabilities.limited.json');
    const universal = loadFixture('pack.universal.valid.json');
    const team = loadFixture('pack.team.valid.json');

    // Limited adapter lacks refuse_call / refuse_finish / isolated_review / change_input -> must reject fail-closed
    assert.throws(
      () => createEngine({ packs: [universal], registry, capabilities: limitedCaps }),
      /requires adapter capability/i,
    );

    // Team pack without digest in approvedTeamDigests -> must fail closed
    assert.throws(
      () => createEngine({ packs: [team], registry, capabilities: fullCaps }),
      /not approved/i,
    );

    // Team pack with skipUnapprovedTeamPacks: true -> skips pack and records warning + rejected explain
    const skipped = createEngine({
      packs: [universal, team],
      registry,
      capabilities: fullCaps,
      skipUnapprovedTeamPacks: true,
    });
    assert.ok(skipped.getActivationWarnings().some((w) => /acme-repo-rules/.test(w)));
    assert.ok(skipped.explain().some((e) => e.rule_id === 'migration-needs-rollback' && e.status === 'rejected'));

    // Unimplemented detector -> must fail closed
    const badDetPack = makePack('universal', 'bad-det', [
      {
        id: 'uses-unimpl',
        when: { event: 'tool_result', detector: 'unimplemented_preview_detector' },
        do: { tell: 'Should fail activation.' },
      },
    ]);
    assert.throws(
      () => createEngine({ packs: [badDetPack], registry, capabilities: fullCaps }),
      /no executable implementation/i,
    );

    // Invalid event and non-monotonic seq -> must throw
    const engine = createEngine({ packs: [universal], registry, capabilities: fullCaps });
    assert.throws(() => engine.evaluate({ bad: true }), /Invalid event/i);
    engine.evaluate(makeEvent({ seq: 5, turn: 0 }));
    assert.throws(() => engine.evaluate(makeEvent({ seq: 5, turn: 0 })), /Non-monotonic event seq/i);
    assert.throws(() => engine.evaluate(makeEvent({ seq: 4, turn: 0 })), /Non-monotonic event seq/i);
  });

  it('resolves overrides (team > stack > universal), explicit disablement, and exposes explain()', () => {
    const registry = createStubRegistry();
    const capabilities = loadFixture('adapter-capabilities.valid.json');
    const universal = loadFixture('pack.universal.valid.json');
    const stack = loadFixture('pack.stack.valid.json');
    const team = loadFixture('pack.team.valid.json');

    const engine = createEngine({
      packs: [universal, stack, team],
      approvedTeamDigests: [team.digest],
      registry,
      capabilities,
    });

    const explain = engine.explain();
    assert.ok(explain.some((e) => e.rule_id === 'batch-calls' && e.status === 'overridden' && e.overridden_by_pack_id === 'pathguided-stack-typescript'));
    assert.ok(explain.some((e) => e.rule_id === 'batch-calls' && e.status === 'disabled'));
    assert.ok(explain.some((e) => e.rule_id === 'migration-needs-rollback' && e.status === 'active' && e.pack_layer === 'team'));
    assert.ok(explain.some((e) => e.rule_id === 'ts-typecheck-after-edit' && e.status === 'active' && e.pack_layer === 'stack'));
  });
});

// node --test --test-name-pattern='facts nobody observed' test/core-engine.test.mjs
it('sends no message that holds only facts nobody observed', () => {
  const pack = makePack('universal', 'start-facts', [
    { id: 'only-a-fact', when: { event: 'start', detector: 'always' }, do: { tell: '{review_brief}' } },
    { id: 'words-and-a-fact', when: { event: 'start', detector: 'always' }, do: { tell: 'Scope: {review_brief}' } },
  ]);
  const start = facts => createEngine({
    packs: [pack], registry: createStubRegistry(), capabilities: loadFixture('adapter-capabilities.valid.json'),
  }).evaluate(makeEvent({ turn: 0, seq: 0, type: 'start', observations: { facts } }));
  const without = start({});
  assert.deepEqual(without.actions.map(a => a.message), ['Scope: [unavailable]']);
  // The record stays, because replay reads token use from records.
  const record = without.records.find(r => r.opportunity.rule_id === 'only-a-fact');
  assert.equal(record.decision.suppression_reason, 'facts_unavailable');
  assert.deepEqual(start({ review_brief: 'src/a.ts' }).actions.map(a => a.message), ['src/a.ts', 'Scope: src/a.ts']);
});

it('a micro-randomized reminder is withheld, sent as shipped or reworded, with the same limits in every arm', () => {
  const rule = {
    id: 'rerun', when: { event: 'tool_result', detector: 'always' }, do: { tell: 'Run the checks.' },
    limit: { per_session: 2, cooldown_turns: 0 }, expect: { command: 'npm test', within_turns: 3 },
  };
  const arms = { none: null, shipped: true, readback: 'Name the check, then run it.' };
  const drawn = [];
  const engine = createEngine({
    packs: [makePack('universal', 'micro', [rule])], registry: createStubRegistry(),
    capabilities: createStubAdapterCapabilities(),
    microRandomize: { seed: 's1', rules: { rerun: { arms, limit: { per_session: 40 } } }, onAssign: row => drawn.push(row) },
  });
  const seen = {};
  for (let seq = 1; seq <= 41; seq++) {
    const { actions, records } = engine.evaluate(makeEvent({ type: 'tool_result', tool: 'read', is_error: false, turn: seq, seq, call_id: `c${seq}` }));
    const [record] = records;
    if (seq === 41) {
      assert.equal(record.decision.suppression_reason, 'session_limit', 'withheld reminders count against the raised limit');
      break;
    }
    const { arm } = drawn.at(-1);
    seen[arm] = (seen[arm] ?? 0) + 1;
    assert.deepEqual(actions.map(action => action.message), arm === 'none' ? [] : [arm === 'shipped' ? rule.do.tell : arms.readback]);
    assert.equal(record.decision.suppression_reason, arm === 'none' ? 'study_withheld' : null);
    assert.equal(record.opportunity.obligation_armed, true);
  }
  assert.equal(drawn.length, 40, 'a suppressed reminder is not a decision point');
  assert.deepEqual(Object.keys(seen).sort(), ['none', 'readback', 'shipped']);
  assertAllRecordsValid(engine);

  // The longest wording sets the size of every arm, so the wording cannot change which points exist.
  const sizes = new Set(engine.getRecords().filter(r => r.decision.suppression_reason !== 'session_limit')
    .map(r => r.delivery.proposed_bytes));
  assert.deepEqual([...sizes], [Buffer.byteLength(arms.readback)]);
  assert.throws(() => createEngine({
    packs: [makePack('universal', 'micro-limit', [rule])], registry: createStubRegistry(),
    capabilities: createStubAdapterCapabilities(),
    microRandomize: { seed: 's1', rules: { rerun: { arms, limit: { per_sesion: 40 } } } },
  }), /invalid limit/);

  const unbounded = { ...rule, expect: { command: 'npm test' } };
  assert.throws(() => createEngine({
    packs: [makePack('universal', 'micro-unbounded', [unbounded])], registry: createStubRegistry(),
    capabilities: createStubAdapterCapabilities(),
    microRandomize: { seed: 's1', rules: { rerun: { arms } } },
  }), /within_turns/);

  const escalating = { ...rule, id: 'gate', if_ignored: { refuse: 'Run the checks first.' } };
  assert.throws(() => createEngine({
    packs: [makePack('universal', 'micro-gate', [escalating])], registry: createStubRegistry(),
    capabilities: createStubAdapterCapabilities(),
    microRandomize: { seed: 's1', rules: { gate: { arms: { none: null, shipped: true } } } },
  }), /no escalation/);
});

for (const silent of [false, true]) {
  it(`missing facts preserve the ${silent ? 'observer' : 'active'} finish gate and leave the message limit unused`, () => {
    const rule = {
      id: 'brief-check', when: { event: 'start', detector: 'always' }, do: { tell: '{review_brief}' },
      limit: { per_session: 1 }, expect: { command: 'npm test', within_turns: 3 },
      if_ignored: { refuse: 'Run tests' },
    };
    const engine = createEngine({
      packs: [makePack('universal', 'start-facts', [rule])], registry: createStubRegistry(),
      capabilities: createStubAdapterCapabilities(), silentRuleIds: silent ? [rule.id] : [],
    });
    const missing = engine.evaluate(makeEvent());
    assert.deepEqual(missing.actions, []);
    assert.equal(missing.records[0].decision.suppression_reason, 'facts_unavailable');
    assert.equal(missing.records[0].opportunity.obligation_armed, true);
    const finish = engine.evaluate(makeEvent({ type: 'finish', finish_status: 'attempt', seq: 1, turn: 1 }));
    assert.deepEqual(finish.actions.map(action => action.action_type), silent ? [] : ['refuse']);
    assert.equal(finish.records[0].opportunity.action_type, 'refuse');

    const next = engine.evaluate(makeEvent({
      phase: 'build-2', turn: 2, seq: 2, observations: { facts: { review_brief: 'src/a.ts' } },
    }));
    assert.equal(next.records[0].decision.status, 'selected');
    assertAllRecordsValid(engine);
  });
}

describe('Golden scenarios from test/fixtures/scenarios.replay-obligations.json', () => {
  const goldenScenarios = loadFixture('scenarios.replay-obligations.json');

  it('covers all 5 golden scenario IDs declared in fixtures', () => {
    const ids = goldenScenarios.scenarios.map((s) => s.id);
    assert.deepEqual(ids, [
      'obligation-armed-despite-turn-budget-cap',
      'simultaneous-matches-conflict-resolution',
      'silent-trial-zero-side-effects',
      'cancelled-or-missing-observation-never-passes',
      'separate-start-budget-and-stable-prefix',
    ]);
  });

  it('Scenario 1: obligation-armed-despite-turn-budget-cap', () => {
    const registry = createStubRegistry();
    const universal = loadFixture('pack.universal.valid.json');
    const team = loadFixture('pack.team.valid.json');
    const capabilities = createStubAdapterCapabilities({
      budgets: {
        mid_session: { max_messages_per_turn: 1, max_bytes_per_turn: 4096 },
      },
    });
    const adapter = createStubAdapter({ capabilities });
    const engine = createEngine({
      packs: [universal, team],
      approvedTeamDigests: [team.digest],
      registry,
      capabilities,
    });

    // Turn 0 start
    runWithAdapter(engine, adapter, makeEvent({ turn: 0, seq: 0, type: 'start', observations: { facts: { facts: 'env ok' } } }));

    // Turn 2 call-1: edit-mismatch consumes the 1 mid-session message slot for turn 2
    const r1 = runWithAdapter(engine, adapter, makeEvent({
      turn: 2,
      seq: 1,
      type: 'tool_result',
      call_id: 'call-1',
      tool: 'edit',
      path: 'src/app.js',
      is_error: true,
      output_excerpt: 'Error: old text did not match',
      observations: { facts: { current: 'const x = 1;' } },
    }));
    assert.equal(r1.decision.actions.length, 1);
    assert.equal(r1.decision.actions[0].rule_id, 'edit-mismatch');

    // Turn 2 call-2: migration edit triggers migration-needs-rollback -> tell suppressed by turn_budget_exhausted,
    // BUT obligation MUST still arm!
    const r2 = runWithAdapter(engine, adapter, makeEvent({
      turn: 2,
      seq: 2,
      type: 'tool_result',
      call_id: 'call-2',
      tool: 'edit',
      path: 'db/migrations/001_init.sql',
      is_error: false,
      observations: {
        git: { diff_sha256: 'sha256:' + '2'.repeat(64), changed_files: ['db/migrations/001_init.sql'] },
      },
    }));
    assert.equal(r2.decision.actions.length, 0);
    const suppressedRec = r2.decision.records.find((r) => r.opportunity.rule_id === 'migration-needs-rollback');
    assert.equal(suppressedRec.decision.status, 'suppressed');
    assert.equal(suppressedRec.decision.suppression_reason, 'turn_budget_exhausted');
    assert.equal(suppressedRec.decision.budget_slot_consumer_rule_id, 'edit-mismatch');
    assert.equal(suppressedRec.opportunity.obligation_armed, true);
    assert.ok(suppressedRec.opportunity.obligation_id);

    // Turn 5 finish attempt before verification -> MUST refuse!
    const finBefore = runWithAdapter(engine, adapter, makeEvent({
      turn: 5,
      seq: 3,
      type: 'finish',
      finish_status: 'attempt',
      finish_kind: 'completion_tool',
      observations: {
        git: { diff_sha256: 'sha256:' + '2'.repeat(64), changed_files: ['db/migrations/001_init.sql'] },
      },
    }));
    assert.equal(finBefore.decision.actions.length, 1);
    assert.equal(finBefore.decision.actions[0].action_type, 'refuse');
    assert.equal(finBefore.decision.actions[0].rule_id, 'migration-needs-rollback');

    // Turn 15 (past 10-turn deadline of turn 12): rollback check finally passes -> late_pass!
    runWithAdapter(engine, adapter, makeEvent({
      turn: 15,
      seq: 4,
      type: 'tool_result',
      call_id: 'call-3',
      tool: 'bash',
      command: 'npm run db:test-rollback -- db/migrations/001_init.sql',
      is_error: false,
      exit_code: 0,
      observations: {
        test_runs: [
          {
            command: 'npm run db:test-rollback -- db/migrations/001_init.sql',
            passed: true,
            exit_code: 0,
            revision_sha256: 'sha256:' + '2'.repeat(64),
          },
        ],
      },
    }));

    // Verify original record recorded late_pass AND cleared finish gate
    const allRecs = assertAllRecordsValid(engine);
    const updatedOrig = allRecs.find((r) => r.record_id === suppressedRec.record_id);
    assert.equal(updatedOrig.response.status, 'late_pass');
    assert.equal(updatedOrig.response.deadline_turn, 12);
    assert.equal(updatedOrig.response.observed_at_turn, 15);
    assert.equal(updatedOrig.response.turns_after_delivery, 13);
    assert.equal(updatedOrig.response.cleared_finish_gate, true);

    // Turn 16 finish attempt: migration gate is now cleared (no refusal!)
    const finAfter = runWithAdapter(engine, adapter, makeEvent({
      turn: 16,
      seq: 5,
      type: 'finish',
      finish_status: 'attempt',
      finish_kind: 'completion_tool',
      observations: {
        facts: { review_brief: 'review diff' },
      },
    }));
    assert.equal(finAfter.decision.actions.some((a) => a.action_type === 'refuse'), false);
  });

  it('Scenario 2: simultaneous-matches-conflict-resolution (refuse > change > review > tell, combined finish refusals, <=1 change/target, team > stack > universal + stable rule ID)', () => {
    const registry = createStubRegistry();
    const capabilities = createStubAdapterCapabilities();
    const adapter = createStubAdapter({ capabilities });

    const universalPack = makePack('universal', 'univ-conflict', [
      {
        id: 'u-call-change',
        when: { event: 'tool_call', role: 'build', tool: ['find'] },
        do: { change: 'widen_small_read' },
      },
      {
        id: 'u-call-tell',
        when: { event: 'tool_call', role: 'build', tool: ['find'] },
        do: { tell: 'Consider narrowing find.' },
      },
      {
        id: 'u-call-missing',
        when: { event: 'tool_call', role: 'build', tool: ['find'] },
        do: { tell: '{review_brief}' },
        expect: { command: 'npm test', within_turns: 3 },
        if_ignored: { refuse: 'Run tests' },
      },
      {
        id: 'u-out-change-z',
        when: { event: 'tool_result', role: 'build', detector: 'output_over', params: { kb: 1 } },
        do: { change: 'compact_output' },
      },
      {
        id: 'u-out-change-a',
        when: { event: 'tool_result', role: 'build', detector: 'output_over', params: { kb: 1 } },
        do: { change: 'store_and_reference' },
      },
      {
        id: 'u-review',
        when: { event: 'finish', role: 'build', detector: 'diff_not_reviewed' },
        do: { review: '{review_brief}' },
        expect: { detector: 'findings_resolved' },
      },
    ]);

    const stackPack = makePack('stack', 'stack-conflict', [
      {
        id: 's-typecheck',
        when: { event: 'tool_result', role: 'build', tool: ['edit'], path: 'src/**/*.ts', detector: 'edit_applied' },
        do: { tell: 'Run tsc.' },
        expect: { detector: 'typecheck_passed', within_turns: 8 },
        if_ignored: { refuse: 'Run tsc --noEmit before finishing.' },
      },
      {
        id: 's-out-change',
        when: { event: 'tool_result', role: 'build', detector: 'output_over', params: { kb: 1 } },
        do: { change: 'compact_output' },
      },
    ]);

    const teamPack = makePack('team', 'team-conflict', [
      {
        id: 't-block-find',
        when: { event: 'tool_call', role: 'build', tool: ['find'], detector: 'broad_traversal_blocked' },
        do: { refuse: 'Do not traverse /.' },
      },
      {
        id: 't-migration',
        when: { event: 'tool_result', role: 'build', tool: ['edit'], path: 'db/migrations/**', detector: 'edit_applied' },
        do: { tell: 'Verify migration rollback.' },
        expect: { detector: 'rollback_verified', within_turns: 10 },
        if_ignored: { refuse: 'Provide passing rollback check.' },
      },
    ]);

    const engine = createEngine({
      packs: [universalPack, stackPack, teamPack],
      approvedTeamDigests: [teamPack.digest],
      registry,
      capabilities,
    });

    runWithAdapter(engine, adapter, makeEvent({ turn: 0, seq: 0, type: 'start' }));

    // 1. tool_call: refuse beats change and tell
    const callRes = runWithAdapter(engine, adapter, makeEvent({
      turn: 1,
      seq: 1,
      type: 'tool_call',
      call_id: 'call-find',
      tool: 'find',
      path: '/',
    }));
    assert.equal(callRes.decision.actions.length, 1);
    assert.equal(callRes.decision.actions[0].action_type, 'refuse');
    assert.equal(callRes.decision.actions[0].rule_id, 't-block-find');
    const suppressedChange = callRes.decision.records.find((r) => r.opportunity.rule_id === 'u-call-change');
    const suppressedTell = callRes.decision.records.find((r) => r.opportunity.rule_id === 'u-call-tell');
    assert.equal(suppressedChange.decision.suppression_reason, 'conflict_refusal_precedence');
    assert.equal(suppressedChange.decision.superseded_by_rule_id, 't-block-find');
    assert.equal(suppressedTell.decision.suppression_reason, 'conflict_refusal_precedence');

    const missing = callRes.decision.records.find(r => r.opportunity.rule_id === 'u-call-missing');
    assert.equal(missing.decision.suppression_reason, 'conflict_refusal_precedence');
    assert.equal(missing.decision.superseded_by_rule_id, 't-block-find');
    assert.equal(missing.opportunity.obligation_armed, false);

    // 2. tool_result: 3 simultaneous output changes across stack + universal -> stack wins, others suppressed
    const outRes = runWithAdapter(engine, adapter, makeEvent({
      turn: 2,
      seq: 2,
      type: 'tool_result',
      call_id: 'call-big',
      tool: 'bash',
      is_error: false,
      output_bytes: 5000,
    }));
    const selectedChanges = outRes.decision.actions.filter((a) => a.action_type === 'change');
    assert.equal(selectedChanges.length, 1);
    assert.equal(selectedChanges[0].rule_id, 's-out-change');
    assert.equal(
      outRes.decision.records.find((r) => r.opportunity.rule_id === 'u-out-change-a').decision.suppression_reason,
      'conflict_single_change_per_target',
    );
    assert.equal(
      outRes.decision.records.find((r) => r.opportunity.rule_id === 'u-out-change-z').decision.superseded_by_rule_id,
      's-out-change',
    );

    // Tie-breaker check inside same layer: without stack pack, u-out-change-a beats u-out-change-z
    const tieEngine = createEngine({ packs: [universalPack], registry, capabilities });
    tieEngine.evaluate(makeEvent({ turn: 0, seq: 0, type: 'start' }));
    const tieRes = tieEngine.evaluate(makeEvent({
      turn: 1,
      seq: 1,
      type: 'tool_result',
      call_id: 'call-tie',
      tool: 'bash',
      is_error: false,
      output_bytes: 5000,
    }));
    assert.equal(tieRes.actions.length, 1);
    assert.equal(tieRes.actions[0].rule_id, 'u-out-change-a');
    assert.equal(
      tieRes.records.find((r) => r.opportunity.rule_id === 'u-out-change-z').decision.superseded_by_rule_id,
      'u-out-change-a',
    );
    assertAllRecordsValid(tieEngine);

    // 3. Arm BOTH team (t-migration) and stack (s-typecheck) obligations, then attempt finish with review candidate
    runWithAdapter(engine, adapter, makeEvent({
      turn: 3,
      seq: 3,
      type: 'tool_result',
      call_id: 'call-ts',
      tool: 'edit',
      path: 'src/index.ts',
      is_error: false,
    }));
    runWithAdapter(engine, adapter, makeEvent({
      turn: 3,
      seq: 4,
      type: 'tool_result',
      call_id: 'call-sql',
      tool: 'edit',
      path: 'db/migrations/002.sql',
      is_error: false,
    }));

    const finRes = runWithAdapter(engine, adapter, makeEvent({
      turn: 4,
      seq: 5,
      type: 'finish',
      finish_status: 'attempt',
      finish_kind: 'completion_tool',
      observations: {
        git: { diff_sha256: 'sha256:' + '3'.repeat(64) },
        facts: { review_brief: 'Review all edits.' },
      },
    }));

    // Combined into ONE single finish refusal before review launches!
    assert.equal(finRes.decision.actions.length, 1);
    assert.equal(finRes.decision.actions[0].action_type, 'refuse');
    assert.equal(finRes.decision.actions[0].rule_id, 't-migration'); // team > stack
    assert.deepEqual(finRes.decision.actions[0].combined_rule_ids, ['t-migration', 's-typecheck']);
    assert.match(finRes.decision.actions[0].message, /t-migration/);
    assert.match(finRes.decision.actions[0].message, /s-typecheck/);

    const primaryRec = finRes.decision.records.find((r) => r.opportunity.rule_id === 't-migration');
    const secondaryRec = finRes.decision.records.find((r) => r.opportunity.rule_id === 's-typecheck');
    const reviewRec = finRes.decision.records.find((r) => r.opportunity.rule_id === 'u-review');

    assert.deepEqual(primaryRec.decision.combined_with_rule_ids, ['s-typecheck']);
    assert.equal(secondaryRec.decision.status, 'suppressed');
    assert.equal(secondaryRec.decision.suppression_reason, 'conflict_combined_finish_refusal');
    assert.equal(secondaryRec.decision.superseded_by_rule_id, 't-migration');
    assert.equal(reviewRec.decision.status, 'suppressed');
    assert.equal(reviewRec.decision.suppression_reason, 'conflict_refusal_precedence');
    assert.equal(reviewRec.decision.superseded_by_rule_id, 't-migration');

    assertAllRecordsValid(engine);
  });

  it('Scenario 3: silent-trial-zero-side-effects', () => {
    const registry = createStubRegistry();
    const capabilities = createStubAdapterCapabilities();
    const adapter = createStubAdapter({ capabilities });
    const team = loadFixture('pack.team.valid.json');
    const universal = loadFixture('pack.universal.valid.json');

    const engine = createEngine({
      packs: [universal, team],
      approvedTeamDigests: [team.digest],
      registry,
      capabilities,
      mode: 'silent',
    });

    const d0 = runWithAdapter(engine, adapter, makeEvent({
      turn: 0,
      seq: 0,
      type: 'start',
      observations: { facts: { facts: 'env facts' } },
    }));
    assert.equal(d0.decision.mode, 'silent');
    assert.equal(d0.decision.actions.length, 0);
    assert.equal(d0.decision.records[0].delivery.status, 'proposed');
    assert.equal(d0.decision.records[0].delivery.injected_bytes, 0);

    // Trigger migration-needs-rollback (within_turns: 10 -> deadline turn 12)
    const d1 = runWithAdapter(engine, adapter, makeEvent({
      turn: 2,
      seq: 1,
      type: 'tool_result',
      call_id: 'call-1',
      tool: 'edit',
      path: 'db/migrations/001.sql',
      is_error: false,
    }));
    assert.equal(d1.decision.actions.length, 0);
    const migRec = d1.decision.records.find((r) => r.opportunity.rule_id === 'migration-needs-rollback');
    assert.equal(migRec.mode, 'silent');
    assert.equal(migRec.delivery.status, 'proposed');
    assert.equal(migRec.delivery.injected_bytes, 0);
    assert.equal(migRec.response.deadline_turn, 12);

    // Attempt finish at turn 14 without rollback check -> NEVER blocks completion!
    const d2 = runWithAdapter(engine, adapter, makeEvent({
      turn: 14,
      seq: 2,
      type: 'finish',
      finish_status: 'attempt',
      finish_kind: 'completion_tool',
    }));
    assert.equal(d2.decision.actions.length, 0); // blocks_completion = false
    assert.ok(d2.decision.proposed_actions.some((a) => a.action_type === 'refuse'));

    // Session finishes accepted -> original record shows miss
    runWithAdapter(engine, adapter, makeEvent({
      turn: 14,
      seq: 3,
      type: 'finish',
      finish_status: 'accepted',
      finish_kind: 'completion_tool',
    }));

    assert.equal(adapter.getDeliveredLog().length, 0);
    const allRecs = assertAllRecordsValid(engine);
    const finalMig = allRecs.find((r) => r.record_id === migRec.record_id);
    assert.equal(finalMig.response.status, 'miss');
    assert.equal(finalMig.response.cleared_finish_gate, false);

    // Calling reportDelivery with status='delivered' on a silent record must fail closed
    assert.throws(
      () => engine.reportDelivery([{ record_id: migRec.record_id, rule_id: 'migration-needs-rollback', status: 'delivered', injected_bytes: 10 }]),
      /forbids delivery/i,
    );
  });

  it('Scenario 4: cancelled-or-missing-observation-never-passes', () => {
    const registry = createStubRegistry();
    const capabilities = createStubAdapterCapabilities();
    const team = loadFixture('pack.team.valid.json');

    // Case A: Cancelled run with missing_observations
    const engineA = createEngine({
      packs: [team],
      approvedTeamDigests: [team.digest],
      registry,
      capabilities,
    });
    engineA.evaluate(makeEvent({ session_id: 'sess-cancel', turn: 0, seq: 0, type: 'start' }));
    const editA = engineA.evaluate(makeEvent({
      session_id: 'sess-cancel',
      turn: 2,
      seq: 1,
      type: 'tool_result',
      call_id: 'c1',
      tool: 'edit',
      path: 'db/migrations/001.sql',
      is_error: false,
    }));
    engineA.evaluate(makeEvent({
      session_id: 'sess-cancel',
      turn: 5,
      seq: 2,
      type: 'finish',
      finish_status: 'cancelled',
      finish_kind: 'stop',
      observations: { missing_observations: ['git_diff_after_cancel'] },
    }));
    const recA = assertAllRecordsValid(engineA).find((r) => r.record_id === editA.records[0].record_id);
    assert.equal(recA.trace.incomplete, true);
    assert.ok(recA.trace.incomplete_reasons.includes('cancelled'));
    assert.ok(recA.trace.incomplete_reasons.includes('missing_observations'));
    assert.equal(recA.response.status, 'unknown');
    assert.equal(recA.response.cleared_finish_gate, false);

    // Case B: Timeout before deadline with an unclosed tool_call
    const engineB = createEngine({
      packs: [team],
      approvedTeamDigests: [team.digest],
      registry,
      capabilities,
    });
    engineB.evaluate(makeEvent({ session_id: 'sess-timeout', turn: 0, seq: 0, type: 'start' }));
    const editB = engineB.evaluate(makeEvent({
      session_id: 'sess-timeout',
      turn: 2,
      seq: 1,
      type: 'tool_result',
      call_id: 'c1',
      tool: 'edit',
      path: 'db/migrations/001.sql',
      is_error: false,
    }));
    // Open tool call that never gets a tool_result before timeout
    engineB.evaluate(makeEvent({
      session_id: 'sess-timeout',
      turn: 3,
      seq: 2,
      type: 'tool_call',
      call_id: 'c-unclosed',
      tool: 'bash',
      command: 'npm run db:test-rollback',
    }));
    engineB.evaluate(makeEvent({
      session_id: 'sess-timeout',
      turn: 3,
      seq: 3,
      type: 'finish',
      finish_status: 'timeout',
      finish_kind: 'stop',
    }));
    const recB = assertAllRecordsValid(engineB).find((r) => r.record_id === editB.records[0].record_id);
    assert.equal(recB.trace.incomplete, true);
    assert.ok(recB.trace.incomplete_reasons.includes('timeout'));
    assert.ok(recB.trace.incomplete_reasons.includes('unclosed_tool_call'));
    assert.equal(recB.response.status, 'incomplete');
    assert.equal(recB.response.cleared_finish_gate, false);

    // Case C: Missing observation on a tool_result that ALSO carries test_runs still NEVER passes
    const engineC = createEngine({
      packs: [team],
      approvedTeamDigests: [team.digest],
      registry,
      capabilities,
    });
    engineC.evaluate(makeEvent({ session_id: 'sess-missing', turn: 0, seq: 0, type: 'start' }));
    const editC = engineC.evaluate(makeEvent({
      session_id: 'sess-missing',
      turn: 2,
      seq: 1,
      type: 'tool_result',
      call_id: 'c1',
      tool: 'edit',
      path: 'db/migrations/001.sql',
      is_error: false,
    }));
    engineC.evaluate(makeEvent({
      session_id: 'sess-missing',
      turn: 3,
      seq: 2,
      type: 'tool_result',
      call_id: 'c2',
      tool: 'bash',
      is_error: false,
      observations: {
        missing_observations: ['db_revision'],
        test_runs: [{ command: 'npm run db:test-rollback', passed: true }],
      },
    }));
    const recC = assertAllRecordsValid(engineC).find((r) => r.record_id === editC.records[0].record_id);
    assert.equal(recC.trace.incomplete, true);
    assert.ok(recC.trace.incomplete_reasons.includes('missing_observations'));
    assert.equal(recC.response.status, 'unknown');
    assert.equal(recC.response.cleared_finish_gate, false);
  });

  it('Scenario 5: separate-start-budget-and-stable-prefix', () => {
    const registry = createStubRegistry();
    const capabilities = createStubAdapterCapabilities({
      budgets: {
        start: { max_bytes: 100, max_tokens: 25, max_messages: 2, stable_prefix: true },
        mid_session: { max_messages_per_turn: 1, max_bytes_per_turn: 2048, append_at_turn_tail: true },
      },
    });

    const pack = makePack('universal', 'budget-pack', [
      {
        id: 'start-a',
        when: { event: 'start', role: 'build', detector: 'always' },
        do: { tell: 'A'.repeat(40) },
      },
      {
        id: 'start-b',
        when: { event: 'start', role: 'build', detector: 'always' },
        do: { tell: 'B'.repeat(40) },
      },
      {
        id: 'start-c',
        when: { event: 'start', role: 'build', detector: 'always' },
        do: { tell: 'C'.repeat(40) }, // exceeds max_messages (2) AND max_bytes (100)
      },
      {
        id: 'mid-a',
        when: { event: 'tool_result', role: 'build', tool: ['edit'], detector: 'edit_applied' },
        do: { tell: 'Mid-session guidance A.' },
      },
      {
        id: 'mid-b',
        when: { event: 'tool_result', role: 'build', tool: ['edit'], detector: 'edit_applied' },
        do: { tell: 'Mid-session guidance B.' },
      },
    ]);

    const engine = createEngine({ packs: [pack], registry, capabilities });

    // Start at turn 0: 2 start messages fit, 3rd suppressed with start_budget_exhausted
    const dStart = engine.evaluate(makeEvent({ turn: 0, seq: 0, type: 'start' }));
    assert.equal(dStart.actions.length, 2);
    assert.deepEqual(dStart.actions.map((a) => a.rule_id), ['start-a', 'start-b']);
    assert.ok(dStart.actions.every((a) => a.prompt_position === 'start_prefix'));
    const startC = dStart.records.find((r) => r.opportunity.rule_id === 'start-c');
    assert.equal(startC.decision.status, 'suppressed');
    assert.equal(startC.decision.suppression_reason, 'start_budget_exhausted');
    assert.equal(startC.decision.budget_slot_consumer_rule_id, 'start-a');

    // Same turn 0 tool_result: mid_session budget is NOT consumed by start messages!
    const dMid = engine.evaluate(makeEvent({
      turn: 0,
      seq: 1,
      type: 'tool_result',
      call_id: 'c1',
      tool: 'edit',
      path: 'src/a.js',
      is_error: false,
    }));
    assert.equal(dMid.actions.length, 1);
    assert.equal(dMid.actions[0].rule_id, 'mid-a');
    assert.equal(dMid.actions[0].prompt_position, 'turn_tail');
    const midB = dMid.records.find((r) => r.opportunity.rule_id === 'mid-b');
    assert.equal(midB.decision.status, 'suppressed');
    assert.equal(midB.decision.suppression_reason, 'turn_budget_exhausted');
    assert.equal(midB.decision.budget_slot_consumer_rule_id, 'mid-a');

    assertAllRecordsValid(engine);
  });
});

describe('Obligation lifecycle deep nuances (Guarantee 3 & One team rule)', () => {
  it('counts the Nth turn inclusively, supersedes old evidence on newer edit, and arms despite cooldown/session_limit', () => {
    const registry = createStubRegistry();
    const capabilities = createStubAdapterCapabilities();
    const pack = makePack('team', 'obl-nuance', [
      {
        id: 'mig-rule',
        when: { event: 'tool_result', role: 'build', tool: ['edit'], path: 'db/migrations/**', detector: 'edit_applied' },
        do: { tell: 'Verify rollback.' },
        expect: { detector: 'rollback_verified', within_turns: 3 },
        if_ignored: { refuse: 'Rollback verification required.' },
        limit: { per_session: 1, cooldown_turns: 5 },
      },
    ]);
    const engine = createEngine({
      packs: [pack],
      approvedTeamDigests: [pack.digest],
      registry,
      capabilities,
    });

    const rev1 = 'sha256:' + 'a'.repeat(64);
    const rev2 = 'sha256:' + 'b'.repeat(64);

    engine.evaluate(makeEvent({ turn: 0, seq: 0, type: 'start' }));

    // Edit 1 at turn 2 -> deadline turn 5 (2 + 3 inclusive)
    const e1 = engine.evaluate(makeEvent({
      turn: 2,
      seq: 1,
      type: 'tool_result',
      call_id: 'c1',
      tool: 'edit',
      path: 'db/migrations/001.sql',
      is_error: false,
      observations: { git: { diff_sha256: rev1 } },
    }));
    assert.equal(e1.actions.length, 1);

    // Pass on EXACT 3rd turn (turn 5) -> within_window!
    engine.evaluate(makeEvent({
      turn: 5,
      seq: 2,
      type: 'tool_result',
      call_id: 'c2',
      tool: 'bash',
      is_error: false,
      observations: {
        test_runs: [{ command: 'npm run db:test-rollback', passed: true, revision_sha256: rev1 }],
      },
    }));
    const rec1 = engine.getRecords().find((r) => r.record_id === e1.records[0].record_id);
    assert.equal(rec1.response.status, 'within_window');
    assert.equal(rec1.response.turns_after_delivery, 3);
    assert.equal(rec1.response.cleared_finish_gate, true);

    // Edit 2 at turn 6 -> tell suppressed by session_limit (per_session: 1),
    // BUT obligation STILL resets and old evidence (rev1) is superseded!
    const e2 = engine.evaluate(makeEvent({
      turn: 6,
      seq: 3,
      type: 'tool_result',
      call_id: 'c3',
      tool: 'edit',
      path: 'db/migrations/001.sql',
      is_error: false,
      observations: { git: { diff_sha256: rev2 } },
    }));
    assert.equal(e2.actions.length, 0);
    assert.equal(e2.records[0].decision.suppression_reason, 'session_limit');
    assert.equal(e2.records[0].opportunity.obligation_armed, true);

    // Stale test result referencing rev1 must NOT clear edit 2!
    engine.evaluate(makeEvent({
      turn: 7,
      seq: 4,
      type: 'tool_result',
      call_id: 'c4',
      tool: 'bash',
      is_error: false,
      observations: {
        test_runs: [{ command: 'npm run db:test-rollback', passed: true, revision_sha256: rev1 }],
      },
    }));

    // Finish attempt at turn 7 (before deadline turn 9!) rechecks obligations and MUST refuse!
    const fin1 = engine.evaluate(makeEvent({
      turn: 7,
      seq: 5,
      type: 'finish',
      finish_status: 'attempt',
      finish_kind: 'completion_tool',
      observations: { git: { diff_sha256: rev2 } },
    }));
    assert.equal(fin1.actions.length, 1);
    assert.equal(fin1.actions[0].action_type, 'refuse');

    // Fresh test result for rev2 on finish attempt at turn 8 clears gate on recheck!
    const fin2 = engine.evaluate(makeEvent({
      turn: 8,
      seq: 6,
      type: 'finish',
      finish_status: 'attempt',
      finish_kind: 'completion_tool',
      observations: {
        git: { diff_sha256: rev2 },
        test_runs: [{ command: 'npm run db:test-rollback', passed: true, revision_sha256: rev2 }],
      },
    }));
    assert.equal(fin2.actions.length, 0);
    const rec2 = engine.getRecords().find((r) => r.record_id === e2.records[0].record_id);
    assert.equal(rec2.response.status, 'within_window');
    assert.equal(rec2.response.cleared_finish_gate, true);

    assertAllRecordsValid(engine);
  });

  it('refuses once per distinct unresolved state, surfaces remaining gaps, and re-arms after post-review repair edit', () => {
    const registry = createStubRegistry();
    const capabilities = createStubAdapterCapabilities({
      budgets: {
        retries: {
          max_finish_refusals_per_session: 5,
          max_refusals_per_unresolved_state: 1,
          max_review_passes_per_session: 1,
          max_review_depth: 1,
        },
      },
    });
    const universal = loadFixture('pack.universal.valid.json');
    const team = loadFixture('pack.team.valid.json');

    const engine = createEngine({
      packs: [universal, team],
      approvedTeamDigests: [team.digest],
      registry,
      capabilities,
    });

    const diff1 = 'sha256:' + '1'.repeat(64);
    const diff2 = 'sha256:' + '2'.repeat(64);

    engine.evaluate(makeEvent({ turn: 0, seq: 0, type: 'start', observations: { facts: { facts: 'ok' } } }));

    // Edit migration -> arms obligation
    engine.evaluate(makeEvent({
      turn: 1,
      seq: 1,
      type: 'tool_result',
      call_id: 'c1',
      tool: 'edit',
      path: 'db/migrations/001.sql',
      is_error: false,
      observations: { git: { diff_sha256: diff1, changed_files: ['db/migrations/001.sql'] } },
    }));

    // 1st finish attempt in state diff1 -> refuses once
    const f1 = engine.evaluate(makeEvent({
      turn: 2,
      seq: 2,
      type: 'finish',
      finish_status: 'attempt',
      finish_kind: 'completion_tool',
      observations: { git: { diff_sha256: diff1, changed_files: ['db/migrations/001.sql'] }, facts: { review_brief: 'brief' } },
    }));
    assert.equal(f1.actions.length, 1);
    assert.equal(f1.actions[0].action_type, 'refuse');

    // 2nd finish attempt in EXACT SAME unresolved state diff1 -> suppressed by retry_limit_exhausted, surfaces remaining_gaps!
    const f2 = engine.evaluate(makeEvent({
      turn: 3,
      seq: 3,
      type: 'finish',
      finish_status: 'attempt',
      finish_kind: 'completion_tool',
      observations: { git: { diff_sha256: diff1, changed_files: ['db/migrations/001.sql'] }, facts: { review_brief: 'brief' } },
    }));
    assert.equal(f2.actions.length, 0);
    assert.equal(f2.records.find((r) => r.opportunity.rule_id === 'migration-needs-rollback').decision.suppression_reason, 'retry_limit_exhausted');
    assert.equal(f2.remaining_gaps.length, 1);
    assert.equal(f2.remaining_gaps[0].rule_id, 'migration-needs-rollback');

    // Now verify diff1 -> finish launches fresh-self-review!
    engine.evaluate(makeEvent({
      turn: 4,
      seq: 4,
      type: 'tool_result',
      call_id: 'c2',
      tool: 'bash',
      is_error: false,
      observations: { test_runs: [{ command: 'npm run db:test-rollback', passed: true, revision_sha256: diff1 }] },
    }));
    const f3 = engine.evaluate(makeEvent({
      turn: 5,
      seq: 5,
      type: 'finish',
      finish_status: 'attempt',
      finish_kind: 'completion_tool',
      observations: { git: { diff_sha256: diff1 }, facts: { review_brief: 'Review diff1.' } },
    }));
    assert.equal(f3.actions.length, 1);
    assert.equal(f3.actions[0].action_type, 'review');

    // Review returns needs-fix
    engine.evaluate(makeEvent({
      phase: 'review-1',
      role: 'review',
      turn: 6,
      seq: 6,
      type: 'finish',
      finish_status: 'attempt',
      finish_kind: 'review_verdict',
      verdict: 'needs-fix',
      review_result: {
        reviewer_session_id: 'rev-1',
        verdict: 'needs-fix',
        findings: [{ severity: 'blocking', summary: 'Add DROP TABLE IF EXISTS' }],
      },
    }));

    // Post-review repair edits migration file (diff2) -> re-arms obligation even inside default cooldown!
    const repEdit = engine.evaluate(makeEvent({
      phase: 'repair-1',
      role: 'build',
      turn: 7,
      seq: 7,
      type: 'tool_result',
      call_id: 'c3',
      tool: 'edit',
      path: 'db/migrations/001.sql',
      is_error: false,
      observations: { git: { diff_sha256: diff2, changed_files: ['db/migrations/001.sql'] } },
    }));
    assert.equal(repEdit.records.find((r) => r.opportunity.rule_id === 'migration-needs-rollback').opportunity.obligation_armed, true);

    // Finish attempt after repair edit WITHOUT re-verifying -> distinct unresolved state (diff2), refuses!
    const f4 = engine.evaluate(makeEvent({
      phase: 'repair-1',
      role: 'build',
      turn: 8,
      seq: 8,
      type: 'finish',
      finish_status: 'attempt',
      finish_kind: 'completion_tool',
      observations: { git: { diff_sha256: diff2, changed_files: ['db/migrations/001.sql'] } },
    }));
    assert.equal(f4.actions.length, 1);
    assert.equal(f4.actions[0].action_type, 'refuse');
    assert.equal(f4.actions[0].rule_id, 'migration-needs-rollback');

    assertAllRecordsValid(engine);
  });

  it('supports expect.command obligations and rejects failed/non-zero commands', () => {
    const registry = createStubRegistry();
    const capabilities = createStubAdapterCapabilities();
    const pack = makePack('universal', 'cmd-expect', [
      {
        id: 'run-tests-after-edit',
        when: { event: 'tool_result', role: 'build', tool: ['edit'], detector: 'edit_applied' },
        do: { tell: 'Run npm test.' },
        expect: { command: 'npm test*', within_turns: 4 },
        if_ignored: { refuse: 'Run npm test before finishing.' },
      },
    ]);
    const engine = createEngine({ packs: [pack], registry, capabilities });
    engine.evaluate(makeEvent({ turn: 0, seq: 0, type: 'start' }));
    const e1 = engine.evaluate(makeEvent({ turn: 1, seq: 1, type: 'tool_result', call_id: 'c1', tool: 'edit', path: 'a.js', is_error: false }));

    // Failing npm test (exit_code 1) must NOT clear obligation
    engine.evaluate(makeEvent({ turn: 2, seq: 2, type: 'tool_result', call_id: 'c2', tool: 'bash', command: 'npm test', is_error: true, exit_code: 1 }));
    assert.equal(engine.getOpenObligations('sess-test-1').length, 1);

    // Nor can a command whose result the adapter could not read, even with exit code 0
    engine.evaluate(makeEvent({
      turn: 2, seq: 3, type: 'tool_result', call_id: 'c3', tool: 'bash', command: 'npm test; if ($?) { exit 0 }', is_error: false, exit_code: 0,
      observations: { facts: { command_unreadable: true } },
    }));
    assert.equal(engine.getOpenObligations('sess-test-1').length, 1);

    // Passing npm test (exit_code 0) clears obligation within window
    engine.evaluate(makeEvent({ turn: 3, seq: 4, type: 'tool_result', call_id: 'c4', tool: 'bash', command: 'npm test -- --grep core', is_error: false, exit_code: 0 }));
    assert.equal(engine.getOpenObligations('sess-test-1').length, 0);
    const rec = assertAllRecordsValid(engine).find((r) => r.record_id === e1.records[0].record_id);
    assert.equal(rec.response.status, 'within_window');
    assert.equal(rec.response.cleared_finish_gate, true);
  });
});

// Run one case with node --test --test-name-pattern='<case name>' test/core-engine.test.mjs
describe('Evidence and finish decisions across events', () => {
  const revision = 'sha256:' + 'a'.repeat(64);
  const other = 'sha256:' + 'b'.repeat(64);
  const check = {
    id: 'check-edit',
    when: { event: 'tool_result', tool: ['edit'] },
    do: { tell: 'Run tests.' },
    expect: { command: 'npm test' },
    if_ignored: { refuse: 'Missing test result.' },
  };
  const review = {
    id: 'review-edit',
    when: { event: 'finish', role: 'build', detector: 'diff_not_reviewed' },
    do: { review: 'Review changes.' },
    expect: { detector: 'findings_resolved' },
    if_ignored: { refuse: 'Review incomplete.' },
  };
  function create(rules = [check], options = {}) {
    return createEngine({
      packs: [makePack('universal', 'checks', rules)],
      registry: createStubRegistry(),
      capabilities: createStubAdapterCapabilities(),
      ...options,
    });
  }
  function result(seq, fields = {}) {
    return makeEvent({
      type: 'tool_result', turn: seq, seq, call_id: `call-${seq}`, tool: 'bash', is_error: false, ...fields,
    });
  }
  function edit(seq = 1, diff = revision) {
    return result(seq, { tool: 'edit', path: 'lib.js', observations: { git: { diff_sha256: diff } } });
  }
  function finish(seq, fields = {}) {
    return makeEvent({
      type: 'finish', finish_status: 'attempt', turn: seq, seq,
      observations: { git: { diff_sha256: revision } }, ...fields,
    });
  }

  it('requires the latest matching command result to pass for the current revision', () => {
    const engine = create();
    const pass = { command: 'npm test', passed: true, revision_sha256: revision };
    const fail = { ...pass, passed: false, exit_code: 1 };
    engine.evaluate(edit());
    engine.evaluate(result(2, { observations: { test_runs: [{ ...pass, revision_sha256: other }] } }));
    engine.evaluate(result(3, { observations: { test_runs: [{ ...pass, failed_cases: ['unit'] }] } }));
    const blocked = engine.evaluate(finish(4, { observations: { test_runs: [pass, fail] } }));
    assert.equal(blocked.actions[0]?.action_type, 'refuse');
    engine.evaluate(edit(5, other));
    engine.evaluate(result(6, { command: 'npm test', exit_code: 0, observations: { test_runs: [pass] } }));
    assert.equal(engine.getOpenObligations('sess-test-1').length, 1);
    const fresh = { ...pass, revision_sha256: other };
    const verified = engine.evaluate(finish(7, { observations: { test_runs: [fail, fresh] } }));
    assert.deepEqual(verified.actions, []);
    assert.equal(engine.getRecords().find((r) => r.opportunity.seq === 5).response.status, 'within_window');
  });

  // node --test --test-name-pattern='saves a record again' test/core-engine.test.mjs
  it('saves a record again only when it changes', () => {
    const saved = [];
    const recordSink = { ...createMemoryRecordSink(), write: (record) => { saved.push(record); } };
    const registry = createRegistry({
      detectors: [{
        name: 'returns_unknown', description: 'Cannot tell.', events: ['tool_result'], supportsExpect: true,
        run: () => ({ matched: false, unknown: true }),
      }],
    });
    const engine = create([{ ...check, expect: { detector: 'returns_unknown' } }], { recordSink, registry });
    engine.evaluate(edit());
    engine.evaluate(result(2));
    assert.equal(saved.at(-1).response.status, 'unknown');
    const count = saved.length;
    engine.evaluate(result(3));
    engine.evaluate(result(4));
    assert.equal(saved.length, count);
  });

  it('keeps an expected command open while its result is unknown', () => {
    const engine = create();
    engine.evaluate(edit());
    const unknown = { command: 'npm test', passed: null, exit_code: 0, revision_sha256: revision };
    engine.evaluate(result(2, { command: 'npm test', exit_code: 0, observations: { test_runs: [unknown] } }));
    assert.equal(engine.getOpenObligations('sess-test-1').length, 1);
  });

  // node --test --test-name-pattern='expected command succeeded' test/core-engine.test.mjs
  it('accepts only an exit code that shows the expected command succeeded', () => {
    const engine = create([{ ...check, expect: { command: 'npm test*' } }]);
    engine.evaluate(edit());
    engine.evaluate(result(2, { command: 'npm test || true', exit_code: 0 }));
    // OpenCode reports a command stopped at its time limit without an exit code or an error.
    engine.evaluate(result(3, { command: 'npm test', exit_code: null }));
    assert.equal(engine.evaluate(finish(4)).actions[0]?.action_type, 'refuse');
    engine.evaluate(result(5, { command: 'npm test', exit_code: 0 }));
    assert.deepEqual(engine.getOpenObligations('sess-test-1'), []);
  });

  it('preserves interrupted evidence and releases the gate after a clean rerun', () => {
    const engine = create();
    engine.evaluate(edit());
    const missing = ['a', 'b', 'c', 'd'].map((c) => c.repeat(256));
    engine.evaluate(result(2, { command: 'npm test', observations: { missing_observations: missing } }));
    assert.equal(engine.evaluate(finish(3)).actions[0]?.action_type, 'refuse');
    engine.evaluate(result(4, { command: 'npm test', exit_code: 0 }));
    assert.deepEqual(engine.getOpenObligations('sess-test-1'), []);
    const [interrupted, retry] = assertAllRecordsValid(engine);
    assert.equal(interrupted.response.status, 'unknown');
    assert.equal(interrupted.response.cleared_finish_gate, false);
    assert.deepEqual(interrupted.trace.incomplete_reasons, ['missing_observations']);
    assert.equal(retry.response.cleared_finish_gate, true);
  });

  it('retains timed-out checks and retires active and silent obligations at accepted finish', () => {
    const engine = create([check], { silentObserverRules: [check] });
    engine.evaluate(edit());
    engine.evaluate(result(2, { command: 'npm test', timed_out: true }));
    engine.evaluate(finish(3, { finish_status: 'accepted' }));
    assert.deepEqual(engine.getOpenObligations('sess-test-1'), []);
    const completed = assertAllRecordsValid(engine);
    assert.equal(completed.length, 2);
    for (const rec of completed) {
      assert.equal(rec.response.status, 'incomplete');
      assert.deepEqual(rec.trace.incomplete_reasons, ['timeout']);
    }
    engine.evaluate(result(4, { command: 'npm test', exit_code: 0 }));
    assert.deepEqual(engine.getRecords(), completed);
    assert.deepEqual(engine.evaluate(finish(5)).records, []);
  });

  it('keeps builder checks open for repair after an isolated review times out', () => {
    const reminder = { id: check.id, when: check.when, do: check.do, expect: check.expect };
    const engine = create([reminder, review], { silentObserverRules: [reminder] });
    engine.evaluate(edit());
    assert.equal(engine.evaluate(finish(2)).actions[0].action_type, 'review');
    engine.evaluate(finish(3, {
      role: 'review', phase: 'review-1', finish_status: 'timeout', finish_kind: 'review_verdict',
      review_result: { reviewer_session_id: 'rev-1', verdict: 'timeout', findings: [] },
    }));
    assert.deepEqual(engine.getOpenObligations('sess-test-1').map((o) => o.rule_id), [check.id]);
    engine.evaluate(result(4, { phase: 'repair', command: 'npm test', exit_code: 0 }));
    const [active, observer, verdict] = assertAllRecordsValid(engine);
    assert.equal(active.response.status, 'within_window');
    assert.equal(observer.response.status, 'within_window');
    assert.equal(verdict.response.status, 'incomplete');
    assert.deepEqual(verdict.trace.incomplete_reasons, ['timeout']);
  });

  it('does not infer a successful command from a replay gap', () => {
    const engine = create([check], { mode: 'replay' });
    engine.evaluate(edit());
    engine.evaluate(result(2, { command: 'npm test', exit_code: null, incomplete_reason: 'Missing exit status' }));
    const [record] = assertAllRecordsValid(engine);
    assert.equal(record.response.status, 'unmeasured');
    assert.deepEqual(record.trace.incomplete_reasons, ['replay_gap']);
    assert.equal(engine.evaluate(finish(3)).proposed_actions[0].action_type, 'refuse');
  });

  it('records the full delivery error even when its response summary needs truncation', () => {
    const engine = create([review]);
    const { record_id, rule_id } = engine.evaluate(finish(1)).actions[0];
    const failure_reason = 'x'.repeat(1000);
    engine.reportDelivery([{ record_id, rule_id, failure_reason, status: 'failed', injected_bytes: 0 }]);
    const [record] = assertAllRecordsValid(engine);
    assert.equal(record.delivery.failure_reason, failure_reason);
    assert.equal(record.response.status, 'unknown');
    assert.ok(record.response.detail.length <= 1000);
  });

  it('enforces zero parent limits before usage arrives and charges repeated verdicts once', () => {
    const budget = (parent_task_limits) => createStubAdapterCapabilities({ budgets: { parent_task_limits } });
    for (const [limit, reason] of [['max_spend_usd', 'cost_budget_exhausted'], ['max_elapsed_ms', 'time_budget_exhausted']]) {
      const engine = create([review], { capabilities: budget({ [limit]: 0 }) });
      const decision = engine.evaluate(finish(1));
      assert.deepEqual(decision.actions, []);
      assert.equal(decision.records[0].decision.suppression_reason, reason);
    }
    const engine = create([check], { capabilities: budget({ max_spend_usd: 0.3 }) });
    const review_result = {
      reviewer_session_id: 'review-1', verdict: 'pass', findings: [], usage: { spend_usd: 0.2, elapsed_ms: 50 },
    };
    engine.evaluate(finish(1, { role: 'review', finish_kind: 'review_verdict', review_result }));
    engine.evaluate(edit(2));
    const decision = engine.evaluate(finish(3, { review_result }));
    assert.equal(decision.actions[0]?.action_type, 'refuse');
    assert.equal(decision.records[0].cost.total.spend_usd, 0.2);
    assert.equal(decision.records[0].cost.total.elapsed_ms, 50);
    const second = engine.evaluate(finish(4, { review_result: { ...review_result, reviewer_session_id: 'review-2' } }));
    assert.equal(second.remaining_gaps[0].reason, 'cost_budget_exhausted');
  });

  // node --test --test-name-pattern='withholds a review' test/core-engine.test.mjs
  it('withholds a review for unresolved checks unless every one opts out with blocks_review: false', () => {
    const optional = {
      ...check, id: 'read-diff', if_ignored: { refuse: 'Read the diff.', blocks_review: false },
    };
    for (const [rules, expected] of [
      [[optional], 'review'],
      [[check], undefined],
      [[optional, check], undefined],
    ]) {
      const engine = create([...rules, review]);
      engine.evaluate(edit());
      assert.equal(engine.evaluate(finish(2)).actions[0].action_type, 'refuse');
      const second = engine.evaluate(finish(3));
      assert.equal(second.actions[0]?.action_type, expected, rules.map((r) => r.id).join());
      assert.deepEqual(second.remaining_gaps.map((gap) => gap.rule_id).sort(), rules.map((r) => r.id).sort());
    }
  });

  it('persists terminal review usage and computes cache share from all prompt tokens', () => {
    const recordSink = createMemoryRecordSink();
    const engine = create([review], { recordSink, silentObserverRules: [review] });
    const usage = { input_tokens: 100, cache_read_tokens: 60, cache_write_tokens: 40, spend_usd: 0.10 };
    const first = engine.evaluate(finish(1, { usage }));
    assert.equal(first.records[0].cost.total.cache_hit_share, 0.3);
    engine.evaluate(finish(2, {
      finish_status: 'accepted',
      observations: { elapsed_ms: 250 },
      review_result: {
        reviewer_session_id: 'review-1', verdict: 'pass', findings: [],
        usage: { input_tokens: 0, cache_read_tokens: 50, cache_write_tokens: 0, spend_usd: 0.05 },
      },
    }));
    const records = assertAllRecordsValid(engine);
    assert.deepEqual(recordSink.readAll(), records);
    assert.deepEqual(engine.getObserverRecords(), records.filter((rec) => rec.mode === 'silent'));
    for (const rec of records) {
      assert.equal(rec.cost.total.cache_hit_share, 0.44);
      assert.equal(rec.cost.total.spend_usd, 0.15);
      assert.equal(rec.cost.total.elapsed_ms, 250);
      assert.equal(rec.cost.total.output_tokens, null);
      assert.deepEqual(rec.cost.direct, first.records[0].cost.direct);
    }
  });

  // node --test --test-name-pattern='measured spend' test/core-engine.test.mjs
  it('enforces measured spend against the budget when another turn has unknown cost', () => {
    const capabilities = createStubAdapterCapabilities({ budgets: { parent_task_limits: { max_spend_usd: 0.1 } } });
    const engine = create([review], { capabilities });
    engine.evaluate({ ...edit(), usage: { spend_usd: null } });
    const decision = engine.evaluate(finish(2, { usage: { spend_usd: 0.1 } }));
    assert.equal(decision.records[0].decision.suppression_reason, 'cost_budget_exhausted');
    assert.equal(decision.records[0].cost.total.spend_usd, undefined);
  });

  it('keeps partial token counts unknown across later complete reports', () => {
    const engine = create();
    engine.evaluate({ ...edit(), usage: { input_tokens: 4, cache_read_tokens: 3 } });
    engine.evaluate(finish(2, {
      finish_status: 'accepted', usage: { input_tokens: 5, cache_read_tokens: 4, cache_write_tokens: 2 },
    }));
    const { total } = engine.getRecords()[0].cost;
    assert.equal(total.cache_read_tokens, 7);
    assert.equal(total.cache_write_tokens, null);
    assert.equal(total.cache_hit_share, null);
  });

  it('allows a review retry after failed delivery and remembers the revision on verdict', () => {
    const registry = createStubRegistry();
    registry.registerDetector({
      name: 'needs_review',
      events: ['finish'],
      run: (event, state) => event.observations.git.diff_sha256 !== state.lastReviewDiffSha256,
    });
    const capabilities = createStubAdapterCapabilities({ budgets: { retries: { max_review_passes_per_session: 3 } } });
    const when = { ...review.when, detector: 'needs_review' };
    const engine = create([{ ...review, when }], { registry, capabilities });
    const { record_id, rule_id } = engine.evaluate(finish(1)).actions[0];
    engine.reportDelivery([{ record_id, rule_id, status: 'failed', injected_bytes: 0, failure_reason: 'Launch failed' }]);
    assert.equal(engine.evaluate(finish(2)).actions[0]?.action_type, 'review');
    engine.evaluate(finish(3, {
      role: 'review', finish_kind: 'review_verdict', observations: {},
      review_result: { reviewer_session_id: 'review-1', verdict: 'pass', findings: [] },
    }));
    assert.deepEqual(engine.evaluate(finish(4)).actions, []);
    const changed = engine.evaluate(finish(5, { observations: { git: { diff_sha256: other } } }));
    assert.equal(changed.actions[0]?.action_type, 'review');
  });

  it('escalates a silent review only on a later attempt and skips disabled observers', () => {
    const silentObserverRules = [review, { ...review, id: 'disabled-review', enabled: false }];
    const engine = create([], { silentObserverRules });
    const first = engine.evaluate(finish(1));
    assert.deepEqual(first.records.map((r) => r.opportunity.action_type), ['review']);
    const next = engine.evaluate(finish(2));
    assert.deepEqual(next.actions, []);
    assert.deepEqual(next.records.map((r) => r.opportunity.action_type), ['refuse']);
    assert.equal(next.records[0].opportunity.obligation_id, first.records[0].opportunity.obligation_id);
    assert.throws(() => create([], { silentObserverRules: [review, review] }), /duplicate silent observer/i);
  });

  it('rejects invalid observer metadata before an active decision can be affected', () => {
    const silentObserverRules = [{ rule: check, pack_id: 'bad id' }];
    assert.throws(() => create([check], { silentObserverRules }), /pack_id/);
  });

  it('gives finish detectors immutable evidence from after the latest edit', () => {
    const registry = createStubRegistry();
    registry.registerDetector({
      name: 'verified_in_history',
      events: ['finish'],
      run: (_, state) => state.history.some((ev) => ev.observations.test_runs?.some((run) => {
        assert.ok(Object.isFrozen(run));
        assert.notEqual(run.revision_sha256, revision, 'superseded run reached the detector');
        return ev.observations.facts?.verified && run.passed && run.revision_sha256 === state.currentDiffSha256;
      })),
    });
    const engine = create([{ ...check, expect: { detector: 'verified_in_history' } }], { registry });
    const pass = { command: 'npm test', passed: true, revision_sha256: other };
    const evidence = { facts: { verified: true }, test_runs: [pass] };
    engine.evaluate(result(1, { observations: evidence }));
    engine.evaluate(edit(2));
    engine.evaluate(edit(3, other));
    engine.evaluate(result(4, { observations: { test_runs: [{ ...pass, revision_sha256: revision }] } }));
    engine.evaluate(result(5, { timed_out: true, observations: evidence }));
    const blocked = engine.evaluate(finish(6, { observations: {} }));
    assert.equal(blocked.actions[0]?.action_type, 'refuse');
    engine.evaluate(result(7, { observations: evidence }));
    pass.passed = false;
    engine.evaluate(finish(8, { observations: {} }));
    assert.deepEqual(engine.getOpenObligations('sess-test-1'), []);
    assert.equal(engine.getRecords().find((r) => r.opportunity.seq === 3).response.status, 'within_window');
  });

  it('keeps detector streaks local to the phase and open obligations local to the observer', () => {
    const registry = createStubRegistry();
    registry.registerDetector({
      name: 'pending_streak',
      events: ['tool_result'],
      run: (_, state) => state.singleCallStreak >= 2 && state.openObligations.includes('check-edit'),
    });
    const streak = {
      id: 'streak', when: { event: 'tool_result', detector: 'pending_streak' },
      do: { tell: 'Check pending.' }, limit: { cooldown_turns: 0 },
    };
    const engine = create([check, streak], { registry, silentObserverRules: [streak] });
    engine.evaluate(edit());
    const read = (seq) => result(seq, { phase: 'repair', tool: 'read' });
    assert.deepEqual(engine.evaluate(read(2)).records, []);
    assert.deepEqual(engine.evaluate(read(3)).records.map((r) => r.mode), ['active']);
    engine.evaluate(result(4, { phase: 'repair', command: 'npm test', exit_code: 0 }));
    assert.deepEqual(engine.evaluate(read(5)).records, []);
  });

  it('keeps the refusal limit when later attempts omit unchanged Git metadata', () => {
    const engine = create();
    engine.evaluate(edit());
    const git = { head_sha: '1234567', changed_files: ['lib.js', 'test.js'], diff_sha256: revision };
    assert.equal(engine.evaluate(finish(2, { observations: { git } })).actions[0].action_type, 'refuse');
    const retry = engine.evaluate(finish(3, { observations: {} }));
    assert.deepEqual(retry.actions, []);
    assert.equal(retry.remaining_gaps[0].reason, 'retry_limit_exhausted');
    const changed = engine.evaluate(finish(4, { observations: { git: { ...git, diff_sha256: other } } }));
    assert.equal(changed.actions[0].action_type, 'refuse');
  });
});

describe('Safety bounds, retry ceilings, recursive-review guard, parent task limits, and chat role gating', () => {
  it('never lets a zero message cap bypass refusals or prevent obligation arming', () => {
    const registry = createStubRegistry();
    const capabilities = createStubAdapterCapabilities({
      budgets: {
        mid_session: { max_messages_per_turn: 0, max_bytes_per_turn: 0 },
      },
    });
    const universal = loadFixture('pack.universal.valid.json');
    const team = loadFixture('pack.team.valid.json');
    const engine = createEngine({
      packs: [universal, team],
      approvedTeamDigests: [team.digest],
      registry,
      capabilities,
    });
    engine.evaluate(makeEvent({ turn: 0, seq: 0, type: 'start', observations: { facts: { facts: 'ok' } } }));

    // Tool refusal still fires despite max_messages_per_turn: 0
    const blocked = engine.evaluate(makeEvent({ turn: 1, seq: 1, type: 'tool_call', call_id: 'c1', tool: 'find', path: '/' }));
    assert.equal(blocked.actions.length, 1);
    assert.equal(blocked.actions[0].action_type, 'refuse');

    // Tell is suppressed, obligation still arms, finish refusal still fires
    const edit = engine.evaluate(makeEvent({ turn: 2, seq: 2, type: 'tool_result', call_id: 'c2', tool: 'edit', path: 'db/migrations/001.sql', is_error: false }));
    assert.equal(edit.actions.length, 0);
    assert.equal(edit.records[0].decision.suppression_reason, 'turn_budget_exhausted');
    assert.equal(edit.records[0].opportunity.obligation_armed, true);

    const fin = engine.evaluate(makeEvent({ turn: 3, seq: 3, type: 'finish', finish_status: 'attempt', finish_kind: 'completion_tool' }));
    assert.equal(fin.actions.length, 1);
    assert.equal(fin.actions[0].action_type, 'refuse');

    assertAllRecordsValid(engine);
  });

  it('enforces max_tool_refusals_per_session, recursive-review prevention (max_review_depth), and parent task spend/time limits', () => {
    const registry = createStubRegistry();
    const universal = loadFixture('pack.universal.valid.json');

    // 1. max_tool_refusals_per_session = 1
    const capTool = createStubAdapterCapabilities({
      budgets: { retries: { max_tool_refusals_per_session: 1 } },
    });
    const engTool = createEngine({ packs: [universal], registry, capabilities: capTool });
    engTool.evaluate(makeEvent({ turn: 0, seq: 0, type: 'start', observations: { facts: { facts: 'ok' } } }));
    const b1 = engTool.evaluate(makeEvent({ turn: 1, seq: 1, type: 'tool_call', call_id: 'c1', tool: 'find', path: '/' }));
    const b2 = engTool.evaluate(makeEvent({ turn: 2, seq: 2, type: 'tool_call', call_id: 'c2', tool: 'find', path: '/' }));
    assert.equal(b1.actions.length, 1);
    assert.equal(b2.actions.length, 0);
    assert.equal(b2.records[0].decision.suppression_reason, 'retry_limit_exhausted');
    assertAllRecordsValid(engTool);

    // 2. Recursive review prevention: start.review_depth === max_review_depth (1) -> conflict_recursive_review
    const capRev = createStubAdapterCapabilities({
      budgets: { retries: { max_review_depth: 1, max_review_passes_per_session: 2 } },
    });
    const engRev = createEngine({ packs: [universal], registry, capabilities: capRev });
    engRev.evaluate(makeEvent({
      turn: 0,
      seq: 0,
      type: 'start',
      start: { review_depth: 1, parent_session_id: 'parent-sess' },
      observations: { facts: { facts: 'ok' } },
    }));
    const revAttempt = engRev.evaluate(makeEvent({
      turn: 1,
      seq: 1,
      type: 'finish',
      finish_status: 'attempt',
      finish_kind: 'completion_tool',
      observations: { git: { diff_sha256: 'sha256:' + '9'.repeat(64) }, facts: { review_brief: 'brief' } },
    }));
    assert.equal(revAttempt.actions.length, 0);
    assert.equal(revAttempt.records[0].decision.suppression_reason, 'conflict_recursive_review');
    assertAllRecordsValid(engRev);

    // 2b. max_review_passes_per_session = 1 blocks 2nd review pass with retry_limit_exhausted
    const capRevPass = createStubAdapterCapabilities({
      budgets: { retries: { max_review_depth: 1, max_review_passes_per_session: 1 } },
    });
    const revPack = makePack('universal', 'multi-review', [
      {
        id: 'self-rev',
        when: { event: 'finish', role: 'build', detector: 'diff_not_reviewed' },
        do: { review: '{review_brief}' },
      },
    ]);
    const engRevPass = createEngine({ packs: [revPack], registry, capabilities: capRevPass });
    engRevPass.evaluate(makeEvent({ turn: 0, seq: 0, type: 'start' }));
    const rp1 = engRevPass.evaluate(makeEvent({
      turn: 1,
      seq: 1,
      type: 'finish',
      finish_status: 'attempt',
      finish_kind: 'completion_tool',
      observations: { git: { diff_sha256: 'sha256:' + 'a'.repeat(64) }, facts: { review_brief: 'r1' } },
    }));
    const rp2 = engRevPass.evaluate(makeEvent({
      turn: 2,
      seq: 2,
      type: 'finish',
      finish_status: 'attempt',
      finish_kind: 'completion_tool',
      observations: { git: { diff_sha256: 'sha256:' + 'b'.repeat(64) }, facts: { review_brief: 'r2' } },
    }));
    assert.equal(rp1.actions.length, 1);
    assert.equal(rp2.actions.length, 0);
    assert.equal(rp2.records[0].decision.suppression_reason, 'retry_limit_exhausted');
    assertAllRecordsValid(engRevPass);

    // 2c. max_finish_refusals_per_session = 2 caps total finish refusals even across 3 distinct states
    const capFinMax = createStubAdapterCapabilities({
      budgets: { retries: { max_finish_refusals_per_session: 2, max_refusals_per_unresolved_state: 1 } },
    });
    const team = loadFixture('pack.team.valid.json');
    const engFinMax = createEngine({
      packs: [team],
      approvedTeamDigests: [team.digest],
      registry,
      capabilities: capFinMax,
    });
    engFinMax.evaluate(makeEvent({ turn: 0, seq: 0, type: 'start' }));
    engFinMax.evaluate(makeEvent({ turn: 1, seq: 1, type: 'tool_result', call_id: 'c1', tool: 'edit', path: 'db/migrations/001.sql', is_error: false, observations: { git: { diff_sha256: 'sha256:' + '1'.repeat(64) } } }));
    const fm1 = engFinMax.evaluate(makeEvent({ turn: 2, seq: 2, type: 'finish', finish_status: 'attempt', finish_kind: 'completion_tool', observations: { git: { diff_sha256: 'sha256:' + '1'.repeat(64) } } }));
    engFinMax.evaluate(makeEvent({ turn: 3, seq: 3, type: 'tool_result', call_id: 'c2', tool: 'edit', path: 'db/migrations/001.sql', is_error: false, observations: { git: { diff_sha256: 'sha256:' + '2'.repeat(64) } } }));
    const fm2 = engFinMax.evaluate(makeEvent({ turn: 4, seq: 4, type: 'finish', finish_status: 'attempt', finish_kind: 'completion_tool', observations: { git: { diff_sha256: 'sha256:' + '2'.repeat(64) } } }));
    engFinMax.evaluate(makeEvent({ turn: 5, seq: 5, type: 'tool_result', call_id: 'c3', tool: 'edit', path: 'db/migrations/001.sql', is_error: false, observations: { git: { diff_sha256: 'sha256:' + '3'.repeat(64) } } }));
    const fm3 = engFinMax.evaluate(makeEvent({ turn: 6, seq: 6, type: 'finish', finish_status: 'attempt', finish_kind: 'completion_tool', observations: { git: { diff_sha256: 'sha256:' + '3'.repeat(64) } } }));
    assert.equal(fm1.actions.length, 1);
    assert.equal(fm2.actions.length, 1);
    assert.equal(fm3.actions.length, 0);
    assert.equal(fm3.records[0].decision.suppression_reason, 'retry_limit_exhausted');
    assert.equal(fm3.remaining_gaps.length, 1);
    assertAllRecordsValid(engFinMax);

    // 3. Parent task spend limit (`cost_budget_exhausted`) and time limit (`time_budget_exhausted`)
    const capCost = createStubAdapterCapabilities({
      budgets: {
        parent_task_limits: { max_spend_usd: 0.01, max_elapsed_ms: null, charge_reviews_and_retries: true },
      },
    });
    const engCost = createEngine({ packs: [universal], registry, capabilities: capCost });
    engCost.evaluate(makeEvent({ turn: 0, seq: 0, type: 'start', observations: { facts: { facts: 'ok' } } }));
    engCost.evaluate(makeEvent({
      turn: 1,
      seq: 1,
      type: 'tool_result',
      call_id: 'c1',
      tool: 'read',
      is_error: false,
      usage: { input_tokens: 10000, output_tokens: 500, spend_usd: 0.012 },
    }));
    const costFin = engCost.evaluate(makeEvent({
      turn: 2,
      seq: 2,
      type: 'finish',
      finish_status: 'attempt',
      finish_kind: 'completion_tool',
      observations: { git: { diff_sha256: 'sha256:' + '8'.repeat(64) }, facts: { review_brief: 'brief' } },
    }));
    assert.equal(costFin.actions.length, 0);
    assert.equal(costFin.records[0].decision.suppression_reason, 'cost_budget_exhausted');
    assertAllRecordsValid(engCost);

    const capTime = createStubAdapterCapabilities({
      budgets: {
        parent_task_limits: { max_spend_usd: null, max_elapsed_ms: 30000, charge_reviews_and_retries: true },
      },
    });
    const engTime = createEngine({ packs: [universal], registry, capabilities: capTime });
    engTime.evaluate(makeEvent({ turn: 0, seq: 0, type: 'start', observations: { elapsed_ms: 0, facts: { facts: 'ok' } } }));
    const timeFin = engTime.evaluate(makeEvent({
      turn: 2,
      seq: 1,
      type: 'finish',
      finish_status: 'attempt',
      finish_kind: 'completion_tool',
      observations: { elapsed_ms: 31000, git: { diff_sha256: 'sha256:' + '7'.repeat(64) }, facts: { review_brief: 'brief' } },
    }));
    assert.equal(timeFin.actions.length, 0);
    assert.equal(timeFin.records[0].decision.suppression_reason, 'time_budget_exhausted');
    assertAllRecordsValid(engTime);
  });

  it('gates ordinary chat replies cleanly unless an active obligation is open', () => {
    const registry = createStubRegistry();
    const capabilities = createStubAdapterCapabilities();
    const pack = makePack('universal', 'chat-gating', [
      {
        id: 'generic-finish-gate',
        when: { event: 'finish', detector: 'always' }, // no role restriction
        do: { refuse: 'Generic finish check failed.' },
      },
      {
        id: 'chat-edit-obl',
        when: { event: 'tool_result', role: ['chat', 'build'], tool: ['edit'], path: 'db/migrations/**', detector: 'edit_applied' },
        do: { tell: 'Verify rollback.' },
        expect: { detector: 'rollback_verified', within_turns: 5 },
        if_ignored: { refuse: 'Rollback check still open.' },
      },
    ]);
    const engine = createEngine({ packs: [pack], registry, capabilities });
    engine.evaluate(makeEvent({ session_id: 'sess-chat', phase: 'chat', role: 'chat', turn: 0, seq: 0, type: 'start' }));

    // Ordinary chat reply with NO open obligation -> does NOT run generic finish gate!
    const chatReply1 = engine.evaluate(makeEvent({
      session_id: 'sess-chat',
      phase: 'chat',
      role: 'chat',
      turn: 1,
      seq: 1,
      type: 'finish',
      finish_status: 'attempt',
      finish_kind: 'reply',
    }));
    assert.equal(chatReply1.actions.length, 0);

    // Now edit a migration during chat -> arms obligation
    engine.evaluate(makeEvent({
      session_id: 'sess-chat',
      phase: 'chat',
      role: 'chat',
      turn: 2,
      seq: 2,
      type: 'tool_result',
      call_id: 'c1',
      tool: 'edit',
      path: 'db/migrations/001.sql',
      is_error: false,
    }));

    // Ordinary chat reply WITH open obligation -> runs ONLY the open obligation refusal (not generic build finish gate)!
    const chatReply2 = engine.evaluate(makeEvent({
      session_id: 'sess-chat',
      phase: 'chat',
      role: 'chat',
      turn: 3,
      seq: 3,
      type: 'finish',
      finish_status: 'attempt',
      finish_kind: 'reply',
    }));
    assert.equal(chatReply2.actions.length, 1);
    assert.equal(chatReply2.actions[0].rule_id, 'chat-edit-obl');

    assertAllRecordsValid(engine);
  });

  it('tracks single_call_streak, enforces max_bytes_per_turn, limits tool_call input changes to 1, and handles unknown detector outcomes', () => {
    const customReg = createRegistry({
      facts: ['detail_fact'],
      detectors: [
        {
          name: 'emit_fact',
          events: ['tool_result'],
          providesFacts: ['detail_fact'],
          run: () => ({ matched: true, facts: { detail_fact: 'raw {injected} text' } }),
        },
        {
          name: 'returns_unknown',
          events: ['tool_result', 'finish'],
          run: () => ({ matched: false, status: 'unknown', reason: 'git snapshot unavailable' }),
        },
        {
          name: 'streak_det',
          events: ['tool_result'],
          supportsExpect: false,
          params: { min: { type: 'integer', required: true, min: 2, max: 10 } },
          run: (_ev, st, params) => st.singleCallStreak >= params.min,
        },
      ],
      transforms: [
        { name: 'tr_a', targets: ['input'], apply: (p) => p },
        { name: 'tr_b', targets: ['input'], apply: (p) => p },
      ],
    });

    const caps = createStubAdapterCapabilities({
      budgets: {
        mid_session: { max_messages_per_turn: 5, max_bytes_per_turn: 50, default_cooldown_turns: 0 },
      },
    });

    const pack = makePack('universal', 'edge-pack', [
      {
        id: 'input-a',
        when: { event: 'tool_call', role: 'build', tool: ['read'] },
        do: { change: 'tr_a' },
      },
      {
        id: 'input-b',
        when: { event: 'tool_call', role: 'build', tool: ['read'] },
        do: { change: 'tr_b' },
      },
      {
        id: 'fact-tell',
        when: { event: 'tool_result', role: 'build', tool: ['edit'], detector: 'emit_fact' },
        do: { tell: 'Info: {detail_fact}' },
        expect: { detector: 'returns_unknown', within_turns: 3 },
      },
      {
        id: 'big-tell',
        when: { event: 'tool_result', role: 'build', tool: ['edit'], detector: 'emit_fact' },
        do: { tell: 'X'.repeat(60) },
      },
      {
        id: 'streak-tell',
        when: { event: 'tool_result', role: 'build', tool: ['read'], detector: 'streak_det', params: { min: 2 } },
        do: { tell: 'Batch calls.' },
      },
    ]);

    const engine = createEngine({ packs: [pack], registry: customReg, capabilities: caps });
    engine.evaluate(makeEvent({ turn: 0, seq: 0, type: 'start' }));

    // Two tool_call input changes -> at most 1 wins (input-a beats input-b by stable_rule_id)
    const callRes = engine.evaluate(makeEvent({ turn: 1, seq: 1, type: 'tool_call', call_id: 'c1', tool: 'read', path: 'x.js' }));
    assert.equal(callRes.actions.length, 1);
    assert.equal(callRes.actions[0].rule_id, 'input-a');
    assert.equal(
      callRes.records.find((r) => r.opportunity.rule_id === 'input-b').decision.suppression_reason,
      'conflict_single_change_per_target',
    );

    // max_bytes_per_turn = 50: big-tell (60 bytes) suppressed, fact-tell (25 bytes) fits with single-pass interpolation
    const editRes = engine.evaluate(makeEvent({ turn: 2, seq: 2, type: 'tool_result', call_id: 'c2', tool: 'edit', path: 'x.js', is_error: false }));
    const bigRec = editRes.records.find((r) => r.opportunity.rule_id === 'big-tell');
    const factRec = editRes.records.find((r) => r.opportunity.rule_id === 'fact-tell');
    assert.equal(bigRec.decision.suppression_reason, 'turn_budget_exhausted');
    assert.equal(factRec.decision.status, 'selected');
    assert.equal(editRes.actions.find((a) => a.rule_id === 'fact-tell').message, 'Info: raw {injected} text');

    // Consecutive single-call turns (turn 2 was 1, turn 3 is 2) trigger streak-tell; returns_unknown sets fact-tell to unknown!
    const readRes = engine.evaluate(makeEvent({ turn: 3, seq: 3, type: 'tool_result', call_id: 'c3', tool: 'read', path: 'y.js', is_error: false, turn_call_count: 1 }));
    assert.equal(readRes.actions.some((a) => a.rule_id === 'streak-tell'), true);

    const updatedFactRec = assertAllRecordsValid(engine).find((r) => r.record_id === factRec.record_id);
    assert.equal(updatedFactRec.response.status, 'unknown');
    assert.equal(updatedFactRec.response.cleared_finish_gate, false);
  });
});

describe('Off mode, non-interfering per-rule silent observer, delivery callbacks, and deterministic replay', () => {
  it('supports off mode (both engine option and start.mode = off) with zero actions and zero records', () => {
    const registry = createStubRegistry();
    const capabilities = createStubAdapterCapabilities();
    const universal = loadFixture('pack.universal.valid.json');

    const offEngine = createEngine({ packs: [universal], registry, capabilities, mode: 'off' });
    const d1 = offEngine.evaluate(makeEvent({ turn: 0, seq: 0, type: 'start', observations: { facts: { facts: 'ok' } } }));
    const d2 = offEngine.evaluate(makeEvent({ turn: 1, seq: 1, type: 'tool_call', call_id: 'c1', tool: 'find', path: '/' }));
    assert.equal(d1.mode, 'off');
    assert.equal(d1.actions.length, 0);
    assert.equal(d2.actions.length, 0);
    assert.equal(offEngine.getRecords().length, 0);

    // Unpinned mode honors start.mode = 'off'
    const autoEngine = createEngine({ packs: [universal], registry, capabilities });
    const d3 = autoEngine.evaluate(makeEvent({ turn: 0, seq: 0, type: 'start', start: { mode: 'off' }, observations: { facts: { facts: 'ok' } } }));
    assert.equal(d3.mode, 'off');
    assert.equal(d3.actions.length, 0);
    assert.equal(autoEngine.getRecords().length, 0);
  });

  it('runs a per-rule silent observer alongside an active pack with ZERO interference on active actions, budgets, or record IDs', () => {
    const registry = createStubRegistry();
    const capabilities = createStubAdapterCapabilities({
      budgets: {
        mid_session: { max_messages_per_turn: 1, max_bytes_per_turn: 4096 },
      },
    });
    const universal = loadFixture('pack.universal.valid.json');
    const team = loadFixture('pack.team.valid.json');

    // Candidate rule observed silently alongside active universal pack
    const candidateRule = team.rules[0]; // migration-needs-rollback

    const events = [
      makeEvent({ turn: 0, seq: 0, type: 'start', observations: { facts: { facts: 'node v22' } } }),
      makeEvent({
        turn: 1,
        seq: 1,
        type: 'tool_result',
        call_id: 'c1',
        tool: 'edit',
        path: 'db/migrations/001.sql',
        is_error: false,
      }),
      makeEvent({
        turn: 1,
        seq: 2,
        type: 'tool_result',
        call_id: 'c2',
        tool: 'edit',
        path: 'src/app.js',
        is_error: true,
        output_excerpt: 'Error: old text did not match',
        observations: { facts: { current: 'const a = 1;' } },
      }),
      makeEvent({
        turn: 2,
        seq: 3,
        type: 'tool_result',
        call_id: 'c3',
        tool: 'bash',
        is_error: false,
        observations: { test_runs: [{ command: 'npm run db:test-rollback', passed: true }] },
      }),
      makeEvent({
        turn: 3,
        seq: 4,
        type: 'finish',
        finish_status: 'attempt',
        finish_kind: 'completion_tool',
      }),
      makeEvent({
        turn: 3,
        seq: 5,
        type: 'finish',
        finish_status: 'accepted',
        finish_kind: 'completion_tool',
      }),
    ];

    const baselineEngine = createEngine({ packs: [universal], registry, capabilities, mode: 'active' });
    const observedEngine = createEngine({
      packs: [universal],
      registry,
      capabilities,
      mode: 'active',
      silentObserverRules: [{ rule: candidateRule, pack_id: team.pack_id, pack_layer: 'team', pack_version: team.version, pack_digest: team.digest }],
    });

    const adapterA = createStubAdapter({ capabilities });
    const adapterB = createStubAdapter({ capabilities });

    const baselineActions = [];
    const observedActions = [];

    for (const ev of events) {
      const a = runWithAdapter(baselineEngine, adapterA, ev);
      const b = runWithAdapter(observedEngine, adapterB, ev);
      baselineActions.push(a.decision.actions);
      observedActions.push(b.decision.actions);
    }

    // Active actions must be byte-for-byte identical (observer consumed ZERO turn budget slots!)
    assert.equal(JSON.stringify(observedActions), JSON.stringify(baselineActions));

    // Active records must be byte-for-byte identical (including record_ids!)
    const baseRecs = assertAllRecordsValid(baselineEngine);
    const allObsRecs = assertAllRecordsValid(observedEngine);
    const activeOnlyRecs = allObsRecs.filter((r) => r.mode === 'active');
    assert.equal(JSON.stringify(activeOnlyRecs), JSON.stringify(baseRecs));

    // Observer records recorded proposed delivery + within_window response
    const obsOnly = observedEngine.getObserverRecords();
    assert.equal(obsOnly.length, 1);
    assert.equal(obsOnly[0].mode, 'silent');
    assert.equal(obsOnly[0].opportunity.rule_id, 'migration-needs-rollback');
    assert.equal(obsOnly[0].delivery.status, 'proposed');
    assert.equal(obsOnly[0].delivery.injected_bytes, 0);
    assert.equal(obsOnly[0].response.status, 'within_window');
    assert.equal(obsOnly[0].response.turns_after_delivery, 1);

    // Also test silentRuleIds moving an active pack rule into silent-observer mode
    const splitEngine = createEngine({
      packs: [universal, team],
      approvedTeamDigests: [team.digest],
      registry,
      capabilities,
      mode: 'active',
      silentRuleIds: ['migration-needs-rollback'],
    });
    splitEngine.evaluate(events[0]);
    const splitEdit = splitEngine.evaluate(events[1]);
    assert.equal(splitEdit.actions.length, 0); // silent observer does not emit action
    assert.equal(splitEngine.getObserverRecords().length, 1);
    assert.equal(splitEngine.getObserverRecords()[0].opportunity.rule_id, 'migration-needs-rollback');
    assertAllRecordsValid(splitEngine);

    // Also test silentObserverPacks activation + reportDelivery without record_id when observer shares rule_id
    const packObsEngine = createEngine({
      packs: [universal],
      silentObserverPacks: [team],
      approvedTeamDigests: [team.digest],
      registry,
      capabilities,
      mode: 'active',
    });
    packObsEngine.evaluate(events[0]);
    const obsEdit = packObsEngine.evaluate(events[1]);
    assert.equal(obsEdit.actions.length, 0);
    assert.equal(packObsEngine.getObserverRecords().length, 1);
    assert.equal(packObsEngine.getObserverRecords()[0].opportunity.rule_id, 'migration-needs-rollback');
    assertAllRecordsValid(packObsEngine);

    // Same rule_id in both active pack and silentObserverRules: reportDelivery omitting record_id must resolve active record cleanly
    const sameIdObserverEngine = createEngine({
      packs: [universal],
      silentObserverRules: [universal.rules.find((r) => r.id === 'edit-mismatch')],
      registry,
      capabilities,
      mode: 'active',
    });
    sameIdObserverEngine.evaluate(events[0]);
    const mismatchDecision = sameIdObserverEngine.evaluate(events[2]);
    assert.equal(mismatchDecision.actions.length, 1);
    assert.equal(sameIdObserverEngine.getObserverRecords().length, 1);
    // Omitting record_id must NOT collide with the silent observer's proposed record for 'edit-mismatch'
    sameIdObserverEngine.reportDelivery([
      {
        rule_id: 'edit-mismatch',
        status: 'delivered',
        injected_bytes: mismatchDecision.actions[0].proposed_bytes,
      },
    ]);
    const deliveredActive = sameIdObserverEngine
      .getRecords()
      .find((r) => r.mode === 'active' && r.opportunity.rule_id === 'edit-mismatch');
    const stillProposedObserver = sameIdObserverEngine.getObserverRecords()[0];
    assert.equal(deliveredActive.delivery.status, 'delivered');
    assert.equal(stillProposedObserver.delivery.status, 'proposed');
    assert.equal(stillProposedObserver.delivery.injected_bytes, 0);
    assertAllRecordsValid(sameIdObserverEngine);
  });

  it('rejects stale revision test runs when a newer edit omits git.diff_sha256', () => {
    const registry = createStubRegistry();
    const capabilities = createStubAdapterCapabilities();
    const team = loadFixture('pack.team.valid.json');
    const engine = createEngine({
      packs: [team],
      approvedTeamDigests: [team.digest],
      registry,
      capabilities,
    });

    const rev1 = 'sha256:' + 'a'.repeat(64);
    const rev2 = 'sha256:' + 'b'.repeat(64);

    engine.evaluate(makeEvent({ turn: 0, seq: 0, type: 'start' }));

    // Edit 1 with git.diff_sha256 = rev1 -> verified for rev1
    engine.evaluate(makeEvent({
      turn: 1,
      seq: 1,
      type: 'tool_result',
      call_id: 'c1',
      tool: 'edit',
      path: 'db/migrations/001.sql',
      is_error: false,
      observations: { git: { diff_sha256: rev1 } },
    }));
    engine.evaluate(makeEvent({
      turn: 2,
      seq: 2,
      type: 'tool_result',
      call_id: 'c2',
      tool: 'bash',
      is_error: false,
      observations: { test_runs: [{ command: 'npm run db:test-rollback', passed: true, revision_sha256: rev1 }] },
    }));
    assert.equal(engine.getOpenObligations('sess-test-1').length, 0);

    // Edit 2 OMITS observations.git.diff_sha256 -> must invalidate cached rev1 and supersede rev1!
    engine.evaluate(makeEvent({
      turn: 3,
      seq: 3,
      type: 'tool_result',
      call_id: 'c3',
      tool: 'edit',
      path: 'db/migrations/001.sql',
      is_error: false,
    }));
    const openAfterEdit2 = engine.getOpenObligations('sess-test-1');
    assert.equal(openAfterEdit2.length, 1);
    assert.equal(openAfterEdit2[0].origin.diff_sha256, null);

    // Stale test run carrying superseded rev1 MUST NOT clear Edit 2's obligation!
    engine.evaluate(makeEvent({
      turn: 4,
      seq: 4,
      type: 'tool_result',
      call_id: 'c4',
      tool: 'bash',
      is_error: false,
      observations: { test_runs: [{ command: 'npm run db:test-rollback', passed: true, revision_sha256: rev1 }] },
    }));
    assert.equal(engine.getOpenObligations('sess-test-1').length, 1);

    // Finish attempt MUST still refuse
    const finBlocked = engine.evaluate(makeEvent({
      turn: 5,
      seq: 5,
      type: 'finish',
      finish_status: 'attempt',
      finish_kind: 'completion_tool',
    }));
    assert.equal(finBlocked.actions.length, 1);
    assert.equal(finBlocked.actions[0].action_type, 'refuse');

    // Fresh test run carrying rev2 clears Edit 2's obligation
    engine.evaluate(makeEvent({
      turn: 6,
      seq: 6,
      type: 'tool_result',
      call_id: 'c5',
      tool: 'bash',
      is_error: false,
      observations: { test_runs: [{ command: 'npm run db:test-rollback', passed: true, revision_sha256: rev2 }] },
    }));
    assert.equal(engine.getOpenObligations('sess-test-1').length, 0);
    assertAllRecordsValid(engine);
  });

  it('handles reportDelivery outcomes (delivered, failed, input_rewrite, stored_artifact_path) and async RecordSink flushRecords()', async () => {
    const registry = createStubRegistry();
    const capabilities = createStubAdapterCapabilities();
    const universal = loadFixture('pack.universal.valid.json');
    const memSink = createMemoryRecordSink();
    const asyncSink = {
      async write(rec) {
        await Promise.resolve();
        memSink.write(rec);
      },
      readAll() {
        return memSink.readAll();
      },
    };

    const engine = createEngine({
      packs: [universal],
      registry,
      capabilities,
      recordSink: asyncSink,
    });

    const dStart = engine.evaluate(makeEvent({ turn: 0, seq: 0, type: 'start', observations: { facts: { facts: 'env info' } } }));
    engine.reportDelivery([
      {
        record_id: dStart.actions[0].record_id,
        rule_id: 'environment-facts',
        status: 'delivered',
        injected_bytes: dStart.actions[0].proposed_bytes,
      },
    ]);

    // Input rewrite delivery
    const dCall = engine.evaluate(makeEvent({ turn: 1, seq: 1, type: 'tool_call', call_id: 'c1', tool: 'read', path: 'src/a.js' }));
    engine.reportDelivery([
      {
        record_id: dCall.actions[0].record_id,
        rule_id: 'widen-narrow-read',
        status: 'delivered',
        injected_bytes: 0,
        input_rewrite: {
          before_sha256: 'sha256:' + '1'.repeat(64),
          after_sha256: 'sha256:' + '2'.repeat(64),
          summary: 'Widened narrow read range to full 180-line file.',
        },
      },
    ]);

    // Output offload delivery with stored_artifact_path
    const dOut = engine.evaluate(makeEvent({ turn: 1, seq: 2, type: 'tool_result', call_id: 'c1', tool: 'bash', is_error: false, output_bytes: 20000, output_lines: 400 }));
    engine.reportDelivery([
      {
        record_id: dOut.actions[0].record_id,
        rule_id: 'offload-large-output',
        status: 'delivered',
        injected_bytes: 72,
        stored_artifact_path: '/var/tmp/modulator-artifacts/sess-test-1/c1.txt',
      },
    ]);

    // Failed review delivery marks review obligation unknown + adapter_crash
    const dRev = engine.evaluate(makeEvent({
      turn: 2,
      seq: 3,
      type: 'finish',
      finish_status: 'attempt',
      finish_kind: 'completion_tool',
      observations: { git: { diff_sha256: 'sha256:' + '4'.repeat(64) }, facts: { review_brief: 'Check diff.' } },
    }));
    engine.reportDelivery([
      {
        record_id: dRev.actions[0].record_id,
        rule_id: 'fresh-self-review',
        status: 'failed',
        injected_bytes: 0,
        failure_reason: 'Subsession worktree creation failed',
      },
    ]);

    await engine.flushRecords();
    const sinkRecs = asyncSink.readAll();
    const memRecs = assertAllRecordsValid(engine);
    assert.equal(sinkRecs.length, memRecs.length);

    const revRec = memRecs.find((r) => r.opportunity.rule_id === 'fresh-self-review');
    assert.equal(revRec.delivery.status, 'failed');
    assert.equal(revRec.delivery.failure_reason, 'Subsession worktree creation failed');
    assert.equal(revRec.response.status, 'unknown');
    assert.ok(revRec.trace.incomplete_reasons.includes('adapter_crash'));
    assert.equal(engine.getOpenObligations('sess-test-1').length, 0);
  });

  it('keeps open checks, refusal limits and the review allowance when a compaction removes reminders', () => {
    const capabilities = loadFixture('adapter-capabilities.valid.json');
    // High session ceilings, so that only each rule's own limit can stop a repeat.
    Object.assign(capabilities.budgets.retries, {
      max_finish_refusals_per_session: 10, max_refusals_per_unresolved_state: 10, max_review_passes_per_session: 5,
    });
    const run = (rules, compacted) => {
      const engine = createEngine({ packs: [makePack('universal', 'compaction', rules)], registry: createStubRegistry(), capabilities });
      engine.evaluate(makeEvent());
      engine.evaluate(makeEvent({ seq: 1, turn: 1, type: 'tool_result', call_id: 'c1', tool: 'edit', path: 'a.js', is_error: false }));
      const open = engine.getOpenObligations('sess-test-1');
      const actions = [2, 3, 4].map((seq) => engine.evaluate(makeEvent({
        seq, turn: seq, type: 'finish', finish_status: 'attempt', finish_kind: 'completion_tool',
        ...(compacted ? { compacted_reminders: Array.from({ length: seq }, (_, earlier) => earlier) } : {}),
      })).actions.map(({ action_type }) => action_type));
      assert.deepEqual(engine.getOpenObligations('sess-test-1'), open);
      return actions;
    };
    const limit = { per_session: 1 };
    const finish = { event: 'finish', role: 'build' };
    for (const [rule, expected] of [
      [{ id: 'refuse-once', when: finish, do: { refuse: 'Look again.' }, limit }, [['refuse'], [], []]],
      [{ id: 'review-once', when: finish, do: { review: 'Review.' }, limit }, [['review'], [], []]],
      [{
        id: 'check-first', when: { event: 'tool_result', tool: ['edit'] }, do: { tell: 'Run the check.' },
        expect: { command: 'npm test' }, if_ignored: { refuse: 'The check did not run.' }, limit,
      }, [['refuse'], ['refuse'], ['refuse']]],
    ]) {
      assert.deepEqual(run([rule], true), expected, rule.id);
      assert.deepEqual(run([rule], false), expected, `${rule.id}, no compaction`);
    }
  });

  it('replays identical ordered inputs byte-for-byte deterministically across independent engine instances', () => {
    const registry = createStubRegistry();
    const capabilities = loadFixture('adapter-capabilities.valid.json');
    const universal = loadFixture('pack.universal.valid.json');
    const stack = loadFixture('pack.stack.valid.json');
    const team = loadFixture('pack.team.valid.json');
    const sessionEvents = loadFixture('events.session.valid.json');

    function executeRun(mode) {
      const adapter = createStubAdapter({ capabilities });
      const engine = createEngine({
        packs: [universal, stack, team],
        approvedTeamDigests: [team.digest],
        registry,
        capabilities,
        mode,
      });
      const decisions = [];
      for (const ev of sessionEvents) {
        const { decision } = runWithAdapter(engine, adapter, ev);
        decisions.push(decision);
      }
      const records = assertAllRecordsValid(engine);
      return { decisions, records };
    }

    const active1 = executeRun('active');
    const active2 = executeRun('active');
    assert.equal(JSON.stringify(active1.decisions), JSON.stringify(active2.decisions));
    assert.equal(JSON.stringify(active1.records), JSON.stringify(active2.records));
    assert.ok(active1.records.length >= 4);

    const replay1 = executeRun('replay');
    const replay2 = executeRun('replay');
    assert.equal(JSON.stringify(replay1.decisions), JSON.stringify(replay2.decisions));
    assert.equal(JSON.stringify(replay1.records), JSON.stringify(replay2.records));
    assert.ok(replay1.records.every((r) => r.mode === 'replay' && r.delivery.injected_bytes === 0));
  });

  it('marks trace.replayable=false when merging missing_observations or redacted incomplete reasons', () => {
    const missingTrace = { incomplete: false, redacted: false, replayable: true };
    mergeTraceIncompleteReasons(missingTrace, ['missing_observations']);
    assert.equal(missingTrace.incomplete, true);
    assert.equal(missingTrace.redacted, false);
    assert.equal(missingTrace.replayable, false);

    const redactedTrace = { incomplete: false, redacted: false, replayable: true };
    mergeTraceIncompleteReasons(redactedTrace, ['redacted']);
    assert.equal(redactedTrace.incomplete, true);
    assert.equal(redactedTrace.redacted, true);
    assert.equal(redactedTrace.replayable, false);
    assert.deepEqual(buildTraceForEvent({ redacted: true }), redactedTrace);
    assert.deepEqual(buildTraceForEvent({}, ['redacted']), redactedTrace);
  });
});
