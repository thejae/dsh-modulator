import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ACTION_TYPES,
  CAPABILITY_FLAGS,
  CONTRACT_ERROR_CODES,
  DEFAULT_BUDGETS,
  DEFAULT_CONFLICT_RESOLUTION,
  DELIVERY_STATUSES,
  EVENT_TYPES,
  FINISH_STATUSES,
  INCOMPLETE_TRACE_REASONS,
  PACK_LAYERS,
  PACK_PRECEDENCE,
  RESPONSE_STATUSES,
  ROLES,
  SCHEMA_PATHS,
  SCHEMA_VERSIONS,
  SUPPRESSION_REASONS,
  assertImplementsAdapter,
  assertImplementsEngine,
  assertImplementsRecordSink,
  assertImplementsRegistry,
  canonicalJson,
  checkRuleCapabilities,
  commandMatch,
  computePackDigest,
  createMemoryRecordSink,
  createRegistry,
  createStubAdapter,
  createStubAdapterCapabilities,
  createStubEngine,
  createStubRegistry,
  extractTemplatePlaceholders,
  globMatch,
  interpolateFacts,
  loadAllSchemas,
  loadSchema,
  MODEL_GROUPS,
  matchesModelCondition,
  matchesModelPattern,
  normalizeModelId,
  parseModelId,
  requiredCapabilitiesForRule,
  validateAdapterCapabilities,
  validateEvent,
  validateRecord,
  validateRule,
  validateRulePack,
  validateRulePacksForActivation,
} from '../src/contracts/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = resolve(HERE, 'fixtures');

function loadFixture(name) {
  return JSON.parse(readFileSync(resolve(FIXTURES_DIR, name), 'utf8'));
}

describe('JSON Schema files in schema/', () => {
  it('loads all four v2 schemas with Draft 2020-12 metadata and unique $ids', () => {
    const schemas = loadAllSchemas();
    assert.deepEqual(Object.keys(schemas).sort(), ['adapterCapabilities', 'event', 'record', 'rulePack']);

    const ids = new Set();
    for (const [key, schema] of Object.entries(schemas)) {
      assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema', `${key} must use Draft 2020-12`);
      assert.match(schema.$id, /^https:\/\/pathguided\.ai\/schemas\/modulator-[a-z-]+\/v2\.json$/);
      assert.equal(schema.additionalProperties, false, `${key} root must reject unknown keys`);
      ids.add(schema.$id);
    }
    assert.equal(ids.size, 4);

    assert.equal(schemas.event.properties.schema_version.const, SCHEMA_VERSIONS.EVENT);
    assert.equal(schemas.rulePack.properties.schema_version.const, SCHEMA_VERSIONS.RULE_PACK);
    assert.equal(schemas.record.properties.schema_version.const, SCHEMA_VERSIONS.RECORD);
    assert.equal(schemas.adapterCapabilities.properties.schema_version.const, SCHEMA_VERSIONS.ADAPTER_CAPABILITIES);
  });

  it('keeps schema enums aligned with src/contracts/constants.mjs', () => {
    const eventSchema = loadSchema('event');
    assert.deepEqual(eventSchema.properties.role.enum, [...ROLES]);
    assert.deepEqual(eventSchema.properties.type.enum, [...EVENT_TYPES]);
    assert.deepEqual(eventSchema.properties.finish_status.enum, [...FINISH_STATUSES]);

    const packSchema = loadSchema('rulePack');
    assert.deepEqual(packSchema.properties.layer.enum, [...PACK_LAYERS]);
    const modelCondition = packSchema.$defs.modelCondition.oneOf.find((branch) => branch.type === 'object');
    assert.deepEqual(modelCondition.properties.exclude_group.enum, Object.keys(MODEL_GROUPS));

    const recordSchema = loadSchema('record');
    assert.deepEqual(recordSchema.$defs.delivery.properties.status.enum, [...DELIVERY_STATUSES]);
    assert.deepEqual(recordSchema.$defs.response.properties.status.enum, [...RESPONSE_STATUSES]);
    assert.deepEqual(recordSchema.$defs.decision.properties.suppression_reason.enum, [...SUPPRESSION_REASONS, null]);
    assert.deepEqual(recordSchema.$defs.trace.properties.incomplete_reasons.items.enum, [...INCOMPLETE_TRACE_REASONS]);

    const capSchema = loadSchema('adapterCapabilities');
    assert.deepEqual(capSchema.$defs.capabilities.required, [...CAPABILITY_FLAGS]);
    assert.deepEqual(Object.keys(capSchema.$defs.capabilities.properties), [...CAPABILITY_FLAGS]);
    assert.deepEqual(capSchema.$defs.conflictResolution.properties.pack_precedence.items.enum, [...PACK_PRECEDENCE]);
  });

  it('rejects unknown schema names in loadSchema()', () => {
    assert.throws(() => loadSchema('nonexistent'), /Unknown contract schema/);
    assert.ok(SCHEMA_PATHS.event.replaceAll('\\', '/').endsWith('schema/event.schema.json'));
  });
});

