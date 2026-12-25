// Compares working habits across imported sessions. Reports counts only: no code, commands or paths.
const median = v => { const s = [...v].sort((a, b) => a - b); return s.length ? (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2 : null; };
const share = (n, d) => (d ? n / d : null);
const isEdit = a => a.ok !== false && (a.kind === 'edit' || a.kind === 'script_edit');
const singleLookup = t => t.actions.length === 1 && t.actions[0].kind === 'lookup';

function countRetries(turns) {
  const failed = new Set();
  const pending = new Map();
  let retries = 0;
  turns.forEach((turn, i) => {
    // Calls in one response cannot react to one another's results.
    for (const key of pending.get(i) ?? []) failed.add(key);
    pending.delete(i);
    for (const action of turn.actions) {
      if (action.command) {
        const key = JSON.stringify([action.workdir, action.command]);
        if (failed.delete(key)) retries += 1;
        if (action.ok === false) {
          const next = action.retryFromTurn ?? i + 1;
          if (!pending.has(next)) pending.set(next, []);
          pending.get(next).push(key);
        }
      }
      if (isEdit(action)) {
        failed.clear();
        pending.clear();
      }
    }
  });
  return retries;
}

/** Habits of one session, or null if it changed no files or was very short. */
export function sessionHabits({ turns }, { minTurns = 8 } = {}) {
  const flat = turns.flatMap(t => t.actions);
  const edits = flat.filter(isEdit);
  if (turns.length < minTurns || !edits.length) return null;
  const first = flat.findIndex(isEdit), last = flat.findLastIndex(isEdit);
  const after = flat.slice(last + 1);
  const serial = turns.filter((t, i) => i > 0 && singleLookup(t) && singleLookup(turns[i - 1])).length;
  const blind = countRetries(turns);
  return {
    turns: turns.length, actions: flat.length,
    bundled: turns.filter(t => t.actions.length > 1).length,
    serial_lookups: serial, lookups_before_edit: flat.slice(0, first).filter(a => a.kind === 'lookup').length,
    edits: edits.length, script_edits: edits.filter(a => a.kind === 'script_edit').length,
    checks: flat.filter(a => a.kind === 'check').length, blind_retries: blind,
    checked_last_edit: after.some(a => a.kind === 'check'), read_own_diff: after.some(a => a.kind === 'diff' && a.ok !== false && a.showsPatch !== false),
  };
}

/** Group sessions by model and agent, and report each group's habits. */
export function compareHabits(sessions, options) {
  const groups = new Map();
  for (const s of sessions) {
    const h = s && sessionHabits(s, options); if (!h) continue;
    const key = `${s.model} (${s.source})`;
    (groups.get(key) ?? groups.set(key, []).get(key)).push(h);
  }
  const sum = (v, k) => v.reduce((n, h) => n + Number(h[k]), 0);
  return [...groups].map(([group, v]) => ({
    group, sessions: v.length, median_turns: median(v.map(h => h.turns)),
    actions_per_turn: share(sum(v, 'actions'), sum(v, 'turns')), bundled_turns: share(sum(v, 'bundled'), sum(v, 'turns')),
    serial_lookup_turns: share(sum(v, 'serial_lookups'), sum(v, 'turns')), lookups_before_first_edit: median(v.map(h => h.lookups_before_edit)),
    edits_by_script: share(sum(v, 'script_edits'), sum(v, 'edits')), checks_per_edit: share(sum(v, 'checks'), sum(v, 'edits')),
    check_after_last_edit: share(sum(v, 'checked_last_edit'), v.length), diff_after_last_edit: share(sum(v, 'read_own_diff'), v.length),
    blind_retries_per_100_turns: 100 * share(sum(v, 'blind_retries'), sum(v, 'turns')),
  })).sort((a, b) => b.sessions - a.sessions);
}
