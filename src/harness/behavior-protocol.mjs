// Optional build discipline for the unattended harness. Only the current run's
// v2 tool results can supply evidence. Nothing in the plan or report executes.
import { analyzeVerificationCommand, captureGitObservation, isGitDiffCommand } from '../adapters/pi/observations.mjs';
import { shouldActivateJuniorProtocol } from '../junior-protocol.mjs';
import { readTestSummary, testCaseName } from '../shell-command.mjs';
import { parseSpecMarkdown } from '../spec-parser.mjs';

const concrete = text => typeof text === 'string' && text.trim().length >= 8 && text.length <= 512;

// An exit code can certify a compiler. A test launcher can also exit zero
// after printing its version, listing tests or doing a dry run.
const noExecution = /^(?:-h|--(?:help|version|dry-?run|collect-?only|co|fixtures(?:-per-test)?|markers|setup-(?:plan|only)|no-run|list(?:-?tests)?|show-?config))(?:=|$)/i;
function skipsChecks({ seg }) {
  const { tokens } = seg;
  return tokens.some(token => noExecution.test(token) || token === '-V') ||
    (tokens.includes('-v') && tokens.some(token => /(?:^|\/)(?:node|jest|vitest)(?:\.exe)?$/.test(token))) ||
    (tokens.includes('go') && tokens.some(token => /^-(?:n|c|list)(?:=|$)/.test(token)));
}

function testsPassed(run, output) {
  const lines = output.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/);
  if (lines.some(line => /^(?:[#ℹ] pass\s+0$|0 (?:tests|examples),)/.test(line.trim()))) return false;
  // Cargo reports each target separately. Empty doctests neither prove nor erase a pass.
  const summary = readTestSummary(lines.filter(line => !/^test result: ok\. 0 passed\b/.test(line.trim())));
  return summary ?? run.passed_cases?.some(testCaseName);
}

export function buildProtocol(task, cwd) {
  const spec = parseSpecMarkdown(task);
  const hard = spec.difficulty === 'hard' || shouldActivateJuniorProtocol(spec);
  if (!hard && spec.difficulty === 'easy') return null;

  const ids = hard && spec.requirements.length ? spec.requirements.map(r => r.id) : ['TASK'];
  const labels = ids.join(' ');
  const planRequest = 'Before bash or edits, reply with only a JSON plan. Describe the intended scope and one concrete check or edge case per ID (8–512 characters each). ' +
    `Format: {"scope":"...","checks":{"${ids[0]}":"..."}}. Include exactly these IDs: ${labels}. Wait for acceptance.`;
  const inspect = 'Inspect the final patch with git diff HEAD and review new files before finishing. If truncated, use git diff -U0 HEAD -- <path> for each changed file.';
  const finishRequest = 'Inspect the affected code, keep the patch focused, then verify the final changes. ' +
    (hard ? inspect + ' ' : '') +
    'In the final report, map each ID to a passing test or compiler command run in this session. ' +
    `Write lines like "Checked ${ids[0]}: node --test" using the exact command without backticks. ` +
    `Each ID must appear once. Multiple IDs may share one command. Required IDs: ${labels}. ` +
    'Run each check on its own and show passing test results. If verification is impossible, write "Unverified: <reason>" on its own line to stop as blocked.';
  const evidence = new Map();
  const diffReads = new Map();
  let plan = null;
  let inspected = null;
  const revision = () => captureGitObservation(cwd).git?.diff_sha256;

  return {
    instructions: [hard && planRequest, finishRequest].filter(Boolean).join('\n'),
    get planning() { return hard && !plan; },
    currentRevision: revision,
    get summary() { return { level: hard ? 'hard' : 'medium', ids, plan }; },

    submit(text) {
      let value;
      try {
        value = JSON.parse(text);
      } catch {
        return planRequest;
      }
      const checks = value?.checks;
      if (!concrete(value?.scope) || !checks || typeof checks !== 'object' || Array.isArray(checks) ||
          Object.keys(checks).length !== ids.length || ids.some(id => !concrete(checks[id]))) {
        return planRequest;
      }
      plan = { scope: value.scope, checks };
      return null;
    },

    // A check that changes the tree cannot vouch for the final files. Capture
    // the start only for check commands. The adapter captures their end.
    before(command) {
      evidence.delete(command.trim());
      const check = analyzeVerificationCommand(command, { cwd });
      if (!check || check.escapedCheckout || check.checksMasked) return null;
      if ([...check.testRunSegments, ...check.tsTypecheckSegments].some(skipsChecks)) return null;
      const digest = revision();
      const mixCompile = check.testRunSegments.length > 0 && check.testRunSegments.every(run => run.isMixCompile);
      return digest && { digest, compiler: check.isTypecheck || mixCompile };
    },

    after(command, before, event, output) {
      if (event?.type !== 'tool_result' || event.tool !== 'bash' || event.command !== command ||
          event.is_error || event.cancelled || event.timed_out || event.exit_code !== 0) return;
      const git = event.observations?.git;
      // The adapter credits truncated diffs to avoid repeated nudges. Keep
      // separate coverage here so no later command inherits that credit.
      if (hard && isGitDiffCommand(command) && !output.truncated) {
        const observed = captureGitObservation(cwd, { diffReads, diffOutput: output.text }).git;
        if (git?.diff_sha256 && observed?.diff_read_sha256 === git.diff_sha256) inspected = git.diff_sha256;
      }
      if (!before || git?.diff_sha256 !== before.digest) return;
      const run = event.observations.test_runs?.find(r => r.command === command.trim());
      if (run?.passed === true && (before.compiler || testsPassed(run, output.text))) {
        evidence.set(run.command, { revision: before.digest, turn: event.turn });
      }
    },

    assess(report) {
      const digest = revision();
      if (!digest) return { problem: 'The full Git diff could not be read. Resolve that or report "Unverified: <reason>".' };
      const remaining = new Set(ids);
      const checks = [];
      for (const line of report.split(/\r?\n/)) {
        const match = /^Checked\s+([^:]+):\s*(.+)$/i.exec(line.trim());
        if (!match) continue;
        const command = match[2].trim();
        const receipt = evidence.get(command);
        if (receipt?.revision !== digest) {
          return { problem: 'No matching passing check on the current diff. ' + finishRequest };
        }
        const covered = match[1].trim().split(/[\s,]+/);
        for (const id of covered) {
          if (!remaining.delete(id)) return { problem: 'Unknown or duplicate check ID. ' + finishRequest };
        }
        checks.push({ ids: covered, command, turn: receipt.turn });
      }
      if (remaining.size) return { problem: `Missing evidence for ${[...remaining].join(' ')}. ${finishRequest}` };
      if (hard && inspected !== digest) return { problem: inspect };
      return { revision: digest, checks };
    },
  };
}