describe('Event format & validateEvent()', () => {
  // node --test --test-name-pattern='event schema limits' test/contracts.test.mjs
  it('enforces event schema limits on start reasons and Git observations', () => {
    const [start] = loadFixture('events.session.valid.json');
    assert.equal(validateEvent({ ...start, reason: 123 }).ok, false);
    for (const [field, limit] of [['changed_files', 4096], ['untracked_files', 4096], ['problems', 1000]]) {
      const event = { ...start, observations: { git: { [field]: ['x'.repeat(limit)] } } };
      assert.equal(validateEvent(event).ok, true, field);
      event.observations.git[field][0] += 'x';
      assert.equal(validateEvent(event).issues[0].path, `event.observations.git.${field}`);
    }
  });

  it('validates all golden session events (start, tool_call, tool_result, finish attempt/accepted/cancelled/timeout, chat)', () => {
    const events = loadFixture('events.session.valid.json');
    assert.ok(events.length >= 10);

    const finishStatuses = new Set();
    const eventTypes = new Set();
    const roles = new Set();

    for (const ev of events) {
      const res = validateEvent(ev);
      assert.equal(res.ok, true, `Event seq=${ev.seq} (${ev.type}) failed: ${res.errors.join('; ')}`);
      eventTypes.add(ev.type);
      roles.add(ev.role);
      if (ev.finish_status) finishStatuses.add(ev.finish_status);
    }

    assert.deepEqual([...eventTypes].sort(), [...EVENT_TYPES].sort());
    assert.deepEqual([...roles].sort(), [...ROLES].sort());
    assert.deepEqual([...finishStatuses].sort(), [...FINISH_STATUSES].sort());
  });

  it('rejects malformed, unknown-key, and cross-type invalid events fail-closed', () => {
    assert.equal(validateEvent(null).ok, false);
    assert.equal(validateEvent([]).ok, false);

    const [startEv, callEv, resultEv, , , finishEv] = loadFixture('events.session.valid.json');

    // Unknown top-level key
    const unknownKey = validateEvent({ ...startEv, extra_field: true });
    assert.equal(unknownKey.ok, false);
    assert.equal(unknownKey.issues[0].code, CONTRACT_ERROR_CODES.UNKNOWN_KEY);

    // Start missing model
    const noModel = { ...startEv };
    delete noModel.model;
    assert.equal(validateEvent(noModel).ok, false);

    // Start with forbidden tool field
    const startWithTool = validateEvent({ ...startEv, tool: 'bash' });
    assert.equal(startWithTool.ok, false);
    assert.equal(startWithTool.issues[0].code, CONTRACT_ERROR_CODES.INCOMPATIBLE_EVENT_FIELD);

    // tool_call missing call_id
    const callNoId = { ...callEv };
    delete callNoId.call_id;
    assert.equal(validateEvent(callNoId).ok, false);

    // tool_call with tool_result-only field is_error
    const callWithError = validateEvent({ ...callEv, is_error: false });
    assert.equal(callWithError.ok, false);
    assert.equal(callWithError.issues[0].code, CONTRACT_ERROR_CODES.INCOMPATIBLE_EVENT_FIELD);

    // tool_result missing is_error
    const resNoErr = { ...resultEv };
    delete resNoErr.is_error;
    assert.equal(validateEvent(resNoErr).ok, false);

    // finish missing finish_status
    const finNoStatus = { ...finishEv };
    delete finNoStatus.finish_status;
    assert.equal(validateEvent(finNoStatus).ok, false);

    // finish with non-null call_id
    const finWithCall = validateEvent({ ...finishEv, call_id: 'call-999' });
    assert.equal(finWithCall.ok, false);
    assert.equal(finWithCall.issues[0].code, CONTRACT_ERROR_CODES.INCOMPATIBLE_EVENT_FIELD);

    // Invalid role
    const badRole = validateEvent({ ...startEv, role: 'ambient' });
    assert.equal(badRole.ok, false);
    assert.equal(badRole.issues[0].code, CONTRACT_ERROR_CODES.INVALID_ENUM);
  });
});

describe('Model ID normalization & include/exclude matching', () => {
  it('normalizes router prefixes, provider prefixes, Bedrock vendor prefixes, and variant suffixes', () => {
    assert.equal(normalizeModelId('openrouter/deepseek/deepseek-v3.2:thinking'), 'deepseek-v3.2');
    assert.equal(normalizeModelId('isoquant/deepseek-v3.2'), 'deepseek-v3.2');
    assert.equal(normalizeModelId('deepseek/deepseek-v3.2:free'), 'deepseek-v3.2');
    assert.equal(normalizeModelId('openai/gpt-6-luna'), 'gpt-6-luna');
    assert.equal(normalizeModelId('bedrock/us.anthropic.claude-opus-4-6-v1:0'), 'claude-opus-4-6-v1');
    assert.equal(normalizeModelId('example/lenient-reviewer'), 'lenient-reviewer');

    const parsed = parseModelId('openrouter/deepseek/deepseek-v3.2:thinking');
    assert.equal(parsed.router, 'openrouter');
    assert.equal(parsed.provider, 'deepseek');
    assert.equal(parsed.canonical, 'deepseek-v3.2');
    assert.equal(parsed.variant, 'thinking');
  });

  it('evaluates include and exclude lists with exclude taking precedence', () => {
    const affordableOnly = { exclude: ['claude-opus-*', 'gpt-5*'] };
    assert.equal(matchesModelCondition(affordableOnly, 'openrouter/deepseek/deepseek-v3.2:thinking'), true);
    assert.equal(matchesModelCondition(affordableOnly, 'isoquant/deepseek-v3.2'), true);
    assert.equal(matchesModelCondition(affordableOnly, 'anthropic/claude-opus-4-6'), false);
    assert.equal(matchesModelCondition(affordableOnly, 'bedrock/us.anthropic.claude-opus-4-6-v1:0'), false);
    assert.equal(matchesModelCondition(affordableOnly, 'openrouter/openai/gpt-5.2:high'), false);

    const includeWithOverrideExclude = {
      include: ['deepseek-*', 'gpt-*'],
      exclude: ['gpt-5*'],
    };
    assert.equal(matchesModelCondition(includeWithOverrideExclude, 'openrouter/deepseek/deepseek-chat'), true);
    assert.equal(matchesModelCondition(includeWithOverrideExclude, 'openai/gpt-6-luna'), true);
    assert.equal(matchesModelCondition(includeWithOverrideExclude, 'openai/gpt-5.2'), false);
    assert.equal(matchesModelCondition(includeWithOverrideExclude, 'anthropic/claude-sonnet-4-5'), false);

    // Single string pattern matches across routers/prefixes
    assert.equal(matchesModelCondition('openai/gpt-6-luna', 'openrouter/openai/gpt-6-luna:thinking'), true);
    assert.equal(matchesModelCondition('openai/gpt-6-luna', 'gpt-6-luna'), true);

    // Prefix-scoped wildcard does not collapse to match-all
    assert.equal(matchesModelPattern('anthropic/*', 'openrouter/anthropic/claude-opus-4-6'), true);
    assert.equal(matchesModelPattern('anthropic/*', 'openai/gpt-5.2'), false);
  });

  // node --test --test-name-pattern='model group' test/contracts.test.mjs
  it('combines a model group with include and exclude lists', () => {
    const condition = { include: ['claude-*', 'deepseek-*'], exclude: ['deepseek-chat'], exclude_group: 'frontier' };
    assert.equal(matchesModelCondition(condition, 'anthropic/claude-haiku-4-5'), true);
    assert.equal(matchesModelCondition(condition, 'anthropic/claude-opus-4-6'), false);
    assert.equal(matchesModelCondition(condition, 'deepseek/deepseek-chat'), false);
    assert.equal(matchesModelCondition(condition, 'openai/gpt-4o-mini'), false);
  });

  it('rejects a pack with an unknown model group and never runs its rule', () => {
    const pack = loadFixture('pack.universal.valid.json');
    delete pack.digest;
    for (const exclude_group of ['fronteir', 'toString', ['frontier'], null]) {
      pack.rules[0].when.model = { exclude_group };
      assert.deepEqual(
        validateRulePack(pack).issues.map(({ code, path }) => [code, path.split('.').at(-1)]),
        [[CONTRACT_ERROR_CODES.INVALID_ENUM, 'exclude_group']],
        String(exclude_group),
      );
      assert.equal(matchesModelCondition({ exclude_group }, 'deepseek/deepseek-chat'), false);
    }
  });
});

