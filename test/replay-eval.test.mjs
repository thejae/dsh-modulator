import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  computePackDigest,
  createStubAdapterCapabilities,
  createStubEngine,
  createStubRegistry,
  RESPONSE_STATUSES,
  SCHEMA_VERSIONS,
  SUPPRESSION_REASONS,
  validateEvent,
  validateRecord,
} from '../src/contracts/index.mjs';
import { createEngine } from '../src/core/index.mjs';
import {
  extractAbReportData,
  importPg17Report,
  importPg17ReportFile,
  importPg17Run,
  importPiJsonl,
  replayTrace,
  verifyReplayDeterminism,
} from '../src/replay/index.mjs';
import {
  analyzePairedRuns,
  computeCacheHitShare,
  computeScorecard,
  extractCheckpoints,
  PAIRED_VERDICTS,
  renderCheckpointScreenMarkdown,
  renderPairedAnalysisMarkdown,
  renderScorecardMarkdown,
  renderScorecardText,
  screenRuleCheckpoints,
} from '../src/eval/index.mjs';

const FIXTURES_DIR = new URL('./fixtures/', import.meta.url);
const PG17_HTML_URL = new URL('../docs/pg17-sysver/index.html', import.meta.url);

function loadJsonFixture(name) {
  return JSON.parse(readFileSync(new URL(name, FIXTURES_DIR), 'utf8'));
}

function makeEngineFactory() {
  const universalPack = loadJsonFixture('pack.universal.valid.json');
  const stackPack = loadJsonFixture('pack.stack.valid.json');
  const teamPack = loadJsonFixture('pack.team.valid.json');
  const teamDigest = computePackDigest(teamPack);

  return () =>
    createStubEngine({
      packs: [universalPack, stackPack, teamPack],
      approvedTeamDigests: [teamDigest],
      registry: createStubRegistry(),
      mode: 'replay',
    });
}

describe('Offline Deterministic Replay Engine (src/replay/replay-engine.mjs)', () => {
  it('rejects a populated engine before prior records can enter another replay', () => {
    const engine = makeEngineFactory()();
    const events = loadJsonFixture('events.session.valid.json');
    replayTrace({ events, engine });
    assert.throws(() => replayTrace({ events: [], engine }), /fresh engine/);
  });

  it('withdraws a pass when a later observation in the session is missing', () => {
    const events = loadJsonFixture('events.session.valid.json').slice(0, 3);
    const [record] = loadJsonFixture('records.valid.json');
    const engine = createStubEngine();
    engine.evaluate = (ev) => ({ records: ev.seq === record.opportunity.seq ? [record] : [] });
    events.push({
      schema_version: SCHEMA_VERSIONS.EVENT, session_id: record.session_id,
      phase: record.phase, role: record.role, seq: 3, turn: 2, type: 'finish',
      finish_status: 'accepted', observations: { missing_observations: ['test_runs'] },
    });
    const [replayed] = replayTrace({ engine, events }).records;
    assert.ok(replayed.trace.incomplete_reasons.includes('missing_observations'));
    assert.equal(replayed.response.status, 'unknown');
    assert.equal(replayed.response.cleared_finish_gate, false);
  });

  it('replays valid session events deterministically through createStubEngine without side effects', () => {
    const events = loadJsonFixture('events.session.valid.json');
    const originalCopy = structuredClone(events);
    const createEngine = makeEngineFactory();

    const verification = verifyReplayDeterminism({
      events,
      createEngine,
      config: { suite: 'fixture-session' },
      runs: 3,
    });

    assert.equal(verification.deterministic, true);
    assert.equal(verification.runs_completed, 3);
    assert.equal(new Set(verification.digests).size, 1);
    assert.match(verification.digest, /^sha256:[0-9a-f]{64}$/);
    // Never mutates caller input events
    assert.deepEqual(events, originalCopy);

    const { result } = verification;
    assert.equal(result.event_count, events.length);
    assert.equal(result.decisions.length, events.length);
    assert.ok(result.records.length > 0);

    // Every replayed record is schema-valid, mode=replay, zero injected bytes
    for (const rec of result.records) {
      const check = validateRecord(rec);
      assert.equal(check.ok, true, `Invalid replay record ${rec.record_id}: ${check.errors.join('; ')}`);
      assert.equal(rec.mode, 'replay');
      assert.equal(rec.delivery.injected_bytes, 0);
      assert.equal(rec.cost.direct.injected_bytes, 0);
      assert.ok(['proposed', 'not_attempted'].includes(rec.delivery.status));
    }

    // Fixture contains cancelled, timeout, truncated_output, missing_observations, and missing tool_call gaps
    assert.equal(result.trace.incomplete, true);
    assert.ok(result.trace.incomplete_reasons.includes('cancelled'));
    assert.ok(result.trace.incomplete_reasons.includes('timeout'));
    assert.ok(result.trace.incomplete_reasons.includes('truncated_output'));
    assert.ok(result.trace.incomplete_reasons.includes('missing_observations'));
    assert.ok(result.trace.incomplete_reasons.includes('replay_gap'));
    assert.ok(result.trace.replay_gaps.some((g) => g.reason === 'missing_tool_call'));
  });

  it('explicitly flags redacted traces, unclosed tool calls, seq gaps, and never calls reportDelivery', () => {
    let reportDeliveryCalled = false;
    const mockEngine = {
      version: '2.0.0-mock',
      _records: [],
      evaluate(ev) {
        if (ev.type !== 'tool_result') {
          return { session_id: ev.session_id, turn: ev.turn, seq: ev.seq, mode: 'active', actions: [], records: [] };
        }
        const rec = {
          schema_version: SCHEMA_VERSIONS.RECORD,
          record_id: `rec-${ev.session_id}-${ev.seq}`,
          session_id: ev.session_id,
          phase: ev.phase,
          role: ev.role,
          mode: 'active',
          opportunity: {
            event_type: ev.type,
            turn: ev.turn,
            seq: ev.seq,
            call_id: ev.call_id,
            rule_id: 'edit-mismatch',
            pack_id: 'pathguided-universal',
            pack_layer: 'universal',
            pack_version: '2.0.0',
            engine_version: '2.0.0',
            model: 'deepseek/deepseek-v3.2',
            action_type: 'tell',
            target: 'output',
            obligation_armed: true,
          },
          decision: { status: 'selected', suppression_reason: null },
          delivery: { status: 'delivered', injected_bytes: 99, proposed_bytes: 99, prompt_position: 'tool_result' },
          response: { status: 'within_window', cleared_finish_gate: true },
          cost: { direct: { injected_bytes: 99 }, total: null },
          trace: { incomplete: false, redacted: false, replayable: true },
        };
        this._records.push(rec);
        return { session_id: ev.session_id, turn: ev.turn, seq: ev.seq, mode: 'active', actions: [], records: [rec] };
      },
      reportDelivery() {
        reportDeliveryCalled = true;
      },
      getRecords() {
        return structuredClone(this._records);
      },
      explain() {
        return [];
      },
    };

    const events = [
      {
        schema_version: SCHEMA_VERSIONS.EVENT,
        session_id: 'sess-gap-redacted',
        phase: 'build-1',
        role: 'build',
        turn: 0,
        seq: 0,
        type: 'start',
        model: 'deepseek/deepseek-v3.2',
        call_id: null,
      },
      {
        schema_version: SCHEMA_VERSIONS.EVENT,
        session_id: 'sess-gap-redacted',
        phase: 'build-1',
        role: 'build',
        turn: 1,
        seq: 3, // seq gap: jumped from 0 to 3
        type: 'tool_call',
        call_id: 'call-1',
        tool: 'edit',
        path: 'src/a.mjs',
      },
      {
        schema_version: SCHEMA_VERSIONS.EVENT,
        session_id: 'sess-gap-redacted',
        phase: 'build-1',
        role: 'build',
        turn: 1,
        seq: 4,
        type: 'tool_result',
        call_id: 'call-1',
        tool: 'edit',
        path: 'src/a.mjs',
        is_error: true,
        output_excerpt: '[REDACTED]',
        redacted: true,
      },
      {
        schema_version: SCHEMA_VERSIONS.EVENT,
        session_id: 'sess-gap-redacted',
        phase: 'build-1',
        role: 'build',
        turn: 2,
        seq: 5,
        type: 'tool_call',
        call_id: 'call-unclosed',
        tool: 'bash',
        command: 'npm test',
      },
      {
        schema_version: SCHEMA_VERSIONS.EVENT,
        session_id: 'sess-gap-redacted',
        phase: 'build-1',
        role: 'build',
        turn: 2,
        seq: 6,
        type: 'finish',
        finish_status: 'cancelled',
        finish_kind: 'stop',
      },
    ];

    const out = replayTrace({ events, engine: mockEngine });
    assert.equal(reportDeliveryCalled, false);
    assert.equal(out.trace.redacted, true);
    assert.equal(out.trace.replayable, false);
    assert.equal(out.trace.incomplete, true);
    assert.ok(out.trace.incomplete_reasons.includes('redacted'));
    assert.ok(out.trace.incomplete_reasons.includes('replay_gap'));
    assert.ok(out.trace.incomplete_reasons.includes('unclosed_tool_call'));
    assert.ok(out.trace.incomplete_reasons.includes('cancelled'));
    assert.equal(out.trace.unclosed_tool_calls.length, 1);
    assert.equal(out.trace.unclosed_tool_calls[0].call_id, 'call-unclosed');

    // Normalized replay record stripped active delivery bytes and downgraded interrupted pass to unknown
    assert.equal(out.records.length, 1);
    const rec = out.records[0];
    assert.equal(rec.mode, 'replay');
    assert.equal(rec.delivery.status, 'proposed');
    assert.equal(rec.delivery.injected_bytes, 0);
    assert.equal(rec.response.status, 'unknown');
    assert.equal(rec.response.cleared_finish_gate, false);
    assert.equal(rec.trace.redacted, true);
    assert.equal(rec.trace.replayable, false);
    assert.equal(validateRecord(rec).ok, true);
  });

  it('rejects non-monotonic seq and detects non-deterministic engines', () => {
    const createEngine = makeEngineFactory();
    const badOrder = [
      {
        schema_version: SCHEMA_VERSIONS.EVENT,
        session_id: 'sess-order',
        phase: 'build-1',
        role: 'build',
        turn: 0,
        seq: 2,
        type: 'start',
        model: 'deepseek/deepseek-v3.2',
        call_id: null,
      },
      {
        schema_version: SCHEMA_VERSIONS.EVENT,
        session_id: 'sess-order',
        phase: 'build-1',
        role: 'build',
        turn: 1,
        seq: 1,
        type: 'finish',
        finish_status: 'accepted',
      },
    ];
    assert.throws(() => replayTrace({ events: badOrder, engine: createEngine() }), /strictly monotonic seq/);

    let flip = 0;
    const nondetResult = verifyReplayDeterminism({
      events: [
        {
          schema_version: SCHEMA_VERSIONS.EVENT,
          session_id: 'sess-nd',
          phase: 'build-1',
          role: 'build',
          turn: 0,
          seq: 0,
          type: 'start',
          model: 'deepseek/deepseek-v3.2',
          call_id: null,
        },
      ],
      createEngine: () => {
        const tag = ++flip;
        return {
          version: `2.0.${tag}`,
          evaluate(ev) {
            return { session_id: ev.session_id, turn: ev.turn, seq: ev.seq, mode: 'replay', actions: [], records: [] };
          },
          reportDelivery() {},
          getRecords() {
            return [];
          },
          explain() {
            return [];
          },
        };
      },
      runs: 2,
    });
    assert.equal(nondetResult.deterministic, false);
    assert.equal(nondetResult.mismatch_run, 2);
  });
});

