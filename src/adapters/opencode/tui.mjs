// The terminal UI part for OpenCode 2.x. It shows the lines of the server part (plugin-v2.mjs) as toasts.
// OpenCode 2.x loads it with the server part. OpenCode 1.x does not need it.
// Pure Node >=22.19 ESM, zero external dependencies.

import { createToastLines } from './workflow.mjs';

export const ACTIVITY_RPC = Object.freeze({
  id: 'modulator',
  methods: {},
  events: {
    activity: {
      schema: {
        type: 'object',
        properties: { sessionID: { type: 'string' }, text: { type: 'string' } },
        required: ['sessionID', 'text'],
        additionalProperties: false,
      },
    },
  },
});

export default {
  id: 'modulator.tui',
  setup({ client, data, ui }) {
    const show = createToastLines((toast) => ui.toast.show(toast));
    return client.rpc(ACTIVITY_RPC).events.on('activity', ({ data: { sessionID, text } }) => {
      // Several terminals can share one server, so show only the session on this screen and its subagents.
      const route = ui.router.current();
      if (route.type === 'session' && data.session.root(sessionID) === data.session.root(route.sessionID)) show(text);
    });
  },
};