describe('Patterns, bounded untrusted fact interpolation, and pack digest', () => {
  it('matches globs and multiline commands safely', () => {
    assert.equal(globMatch('**/*.sql', 'schema.sql'), true);
    assert.equal(globMatch('**/*.sql', 'db/migrations/001.sql'), true);
    assert.equal(globMatch('db/migrations/**', 'db/migrations/001_init.sql'), true);
    assert.equal(globMatch('db/migrations/**', './db/migrations/nested/002.sql'), true);
    assert.equal(globMatch('db/migrations/**', 'src/index.ts'), false);
    assert.equal(globMatch('src/**/*.ts', 'src\\app\\main.ts'), true);

    assert.equal(commandMatch('psql *', 'psql <<SQL\nSELECT 1;\nSQL'), true);
    assert.equal(commandMatch('npm test*', 'pytest -q'), false);
    assert.equal(commandMatch('node scripts/check.mjs', String.raw`node scripts\check.mjs`), false);
  });

  it('extracts valid placeholders and flags malformed braces', () => {
    assert.deepEqual(extractTemplatePlaceholders('See {current} and {nearby}.'), {
      placeholders: ['current', 'nearby'],
      malformed: [],
    });
    const bad1 = extractTemplatePlaceholders('Bad {review-brief}');
    assert.deepEqual(bad1.malformed, ['{review-brief}']);
    const bad2 = extractTemplatePlaceholders('Unclosed {facts');
    assert.deepEqual(bad2.malformed, ['{']);
  });

  it('interpolates untrusted facts in a single pass with strict UTF-8 byte bounds', () => {
    // Injection resistance: `{secret}` inside tool output must NOT expand on a second pass
    const injection = interpolateFacts('Current:\n{current}', {
      current: 'literal {secret} text\0with nul',
      secret: 'TOP_SECRET',
    });
    assert.equal(injection.text, 'Current:\nliteral {secret} textwith nul');
    assert.doesNotMatch(injection.text, /TOP_SECRET/);

    // Bounded untrusted output
    const huge = 'x'.repeat(500);
    const bounded = interpolateFacts('Output: {current}', { current: huge }, { maxFactBytes: 64 });
    assert.deepEqual(bounded.truncatedFacts, ['current']);
    assert.ok(bounded.text.endsWith('... [truncated]'));
    assert.ok(Buffer.byteLength(bounded.text, 'utf8') <= 64 + Buffer.byteLength('Output: ', 'utf8'));

    // Missing fact fallback
    const missing = interpolateFacts('Nearby: {nearby}', {});
    assert.deepEqual(missing.missingFacts, ['nearby']);
    assert.equal(missing.text, 'Nearby: [unavailable]');
  });

  it('computes deterministic canonical pack digests independent of key order and embedded digest', () => {
    const packA = loadFixture('pack.team.valid.json');
    const digest1 = computePackDigest(packA);
    assert.equal(packA.digest, digest1);

    // Reorder keys and alter embedded digest; computed digest must be identical
    const reordered = {
      rules: packA.rules,
      owner: packA.owner,
      version: packA.version,
      layer: packA.layer,
      pack_id: packA.pack_id,
      schema_version: packA.schema_version,
      description: packA.description,
      disabled_rules: packA.disabled_rules,
      digest: 'sha256:' + '0'.repeat(64),
    };
    assert.equal(computePackDigest(reordered), digest1);
    assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
  });
});

