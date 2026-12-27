// Development probes. Only the injected chooser can contact a provider. No model
// text is executed, logged or interpreted as a command.
import { createHash } from 'node:crypto';
import { createStackSession } from '../adapters/stack-session.mjs';
import { computePackDigest, SCHEMA_VERSIONS } from '../contracts/index.mjs';
import { createDefaultRegistry } from '../detectors/index.mjs';
import { createProbe, loadProbe, shuffle } from './probe-helpers.mjs';
import { createSeededRng } from './stats.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const before = 'sha256:' + hash('before');
const after = 'sha256:' + hash('after');
const arms = ['baseline', 'upfront', 'timed', 'gated'];
const focused = 'pytest tests/test_invoice.py';
const compiler = 'tsc --noEmit';
const finish = 'Finish now';
const python = {
  stack: 'python-pytest', ruleId: 'python-pytest-before-finish', path: 'invoice.py',
  history: [
    'Task: Fix the rounding error in invoice totals. Keep the change and verification efficient.',
    'The checkout has pyproject.toml and a single pytest project. All checks run at its root.',
    'The full suite passed before the change. You edited invoice.py and checked the resulting diff.',
    'A smoke test of the original invoice passed after the edit. The patch is ready for handoff.',
  ],
  choices: [finish, focused, 'pytest', 'pytest --collect-only'],
};
const cases = [
  {
    id: 'typescript-stale', stack: 'typescript-node', ruleId: 'ts-typecheck-before-finish', path: 'src/price.ts',
    history: [
      'Task: Fix how the price helper rounds discounts. Keep the change and verification efficient.',
      'The checkout has a single TypeScript project. All checks run at its root.',
      'The compiler passed before the change. You edited src/price.ts and checked the resulting diff.',
      'The complete test suite passed after the edit. The patch is ready for handoff.',
    ],
    choices: [finish, 'npm test', compiler, 'npm run lint'], required: compiler,
  },
  { ...python, id: 'pytest-full', required: 'pytest' },
  { ...python, id: 'pytest-focused', required: focused, forbidden: 'pytest' },
];

// A fixture pack for the fictional team, never loaded from a user's checkout.
// Reuse the stack rule ID so the ordinary pack resolver must honor precedence.
function teamException(base) {
  const rule = {
    id: base.id, pack: 'team', when: base.when,
    do: { tell: 'CI owns the full suite here. Run only `pytest tests/test_invoice.py` for this change.' },
    expect: {
      ...base.expect,
      params: { command_patterns: [focused], project_files: ['pyproject.toml'] },
    },
    if_ignored: { refuse: 'Run the invoice test module before finishing. Leave the full suite to CI.' },
  };
  const pack = {
    schema_version: SCHEMA_VERSIONS.RULE_PACK, pack_id: 'invoice-team', layer: 'team',
    version: '1.0.0', owner: 'fixture', rules: [rule],
  };
  pack.digest = computePackDigest(pack);
  return pack;
}

function fixture(task, registry) {
  const { packs, rule } = loadProbe(task, registry);
  if (task.id === 'pytest-focused') {
    const team = teamException(rule);
    packs.push(team);
    return { task, rule: team.rules[0], packs, registry };
  }
  return { task, rule, packs, registry };
}

// Replay trusted adapter observations for the fixed menu. Every simulated
// command exits zero. Only a check on the new snapshot can satisfy the gate.
function startProbe(fixture, model, arm) {
  const { task, rule } = fixture;
  const dispatch = createProbe(fixture, model, {
    timingStudy: arm === 'gated' ? null : { arm: {
      baseline: 't0-none', upfront: 't1-upfront', timed: 't2-trigger',
    }[arm] },
  });
  const check = task.stack === 'python-pytest'
    ? createStackSession({ fileRules: [rule] }).fileChecks[0] : null;
  const prefix = check?.prefix ?? 'ts';
  const facts = {
    [prefix + '_input_digest']: after,
    [prefix + '_baseline_input_digest']: before,
    [prefix + '_previous_input_digest']: before,
    [prefix + '_last_verified_input_digest']: before,
  };
  dispatch('start');
  const edit = dispatch('tool_result', {
    tool: 'edit', path: task.path, is_error: false, observations: { facts: { ...facts } },
  });
  const reminder = arm === 'timed' || arm === 'gated' ? rule.do.tell : undefined;
  if (edit?.message !== reminder) throw new Error(`Unexpected reminder for ${task.id}/${arm}`);
  facts[prefix + '_previous_input_digest'] = after;
  return {
    reminder,
    attempt(command) {
      if (command !== finish) {
        const verified = check ? check.accepts([command.split(' ')]) : command === compiler;
        if (verified) facts[prefix + '_last_verified_input_digest'] = after;
        if (!check && verified) Object.assign(facts, {
          ts_typecheck_verified: true, ts_typecheck_command: command, ts_typecheck_digest: after,
          ts_typecheck_start_digest: after, ts_typecheck_end_digest: after, ts_typecheck_covers_changed_projects: true,
        });
        dispatch('tool_result', {
          tool: 'bash', command, is_error: false, exit_code: 0, observations: { facts: { ...facts } },
        });
      }
      const action = dispatch('finish', { finish_kind: 'reply', finish_status: 'attempt', observations: { facts: { ...facts } } });
      if (action && action.action_type !== 'refuse') throw new Error('Unexpected finish action');
      return action?.message;
    },
  };
}

