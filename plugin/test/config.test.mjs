import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Config, normalizeConfig, parseSha256 } from '../lib/config.js';
import {
  adaptResultTextForEngine,
  contentToText,
  extractPatchTarget,
  mapToolName,
  normalizeToolInput,
  rewriteModelFacingText,
} from '../lib/normalize.js';
import { createProfileStore, selectionMatchesProfile } from '../lib/profile-store.js';
import { loadBundledSkills } from '../lib/skills.js';
import { EDIT_ANCHOR_GUARD_TEXT, SHELL_PATCH_GUARD_TEXT } from '../../src/habit-guards.mjs';

test('Config standard schema applies defaults and rejects invalid values', () => {
  const defaults = Config['~standard'].validate(undefined);
  assert.equal(defaults.issues, undefined);
  assert.deepEqual(defaults.value, {
    profileSource: 'deepseek-official-v2',
    profileSha256: null,
    shadow: false,
    role: 'ambient',
    offline: false,
    specPath: null,
  });

  const valid = Config['~standard'].validate({
    profileSource: ' https://example.test/profile.json ',
    profileSha256: `sha256:${'A'.repeat(64)}`,
    shadow: true,
    role: 'BUILD',
    offline: true,
    specPath: ' SPEC.md ',
  });
  assert.equal(valid.issues, undefined);
  assert.equal(valid.value.profileSource, 'https://example.test/profile.json');
  assert.equal(valid.value.profileSha256, 'a'.repeat(64));
  assert.equal(valid.value.shadow, true);
  assert.equal(valid.value.role, 'build');
  assert.equal(valid.value.offline, true);
  assert.equal(valid.value.specPath, 'SPEC.md');

  const badSpecPath = Config['~standard'].validate({ specPath: 42 });
  assert.ok(badSpecPath.issues.some(issue => issue.path?.[0]?.key === 'specPath'));

  const badRole = Config['~standard'].validate({ role: 'turbo' });
  assert.ok(badRole.issues.some(issue => issue.path?.[0]?.key === 'role'));

  const badSha = Config['~standard'].validate({ profileSha256: 'deadbeef' });
  assert.ok(badSha.issues.some(issue => issue.path?.[0]?.key === 'profileSha256'));

  const badType = Config['~standard'].validate({ shadow: 'yes' });
  assert.ok(badType.issues.some(issue => issue.path?.[0]?.key === 'shadow'));

  const unknown = Config['~standard'].validate({ extra: 1 });
  assert.ok(unknown.issues.some(issue => /unknown config key "extra"/.test(issue.message)));

  assert.throws(() => normalizeConfig({ role: 'nope' }), /invalid config/);
  assert.equal(parseSha256(undefined), null);
  assert.equal(parseSha256(''), null);
  assert.throws(() => parseSha256('xyz'), /invalid SHA-256 pin/);
});

test('profile model matching maps DSH DeepSeek provider routes and strips thinking suffix', () => {
  const profile = JSON.parse(readFileSync(new URL('../../profiles/deepseek-official-v2.profile.json', import.meta.url), 'utf8'));
  assert.equal(selectionMatchesProfile(profile, { provider: 'deepseek-official', model: 'deepseek-flash' }), true);
  assert.equal(selectionMatchesProfile(profile, { provider: 'deepseek-account', model: 'deepseek-flash' }), true);
  assert.equal(selectionMatchesProfile(profile, { provider: 'deepseek', model: 'deepseek-flash:thinking' }), true);
  assert.equal(selectionMatchesProfile(profile, { provider: 'deepseek-official', model: 'deepseek-v4-pro' }), false);
  assert.equal(selectionMatchesProfile(profile, { provider: 'isoquant', model: 'deepseek-v4.1-flash' }), false);
  assert.equal(selectionMatchesProfile(profile, null), false);
});

test('tool name and argument normalization mirrors DSH shapes for the Pi-oriented engine', () => {
  assert.equal(mapToolName('glob'), 'find');
  assert.equal(mapToolName('exec_command'), 'bash');
  assert.equal(mapToolName('read'), 'read');

  assert.deepEqual(normalizeToolInput('read', { file_path: 'a.js', offset: 2, limit: 10 }), {
    path: 'a.js',
    file_path: 'a.js',
    offset: 2,
    limit: 10,
  });
  assert.deepEqual(normalizeToolInput('edit', { file_path: 'a.js', old_string: 'old', new_string: 'new', replace_all: true }), {
    path: 'a.js',
    file_path: 'a.js',
    oldText: 'old',
    newText: 'new',
    replace_all: true,
  });
  assert.deepEqual(normalizeToolInput('write', { file_path: 'a.js', content: 'x' }), {
    path: 'a.js',
    file_path: 'a.js',
    content: 'x',
  });
  assert.deepEqual(normalizeToolInput('bash', { command: 'node --test' }), { command: 'node --test' });

  const patch = [
    '*** Begin Patch',
    '*** Update File: test/app.test.mjs',
    '@@',
    '-a',
    '+b',
    '*** Update File: src/app.mjs',
    '@@',
    '-x',
    '+y',
    '*** End Patch',
  ].join('\n');
  assert.equal(extractPatchTarget(patch), 'src/app.mjs');
  assert.equal(normalizeToolInput('apply_patch', { input: patch }).path, 'src/app.mjs');
});