describe('Rule packs, fail-closed validation, capability checks, and activation resolution', () => {
  const registry = createStubRegistry();
  const fullCaps = loadFixture('adapter-capabilities.valid.json');
  const limitedCaps = loadFixture('adapter-capabilities.limited.json');

  // node --test --test-name-pattern='requires executable' test/contracts.test.mjs
  it('requires executable references and adapter support at activation', () => {
    const preview = createStubRegistry();
    preview.registerTransform({ name: 'preview', targets: ['input'] });
    const pack = loadFixture('pack.universal.valid.json');
    delete pack.digest;
    const cases = [
      [{ when: { event: 'tool_result', detector: 'unimplemented_preview_detector' }, do: { tell: 'Hello' } }, 'UNKNOWN_DETECTOR'],
      [{ when: { event: 'start' }, do: { tell: 'Hello' }, expect: { detector: 'unimplemented_preview_detector' } }, 'UNKNOWN_DETECTOR'],
      [{ when: { event: 'tool_call' }, do: { change: 'preview' } }, 'UNKNOWN_TRANSFORM'],
    ];
    for (const [rule, code] of cases) {
      pack.rules = [{ id: 'preview-rule', ...rule }];
      assert.equal(validateRulePack(pack, { registry: preview }).ok, true);
      const result = validateRulePacksForActivation([pack], { registry: preview, capabilities: fullCaps });
      assert.deepEqual(result.activeRules, []);
      assert.equal(result.issues[0].code, code);
    }
    pack.rules = [{ id: 'requires-tell', when: { event: 'start', detector: 'always' }, do: { tell: 'Hello' } }];
    assert.equal(validateRulePacksForActivation([pack], { capabilities: fullCaps }).issues[0].code, 'UNKNOWN_DETECTOR');
    assert.equal(validateRulePacksForActivation([pack], { registry }).issues[0].code, 'UNSUPPORTED_CAPABILITY');
  });

  // node --test --test-name-pattern='malformed rule entries' test/contracts.test.mjs
  it('attributes malformed rule entries to their index without throwing', () => {
    const pack = loadFixture('pack.universal.valid.json');
    delete pack.digest;
    pack.rules = [pack.rules[0], null];
    const result = validateRulePacksForActivation([pack], { registry, capabilities: fullCaps });
    assert.equal(result.ok, false);
    assert.deepEqual(result.activeRules, []);
    assert.match(result.issues[0].path, /rules\[1\]$/);
    assert.deepEqual(result.explain.map((entry) => entry.status), ['rejected']);
  });

  // node --test --test-name-pattern='peer pack' test/contracts.test.mjs
  it('keeps peer pack disablement independent of pack names', () => {
    const pack = loadFixture('pack.universal.valid.json');
    const rule = pack.rules[0];
    delete pack.digest;
    pack.rules = [rule];
    for (const pack_id of ['aaa', 'zzz']) {
      const peer = { ...pack, pack_id, rules: [], disabled_rules: [rule.id] };
      const result = validateRulePacksForActivation([peer, pack], { registry, capabilities: fullCaps });
      assert.deepEqual(result.activeRules.map((entry) => entry.rule.id), [rule.id]);
      assert.deepEqual(result.explain.map((entry) => entry.status), ['active']);
    }
    pack.disabled_rules = [rule.id];
    const disabled = validateRulePacksForActivation([pack], { registry, capabilities: fullCaps });
    assert.equal(disabled.ok, true);
    assert.deepEqual(disabled.activeRules, []);
    assert.equal(disabled.explain[0].status, 'disabled');
  });

  it('validates all three golden valid packs (universal, stack, team) with registry and full capabilities', () => {
    for (const file of ['pack.universal.valid.json', 'pack.stack.valid.json', 'pack.team.valid.json']) {
      const pack = loadFixture(file);
      const res = validateRulePack(pack, {
        registry,
        capabilities: fullCaps,
        requireDetectorImpl: true,
      });
      assert.equal(res.ok, true, `${file} failed: ${res.errors.join('; ')}`);
    }
  });

  it('rejects every invalid rule fixture fail-closed with expected code and rule ID attribution', () => {
    const cases = loadFixture('rules.invalid.json');
    assert.ok(cases.length >= 20);

    for (const tc of cases) {
      const res = validateRule(tc.rule, {
        requirePackField: true,
        registry: tc.requires_registry ? registry : undefined,
        requireDetectorImpl: tc.require_detector_impl === true,
        capabilities: tc.requires_limited_capabilities ? limitedCaps : undefined,
      });
      assert.equal(res.ok, false, `Expected invalid rule case "${tc.name}" to fail`);
      const codes = res.issues.map((i) => i.code);
      assert.ok(
        codes.includes(tc.expected_code),
        `Case "${tc.name}": expected code ${tc.expected_code}, got [${codes.join(', ')}] (${res.errors.join('; ')})`,
      );
      if (tc.rule.id) {
        assert.ok(
          res.issues.some((i) => i.rule_id === tc.rule.id),
          `Case "${tc.name}": expected issue to attribute rule_id "${tc.rule.id}"`,
        );
      }
    }
  });

  it('maps rules to exact required adapter capabilities and refuses to downgrade refusals', () => {
    const teamPack = loadFixture('pack.team.valid.json');
    const migrationRule = teamPack.rules[0];
    assert.deepEqual(requiredCapabilitiesForRule(migrationRule).sort(), ['refuse_finish', 'tell']);

    const limitedCheck = checkRuleCapabilities(migrationRule, limitedCaps);
    assert.equal(limitedCheck.ok, false);
    assert.deepEqual(limitedCheck.missing, ['refuse_finish']);
    assert.equal(limitedCheck.issues[0].code, CONTRACT_ERROR_CODES.UNSUPPORTED_CAPABILITY);

    // do.review accepts role "build" or ["build"], and rejects non-build or multi-role arrays
    const reviewBuildArr = validateRule(
      {
        id: 'review-build-array',
        pack: 'universal',
        when: { event: 'finish', role: ['build'], detector: 'diff_not_reviewed' },
        do: { review: '{review_brief}' },
      },
      { requirePackField: true, registry, capabilities: fullCaps },
    );
    assert.equal(reviewBuildArr.ok, true);

    const reviewMultiRole = validateRule(
      {
        id: 'review-multi-role',
        pack: 'universal',
        when: { event: 'finish', role: ['build', 'review'], detector: 'diff_not_reviewed' },
        do: { review: '{review_brief}' },
      },
      { requirePackField: true, registry, capabilities: fullCaps },
    );
    assert.equal(reviewMultiRole.ok, false);
    assert.ok(reviewMultiRole.issues.some((i) => i.code === CONTRACT_ERROR_CODES.INCOMPATIBLE_ROLE_ACTION));
  });

  it('rejects tampered pack digests and rule/pack layer mismatches', () => {
    const teamPack = loadFixture('pack.team.valid.json');
    const tampered = structuredClone(teamPack);
    tampered.rules[0].do.tell = 'Modified text without renewing digest.';
    const digestRes = validateRulePack(tampered, { registry });
    assert.equal(digestRes.ok, false);
    assert.ok(digestRes.issues.some((i) => i.code === CONTRACT_ERROR_CODES.INVALID_DIGEST));

    const wrongLayer = structuredClone(teamPack);
    delete wrongLayer.digest;
    wrongLayer.rules[0].pack = 'universal';
    const layerRes = validateRulePack(wrongLayer, { registry });
    assert.equal(layerRes.ok, false);
    assert.ok(layerRes.issues.some((i) => i.code === CONTRACT_ERROR_CODES.LAYER_MISMATCH));
  });

  it('resolves overrides (team > stack > universal), explicit disablement, explain, and deterministic sort', () => {
    const universal = loadFixture('pack.universal.valid.json');
    const stack = loadFixture('pack.stack.valid.json');
    const team = loadFixture('pack.team.valid.json');

    const res = validateRulePacksForActivation([universal, stack, team], {
      registry,
      capabilities: fullCaps,
      requireDetectorImpl: true,
      approvedTeamDigests: [team.digest],
    });
    assert.equal(res.ok, true, res.errors.join('; '));

    // batch-calls was defined in universal, overridden in stack, and disabled in team
    assert.equal(res.activeRules.some((r) => r.rule.id === 'batch-calls'), false);
    assert.ok(
      res.explain.some((e) => e.rule_id === 'batch-calls' && e.status === 'overridden' && e.pack_layer === 'universal'),
    );
    assert.ok(
      res.explain.some((e) => e.rule_id === 'batch-calls' && e.status === 'disabled' && e.pack_layer === 'stack'),
    );

    // Verify deterministic order: team -> stack -> universal, then stable rule ID
    const order = res.activeRules.map((r) => `${r.pack_layer}:${r.rule.id}`);
    assert.deepEqual(order, [
      'team:migration-needs-rollback',
      'stack:ts-typecheck-after-edit',
      'universal:block-root-traversal',
      'universal:edit-mismatch',
      'universal:environment-facts',
      'universal:fresh-self-review',
      'universal:offload-large-output',
      'universal:widen-narrow-read',
    ]);
  });

  it('rejects same-layer collisions even when a higher layer masks the rule ID (Step 3)', () => {
    const universalA = loadFixture('pack.universal.valid.json');
    const universalB = {
      schema_version: SCHEMA_VERSIONS.RULE_PACK,
      pack_id: 'other-universal',
      layer: 'universal',
      version: '1.0.0',
      owner: 'other',
      rules: [
        {
          id: 'batch-calls',
          pack: 'universal',
          when: { event: 'tool_result' },
          do: { tell: 'Colliding rule in same layer.' },
        },
      ],
    };
    const team = loadFixture('pack.team.valid.json'); // disables batch-calls at team layer!

    const res = validateRulePacksForActivation([universalA, universalB, team], {
      registry,
      capabilities: fullCaps,
      approvedTeamDigests: [team.digest],
      requireDetectorImpl: true,
    });
    assert.equal(res.ok, false);
    assert.ok(res.issues.some((i) => i.code === CONTRACT_ERROR_CODES.DUPLICATE_RULE_ID && i.rule_id === 'batch-calls'));
  });

  it('enforces repository team-pack digest approval fail-closed (reject or skip with warning)', () => {
    const universal = loadFixture('pack.universal.valid.json');
    const team = loadFixture('pack.team.valid.json');

    const implicit = validateRulePacksForActivation([team], { registry, capabilities: fullCaps });
    assert.equal(implicit.issues[0].code, CONTRACT_ERROR_CODES.UNAPPROVED_PACK);

    const approved = validateRulePacksForActivation([team], {
      registry, capabilities: fullCaps, approvedTeamDigests: [team.digest],
    });
    const message = team.rules[0].do.tell;
    team.rules[0].do.tell = 'Changed after approval';
    assert.equal(approved.activeRules[0].rule.do.tell, message);
    assert.equal(approved.activeRules[0].pack_digest, team.digest);
    team.rules[0].do.tell = message;

    // Strict rejection when digest is not approved
    const strict = validateRulePacksForActivation([universal, team], {
      registry,
      capabilities: fullCaps,
      approvedTeamDigests: [],
    });
    assert.equal(strict.ok, false);
    assert.ok(strict.issues.some((i) => i.code === CONTRACT_ERROR_CODES.UNAPPROVED_PACK));

    // Non-interactive fail-closed skip with warning
    const skipped = validateRulePacksForActivation([universal, team], {
      registry,
      capabilities: fullCaps,
      approvedTeamDigests: [],
      skipUnapprovedTeamPacks: true,
    });
    assert.equal(skipped.ok, true);
    assert.equal(skipped.warnings.length, 1);
    assert.match(skipped.warnings[0], /unapproved team pack/i);
    assert.equal(skipped.activeRules.some((r) => r.pack_layer === 'team'), false);
    assert.ok(
      skipped.explain.some((e) => e.rule_id === 'migration-needs-rollback' && e.status === 'rejected' && e.reason === 'unapproved_pack'),
    );
  });

  it('allows activating on a limited adapter when unsupported rules are explicitly disabled, and fails closed otherwise', () => {
    const universal = loadFixture('pack.universal.valid.json');

    // Without disabling unsupported rules, limited adapter rejects activation fail-closed
    const rejected = validateRulePacksForActivation([universal], {
      registry,
      capabilities: limitedCaps,
      requireDetectorImpl: true,
    });
    assert.equal(rejected.ok, false);
    assert.ok(rejected.issues.some((i) => i.code === CONTRACT_ERROR_CODES.UNSUPPORTED_CAPABILITY));
    assert.ok(rejected.explain.some((e) => e.rule_id === 'fresh-self-review' && e.status === 'rejected'));

    // With team pack disabling rules that need refuse_call / change_input / isolated_review, remaining rules activate
    const disableUnsupported = {
      schema_version: SCHEMA_VERSIONS.RULE_PACK,
      pack_id: 'limited-adapter-overrides',
      layer: 'team',
      version: '1.0.0',
      owner: 'acme',
      disabled_rules: ['block-root-traversal', 'widen-narrow-read', 'fresh-self-review'],
      rules: [],
    };
    const allowed = validateRulePacksForActivation([universal, disableUnsupported], {
      registry,
      capabilities: limitedCaps,
      approvedTeamDigests: [computePackDigest(disableUnsupported)],
      requireDetectorImpl: true,
    });
    assert.equal(allowed.ok, true, allowed.errors.join('; '));
    assert.deepEqual(
      allowed.activeRules.map((r) => r.rule.id),
      ['batch-calls', 'edit-mismatch', 'environment-facts', 'offload-large-output'],
    );
  });
});

