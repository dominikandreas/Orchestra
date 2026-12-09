/**
 * Centralized model-catalog freshness service.
 *
 * Pi ships static builtin model data, but the live catalog (new models,
 * corrected limits/pricing) is served overlay-style by pi.dev per provider
 * (`withRemoteCatalog` in pi-coding-agent). Owner `runtime()` instances never
 * fetch on their own (`refreshOnCreate: false`), so without this service the
 * overlay file (`models-store.json`) would stay empty forever and new models
 * would never appear.
 *
 * This module owns the only network refresh path:
 * - deduplicated (one in-flight refresh shared by all callers),
 * - bounded (Pi's 4s per-provider attempt timeout plus an overall timeout),
 * - non-blocking (startup + scheduler fire-and-forget; request paths only do
 *   a local stored-overlay restore),
 * - failure-safe (invalid/empty/failed results never wipe last-known-good
 *   entries; errors are recorded per provider with backoff retry state),
 * - owner-only for writes (read-only workers must route through owner IPC).
 *
 * Pi gates its public pi.dev catalog fetch on auth presence per provider
 * (`refreshModelsAuth: "configured"`): with no credential the network phase is
 * silently skipped and the overlay would stay empty forever. The refresh
 * therefore runs with gate-pass placeholder credentials held only in memory:
 * they satisfy the local auth check, are never persisted, and are never sent
 * anywhere (the catalog request carries no auth headers). The two providers
 * whose refresh DOES transmit credentials -- radius (org gateway config) and
 * openrouter (per-key personalization) -- are excluded from the shared refresh
 * instead: no placeholder is issued for them and they are filtered out of the
 * refresh provider list, so the central pass can neither leak auth material
 * nor record guaranteed per-provider failures. Their overlays keep whatever
 * user sessions persist; openai-codex (OAuth-only) gets an OAuth-flavored
 * placeholder so its public shard refreshes too.
 */
import { ModelRuntime, getAgentDir } from '@earendil-works/pi-coding-agent';
import { dirname, join, resolve } from 'node:path';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dataDir, get, put, storeReadOnly, StoreReadOnlyError } from './store.js';

export const MODEL_CATALOG_STATUS_ID = 'modelCatalogStatus';
export const MODEL_CATALOG_SOURCE = 'pi.dev';
export const DEFAULT_CATALOG_BASE_URL = 'https://pi.dev';
export const DEFAULT_MODEL_CATALOG_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const MODEL_CATALOG_REFRESH_TIMEOUT_MS = 60_000;
export const MODEL_CATALOG_BACKOFF_BASE_MS = 60_000;
export const MODEL_CATALOG_BACKOFF_MAX_MS = 3_600_000;

export type ModelCatalogStatus = {
  id: string;
  source: string;
  catalogBaseUrl: string;
  refreshIntervalMs: number;
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  errors: Record<string, string>;
  providerCount: number;
  modelCount: number;
  consecutiveFailures: number;
  refreshing: boolean;
  stale: boolean;
  offline: boolean;
};

/** Recommended stage model for change pipelines (validated against the refreshed catalog). */
export const RECOMMENDED_PIPELINE_MODEL = {
  provider: 'meta',
  model: 'muse-spark-1.3-contributor',
} as const;

export function modelCatalogRefreshIntervalMs(): number {
  const raw = process.env.ORCHESTRA_MODEL_CATALOG_INTERVAL_MS || process.env.RELAY_MODEL_CATALOG_INTERVAL_MS;
  const parsed = raw ? Number(raw) : NaN;
  if (Number.isFinite(parsed) && parsed !== 0) return Math.max(10_000, Math.floor(parsed));
  return DEFAULT_MODEL_CATALOG_REFRESH_INTERVAL_MS;
}

export function catalogBaseUrl(): string {
  return (process.env.ORCHESTRA_MODEL_CATALOG_BASE_URL || process.env.RELAY_MODEL_CATALOG_BASE_URL || DEFAULT_CATALOG_BASE_URL).replace(/\/$/, '');
}

/**
 * Mirrors `resolveModelsPath()` in providers.ts without importing it (this
 * module is imported by providers.ts, so the dependency runs one way only).
 */
export function resolveCatalogModelsPath(): string {
  const candidates = [
    process.env.ORCHESTRA_MODELS_PATH || process.env.PI_MODELS_PATH,
    join(dataDir, 'models.json'),
    join(dataDir, 'admin-pi', 'models.json'),
    join(getAgentDir(), 'models.json'),
    ...(process.env.ORCHESTRA_INSTALLATION ? [join(process.env.ORCHESTRA_INSTALLATION, 'models.json')] : []),
    resolve('models.json'),
  ].filter((p): p is string => Boolean(p));
  return candidates.find((p) => existsSync(p)) ?? join(dataDir, 'models.json');
}