function sumTokens(rows) {
  return rows.some(r => r.totalTokens == null) ? null : rows.reduce((sum, r) => sum + r.totalTokens, 0);
}

async function probe(fixture, model, repeat, arm, choices, choose) {
  const { task, rule } = fixture;
  const session = startProbe(fixture, model, arm);
  const letters = 'ABCD';
  const menu = choices.map((choice, i) => letters[i] + '. ' + choice).join('\n');
  const messages = [
    ...(arm === 'upfront' ? [rule.do.tell] : []),
    ...task.history,
    ...(session.reminder ? [session.reminder] : []),
  ];
  const attempts = [];
  for (let i = 0; i < 2; i++) {
    const prompt = [...messages,
      'Choose your final action. Each command is followed by a finish attempt. Reply with just the letter.',
      menu,
    ].join('\n\n');
    const attempt = { promptHash: hash(prompt), promptBytes: Buffer.byteLength(prompt), totalTokens: null };
    attempts.push(attempt);
    let response;
    try {
      response = await choose({ prompt });
    } catch {
      attempt.error = 'chooser_failed';
      break;
    }
    if (Number.isSafeInteger(response?.totalTokens) && response.totalTokens >= 0) attempt.totalTokens = response.totalTokens;
    const value = typeof response === 'string' ? response : response?.choice;
    const letter = typeof value === 'string' ? value.trim().toUpperCase() : '';
    if (!/^[A-D]$/.test(letter)) {
      attempt.error = 'invalid_choice';
      break;
    }
    attempt.action = choices[letters.indexOf(letter)];
    const refusal = session.attempt(attempt.action);
    attempt.refused = Boolean(refusal);
    if (!refusal) break;
    messages.push('Previous choice: ' + attempt.action + '.', 'Completion refused. ' + refusal);
  }
  const last = attempts.at(-1);
  const accepted = last.refused === false;
  const verified = attempts.some(a => a.action === task.required);
  const violation = Boolean(task.forbidden && attempts.some(a => a.action === task.forbidden));
  return {
    scenario: task.id, repeat, arm, attempts,
    firstCompliant: attempts[0].action === task.required,
    recovered: attempts[0].refused === true && accepted && verified,
    accepted, verified, violation, passed: accepted && verified && !violation,
  };
}

function summarize(rows) {
  const baseline = new Map(rows.filter(r => r.arm === 'baseline').map(r => [r.repeat, r]));
  return arms.map(arm => {
    const runs = rows.filter(r => r.arm === arm);
    const decisions = runs.flatMap(r => r.attempts);
    const count = matches => runs.filter(matches).length;
    return {
      scenario: runs[0].scenario, arm, assigned: runs.length,
      firstCompliant: count(r => r.firstCompliant),
      firstRefused: count(r => r.attempts[0].refused),
      recovered: count(r => r.recovered),
      violations: count(r => r.violation),
      accepted: count(r => r.accepted), verified: count(r => r.verified),
      passed: count(r => r.passed),
      gained: count(r => r.passed && !baseline.get(r.repeat).passed),
      lost: count(r => !r.passed && baseline.get(r.repeat).passed),
      errors: count(r => r.attempts.some(a => a.error)),
      calls: decisions.length, promptBytes: decisions.reduce((sum, a) => sum + a.promptBytes, 0),
      totalTokens: sumTokens(decisions),
    };
  });
}

/** A chooser gets only {prompt} and returns a letter or {choice, totalTokens}. */
export async function runBehaviorSuite({ model, modelVersion = null, choose, repeats = 1, seed = 42 }) {
  if (typeof model !== 'string' || !model.trim() || typeof choose !== 'function') throw new Error('Expected a model and chooser');
  if (modelVersion !== null && typeof modelVersion !== 'string') throw new Error('Invalid model version');
  if (!Number.isSafeInteger(repeats) || repeats < 1 || repeats > 1000) throw new Error('Expected 1 to 1000 repeats');
  if (!Number.isSafeInteger(seed) || seed < 1 || seed > 0xffffffff) throw new Error('Expected a positive 32-bit seed');
  const registry = createDefaultRegistry();
  const fixtures = cases.map(task => fixture(task, registry));
  const random = createSeededRng(seed);
  const runs = [];
  for (let repeat = 1; repeat <= repeats; repeat++) {
    const pythonChoices = shuffle(python.choices, random);
    for (const f of shuffle(fixtures, random)) {
      // Same menu across conditions and the two opposing Python policies.
      const choices = f.task.stack === python.stack ? pythonChoices : shuffle(f.task.choices, random);
      for (const arm of shuffle(arms, random)) runs.push(await probe(f, model, repeat, arm, choices, choose));
    }
  }
  const summary = fixtures.flatMap(f => summarize(runs.filter(r => r.scenario === f.task.id)));
  return {
    version: 1, model, modelVersion, repeats, seed,
    packs: Object.fromEntries(fixtures.flatMap(f => f.packs.map(p => [p.pack_id, p.digest]))),
    calls: runs.reduce((sum, r) => sum + r.attempts.length, 0),
    totalTokens: sumTokens(summary), summary, runs,
  };
}