describe('Intervention Record format & validateRecord()', () => {
  // node --test --test-name-pattern='interrupted obligations' test/contracts.test.mjs
  it('rejects passing responses and cleared finish gates for interrupted obligations', () => {
    const [rec] = loadFixture('records.valid.json');
    for (const reason of ['cancelled', 'timeout', 'missing_observations']) {
      rec.trace = { ...rec.trace, incomplete: true, incomplete_reasons: [reason] };
      for (const status of ['within_window', 'late_pass', 'miss']) {
        rec.response = { status, cleared_finish_gate: false };
        assert.equal(validateRecord(rec).ok, false, `${reason} / ${status}`);
      }
      rec.response = { status: 'unknown', cleared_finish_gate: true };
      assert.equal(validateRecord(rec).ok, false);
      rec.response.cleared_finish_gate = false;
      assert.equal(validateRecord(rec).ok, true);
      rec.trace.incomplete = false;
      assert.equal(validateRecord(rec).ok, false);
    }
  });

  it('validates all golden records covering all 7 response states, all 4 delivery states, costs, and incomplete markers', () => {
    const records = loadFixture('records.valid.json');
    const responses = new Set();
    const deliveries = new Set();
    const modes = new Set();
    let sawIncomplete = false;
    let sawRedacted = false;
    let sawCacheHitShare = false;

    for (const rec of records) {
      const res = validateRecord(rec);
      assert.equal(res.ok, true, `Record ${rec.record_id} failed: ${res.errors.join('; ')}`);
      responses.add(rec.response.status);
      deliveries.add(rec.delivery.status);
      modes.add(rec.mode);
      if (rec.trace.incomplete) sawIncomplete = true;
      if (rec.trace.redacted) sawRedacted = true;
      if (typeof rec.cost.direct.cache_hit_share === 'number') sawCacheHitShare = true;
    }

    assert.deepEqual([...responses].sort(), [...RESPONSE_STATUSES].sort());
    assert.deepEqual([...deliveries].sort(), [...DELIVERY_STATUSES].sort());
    assert.deepEqual([...modes].sort(), ['active', 'replay', 'silent']);
    assert.equal(sawIncomplete, true);
    assert.equal(sawRedacted, true);
    assert.equal(sawCacheHitShare, true);
  });

  it('rejects record invariant violations fail-closed', () => {
    const [validRec] = loadFixture('records.valid.json');

    // Suppressed without suppression_reason
    const supNoReason = structuredClone(validRec);
    supNoReason.decision = { status: 'suppressed', suppression_reason: null };
    supNoReason.delivery = { status: 'not_attempted', injected_bytes: 0 };
    supNoReason.cost.direct.injected_bytes = 0;
    assert.equal(validateRecord(supNoReason).ok, false);

    // Silent and replay modes only allow delivery.status of proposed or not_attempted (reject delivered and failed)
    const silentDelivered = structuredClone(validRec);
    silentDelivered.mode = 'silent';
    assert.equal(validateRecord(silentDelivered).ok, false);

    const silentFailed = structuredClone(validRec);
    silentFailed.mode = 'silent';
    silentFailed.delivery = { status: 'failed', failure_reason: 'err', injected_bytes: 0 };
    silentFailed.cost.direct.injected_bytes = 0;
    const silentFailedRes = validateRecord(silentFailed);
    assert.equal(silentFailedRes.ok, false);
    assert.ok(silentFailedRes.issues.some((i) => i.code === CONTRACT_ERROR_CODES.INVALID_RECORD_INVARIANT));

    const replayFailed = structuredClone(silentFailed);
    replayFailed.mode = 'replay';
    assert.equal(validateRecord(replayFailed).ok, false);

    // Failed delivery requires failure_reason
    const failedNoReason = structuredClone(validRec);
    failedNoReason.delivery = { status: 'failed', injected_bytes: 0 };
    failedNoReason.cost.direct.injected_bytes = 0;
    assert.equal(validateRecord(failedNoReason).ok, false);

    // cost.direct.injected_bytes must match delivery.injected_bytes (prevents 0-byte summary bug)
    const byteMismatch = structuredClone(validRec);
    byteMismatch.cost.direct.injected_bytes = 0;
    const mismatchRes = validateRecord(byteMismatch);
    assert.equal(mismatchRes.ok, false);
    assert.ok(mismatchRes.issues.some((i) => i.code === CONTRACT_ERROR_CODES.INVALID_RECORD_INVARIANT));

    // Incomplete trace must list at least one incomplete_reason
    const incNoReasons = structuredClone(validRec);
    incNoReasons.trace = { incomplete: true, redacted: false, replayable: false };
    assert.equal(validateRecord(incNoReasons).ok, false);

    // Unknown property
    const extra = { ...validRec, unexpected: 123 };
    assert.equal(validateRecord(extra).ok, false);
  });
});

