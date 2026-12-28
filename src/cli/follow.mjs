// The records of one project, and `modulator summary --follow`: one line for each new action, as it is
// recorded, for hosts that have no place for the lines.
import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { activityLine, describeActivity, ruleDescriptions } from '../adapters/activity-line.mjs';
import { sessionFileName } from '../adapters/claude-code/adapter.mjs';
import { checkoutRoot } from '../adapters/dsh/index.mjs';
import { listOpinions } from '../config/user-config.mjs';
import { latestRecords } from '../eval/records.mjs';
import { discoverPacks } from '../packs/index.mjs';
import { canonicalizeRepoPath, checkStoreFile } from '../packs/local-files.mjs';
import { projectFile } from '../packs/record-store.mjs';
import { laterPassed } from './session-summary.mjs';

const listDir = (dir) => {
  try { return readdirSync(dir).sort(); } catch { return []; }
};
const recordFiles = (dir) => listDir(dir).filter((name) => name.endsWith('.jsonl')).map((name) => join(dir, name));

function safeStat(file) {
  try { return checkStoreFile(file); } catch { return null; }
}

function readStorageFile(file) {
  if (!safeStat(file)) return null;
  try {
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = fstatSync(fd);
      return stat.isFile() && stat.nlink === 1 ? readFileSync(fd, 'utf8') : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** The complete records of a file. A writer can be in the middle of the last line. */
function readRecordFile(file) {
  const text = readStorageFile(file);
  if (text === null) return [];
  const records = [];
  for (const line of text.split('\n').slice(0, -1)) {
    try {
      const record = JSON.parse(line);
      if (record?.session_id && record.record_id && record.opportunity && record.decision && record.delivery && record.response) records.push(record);
    } catch { /* Not a record. */ }
  }
  return latestRecords(records);
}

/**
 * The checkout and the host of a session, as far as they are known. The record store notes the checkout.
 * Hosts that run Modulator from hooks also keep a session file, in a folder with the name of the host.
 */
function sessionOrigin(file, sessionId, stateDir) {
  let root = readStorageFile(projectFile(file))?.replace(/\n$/, '') || null;
  const sessionFile = sessionFileName(sessionId);
  const folder = listDir(stateDir).find((name) => name.endsWith('-sessions') && safeStat(join(stateDir, name, sessionFile)));
  if (folder && !root) {
    try {
      const saved = JSON.parse(readStorageFile(join(stateDir, folder, sessionFile)))?.root;
      if (typeof saved === 'string') root = canonicalizeRepoPath(checkoutRoot(saved));
    } catch { /* The session file is being replaced, or its folder is gone. */ }
  }
  return { root, host: folder?.slice(0, -'-sessions'.length) ?? null };
}

/** The records of the sessions in checkout `root`, with the host of each session where it is known. */
export function projectRecords({ recordsDir, stateDir, root }) {
  const wanted = canonicalizeRepoPath(root);
  const records = [];
  const hosts = new Map();
  let unknown = 0;
  for (const file of recordFiles(recordsDir)) {
    const own = readRecordFile(file);
    if (!own.length) continue;
    const origin = sessionOrigin(file, own[0].session_id, stateDir);
    if (!origin.root) unknown += 1;
    if (origin.root !== wanted) continue;
    records.push(...own);
    if (origin.host) hosts.set(own[0].session_id, origin.host);
  }
  return { records, hosts, unknown };
}

/** The descriptions of the rules that can apply in this project, for the rules without a phrase of their own. */
function projectRules(root) {
  try {
    const { packs } = discoverPacks({
      repoPath: root, stacks: null, detectStacks: true, opinions: listOpinions(), includeFailedTeamPacks: true,
    });
    return ruleDescriptions(packs.flatMap(({ pack }) => pack.rules.map((rule) => ({ rule }))));
  } catch {
    return () => undefined; // The rule IDs stand in for them.
  }
}

const isDelivered = ({ decision, delivery }) => decision.status === 'selected' && delivery.status === 'delivered';
// Rules that hold the same finish share one message, which only the first record reports as delivered.
const isCombined = ({ decision }) => decision.suppression_reason === 'conflict_combined_finish_refusal';
const holdsFinish = ({ opportunity: o }) => o.action_type === 'refuse' && o.target === 'finish';
const keyOf = ({ session_id: session, record_id: id }) => `${session}\0${id}`;

/**
 * Returns a function that reads what changed and returns the new lines. The first call only notes what is
 * already there. A record is written again when its state changes, so each one is reported once.
 */
export function createFollower({ recordsDir, stateDir, root, describeRule = projectRules(root) }) {
  const wanted = canonicalizeRepoPath(root);
  const signatures = new Map();
  const reported = new Set();
  const held = new Map(); // Session → the records that hold its finish.
  let started = false;

  return function poll() {
    const lines = [];
    for (const file of recordFiles(recordsDir)) {
      const stat = safeStat(file);
      const signature = stat && `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
      if (!stat || signatures.get(file) === signature) continue;
      signatures.set(file, signature);
      const records = readRecordFile(file);
      if (!records.length) continue;
      const session = records[0].session_id;
      const fresh = records.filter((record) => isDelivered(record) && !reported.has(keyOf(record)));
      for (const record of fresh) reported.add(keyOf(record));
      const origin = sessionOrigin(file, session, stateDir);
      if (origin.root !== wanted) continue;
      const say = (line) => line && lines.push(origin.host ? `${line} (${origin.host})` : line);
      const group = held.get(session) ?? { holds: new Set(), missing: false };
      const { holds } = group;
      const ofEvent = (seq) => records.filter(({ opportunity }) => opportunity.seq === seq);
      for (const hold of (started ? fresh : records.filter(isDelivered)).filter(holdsFinish)) {
        for (const record of [hold, ...ofEvent(hold.opportunity.seq).filter(isCombined)]) holds.add(keyOf(record));
      }

      // Actions on one event share a line.
      const events = Map.groupBy(started ? fresh : [], ({ opportunity }) => opportunity.seq);
      for (const [seq, own] of [...events].sort(([a], [b]) => a - b)) {
        say(describeActivity(
          own.map(({ opportunity }) => opportunity),
          own.map(({ opportunity }) => ({ rule_id: opportunity.rule_id, status: 'delivered' })),
          { eventType: own[0].opportunity.event_type, records: ofEvent(seq), describeRule },
        ));
      }

      const observed = records.filter((record) => holds.has(keyOf(record)));
      const open = observed.filter((record) => !laterPassed(record, records));
      // Retention can remove a hold before its result is known.
      const missing = group.missing || observed.length < holds.size;
      // A finish that passes writes no record, so this cannot say that one did, or that no other check is open.
      if (holds.size && !open.length && !missing && started) say(activityLine('the checks that held the finish passed'));
      if (open.length) held.set(session, { holds: new Set(open.map(keyOf)), missing });
      else held.delete(session);
    }
    started = true;
    return lines;
  };
}

/** Print the new lines of a project until Ctrl+C, or until the reader closes the pipe. */
export function followActivity(source, io, { interval = 1000 } = {}) {
  const poll = createFollower(source);
  poll();
  return new Promise((done, reject) => {
    const cleanup = () => {
      clearInterval(timer);
      for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, stop);
      process.stdout.off('error', stop);
    };
    const stop = () => {
      cleanup();
      done(0);
    };
    const timer = setInterval(() => {
      for (const line of poll()) io.stdout(`${line}\n`);
    }, interval);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop);
    process.stdout.once('error', stop);
    try {
      io.stderr(`Following Modulator in ${source.root}. Press Ctrl+C to stop.\n`);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}
