import { db } from './runtime.js';
import type { Row } from './runtime.js';
import { selectAllStmt } from './statements.js';
import { deserializeRow } from './serialize.js';
import { invalidateSecretsCache } from './redact.js';

interface DevicesCache {
 rows: Row[];
 byId: Map<string, Row>;
 byHash: Map<string, Row>;
}

let devicesCache: DevicesCache | null = null;
let cacheDataVersion = -1;
export const dataVersionStmt = db.prepare('PRAGMA data_version');
export function refreshExternalCaches() {
 const version = Number((dataVersionStmt.get() as any).data_version);
 if (version !== cacheDataVersion) { invalidateAllCaches(); cacheDataVersion = version; }
}

// Deserialized row cache for all(kind). data_version only changes for commits
// by other connections; local writes go through put/del, which drop the
// affected kind's entry here, so the cache stays exact within this process.
// Returned rows are shallow copies so callers can sort or mutate top-level
// fields without corrupting the cache.
export const recordsCache = new Map<string, Row[]>();
let recordsCacheDataVersion = -1;

export function recordsCacheEntries(kind: string): Row[] {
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


export function invalidateDevicesCache() {
 devicesCache = null;
}

export function invalidateAllCaches() {
 invalidateDevicesCache();
 invalidateSecretsCache();
 recordsCache.clear();
}

export function getDevicesCache(): DevicesCache {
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