describe('Adapter Capabilities, Budgets & Conflict Resolution defaults', () => {
  it('validates both valid and limited adapter capability fixtures and matches plan defaults', () => {
    const full = loadFixture('adapter-capabilities.valid.json');
    const limited = loadFixture('adapter-capabilities.limited.json');

    assert.equal(validateAdapterCapabilities(full).ok, true);
    assert.equal(validateAdapterCapabilities(limited).ok, true);

    assert.equal(DEFAULT_BUDGETS.start.stable_prefix, true);
    assert.equal(DEFAULT_BUDGETS.mid_session.append_at_turn_tail, true);
    assert.equal(DEFAULT_BUDGETS.retries.max_refusals_per_unresolved_state, 1);
    assert.equal(DEFAULT_BUDGETS.retries.max_review_depth, 1);

    assert.deepEqual(DEFAULT_CONFLICT_RESOLUTION.action_precedence, ['refuse', 'change', 'review', 'tell']);
    assert.equal(DEFAULT_CONFLICT_RESOLUTION.combine_finish_refusals, true);
    assert.equal(DEFAULT_CONFLICT_RESOLUTION.finish_refusals_before_review, true);
    assert.equal(DEFAULT_CONFLICT_RESOLUTION.max_changes_per_target, 1);
    assert.deepEqual(DEFAULT_CONFLICT_RESOLUTION.pack_precedence, ['team', 'stack', 'universal']);
    assert.equal(DEFAULT_CONFLICT_RESOLUTION.tie_breaker, 'stable_rule_id');
    assert.equal(DEFAULT_CONFLICT_RESOLUTION.message_cap_exempts_refusal, true);
    assert.equal(DEFAULT_CONFLICT_RESOLUTION.message_cap_exempts_obligation_arming, true);
  });

  it('rejects invalid adapter capability configurations fail-closed', () => {
    const base = createStubAdapterCapabilities();

    // Missing capability flag
    const missingCap = structuredClone(base);
    delete missingCap.capabilities.cancel_observation;
    assert.equal(validateAdapterCapabilities(missingCap).ok, false);

    // max_changes_per_target > 1 violates Guarantee 5
    const multiChange = structuredClone(base);
    multiChange.conflict_resolution.max_changes_per_target = 2;
    assert.equal(validateAdapterCapabilities(multiChange).ok, false);

    // Duplicate pack precedence
    const badPrec = structuredClone(base);
    badPrec.conflict_resolution.pack_precedence = ['team', 'team', 'universal'];
    assert.equal(validateAdapterCapabilities(badPrec).ok, false);

    // Unknown action in action_precedence
    const badActionPrec = structuredClone(base);
    badActionPrec.conflict_resolution.action_precedence = [...ACTION_TYPES.slice(0, 3), 'nudge'];
    assert.equal(validateAdapterCapabilities(badActionPrec).ok, false);
  });
});

