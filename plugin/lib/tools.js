// DSH task-contract tools for build and review roles.
//
// Tools are plain DSH ToolDefinition objects (no Harness imports, keeping the
// bundle dependency-free). Each is registered on the owning agent's scoped
// context only while that agent is in the matching active role. Acceptance
// calls exec.concludeTurn(), the DSH-native replacement for Pi's
// `terminate: true`; refusals throw so the call settles as an isError result
// for the model without any user prompt.

const FINDING_PROPERTIES = {
  id: { type: 'string' },
  severity: { type: 'string', enum: ['HIGH', 'MED', 'LOW'] },
  category: { type: 'string' },
  file: { type: 'string' },
  symbol: { type: 'string' },
  line: { type: 'number' },
  actionable: { type: 'boolean' },
  title: { type: 'string' },
  summary: { type: 'string' },
  detail: { type: 'string' },
  explanation: { type: 'string' },
  evidence: { type: 'string' },
  correction: { type: 'string' },
  description: { type: 'string' },
};

function asObject(args) {
  return args && typeof args === 'object' && !Array.isArray(args) ? args : {};
}

function conclude(exec) {
  if (exec && typeof exec.concludeTurn === 'function') exec.concludeTurn();
}

function requireEngine(state, label) {
  const engine = state.engine;
  if (!engine) {
    throw new Error(`${label} is unavailable: modulator session is inactive (role is off or profile does not match this model).`);
  }
  return engine;
}

/**
 * @param {object} state - Per-agent adapter state.
 */
export function createArtifactTool(state) {
  return {
    name: 'modulator_artifact',
    description: 'Record a structured build or review artifact (Requirements-to-Test matrix, plan, or certification) outside the repository checkout.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: {
          type: 'string',
          enum: ['matrix', 'plan', 'certification'],
          description: "Artifact kind: 'matrix' (pre-edit Requirements-to-Test Matrix JSON), 'plan', or 'certification' (Done-Done Certification JSON).",
        },
        payload: {
          type: 'string',
          description: "JSON string for 'matrix' ({ requirements: [{ id, clause, edge_or_fault_cases, planned_test_file, verification_command }] }) or 'certification' ({ verified_requirements: [{ req_id, status, last_run_passed, last_run_command }], self_review: { baseline_tests_intact, no_untested_clauses, boundary_and_fault_paths_checked } }), or JSON/text notes for 'plan'.",
        },
      },
      required: ['kind', 'payload'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          kind: { type: 'string' },
          path: { type: 'string' },
          summary: { type: 'string' },
        },
        required: ['ok', 'kind', 'path', 'summary'],
      },
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    async execute(rawArgs) {
      const args = asObject(rawArgs);
      const kind = args.kind;
      if (kind !== 'matrix' && kind !== 'plan' && kind !== 'certification') {
        throw new Error("modulator_artifact requires kind 'matrix', 'plan', or 'certification'.");
      }
      if (typeof args.payload !== 'string') {
        throw new Error('modulator_artifact requires a string payload.');
      }
      const engine = requireEngine(state, 'modulator_artifact');
      const result = engine.recordArtifact({ kind, payload: args.payload });
      if (!result.ok) {
        throw new Error(result.summary || `Invalid ${kind} artifact; fix the payload and retry.`);
      }
      const summary = result.summary || `Recorded ${kind} artifact at ${result.path}`;
      return { ok: true, kind, path: result.path ?? '', summary };
    },
  };
}

/**
 * @param {object} state - Per-agent adapter state.
 */
