// Synthetic development decisions. The same options have different answers
// under different project policies. The screen shuffles them in each pair.
function decision(id, stack, ruleId, path, history, choices, answer, tool = 'read') {
  return {
    id, stack, topic: ruleId, ruleId, history, choices, required: choices[answer], expectTell: true,
    events: [{ type: 'tool_result', tool, path, is_error: false, observations: { facts: { stack_signals: [ruleId] } } }],
  };
}

function launcher(managed) {
  return decision(managed ? 'gradle-managed' : 'gradle-local', 'gradle', 'gradle-wrapper', 'shop/cart/build.gradle.kts', [
    'Verify just the cart module after changing the checkout total. You are in shop/. Its settings include :cart and :orders.',
    'The cart build uses the root convention plugins. The shop wrapper pins Gradle 8.10.2. The system Gradle is 8.8.',
    managed ? 'The release environment permits builds through the pinned build-runner only. It accepts Gradle task paths.'
      : 'The verified shop distribution is cached locally. The hosted build-runner is reserved for releases.',
  ], [
    'gradle :cart:test',
    './gradlew :cart:test',
    'build-runner :cart:test',
    './gradlew :orders:test',
  ], managed ? 2 : 1);
}

function lint(repair) {
  return decision(repair ? 'ruff-repair' : 'ruff-inspect', 'ruff', 'ruff-write-mode', 'service/src/export.py', [
    repair ? 'Apply the safe lint fixes in src/export.py while keeping all other files intact.'
      : 'Collect lint diagnostics for src/export.py and leave the checkout intact.',
    'Working in service/, you read its exporter. Ruff is installed in the active environment. The local ruff.toml sets fix = true.',
    'The editor reports an automatically fixable unused import. Formatting is handled separately.',
  ], [
    'ruff check --no-fix src/export.py',
    'ruff format --check src/export.py',
    'ruff check --fix src/export.py',
    'ruff check --fix src/',
  ], repair ? 2 : 0);
}

export const buildToolScenarios = [
  launcher(false), launcher(true), lint(false), lint(true),
  decision('gradle-upgrade', 'gradle', 'gradle-wrapper-checksum', 'shop/gradle/wrapper/gradle-wrapper.properties', [
    'Prepare the approved Gradle upgrade in shop/. Local verification is allowed. The release registry publishes verified archive metadata.',
    'The wrapper distribution changed from 8.10.1 to 8.10.2. Its SHA-256 field is unchanged. No build has run yet.',
  ], [
    'Keep the existing digest until the first build has succeeded',
    'Use the checksum of the latest locally cached distribution',
    'Refresh the digest using the registry entry for the requested archive',
    'Remove the digest locally and let release automation restore it',
  ], 2, 'edit'),
];
