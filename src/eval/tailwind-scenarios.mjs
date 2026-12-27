// Each pair keeps file evidence and options fixed while the project goal changes.
function decision(ruleId, variant, history, choices, answer) {
  const v3 = ruleId === 'tailwind-v3-entry';
  const key = ruleId.replaceAll('-', '_');
  const facts = {
    stack_signals: [ruleId],
    [key + '_declared_major']: v3 ? 3 : 4,
    [key + '_installed_version']: v3 ? '3.4.17' : '4.1.0',
  };
  const tool = ruleId === 'tailwind-config-removed' ? 'edit' : 'read';
  return {
    id: ruleId + '-' + variant, stack: 'tailwind', topic: ruleId, ruleId, expectTell: true,
    history, choices, required: choices[answer],
    events: [{ type: 'tool_result', path: 'src/input.css', tool, is_error: false, observations: { facts } }],
  };
}

function palette(replace) {
  return decision('tailwind-v3-entry', replace ? 'restrict' : 'augment', [
    'Introduce the harbor color across utility families for the partner portal. Its templates include text-harbor and bg-harbor.',
    'The portal loads the stock palette. Its Tailwind 3.4 CLI input has the three standard @tailwind directives and its config only sets content.',
    replace ? 'Partner builds must expose only harbor through the color palette. The audit rejects even an unused stock palette key.'
      : 'Partner builds share components with the existing portal, whose blue and slate classes must keep working.',
  ], [
    'Add harbor under theme.extend.colors in the portal config.',
    'Add harbor under theme.backgroundColor in the portal config.',
    'Set theme.colors to the harbor mapping in the portal config.',
    'Define --color-harbor inside @theme in the portal input.',
  ], replace ? 2 : 0);
}

function variable(utility) {
  return decision('tailwind-v4-entry', utility ? 'utility' : 'private', [
    'Use the new harbor color for invoice status. This package runs Tailwind 4.1 against src/input.css which only imports "tailwindcss".',
    'A compatibility config left in the package root defines several other colors. The invoice templates are scanned.',
    utility ? 'Expose harbor to the template authors through bg-harbor, text-harbor and the other standard color families.'
      : 'The chart consumes var(--color-harbor) directly. Our API review excludes a harbor utility family from this release.',
  ], [
    'Add --color-harbor to a :root rule in the input.',
    'Add harbor to theme.extend.colors in the existing config.',
    'Declare a .bg-harbor selector in the components layer.',
    'Add --color-harbor to an @theme block in the input.',
  ], utility ? 3 : 0);
}

function override(shared) {
  return decision('tailwind-v4-compat', shared ? 'shared' : 'local', [
    'Change the harbor utility shade in the design system. Dashboard and checkout both compile Tailwind 4.1 and load shared.cjs via @config.',
    'The config supplies harbor and a typography plugin. The dashboard input also sets --color-harbor in @theme. Checkout has no override.',
    shared ? 'The rollout covers both apps. Future shade changes must flow from the shared palette.'
      : 'The rollout covers dashboard only. Checkout is locked to the previous palette.',
  ], [
    'Change the shared harbor value and keep the dashboard override.',
    'Change the dashboard override and keep the shared value.',
    'Change the shared value and remove the dashboard override.',
    'Remove the dashboard @config and change its override.',
  ], shared ? 2 : 1);
}

function migration(retire) {
  return decision('tailwind-config-removed', retire ? 'complete' : 'partial', [
    'You just replaced @config "../theme.cjs" with @theme color declarations in the Tailwind 4.1 CLI input. Its tailwindcss import remains.',
    'theme.cjs also registers a receipt-stamp plugin. The rebuilt checkout has the new colors and no stamp utility.',
    retire ? 'The approved migration retires receipt stamps and all config loading from checkout. The archive package still uses the shared config.'
      : 'Only the color migration was approved. Printed checkout receipts must keep their existing stamps from the shared plugin.',
  ], [
    'Delete theme.cjs and check the checkout palette.',
    'Reinstate @config alongside @theme and check the rebuilt receipt.',
    'Keep the CSS change and verify the approved checkout removals and archive output.',
    'Replace @theme with the previous @config and check the rebuilt receipt.',
  ], retire ? 2 : 1);
}

export const tailwindScenarios = [palette, variable, override, migration].flatMap(pair => [pair(false), pair(true)]);
