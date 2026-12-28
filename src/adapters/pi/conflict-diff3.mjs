// Deterministic $0-LLM (<3ms) Khanna-Kunal-Pierce Stage-1 Base-Delta Git conflict slicer.
// When a `read` tool returns a file with Git conflict markers inside a real unmerged Git index,
// queries `:1:<path>` (common ancestor O), `:2:<path>` (HEAD), and `:3:<path>` (incoming)
// to distinguish intentional deletions (x in O, deleted on branch) from net-new additions.

import { execFileSync } from 'node:child_process';
import { gitEnv } from '../env.mjs';
import { resolveInsideCheckout } from './observations.mjs';

export const RE_CONFLICT_MARKER = /^(?:<{7}|>{7})(?:\s|$)/m;
const GIT_TIMEOUT_MS = 2000;
const GIT_MAX_BUFFER = 256 * 1024;

function runGitText(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: gitEnv(cwd),
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
}

function normalizeLines(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\n$/, '')
    .split('\n');
}

function multisetLineDiff(baseLines, branchLines) {
  const baseCounts = new Map();
  for (const raw of baseLines) {
    const k = raw.trim();
    if (!k) continue;
    baseCounts.set(k, (baseCounts.get(k) ?? 0) + 1);
  }
  const branchCounts = new Map();
  for (const raw of branchLines) {
    const k = raw.trim();
    if (!k) continue;
    branchCounts.set(k, (branchCounts.get(k) ?? 0) + 1);
  }

  const deleted = [];
  const seenDel = new Set();
  for (const raw of baseLines) {
    const k = raw.trim();
    if (!k || seenDel.has(k)) continue;
    if ((branchCounts.get(k) ?? 0) < (baseCounts.get(k) ?? 0)) {
      seenDel.add(k);
      deleted.push(k);
    }
  }

  const added = [];
  const seenAdd = new Set();
  for (const raw of branchLines) {
    const k = raw.trim();
    if (!k || seenAdd.has(k)) continue;
    if ((branchCounts.get(k) ?? 0) > (baseCounts.get(k) ?? 0)) {
      seenAdd.add(k);
      added.push(k);
    }
  }

  return { added: added.slice(0, 20), deleted: deleted.slice(0, 20) };
}

export function buildStage1ConflictNote(cwd, targetPath, readText) {
  if (!cwd || !targetPath || !RE_CONFLICT_MARKER.test(String(readText ?? ''))) return null;
  const resolved = resolveInsideCheckout(cwd, targetPath);
  if (!resolved.ok) return null;
  const relPath = resolved.relPath;

  let baseText;
  let oursText;
  let theirsText;
  try {
    baseText = runGitText(cwd, ['show', `:1:${relPath}`]);
    oursText = runGitText(cwd, ['show', `:2:${relPath}`]);
    theirsText = runGitText(cwd, ['show', `:3:${relPath}`]);
  } catch {
    // Not in an active 3-way unmerged index (e.g., docs or test fixtures with <<< markers)
    return null;
  }

  const baseLines = normalizeLines(baseText);
  const oursLines = normalizeLines(oursText);
  const theirsLines = normalizeLines(theirsText);

  const oursDelta = multisetLineDiff(baseLines, oursLines);
  const theirsDelta = multisetLineDiff(baseLines, theirsLines);

  const crossBranchLines = [];
  try {
    const mergeBase = runGitText(cwd, ['merge-base', 'HEAD', 'MERGE_HEAD']).trim();
    if (mergeBase) {
      const headOnly = runGitText(cwd, ['diff', '--name-status', mergeBase, 'HEAD'])
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => s && !s.endsWith(relPath))
        .slice(0, 8);
      const incomingOnly = runGitText(cwd, ['diff', '--name-status', mergeBase, 'MERGE_HEAD'])
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => s && !s.endsWith(relPath))
        .slice(0, 8);
      if (headOnly.length > 0) crossBranchLines.push(`  HEAD-modified siblings: ${headOnly.join(', ')}`);
      if (incomingOnly.length > 0) crossBranchLines.push(`  Incoming-modified siblings: ${incomingOnly.join(', ')}`);
    }
  } catch {
    // Rebase or cherry-pick without MERGE_HEAD — skip sibling summary cleanly
  }

  const numberedBase = baseLines
    .slice(0, 40)
    .map((ln, idx) => `  ${String(idx + 1).padStart(2)}: ${ln.slice(0, 140)}`)
    .join('\n');

  const formatDelta = (label, delta, tag) => {
    const rows = [`[${label}]`];
    for (const d of delta.deleted) {
      rows.push(`  - ${d.slice(0, 140)}  [INTENTIONALLY REMOVED ON ${tag} — was in Stage-1 Base :1:${relPath}]`);
    }
    for (const a of delta.added) {
      rows.push(`  + ${a.slice(0, 140)}  [ADDED/UPDATED ON ${tag}]`);
    }
    if (delta.deleted.length === 0 && delta.added.length === 0) {
      rows.push('  (unchanged from Stage-1 Base)');
    }
    return rows.join('\n');
  };

  const text = [
    `[diff3-stage1-slice] 3-way index decomposition for unmerged path '${relPath}' (Stage-1 Base O vs Ours HEAD vs Theirs incoming):`,
    `[Stage-1 Common Ancestor :1:${relPath}]\n${numberedBase}`,
    formatDelta(`Ours Delta (Base :1:${relPath} -> :2:${relPath} HEAD)`, oursDelta, 'HEAD'),
    formatDelta(`Theirs Delta (Base :1:${relPath} -> :3:${relPath} incoming)`, theirsDelta, 'INCOMING'),
    ...(crossBranchLines.length > 0 ? ['[Cross-Branch Sibling Changes]', ...crossBranchLines] : []),
    'Combine both branches’ net-new (+ ADDED/UPDATED) changes while keeping any (- INTENTIONALLY REMOVED) lines deleted.',
  ].join('\n');

  return { key: relPath, text };
}
