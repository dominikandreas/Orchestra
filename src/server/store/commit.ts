import { randomUUID } from 'node:crypto';
import { assertWritable, db, eventBus } from './runtime.js';
import type { Row } from './runtime.js';
import { dataVersionStmt, invalidateAllCaches } from './caches.js';

let revision = 1;
// data_version changes only for commits by other connections. Keep this marker
// independent of the cache marker: device/secret reads may refresh their caches
// before an HTTP request asks for a state validator.
let revisionDataVersion = Number((dataVersionStmt.get() as any).data_version);

/**
 * Ordered change feed (owner process). Every committed, non-ephemeral change gets
 * a strictly increasing sequence number (the store revision). A bounded ring
 * keeps recent entries with the scope they had at commit time, so deletions and
 * moves can still be visibility-filtered. A cursor from another epoch (owner
 * restart) or older than the retained window is expired: consumers must take a
 * full authorized snapshot instead of replaying.
 */
export const storeEpoch = randomUUID();
export const CHANGE_LOG_LIMIT = Number(process.env.ORCHESTRA_CHANGE_LOG_LIMIT || process.env.RELAY_CHANGE_LOG_LIMIT) > 0 ? Number(process.env.ORCHESTRA_CHANGE_LOG_LIMIT || process.env.RELAY_CHANGE_LOG_LIMIT) : 5000;
export interface ChangeEntry { revision: number; kind: string; id?: string; [scope: string]: any }
const changeLog: ChangeEntry[] = [];
let changeLogFloor = revision; // highest revision no longer (or never) retained
function recordChange(entry: ChangeEntry) {
  changeLog.push(entry);
  while (changeLog.length > CHANGE_LOG_LIMIT) changeLogFloor = changeLog.shift()!.revision;
}
/** Unscoped marker for writes made outside the owner (unsupported writers). */
function noteExternalChange() {
  revision++;
  recordChange({ revision, kind: '*' });
}
export function storeRevision() {
  const version = Number((dataVersionStmt.get() as any).data_version);
  if (version !== revisionDataVersion) { revisionDataVersion = version; noteExternalChange(); }
  return revision;
}

// Watermark for events-table writes. Event inserts do not advance the record
// revision, so consumers that memoize on storeRevision() must also key on this
// (e.g. evaluateTargets, whose subagent summaries read allEvents). Only the
// owner process writes events (workers fail closed via assertWritable), and
// commits by other connections bump data_version, which storeRevision() picks
// up; a local counter is therefore exact.
let eventsWatermark = 0;
export function eventsRevision(): number { return eventsWatermark; }
/** Bump the events watermark after a write that bypasses event()/copyEvents()/deleteEventsForJob()
 *  (raw SQL in maintenance compaction / transcript trimming / fork copy), so revision-keyed
 *  memo caches see the change. */
export function noteEventsChange(): void { eventsWatermark++; }
/** Entries after the cursor, or null when it is expired or invalid (take a snapshot). */
export function changesSince(epoch: string | undefined, cursor: number): ChangeEntry[] | null {
  storeRevision();
  if (epoch !== storeEpoch || !Number.isSafeInteger(cursor) || cursor < changeLogFloor || cursor > revision) return null;
  return changeLog.filter((e) => e.revision > cursor);
}

// Streams re-validate their authorization synchronously on the commit path, before
// any stream-visible notification is dispatched, so a committed revocation closes
// matching streams and no further data is enqueued for them (bytes already
// handed to the socket may still arrive).
const authorityListeners = new Set<(change: ChangeEntry) => void>();
export function onCommittedChange(fn: (change: ChangeEntry) => void): () => void {
  authorityListeners.add(fn);
  return () => { authorityListeners.delete(fn); };
}

interface PendingChange {
 kind: string;
 id: string;
 row?: Row;
}

export let txDepth = 0;
let savepointSeq = 0;
const pendingChanges: PendingChange[] = [];
// Job events must not escape an uncommitted transaction (including a rolled
// back savepoint). Changes are dispatched first after commit so revocations
// close local streams before any job event from the same commit is delivered.
export const pendingEvents: { channel: string; value: { seq: number; job: string; type: string; data: any; created: string } }[] = [];

const EPHEMERAL_KINDS = new Set(['locks', 'triggers', 'workspaceLeases', 'workspaceProcesses', 'workspaceMigrations']);

function dispatchChange(change: PendingChange) {
 if (!EPHEMERAL_KINDS.has(change.kind)) revision++;
 const row = change.row;
 const entry: ChangeEntry = {
  revision,
  kind: change.kind,
  id: change.id,
  projectId: row?.projectId,
  sessionId: row?.sessionId,
  workspaceSessionId: row?.workspaceSessionId,
  pipelineId: row?.pipelineId,
  changeId: row?.changeId,
  threadId: row?.threadId,
  jobId: row?.jobId,
  deploymentId: row?.deploymentId,
  authorId: row?.authorId,
  repoId: row?.repoId,
  ownerId: row?.ownerId,
  shared: row?.shared,
  projects: row?.projects
 };
 if (!EPHEMERAL_KINDS.has(change.kind)) recordChange(entry);
 for (const fn of [...authorityListeners]) { try { fn(entry); } catch {} }
 eventBus.emit('change', entry);
}

export function emitChange(kind: string, id: string, row?: Row) {
 if (txDepth > 0) {
  pendingChanges.push({ kind, id, row });
  return;
 }
 dispatchChange({ kind, id, row });
}

// Transactions use a synchronous SQLite connection. Never let a callback return a
// promise: committing before it settles would silently split the operation.
function runTransactionCallback<T>(fn: () => T): T {
 if (fn.constructor?.name === 'AsyncFunction') throw Error('Transaction callback must be synchronous');
 const result = fn();
 if (result !== null && (typeof result === 'object' || typeof result === 'function') && typeof (result as any).then === 'function') {
  // Avoid an unhandled rejection from an accidentally returned native promise.
  if (result instanceof Promise) void result.catch(() => {});
  throw Error('Transaction callback must be synchronous');
 }
 return result;
}

export function transaction<T>(fn: () => T): T {
 assertWritable('transaction');
 if (txDepth === 0) {
  db.exec('BEGIN IMMEDIATE');
  txDepth = 1;
  let active = true;
  try {
   const result = runTransactionCallback(fn);
   db.exec('COMMIT');
   active = false;
   txDepth = 0;
   const toEmit = pendingChanges.splice(0);
   const eventsToEmit = pendingEvents.splice(0);
   for (const item of toEmit) dispatchChange(item);
   for (const item of eventsToEmit) eventBus.emit(item.channel, item.value);
   return result;
  } catch (e) {
   pendingChanges.length = 0;
   pendingEvents.length = 0;
   invalidateAllCaches();
   if (active) {
    txDepth = 0;
    try { db.exec('ROLLBACK'); } catch {}
   }
   throw e;
  }
 }

 const sp = `sp_${++savepointSeq}`;
 const changeCheckpoint = pendingChanges.length;
 const eventCheckpoint = pendingEvents.length;
 db.exec(`SAVEPOINT ${sp}`);
 txDepth++;
 let depthActive = true;
 try {
  const result = runTransactionCallback(fn);
  db.exec(`RELEASE SAVEPOINT ${sp}`);
  depthActive = false;
  txDepth--;
  return result;
 } catch (e) {
  pendingChanges.length = changeCheckpoint;
  pendingEvents.length = eventCheckpoint;
  invalidateAllCaches();
  if (depthActive) txDepth--;
  try {
   db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
   db.exec(`RELEASE SAVEPOINT ${sp}`);
  } catch {}
  throw e;
 }
}
