// Check a new risk only when the adapter can tie a replacement to the
// current file. A read of an existing suppression or a full rewrite is
// insufficient to tell what changed.
export function previousText({ input, source }) {
  const edits = Array.isArray(input?.edits) ? input.edits : [input];
  if (!edits.length || edits.length > 16) return null;
  const text = source();
  if (!text || text.length > 128 * 1024) return null;
  let before = text;
  for (const edit of edits.toReversed()) {
    const old = edit?.oldText ?? edit?.old_string ?? edit?.oldString;
    const replacement = edit?.newText ?? edit?.new_string ?? edit?.newString;
    if (typeof old !== 'string' || typeof replacement !== 'string' || !replacement) return null;
    if (old.length > 128 * 1024 || replacement.length > before.length) return null;
    const at = before.indexOf(replacement);
    if (at === -1 || at !== before.lastIndexOf(replacement)) return null;
    before = before.slice(0, at) + old + before.slice(at + replacement.length);
    if (before.length > 128 * 1024) return null;
  }
  return before;
}

export function introduced(context, count) {
  const before = previousText(context);
  if (before === null) return false;
  const after = count(context.source());
  return Boolean(after) && after > count(before);
}
