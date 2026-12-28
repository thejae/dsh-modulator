/** The oldest Pi that Modulator runs in. Older ones ignore options that keep credentials from a witness model's commands. */
export const MIN_PI_VERSION = '1.12.0';

/** Throw if `version`, the `VERSION` of Pi's package, is too old. */
export function requirePiVersion(version) {
  const [major, minor] = String(version).split('.').map(Number);
  const [minMajor, minMinor] = MIN_PI_VERSION.split('.').map(Number);
  if (major > minMajor || (major === minMajor && minor >= minMinor)) return;
  throw new Error(`Modulator needs Pi ${MIN_PI_VERSION} or later, and this is Pi ${version ?? '(unknown version)'}. `
    + 'Update it with: npm install -g @earendil-works/pi-coding-agent@latest');
}