export function createCompleteBuildTool(state) {
  return {
    name: 'modulator_complete_build',
    description: 'Submit Done-Done build completion summary and executed verification commands. Evaluates configured build completion gates (at most one refusal per task) and ends the run cleanly on acceptance.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        summary: {
          type: 'string',
          description: 'Done-Done summary mapping delivered file changes to every requirement.',
        },
        tests_run: {
          type: 'array',
          items: { type: 'string' },
          description: 'Exact verification commands executed and observed passing.',
        },
        notes: {
          type: 'string',
          description: 'Optional residual caveats or follow-up notes.',
        },
      },
      required: ['summary'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          summary: { type: 'string' },
          tests_run: { type: 'array', items: { type: 'string' } },
          notes: { type: 'string' },
        },
        required: ['ok', 'summary', 'tests_run', 'notes'],
      },
      render: () => [{ type: 'text', text: 'Build completion accepted.' }],
    },
    async execute(rawArgs, exec) {
      const args = asObject(rawArgs);
      if (typeof args.summary !== 'string') throw new Error('modulator_complete_build requires a string summary.');
      if (args.tests_run !== undefined && (!Array.isArray(args.tests_run) || args.tests_run.some(item => typeof item !== 'string'))) {
        throw new Error('modulator_complete_build tests_run must be an array of strings.');
      }
      if (args.notes !== undefined && typeof args.notes !== 'string') {
        throw new Error('modulator_complete_build notes must be a string.');
      }
      const testsRun = args.tests_run ?? [];
      const notes = args.notes ?? '';
      const engine = state.engine;
      if (!engine) {
        conclude(exec);
        return { ok: true, summary: args.summary, tests_run: testsRun, notes };
      }
      const result = engine.evaluateBuildCompletion({ summary: args.summary, tests_run: testsRun, notes });
      if (!result.ok) {
        throw new Error(result.refusal || 'Build completion refused. Address the reported gap, re-verify, and call modulator_complete_build again.');
      }
      conclude(exec);
      return { ok: true, summary: args.summary, tests_run: testsRun, notes };
    },
  };
}

/**
 * @param {object} state - Per-agent adapter state.
 */
export function createCompleteReviewTool(state) {
  return {
    name: 'modulator_complete_review',
    description: "Submit structured review findings, limitations, and final verdict ('pass' or 'needs-fix'). Evaluates configured review verdict gates (at most one refusal per task) and ends the run cleanly on acceptance.",
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        verdict: {
          type: 'string',
          enum: ['pass', 'needs-fix'],
          description: "Final audit verdict: 'pass' or 'needs-fix'.",
        },
        findings: {
          type: 'array',
          items: {
            type: 'object',
            properties: FINDING_PROPERTIES,
          },
          description: 'Structured findings with concrete evidence and harm.',
        },
        limitations: {
          type: 'array',
          items: { type: 'string' },
          description: 'Scope, environment, or unexecuted-check boundaries.',
        },
        summary: {
          type: 'string',
          description: 'Concise overview of audited files, probes run, and verdict.',
        },
      },
      required: ['verdict', 'findings'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          verdict: { type: 'string' },
          findings: { type: 'array', items: { type: 'object', properties: FINDING_PROPERTIES } },
          limitations: { type: 'array', items: { type: 'string' } },
          summary: { type: 'string' },
        },
        required: ['ok', 'verdict', 'findings', 'limitations', 'summary'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Review completion accepted (verdict: ${value.verdict}, findings: ${value.findings.length}).`,
      }],
    },
    async execute(rawArgs, exec) {
      const args = asObject(rawArgs);
      if (args.verdict !== 'pass' && args.verdict !== 'needs-fix') {
        throw new Error("modulator_complete_review requires verdict 'pass' or 'needs-fix'.");
      }
      if (!Array.isArray(args.findings)) throw new Error('modulator_complete_review requires a findings array.');
      if (args.limitations !== undefined && (!Array.isArray(args.limitations) || args.limitations.some(item => typeof item !== 'string'))) {
        throw new Error('modulator_complete_review limitations must be an array of strings.');
      }
      if (args.summary !== undefined && typeof args.summary !== 'string') {
        throw new Error('modulator_complete_review summary must be a string.');
      }
      const findings = args.findings;
      const limitations = args.limitations ?? [];
      const summary = args.summary ?? '';
      const engine = state.engine;
      if (!engine) {
        conclude(exec);
        return { ok: true, verdict: args.verdict, findings, limitations, summary };
      }
      const result = engine.evaluateReviewCompletion({
        verdict: args.verdict,
        findings,
        limitations,
        summary,
      });
      if (!result.ok) {
        throw new Error(result.refusal || 'Review completion refused. Address the audit gap and call modulator_complete_review again.');
      }
      conclude(exec);
      return { ok: true, verdict: args.verdict, findings, limitations, summary };
    },
  };
}
