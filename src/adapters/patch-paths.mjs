// Paths in a multi-file patch (`*** Begin Patch`), which the patch tools of several hosts take.
// Pure Node >=22.19 ESM, zero external dependencies.

/** Every path that a patch adds, updates, deletes or moves to, once each and in order. */
export function patchPaths(patch, { preserveUpdateContext = false } = {}) {
  const paths = new Set();
  let updating = false;
  for (const line of String(patch ?? '').split('\n')) {
    // In a DSH update, the first space marks unchanged text, even if it looks like a header.
    const header = updating && preserveUpdateContext ? line.trimEnd() : line.trim();
    const match = /^\*\*\* ((?:Add|Update|Delete) File|Move to): (.+)$/s.exec(header);
    if (!match) continue;
    if (match[1] !== 'Move to') updating = match[1] === 'Update File';
    paths.add(match[2].trim());
  }
  return [...paths];
}
