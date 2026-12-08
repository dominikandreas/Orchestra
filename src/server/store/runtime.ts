import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolveDataDir } from '../data-dir.js';
import { runSchemaMigrations } from '../migrations.js';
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
export function assertWritable(op: string) { if (storeReadOnly) throw new StoreReadOnlyError(op); }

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
   db.exec('PRAGMA journal_mode=WAL');
   runSchemaMigrations(db, { readOnly: storeReadOnly });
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

import { GLOBAL_WORKSPACE_PROJECT_ID } from '../../shared/constants.js';
export { GLOBAL_WORKSPACE_PROJECT_ID };
export type Row = { id: string; created: string; updated: string; [key: string]: any };

export const eventBus = new EventEmitter();
eventBus.setMaxListeners(500);