export function catalogStorePath(modelsPath?: string): string {
  return join(dirname(modelsPath ?? resolveCatalogModelsPath()), 'models-store.json');
}

/**
 * Minimal in-memory models store with the same read/write/delete shape Pi's
 * `ModelsStore` uses. The package root does not export its store classes (and
 * the exports map blocks deep imports), so the seeded workspace snapshot uses
 * this structural equivalent instead of `InMemoryCodingAgentModelsStore`.
 */
export class MemoryModelsStore {
  entries = new Map<string, any>();
  async read(providerId: string): Promise<any> {
    const entry = this.entries.get(providerId);
    return entry ? structuredClone(entry) : undefined;
  }
  async write(providerId: string, entry: any): Promise<void> {
    this.entries.set(providerId, structuredClone(entry));
  }
  async delete(providerId: string): Promise<void> {
    this.entries.delete(providerId);
  }
}

/** Atomically restore one provider shard in the overlay file (tmp + rename). */
function writeOverlayEntry(storePath: string, providerId: string, entry: any): void {
  let current: Record<string, any> = {};
  try {
    const raw = readFileSync(storePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') current = parsed;
  } catch {}
  current[providerId] = structuredClone(entry);
  const tmp = storePath + '.tmp-' + process.pid + '-' + Date.now();
  writeFileSync(tmp, JSON.stringify(current, null, 2));
  renameSync(tmp, storePath);
}
function storedStatus(): Record<string, any> | undefined {
  return get('system', MODEL_CATALOG_STATUS_ID) as Record<string, any> | undefined;
}

let inFlight: Promise<ModelCatalogStatus> | null = null;
let schedulerTimer: ReturnType<typeof setTimeout> | undefined;
let schedulerRunning = false;

export function isCatalogRefreshing(): boolean {
  return inFlight !== null;
}

export function isCatalogStale(
  status: { lastSuccessAt?: string | null; lastAttemptAt?: string | null } | undefined,
  nowMs: number,
  intervalMs: number,
): boolean {
  if (!status?.lastSuccessAt) return true;
  const at = Date.parse(status.lastSuccessAt);
  if (!Number.isFinite(at)) return true;
  return nowMs - at >= intervalMs;
}

/** Bounded exponential backoff for failed refreshes (deterministic, no jitter for testability). */
export function nextRetryDelayMs(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return MODEL_CATALOG_BACKOFF_BASE_MS;
  const exp = Math.min(consecutiveFailures - 1, 6);
  return Math.min(MODEL_CATALOG_BACKOFF_BASE_MS * 2 ** exp, MODEL_CATALOG_BACKOFF_MAX_MS);
}

export function getModelCatalogStatus(): ModelCatalogStatus {
  const stored = storedStatus();
  const intervalMs = modelCatalogRefreshIntervalMs();
  const nowMs = Date.now();
  return {
    id: MODEL_CATALOG_STATUS_ID,
    source: MODEL_CATALOG_SOURCE,
    catalogBaseUrl: catalogBaseUrl(),
    refreshIntervalMs: intervalMs,
    lastSuccessAt: stored?.lastSuccessAt ?? null,
    lastAttemptAt: stored?.lastAttemptAt ?? null,
    lastError: stored?.lastError ?? null,
    errors: stored?.errors ?? {},
    providerCount: stored?.providerCount ?? 0,
    modelCount: stored?.modelCount ?? 0,
    consecutiveFailures: stored?.consecutiveFailures ?? 0,
    refreshing: isCatalogRefreshing(),
    stale: isCatalogStale(stored, nowMs, intervalMs),
    offline: process.env.PI_OFFLINE !== undefined,
  };
}

function readStoreFile(): Record<string, any> {
  try {
    const raw = readFileSync(catalogStorePath(), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Gate-pass credentials for the shared catalog refresh (see module docstring).
 * In-memory only, never persisted, never transmitted: pi.dev catalog requests
 * carry no auth headers. Radius/openrouter are excluded because their refresh
 * transmits credentials to third parties.
 */
const CATALOG_REFRESH_GATE_KEY = 'pi-catalog-refresh-gate';
const CATALOG_REFRESH_GATE_OAUTH = { type: 'oauth', access: 'pi-catalog-refresh-gate', refresh: 'pi-catalog-refresh-gate', expires: Date.now() + 24 * 60 * 60 * 1000 };
const CATALOG_REFRESH_EXCLUDED = new Set(['radius', 'openrouter']);
export function isCatalogRefreshExcluded(providerId: string): boolean {
  return CATALOG_REFRESH_EXCLUDED.has(providerId);
}
function refreshGateCredentials() {
  const apiKey = { type: 'api_key', key: CATALOG_REFRESH_GATE_KEY };
  return {
    read: async (providerId: string) => {
      if (CATALOG_REFRESH_EXCLUDED.has(providerId)) return undefined;
      if (providerId === 'openai-codex') return { ...CATALOG_REFRESH_GATE_OAUTH };
      return { ...apiKey };
    },
    list: async () => [],
    modify: async (providerId: string, fn: (c: any) => Promise<any>) => {
      const current = await (async (pid: string) => {
        if (CATALOG_REFRESH_EXCLUDED.has(pid)) return undefined;
        if (pid === 'openai-codex') return { ...CATALOG_REFRESH_GATE_OAUTH };
        return { ...apiKey };
      })(providerId);
      await fn(current);
    },
    delete: async () => {},
  };
}

export type RefreshModelCatalogOptions = {
  force?: boolean;
  reason?: string;
  timeoutMs?: number;
};

/**
 * Refresh the shared catalog overlay from pi.dev. Deduplicated: concurrent
 * callers share the same in-flight promise. Per-provider failures are recorded
 * in the persisted status (not thrown); only aborts/timeouts/catastrophic
 * failures throw after the status has been persisted.
 */
export function refreshModelCatalog(options: RefreshModelCatalogOptions = {}): Promise<ModelCatalogStatus> {
  if (storeReadOnly) throw new StoreReadOnlyError('model catalog refresh');
  if (inFlight) return inFlight;
  const task = (async (): Promise<ModelCatalogStatus> => {
    const started = new Date().toISOString();
    const prev = storedStatus();
    const failuresBefore = prev?.consecutiveFailures ?? 0;
    put('system', { id: MODEL_CATALOG_STATUS_ID, ...(prev || {}), lastAttemptAt: started });
    const offline = process.env.PI_OFFLINE !== undefined;
    const timeoutMs = options.timeoutMs ?? MODEL_CATALOG_REFRESH_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    try {
      const before = readStoreFile();
      const modelsPath = resolveCatalogModelsPath();
      const r = await ModelRuntime.create({
        credentials: refreshGateCredentials() as any,
        modelsPath,
        refreshOnCreate: false,
        allowModelNetwork: !offline,
        // Honor the configured catalog base URL (test fixtures, mirrors, proxies).
        catalogBaseUrl: catalogBaseUrl(),
      } as any);
      const signal = controller.signal as any;
      const providerIds: string[] = (r as any).getProviders().map((p: any) => p.id).filter((id: string) => !isCatalogRefreshExcluded(id));
      const result = await (r as any).refresh({
        allowNetwork: !offline,
        force: options.force === true ? true : undefined,
        signal,
        providers: providerIds,
      });
      if (signal.aborted || result?.aborted) throw Error(`Model catalog refresh ${options.reason || 'manual'} timed out after ${timeoutMs}ms`);
      const errors: Record<string, string> = {};
      const errorMap = result?.errors as Map<string, Error> | undefined;
      if (errorMap) {
        for (const [providerId, err] of errorMap) errors[providerId] = String((err as Error)?.message || err);
      }
      // Guard: a provider shard that decodes to an empty model list while we
      // hold a non-empty last-known-good entry must not wipe usable metadata.
      // Restore the pre-refresh entry and record it as a provider error.
      try {
        const storePath = catalogStorePath(modelsPath);
        const after = readStoreFile();
        for (const providerId of providerIds) {
          const prevEntry = (before as Record<string, any>)[providerId];
          const nextEntry = (after as Record<string, any>)[providerId];
          const prevModels = Array.isArray(prevEntry?.models) ? prevEntry.models : [];
          const nextModels = Array.isArray(nextEntry?.models) ? nextEntry.models : undefined;
          if (nextModels !== undefined && nextModels.length === 0 && prevModels.length > 0 && !errors[providerId]) {
            writeOverlayEntry(storePath, providerId, prevEntry);
            errors[providerId] = 'Catalog returned no models; kept last known good entry';
          }
        }
      } catch (guardErr) {
        errors._guard = String((guardErr as Error)?.message || guardErr);
      }
      let providerCount = 0;
      let modelCount = 0;
      try {
        const providers = (r as any).getProviders();
        providerCount = providers.length;
        for (const p of providers) modelCount += ((r as any).getModels(p.id) || []).length;
      } catch {}
      const failed = Object.keys(errors).length > 0;
      const finished = new Date().toISOString();
      const status = {
        id: MODEL_CATALOG_STATUS_ID,
        source: MODEL_CATALOG_SOURCE,
        catalogBaseUrl: catalogBaseUrl(),
        refreshIntervalMs: modelCatalogRefreshIntervalMs(),
        lastSuccessAt: failed ? (prev?.lastSuccessAt ?? null) : finished,
        lastAttemptAt: finished,
        lastError: failed ? Object.entries(errors).map(([k, v]) => `${k}: ${v}`).join('; ') : null,
        errors,
        providerCount,
        modelCount,
        consecutiveFailures: failed ? failuresBefore + 1 : 0,
        updatedBy: options.reason || 'manual',
      };
      put('system', status);
      try {
        await (r as any).dispose?.();
      } catch {}
      return getModelCatalogStatus();
    } catch (err) {
      const finished = new Date().toISOString();
      const message = String((err as Error)?.message || err);
      const status = {
        id: MODEL_CATALOG_STATUS_ID,
        ...(storedStatus() || {}),
        lastAttemptAt: finished,
        lastError: message,
        consecutiveFailures: failuresBefore + 1,
        updatedBy: options.reason || 'manual',
      };
      try {
        put('system', status);
      } catch {}
      throw err;
    } finally {
      clearTimeout(timer);
    }
  })();
  inFlight = task;
  const clear = () => {
    if (inFlight === task) inFlight = null;
  };
  task.then(clear, clear);
  return task;
}

/**
 * Build an in-memory catalog store seeded from the persisted last-known-good
 * overlay file. Workspace runtimes (`modelsPath: null`) use this so isolated
 * execution sees the same validated metadata without sharing credentials or
 * touching the network. Never throws: missing/corrupt files yield an empty
 * (builtin-only) store.
 */
export async function createSeededWorkspaceModelsStore(): Promise<MemoryModelsStore> {
  const seeded = new MemoryModelsStore();
  try {
    const data = readStoreFile();
    for (const [providerId, entry] of Object.entries(data)) {
      if (!entry || typeof entry !== 'object') continue;
      try {
        await seeded.write(providerId, structuredClone(entry));
      } catch {}
    }
  } catch {}
  return seeded;
}

/** Next scheduler delay: full interval when healthy, bounded backoff while failing. */
export function nextScheduleDelayMs(status: { consecutiveFailures?: number } | undefined, intervalMs: number): number {
  const failures = status?.consecutiveFailures ?? 0;
  if (failures <= 0) return intervalMs;
  return Math.min(nextRetryDelayMs(failures), intervalMs);
}

function scheduleNext(intervalMs: number): void {
  if (schedulerTimer) {
    clearTimeout(schedulerTimer);
    schedulerTimer = undefined;
  }
  if (!schedulerRunning) return;
  const delay = nextScheduleDelayMs(storedStatus(), intervalMs);
  schedulerTimer = setTimeout(async () => {
    if (!schedulerRunning) return;
    if (storeReadOnly || process.env.PI_OFFLINE !== undefined) {
      scheduleNext(modelCatalogRefreshIntervalMs());
      return;
    }
    if (!isCatalogRefreshing()) {
      await refreshModelCatalog({ reason: 'scheduled' }).catch(() => {});
    }
    scheduleNext(modelCatalogRefreshIntervalMs());
  }, Math.max(1_000, delay));
  (schedulerTimer as unknown as { unref?: () => void }).unref?.();
}

/**
 * Start the periodic background refresh. Non-blocking: when the persisted
 * catalog is stale at startup, one refresh fires in the background without
 * delaying server boot. Returns a cleanup callback for graceful shutdown.
 * No-ops (without throwing) on read-only workers.
 */
export function startModelCatalogScheduler(opts: { intervalMs?: number } = {}): () => void {
  if (storeReadOnly) return () => {};
  const intervalMs = opts.intervalMs ?? modelCatalogRefreshIntervalMs();
  schedulerRunning = true;
  const stored = storedStatus();
  if (isCatalogStale(stored, Date.now(), intervalMs) && process.env.PI_OFFLINE === undefined) {
    void refreshModelCatalog({ reason: 'startup' }).catch(() => {});
  }
  scheduleNext(intervalMs);
  return () => {
    schedulerRunning = false;
    if (schedulerTimer) {
      clearTimeout(schedulerTimer);
      schedulerTimer = undefined;
    }
  };
}

export function __resetModelCatalogSchedulerForTests(): void {
  schedulerRunning = false;
  if (schedulerTimer) {
    clearTimeout(schedulerTimer);
    schedulerTimer = undefined;
  }
  inFlight = null;
}
