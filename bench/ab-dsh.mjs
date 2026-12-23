#!/usr/bin/env node
// DSH plugin A/B benchmark runner.
//
// Runs tasks from a manifest through the DSH headless CLI in isolated
// worktrees. The profiled arm enables @local/dsh-modulator with a task spec;
// the baseline arm disables the plugin. --review-repair applies only to the
// profiled arm (baseline coding attempts are a single build phase).

import { parseArgs, runAbDsh, usage } from './lib/runner.mjs';

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(usage());
    return 0;
  }
  const summary = await runAbDsh(opts);
  const lines = [
    `run ${summary.runId}: ${summary.completedAttempts}/${summary.attempts} attempt(s) recorded`,
    `model ${summary.model}`,
  ];
  for (const result of summary.results) {
    const tag = result.pass ? 'PASS' : result.status.toUpperCase();
    lines.push(`  ${result.task} ${result.arm} #${result.repeat}: ${tag} (${(result.wallMs / 1000).toFixed(1)}s)`);
  }
  if (summary.wallClockHit) lines.push(`wall-clock cap hit (${summary.wallClockMs} ms); worker stopped`);
  process.stdout.write(`${lines.join('\n')}\n`);
  return summary.wallClockHit ? 124 : 0;
}

main()
  .then(code => { process.exitCode = code; })
  .catch(error => {
    process.stderr.write(`ab-dsh: ${error?.stack || error}\n`);
    process.exitCode = 1;
  });
