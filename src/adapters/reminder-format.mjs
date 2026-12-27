// Shared source-attributed formatting for Modulator reminder notes.
// Quotes embedded line breaks in filenames or excerpts so untrusted text cannot
// forge an independent `[Modulator]` directive line.

export function formatModulatorNotes(notes) {
  const list = Array.isArray(notes) ? notes : [notes];
  return list
    .filter((text) => typeof text === 'string' && text.length > 0)
    .map((text) => {
      const quoted = text.replace(/\r\n|[\r\n\u2028\u2029]/g, '\n> ');
      return /^\[modulator\b/i.test(quoted.trimStart()) ? quoted : `[Modulator] ${quoted}`;
    })
    .join('\n\n');
}