test('model-facing text rewrites Pi edit shapes to DSH shapes', () => {
  const anchor = rewriteModelFacingText(EDIT_ANCHOR_GUARD_TEXT);
  assert.ok(anchor.includes('old_string'));
  assert.ok(!anchor.includes('edits[i].oldText'));
  assert.ok(!/\boldText\b/.test(anchor));

  const shell = rewriteModelFacingText(SHELL_PATCH_GUARD_TEXT);
  assert.ok(shell.includes('edit({ file_path, old_string, new_string }) or apply_patch({ input })'));
  assert.ok(shell.includes('write({ file_path, content })'));
  assert.ok(!shell.includes('oldText'));

  const inventory = rewriteModelFacingText('Use verified paths (or returned by ls/find) to read/edit.');
  assert.equal(inventory, 'Use verified paths (or returned by glob/grep) to read/edit.');

  assert.equal(
    rewriteModelFacingText('Locate files using `find`, `grep`, and `read`.'),
    'Locate files using `glob`, `grep`, and `read`.',
  );
});

test('DSH tool-result wording is adapted for engine classification and text extraction', () => {
  assert.equal(contentToText([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }]), 'a\nb');
  assert.equal(contentToText('plain'), 'plain');

  const missingRead = adaptResultTextForEngine('Error: cannot read "src/missing.mjs": not found');
  assert.match(missingRead, /\bENOENT\b/);
  assert.ok(missingRead.startsWith('Error: cannot read'));

  const missingEdit = adaptResultTextForEngine('Error: cannot edit "src/missing.mjs": not found');
  assert.match(missingEdit, /\bENOENT\b/);

  const notFound = adaptResultTextForEngine('Error: old_string was not found in "src/app.mjs"');
  assert.match(notFound, /Could not find/);
  assert.doesNotMatch(notFound, /\bENOENT\b/);

  const ambiguous = adaptResultTextForEngine('Error: old_string matched 3 times in "src/app.mjs"; provide a more specific old_string or set replace_all to true');
  assert.match(ambiguous, /Found 3 occurrences/);
  assert.doesNotMatch(ambiguous, /\bENOENT\b/);

  assert.equal(adaptResultTextForEngine('clean output'), 'clean output');
  assert.equal(adaptResultTextForEngine('already has ENOENT marker'), 'already has ENOENT marker');
  assert.equal(adaptResultTextForEngine('Error: offset 9 is out of range for "f" (2 lines)'), 'Error: offset 9 is out of range for "f" (2 lines)');
  assert.equal(adaptResultTextForEngine('Error: cannot modify "f": file has not been read — read the file, then retry'), 'Error: cannot modify "f": file has not been read — read the file, then retry');
});

test('profile cache normalizes Pi templates and disables unsupported edit-merge behavior', async () => {
  const store = createProfileStore({ cacheDir: null });
  const entry = await store.load('deepseek-official-v2', null);
  assert.equal(entry.error, null);
  const profile = entry.record.profile;
  const forbidden = [/\/skill:/, /\boldText\b/, /\bnewText\b/, /edits\[/, /edit\(\{ path/, /\bls\/find\b/];
  for (const rule of profile.rules) {
    for (const template of Object.values(rule.templates ?? {})) {
      for (const pattern of forbidden) {
        assert.ok(!pattern.test(template), `${rule.id} template still matches ${pattern}: ${template}`);
      }
    }
  }
  const editRule = profile.rules.find(rule => rule.primitive === 'edit_ergonomics');
  assert.equal(editRule.params.normalize_overlapping_edits, false);
});

test('profile cache drops rules whose primitive the DSH adapter cannot deliver', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mod-profile-'));
  try {
    const profile = JSON.parse(readFileSync(new URL('../../profiles/deepseek-official-v2.profile.json', import.meta.url), 'utf8'));
    const rule = JSON.parse(JSON.stringify(profile.rules.find(item => item.id === 'fix_edit_anchor')));
    rule.id = 'fresh_repair';
    rule.primitive = 'fresh_context_subsession';
    rule.params = { same_model_only: true };
    rule.templates = {};
    profile.rules.push(rule);
    const file = join(dir, 'fresh.profile.json');
    writeFileSync(file, JSON.stringify(profile));
    const store = createProfileStore({ cacheDir: null });
    const entry = await store.load(file, null);
    assert.equal(entry.error, null);
    assert.equal(entry.record.profile.rules.some(item => item.primitive === 'fresh_context_subsession'), false);
    assert.ok(entry.record.profile.rules.some(item => item.primitive === 'edit_ergonomics'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bundled skills load with DSH invocation wording and runtime registration shape', () => {
  const skills = loadBundledSkills();
  assert.deepEqual(skills.map(skill => skill.name), ['modulator-spec', 'modulator-build', 'modulator-review']);
  for (const skill of skills) {
    assert.equal(typeof skill.description, 'string');
    assert.ok(skill.description.length > 0);
    assert.ok(!skill.description.includes('/skill:'));
    assert.ok(!skill.description.includes('oldText'));
    assert.equal(typeof skill.content, 'string');
    assert.ok(skill.content.length > 0);
    assert.ok(!skill.content.includes('/skill:modulator-'));
    assert.ok(!/\boldText\b/.test(skill.content));
    assert.equal(skill.source, 'bundled');
    assert.deepEqual(skill.invocation, { modelInvocable: false, userInvocable: true });
    assert.ok(skill.path.endsWith('SKILL.md'));
  }
  const specSkill = skills.find(skill => skill.name === 'modulator-spec');
  assert.ok(specSkill.content.includes('`glob`, `grep`, and `read`'));
  assert.ok(!/\bfind\b/i.test(specSkill.content), 'DSH-visible spec skill must not name the Pi find tool');
});
