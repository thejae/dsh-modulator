// What a reviewer is told, and how a builder answers its findings. Other hosts of
// Modulator use this too, so it does not import the harness loop.

// A concise audit contract for reviews. It names no defect classes of a particular task.
export const REVIEW_AUDIT_GUIDE = [
  'Inspect every changed and newly added file in full before deciding; keep checking remaining files and requirements after finding the first defect.',
  'Check each requirement in the request against the actual code: report concrete deviations from exact literal values, names, error or refusal paths, and null/empty/missing semantics, even when an existing helper or the builder\'s own tests accept a substitute.',
  'Do not treat a test that only checks a method or spy was called as proof; verify the production code actually produces the required observable state, side effect, or output.',
  'Trace changed values across callers and producers, verify assertion operands resolve to real values, and check how rules behave in combination when limits, ordering, retries, cancellation, or filtering interact.',
  'Report only concrete defects or unmet explicit requirements as blocking, with exact file, line, and evidence; leave code that already follows the request as it is.',
  'A defect that breaks required behavior is blocking when input or configuration the request allows can reach it. Whether a test exercises it does not change its severity.',
].join('\n');

export const REVIEW_PROMPT = `Review the uncommitted change in this disposable copy: \`git status --short\` and \`git diff HEAD\`. Judge whether it does what was asked and what it breaks. Read the surrounding code and run what you need to confirm a finding. Do not fix anything.
${REVIEW_AUDIT_GUIDE}
Reply at the end with only this JSON:
{"verdict": "pass" | "needs-fix", "summary": "...", "findings": [{"severity": "blocking" | "minor" | "advisory", "summary": "...", "file": "...", "line": 1, "evidence": "...", "harm": "...", "correction": "..."}]}
Give the code or command output that shows the problem as "evidence", what goes wrong for a user or caller as "harm", and the smallest fix as "correction". Leave out what you do not know.
Use "needs-fix" when there is at least one blocking finding.`;

// The builder has no completion tool here, so it rejects findings in its reply.
export function splitReport(report) {
  const rejections = [];
  const brief = report.replace(/^[ \t*-]*Rejected (\d+)( evidence)?[ \t*-]*:(.*)$/gim, (_, finding, factual, text) => {
    rejections.push({ finding: Number(finding), [factual ? 'evidence' : 'requirement']: text.trim() });
    return '';
  });
  return { brief: brief.trim().slice(0, 4000), rejections };
}
