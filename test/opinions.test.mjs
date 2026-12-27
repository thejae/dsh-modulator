import { it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubAdapter, SCHEMA_VERSIONS } from '../src/contracts/index.mjs';
import { createEngine } from '../src/core/index.mjs';
import { createDefaultRegistry } from '../src/detectors/index.mjs';
import { discoverPacks } from '../src/packs/index.mjs';

it('loads opinions only on request, alongside automatically detected stacks', (t) => {
  const repoPath = mkdtempSync(join(tmpdir(), 'opinion-stack-'));
  t.after(() => rmSync(repoPath, { recursive: true, force: true }));
  writeFileSync(join(repoPath, 'tsconfig.json'), '{}');
  const options = { repoPath, registry: createDefaultRegistry(), detectStacks: true, includeUniversal: false };
  const ids = (opinions) => {
    const result = discoverPacks({ ...options, opinions });
    assert.ok(result.ok, result.errors.join('\n'));
    return result.packs.map(p => p.pack_id).sort();
  };
  assert.deepEqual(ids(), ['pathguided-stack-typescript-node']);
  assert.deepEqual(ids(['functional-js', 'functional-js', 'test-first']), [
    'pathguided-opinion-functional-js', 'pathguided-opinion-test-first', 'pathguided-stack-typescript-node',
  ]);
  for (const opinions of [['../universal'], ['unknown-style']]) {
    assert.equal(discoverPacks({ ...options, opinions }).ok, false);
  }
});

function session(opinions, role = 'build') {
  const registry = createDefaultRegistry();
  const adapter = createStubAdapter();
  const result = discoverPacks({ opinions, includeUniversal: false, registry });
  assert.ok(result.ok, result.errors.join('\n'));
  const packs = result.packs.map(p => p.pack);
  const engine = createEngine({ registry, capabilities: adapter.getCapabilities(), packs });
  let seq = 0;
  return (path, extra = {}) => {
    seq++;
    const event = {
      schema_version: SCHEMA_VERSIONS.EVENT, session_id: 'style', phase: 'work', model: 'demo', role,
      turn: seq, seq, ...(!path ? { type: 'start', call_id: null } :
        { type: 'tool_result', call_id: 'read-' + seq, tool: 'read', is_error: false, path }),
      ...extra,
    };
    const decision = engine.evaluate(event);
    const deliveries = adapter.applyDecision(decision, event);
    if (deliveries.length) engine.reportDelivery(deliveries);
    return decision.actions.map(a => [a.action_type, a.rule_id]);
  };
}

it('keeps language hints silent until the first successful matching file operation', () => {
  const run = session(['functional-js', 'class-typescript', 'functional-ui']);
  assert.deepEqual(run(), []);
  assert.deepEqual(run('README.md'), []);
  assert.deepEqual(run('missing.js', { is_error: true }), []);
  assert.deepEqual(run('src/old.js', { cancelled: true }), []);
  assert.deepEqual(run('src/utils.mjs'), [['tell', 'prefer-functional-js']]);
  assert.deepEqual(run('new.js', { tool: 'edit' }), []);
  assert.deepEqual(run('src/page.tsx'), [['tell', 'prefer-functional-ui']]);
  assert.deepEqual(run('index.ts', { tool: 'write' }), [['tell', 'prefer-class-typescript']]);
});

it('keeps start preferences advisory and out of chat and review', () => {
  const choices = ['minimal-changes', 'test-first', 'defensive-boundaries'];
  for (const name of choices) {
    assert.deepEqual(session([name])(), [['tell', 'prefer-' + name]]);
  }
  for (const role of ['chat', 'review']) {
    const run = session([...choices, 'functional-js'], role);
    assert.deepEqual(run(), []);
    assert.deepEqual(run('src/util.js'), []);
  }
});
