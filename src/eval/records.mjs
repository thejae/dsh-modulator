// Record sinks replace earlier snapshots on delivery and response updates.
export function latestRecords(records) {
  const snapshots = new Map();
  for (const record of records) {
    // Partial records supplied by trial runners may have no record_id.
    const key = record?.record_id ? `${record.session_id}#${record.record_id}` : record;
    snapshots.set(key, record);
  }
  return [...snapshots.values()];
}
