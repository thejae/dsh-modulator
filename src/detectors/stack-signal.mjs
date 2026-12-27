// The adapter interprets local files. Replay uses tags and optional version facts.
import { matchVersion } from './framework.mjs';
import { detectorResult, isCancelledOrTimedOut } from './helpers.mjs';

const tailwind = ['tailwind-v3-entry', 'tailwind-v4-entry', 'tailwind-v4-compat', 'tailwind-config-removed'];
const versioned = new Set([...tailwind, 'expo-native-dependency', 'react-hooks', 'angular-components', 'vue-api', 'convex-docs']);

export const STACK_SIGNAL = Object.freeze({
  name: 'stack_signal',
  description: 'A successful file operation has evidence for a particular stack behavior in its owning project.',
  events: ['tool_result'],
  supportsExpect: false,
  params: {
    signal: { type: 'enum', values: [
      'go-generate', 'go-generated-edit', 'prisma-client', 'prisma-output-edit',
      'typescript-safety', 'rust-error', 'next-boundary', 'next-client-server', 'expo-native-dependency',
      'react-hooks', 'angular-components', 'vue-api', 'convex-docs', 'valdi-api',
      'react-hook-order', 'react-async-effect', 'angular-import-scope',
      ...tailwind,
      'vue-prop-mutation', 'convex-arguments', 'valdi-react-hook',
      'python-env', 'pnpm-choice', 'docker-compose', 'terraform-plan',
      'uv-lock-edit', 'pnpm-manager-change', 'compose-port-binding', 'terraform-address',
      'gradle-wrapper', 'gradle-wrapper-checksum', 'ruff-write-mode',
      'compose-api', 'compose-state', 'swift-ui',
      'swift-observed-object', 'flutter-check', 'flutter-generated',
      'django-schema', 'django-removal', 'rails-migration',
      'rails-removal', 'rails-snapshot-edit',
      'openapi-binding-edit', 'openapi-input-edit',
    ], required: true },
    major: { type: 'integer', min: 1, max: 9999 },
  },
  providesFacts: ['framework_version'],
  run(event, _state, params) {
    const facts = event.observations?.facts;
    const signals = facts?.stack_signals;
    if (!(
      typeof params?.signal === 'string' && event.path && ['read', 'edit', 'write'].includes(event.tool) &&
      !event.is_error && !isCancelledOrTimedOut(event) &&
      (event.exit_code == null || event.exit_code === 0) &&
      Array.isArray(signals) && signals.includes(params?.signal)
    )) return detectorResult(false);
    if (!versioned.has(params.signal)) return detectorResult(params.major == null);
    const prefix = params.signal.replaceAll('-', '_');
    if (tailwind.includes(params.signal) && params.major != null &&
        facts[prefix + '_declared_major'] !== params.major) return detectorResult(false);
    return matchVersion({
      installed_version: facts[prefix + '_installed_version'],
      declared_major: facts[prefix + '_declared_major'],
    }, params.major);
  },
});