describe('Wave 1 contract stubs, interfaces, and golden scenario fixtures', () => {
  // node --test --test-name-pattern='asynchronous sink' test/contracts.test.mjs
  it('orders asynchronous sink writes and surfaces failures when flushed', async () => {
    const [start] = loadFixture('events.session.valid.json');
    const packs = [loadFixture('pack.universal.valid.json')];
    const sink = createMemoryRecordSink();
    const pause = Promise.withResolvers();
    const recordSink = {
      ...sink,
      async write(rec) {
        if (rec.delivery.status === 'proposed') await pause.promise;
        sink.write(rec);
      },
    };
    const engine = createStubEngine({ packs, recordSink });
    const decision = engine.evaluate(start);
    engine.reportDelivery(createStubAdapter().applyDecision(decision, start));
    pause.resolve();
    await engine.flushRecords();
    assert.equal(sink.readAll()[0].delivery.status, 'delivered');

    const failing = createStubEngine({
      packs,
      recordSink: { ...sink, async write() { throw new Error('Storage full'); } },
    });
    failing.evaluate(start);
    await assert.rejects(failing.flushRecords(), /Storage full/);
  });

  // node --test --test-name-pattern='partial tool results' test/contracts.test.mjs
  it('marks partial tool results incomplete without requiring free text', () => {
    const [, , result] = loadFixture('events.session.valid.json');
    const engine = createStubEngine({ packs: [loadFixture('pack.universal.valid.json')] });
    const cases = [
      [{ cancelled: true }, ['cancelled']],
      [{ timed_out: true, truncated: true }, ['timeout', 'truncated_output']],
      [{ observations: { missing_observations: ['file_content'] } }, ['missing_observations']],
    ];
    for (const [fields, reasons] of cases) {
      const [record] = engine.evaluate({ ...result, ...fields }).records;
      assert.equal(record.trace.incomplete, true);
      assert.deepEqual(record.trace.incomplete_reasons, reasons);
      assert.equal(record.response.status, 'incomplete');
    }
  });

  // node --test --test-name-pattern='out-of-order' test/contracts.test.mjs
  it('links out-of-order deliveries to the correct records and rejects ambiguous outcomes', () => {
    const [start] = loadFixture('events.session.valid.json');
    const another = { ...start, session_id: 'second' };
    const sink = createMemoryRecordSink();
    const engine = createStubEngine({ packs: [loadFixture('pack.universal.valid.json')], recordSink: sink });
    const first = engine.evaluate(start);
    const second = engine.evaluate(another);
    const delivered = createStubAdapter().applyDecision(first, start);
    const failed = createStubAdapter({ failOnRuleIds: ['environment-facts'] }).applyDecision(second, another);
    assert.throws(() => engine.reportDelivery([{ rule_id: 'environment-facts', status: 'delivered', injected_bytes: 2 }]), /record_id/);
    assert.throws(() => engine.reportDelivery([delivered[0], { ...failed[0], failure_reason: null }]), /failure_reason/);
    assert.deepEqual(engine.getRecords().map((rec) => rec.delivery.status), ['proposed', 'proposed']);
    engine.reportDelivery(failed);
    engine.reportDelivery(delivered);
    const records = engine.getRecords();
    assert.deepEqual(records.map((rec) => [rec.session_id, rec.delivery.status]), [
      [start.session_id, 'delivered'], ['second', 'failed'],
    ]);
    assert.equal(records[0].cost.direct.injected_bytes, first.actions[0].proposed_bytes);
    assert.equal(records[1].cost.direct.injected_bytes, 0);
    assert.deepEqual(sink.readAll(), records);
  });

  // node --test --test-name-pattern='invalid replay' test/contracts.test.mjs
  it('rejects invalid replay delivery without mutating the proposal', () => {
    const [start] = loadFixture('events.session.valid.json');
    const engine = createStubEngine({ packs: [loadFixture('pack.universal.valid.json')], mode: 'replay' });
    const proposal = engine.evaluate(start);
    const rule_id = proposal.actions[0].rule_id;
    assert.throws(() => engine.reportDelivery([{ rule_id, status: 'delivered', injected_bytes: 1 }]), /replay/);
    assert.deepEqual(engine.getRecords(), proposal.records);
  });

  // node --test --test-name-pattern='interleaved sessions' test/contracts.test.mjs
  it('isolates models in interleaved sessions and bounds IDs for long session names', () => {
    const [start, , result] = loadFixture('events.session.valid.json');
    const pack = loadFixture('pack.universal.valid.json');
    delete pack.digest;
    pack.rules = [pack.rules.find((rule) => rule.id === 'edit-mismatch')];
    pack.rules[0].when.model = 'deepseek-*';
    const engine = createStubEngine({ packs: [pack] });
    const session_id = 's'.repeat(128);
    engine.evaluate({ ...start, session_id });
    engine.evaluate({ ...start, session_id: 'second', model: 'example/other' });
    assert.deepEqual(engine.evaluate({ ...result, session_id: 'second' }).actions, []);
    const [record] = engine.evaluate({ ...result, session_id }).records;
    assert.equal(record.opportunity.model, start.model);
    assert.ok(record.record_id.length <= 128);
    assert.ok(record.opportunity.obligation_id.length <= 128);
    assert.equal(validateRecord(record).ok, true);
  });

  // node --test --test-name-pattern='finish attempts' test/contracts.test.mjs
  it('only intervenes on finish attempts, even without a detector', () => {
    const events = loadFixture('events.session.valid.json');
    const pack = loadFixture('pack.universal.valid.json');
    delete pack.digest;
    pack.rules = [{ id: 'review-build', when: { event: 'finish', role: 'build' }, do: { review: 'Review' } }];
    const engine = createStubEngine({ packs: [pack] });
    const finish = events.find((ev) => ev.finish_status === 'attempt');
    assert.equal(engine.evaluate(finish).actions[0].action_type, 'review');
    for (const finish_status of ['accepted', 'cancelled', 'timeout']) {
      assert.deepEqual(engine.evaluate({ ...finish, finish_status }).actions, [], finish_status);
    }
    assert.equal(engine.getRecords().length, 1);
  });

  it('enforces Registry, Engine, Adapter, and RecordSink interface contracts', () => {
    const registry = createStubRegistry();
    const capabilities = createStubAdapterCapabilities();
    const sink = createMemoryRecordSink();
    const packs = [loadFixture('pack.universal.valid.json'), loadFixture('pack.team.valid.json')];

    const engine = createStubEngine({ packs, approvedTeamDigests: [packs[1].digest], registry, capabilities, mode: 'active', recordSink: sink });
    const adapter = createStubAdapter({ capabilities });

    assert.equal(assertImplementsRegistry(registry), true);
    assert.equal(assertImplementsEngine(engine), true);
    assert.equal(assertImplementsAdapter(adapter), true);
    assert.equal(assertImplementsRecordSink(sink), true);

    assert.throws(() => assertImplementsEngine({}), TypeError);
    assert.throws(() => assertImplementsAdapter({}), TypeError);
    assert.throws(() => assertImplementsRegistry({}), TypeError);
    assert.throws(() => assertImplementsRecordSink({}), TypeError);
  });

  it('runs stub engine + adapter deterministically across active and silent modes', () => {
    const events = loadFixture('events.session.valid.json').slice(0, 5);
    const packs = [loadFixture('pack.universal.valid.json'), loadFixture('pack.team.valid.json')];
    const capabilities = createStubAdapterCapabilities();

    const runTrace = (mode, failOnRuleIds = []) => {
      const sink = createMemoryRecordSink();
      const engine = createStubEngine({ packs, approvedTeamDigests: [packs[1].digest], capabilities, mode, recordSink: sink });
      const adapter = createStubAdapter({ capabilities, failOnRuleIds });
      for (const ev of events) {
        const decision = engine.evaluate(ev);
        const outcomes = adapter.applyDecision(decision, ev);
        engine.reportDelivery(outcomes);
      }
      assert.deepEqual(sink.readAll(), engine.getRecords());
      return { records: engine.getRecords(), delivered: adapter.getDeliveredLog(), sinkCount: sink.readAll().length };
    };

    const active1 = runTrace('active');
    const active2 = runTrace('active');
    assert.deepEqual(active1.records, active2.records, 'Replay must be deterministic');
    assert.ok(active1.records.length >= 4);
    assert.ok(active1.delivered.length >= 4);
    assert.equal(active1.sinkCount, active1.records.length);
    for (const rec of active1.records) {
      assert.equal(validateRecord(rec).ok, true);
    }

    // Silent mode delivers zero actions and injects zero bytes
    const silent = runTrace('silent');
    assert.equal(silent.delivered.length, 0);
    assert.equal(silent.records.length, active1.records.length);
    for (const rec of silent.records) {
      assert.equal(rec.delivery.status, 'proposed');
      assert.equal(rec.delivery.injected_bytes, 0);
      assert.equal(rec.cost.direct.injected_bytes, 0);
      assert.equal(validateRecord(rec).ok, true);
    }

    // Delivery failure is reported explicitly
    const failedRun = runTrace('active', ['edit-mismatch']);
    const failedRec = failedRun.records.find((r) => r.opportunity.rule_id === 'edit-mismatch');
    assert.ok(failedRec);
    assert.equal(failedRec.delivery.status, 'failed');
    assert.equal(failedRec.delivery.injected_bytes, 0);
    assert.match(failedRec.delivery.failure_reason, /Simulated delivery failure/);
    assert.equal(validateRecord(failedRec).ok, true);
  });

  it('rejects duplicate registrations in createRegistry() and loads golden scenarios fixture', () => {
    const reg = createRegistry();
    reg.registerDetector({ name: 'sample_det', run: () => true });
    assert.throws(() => reg.registerDetector({ name: 'sample_det', run: () => false }), /Duplicate detector/);

    reg.registerTransform({ name: 'sample_tr', targets: ['output'] });
    assert.throws(() => reg.registerTransform({ name: 'sample_tr', targets: ['input'] }), /Duplicate transform/);
    assert.throws(() => reg.registerTransform({ name: 'bad_tr', targets: ['invalid'] }), /non-empty targets/);

    const scenarios = loadFixture('scenarios.replay-obligations.json');
    assert.ok(Array.isArray(scenarios.scenarios) && scenarios.scenarios.length >= 5);
  });
});
