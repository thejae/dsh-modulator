// Run only this package's extension in the isolated copy. The child gets
// file inspection and a fixed Git query instead of an arbitrary shell.
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const extension = fileURLToPath(new URL('../../../extensions/modulator.ts', import.meta.url));
export const REVIEW_TOOLS = ['read', 'grep', 'find', 'ls', 'modulator_review_diff', 'modulator_complete_review'];

export function reviewDiff(cwd) {
  const git = (...args) => execFileSync('git', args, {
    cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const status = git('status', '--short', '-uall');
  const diff = git('diff', '--no-ext-diff', '--no-textconv', '--no-color', 'HEAD', '--');
  const text = status + '\n' + diff;
  return text.length <= 60000 ? text : text.slice(0, 60000) + '\n[Diff truncated. Inspect files with read.]';
}

function mapReviewFindingSeverity(finding) {
  if (finding?.actionable === false) return 'advisory';
  const raw = String(finding?.severity ?? '').toUpperCase();
  if (raw === 'HIGH' || raw === 'BLOCKING' || finding?.actionable === true) return 'blocking';
  if (raw === 'MED' || raw === 'MEDIUM' || raw === 'MINOR') return 'minor';
  return 'advisory';
}

export function mapCompletionFindingsToV2(findings) {
  return (Array.isArray(findings) ? findings : []).map((f, idx) => {
    const path = f?.file ?? f?.path;
    const summary = String(
      f?.summary ?? f?.title ?? f?.detail ?? f?.description ?? `Finding ${idx + 1}`,
    ).trim().slice(0, 4000) || `Finding ${idx + 1}`;
    return {
      ...(typeof f?.id === 'string' && f.id.trim() ? { id: f.id.trim().slice(0, 128) } : {}),
      severity: mapReviewFindingSeverity(f),
      summary,
      ...(typeof path === 'string' && path.trim() ? { path: path.trim().slice(0, 4096) } : {}),
      ...(typeof f?.line === 'number' && Number.isSafeInteger(f.line) && f.line >= 1 ? { line: f.line } : {}),
    };
  });
}

function parseFinalMessage(message) {
  if (message.stopReason !== 'stop' || !Array.isArray(message.content) ||
      message.content.some(b => b?.type === 'toolCall')) return null;
  const text = message.content.filter(b => b?.type === 'text').map(b => b.text).join('\n').trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  try {
    return JSON.parse(fence?.[1] ?? text);
  } catch {
    return null;
  }
}

export function parseReviewVerdict(message) {
  const result = message?.role === 'assistant' ? parseFinalMessage(message)
    : message?.role === 'toolResult' && message.toolName === 'modulator_complete_review' &&
      !message.isError && message.details?.ok === true ? message.details : null;
  if (!['pass', 'needs-fix'].includes(result?.verdict) || result.error ||
      !Array.isArray(result.findings) || !result.findings.every(f =>
        f && typeof f.severity === 'string' && /^(high|med|medium|low|blocking|minor|advisory)$/i.test(f.severity))) {
    return null;
  }
  return {
    verdict: result.verdict,
    findings: mapCompletionFindingsToV2(result.findings),
    summary: typeof result.summary === 'string' ? result.summary : '',
  };
}

export function runPiSubsessionReview(params) {
  const { signal, workspacePath, model, reviewDepth, reviewBrief, prompt } = params;
  const cancelled = { verdict: 'cancelled', findings: [], error: 'Isolated review cancelled' };
  if (signal?.aborted) return Promise.resolve(cancelled);
  if (!model || model === 'unknown-model') {
    return Promise.resolve({ verdict: 'failed', findings: [], error: 'Missing builder model' });
  }
  const args = [
    '--mode', 'json', '--no-session', '--no-approve', '--no-extensions', '-e', extension,
    '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
    '--tools', REVIEW_TOOLS.join(','), '--modulator-role', 'review', '--modulator-no-review',
    '--modulator-mode', 'active', '--model', model, '-p',
    [
      'Review the changes in this isolated workspace. Use modulator_review_diff for status and diff, then inspect files and callers.',
      'Submit modulator_complete_review or return only JSON with verdict (pass or needs-fix), findings (array), and summary.',
      reviewBrief, prompt !== reviewBrief ? prompt : null,
    ].filter(Boolean).join('\n\n'),
  ];
  const env = { ...process.env };
  // A parent's Git directory or index would redirect probes to its checkout.
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_') || key.startsWith('PI_MODULATOR_') || key === 'MODULATOR_SHADOW') delete env[key];
  }
  Object.assign(env, {
    PI_MODULATOR_ENGINE: 'v2', PI_MODULATOR_ROLE: 'review',
    PI_MODULATOR_NO_REVIEW: '1', PI_MODULATOR_REVIEW_DEPTH: String(reviewDepth),
    PI_MODULATOR_STATE_DIR: params.stateDir, PI_MODULATOR_RECORDS_DIR: params.recordsDir,
  });

  return new Promise(resolve => {
    const group = process.platform !== 'win32';
    const child = spawn('pi', args, {
      cwd: workspacePath, env, detached: group, stdio: ['ignore', 'pipe', 'pipe'],
    });
    function abort() {
      // The adapter removes the workspace on cancellation. Stop Pi and its
      // probes immediately, even when a tool ignores graceful termination.
      if (group && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
          return;
        } catch { /* Child may already have exited. */ }
      }
      child.kill('SIGKILL');
    }
    signal?.addEventListener('abort', abort, { once: true });
    let stderr = '';
    let verdict = null;
    let usedTool = false;
    let usage;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event?.type !== 'message_end') return;
      const msg = event.message;
      if (msg?.role === 'assistant') {
        const u = msg.usage ?? {};
        usage ??= { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, spend_usd: 0 };
        usage.input_tokens += Number(u.input_tokens ?? u.input) || 0;
        usage.output_tokens += Number(u.output_tokens ?? u.output) || 0;
        usage.cache_read_tokens += Number(u.cache_read_tokens ?? u.cacheRead) || 0;
        usage.cache_write_tokens += Number(u.cache_write_tokens ?? u.cacheWrite) || 0;
        const spend = u.spend_usd ?? u.cost?.total;
        if (usage.spend_usd !== null && Number.isFinite(spend) && spend >= 0) usage.spend_usd += spend;
        else usage.spend_usd = null;
      }
      if (msg?.role === 'toolResult' && msg.toolName === 'modulator_complete_review') usedTool = true;
      // After a refused completion, only a successful resubmission may pass.
      verdict = usedTool && msg?.role !== 'toolResult' ? null : parseReviewVerdict(msg);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-500); });
    child.once('error', err => {
      signal?.removeEventListener('abort', abort);
      resolve({ verdict: 'failed', findings: [], error: 'Failed to launch Pi review: ' + err.message });
    });
    child.once('close', (code, reason) => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) return resolve(cancelled);
      const result = code === 0 && verdict ? verdict : {
        verdict: 'failed', findings: [],
        error: code === 0 ? 'Missing valid final review verdict' : `Pi review exited (${code ?? reason}) ${stderr.trim()}`,
      };
      resolve(usage ? { ...result, usage } : result);
    });
  });
}
