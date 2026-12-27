// The statistics for paired runs come from @pathguided/agent-eval. Neither `npm link` nor a plain
// clone installs it, so a missing package stops only the commands that compare paired runs.

import { fileURLToPath } from 'node:url';

let agentEval = null;
try {
  agentEval = await import('@pathguided/agent-eval/eval');
} catch (error) {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
}

function fromAgentEval(name) {
  return (...args) => {
    if (!agentEval) {
      const checkout = fileURLToPath(new URL('../..', import.meta.url));
      throw new Error(
        `Comparing paired runs needs the @pathguided/agent-eval package. Run: npm install --omit=peer --prefix ${JSON.stringify(checkout)}`,
      );
    }
    return agentEval[name](...args);
  };
}

export const analyzePairedRuns = fromAgentEval('analyzePairedRuns');
export const pairedTInterval95 = fromAgentEval('pairedTInterval95');
export const renderPairedAnalysisMarkdown = fromAgentEval('renderPairedAnalysisMarkdown');
export const renderPairedOutcomeLines = fromAgentEval('renderPairedOutcomeLines');

// Written out, because saved analyses are compared with these even when the package is missing.
export const PAIRED_VERDICTS = Object.freeze({
  BENEFIT: 'benefit',
  HARM: 'harm',
  RETIRE_NO_PRACTICAL_BENEFIT: 'retire_no_practical_benefit',
  NOT_ENOUGH_RUNS: 'not_enough_runs',
});
