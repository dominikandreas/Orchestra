import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { all, countEvents, dataDir, db, type Row } from './store.js';


export interface MaintenancePolicy {
  enabled: boolean;
  intervalMinutes: number;
  readOnlyWorktreeHours: number;
  closedChangeWorktreeDays: number;
  standaloneWorktreeDays: number;
  orphanWorktreeHours: number;
  closedBranchDays: number;
  keepReadyReleases: number;
  releaseWorktreeDays: number;
  releaseRecordRetentionDays: number;
  stoppedDeploymentHours: number;
  stoppedConsoleHours: number;
  jobRecordRetentionDays: number;
  auditRetentionDays: number;
  operationalLogRetentionDays: number;
  externalReadOpsMaxPerDeployment: number;
  externalOpsMaxPerDeployment: number;
  eventCompactionGraceHours: number;
  vacuumMinReclaimBytes: number;
  gitGcIntervalHours: number;
}

export const DEFAULT_MAINTENANCE_POLICY: MaintenancePolicy = {
  enabled: true,
  intervalMinutes: 60,
  readOnlyWorktreeHours: 24,
  closedChangeWorktreeDays: 3,
  standaloneWorktreeDays: 14,
  orphanWorktreeHours: 24,
  closedBranchDays: 7,
  keepReadyReleases: 2,
  releaseWorktreeDays: 3,
  releaseRecordRetentionDays: 30,
  stoppedDeploymentHours: 24,
  stoppedConsoleHours: 24,
  jobRecordRetentionDays: 30,
  auditRetentionDays: 90,
  operationalLogRetentionDays: 30,
  externalReadOpsMaxPerDeployment: 50,
  externalOpsMaxPerDeployment: 50,
  eventCompactionGraceHours: 6,
  vacuumMinReclaimBytes: 1024 * 1024,
  gitGcIntervalHours: 24
};

export const maintenancePolicySchema = z.object({
  enabled: z.boolean().optional(),
  intervalMinutes: z.number().int().min(5).max(1440).optional(),
  readOnlyWorktreeHours: z.number().min(0).max(8760).optional(),
  closedChangeWorktreeDays: z.number().min(0).max(3650).optional(),
  standaloneWorktreeDays: z.number().min(0).max(3650).optional(),
  orphanWorktreeHours: z.number().min(0).max(8760).optional(),
  closedBranchDays: z.number().min(0).max(3650).optional(),
  keepReadyReleases: z.number().int().min(1).max(20).optional(),
  releaseWorktreeDays: z.number().min(0).max(3650).optional(),
  releaseRecordRetentionDays: z.number().min(1).max(3650).optional(),
  stoppedDeploymentHours: z.number().min(0).max(8760).optional(),
  stoppedConsoleHours: z.number().min(0).max(8760).optional(),
  jobRecordRetentionDays: z.number().min(1).max(3650).optional(),
  auditRetentionDays: z.number().min(1).max(3650).optional(),
  operationalLogRetentionDays: z.number().min(1).max(3650).optional(),
  externalReadOpsMaxPerDeployment: z.number().int().min(5).max(500).optional(),
  externalOpsMaxPerDeployment: z.number().int().min(5).max(500).optional(),
  eventCompactionGraceHours: z.number().min(0).max(8760).optional(),
  vacuumMinReclaimBytes: z.number().int().min(0).max(1024 * 1024 * 1024).optional(),
  gitGcIntervalHours: z.number().min(1).max(720).optional()
});

export interface MaintenanceCounts {
  worktreesPruned: number;
  orphanDirsPruned: number;
  branchesPruned: number;
  gitReposMaintained: number;
  releasesWorktreesPruned: number;
  releasesRecordsPruned: number;
  deploymentsPruned: number;
  consolesPruned: number;
  previewGrantsPurged: number;
  invitesPurged: number;
  approvalsPurged: number;
  deliveriesPurged: number;
  watchesPurged: number;
  triggersPurged: number;
  auditPurged: number;
  sourceSyncsPurged: number;
  selfDeploymentRunsPurged: number;
  workspaceMemoryEditsPurged: number;
  adminActionsPurged: number;
  externalOperationsPurged: number;
  pipelineEvidenceCompacted: number;
  checkLogsCompacted: number;
  jobsPurged: number;
  orphanEventJobsPurged: number;
  eventRowsDeleted: number;
  eventRowsCoalesced: number;
  vacuumRan: boolean;
  vacuumSkippedReason: string | null;
  bytesReclaimed: number;
  dbBytesBefore: number;
  dbBytesAfter: number;
  dbBytesReclaimed: number;
  fsBytesReclaimed: number;
  errors: string[];
}