describe('PG17 & Pi JSONL Trace Importer (src/replay/pg17-importer.mjs)', () => {
  const message = (message) => ({ type: 'message_end', message });
  const calls = (...ids) => message({
    role: 'assistant', stopReason: 'toolUse',
    content: ids.map((id, i) => ({ type: 'toolCall', id, name: 'read', arguments: { path: `file-${i}` } })),
  });
  const result = (toolCallId) => message({ role: 'toolResult', toolName: 'read', toolCallId });

  it('keeps mismatched or ambiguous results separate from pending calls', () => {
    const imported = importPiJsonl([calls('first'), result('other')]);
    const unmatched = imported.events.at(-1);
    assert.equal(unmatched.call_id, 'other');
    assert.equal(unmatched.path, undefined);
    const { trace } = replayTrace({ events: imported.events, engine: makeEngineFactory()() });
    assert.equal(trace.unclosed_tool_calls[0].call_id, 'first');
    assert.ok(trace.replay_gaps.some((gap) => gap.reason === 'missing_tool_call'));
    assert.equal(importPiJsonl([calls('a', 'b'), result()]).metadata.unclosed_tool_calls, 2);
    assert.equal(importPiJsonl([calls('a'), result()]).events.at(-1).call_id, 'a');

    const prefix = 'x'.repeat(128);
    const a = prefix + 'a';
    const b = prefix + 'b';
    const reversed = importPiJsonl([calls(a, b), result(b), result(a)]);
    const results = reversed.events.filter((e) => e.type === 'tool_result');
    assert.deepEqual(results.map((e) => e.path), ['file-1', 'file-0']);
    assert.notEqual(results[0].call_id, results[1].call_id);
    assert.equal(reversed.metadata.unclosed_tool_calls, 0);
  });

  it('requires a confirmed Pi finish and keeps it in the phase that completed', () => {
    for (const input of [[], [calls('open')], [calls('read'), result('read')]]) {
      const run = importPiJsonl(input);
      assert.ok(run.events.at(-1).incomplete_reason);
      assert.ok(!run.events.some((e) => e.finish_status === 'accepted'));
    }
    const failed = importPiJsonl([message({ role: 'assistant', stopReason: 'error' })]);
    assert.equal(failed.events.at(-1).finish_status, 'cancelled');
    const end = { type: 'turn_end' };
    const completion = [
      message({ role: 'assistant', stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'done', name: 'modulator_complete_build' }] }),
      message({ role: 'toolResult', toolCallId: 'done', toolName: 'modulator_complete_build', details: { ok: true } }),
      end,
    ];
    const finish = importPiJsonl(completion).events.at(-1);
    assert.equal(finish.finish_status, 'accepted');
    assert.equal(finish.phase, 'build-1');
    assert.equal(finish.turn, 1);
    const reviewed = importPiJsonl([...completion, message({ role: 'assistant', stopReason: 'stop' }), end]);
    assert.equal(reviewed.events.at(-1).phase, 'review-1');
    assert.equal(reviewed.events.at(-1).turn, 2);
    assert.equal(reviewed.events.at(-1).finish_kind, 'reply');
  });

  it('distinguishes missing usage from reported zeros and adds sub-cent costs before rounding', () => {
    const assistant = (usage) => message({ role: 'assistant', stopReason: 'stop', usage });
    const known = assistant({ input: 5, cacheRead: 0, cost: { total: 0.0000004 } });
    const unknown = assistant({ input: 2 });
    const mixed = importPiJsonl([known, unknown]).events.at(-1).usage;
    assert.equal(mixed.spend_usd, null);
    assert.equal(mixed.cache_read_tokens, null);
    assert.equal(mixed.input_tokens, 7);
    const complete = importPiJsonl([known, known]).metadata.usage;
    assert.equal(complete.spend_usd, 0.0000008);
    assert.equal(complete.cache_read_tokens, 0);
    const historical = importPg17Run({ timeline: { turns: [] }, cacheWriteTokens: 0 });
    assert.equal(historical.metadata.cost_usd, null);
    assert.equal(historical.events.at(-1).usage.cache_write_tokens, 0);
    assert.equal(historical.events.at(-1).usage.input_tokens, null);
  });

  it('imports docs/pg17-sysver/index.html into valid v2 events and replays deterministically for $0', () => {
    const imported = importPg17ReportFile(PG17_HTML_URL);
    assert.equal(imported.runs.length, 2);
    assert.ok(imported.by_arm.vanilla);
    assert.ok(imported.by_arm.profiled);

    const vanilla = imported.by_arm.vanilla;
    const profiled = imported.by_arm.profiled;

    // Vanilla ended at 45.0m cutoff (exit 143) with 1 unclosed trailing tool call on turn 368
    assert.equal(vanilla.metadata.completed_turns, 367);
    assert.equal(vanilla.metadata.timeline_turns, 368);
    assert.equal(vanilla.metadata.excluded_trailing_turns, 1);
    assert.equal(vanilla.metadata.unclosed_tool_calls, 1);
    assert.equal(vanilla.events.at(-1).finish_status, 'timeout');
    assert.ok(vanilla.events.at(-1).incomplete_reason.includes('143'));
    assert.ok(vanilla.events.some((e) => e.truncated === true));
    assert.ok(vanilla.events.every((e) => Array.isArray(e.observations?.missing_observations)));

    // Profiled completed build -> review -> repair phases
    assert.equal(profiled.metadata.completed_turns, 527);
    assert.equal(profiled.metadata.unclosed_tool_calls, 0);
    assert.equal(profiled.events.at(-1).finish_status, 'accepted');
    const phases = new Set(profiled.events.map((e) => e.phase));
    assert.ok(phases.has('build-1'));
    assert.ok(phases.has('review-1'));
    assert.ok(phases.has('repair-1'));

    // Every single imported event across both arms passes strict schema validation
    for (const run of imported.runs) {
      for (const ev of run.events) {
        const check = validateEvent(ev);
        assert.equal(check.ok, true, `Invalid event in ${run.label} seq=${ev.seq}: ${check.errors.join('; ')}`);
      }
    }

    // Replay BOTH imported PG17 runs through createStubEngine and verify determinism + scorecard
    const universalPack = loadJsonFixture('pack.universal.valid.json');
    const createUniversalEngine = () =>
      createStubEngine({
        packs: [universalPack],
        registry: createStubRegistry(),
        mode: 'replay',
      });

    for (const run of [vanilla, profiled]) {
      const det = verifyReplayDeterminism({
        events: run.events,
        createEngine: createUniversalEngine,
        runs: 2,
      });
      assert.equal(det.deterministic, true, `PG17 ${run.arm} replay must be deterministic`);
      assert.ok(det.result.records.length > 0, `Expected rule opportunities during PG17 ${run.arm} replay`);

      if (run.arm === 'vanilla') {
        assert.equal(det.result.trace.incomplete, true);
        assert.ok(det.result.trace.incomplete_reasons.includes('timeout'));
        assert.ok(det.result.trace.incomplete_reasons.includes('unclosed_tool_call'));
      }

      const scorecard = computeScorecard(det.result.records);
      assert.equal(scorecard.overall.opportunities, det.result.records.length);
      assert.equal(scorecard.overall.injected_bytes.total, 0);
      assert.ok(renderScorecardMarkdown(scorecard).includes('# Rule Measurement Scorecard'));
    }

    // Verify extractAbReportData rejects HTML lacking script block
    assert.throws(() => extractAbReportData('<html><body>no data</body></html>'), /missing <script/);
  });

  it('imports full Pi events.jsonl transcripts with truncation, review results, malformed lines, and unclosed calls', () => {
    const oversizedOutput = 'x'.repeat(70_000);
    const jsonl = [
      JSON.stringify({
        type: 'message_end',
        timestamp: '2026-12-23T01:00:00.000Z',
        message: {
          role: 'custom',
          customType: 'modulator-env-facts',
          content: 'Node v22.19.0; PostgreSQL 17',
        },
      }),
      JSON.stringify({
        type: 'message_end',
        timestamp: '2026-12-23T01:00:05.000Z',
        message: {
          role: 'assistant',
          model: 'openrouter/deepseek/deepseek-v3.2',
          stopReason: 'toolUse',
          content: [
            { type: 'toolCall', id: 'c-edit', name: 'edit', arguments: { path: 'src/app.mjs', oldText: 'a', newText: 'b' } },
            { type: 'toolCall', id: 'c-bash', name: 'bash', arguments: { command: 'npm test' } },
          ],
          usage: { input: 2000, output: 150, cacheRead: 1500, cacheWrite: 0, cost: { total: 0.0012 } },
        },
      }),
      JSON.stringify({
        type: 'message_end',
        timestamp: '2026-12-23T01:00:06.000Z',
        message: {
          role: 'toolResult',
          toolCallId: 'c-edit',
          toolName: 'edit',
          isError: true,
          content: [{ type: 'text', text: 'Error: old text did not match src/app.mjs' }],
          details: {},
        },
      }),
      JSON.stringify({
        type: 'message_end',
        timestamp: '2026-12-23T01:00:09.000Z',
        message: {
          role: 'toolResult',
          toolCallId: 'c-bash',
          toolName: 'bash',
          isError: false,
          content: [{ type: 'text', text: oversizedOutput }],
          details: { exitCode: 0 },
        },
      }),
      JSON.stringify({ type: 'turn_end' }),
      JSON.stringify({
        type: 'message_end',
        timestamp: '2026-12-23T01:00:15.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'c-rev', name: 'modulator_complete_review', arguments: { verdict: 'needs-fix' } }],
        },
      }),
      JSON.stringify({
        type: 'message_end',
        timestamp: '2026-12-23T01:00:16.000Z',
        message: {
          role: 'toolResult',
          toolCallId: 'c-rev',
          toolName: 'modulator_complete_review',
          isError: false,
          content: [{ type: 'text', text: 'Review recorded' }],
          details: {
            ok: true,
            verdict: 'needs-fix',
            findings: [{ id: 'F-1', severity: 'blocking', summary: 'Null deref', path: 'src/app.mjs', line: 42 }],
          },
        },
      }),
      JSON.stringify({ type: 'turn_end' }),
      // Unclosed call + trailing malformed line
      JSON.stringify({
        type: 'message_end',
        timestamp: '2026-12-23T01:00:25.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'c-hanging', name: 'bash', arguments: { command: 'make check' } }],
        },
      }),
      '{partial-json-line',
    ].join('\n');

    const imported = importPiJsonl(jsonl, { sessionId: 'pi-run-42', taskId: 'task-42', exitCode: 143 });
    assert.equal(imported.model, 'openrouter/deepseek/deepseek-v3.2');
    assert.equal(imported.metadata.malformed_lines, 1);
    assert.equal(imported.metadata.unclosed_tool_calls, 1);
    assert.equal(imported.metadata.truncated_outputs, 1);
    assert.equal(imported.events[0].observations.facts.facts, 'Node v22.19.0; PostgreSQL 17');

    const truncatedEv = imported.events.find((e) => e.type === 'tool_result' && e.call_id === 'c-bash');
    assert.equal(truncatedEv.truncated, true);
    assert.equal(truncatedEv.output_bytes, 70_000);
    assert.equal(truncatedEv.output_excerpt.length, 65_536);
    assert.ok(truncatedEv.observations.missing_observations.includes('full_tool_output'));

    const reviewFinish = imported.events.find((e) => e.type === 'finish' && e.finish_kind === 'review_verdict');
    assert.equal(reviewFinish.verdict, 'needs-fix');
    assert.equal(reviewFinish.review_result.findings.length, 1);
    assert.equal(imported.events.at(-1).finish_status, 'timeout');

    // Replay imported Pi JSONL through stub engine cleanly
    const universalPack = loadJsonFixture('pack.universal.valid.json');
    const engine = createStubEngine({ packs: [universalPack], registry: createStubRegistry(), mode: 'replay' });
    const replayed = replayTrace({ events: imported.events, engine });
    assert.ok(replayed.records.some((r) => r.opportunity.rule_id === 'edit-mismatch'));
    assert.ok(replayed.records.some((r) => r.opportunity.rule_id === 'offload-large-output'));
    assert.equal(replayed.trace.unclosed_tool_calls[0].call_id, 'c-hanging');
  });

  function replayUsage(run) {
    const engine = createEngine({
      packs: [loadJsonFixture('pack.universal.valid.json')],
      registry: createStubRegistry(),
      capabilities: createStubAdapterCapabilities(),
      mode: 'replay',
    });
    const replay = replayTrace({ events: run.events, engine });
    return { trace: replay.trace, total: computeScorecard(replay.records).overall.cost.total };
  }

  // node --test --test-name-pattern='reconciles PG17' test/replay-eval.test.mjs
  it('reconciles PG17 text-only turns and incomplete counters with run totals', () => {
    const usage = { input: 30, output: 5, costUsd: 0.45, cacheRead: 10, cacheWrite: 0 };
    const text = replayUsage(importPg17Run({ timeline: { turns: [{ usage }] } }));
    assert.equal(text.total.input_tokens, 30);
    assert.equal(text.total.spend_usd, 0.45);

    const timeline = { turns: [
      { usage, toolCalls: [{ name: 'read', resultPreview: 'ok' }] },
      { usage: { output: 2, cacheWrite: 0 } },
    ] };
    const mixed = replayUsage(importPg17Run({ timeline, inputTokens: 45, costUsd: 0.50 }));
    assert.equal(mixed.total.input_tokens, 45);
    assert.equal(mixed.total.output_tokens, 7);
    assert.equal(mixed.total.cache_read_tokens, null);
    assert.equal(mixed.total.cache_write_tokens, 0);
    assert.equal(mixed.total.spend_usd, 0.50);

    const partial = replayUsage(importPg17Run({ timeline: { turns: [timeline.turns[0], {}] } }));
    assert.equal(partial.total.input_tokens, null);
    assert.equal(partial.total.spend_complete, false);
  });

  // node --test --test-name-pattern='unfinished JSONL' test/replay-eval.test.mjs
  it('includes usage after the last match in unfinished JSONL without inferring a finish', () => {
    const read = calls('read');
    read.message.usage = { input: 30, cost: { total: 0.45 } };
    const open = calls('open');
    open.message.usage = { input: 15, cost: { total: 0.05 } };
    const run = importPiJsonl([read, result('read'), { type: 'turn_end' }, open], { wallMs: 1234 });
    const { total, trace } = replayUsage(run);
    assert.equal(total.input_tokens, 45);
    assert.equal(total.spend_usd, 0.50);
    assert.equal(total.elapsed_ms, 1234);
    assert.equal(trace.sessions[run.session_id].finish_status, null);
    assert.equal(trace.unclosed_tool_calls[0].call_id, 'open');
    assert.ok(trace.replay_gaps.some((gap) => gap.reason === 'missing_terminal_finish'));
  });

  // node --test --test-name-pattern='unknown JSONL' test/replay-eval.test.mjs
  it('distinguishes unknown JSONL spend from a free reply after a paid tool turn', () => {
    const read = calls('read');
    read.message.usage = { input: 30, cost: { total: 0.45 } };
    const withReply = (cost) => replayUsage(importPiJsonl([
      read, result('read'), { type: 'turn_end' },
      message({ role: 'assistant', stopReason: 'stop', usage: { input: 3, cost } }),
    ])).total;
    const unknown = withReply(undefined);
    assert.equal(unknown.input_tokens, 33);
    assert.equal(unknown.spend_usd, null);
    assert.equal(unknown.spend_complete, false);
    const free = withReply({ total: 0 });
    assert.equal(free.spend_usd, 0.45);
    assert.equal(free.spend_complete, true);
  });

  it('does not double-count per-turn and terminal finish usage and aligns trace.replayable across trace and records', () => {
    const universalPack = loadJsonFixture('pack.universal.valid.json');
    const registry = createStubRegistry();
    const capabilities = createStubAdapterCapabilities();

    // 1. PG17 importer: 1 completed turn + 1 trailing unclosed turn (like vanilla exit 143)
    const pg17Run = importPg17Run({
      arm: 'vanilla',
      label: 'vanilla-usage-check',
      runId: 'usage-1',
      model: 'deepseek/deepseek-flash',
      turns: 1,
      piExitCode: 143,
      timedOut: true,
      wallMs: 60000,
      inputTokens: 150,
      outputTokens: 30,
      cacheReadTokens: 900,
      cacheWriteTokens: 0,
      costUsd: 0.003,
      timeline: {
        turns: [
          {
            turn: 1,
            toolCalls: [{ id: 'c1', name: 'read', argsPreview: 'a.c', resultPreview: 'ok', isError: false }],
            usage: { input: 100, output: 20, cacheRead: 600, cacheWrite: 0, costUsd: 0.002 },
          },
          {
            turn: 2,
            toolCalls: [{ id: 'c2', name: 'bash', argsPreview: 'make check', resultPreview: '', isError: false }],
            usage: { input: 50, output: 10, cacheRead: 300, cacheWrite: 0, costUsd: 0.001 },
          },
        ],
      },
    });
    const pg17Replay = replayTrace({
      events: pg17Run.events,
      engine: createEngine({ packs: [universalPack], registry, capabilities, mode: 'replay' }),
    });
    const pg17Score = computeScorecard(pg17Replay.records);
    assert.equal(pg17Score.overall.cost.total.spend_usd, 0.003);
    assert.equal(pg17Score.overall.cost.total.input_tokens, 150);
    assert.equal(pg17Score.overall.cost.total.output_tokens, 30);
    assert.equal(pg17Score.overall.cost.total.cache_read_tokens, 900);
    assert.equal(pg17Score.overall.cost.total.elapsed_ms, 60000);
    // trace.replayable and record.trace.replayable agree (false because missing_observations is present)
    assert.equal(pg17Replay.trace.replayable, false);
    assert.equal(pg17Replay.trace.sessions[pg17Run.session_id].replayable, false);
    assert.ok(pg17Replay.records.every((r) => r.trace.replayable === false));

    // 2. Pi JSONL importer: 1 closed tool turn + 1 final text reply turn -> exact sum, no doubling
    const piImported = importPiJsonl([
      message({
        role: 'assistant',
        model: 'deepseek/deepseek-flash',
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'p1', name: 'read', arguments: { path: 'a.c' } }],
        usage: { input: 200, output: 40, cacheRead: 800, cacheWrite: 0, cost: { total: 0.004 } },
      }),
      message({ role: 'toolResult', toolCallId: 'p1', toolName: 'read', isError: false, content: [{ type: 'text', text: 'ok' }] }),
      { type: 'turn_end' },
      message({
        role: 'assistant',
        model: 'deepseek/deepseek-flash',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Done.' }],
        usage: { input: 100, output: 10, cacheRead: 900, cacheWrite: 0, cost: { total: 0.001 } },
      }),
      { type: 'turn_end' },
    ], { sessionId: 'pi-usage-check' });
    const piReplay = replayTrace({
      events: piImported.events,
      engine: createEngine({ packs: [universalPack], registry, capabilities, mode: 'replay' }),
    });
    const piScore = computeScorecard(piReplay.records);
    assert.equal(piScore.overall.cost.total.spend_usd, 0.005);
    assert.equal(piScore.overall.cost.total.input_tokens, 300);
    assert.equal(piScore.overall.cost.total.output_tokens, 50);
    assert.equal(piScore.overall.cost.total.cache_read_tokens, 1700);
    assert.equal(piReplay.trace.replayable, false);
    assert.ok(piReplay.records.every((r) => r.trace.replayable === false));

    // 3. Complete non-redacted trace with timeout only (no missing_observations) stays replayable=true everywhere
    const completeTimeoutEvents = [
      {
        schema_version: SCHEMA_VERSIONS.EVENT,
        session_id: 'sess-replayable-timeout',
        phase: 'build-1',
        role: 'build',
        turn: 0,
        seq: 0,
        type: 'start',
        model: 'deepseek/deepseek-v3.2',
        call_id: null,
        observations: { facts: { facts: 'Node v22' } },
      },
      {
        schema_version: SCHEMA_VERSIONS.EVENT,
        session_id: 'sess-replayable-timeout',
        phase: 'build-1',
        role: 'build',
        turn: 1,
        seq: 1,
        type: 'finish',
        finish_status: 'timeout',
        finish_kind: 'stop',
      },
    ];
    const cleanReplay = replayTrace({
      events: completeTimeoutEvents,
      engine: createEngine({ packs: [universalPack], registry, capabilities, mode: 'replay' }),
    });
    assert.equal(cleanReplay.trace.incomplete, true);
    assert.equal(cleanReplay.trace.replayable, true);
    assert.equal(cleanReplay.trace.sessions['sess-replayable-timeout'].replayable, true);
    assert.ok(cleanReplay.records.every((r) => r.trace.replayable === true));
  });
});

