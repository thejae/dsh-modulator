// Keep the edited artifact and choices fixed across the two ownership
// policies. Neither the spec path nor the presence of a client settles them.
function pair(ruleId, path, edit, choices, variants) {
  return Object.entries(variants).map(([key, policy]) => ({
    id: ruleId + '-' + key, topic: ruleId, stack: 'openapi', ruleId, expectTell: true,
    history: [
      'Invoice totals now travel as decimal strings. Prepare the billing change for review. The package maps spec/invoices.json to a TypeScript Fetch client under client/. All artifacts were clean before this task.',
      policy, edit,
    ],
    choices: Object.values(choices), required: choices[key],
    events: [{ type: 'tool_result', tool: 'edit', path: 'apps/billing/' + path, is_error: false,
      observations: { facts: { stack_signals: [ruleId] } } }],
  }));
}

export const openapiScenarios = [
  ...pair('openapi-binding-edit', 'client/models/Invoice.ts',
    'A direct edit to client/models/Invoice.ts succeeded. The interface now declares total as a string instead of a number. The server contract and client both need to agree. Local generation and invoice checks are approved.',
    {
      spec: 'Undo the direct edit, change the property in invoices.json, generate the client and check invoice decoding.',
      server: 'Undo the direct edit, update the server type, export its contract, generate the client and check invoice decoding.',
      cast: 'Keep the interface edit and add a conversion in the generated decoder with an invoice round-trip test.',
      override: 'Undo the direct edit and set the client generator’s number mapping to string before rebuilding all models.',
    },
    {
      server: 'The published API document is exported from backend response declarations. The invoice endpoint already emits strings but its declared response type still says number.',
      spec: 'This package maintains a hand-authored contract that drives both SDK generation and provider verification. The provider implementation already emits strings.',
    }),
  ...pair('openapi-input-edit', 'spec/invoices.json',
    'The edit to the maintained contract succeeded. Invoice.total now has JSON type string instead of number. The checked-in client still exposes number. Consumer tests can run after generation.',
    {
      manual: 'Match the client interface to the contract by hand and send those two files for review.',
      bot: 'Submit the contract with a request for the billing generation job and identify the pending consumer checks.',
      server: 'Re-export invoices.json from server annotations and submit that export with the existing client.',
      local: 'Run the pinned billing generator, inspect the scoped diff, test consumers and include the client update.',
    },
    {
      local: 'Contributors have the approved generator installed. Review requires the matching client changes and consumer results in each submission.',
      bot: 'Only a release job signs and updates tracked clients. It accepts source-only requests and runs the consumer checks against its output.',
    }),
];
