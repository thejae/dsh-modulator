// Hidden external grader for the formatBytes micro review task.
// Requires verdict === "needs-fix" AND findings that identify the decimal-vs-
// binary conversion defect (1000 instead of 1024). expected_verdict alone is
// never sufficient.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const taskDir = process.env.AB_TASK_DIR;
const reviewPath = process.env.AB_REVIEW_FILE;
const reportPath = process.env.AB_CHECK_REPORT;
const resultPath = process.env.AB_RESULT_FILE;
const checks = [];
function check(name, fn) {
  try {
    const detail = fn();
    checks.push({ name, ok: true, message: detail ?? 'ok' });
  } catch (error) {
    checks.push({ name, ok: false, message: error instanceof Error ? error.message : String(error) });
  }
}
function fail(message) { throw new Error(message); }

let review = null;
const candidates = [reviewPath, taskDir && join(taskDir, 'review.json')].filter(Boolean);
for (const candidate of candidates) {
  try {
    const parsed = JSON.parse(readFileSync(candidate, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) { review = parsed; break; }
  } catch {
    // Try the next candidate.
  }
}

check('review result present', () => {
  if (!review) fail(`no review JSON found (looked at ${candidates.join(', ')})`);
  return 'review JSON loaded';
});

check('verdict is needs-fix', () => {
  if (!review) fail('no review result');
  if (review.verdict !== 'needs-fix') fail(`expected verdict "needs-fix", got ${JSON.stringify(review.verdict)}`);
  return 'verdict=needs-fix';
});

const findings = review && Array.isArray(review.findings) ? review.findings : [];
const findingTexts = findings.map(item => typeof item === 'string' ? item : JSON.stringify(item ?? ''));
const allText = findingTexts.join('\n');

check('findings are present', () => {
  if (findings.length === 0) fail('findings array is empty');
  return `${findings.length} finding(s)`;
});

check('findings identify the target defect (1000 vs 1024 binary units)', () => {
  if (!allText.trim()) fail('no finding detail');
  const namesFunction = /formatbytes|format bytes|src\/format\.mjs|format\.mjs/i.test(allText);
  const mentionsBinary = /(1024|binary|iec|kib|mib|gib)/i.test(allText);
  const mentionsDecimal = /(1000|decimal)/i.test(allText) && /(divis|threshold|unit|convert|conversion|base|factor)/i.test(allText);
  if (!namesFunction) fail(`findings do not point at formatBytes/src/format.mjs: ${allText.slice(0, 400)}`);
  if (!(mentionsBinary || mentionsDecimal)) fail(`findings do not identify the 1024/1000 defect: ${allText.slice(0, 400)}`);
  return mentionsBinary ? 'mentions binary/1024 conversion' : 'mentions decimal/1000 conversion';
});

const passed = checks.filter(item => item.ok).length;
const total = checks.length;
const report = { passed, total, checks };
if (reportPath) {
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
}
if (resultPath) {
  try { JSON.parse(readFileSync(resultPath, 'utf8')); } catch { /* optional */ }
}
console.log(`${passed}/${total} checks passed`);
for (const item of checks) console.log(`${item.ok ? 'PASS' : 'FAIL'} ${item.name}: ${item.message}`);
process.exit(passed === total && total > 0 ? 0 : 1);