describe('Per-Rule Measurement Scorecard (src/eval/scorecard.mjs)', () => {
  it('uses the final record snapshot and shares the latest session total across rules and packs', () => {
    const [first, second] = loadJsonFixture('records.valid.json');
    const pending = structuredClone(first);
    pending.response = { status: 'incomplete' };
    const final = structuredClone(second);
    final.cost.total = { spend_usd: 1, cache_read_tokens: 50 };
    const score = computeScorecard([pending, final, first]);
    const rule = score.by_rule[first.opportunity.rule_id];
    assert.equal(score.overall.opportunities, 2);
    assert.equal(score.overall.injected_bytes.total, first.delivery.injected_bytes);
    assert.equal(rule.responses.incomplete, 0);
    assert.equal(rule.responses.within_window, 1);
    assert.equal(rule.cost.total.spend_usd, 1);
    assert.equal(score.by_pack[first.opportunity.pack_id].cost.total.spend_usd, 1);
    assert.equal(score.overall.cost.total.spend_usd, 1);
    assert.equal(score.overall.cost.total.cache_hit_share, null);
    assert.equal(computeCacheHitShare({ cache_read_tokens: 50 }), null);
    assert.equal(computeCacheHitShare({ input_tokens: 20, cache_read_tokens: 0, cache_write_tokens: 0 }), 0);
  });

  it('computes funnel, exact suppression breakdown, start/mid bytes, cache hit share, and deduplicated session spend', () => {
    const fixtureRecords = loadJsonFixture('records.valid.json');

    // Add a start_prefix record and a second record on sess-build-001 with updated cost.total
    // to verify start vs mid-session byte splitting and per-session total spend deduplication.
    const extraRecords = [
      {
        schema_version: SCHEMA_VERSIONS.RECORD,
        record_id: 'rec-008-start-prefix',
        session_id: 'sess-build-001',
        phase: 'build-1',
        role: 'build',
        mode: 'active',
        opportunity: {
          event_type: 'start',
          turn: 0,
          seq: 0,
          call_id: null,
          rule_id: 'environment-facts',
          pack_id: 'pathguided-universal',
          pack_layer: 'universal',
          pack_version: '2.0.0',
          engine_version: '2.0.0',
          model: 'openrouter/deepseek/deepseek-v3.2:thinking',
          action_type: 'tell',
          target: 'start',
          obligation_armed: false,
        },
        decision: { status: 'selected', suppression_reason: null },
        delivery: {
          status: 'delivered',
          injected_bytes: 256,
          proposed_bytes: 256,
          prompt_position: 'start_prefix',
        },
        response: { status: 'none' },
        cost: {
          direct: {
            injected_bytes: 256,
            input_tokens: 64,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 64,
            elapsed_ms: 2,
            spend_usd: 0.00003,
          },
          total: {
            input_tokens: 500,
            output_tokens: 50,
            cache_read_tokens: 0,
            cache_write_tokens: 500,
            elapsed_ms: 1000,
            spend_usd: 0.001,
            review_sessions: 0,
            retry_count: 0,
          },
        },
        trace: { incomplete: false, redacted: false, replayable: true },
      },
    ];

    const allRecords = [...extraRecords, ...fixtureRecords];
    const sc = computeScorecard(allRecords);

    assert.equal(sc.overall.opportunities, 8);
    assert.equal(sc.overall.selected, 7);
    assert.equal(sc.overall.suppressed, 1);
    assert.equal(sc.overall.delivery.delivered, 4);
    assert.equal(sc.overall.delivery.proposed, 2);
    assert.equal(sc.overall.delivery.failed, 1);
    assert.equal(sc.overall.delivery.not_attempted, 1);

    // Every SUPPRESSION_REASONS key exists with exact counts
    for (const reason of SUPPRESSION_REASONS) {
      assert.ok(Object.hasOwn(sc.overall.suppressions_by_reason, reason));
    }
    assert.equal(sc.overall.suppressions_by_reason.turn_budget_exhausted, 1);
    assert.equal(sc.overall.suppressions_by_reason.cooldown, 0);

    // Every RESPONSE_STATUSES key exists with exact counts
    for (const status of RESPONSE_STATUSES) {
      assert.ok(Object.hasOwn(sc.overall.responses, status));
    }
    assert.equal(sc.overall.responses.within_window, 1);
    assert.equal(sc.overall.responses.late_pass, 1);
    assert.equal(sc.overall.responses.miss, 1);
    assert.equal(sc.overall.responses.incomplete, 1);
    assert.equal(sc.overall.responses.unknown, 1);
    assert.equal(sc.overall.responses.unmeasured, 1);
    assert.equal(sc.overall.responses.none, 2);

    // Start vs mid-session injected bytes: start=256, mid=112+96+84=292, total=548
    assert.equal(sc.overall.injected_bytes.start, 256);
    assert.equal(sc.overall.injected_bytes.mid_session, 292);
    assert.equal(sc.overall.injected_bytes.total, 548);

    // Direct spend: 0.00003 + 0.00002 + 0 = 0.00005
    assert.equal(sc.overall.cost.direct.spend_usd, 0.00005);
    // Deduplicated total session spend for sess-build-001 takes seq=2 snapshot (0.0042), NOT 0.001 + 0.0042!
    assert.equal(sc.overall.cost.total.spend_usd, 0.0042);
    assert.equal(sc.overall.cost.total.spend_complete, false);
    assert.equal(sc.overall.cost.total.cache_usage_complete, false);
    assert.equal(sc.overall.cost.total.sessions_with_total_cost, 3);
    // Cache hit share formula: 9600 / (12400 + 9600 + 400) = 9600 / 22400 = 0.428571
    assert.equal(
      sc.overall.cost.total.cache_hit_share,
      computeCacheHitShare({ input_tokens: 12400, cache_read_tokens: 9600, cache_write_tokens: 400 }),
    );
    assert.equal(computeCacheHitShare({ input_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }), null);

    // Per-rule & per-pack rollups
    assert.equal(sc.by_rule['edit-mismatch'].opportunities, 2);
    assert.equal(sc.by_rule['edit-mismatch'].responses.within_window, 1);
    assert.equal(sc.by_rule['edit-mismatch'].responses.incomplete, 1);
    assert.equal(sc.by_pack['acme-repo-rules'].suppressed, 1);
    assert.equal(sc.by_pack['acme-repo-rules'].delivery.failed, 1);

    // Markdown and CLI text renderers
    const md = renderScorecardMarkdown(sc);
    assert.ok(md.includes('| Rule | Pack |'));
    assert.ok(md.includes('turn_budget_exhausted'));
    assert.ok(md.includes('edit-mismatch'));
    assert.ok(md.includes('start: 256, mid-session: 292'));

    const txt = renderScorecardText(sc);
    assert.ok(txt.includes('RULE MEASUREMENT SCORECARD'));
    assert.ok(txt.includes('edit-mismatch'));
    assert.ok(txt.includes('turn_budget_exhausted'));

    // Empty record stream handles nulls without NaN
    const empty = computeScorecard([]);
    assert.equal(empty.overall.opportunities, 0);
    assert.equal(empty.overall.response_rates.within_window_rate, null);
    assert.equal(empty.overall.cost.direct.cache_hit_share, null);

    // Fail-closed on invalid record
    assert.throws(() => computeScorecard([{ bad: true }]), /invalid record/i);
  });
});