export interface MaintenanceStatus {
  running: boolean;
  lastRunAt: string | null;
  lastFinishedAt: string | null;
  lastReason: 'scheduled' | 'manual' | 'test' | null;
  lastDurationMs: number | null;
  lastResult: MaintenanceCounts | null;
  nextRunAt: string | null;
  totals: {
    runs: number;
    worktreesPruned: number;
    orphanDirsPruned: number;
    branchesPruned: number;
    releasesPruned: number;
    deploymentsPruned: number;
    consolesPruned: number;
    jobsPurged: number;
    recordsPurged: number;
    eventsCompacted: number;
    bytesReclaimed: number;
    dbBytesReclaimed: number;
    fsBytesReclaimed: number;
    lastError: string | null;
  };
  repoGcAt?: Record<string, number>;
}

export interface MaintenanceStorageUsage {
  db: {
    sqliteBytes: number;
    walBytes: number;
    shmBytes: number;
    totalBytes: number;
    recordsCount: number;
    eventsCount: number;
  };
  directories: {
    worktreesBytes: number;
    worktreesCount: number;
    reposBytes: number;
    reposCount: number;
    sessionsBytes: number;
    externalRunsBytes: number;
    bunCacheBytes: number;
    npmCacheBytes: number;
    adminPiBytes: number;
    workspaceSessionsBytes: number;
    workspaceCheckoutsBytes: number;
    projectMetadataBytes: number;
    workspaceMemoryBytes: number;
    totalDataBytes: number;
  };
}

export interface RunMaintenanceOptions {
  reason?: 'scheduled' | 'manual' | 'test';
  dryRun?: boolean;
  forceVacuum?: boolean;
  nowMs?: number;
  skipGitGc?: boolean;
}

export const HOUR_MS = 3600_000;
export const DAY_MS = 86400_000;
export const MAX_AUDIT_ROWS = 5000;
export const MAX_COMPACTED_TEST_OUTPUT_CHARS = 32_768;
export const SETTLED_PIPELINE_CHECK_LOG_CHARS = 2000;
export const DROPPED_COMPACTION_EVENT_TYPES = new Set(['tool_update', 'usage', 'final_text']);
export const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'cancelled', 'blocked', 'interrupted']);
export const RUNNING_JOB_STATUSES = new Set(['queued', 'running']);

export function emptyCounts(dbBytesBefore = 0): MaintenanceCounts {
  return {
    worktreesPruned: 0,
    orphanDirsPruned: 0,
    branchesPruned: 0,
    gitReposMaintained: 0,
    releasesWorktreesPruned: 0,
    releasesRecordsPruned: 0,
    deploymentsPruned: 0,
    consolesPruned: 0,
    previewGrantsPurged: 0,
    invitesPurged: 0,
    approvalsPurged: 0,
    deliveriesPurged: 0,
    watchesPurged: 0,
    triggersPurged: 0,
    auditPurged: 0,
    sourceSyncsPurged: 0,
    selfDeploymentRunsPurged: 0,
    workspaceMemoryEditsPurged: 0,
    adminActionsPurged: 0,
    externalOperationsPurged: 0,
    pipelineEvidenceCompacted: 0,
    checkLogsCompacted: 0,
    jobsPurged: 0,
    orphanEventJobsPurged: 0,
    eventRowsDeleted: 0,
    eventRowsCoalesced: 0,
    vacuumRan: false,
    vacuumSkippedReason: null,
    bytesReclaimed: 0,
    dbBytesBefore,
    dbBytesAfter: dbBytesBefore,
    dbBytesReclaimed: 0,
    fsBytesReclaimed: 0,
    errors: []
  };
}

export function emptyStatus(running = false, nextRunAt: string | null = null): MaintenanceStatus {
  return {
    running,
    lastRunAt: null,
    lastFinishedAt: null,
    lastReason: null,
    lastDurationMs: null,
    lastResult: null,
    nextRunAt,
    totals: {
      runs: 0,
      worktreesPruned: 0,
      orphanDirsPruned: 0,
      branchesPruned: 0,
      releasesPruned: 0,
      deploymentsPruned: 0,
      consolesPruned: 0,
      jobsPurged: 0,
      recordsPurged: 0,
      eventsCompacted: 0,
      bytesReclaimed: 0,
      dbBytesReclaimed: 0,
      fsBytesReclaimed: 0,
      lastError: null
    },
    repoGcAt: {}
  };
}

