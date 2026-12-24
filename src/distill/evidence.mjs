import { redactText } from '../packs/record-store.mjs';

// Cover drive-letter paths both before and after slash normalization, and UNC shares.
export const ABSOLUTE_PATH = /(?:\b[a-z]:[\\/]|\\\\[^\\\s]+\\|(?<![\w*/.])\/(?=[\w.-]+\/))[^\s"'\x60)]+/i;

// Apply the record store's credential policy before text leaves local analysis.
export function redactEvidence(value, identifiers = []) {
  if (typeof value === 'string') {
    let text = redactText(value, { extraPatterns: [ABSOLUTE_PATH] }).text;
    for (const id of identifiers) {
      if (typeof id === 'string' && id.length >= 4) text = text.replaceAll(id, '[ID]');
    }
    return text;
  }
  if (Array.isArray(value)) return value.map((entry) => redactEvidence(entry, identifiers));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactEvidence(entry, identifiers)]));
  }
  return value;
}

// Give the model only the evidence used for drafting. Keep local file names,
// commands, provenance and concrete session/task identifiers in the miner.
export function modelEvidence(cluster, feedback) {
  const identifiers = [...(cluster.session_ids ?? []), ...(cluster.task_ids ?? [])];
  const citations = (cluster.citations ?? []).slice(0, 5).map((c) => {
    identifiers.push(c.session_id, c.task_id);
    return {
      role: c.role,
      event_type: c.event_type,
      tool: c.tool,
      turn: c.turn,
      detector: c.detector,
      excerpt: c.excerpt,
    };
  });
  const fields = [
    'kind', 'summary', 'occurrence_count', 'session_count', 'event_type', 'role', 'tools',
    'path_pattern', 'detector', 'recommended_expect_detector', 'recommended_within_turns', 'error_signature',
  ];
  const sample = Object.fromEntries(fields.map((key) => [key, cluster[key]]));
  const safe = redactEvidence({ cluster: { ...sample, citations }, feedback }, identifiers);
  for (const citation of safe.cluster.citations) {
    if (typeof citation.excerpt === 'string') citation.excerpt = citation.excerpt.slice(0, 400);
  }
  return safe;
}