describe('Cheap 1-Turn Checkpoint-Fork Screener (src/eval/checkpoint-screener.mjs)', () => {
  function makeSyntheticSessions(count, { redactIndex = -1 } = {}) {
    const events = [];
    const records = [];
    for (let i = 0; i < count; i += 1) {
      const sid = `sess-cp-${String(i + 1).padStart(2, '0')}`;
      events.push(
        {
          schema_version: SCHEMA_VERSIONS.EVENT,
          session_id: sid,
          phase: 'build-1',
          role: 'build',
          turn: 0,
          seq: 0,
          type: 'start',
          model: 'deepseek/deepseek-v3.2',
          call_id: null,
          start: { mode: 'active', task_id: `task-${i + 1}` },
        },
        {
          schema_version: SCHEMA_VERSIONS.EVENT,
          session_id: sid,
          phase: 'build-1',
          role: 'build',
          turn: 1,
          seq: 1,
          type: 'tool_result',
          call_id: `call-${i + 1}`,
          tool: 'edit',
          path: 'src/app.mjs',
          is_error: true,
          output_excerpt: 'old text did not match',
          ...(i === redactIndex ? { redacted: true } : {}),
        },
      );
      records.push({
        schema_version: SCHEMA_VERSIONS.RECORD,
        record_id: `rec-cp-${i + 1}`,
        session_id: sid,
        phase: 'build-1',
        role: 'build',
        mode: 'active',
        opportunity: {
          event_type: 'tool_result',
          turn: 1,
          seq: 1,
          call_id: `call-${i + 1}`,
          rule_id: 'edit-mismatch',
          pack_id: 'pathguided-universal',
          pack_layer: 'universal',
          pack_version: '2.0.0',
          engine_version: '2.0.0',
          model: 'deepseek/deepseek-v3.2',
          action_type: 'tell',
        },
        decision: { status: 'selected', suppression_reason: null },
        delivery: { status: 'delivered', injected_bytes: 50 },
        response: { status: 'miss', expected_within_turns: 3 },
        cost: { direct: { injected_bytes: 50 }, total: null },
        trace: { incomplete: false, redacted: i === redactIndex, replayable: i !== redactIndex },
      });
    }
    return { events, records };
  }

  it('selects final baseline misses and keeps the triggering event outside the saved prefix', () => {
    const { events, records } = makeSyntheticSessions(2);
    const ruleId = 'edit-mismatch';
    const resolved = { ...records[0], response: { status: 'within_window' } };
    const { checkpoints } = extractCheckpoints({ events, ruleId, records: [...records, resolved] });
    assert.equal(checkpoints.length, 1);
    assert.equal(checkpoints[0].task_id, 'task-2');
    assert.deepEqual(checkpoints[0].prefix_events, [events[2]]);
    assert.deepEqual(checkpoints[0].trigger_event, events[3]);
    const custom = extractCheckpoints({
      events, ruleId, triggerPredicate(event, prefix) {
        assert.ok(prefix.every((prior) => prior.seq < event.seq));
        return event.type === 'tool_result';
      },
    });
    assert.equal(custom.checkpoints[1].prefix_sha256, checkpoints[0].prefix_sha256);
    events[1].redacted = true;
    assert.equal(extractCheckpoints({ events, ruleId, records }).skipped_redacted, 1);
  });

  it('requires 20 pp by default, no new paired tool errors and complete outcomes', async () => {
    const ruleId = 'edit-mismatch';
    const { checkpoints } = extractCheckpoints({ ...makeSyntheticSessions(10), ruleId });
    const screen = (runner) => screenRuleCheckpoints({ ruleId, checkpoints, runner });
    const below = await screen(({ checkpoint, enabled }) => ({
      converted: enabled && checkpoint.task_id === 'task-1',
    }));
    assert.equal(below.verdict, 'fail');
    const boundary = await screen(({ checkpoint, enabled }) => ({
      converted: enabled && ['task-1', 'task-2'].includes(checkpoint.task_id),
      tool_errors: 1,
    }));
    assert.equal(boundary.verdict, 'pass');
    const errors = await screen(({ checkpoint, enabled }) => ({
      converted: enabled, tool_error: enabled ? checkpoint.task_id === 'task-1' : checkpoint.task_id === 'task-2',
    }));
    assert.equal(errors.new_tool_errors, 1);
    assert.equal(errors.verdict, 'fail');
    const partial = await screen(({ checkpoint, enabled }) => {
      if (enabled && checkpoint.task_id === 'task-1') throw new Error('Runner failed');
      return { converted: enabled };
    });
    assert.equal(partial.valid_checkpoints, 9);
    assert.equal(partial.verdict, 'inconclusive');
  });

  it('extracts checkpoints skipping redacted prefixes, passes identical prefixes to enabled vs disabled arms, and computes pass/fail/inconclusive verdicts', async () => {
    const { events, records } = makeSyntheticSessions(7, { redactIndex: 6 });
    const extracted = extractCheckpoints({ events, records, ruleId: 'edit-mismatch' });
    assert.equal(extracted.checkpoints.length, 6);
    assert.equal(extracted.skipped_redacted, 1);

    const seenPrefixes = new Map();
    const passResult = await screenRuleCheckpoints({
      ruleId: 'edit-mismatch',
      checkpoints: extracted.checkpoints,
      config: { minCheckpoints: 5, minConversionLift: 0.15, randomizeOrder: true, seed: 42 },
      runner: async ({ checkpoint, enabled, prefixSha256, prefixEvents }) => {
        // Verify both arms receive identical prefix snapshots
        const prev = seenPrefixes.get(checkpoint.checkpoint_id);
        if (prev) {
          assert.equal(prev.sha, prefixSha256);
          assert.deepEqual(prev.events, prefixEvents);
        } else {
          seenPrefixes.set(checkpoint.checkpoint_id, { sha: prefixSha256, events: prefixEvents });
        }
        // 5/6 convert with rule enabled, 2/6 convert with rule disabled => +50pp lift
        const idx = Number(checkpoint.task_id.split('-')[1]);
        const converted = enabled ? idx <= 5 : idx <= 2;
        return { converted, spend_usd: 0.002 };
      },
    });

    assert.equal(passResult.verdict, 'pass');
    assert.equal(passResult.passed, true);
    assert.equal(passResult.enabled_conversions, 5);
    assert.equal(passResult.disabled_conversions, 2);
    assert.equal(passResult.conversion_lift, 0.5);
    assert.equal(passResult.discordant_pairs.gained, 3);
    assert.equal(passResult.discordant_pairs.lost, 0);
    assert.equal(passResult.cost.total_spend_usd, 0.024);
    assert.ok(renderCheckpointScreenMarkdown(passResult).includes('PASS'));

    // Failing screen when lift is negative or zero
    const failResult = await screenRuleCheckpoints({
      ruleId: 'edit-mismatch',
      checkpoints: extracted.checkpoints,
      config: { minCheckpoints: 5, minConversionLift: 0.10 },
      runner: ({ enabled }) => ({ converted: !enabled, spend_usd: 0.001 }),
    });
    assert.equal(failResult.verdict, 'fail');
    assert.equal(failResult.passed, false);
    assert.equal(failResult.conversion_lift, -1);

    // Cancelled / errored continuations never count as pass and yield inconclusive if below minCheckpoints
    const incResult = await screenRuleCheckpoints({
      ruleId: 'edit-mismatch',
      checkpoints: extracted.checkpoints.slice(0, 3),
      config: { minCheckpoints: 5 },
      runner: ({ enabled }) => (enabled ? { cancelled: true, converted: true } : { converted: false }),
    });
    assert.equal(incResult.verdict, 'inconclusive');
    assert.equal(incResult.valid_checkpoints, 0);
    assert.equal(incResult.errored_checkpoints, 3);
    assert.equal(incResult.enabled_conversions, 0);
  });

  // node --test --test-name-pattern='rejects unusable checkpoint' test/replay-eval.test.mjs
  it('rejects unusable checkpoint outcomes even when the runner supplies conversion booleans', async () => {
    const ruleId = 'edit-mismatch';
    const { checkpoints } = extractCheckpoints({ ...makeSyntheticSessions(1), ruleId });
    for (const invalid of [
      { status: 'unknown' }, { status: 'error' }, { truncated: true }, { finish_reason: 'length' },
      { cancelled: true }, { timed_out: true },
    ]) {
      const report = await screenRuleCheckpoints({
        ruleId, checkpoints, config: { minCheckpoints: 1 },
        runner: ({ enabled }) => ({ ...invalid, converted: enabled, evaluation_basis: 'executed_tool_results' }),
      });
      assert.equal(report.verdict, 'inconclusive', JSON.stringify(invalid));
      assert.equal(report.valid_checkpoints, 0);
      assert.equal(report.evaluation_basis, null);
    }
    const mismatch = await screenRuleCheckpoints({
      ruleId, checkpoints, config: { minCheckpoints: 1 },
      runner: ({ enabled, arm }) => ({
        converted: enabled, evaluation_basis: 'executed_tool_results', prompt_prefix_sha256: arm,
      }),
    });
    assert.equal(mismatch.checkpoints[0].enabled.status, 'error');
    assert.equal(mismatch.checkpoints[0].disabled.status, 'error');
    assert.equal(mismatch.evaluation_basis, null);
  });

  it('aggregates evaluation_basis across valid evaluated arms without downgrading on invalid or truncated null-basis arms', async () => {
    const { events, records } = makeSyntheticSessions(5);
    const { checkpoints } = extractCheckpoints({ events, records, ruleId: 'edit-mismatch' });
    assert.equal(checkpoints.length, 5);

    // 4 valid proposed_next_action checkpoints + 1 checkpoint with a length-truncated arm (evaluation_basis: null)
    const truncatedScreen = await screenRuleCheckpoints({
      ruleId: 'edit-mismatch',
      checkpoints,
      config: { minCheckpoints: 5 },
      runner: ({ checkpoint, enabled }) => {
        if (checkpoint.task_id === 'task-5' && !enabled) {
          return { status: 'unknown', converted: null, evaluation_basis: null, detail: 'Incomplete continuation (length)' };
        }
        return { converted: enabled, evaluation_basis: 'proposed_next_action', spend_usd: 0.001 };
      },
    });
    assert.equal(truncatedScreen.valid_checkpoints, 4);
    assert.equal(truncatedScreen.errored_checkpoints, 1);
    assert.equal(truncatedScreen.evaluation_basis, 'proposed_next_action');
    assert.equal(truncatedScreen.verdict, 'inconclusive');
    assert.doesNotMatch(truncatedScreen.reason, /same behavior/i);

    // Genuinely mixed valid bases (proposed_next_action + executed_tool_results) still report 'mixed'
    const mixedScreen = await screenRuleCheckpoints({
      ruleId: 'edit-mismatch',
      checkpoints,
      config: { minCheckpoints: 5 },
      runner: ({ checkpoint, enabled }) => ({
        converted: enabled,
        evaluation_basis: checkpoint.task_id === 'task-5' ? 'executed_tool_results' : 'proposed_next_action',
        spend_usd: 0.001,
      }),
    });
    assert.equal(mixedScreen.evaluation_basis, 'mixed');
    assert.equal(mixedScreen.verdict, 'inconclusive');
    assert.match(mixedScreen.reason, /same behavior/i);

    // Zero valid evaluated bases report null
    const allInvalidScreen = await screenRuleCheckpoints({
      ruleId: 'edit-mismatch',
      checkpoints: checkpoints.slice(0, 2),
      config: { minCheckpoints: 2 },
      runner: () => ({ status: 'unknown', converted: null, evaluation_basis: null, detail: 'Incomplete continuation (length)' }),
    });
    assert.equal(allInvalidScreen.valid_checkpoints, 0);
    assert.equal(allInvalidScreen.evaluation_basis, null);
  });
});

