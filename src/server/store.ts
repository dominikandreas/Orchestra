// Store barrel (Phase 3B M3a). The implementation lives in ./store/ submodules,
// split by concern; this file re-exports every public name so all existing
// `./store.js` import paths (server modules, CLI, scripts, tests) stay valid.
//
// Import order below preserves the original single-file initialization order:
// runtime (env shim, dataDir, db, WAL/migrations, eventBus) -> key (master key,
// encrypt/decrypt, hash/token) -> commit (change feed, revision, transaction)
// -> events -> records -> auth -> redact. Module-level side effects (db creation,
// migration retry, master key creation, data_version read) still run exactly
// once, in that order, because ESM evaluates each dependency before the barrel
// body that re-exports from it.
export { dataDir, storeReadOnly, StoreReadOnlyError, db, eventBus, GLOBAL_WORKSPACE_PROJECT_ID } from './store/runtime.js';
export type { Row } from './store/runtime.js';
export { ensureMasterKey, encrypt, decrypt, hash, token } from './store/key.js';
export { storeEpoch, CHANGE_LOG_LIMIT, storeRevision, changesSince, onCommittedChange, transaction } from './store/commit.js';
export type { ChangeEntry } from './store/commit.js';
export { eventsRevision, noteEventsChange, event, coalescedEvent, flushEvents, events, eventsPage, latestEventTimestamp, allEvents, eventsByType, waitForStoreCondition, maxEventSeq, copyEvents, deleteEventsForJob, countEvents, searchEvents } from './store/events.js';
export type { EventsPageResult } from './store/events.js';
export { all, get, findDeviceByHash, put, del, installationDeviceId } from './store/records.js';
export { admin, canProject, canOperate, audit, issueInvite, redeemInvite } from './store/auth.js';
export { collectSecrets, redactText, redact } from './store/redact.js';
