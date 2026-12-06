import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync, linkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { resolveDataDir } from './data-dir.js';
import { randomBytes, createHash, createCipheriv, createDecipheriv, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

// Accept Orchestra settings while retaining compatibility with existing installations.
for (const [name, value] of Object.entries(process.env)) {
 if (name.startsWith('ORCHESTRA_') && value !== undefined && process.env['RELAY_' + name.slice(10)] === undefined) {
  process.env['RELAY_' + name.slice(10)] = value;
 }
}

export const dataDir = resolveDataDir();
mkdirSync(dataDir, { recursive: true, mode: 0o700 });

/**
 * Isolated job workers open the database read-only. All of their domain
 * mutations go through authenticated, job-scoped IPC to the single owner
 * process (see owner-ipc.ts); a write attempted here fails closed.
 */
export const storeReadOnly = process.env.RELAY_STORE_ROLE === 'readonly';
export class StoreReadOnlyError extends Error {
  constructor(op: string) { super('Store is read-only in this process (' + op + '); route mutations through the owner IPC'); this.name = 'StoreReadOnlyError'; }
}
function assertWritable(op: string) { if (storeReadOnly) throw new StoreReadOnlyError(op); }

export const db = new DatabaseSync(join(dataDir, 'relay.sqlite'), storeReadOnly ? { readOnly: true } : {});
// Concurrent first opens can make journal_mode return SQLITE_BUSY immediately,
// even with a busy handler. Retry only busy errors and only idempotent startup
// statements; never retry arbitrary transactions or hide other SQLite errors.
db.exec('PRAGMA busy_timeout=250');
const startupDeadline = performance.now() + 5000;
const startupWait = new Int32Array(new SharedArrayBuffer(4));
try {
 for (;;) {
  if (storeReadOnly) break;
  try {
   db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id)); CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,job TEXT NOT NULL,type TEXT NOT NULL,data TEXT NOT NULL,created TEXT NOT NULL); CREATE INDEX IF NOT EXISTS events_job ON events(job,seq); CREATE INDEX IF NOT EXISTS events_job_type ON events(job,type); PRAGMA user_version=1;`);
   break;
  } catch (err) {
   const code = (err as { errcode?: number }).errcode;
   if (typeof code !== 'number' || (code & 0xff) !== 5 || performance.now() >= startupDeadline) throw err;
   Atomics.wait(startupWait, 0, 0, Math.min(25, Math.max(0, startupDeadline - performance.now())));
  }
 }
} finally {
 db.exec('PRAGMA busy_timeout=5000');
}

import { GLOBAL_WORKSPACE_PROJECT_ID } from '../shared/constants.js';
export { GLOBAL_WORKSPACE_PROJECT_ID };
export type Row = { id: string; created: string; updated: string; [key: string]: any };

export const eventBus = new EventEmitter();
eventBus.setMaxListeners(500);

const selectAllStmt = db.prepare('SELECT data FROM records WHERE kind=?');
const selectOneStmt = db.prepare('SELECT data FROM records WHERE kind=? AND id=?');
const upsertRecordStmt = db.prepare('INSERT OR REPLACE INTO records(kind,id,data) VALUES(?,?,?)');
const deleteRecordStmt = db.prepare('DELETE FROM records WHERE kind=? AND id=?');
const insertEventStmt = db.prepare('INSERT INTO events(job,type,data,created) VALUES(?,?,?,?)');
const selectEventsStmt = db.prepare('SELECT * FROM events WHERE job=? AND seq>? ORDER BY seq LIMIT 500');
const selectAllEventsStmt = db.prepare('SELECT * FROM events WHERE job=? AND seq>? ORDER BY seq');
const selectEventsByTypeStmt = db.prepare('SELECT * FROM events WHERE job=? AND type=? AND seq>? ORDER BY seq');
const maxEventSeqStmt = db.prepare('SELECT COALESCE(MAX(seq),0) AS maxSeq FROM events WHERE job=?');
const copyEventsStmt = db.prepare('INSERT INTO events(job,type,data,created) SELECT ?,type,data,created FROM events WHERE job=? ORDER BY seq');
const deleteEventsForJobStmt = db.prepare('DELETE FROM events WHERE job=?');
const countEventsStmt = db.prepare('SELECT COUNT(*) AS cnt FROM events');
const searchStmtCache = new Map<string, ReturnType<typeof db.prepare>>();

function cachedSearchStmt(sql: string) {
 let s = searchStmtCache.get(sql);
 if (!s) {
  if (searchStmtCache.size >= 128) searchStmtCache.clear();
  s = db.prepare(sql);
  searchStmtCache.set(sql, s);
 }
 return s;
}

export function ensureMasterKey(filePath: string): Buffer {
  if (storeReadOnly) { const k = readFileSync(filePath); if (k.length !== 32) throw Error('Invalid master key length'); return k; }
 // Publish only a fully written key: creating the final pathname before writing
 // lets another process read an empty or partially written key at startup.
 const temporary = `${filePath}.${randomUUID()}.tmp`;
 try {
  writeFileSync(temporary, randomBytes(32), { mode: 0o600, flag: 'wx' });
  try { linkSync(temporary, filePath); }
  catch (err: any) { if (err?.code !== 'EEXIST') throw err; }
 } finally {
  try { unlinkSync(temporary); } catch (err: any) { if (err?.code !== 'ENOENT') throw err; }
 }
 const key = readFileSync(filePath);
 if (key.length !== 32) throw Error('Invalid master key length');
 return key;
}

const key = ensureMasterKey(join(dataDir, 'master.key'));

export function encrypt(value: any) {
 const iv = randomBytes(12);
 const c = createCipheriv('aes-256-gcm', key, iv);
 const body = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
 return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}

export function decrypt(value: string) {
 const b = Buffer.from(value, 'base64');
 const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
 d.setAuthTag(b.subarray(12, 28));
 return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString());
}

function hydrateMcpServer(row: Row): Row {
 if (typeof row.envEncrypted === 'string') {
  const { envEncrypted, ...rest } = row;
  try {
   const decrypted = decrypt(envEncrypted);
   if (decrypted && typeof decrypted === 'object' && !Array.isArray(decrypted)) {
    return { ...rest, env: decrypted };
   }
  } catch {}
  return rest;
 }
 return row;
}

function deserializeRow(kind: string, jsonText: string): Row {
 const row = JSON.parse(jsonText) as Row;
 return kind === 'mcpServers' ? hydrateMcpServer(row) : row;
}

function serializeRow(kind: string, row: Row): string {
 if (kind === 'mcpServers') {
  const { env, envEncrypted: _ignored, ...rest } = row;
  if (env && typeof env === 'object' && !Array.isArray(env)) {
   return JSON.stringify({ ...rest, envEncrypted: encrypt(env) });
  }
  return JSON.stringify(rest);
 }
 return JSON.stringify(row);
}

interface DevicesCache {
 rows: Row[];
 byId: Map<string, Row>;
 byHash: Map<string, Row>;
}

let devicesCache: DevicesCache | null = null;
let cacheDataVersion = -1;
const dataVersionStmt = db.prepare('PRAGMA data_version');
function refreshExternalCaches() {
 const version = Number((dataVersionStmt.get() as any).data_version);
 if (version !== cacheDataVersion) { invalidateAllCaches(); cacheDataVersion = version; }
}
let secretsCache: string[] | null = null;
let redactPatternsCache: string[] | null = null;

// Deserialized row cache for all(kind). data_version only changes for commits
// by other connections; local writes go through put/del, which drop the
// affected kind's entry here, so the cache stays exact within this process.
// Returned rows are shallow copies so callers can sort or mutate top-level
// fields without corrupting the cache.
const recordsCache = new Map<string, Row[]>();
let recordsCacheDataVersion = -1;

function recordsCacheEntries(kind: string): Row[] {
 const version = Number((dataVersionStmt.get() as any).data_version);
 if (version !== recordsCacheDataVersion) {
  recordsCache.clear();
  recordsCacheDataVersion = version;
 }
 const cached = recordsCache.get(kind);
 if (cached) return cached;
 const rows = (selectAllStmt.all(kind) as any[]).map((r) => deserializeRow(kind, r.data));
 recordsCache.set(kind, rows);
 return rows;
}

function invalidateSecretsCache() {
 secretsCache = null;
 redactPatternsCache = null;
}

function invalidateDevicesCache() {
 devicesCache = null;
}

function invalidateAllCaches() {
 invalidateDevicesCache();
 invalidateSecretsCache();
 recordsCache.clear();
}

function getDevicesCache(): DevicesCache {
 refreshExternalCaches();
 if (devicesCache) return devicesCache;
 const rows = (selectAllStmt.all('devices') as any[]).map((r) => JSON.parse(r.data) as Row);
 const byId = new Map<string, Row>();
 const byHash = new Map<string, Row>();
 for (const row of rows) {
  byId.set(row.id, row);
  if (typeof row.hash === 'string' && row.hash) byHash.set(row.hash, row);
 }
 devicesCache = { rows, byId, byHash };
 return devicesCache;
}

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

let txDepth = 0;
let savepointSeq = 0;
const pendingChanges: PendingChange[] = [];
// Job events must not escape an uncommitted transaction (including a rolled
// back savepoint). Changes are dispatched first after commit so revocations
// close local streams before any job event from the same commit is delivered.
const pendingEvents: { channel: string; value: { seq: number; job: string; type: string; data: any; created: string } }[] = [];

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

function emitChange(kind: string, id: string, row?: Row) {
 if (txDepth > 0) {
  pendingChanges.push({ kind, id, row });
  return;
 }
 dispatchChange({ kind, id, row });
}

export function all(kind: string): Row[] {
 if (kind === 'devices') return getDevicesCache().rows.map((r) => ({ ...r }));
 return recordsCacheEntries(kind).map((r) => ({ ...r }));
}

export function get(kind: string, id: string): Row | undefined {
 if (!id) return undefined;
 if (kind === 'devices') {
  const row = getDevicesCache().byId.get(id);
  return row ? { ...row } : undefined;
 }
 const r = selectOneStmt.get(kind, id) as any;
 return r ? deserializeRow(kind, r.data) : undefined;
}

export function findDeviceByHash(tokenHash: string): Row | undefined {
 if (!tokenHash) return undefined;
 const row = getDevicesCache().byHash.get(tokenHash);
 return row ? { ...row } : undefined;
}

export function put(kind: string, entry: Partial<Row> & { id?: string }): Row {
 assertWritable('put');
 if (kind === 'projects' && entry.id === GLOBAL_WORKSPACE_PROJECT_ID) throw Error('Reserved project ID');
 if (txDepth === 0) return transaction(() => put(kind, entry));
 const old = entry.id ? get(kind, entry.id) : undefined;
 const now = new Date().toISOString();
 const row = { id: randomUUID(), created: now, ...old, ...entry, updated: now } as Row;
 upsertRecordStmt.run(kind, row.id, serializeRow(kind, row));
 recordsCache.delete(kind);
 if (kind === 'devices') invalidateDevicesCache();
 if (kind === 'connections' || kind === 'mcpServers') invalidateSecretsCache();
 emitChange(kind, row.id, row);
 return row;
}

export function del(kind: string, id: string): void {
 assertWritable('del');
 // Keep the scope used for deletion notifications consistent with the row
 // actually deleted, including when another SQLite connection is writing.
 if (txDepth === 0) return transaction(() => del(kind, id));
 const old = get(kind, id);
 deleteRecordStmt.run(kind, id);
 recordsCache.delete(kind);
 if (kind === 'devices') invalidateDevicesCache();
 if (kind === 'connections' || kind === 'mcpServers') invalidateSecretsCache();
 if (old) emitChange(kind, id, old);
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

export const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export const token = () => randomBytes(32).toString('base64url');

export function event(job: string, type: string, data: any) {
 assertWritable('event');
 const now = new Date().toISOString();
 const redacted = redact(data);
 const info = insertEventStmt.run(job, type, JSON.stringify(redacted), now);
 const seq = Number(info.lastInsertRowid);
 eventsWatermark = Math.max(eventsWatermark, seq);
 const notification = { channel: `event:${job}`, value: { seq, job, type, data: redacted, created: now } };
 if (txDepth > 0) pendingEvents.push(notification);
 else eventBus.emit(notification.channel, notification.value);
}

export function events(job: string, after = 0) {
 return (selectEventsStmt.all(job, after) as any[]).map((r) => ({ ...r, data: JSON.parse(r.data) }));
}

export function allEvents(job: string, after = 0) {
 return (selectAllEventsStmt.all(job, after) as any[]).map((r) => ({ ...r, data: JSON.parse(r.data) }));
}

export function eventsByType(job: string, type: string, after = 0) {
 return (selectEventsByTypeStmt.all(job, type, after) as any[]).map((r) => ({ ...r, data: JSON.parse(r.data) }));
}

export async function waitForStoreCondition<T>(options: {
 kinds: readonly string[];
 check: () => T | false | null | undefined;
 timeoutMs?: number;
 fallbackIntervalMs?: number;
 signal?: AbortSignal;
}): Promise<T | undefined> {
 const initial = options.check();
 if (initial) return initial;
 if (options.signal?.aborted) return undefined;
 if (options.timeoutMs !== undefined && options.timeoutMs <= 0) return undefined;
 const kindsSet = new Set(options.kinds);
 return new Promise<T | undefined>((resolve, reject) => {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  const cleanup = () => {
   eventBus.off('change', onChange);
   options.signal?.removeEventListener('abort', onAbort);
   if (timer) clearTimeout(timer);
   if (interval) clearInterval(interval);
  };
  const finish = (val: T | undefined) => {
   if (settled) return;
   settled = true;
   cleanup();
   resolve(val);
  };
  const fail = (err: unknown) => {
   if (settled) return;
   settled = true;
   cleanup();
   reject(err);
  };
  const evaluate = () => {
   if (settled) return;
   try {
    if (options.signal?.aborted) {
     finish(undefined);
     return;
    }
    const result = options.check();
    if (result) finish(result);
   } catch (err) {
    fail(err);
   }
  };
  const onChange = (ev: any) => {
   if (ev && kindsSet.has(ev.kind)) evaluate();
  };
  const onAbort = () => finish(undefined);
  eventBus.on('change', onChange);
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.timeoutMs !== undefined) {
   timer = setTimeout(() => finish(undefined), options.timeoutMs);
   timer.unref?.();
  }
  const fb = options.fallbackIntervalMs ?? 2000;
  if (fb > 0) {
   interval = setInterval(evaluate, fb);
   interval.unref?.();
  }
 });
}

export function maxEventSeq(job: string): number {
 const row = maxEventSeqStmt.get(job) as any;
 return Number(row?.maxSeq || 0);
}

export function copyEvents(fromJob: string, toJob: string) {
 assertWritable('copyEvents');
 copyEventsStmt.run(toJob, fromJob);
 eventsWatermark++;
}

export function deleteEventsForJob(jobId: string): number {
 assertWritable('deleteEventsForJob');
 if (!jobId) return 0;
 const info = deleteEventsForJobStmt.run(jobId);
 eventsWatermark++;
 return Number(info.changes || 0);
}

export function countEvents(): number {
 const row = countEventsStmt.get() as any;
 return Number(row?.cnt || 0);
}

// Match against the JSON-encoded form so quotes and newlines in the query line up with stored text.
export function searchEvents(q: string, types: string[], limit = 2000, jobs?: string[]) {
 if (jobs && jobs.length === 0) return [];
 const pattern = '%' + JSON.stringify(q).slice(1, -1).replace(/[\\%_]/g, (m) => '\\' + m) + '%';
 const typeSql = types.map(() => '?').join(',');
 if (jobs && jobs.length > 0) {
  // Batch large IN lists safely under SQLite's bind parameter limit without starving later chunks.
  const out: any[] = [];
  const chunkSize = 400;
  for (let i = 0; i < jobs.length; i += chunkSize) {
   const slice = jobs.slice(i, i + chunkSize);
   const sql = `SELECT seq,job,type,data FROM events WHERE job IN (${slice.map(() => '?').join(',')}) AND type IN (${typeSql}) AND data LIKE ? ESCAPE '\\' ORDER BY seq DESC LIMIT ?`;
   const rows = cachedSearchStmt(sql).all(...slice, ...types, pattern, limit) as any[];
   for (const r of rows) out.push({ ...r, data: JSON.parse(r.data) });
  }
  out.sort((a, b) => b.seq - a.seq);
  return out.slice(0, limit);
 }
 const sql = `SELECT seq,job,type,data FROM events WHERE type IN (${typeSql}) AND data LIKE ? ESCAPE '\\' ORDER BY seq DESC LIMIT ?`;
 return (cachedSearchStmt(sql).all(...types, pattern, limit) as any[]).map((r) => ({ ...r, data: JSON.parse(r.data) }));
}

export const admin = (u: Row) => ['owner', 'admin'].includes(u.role);
// A stale membership (or an administrator role) does not make a deleted scope
// accessible. The global workspace is a deliberate virtual exception.
export const canProject = (u: Row, id: string) => id === GLOBAL_WORKSPACE_PROJECT_ID
 ? admin(u)
 : typeof id === 'string' && !!get('projects', id) && (admin(u) || (u.projects || []).includes(id));
export const canOperate = (u: Row, id: string) => canProject(u, id) && u.role !== 'viewer';
export function audit(actor: string, action: string, target: string) { put('audit', { actor, action, target }); }

export function issueInvite(userId?: string, role = 'viewer', projects: string[] = [], hours = 24) {
 return transaction(() => {
  const target = userId ? get('users', userId) : undefined;
  if (userId && (!target || target.disabled)) throw Object.assign(Error('Account unavailable'), { statusCode: 400 });
  const secret = token();
  const row = put('invites', { hash: hash(secret), userId, role: target ? target.role : role, projects, expires: Date.now() + hours * 3600000 });
  return { id: row.id, token: secret };
 });
}

export function redeemInvite(secret: string, name: string) {
 return transaction(() => {
  const invite = all('invites').find((i) => i.hash === hash(secret) && i.expires > Date.now());
  if (!invite) throw Object.assign(Error('This invite has expired or was already used.'), { statusCode: 400 });
  const user = invite.userId ? get('users', invite.userId) : put('users', { name, role: invite.role, projects: invite.projects });
  if (!user || user.disabled) throw Object.assign(Error('Account unavailable'), { statusCode: 400 });
  // An invite for an existing account must not acquire privileges granted after
  // issuance. In particular, an admin-issued invite must never become an
  // owner credential when its target is subsequently promoted. The enclosing
  // write transaction serializes this check with account changes.
  if (invite.userId && invite.role !== user.role) {
   throw Object.assign(Error('Account role changed; request a new invite'), { statusCode: 400 });
  }
  const raw = token();
  put('devices', { userId: user.id, name: 'Browser', hash: hash(raw) });
  del('invites', invite.id);
  return { token: raw, user };
 });
}

function expandSecretVariants(secrets: string[], includeRaw: boolean): string[] {
 const variants = new Set<string>();
 for (const s of secrets) {
  if (!s) continue;
  if (includeRaw) variants.add(s);
  const jsonEscaped = JSON.stringify(s).slice(1, -1);
  const slashEscaped = jsonEscaped.replace(/\//g, '\\/');
  const doubleEscaped = JSON.stringify(jsonEscaped).slice(1, -1);
  const doubleSlashEscaped = JSON.stringify(slashEscaped).slice(1, -1);
  variants.add(jsonEscaped);
  variants.add(slashEscaped);
  variants.add(doubleEscaped);
  variants.add(doubleSlashEscaped);
 }
 // Sort longest-first so shorter secret prefixes never mask longer secret tails during replacement.
 return [...variants].sort((a, b) => b.length - a.length);
}

function buildSecretsCache(): { secrets: string[]; patterns: string[] } {
 const raw: string[] = [];
 for (const c of all('connections')) {
  if (!c.secret) continue;
  try {
   const secret = decrypt(c.secret);
   for (const k of ['key', 'access', 'refresh']) {
    if (typeof secret[k] === 'string' && secret[k].length > 7) raw.push(secret[k]);
   }
  } catch {}
 }
 for (const s of all('mcpServers')) {
  const env = s.env;
  if (!env || typeof env !== 'object' || Array.isArray(env)) continue;
  for (const val of Object.values(env)) {
   if (typeof val === 'string' && val.length > 7) raw.push(val);
  }
 }
 const secrets = [...new Set(raw)].sort((a, b) => b.length - a.length);
 const patterns = expandSecretVariants(secrets, true);
 secretsCache = secrets;
 redactPatternsCache = patterns;
 return { secrets, patterns };
}

export function collectSecrets(): string[] {
 refreshExternalCaches();
 return [...(secretsCache ?? buildSecretsCache().secrets)];
}

export function redactText(input: string, secrets: string[]): string {
 let text = input;
 for (const v of expandSecretVariants(secrets, true)) {
  if (text.includes(v)) text = text.split(v).join('[REDACTED]');
 }
 return text;
}

export function redact(value: any): any {
 refreshExternalCaches();
 const patterns = redactPatternsCache ?? buildSecretsCache().patterns;
 const seen = new WeakMap<object, any>();
 const mask = (text: string): string => {
  for (const p of patterns) if (text.includes(p)) text = text.split(p).join('[REDACTED]');
  return text;
 };
 const walk = (item: any): any => {
  if (typeof item === 'string') return mask(item);
  if (!item || typeof item !== 'object') return item;
  if (seen.has(item)) return seen.get(item);
  const result: any = Array.isArray(item) ? [] : {};
  seen.set(item, result);
  for (const [key, val] of Object.entries(item)) {
   const masked = mask(key);
   let target = masked;
   // Distinct keys can collapse after masking. Preserve both values without
   // restoring either secret, including when a literal suffixed key exists.
   let suffix = 2;
   while (Object.hasOwn(result, target)) target = `${masked} (${suffix++})`;
   Object.defineProperty(result, target, { value: walk(val), enumerable: true, writable: true, configurable: true });
  }
  return result;
 };
 return walk(value);
}

// Persist across restarts and share across provider connections on this installation.
export function installationDeviceId(): string {
 return transaction(() => {
  const existing = get('system', 'installation');
  if (existing?.deviceId) return existing.deviceId;
  return put('system', { id: 'installation', deviceId: randomUUID() }).deviceId;
 });
}
