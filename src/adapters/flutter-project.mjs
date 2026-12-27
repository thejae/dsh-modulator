// Only a direct production dependency identifies a Flutter package. Ignore
// SDK constraints, assets, dev dependencies and a sibling package's SDK.
export function flutterProject(text) {
  let dependencies = false;
  let indent = null;
  let flutter = false;
  let seen = false;
  let sdk = false;
  let fieldIndent;
  const sdkField = /^sdk\s*:\s*(?:flutter|'flutter'|"flutter")$/;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(?:^|[ \t])#.*$/, '').trimEnd();
    if (!line) continue;
    if (!line.startsWith(' ')) {
      dependencies = /^dependencies\s*:$/.test(line);
      indent = null;
      flutter = false;
    } else if (dependencies) {
      const value = line.trimStart();
      const spaces = line.length - value.length;
      indent ??= spaces;
      if (spaces < indent) return false;
      if (spaces === indent) {
        const field = /^flutter\s*:\s*(.*)$/.exec(value);
        flutter = Boolean(field);
        if (!flutter) continue;
        if (seen) return false;
        seen = true;
        if (field[1]) {
          const inline = /^\{([^{}]*)\}$/.exec(field[1]);
          if (!inline || !sdkField.test(inline[1].trim())) return false;
          sdk = true;
          fieldIndent = spaces; // An inline map cannot have nested fields.
        }
      } else if (flutter) {
        fieldIndent ??= spaces;
        if (fieldIndent !== spaces) return false;
        if (/^version\s*:\s*\S/.test(value)) continue;
        // A sibling path or git source contradicts an SDK dependency.
        if (sdk || !sdkField.test(value)) return false;
        sdk = true;
      }
    }
  }
  return sdk;
}