describe('Paired Full-Run Analyzer (@pathguided/agent-eval)', () => {
  function makePairedRuns(taskSpecs, { spendA = 0.5, spendB = 0.5, repeats = 3 } = {}) {
    const runs = [];
    for (let i = 0; i < taskSpecs.length; i += 1) {
      const spec = taskSpecs[i];
      const taskId = `task-${String(i + 1).padStart(2, '0')}`;
      for (let r = 1; r <= repeats; r += 1) {
        const passA = Array.isArray(spec.a) ? spec.a[r - 1] : spec.a;
        const passB = Array.isArray(spec.b) ? spec.b[r - 1] : spec.b;
        runs.push(
          {
            task_id: taskId,
            repeat: r,
            arm: 'enabled',
            pass: Boolean(passA),
            spend_usd: spec.spendA ?? spendA,
            wall_ms: 12_000,
            active_rule_ids: ['edit-mismatch', 'batch-calls', 'missing-path'],
            records: spec.recordsA ?? [],
          },
          {
            task_id: taskId,
            repeat: r,
            arm: 'disabled',
            pass: Boolean(passB),
            spend_usd: spec.spendB ?? spendB,
            wall_ms: 11_000,
            active_rule_ids: ['batch-calls', 'missing-path'],
            records: spec.recordsB ?? [],
          },
        );
      }
    }
    return runs;
  }

  function makeSubRecord({ sessionId, ruleId, turn, status, suppressionReason = null, consumerRuleId = null, delivered = false }) {
    return {
      schema_version: SCHEMA_VERSIONS.RECORD,
      record_id: `rec-${sessionId}-${ruleId}-${turn}`,
      session_id: sessionId,
      phase: 'build-1',
      role: 'build',
      mode: 'active',
      opportunity: {
        event_type: 'tool_result',
        turn,
        seq: turn,
        call_id: `c-${turn}`,
        rule_id: ruleId,
        pack_id: 'pathguided-universal',
        pack_layer: 'universal',
        pack_version: '2.0.0',
        engine_version: '2.0.0',
        model: 'deepseek/deepseek-v3.2',
        action_type: 'tell',
      },
      decision: {
        status,
        suppression_reason: suppressionReason,
        ...(consumerRuleId ? { budget_slot_consumer_rule_id: consumerRuleId } : {}),
      },
      delivery: {
        status: status === 'suppressed' ? 'not_attempted' : delivered ? 'delivered' : 'proposed',
        injected_bytes: delivered ? 60 : 0,
      },
      response: { status: 'none' },
      cost: { direct: { injected_bytes: delivered ? 60 : 0 }, total: null },
      trace: { incomplete: false, redacted: false, replayable: true },
    };
  }

  it('classifies benefit, tracks budget substitution, computes exact CPP incl. failed attempts, and is deterministic across seeds', () => {
    // 12 tasks x 3 repeats: enabled passes 30/36, disabled passes 18/36 (+33.3 pp lift)
    const specs = Array.from({ length: 12 }, (_, idx) => {
      const gainedTask = idx < 6;
      const recordsA = [
        makeSubRecord({ sessionId: `sA-${idx}`, ruleId: 'edit-mismatch', turn: 5, status: 'selected', delivered: true }),
        makeSubRecord({
          sessionId: `sA-${idx}`,
          ruleId: 'batch-calls',
          turn: 5,
          status: 'suppressed',
          suppressionReason: 'turn_budget_exhausted',
          consumerRuleId: 'edit-mismatch',
        }),
      ];
      const recordsB = [
        makeSubRecord({ sessionId: `sB-${idx}`, ruleId: 'batch-calls', turn: 5, status: 'selected', delivered: true }),
      ];
      return {
        a: gainedTask ? [1, 1, 1] : [1, 1, 0],
        b: gainedTask ? [0, 1, 0] : [1, 1, 0],
        spendA: 0.6,
        spendB: 0.5,
        recordsA,
        recordsB,
      };
    });

    const runs = makePairedRuns(specs);
    const a1 = analyzePairedRuns({
      runs,
      candidateRuleId: 'edit-mismatch',
      config: { resamples: 2000, seed: 1337, maxCppRatio: 1.2 },
    });
    const a2 = analyzePairedRuns({
      runs,
      candidateRuleId: 'edit-mismatch',
      config: { resamples: 2000, seed: 1337, maxCppRatio: 1.2 },
    });

    // Exact seeded determinism
    assert.deepEqual(a1, a2);
    assert.equal(a1.verdict, PAIRED_VERDICTS.BENEFIT);
    assert.equal(a1.verdict_order, 5);
    assert.equal(a1.primary.tasks_count, 12);
    assert.equal(a1.primary.pass_difference.tasks_gained, 6);
    assert.equal(a1.primary.pass_difference.tasks_lost, 0);
    assert.equal(a1.primary.pass_difference.tasks_tied, 6);
    assert.ok(a1.primary.pass_difference.point_estimate > 0.30);
    assert.ok(a1.primary.pass_difference.ci95.low > 0);
    assert.equal(a1.primary.pass_difference.paired_t_ci95.available, true);

    // CPP includes all failed attempts:
    // enabled: 36 * 0.6 = 21.6 total spend / 30 passes = 0.72
    // disabled: 36 * 0.5 = 18.0 total spend / 18 passes = 1.00
    assert.equal(a1.primary.arms.enabled.cpp_usd, 0.72);
    assert.equal(a1.primary.arms.disabled.cpp_usd, 1);
    assert.equal(a1.primary.cost_comparison.cpp_ratio, 0.72);
    assert.equal(a1.primary.cost_comparison.cpp_ratio_ci95.available, true);

    // Budget substitution: batch-calls was displaced 36 times (12 tasks * 3 repeats) and took all 36 freed slots
    assert.equal(a1.budget_substitution.candidate_deliveries_armA, 36);
    assert.equal(a1.budget_substitution.total_direct_displacements, 36);
    assert.equal(a1.budget_substitution.total_same_turn_substitutions, 36);
    assert.equal(a1.budget_substitution.by_rule['batch-calls'].extra_deliveries_when_disabled, 36);
    assert.equal(a1.budget_substitution.by_rule['batch-calls'].freed_budget_suppressions, 36);

    const md = renderPairedAnalysisMarkdown(a1);
    assert.ok(md.includes('`benefit`'));
    assert.ok(md.includes('Budget Substitution'));
    assert.ok(md.includes('batch-calls'));
  });

  it('compares both confidence bounds against the non-inferiority margin', () => {
    const compare = (misses) => {
      const specs = Array.from({ length: 10 }, (_, i) => ({
        a: Array.from({ length: 20 }, (_, r) => r >= misses(i)), b: true,
      }));
      const runs = makePairedRuns(specs, { repeats: 20 });
      for (const run of runs) delete run.active_rule_ids;
      return analyzePairedRuns({ runs, config: { nonInferiorityMargin: 0.05, resamples: 500 } });
    };
    assert.equal(compare(() => 0).verdict, PAIRED_VERDICTS.BENEFIT);
    assert.equal(compare(() => 1).verdict, PAIRED_VERDICTS.BENEFIT);
    assert.equal(compare(() => 2).verdict, PAIRED_VERDICTS.HARM);
    assert.equal(compare((i) => i % 2 ? 0 : 2).verdict, PAIRED_VERDICTS.NOT_ENOUGH_RUNS);
  });

  it('requires a registered cost ceiling for a candidate and applies the cost harm boundary first', () => {
    const candidateRuleId = 'edit-mismatch';
    const specs = Array.from({ length: 10 }, () => ({ a: true, b: [1, 0] }));
    const compare = (spendA, maxCppRatio) => analyzePairedRuns({
      runs: makePairedRuns(specs, { spendA, spendB: 1, repeats: 2 }),
      candidateRuleId, config: { resamples: 100, maxCppRatio },
    });
    assert.equal(compare(1).verdict, PAIRED_VERDICTS.NOT_ENOUGH_RUNS);
    assert.equal(compare(1, 0.5).verdict, PAIRED_VERDICTS.BENEFIT);
    assert.equal(compare(1, 0.49).verdict, PAIRED_VERDICTS.NOT_ENOUGH_RUNS);
    assert.equal(compare(5, 1).verdict, PAIRED_VERDICTS.HARM);
  });

  it('withholds a verdict for a missing toggle, unmatched rules or missing paired repeats', () => {
    const runs = makePairedRuns(Array.from({ length: 10 }, () => ({ a: true, b: [1, 0] })), { repeats: 2 });
    const check = (input, repeats) => analyzePairedRuns({
      runs: input, candidateRuleId: 'edit-mismatch', config: { resamples: 100, maxCppRatio: 1, repeats },
    });
    assert.equal(check(runs).verdict, PAIRED_VERDICTS.BENEFIT);
    for (const [index, ids] of [[0, runs[1].active_rule_ids], [1, runs[0].active_rule_ids], [1, undefined]]) {
      const changed = structuredClone(runs);
      changed[index].active_rule_ids = ids;
      assert.equal(check(changed).integrity.other_rules_mismatches, 1);
    }
    assert.equal(check(runs.slice(0, -2)).verdict_order, 1);
    assert.equal(check(runs, 3).verdict_order, 1);
    assert.throws(() => analyzePairedRuns({ pairs: [{ task_id: 'empty' }] }), /neither arm/);
    assert.equal(check([...runs, ...runs.slice(0, 2).map((r) => ({ ...r, repeat: '1' }))]).verdict_order, 1);
  });

  it('separates replay selections from deliveries and confines substitutions to a phase', () => {
    const candidateRuleId = 'edit-mismatch';
    const make = (ruleId, fields) => makeSubRecord({ sessionId: 'test', ruleId, turn: 3, ...fields });
    const candidate = make(candidateRuleId, { status: 'selected', delivered: true });
    const replay = { ...make(candidateRuleId, { status: 'selected' }), mode: 'replay' };
    const suppression = make('other', { status: 'suppressed', suppressionReason: 'turn_budget_exhausted' });
    const delivered = make('other', { status: 'selected', delivered: true });
    const analysis = analyzePairedRuns({
      candidateRuleId, config: { resamples: 100 },
      runs: makePairedRuns([
        { a: 1, b: 1, recordsA: [replay, suppression], recordsB: [delivered] },
        { a: 1, b: 1, recordsA: [candidate, candidate, suppression], recordsB: [{ ...delivered, phase: 'review-1' }] },
      ], { repeats: 1 }),
    });
    assert.equal(analysis.budget_substitution.candidate_selected_armA, 2);
    assert.equal(analysis.budget_substitution.candidate_deliveries_armA, 1);
    assert.equal(analysis.budget_substitution.total_same_turn_substitutions, 0);
  });

  it('classifies harm, retire_no_practical_benefit, and not_enough_runs accurately', () => {
    // 1. Harm: 12 tasks where enabled clearly regresses vs disabled
    const harmSpecs = Array.from({ length: 12 }, (_, i) => ({
      a: i < 8 ? [0, 0, 1] : [1, 1, 1],
      b: [1, 1, 1],
    }));
    const harmRes = analyzePairedRuns({
      runs: makePairedRuns(harmSpecs),
      candidateRuleId: 'edit-mismatch',
      config: { resamples: 2000, seed: 7 },
    });
    assert.equal(harmRes.verdict, PAIRED_VERDICTS.HARM);
    assert.equal(harmRes.verdict_order, 4);
    assert.ok(harmRes.primary.pass_difference.ci95.high < 0);

    // 1b. Interim 99% harm boundary stop -> Order 2 harm
    const interimHarm = analyzePairedRuns({
      runs: makePairedRuns(harmSpecs),
      candidateRuleId: 'edit-mismatch',
      config: { resamples: 500, seed: 7, interimHarmStopped: true },
    });
    assert.equal(interimHarm.verdict, PAIRED_VERDICTS.HARM);
    assert.equal(interimHarm.verdict_order, 2);

    // 2. Retire (no practical benefit): identical pass rates on enough tasks to rule out a 5 pp gain
    const flatSpecs = Array.from({ length: 80 }, (_, i) => ({
      a: i % 2 === 0 ? [1, 1, 1] : [0, 1, 0],
      b: i % 2 === 0 ? [1, 1, 1] : [0, 1, 0],
    }));
    const retireRes = analyzePairedRuns({
      runs: makePairedRuns(flatSpecs),
      candidateRuleId: 'edit-mismatch',
      config: { resamples: 2000, seed: 7 },
    });
    assert.equal(retireRes.verdict, PAIRED_VERDICTS.RETIRE_NO_PRACTICAL_BENEFIT);
    assert.equal(retireRes.verdict_order, 6);
    const tooFewTied = analyzePairedRuns({
      runs: makePairedRuns(flatSpecs.slice(0, 20)),
      candidateRuleId: 'edit-mismatch',
      config: { resamples: 2000, seed: 7 },
    });
    assert.equal(tooFewTied.verdict, PAIRED_VERDICTS.NOT_ENOUGH_RUNS);

    // 3. Not enough runs: fewer than 10 tasks
    const smallRes = analyzePairedRuns({
      runs: makePairedRuns(Array.from({ length: 6 }, () => ({ a: [1, 1, 1], b: [0, 0, 0] }))),
      candidateRuleId: 'edit-mismatch',
      config: { resamples: 1000, seed: 7 },
    });
    assert.equal(smallRes.verdict, PAIRED_VERDICTS.NOT_ENOUGH_RUNS);
    assert.equal(smallRes.verdict_order, 1);

    // 3b. Incomplete registered schedule blocks positive claim -> Order 3 not_enough_runs
    const incompleteSched = analyzePairedRuns({
      runs: makePairedRuns(Array.from({ length: 12 }, () => ({ a: [1, 1, 1], b: [0, 0, 0] }))),
      candidateRuleId: 'edit-mismatch',
      config: { resamples: 500, seed: 7, scheduleComplete: false, stopReason: 'funding_stop' },
    });
    assert.equal(incompleteSched.verdict, PAIRED_VERDICTS.NOT_ENOUGH_RUNS);
    assert.equal(incompleteSched.verdict_order, 3);

    // 4. Not enough runs: wide ambiguous CI straddling 0 across 10 noisy tasks
    const noisySpecs = [
      { a: [1, 1, 1], b: [0, 0, 0] },
      { a: [1, 1, 1], b: [0, 0, 0] },
      { a: [0, 0, 0], b: [1, 1, 1] },
      { a: [1, 0, 0], b: [0, 1, 0] },
      { a: [0, 1, 0], b: [1, 0, 0] },
      { a: [1, 1, 0], b: [0, 0, 1] },
      { a: [0, 0, 1], b: [1, 1, 0] },
      { a: [1, 1, 1], b: [1, 1, 1] },
      { a: [0, 0, 0], b: [0, 0, 0] },
      { a: [1, 0, 1], b: [0, 1, 0] },
    ];
    const noisyRes = analyzePairedRuns({
      runs: makePairedRuns(noisySpecs),
      candidateRuleId: 'edit-mismatch',
      config: { resamples: 2000, seed: 7 },
    });
    assert.equal(noisyRes.verdict, PAIRED_VERDICTS.NOT_ENOUGH_RUNS);
    assert.equal(noisyRes.verdict_order, 7);
    assert.ok(noisyRes.precision_guidance.estimated_tasks_for_target_width > 10);
  });

  it('scores the final retry, retains all spend and drops only unrecovered pairs from sensitivity', () => {
    const runs = makePairedRuns(Array.from({ length: 10 }, () => ({ a: true, b: true })), { repeats: 1 });
    Object.assign(runs[0], { infra_error: true, unrecovered_infra_error: false, spend_usd: 1.5 });
    runs[2].unrecovered_infra_error = true;
    runs[4].within_budget = false;
    runs[6].workflow_complete = false;
    const analysis = analyzePairedRuns({ runs, candidateRuleId: 'edit-mismatch', config: { resamples: 100 } });
    const faults = analysis.integrity.infra_errors.enabled;
    assert.equal(faults.raw_count, 2);
    assert.equal(faults.count, 1);
    assert.equal(analysis.primary.arms.enabled.total_passes, 7);
    assert.equal(analysis.primary.arms.enabled.total_spend_usd, 6);
    assert.equal(analysis.infra_sensitivity.runs_per_arm, 9);
    assert.equal(analysis.infra_sensitivity.arms.enabled.total_passes, 7);
    assert.equal(analysis.infra_sensitivity.arms.enabled.total_spend_usd, 5.5);
  });

  it('handles zero-pass CPP, missing spend, other-rules mismatch, and infra-error guards fail-closed', () => {
    // Zero-pass disabled arm => Infinity CPP and unavailable CPP ratio CI
    const zeroPassSpecs = Array.from({ length: 10 }, () => ({ a: [1, 1, 1], b: [0, 0, 0] }));
    const zpRes = analyzePairedRuns({
      runs: makePairedRuns(zeroPassSpecs),
      candidateRuleId: 'edit-mismatch',
      config: { resamples: 500, seed: 99 },
    });
    assert.equal(zpRes.primary.arms.disabled.cpp_usd, Infinity);
    assert.equal(zpRes.verdict, PAIRED_VERDICTS.NOT_ENOUGH_RUNS);
    assert.equal(zpRes.primary.cost_comparison.cpp_ratio, null);
    assert.equal(zpRes.primary.cost_comparison.cpp_ratio_ci95.available, false);
    assert.equal(zpRes.primary.cost_comparison.cpp_ratio_ci95.unavailable_resamples, 500);

    // Missing spend is never treated as zero -> integrity failure & null CPP
    const missingSpendRuns = makePairedRuns(Array.from({ length: 10 }, () => ({ a: [1, 1, 1], b: [0, 1, 0] })));
    delete missingSpendRuns[0].spend_usd;
    const msRes = analyzePairedRuns({
      runs: missingSpendRuns,
      candidateRuleId: 'edit-mismatch',
      config: { resamples: 500, seed: 99 },
    });
    assert.equal(msRes.verdict, PAIRED_VERDICTS.NOT_ENOUGH_RUNS);
    assert.equal(msRes.integrity.missing_spend_count, 1);
    assert.equal(msRes.primary.cost_comparison.spend_complete, false);
    assert.equal(msRes.primary.arms.enabled.cpp_usd, null);

    // Other rules mismatch triggers integrity failure -> not_enough_runs
    const mismatchRuns = makePairedRuns(Array.from({ length: 10 }, () => ({ a: [1, 1, 1], b: [0, 0, 0] })));
    mismatchRuns[0].active_rule_ids = ['edit-mismatch', 'different-rule'];
    const mmRes = analyzePairedRuns({
      runs: mismatchRuns,
      candidateRuleId: 'edit-mismatch',
      config: { resamples: 500, seed: 99 },
    });
    assert.equal(mmRes.verdict, PAIRED_VERDICTS.NOT_ENOUGH_RUNS);
    assert.equal(mmRes.integrity.other_rules_mismatches, 1);

    // Infra error imbalance (> 2 pp gap / > 5% rate) triggers Order 1 not_enough_runs + sensitivity report
    const infraRuns = makePairedRuns(Array.from({ length: 10 }, () => ({ a: [1, 1, 1], b: [0, 0, 0] })), { repeats: 1 });
    infraRuns[0].infra_error = true; // 1/10 = 10% in enabled, 0% in disabled
    const infraRes = analyzePairedRuns({
      runs: infraRuns,
      candidateRuleId: 'edit-mismatch',
      config: { resamples: 500, seed: 99 },
    });
    assert.equal(infraRes.verdict, PAIRED_VERDICTS.NOT_ENOUGH_RUNS);
    assert.equal(infraRes.integrity.infra_errors.degraded, true);
    assert.ok(infraRes.infra_sensitivity !== null);
    assert.equal(infraRes.infra_sensitivity.tasks_count, 9);
  });
});