export function parseTimestampMs(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val) {
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

export function rowTimestampMs(row: Row | undefined, fallbackMs: number): number {
  if (!row) return fallbackMs;
  const explicitRetention = parseTimestampMs(row.retentionAt);
  if (explicitRetention !== null) return explicitRetention;
  const settled = [
    parseTimestampMs(row.finished),
    parseTimestampMs(row.closedAt),
    parseTimestampMs(row.cancelledAt),
    parseTimestampMs(row.triggeredAt),
    parseTimestampMs(row.verifiedAt)
  ].filter((v): v is number => v !== null);
  if (settled.length > 0 && !['open', 'idle', 'queued', 'running'].includes(row.status)) {
    return Math.max(...settled);
  }
  const candidates = [
    ...settled,
    parseTimestampMs(row.updated),
    parseTimestampMs(row.created)
  ].filter((v): v is number => v !== null);
  return candidates.length > 0 ? Math.max(...candidates) : fallbackMs;
}

export function compactTailLog(text: string, maxTotalChars: number): string {
  if (maxTotalChars <= 0) return '';
  if (text.length <= maxTotalChars) return text;
  const totalLength = text.length;
  let keep = Math.max(0, maxTotalChars - `[... omitted ${totalLength} earlier chars of ${totalLength} ...]
`.length);
  for (let i = 0; i < 4; i++) {
    const omitted = totalLength - keep;
    const header = `[... omitted ${omitted} earlier chars of ${totalLength} ...]
`;
    const nextKeep = Math.max(0, maxTotalChars - header.length);
    if (nextKeep === keep) {
      const out = keep > 0 ? `${header}${text.slice(-keep)}` : header.slice(0, maxTotalChars);
      return out.length <= maxTotalChars ? out : out.slice(-maxTotalChars);
    }
    keep = nextKeep;
  }
  const omitted = totalLength - keep;
  const header = `[... omitted ${omitted} earlier chars of ${totalLength} ...]
`;
  const out = keep > 0 ? `${header}${text.slice(-keep)}` : header.slice(0, maxTotalChars);
  return out.length <= maxTotalChars ? out : out.slice(-maxTotalChars);
}

export function normalizePathSet(paths: Array<string | null | undefined>): Set<string> {
  const out = new Set<string>();
  for (const raw of paths) {
    if (!raw || typeof raw !== 'string') continue;
    const resolved = resolve(raw);
    out.add(resolved);
    try {
      if (existsSync(resolved)) out.add(realpathSync(resolved));
    } catch {}
  }
  return out;
}

export function pathMatchesProtected(candidate: string | null | undefined, protectedPaths: Set<string>): boolean {
  if (!candidate || typeof candidate !== 'string') return false;
  const resolved = resolve(candidate);
  if (protectedPaths.has(resolved)) return true;
  try {
    if (existsSync(resolved) && protectedPaths.has(realpathSync(resolved))) return true;
  } catch {}
  return false;
}

export function fileSizeSafe(p: string): number {
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
}

export function getDbFileStats() {
  const base = join(dataDir, 'relay.sqlite');
  const sqliteBytes = fileSizeSafe(base);
  const walBytes = fileSizeSafe(`${base}-wal`);
  const shmBytes = fileSizeSafe(`${base}-shm`);
  return {
    sqliteBytes,
    walBytes,
    shmBytes,
    totalBytes: sqliteBytes + walBytes + shmBytes
  };
}

export async function measurePathStats(target: string): Promise<{ bytes: number; entries: number }> {
  if (!existsSync(target)) return { bytes: 0, entries: 0 };
  let rootEntries = 0;
  let bytes = 0;
  const walk = async (cur: string, depth: number): Promise<void> => {
    let st;
    try {
      st = await lstat(cur);
    } catch {
      return;
    }
    if (st.isSymbolicLink() || st.isFile()) {
      bytes += st.size;
      return;
    }
    if (!st.isDirectory()) return;
    let items;
    try {
      items = await readdir(cur, { withFileTypes: true });
    } catch {
      return;
    }
    if (depth === 0) rootEntries = items.length;
    for (const item of items) {
      await walk(join(cur, item.name), depth + 1);
    }
  };
  await walk(target, 0);
  return { bytes, entries: rootEntries };
}

export function isTerminalJob(job: Row): boolean {
  return TERMINAL_JOB_STATUSES.has(job.status) && !job.restartPending;
}

export function hasActiveExecution(): boolean {
  if (all('jobs').some((j) => RUNNING_JOB_STATUSES.has(j.status) || Boolean(j.restartPending))) return true;
  if (all('workspaceTurns').some((t) => ['queued', 'running'].includes(t.status))) return true;
  if (all('releases').some((r) => r.status === 'building')) return true;
  if (all('externalOperations').some((op) => ['running','ready','cancelling'].includes(op.status))) return true;
  if (all('consoles').some((c) => c.status === 'starting')) return true;
  return false;
}

export function readActiveSelection(): Record<string, any> | null {
  const file = join(dataDir, 'active-release.json');
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export async function computeStorageUsage(): Promise<MaintenanceStorageUsage> {
  const dbFiles = getDbFileStats();
  const recordsRow = db.prepare('SELECT COUNT(*) AS cnt FROM records').get() as any;
  const eventsCount = countEvents();

  const [
    worktrees,
    repos,
    sessions,
    externalRuns,
    bunCache,
    npmCache,
    adminPi,
    workspaceSessions,
    workspaceCheckouts,
    projectMetadata,
    workspaceMemory
  ] = await Promise.all([
    measurePathStats(join(dataDir, 'worktrees')),
    measurePathStats(join(dataDir, 'repos')),
    measurePathStats(join(dataDir, 'sessions')),
    measurePathStats(join(dataDir, 'external-runs')),
    measurePathStats(join(dataDir, 'bun-cache')),
    measurePathStats(join(dataDir, 'npm-cache')),
    measurePathStats(join(dataDir, 'admin-pi')),
    measurePathStats(join(dataDir, 'workspace-sessions')),
    measurePathStats(join(dataDir, 'workspace-checkouts')),
    measurePathStats(join(dataDir, 'project-metadata')),
    measurePathStats(join(dataDir, 'workspace-memory'))
  ]);

  const totalDataBytes =
    dbFiles.totalBytes +
    worktrees.bytes +
    repos.bytes +
    sessions.bytes +
    externalRuns.bytes +
    bunCache.bytes +
    npmCache.bytes +
    adminPi.bytes +
    workspaceSessions.bytes +
    workspaceCheckouts.bytes +
    projectMetadata.bytes +
    workspaceMemory.bytes;

  return {
    db: {
      ...dbFiles,
      recordsCount: Number(recordsRow?.cnt || 0),
      eventsCount
    },
    directories: {
      worktreesBytes: worktrees.bytes,
      worktreesCount: worktrees.entries,
      reposBytes: repos.bytes,
      reposCount: repos.entries,
      sessionsBytes: sessions.bytes,
      externalRunsBytes: externalRuns.bytes,
      bunCacheBytes: bunCache.bytes,
      npmCacheBytes: npmCache.bytes,
      adminPiBytes: adminPi.bytes,
      workspaceSessionsBytes: workspaceSessions.bytes,
      workspaceCheckoutsBytes: workspaceCheckouts.bytes,
      projectMetadataBytes: projectMetadata.bytes,
      workspaceMemoryBytes: workspaceMemory.bytes,
      totalDataBytes
    }
  };
}

export function computeProtectedReleases(policy: MaintenancePolicy, selection: Record<string, any> | null) {
  const protectedPaths = normalizePathSet([
    selection?.path,
    selection?.previous,
    process.cwd()
  ]);
  const protectedIds = new Set<string>();
  if (typeof selection?.deploymentId === 'string' && selection.deploymentId) {
    protectedIds.add(selection.deploymentId);
  }
  const releases = all('releases');
  for (const rel of releases) {
    if (rel.status === 'building') protectedIds.add(rel.id);
    if (pathMatchesProtected(rel.path, protectedPaths)) protectedIds.add(rel.id);
  }
  const readyOrActive = releases
    .filter((r) => (r.status === 'ready' || r.status === 'active') && !r.pruned)
    .sort((a, b) => {
      const tb = parseTimestampMs(b.verifiedAt) ?? parseTimestampMs(b.created) ?? parseTimestampMs(b.updated) ?? 0;
      const ta = parseTimestampMs(a.verifiedAt) ?? parseTimestampMs(a.created) ?? parseTimestampMs(a.updated) ?? 0;
      if (tb !== ta) return tb - ta;
      return String(b.created || '').localeCompare(String(a.created || ''));
    });
  for (const keep of readyOrActive.slice(0, policy.keepReadyReleases)) {
    protectedIds.add(keep.id);
    if (keep.path) {
      for (const p of normalizePathSet([keep.path])) protectedPaths.add(p);
    }
  }
  return { protectedIds, protectedPaths };
}
