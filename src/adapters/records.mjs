// Record storage for adapters whose host has no message channel for plugins.
// Pure Node >=22.19 ESM, zero external dependencies.

import { createRecordStore } from '../packs/index.mjs';

/**
 * Create a record store that never fails a hook when a record cannot be saved.
 * The first failed write warns on stderr, because stdout can carry JSON lines.
 */
export function createAdapterRecordStore(options) {
  const store = createRecordStore({
    ...options,
    onWriteError: (err) => process.stderr.write(
      `modulator: records are not being saved in ${store.recordsDir} (${err.message}). This does not stop the rules.\n`,
    ),
  });
  return store;
}
