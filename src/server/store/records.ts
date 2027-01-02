import { lifecycleTelemetry } from '../telemetry.js';
import { randomUUID } from 'node:crypto';
import { GLOBAL_WORKSPACE_PROJECT_ID } from '../../shared/constants.js';
import { assertWritable } from './runtime.js';
import type { Row } from './runtime.js';
import { selectOneStmt, upsertRecordStmt, deleteRecordStmt } from './statements.js';
import { deserializeRow, serializeRow } from './serialize.js';
// Note: records.ts <-> redact.ts <-> caches.ts form an intentional import cycle
// (all cross-edges are function-body-only references, evaluated after runtime.ts).
// Do not add top-level evaluation dependencies across these three modules.
import { recordsCache, recordsCacheEntries, getDevicesCache, invalidateDevicesCache } from './caches.js';
import { invalidateSecretsCache } from './redact.js';
import { transaction, txDepth, emitChange } from './commit.js';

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
 if (kind === 'jobs' || kind === 'workspaceTurns') row.telemetry = lifecycleTelemetry(row, old);
 upsertRecordStmt.run(kind, row.id, serializeRow(kind, row));
 recordsCache.delete(kind);
 if (kind === 'devices') invalidateDevicesCache();
 if (kind === 'connections' || kind === 'mcpServers' || kind === 'settings') invalidateSecretsCache();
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
 if (kind === 'connections' || kind === 'mcpServers' || kind === 'settings') invalidateSecretsCache();
 if (old) emitChange(kind, id, old);
}

// Persist across restarts and share across provider connections on this installation.
export function installationDeviceId(): string {
 return transaction(() => {
  const existing = get('system', 'installation');
  if (existing?.deviceId) return existing.deviceId;
  return put('system', { id: 'installation', deviceId: randomUUID() }).deviceId;
 });
}
