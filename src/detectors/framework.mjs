import { detectorResult, isCancelledOrTimedOut } from './helpers.mjs';

export function isReleaseVersion(value) {
  return typeof value === 'string' && /^(?:0|[1-9]\d{0,3})(?:\.(?:0|[1-9]\d{0,4})){2}$/.test(value);
}

export function matchVersion(facts, requiredMajor) {
  // A declared semver range does not prove which major is installed.
  const version = facts.installed_version;
  const installed = isReleaseVersion(version);
  if (requiredMajor != null && (!installed || Number(version.split('.')[0]) !== requiredMajor)) return detectorResult(false);
  const major = facts.declared_major;
  let label = 'version unknown';
  if (installed) label = `installed ${version}`;
  else if (Number.isInteger(major) && major >= 1 && major <= 9999) label = `declared major ${major}, installation unconfirmed`;
  return detectorResult(true, { facts: { framework_version: label } });
}

export const FRAMEWORK_SOURCE = Object.freeze({
  name: 'framework_source',
  description: 'A file tool succeeded on a framework route, entry point or configuration in its owning package.',
  events: ['tool_result'],
  supportsExpect: false,
  params: {
    framework: { type: 'enum', values: ['nextjs', 'expo'], required: true },
    major: { type: 'integer', min: 1, max: 9999 },
  },
  providesFacts: ['framework_version'],
  run(event, _state, params) {
    const facts = event.observations?.facts;
    if (event.is_error || isCancelledOrTimedOut(event) || (event.exit_code != null && event.exit_code !== 0)) return detectorResult(false);
    if (!event.path || !['read', 'edit', 'write'].includes(event.tool)) return detectorResult(false);
    if (!params?.framework || facts?.js_framework !== params.framework) return detectorResult(false);

    return matchVersion(facts, params.major);
  },
});
