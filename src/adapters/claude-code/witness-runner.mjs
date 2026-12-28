// Lets Claude Code look for witnesses in place of Pi. `searchWithPiProgram` starts a program named `pi`, sends it
// the prompt on stdin and reads Pi's event lines from its stdout. `witness.mjs` puts a small script with that
// name on the PATH of one search. The script starts this file, which runs `claude -p` and translates its answer.
// Usage: node witness-runner.mjs <script folder> <folder for probes> <model> [effort]
// Pure Node >=22.19 ESM, zero external dependencies.

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { redactText } from '../../packs/record-store.mjs';
import { reviewerEnv } from './spawn-review.mjs';

const TOOLS = 'Bash,Read,Write,Grep,Glob';
const [scriptDir, probeDir, model, effort] = process.argv.slice(2);

function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exitCode = code;
}

function claudeEnv() {
  const { ANTHROPIC_OAUTH_TOKEN: token, ...env } = reviewerEnv(process.env, { reviewDepth: Number(process.env.MODULATOR_REVIEW_DEPTH) });
  env.PATH = (env.PATH ?? '').split(delimiter).filter((dir) => dir !== scriptDir).join(delimiter);
  // `witness.mjs` moved it to this name, which `isolatedEnv` gives to the model but not to the probes.
  if (token) env.CLAUDE_CODE_OAUTH_TOKEN = token;
  return env;
}

function readAnswer(stdout) {
  try {
    const answer = JSON.parse(stdout);
    return answer?.type === 'result' && typeof answer.result === 'string' ? answer : null;
  } catch {
    return null;
  }
}

async function main() {
  // Probes have the same PATH in their first run, and must not start a model. They run after the search, so only
  // the first start of this script is the search.
  try {
    writeFileSync(join(scriptDir, 'started'), '', { flag: 'wx' });
  } catch {
    return fail('pi: command not found', 127);
  }
  const child = spawn('claude', [
    '-p', '--output-format', 'json', '--tools', TOOLS, '--allowedTools', TOOLS, '--add-dir', probeDir,
    '--setting-sources', 'user', '--settings', '{"disableAllHooks":true}', '--strict-mcp-config', '--disable-slash-commands',
    '--no-session-persistence', '--model', model, ...(effort ? ['--effort', effort] : []),
  ], { env: claudeEnv(), stdio: ['inherit', 'pipe', 'inherit'] });
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  const { error, code, signal } = await new Promise((done) => {
    child.once('error', (cause) => done({ error: cause }));
    child.once('close', (exitCode, killed) => done({ code: exitCode, signal: killed }));
  });
  if (error) return fail(`claude could not start: ${error.message}`, 127);

  const answer = readAnswer(stdout);
  if (answer) {
    const { usage = {}, total_cost_usd: total } = answer;
    process.stdout.write(`${JSON.stringify({
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: answer.is_error || code !== 0 ? 'error' : 'stop',
        content: [{ type: 'text', text: answer.result }],
        usage: {
          input: usage.input_tokens, output: usage.output_tokens,
          cacheRead: usage.cache_read_input_tokens, cacheWrite: usage.cache_creation_input_tokens, cost: { total },
        },
      },
    })}\n`);
  }
  const errorText = answer?.is_error ? redactText(answer.result).text.slice(0, 300) : null;
  if (code !== 0) return fail(errorText ?? `claude ended with ${code ?? signal}`, code ?? 1);
  if (!answer || answer.is_error) return fail(`claude gave no answer: ${errorText ?? 'its output is not a result'}`);
}

await main();
