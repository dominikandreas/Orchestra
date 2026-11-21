import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { z } from 'zod';
import {
  all,
  audit,
  countEvents,
  dataDir,
  db,
  del,
  deleteEventsForJob,
  get,
  put,
  transaction,
  type Row
} from './store.js';
import { removeDeployment } from './deployments.js';
import { sanitizeCacheKey } from './docker.js';
import {
  detachWorktreesOnBranch,
  emitBranchUpdated,
  git,
  locked,
  worktreeBranchName
} from './git.js';
import { gitOutput } from './git-process.js';
import { isReadOnlyJob } from './jobs.js';
import { deleteJobCascade } from './cleanup.js';
import { DEFAULT_CHECK_LOG_TAIL } from './agent-context.js';
import { memoryRoot } from './workspace-data.js';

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
  jobRecordRetentionDays: number;
  auditRetentionDays: number;
  operationalLogRetentionDays: number;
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
  jobRecordRetentionDays: 30,
  auditRetentionDays: 90,
  operationalLogRetentionDays: 30,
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
  jobRecordRetentionDays: z.number().min(1).max(3650).optional(),
  auditRetentionDays: z.number().min(1).max(3650).optional(),
  operationalLogRetentionDays: z.number().min(1).max(3650).optional(),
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
    npmCacheBytes: number;
    adminPiBytes: number;
    projectAgentBytes: number;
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

const HOUR_MS = 3600_000;
const DAY_MS = 86400_000;
const MAX_AUDIT_ROWS = 5000;
const MAX_COMPACTED_TEST_OUTPUT_CHARS = 32_768;
const SETTLED_PIPELINE_CHECK_LOG_CHARS = 2000;
const DROPPED_COMPACTION_EVENT_TYPES = new Set(['tool_update', 'usage', 'final_text']);
const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'cancelled', 'blocked', 'interrupted']);
const RUNNING_JOB_STATUSES = new Set(['queued', 'running']);

let activeRun: Promise<MaintenanceCounts> | null = null;
let schedulerTimer: ReturnType<typeof setTimeout> | undefined;
let schedulerRunning = false;
let nextRunAtIso: string | null = null;

function emptyCounts(dbBytesBefore = 0): MaintenanceCounts {
  return {
    worktreesPruned: 0,
    orphanDirsPruned: 0,
    branchesPruned: 0,
    gitReposMaintained: 0,
    releasesWorktreesPruned: 0,
    releasesRecordsPruned: 0,
    deploymentsPruned: 0,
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

function emptyStatus(): MaintenanceStatus {
  return {
    running: Boolean(activeRun),
    lastRunAt: null,
    lastFinishedAt: null,
    lastReason: null,
    lastDurationMs: null,
    lastResult: null,
    nextRunAt: nextRunAtIso,
    totals: {
      runs: 0,
      worktreesPruned: 0,
      orphanDirsPruned: 0,
      branchesPruned: 0,
      releasesPruned: 0,
      deploymentsPruned: 0,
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

function parseTimestampMs(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val) {
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function rowTimestampMs(row: Row | undefined, fallbackMs: number): number {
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

function compactTailLog(text: string, maxTotalChars: number): string {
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

function normalizePathSet(paths: Array<string | null | undefined>): Set<string> {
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

function pathMatchesProtected(candidate: string | null | undefined, protectedPaths: Set<string>): boolean {
  if (!candidate || typeof candidate !== 'string') return false;
  const resolved = resolve(candidate);
  if (protectedPaths.has(resolved)) return true;
  try {
    if (existsSync(resolved) && protectedPaths.has(realpathSync(resolved))) return true;
  } catch {}
  return false;
}

function fileSizeSafe(p: string): number {
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
}

function getDbFileStats() {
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

async function measurePathStats(target: string): Promise<{ bytes: number; entries: number }> {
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

function isTerminalJob(job: Row): boolean {
  return TERMINAL_JOB_STATUSES.has(job.status) && !job.restartPending;
}

function hasActiveExecution(): boolean {
  if (all('jobs').some((j) => RUNNING_JOB_STATUSES.has(j.status) || Boolean(j.restartPending))) return true;
  if (all('adminRuns').some((r) => ['queued', 'running'].includes(r.status))) return true;
  if (all('projectRuns').some((r) => ['queued', 'running'].includes(r.status))) return true;
  if (all('workspaceTurns').some((t) => ['queued', 'running'].includes(t.status))) return true;
  if (all('releases').some((r) => r.status === 'building')) return true;
  if (all('externalOperations').some((op) => op.status === 'running')) return true;
  return false;
}

function readActiveSelection(): Record<string, any> | null {
  const file = join(dataDir, 'active-release.json');
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function getMaintenancePolicy(): MaintenancePolicy {
  const stored = get('system', 'maintenancePolicy');
  const parsed = maintenancePolicySchema.safeParse(stored || {});
  return {
    ...DEFAULT_MAINTENANCE_POLICY,
    ...(parsed.success ? parsed.data : {})
  };
}

export function saveMaintenancePolicy(input: Record<string, unknown>, actorId: string): MaintenancePolicy {
  const current = getMaintenancePolicy();
  const patch = maintenancePolicySchema.parse(input || {});
  const next: MaintenancePolicy = { ...current, ...patch };
  put('system', { id: 'maintenancePolicy', ...next });
  audit(actorId, 'maintenance.configure', 'maintenancePolicy');
  if (schedulerRunning) {
    scheduleNextRun();
  }
  return next;
}

export function getMaintenanceStatus(): MaintenanceStatus {
  const stored = get('system', 'maintenanceStatus');
  const base = emptyStatus();
  if (!stored) return base;
  return {
    ...base,
    ...stored,
    running: Boolean(activeRun),
    nextRunAt: nextRunAtIso,
    totals: {
      ...base.totals,
      ...(stored.totals || {})
    },
    repoGcAt: stored.repoGcAt || {}
  };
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
    npmCache,
    adminPi,
    projectAgent,
    workspaceSessions,
    workspaceCheckouts,
    projectMetadata,
    workspaceMemory
  ] = await Promise.all([
    measurePathStats(join(dataDir, 'worktrees')),
    measurePathStats(join(dataDir, 'repos')),
    measurePathStats(join(dataDir, 'sessions')),
    measurePathStats(join(dataDir, 'external-runs')),
    measurePathStats(join(dataDir, 'npm-cache')),
    measurePathStats(join(dataDir, 'admin-pi')),
    measurePathStats(join(dataDir, 'project-agent')),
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
    npmCache.bytes +
    adminPi.bytes +
    projectAgent.bytes +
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
      npmCacheBytes: npmCache.bytes,
      adminPiBytes: adminPi.bytes,
      projectAgentBytes: projectAgent.bytes,
      workspaceSessionsBytes: workspaceSessions.bytes,
      workspaceCheckoutsBytes: workspaceCheckouts.bytes,
      projectMetadataBytes: projectMetadata.bytes,
      workspaceMemoryBytes: workspaceMemory.bytes,
      totalDataBytes
    }
  };
}

export async function getMaintenanceState() {
  const [policy, status, storage] = await Promise.all([
    Promise.resolve(getMaintenancePolicy()),
    Promise.resolve(getMaintenanceStatus()),
    computeStorageUsage()
  ]);
  return { policy, status, storage };
}

function computeProtectedReleases(policy: MaintenancePolicy, selection: Record<string, any> | null) {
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

function isTextDeltaObject(data: unknown): data is { turnId?: string; agentName?: string; text: string } {
  return Boolean(data && typeof data === 'object' && !Array.isArray(data) && typeof (data as any).text === 'string');
}

function canCoalesceEventPair(prevType: string, prevData: any, nextType: string, nextData: any): any | null {
  if (prevType !== nextType) return null;
  if (prevType !== 'text' && prevType !== 'thinking' && prevType !== 'test_output') return null;
  if (typeof prevData === 'string' && typeof nextData === 'string') {
    return prevData + nextData;
  }
  if (prevType === 'test_output') return null;
  if (isTextDeltaObject(prevData) && isTextDeltaObject(nextData)) {
    if ((prevData.turnId ?? null) === (nextData.turnId ?? null) && (prevData.agentName ?? null) === (nextData.agentName ?? null)) {
      return { ...prevData, text: prevData.text + nextData.text };
    }
  }
  return null;
}

function compactOwnerEventRows(rawRows: Array<{ seq: number; job: string; type: string; data: any; created: string }>) {
  const filtered: typeof rawRows = [];
  let droppedFrames = 0;
  for (const row of rawRows) {
    if (DROPPED_COMPACTION_EVENT_TYPES.has(row.type)) {
      droppedFrames++;
      continue;
    }
    const prev = filtered.at(-1);
    if (prev) {
      const mergedData = canCoalesceEventPair(prev.type, prev.data, row.type, row.data);
      if (mergedData !== null) {
        prev.data = mergedData;
        droppedFrames++;
        continue;
      }
    }
    filtered.push({ ...row });
  }

  const TEST_OUTPUT_COMPACT_PREFIX = '... (earlier test output compacted)\n';
  let totalTestChars = 0;
  let truncatedTestOutput = false;
  for (let i = filtered.length - 1; i >= 0; i--) {
    const ev = filtered[i];
    if (ev.type === 'test_output' && typeof ev.data === 'string') {
      const remaining = MAX_COMPACTED_TEST_OUTPUT_CHARS - totalTestChars;
      if (remaining <= 0 || (ev.data.length > remaining && remaining <= TEST_OUTPUT_COMPACT_PREFIX.length)) {
        filtered.splice(i, 1);
        truncatedTestOutput = true;
        droppedFrames++;
      } else if (ev.data.length > remaining) {
        const tailLen = remaining - TEST_OUTPUT_COMPACT_PREFIX.length;
        ev.data = `${TEST_OUTPUT_COMPACT_PREFIX}${ev.data.slice(-tailLen)}`;
        totalTestChars += ev.data.length;
        truncatedTestOutput = true;
      } else {
        totalTestChars += ev.data.length;
      }
    }
  }

  const changed = droppedFrames > 0 || truncatedTestOutput;
  return { rows: filtered, deletedCount: rawRows.length - filtered.length, changed };
}

async function pruneJobWorktreesPass(
  policy: MaintenancePolicy,
  protectedPaths: Set<string>,
  nowMs: number,
  dryRun: boolean,
  counts: MaintenanceCounts
): Promise<Map<string, number>> {
  const worktreesByRepo = new Map<string, number>();
  const readOnlyMs = policy.readOnlyWorktreeHours * HOUR_MS;
  const closedChangeMs = policy.closedChangeWorktreeDays * DAY_MS;
  const standaloneMs = policy.standaloneWorktreeDays * DAY_MS;

  const activeDeployPaths = normalizePathSet(
    all('deployments')
      .concat(all('previews'))
      .filter((d) => ['starting', 'running'].includes(d.status))
      .map((d) => d.path)
  );
  const activeDeployJobIds = new Set(
    all('deployments')
      .concat(all('previews'))
      .filter((d) => ['starting', 'running'].includes(d.status) && d.jobId)
      .map((d) => d.jobId)
  );

  for (const job of all('jobs')) {
    if (!job.path || job.worktreePruned) continue;
    if (!isTerminalJob(job)) continue;
    if (activeDeployJobIds.has(job.id)) continue;
    if (pathMatchesProtected(job.path, protectedPaths) || pathMatchesProtected(job.path, activeDeployPaths)) continue;

    let eligible = false;
    const jobMs = rowTimestampMs(job, nowMs);
    if (isReadOnlyJob(job)) {
      eligible = nowMs - jobMs >= readOnlyMs;
    } else if (job.changeId) {
      const change = get('changes', job.changeId);
      if (!change) {
        eligible = nowMs - jobMs >= closedChangeMs;
      } else if (change.status !== 'open') {
        const changeMs = rowTimestampMs(change, nowMs);
        const ageSinceClosed = Math.min(nowMs - jobMs, nowMs - changeMs);
        eligible = ageSinceClosed >= closedChangeMs;
      }
    } else if (!job.deploymentId || !get('externalDeployments', job.deploymentId)) {
      eligible = nowMs - jobMs >= standaloneMs;
    }

    if (!eligible) continue;

    const repo = job.repoId ? get('repos', job.repoId) : undefined;
    const wtBytes = existsSync(job.path) ? (await measurePathStats(job.path)).bytes : 0;

    if (dryRun) {
      counts.worktreesPruned++;
      counts.fsBytesReclaimed += wtBytes;
      continue;
    }

    if (repo?.path && existsSync(repo.path)) {
      let removed = false;
      await locked(repo.id, async () => {
        const fresh = get('jobs', job.id);
        if (!fresh || !fresh.path || !isTerminalJob(fresh)) return;
        if (existsSync(fresh.path)) {
          await git(repo.path, 'worktree', 'remove', '--force', fresh.path).catch(() => {});
          await rm(fresh.path, { recursive: true, force: true }).catch(() => {});
        }
        await git(repo.path, 'worktree', 'prune').catch(() => {});
        const prevMs = rowTimestampMs(fresh, nowMs);
        put('jobs', {
          id: fresh.id,
          path: null,
          worktreePruned: true,
          ...(!fresh.retentionAt ? { retentionAt: new Date(prevMs).toISOString() } : {})
        });
        removed = true;
      }).catch((e) => {
        counts.errors.push(`worktree ${job.id}: ${String(e)}`);
      });
      if (removed) {
        counts.worktreesPruned++;
        counts.fsBytesReclaimed += wtBytes;
        worktreesByRepo.set(repo.id, (worktreesByRepo.get(repo.id) || 0) + 1);
      }
    } else {
      if (existsSync(job.path)) {
        await rm(job.path, { recursive: true, force: true }).catch(() => {});
      }
      const prevMs = rowTimestampMs(job, nowMs);
      put('jobs', {
        id: job.id,
        path: null,
        worktreePruned: true,
        ...(!job.retentionAt ? { retentionAt: new Date(prevMs).toISOString() } : {})
      });
      counts.worktreesPruned++;
      counts.fsBytesReclaimed += wtBytes;
    }
  }

  return worktreesByRepo;
}

async function pruneOrphanDirsPass(
  policy: MaintenancePolicy,
  protectedPaths: Set<string>,
  nowMs: number,
  dryRun: boolean,
  counts: MaintenanceCounts
): Promise<void> {
  const orphanMs = policy.orphanWorktreeHours * HOUR_MS;
  const activeJobIds = new Set(
    all('jobs')
      .filter((j) => RUNNING_JOB_STATUSES.has(j.status) || j.restartPending)
      .map((j) => j.id)
  );
  const referencedJobIds = new Set(all('jobs').map((j) => j.id));
  const referencedReleaseIds = new Set(all('releases').map((r) => r.id));
  const referencedDeployIds = new Set(
    all('deployments')
      .concat(all('previews'))
      .map((d) => d.id)
  );
  const referencedPaths = normalizePathSet([
    ...protectedPaths,
    ...all('jobs').map((j) => j.path),
    ...all('releases').map((r) => r.path),
    ...all('deployments').concat(all('previews')).map((d) => d.path)
  ]);

  const removeIfOld = async (dirPath: string): Promise<boolean> => {
    let st;
    try {
      st = lstatSync(dirPath);
    } catch {
      return false;
    }
    if (nowMs - st.mtimeMs < orphanMs) return false;
    const stats = await measurePathStats(dirPath);
    if (!dryRun) {
      await rm(dirPath, { recursive: true, force: true }).catch((e) => {
        counts.errors.push(`orphan ${dirPath}: ${String(e)}`);
      });
    }
    counts.orphanDirsPruned++;
    counts.fsBytesReclaimed += stats.bytes;
    return true;
  };

  // 1. Orphan directories inside .data/worktrees
  const worktreesDir = join(dataDir, 'worktrees');
  if (existsSync(worktreesDir)) {
    for (const name of readdirSync(worktreesDir)) {
      const fullPath = join(worktreesDir, name);
      if (pathMatchesProtected(fullPath, referencedPaths)) continue;
      if (referencedJobIds.has(name)) continue;
      if (name.startsWith('release-') && referencedReleaseIds.has(name.slice('release-'.length))) continue;
      if (name.startsWith('deploy-') && referencedDeployIds.has(name.slice('deploy-'.length))) continue;
      if (name.startsWith('test-')) {
        const runningMatch = [...activeJobIds].some((jid) => name.startsWith(`test-${jid}-`));
        if (runningMatch) continue;
      }
      await removeIfOld(fullPath);
    }
  }

  // 2. Leftover .data/external-runs/<opId>
  const externalRunsDir = join(dataDir, 'external-runs');
  if (existsSync(externalRunsDir)) {
    const activeExternalOps = new Set(
      all('externalOperations')
        .filter((op) => ['running', 'ready', 'awaiting_approval'].includes(op.status))
        .map((op) => op.id)
    );
    for (const name of readdirSync(externalRunsDir)) {
      if (activeExternalOps.has(name)) continue;
      await removeIfOld(join(externalRunsDir, name));
    }
  }

  // 3. Orphan session directories across runtimes
  const checkOrphanSet = async (rootDir: string, liveIds: Set<string>) => {
    if (!existsSync(rootDir)) return;
    for (const name of readdirSync(rootDir)) {
      if (liveIds.has(name)) continue;
      await removeIfOld(join(rootDir, name));
    }
  };
  await checkOrphanSet(join(dataDir, 'sessions'), referencedJobIds);
  await checkOrphanSet(join(dataDir, 'admin-pi', 'sessions'), new Set(all('adminThreads').map((t) => t.id)));
  await checkOrphanSet(join(dataDir, 'project-agent', 'sessions'), new Set(all('projectThreads').map((t) => t.id)));
  await checkOrphanSet(join(dataDir, 'workspace-sessions'), new Set(all('workspaceSessions').map((s) => s.id)));

  // 4. Workspace checkouts (deleted repos or leftover .initializing-*)
  const checkoutsDir = join(dataDir, 'workspace-checkouts');
  if (existsSync(checkoutsDir)) {
    const liveCheckoutNames = new Set(all('repos').map((r) => encodeURIComponent(r.id)));
    const activeTurn = all('workspaceTurns').some((t) => ['queued', 'running'].includes(t.status));
    for (const name of readdirSync(checkoutsDir)) {
      if (name.includes('.initializing-')) {
        if (!activeTurn) await removeIfOld(join(checkoutsDir, name));
        continue;
      }
      if (!liveCheckoutNames.has(name)) {
        await removeIfOld(join(checkoutsDir, name));
      }
    }
  }

  // 5. Project metadata & workspace memory orphans
  const liveProjects = new Set(all('projects').map((p) => p.id));
  const metaDir = join(dataDir, 'project-metadata');
  if (existsSync(metaDir)) {
    for (const name of readdirSync(metaDir)) {
      if (name.includes('.initializing-') || name.includes('.incomplete-')) {
        await removeIfOld(join(metaDir, name));
        continue;
      }
      if (!liveProjects.has(name)) {
        await removeIfOld(join(metaDir, name));
      }
    }
  }

  const memoryDir = join(dataDir, 'workspace-memory');
  if (existsSync(memoryDir)) {
    const liveMemNames = new Set(all('projects').map((p) => basename(memoryRoot(p.id))));
    for (const name of readdirSync(memoryDir)) {
      if (!liveMemNames.has(name)) {
        await removeIfOld(join(memoryDir, name));
      }
    }
  }

  // 6. Orphan repo npm-cache dirs (always preserve self/self-release/default)
  const npmCacheDir = join(dataDir, 'npm-cache');
  if (existsSync(npmCacheDir)) {
    const liveCacheKeys = new Set([
      'self',
      'self-release',
      'default',
      ...all('repos').map((r) => sanitizeCacheKey(r.id))
    ]);
    for (const name of readdirSync(npmCacheDir)) {
      if (!liveCacheKeys.has(name)) {
        await removeIfOld(join(npmCacheDir, name));
      }
    }
  }
}

async function pruneDeploymentsPass(
  policy: MaintenancePolicy,
  nowMs: number,
  dryRun: boolean,
  counts: MaintenanceCounts
): Promise<void> {
  const cutoffMs = policy.stoppedDeploymentHours * HOUR_MS;
  const targets = all('deployments')
    .concat(all('previews'))
    .filter((d) => ['stopped', 'failed'].includes(d.status));
  for (const dep of targets) {
    if (nowMs - rowTimestampMs(dep, nowMs) < cutoffMs) continue;
    const owningJob = dep.jobId ? get('jobs', dep.jobId) : undefined;
    const sharedWorktree = Boolean(owningJob?.path && dep.path && owningJob.path === dep.path);
    const bytes = !sharedWorktree && dep.path && existsSync(dep.path) ? (await measurePathStats(dep.path)).bytes : 0;
    if (!dryRun) {
      await removeDeployment(dep.id).catch((e) => counts.errors.push(`deployment ${dep.id}: ${String(e)}`));
    }
    counts.deploymentsPruned++;
    counts.fsBytesReclaimed += bytes;
  }
}

async function pruneReleasesPass(
  policy: MaintenancePolicy,
  protectedIds: Set<string>,
  protectedPaths: Set<string>,
  nowMs: number,
  dryRun: boolean,
  counts: MaintenanceCounts
): Promise<void> {
  const releaseWtMs = policy.releaseWorktreeDays * DAY_MS;
  const releaseRecMs = policy.releaseRecordRetentionDays * DAY_MS;
  const selfRepo = all('repos').find((r) => r.self);

  for (const rel of all('releases')) {
    if (protectedIds.has(rel.id)) continue;
    if (pathMatchesProtected(rel.path, protectedPaths)) continue;
    const ageMs = nowMs - rowTimestampMs(rel, nowMs);

    if (rel.path && !rel.pruned && ageMs >= releaseWtMs) {
      const wtBytes = existsSync(rel.path) ? (await measurePathStats(rel.path)).bytes : 0;
      if (!dryRun) {
        const repo = (rel.repoId && get('repos', rel.repoId)) || selfRepo;
        const doRemove = async () => {
          if (repo?.path && existsSync(repo.path)) {
            await git(repo.path, 'worktree', 'remove', '--force', rel.path).catch(() => {});
            await rm(rel.path, { recursive: true, force: true }).catch(() => {});
            await git(repo.path, 'worktree', 'prune').catch(() => {});
            await detachWorktreesOnBranch(repo.path, `relay/release-${rel.id}`).catch(() => {});
            await git(repo.path, 'branch', '-D', `relay/release-${rel.id}`).catch(() => {});
          } else if (existsSync(rel.path)) {
            await rm(rel.path, { recursive: true, force: true }).catch(() => {});
          }
        };
        if (repo?.id) {
          await locked(repo.id, doRemove).catch((e) => counts.errors.push(`release ${rel.id}: ${String(e)}`));
        } else {
          await doRemove();
        }
        const trimmedLog =
          typeof rel.log === 'string' && rel.log.length > 4000
            ? { log: rel.log.slice(-4000), logTruncated: true }
            : {};
        const prevMs = rowTimestampMs(rel, nowMs);
        put('releases', {
          id: rel.id,
          path: null,
          pruned: true,
          prunedAt: new Date(nowMs).toISOString(),
          ...(!rel.retentionAt ? { retentionAt: new Date(prevMs).toISOString() } : {}),
          ...trimmedLog
        });
      }
      counts.releasesWorktreesPruned++;
      counts.fsBytesReclaimed += wtBytes;
    }

    const freshRel = dryRun ? rel : get('releases', rel.id);
    if (!freshRel || protectedIds.has(freshRel.id)) continue;
    const isDisposableStatus = Boolean(
      freshRel.pruned || freshRel.status === 'failed' || freshRel.status === 'superseded'
    );
    const hasLivePath = Boolean(freshRel.path && existsSync(freshRel.path));
    if (isDisposableStatus && !hasLivePath && ageMs >= releaseRecMs) {
      if (!dryRun) {
        del('releases', freshRel.id);
      }
      counts.releasesRecordsPruned++;
    }
  }
}

async function pruneGitReposPass(
  policy: MaintenancePolicy,
  protectedRelIds: Set<string>,
  worktreesByRepo: Map<string, number>,
  repoGcAt: Record<string, number>,
  nowMs: number,
  options: RunMaintenanceOptions,
  counts: MaintenanceCounts
): Promise<void> {
  const closedBranchMs = policy.closedBranchDays * DAY_MS;
  const orphanMs = policy.orphanWorktreeHours * HOUR_MS;
  const releaseWtMs = policy.releaseWorktreeDays * DAY_MS;
  const gcIntervalMs = policy.gitGcIntervalHours * HOUR_MS;
  const dryRun = Boolean(options.dryRun);

  for (const repo of all('repos')) {
    if (!repo.path || !existsSync(repo.path)) continue;
    const isRepoBusy = () =>
      all('jobs').some((j) => j.repoId === repo.id && (RUNNING_JOB_STATUSES.has(j.status) || Boolean(j.restartPending))) ||
      all('releases').some((r) => r.repoId === repo.id && r.status === 'building');
    if (isRepoBusy()) continue;

    await locked(repo.id, async () => {
      if (isRepoBusy()) return;

      if (!dryRun) {
        await git(repo.path, 'worktree', 'prune').catch(() => {});
      }

      const checkedOutBranches = new Set<string>();
      const wtRaw = await gitOutput(repo.path, ['worktree', 'list', '--porcelain', '-z']).catch(() => '');
      for (const block of wtRaw.split('\0\0')) {
        for (const field of block.split('\0')) {
          if (field.startsWith('branch refs/heads/')) {
            checkedOutBranches.add(field.slice('branch refs/heads/'.length));
          }
        }
      }

      const protectedBranches = new Set<string>([repo.base]);
      const changes = all('changes').filter((c) => c.repoId === repo.id);
      for (const c of changes) {
        if (c.status === 'open' || nowMs - rowTimestampMs(c, nowMs) < closedBranchMs) {
          if (c.source) protectedBranches.add(c.source);
          if (c.target) protectedBranches.add(c.target);
        }
      }
      for (const j of all('jobs').filter((x) => x.repoId === repo.id)) {
        const keepJobBranch =
          !isTerminalJob(j) ||
          j.status === 'idle' ||
          Boolean(j.path && !j.worktreePruned) ||
          nowMs - rowTimestampMs(j, nowMs) < closedBranchMs;
        if (keepJobBranch) {
          if (j.sourceBranch && j.sourceBranch !== 'auto') protectedBranches.add(j.sourceBranch);
          if (j.targetBranch && j.targetBranch !== 'auto') protectedBranches.add(j.targetBranch);
          if (j.title) protectedBranches.add(worktreeBranchName(j.id, j.title));
          protectedBranches.add(`relay/${j.id}`);
        }
      }
      for (const d of all('deployments').concat(all('previews')).filter((x) => x.repoId === repo.id)) {
        protectedBranches.add(`relay/deploy-${d.id}`);
      }
      for (const rel of all('releases')) {
        if (protectedRelIds.has(rel.id) || rel.status === 'building') {
          protectedBranches.add(`relay/release-${rel.id}`);
        }
      }

      const refsOut = await gitOutput(repo.path, [
        'for-each-ref',
        '--format=%(refname:short)\t%(committerdate:unix)',
        'refs/heads/relay'
      ]).catch(() => '');

      const mergedOut = repo.base
        ? await gitOutput(repo.path, [
            'for-each-ref',
            '--merged',
            `refs/heads/${repo.base}`,
            '--format=%(refname:short)',
            'refs/heads/relay'
          ]).catch(() => '')
        : '';
      const mergedIntoBase = new Set(mergedOut.split('\n').map((s) => s.trim()).filter(Boolean));

      let repoPruned = 0;
      for (const line of refsOut.split('\n').filter(Boolean)) {
        const [branch, unixStr] = line.split('\t');
        if (!branch || !branch.startsWith('relay/')) continue;
        if (protectedBranches.has(branch) || checkedOutBranches.has(branch)) continue;
        const commitMs = (Number(unixStr) || 0) * 1000;
        const commitAgeMs = commitMs > 0 ? Math.max(0, nowMs - commitMs) : 0;

        let shouldPrune = false;
        if (branch.startsWith('relay/test-') || branch.startsWith('relay/merge-')) {
          shouldPrune = commitAgeMs >= Math.min(orphanMs, closedBranchMs);
        } else if (branch.startsWith('relay/release-')) {
          const relId = branch.slice('relay/release-'.length);
          const rel = get('releases', relId);
          if (!rel || (!protectedRelIds.has(rel.id) && (rel.pruned || rel.status === 'failed' || rel.status === 'superseded'))) {
            shouldPrune = commitAgeMs >= Math.min(orphanMs, releaseWtMs);
          }
        } else if (branch.startsWith('relay/deploy-')) {
          const depId = branch.slice('relay/deploy-'.length);
          if (!get('deployments', depId) && !get('previews', depId)) {
            shouldPrune = commitAgeMs >= orphanMs;
          }
        } else if (mergedIntoBase.has(branch)) {
          // Open planned-change branches at repo.base are already excluded via protectedBranches.
          const relatedClosed = changes.some((c) => c.source === branch && c.status !== 'open');
          shouldPrune = relatedClosed || commitAgeMs >= closedBranchMs;
        } else {
          const relatedClosedOld = changes.some(
            (c) => c.source === branch && c.status !== 'open' && nowMs - rowTimestampMs(c, nowMs) >= closedBranchMs
          );
          shouldPrune = relatedClosedOld || commitAgeMs >= closedBranchMs;
        }

        if (!shouldPrune) continue;
        if (!dryRun) {
          const deleted = await git(repo.path, 'branch', '-D', branch).then(
            () => true,
            () => false
          );
          if (deleted) {
            emitBranchUpdated(repo.id, branch);
            counts.branchesPruned++;
            repoPruned++;
          }
        } else {
          counts.branchesPruned++;
          repoPruned++;
        }
      }

      if (!dryRun && !options.skipGitGc) {
        const lastGc = repoGcAt[repo.id] || 0;
        const wtPrunedCount = worktreesByRepo.get(repo.id) || 0;
        if (repoPruned > 0 || wtPrunedCount > 0 || nowMs - lastGc >= gcIntervalMs) {
          await git(repo.path, 'pack-refs', '--all').catch(() => {});
          await git(repo.path, 'gc', '--auto', '--quiet').catch(() => {});
          repoGcAt[repo.id] = nowMs;
          counts.gitReposMaintained++;
        }
      }
    }).catch((e) => {
      counts.errors.push(`repo ${repo.id}: ${String(e)}`);
    });
  }
}

async function pruneDbRecordsPass(
  policy: MaintenancePolicy,
  nowMs: number,
  dryRun: boolean,
  counts: MaintenanceCounts
): Promise<boolean> {
  let dbMutated = false;
  const orphanMs = policy.orphanWorktreeHours * HOUR_MS;
  const closedChangeMs = policy.closedChangeWorktreeDays * DAY_MS;
  const jobRetentionMs = policy.jobRecordRetentionDays * DAY_MS;
  const auditRetentionMs = policy.auditRetentionDays * DAY_MS;
  const opsRetentionMs = policy.operationalLogRetentionDays * DAY_MS;

  // 1. Expired previewGrants & invites
  for (const g of all('previewGrants')) {
    if (typeof g.expires === 'number' && g.expires <= nowMs) {
      if (!dryRun) del('previewGrants', g.id);
      counts.previewGrantsPurged++;
      dbMutated = true;
    }
  }
  for (const inv of all('invites')) {
    if (typeof inv.expires === 'number' && inv.expires <= nowMs) {
      if (!dryRun) del('invites', inv.id);
      counts.invitesPurged++;
      dbMutated = true;
    }
  }

  // 2. Workspace approvals, deliveries, agent watches, and stale triggers
  const liveSessions = new Set(all('workspaceSessions').map((s) => s.id));
  for (const a of all('workspaceApprovals')) {
    const missingSession = a.sessionId && !liveSessions.has(a.sessionId);
    const expiredPending = a.status === 'pending' && typeof a.expires === 'number' && a.expires + orphanMs <= nowMs;
    const settled = ['expired', 'consumed', 'denied'].includes(a.status);
    if (missingSession || expiredPending || (settled && nowMs - rowTimestampMs(a, nowMs) >= orphanMs)) {
      if (!dryRun) del('workspaceApprovals', a.id);
      counts.approvalsPurged++;
      dbMutated = true;
    }
  }
  for (const d of all('workspaceDeliveries')) {
    const missingTarget = d.toSessionId && !liveSessions.has(d.toSessionId);
    const deliveredOld = d.status === 'delivered' && nowMs - rowTimestampMs(d, nowMs) >= orphanMs;
    if (missingTarget || deliveredOld) {
      if (!dryRun) del('workspaceDeliveries', d.id);
      counts.deliveriesPurged++;
      dbMutated = true;
    }
  }
  for (const w of all('agentWatches')) {
    if (w.status === 'watching') continue;
    if (nowMs - rowTimestampMs(w, nowMs) >= closedChangeMs) {
      if (!dryRun) del('agentWatches', w.id);
      counts.watchesPurged++;
      dbMutated = true;
    }
  }
  for (const trig of all('triggers')) {
    const parts = String(trig.id || '').split(':');
    const workflowId = parts[0];
    const changeId = parts[1];
    const workflowMissing = !workflowId || !get('workflows', workflowId);
    const change = changeId ? get('changes', changeId) : undefined;
    const staleChange = !change || change.status !== 'open';
    const pastRetention = nowMs - rowTimestampMs(trig, nowMs) >= jobRetentionMs;
    if (workflowMissing || staleChange || pastRetention) {
      if (!dryRun) del('triggers', trig.id);
      counts.triggersPurged++;
      dbMutated = true;
    }
  }

  // 3. Operational log retention & caps
  const sortNewest = (a: Row, b: Row) => rowTimestampMs(b, nowMs) - rowTimestampMs(a, nowMs);

  const audits = all('audit').sort(sortNewest);
  for (let i = 0; i < audits.length; i++) {
    const row = audits[i];
    if (i >= MAX_AUDIT_ROWS || nowMs - rowTimestampMs(row, nowMs) >= auditRetentionMs) {
      if (!dryRun) del('audit', row.id);
      counts.auditPurged++;
      dbMutated = true;
    }
  }

  const sourceSyncs = all('sourceSyncs').sort(sortNewest);
  for (let i = 0; i < sourceSyncs.length; i++) {
    if (i < 50) continue;
    const row = sourceSyncs[i];
    if (nowMs - rowTimestampMs(row, nowMs) >= opsRetentionMs) {
      if (!dryRun) del('sourceSyncs', row.id);
      counts.sourceSyncsPurged++;
      dbMutated = true;
    }
  }

  const selfRuns = all('selfDeploymentRuns').sort(sortNewest);
  let keptSelfRuns = 0;
  for (const row of selfRuns) {
    if (['queued', 'syncing', 'building'].includes(row.status)) {
      keptSelfRuns++;
      continue;
    }
    if (keptSelfRuns < 50) {
      keptSelfRuns++;
      continue;
    }
    if (nowMs - rowTimestampMs(row, nowMs) >= opsRetentionMs) {
      if (!dryRun) del('selfDeploymentRuns', row.id);
      counts.selfDeploymentRunsPurged++;
      dbMutated = true;
    }
  }

  const memByProject = new Map<string, Row[]>();
  for (const edit of all('workspaceMemoryEdits')) {
    const key = edit.projectId || '_global';
    const list = memByProject.get(key) || [];
    list.push(edit);
    memByProject.set(key, list);
  }
  for (const list of memByProject.values()) {
    list.sort(sortNewest);
    for (let i = 200; i < list.length; i++) {
      if (nowMs - rowTimestampMs(list[i], nowMs) >= opsRetentionMs) {
        if (!dryRun) del('workspaceMemoryEdits', list[i].id);
        counts.workspaceMemoryEditsPurged++;
        dbMutated = true;
      }
    }
  }

  const adminActions = all('adminActions').sort(sortNewest);
  let keptAdminActions = 0;
  for (const act of adminActions) {
    if (['running', 'awaiting_approval'].includes(act.status)) {
      keptAdminActions++;
      continue;
    }
    if (keptAdminActions < 100) {
      keptAdminActions++;
      continue;
    }
    if (nowMs - rowTimestampMs(act, nowMs) >= opsRetentionMs) {
      if (!dryRun) del('adminActions', act.id);
      counts.adminActionsPurged++;
      dbMutated = true;
    }
  }

  const extOpsByDeployment = new Map<string, Row[]>();
  const lastOpIds = new Set(
    all('externalDeployments')
      .map((d) => d.lastOperationId)
      .filter((id): id is string => typeof id === 'string' && Boolean(id))
  );
  for (const op of all('externalOperations')) {
    if (!op.deploymentId || !get('externalDeployments', op.deploymentId)) {
      if (!['running', 'ready', 'awaiting_approval'].includes(op.status)) {
        if (!dryRun) {
          await rm(join(dataDir, 'external-runs', op.id), { recursive: true, force: true }).catch(() => {});
          del('externalOperations', op.id);
        }
        counts.externalOperationsPurged++;
        dbMutated = true;
      }
      continue;
    }
    const list = extOpsByDeployment.get(op.deploymentId) || [];
    list.push(op);
    extOpsByDeployment.set(op.deploymentId, list);
  }
  for (const ops of extOpsByDeployment.values()) {
    ops.sort(sortNewest);
    let kept = 0;
    for (const op of ops) {
      if (['running', 'ready', 'awaiting_approval'].includes(op.status) || lastOpIds.has(op.id)) {
        kept++;
        continue;
      }
      if (kept < policy.externalOpsMaxPerDeployment) {
        kept++;
        continue;
      }
      if (!dryRun) {
        await rm(join(dataDir, 'external-runs', op.id), { recursive: true, force: true }).catch(() => {});
        del('externalOperations', op.id);
      }
      counts.externalOperationsPurged++;
      dbMutated = true;
    }
  }

  // 4. Compact settled changePipelines.evidence & old closed-change checks logs
  for (const pipe of all('changePipelines')) {
    const change = pipe.changeId ? get('changes', pipe.changeId) : undefined;
    const settled = !change || change.status !== 'open' || ['completed', 'stopped', 'failed'].includes(pipe.status);
    if (!settled || !Array.isArray(pipe.evidence)) continue;
    const cap = change && change.status === 'open' ? DEFAULT_CHECK_LOG_TAIL : SETTLED_PIPELINE_CHECK_LOG_CHARS;
    let updated = false;
    const nextEvidence = pipe.evidence.map((ev: any) => {
      if (!ev || !Array.isArray(ev.checks)) return ev;
      let evChanged = false;
      const nextChecks = ev.checks.map((ck: any) => {
        if (!ck || typeof ck.log !== 'string' || ck.log.length <= cap) return ck;
        if (ck.logTruncated === true && ck.log.length <= cap + 160) return ck;
        evChanged = true;
        const compacted = compactTailLog(ck.log, cap);
        return {
          ...ck,
          log: compacted,
          logTruncated: true,
          logLength: ck.logLength ?? ck.log.length
        };
      });
      if (!evChanged) return ev;
      updated = true;
      return { ...ev, checks: nextChecks };
    });
    if (updated) {
      if (!dryRun) put('changePipelines', { id: pipe.id, evidence: nextEvidence });
      counts.pipelineEvidenceCompacted++;
      dbMutated = true;
    }
  }

  for (const ck of all('checks')) {
    if (typeof ck.log !== 'string' || ck.log.length <= SETTLED_PIPELINE_CHECK_LOG_CHARS) continue;
    if (ck.logTruncated === true && ck.log.length <= SETTLED_PIPELINE_CHECK_LOG_CHARS + 160) continue;
    const change = ck.changeId ? get('changes', ck.changeId) : undefined;
    if (change && change.status === 'open') continue;
    const ageMs = change
      ? Math.min(nowMs - rowTimestampMs(ck, nowMs), nowMs - rowTimestampMs(change, nowMs))
      : nowMs - rowTimestampMs(ck, nowMs);
    if (ageMs < closedChangeMs) continue;
    if (!dryRun) {
      const prevMs = rowTimestampMs(ck, nowMs);
      const compacted = compactTailLog(ck.log, SETTLED_PIPELINE_CHECK_LOG_CHARS);
      put('checks', {
        id: ck.id,
        log: compacted,
        logTruncated: true,
        logLength: ck.logLength ?? ck.log.length,
        ...(!ck.retentionAt ? { retentionAt: new Date(prevMs).toISOString() } : {})
      });
    }
    counts.checkLogsCompacted++;
    dbMutated = true;
  }

  // 5. Purge old terminal/archived jobs past jobRecordRetentionDays
  const protectedJobIds = new Set<string>();
  for (const d of all('deployments').concat(all('previews'))) if (d.jobId) protectedJobIds.add(d.jobId);
  for (const ext of all('externalDeployments')) if (ext.jobId) protectedJobIds.add(ext.jobId);
  for (const p of all('changePipelines')) if (p.currentJobId) protectedJobIds.add(p.currentJobId);

  for (const job of all('jobs')) {
    if (!isTerminalJob(job)) continue;
    if (protectedJobIds.has(job.id)) continue;
    const effectiveChangeId =
      job.changeId || (job.pipelineId ? get('changePipelines', job.pipelineId)?.changeId : undefined);
    if (effectiveChangeId) {
      const change = get('changes', effectiveChangeId);
      if (change && change.status === 'open') continue;
    }
    if (nowMs - rowTimestampMs(job, nowMs) < jobRetentionMs) continue;
    const sessionBytes = existsSync(join(dataDir, 'sessions', job.id))
      ? (await measurePathStats(join(dataDir, 'sessions', job.id))).bytes
      : 0;
    const wtBytes = job.path && existsSync(job.path) ? (await measurePathStats(job.path)).bytes : 0;
    if (!dryRun) {
      await deleteJobCascade(job).catch((e) => counts.errors.push(`job purge ${job.id}: ${String(e)}`));
    }
    counts.jobsPurged++;
    counts.fsBytesReclaimed += sessionBytes + wtBytes;
    dbMutated = true;
  }

  return dbMutated;
}

function compactEventsPass(
  policy: MaintenancePolicy,
  nowMs: number,
  dryRun: boolean,
  counts: MaintenanceCounts
): boolean {
  let dbMutated = false;
  const graceMs = policy.eventCompactionGraceHours * HOUR_MS;

  const jobs = all('jobs');
  const adminRuns = all('adminRuns');
  const projectRuns = all('projectRuns');
  const workspaceSessions = all('workspaceSessions');
  const workspaceTurns = all('workspaceTurns');

  const liveOwners = new Set<string>([
    ...jobs.map((j) => j.id),
    ...adminRuns.map((r) => r.id),
    ...projectRuns.map((r) => r.id),
    ...workspaceSessions.map((s) => s.id)
  ]);

  const distinctEventOwners = (db.prepare('SELECT DISTINCT job FROM events').all() as Array<{ job: string }>).map((r) => r.job);
  const orphanOwners = distinctEventOwners.filter((id) => !liveOwners.has(id));
  if (orphanOwners.length > 0) {
    if (!dryRun) {
      transaction(() => {
        for (const ownerId of orphanOwners) {
          counts.eventRowsDeleted += deleteEventsForJob(ownerId);
        }
      });
    } else {
      const countStmt = db.prepare('SELECT COUNT(*) AS cnt FROM events WHERE job = ?');
      for (const ownerId of orphanOwners) {
        counts.eventRowsDeleted += Number((countStmt.get(ownerId) as any)?.cnt || 0);
      }
    }
    counts.orphanEventJobsPurged = orphanOwners.length;
    dbMutated = true;
  }

  const compactTargets: string[] = [];
  for (const j of jobs) {
    if (isTerminalJob(j) && nowMs - rowTimestampMs(j, nowMs) >= graceMs) {
      compactTargets.push(j.id);
    }
  }
  for (const r of adminRuns) {
    if (!['queued', 'running'].includes(r.status) && nowMs - rowTimestampMs(r, nowMs) >= graceMs) {
      compactTargets.push(r.id);
    }
  }
  for (const r of projectRuns) {
    if (!['queued', 'running'].includes(r.status) && nowMs - rowTimestampMs(r, nowMs) >= graceMs) {
      compactTargets.push(r.id);
    }
  }
  const activeTurnsBySession = new Set(
    workspaceTurns.filter((t) => ['queued', 'running'].includes(t.status)).map((t) => t.sessionId)
  );
  const latestTurnMsBySession = new Map<string, number>();
  for (const t of workspaceTurns) {
    const ms = rowTimestampMs(t, nowMs);
    latestTurnMsBySession.set(t.sessionId, Math.max(latestTurnMsBySession.get(t.sessionId) || 0, ms));
  }
  for (const s of workspaceSessions) {
    if (['queued', 'running'].includes(s.status) || activeTurnsBySession.has(s.id)) continue;
    const lastMs = Math.max(rowTimestampMs(s, nowMs), latestTurnMsBySession.get(s.id) || 0);
    if (nowMs - lastMs >= graceMs) {
      compactTargets.push(s.id);
    }
  }

  const selectStmt = db.prepare('SELECT seq, job, type, data, created FROM events WHERE job = ? ORDER BY seq');
  const deleteStmt = db.prepare('DELETE FROM events WHERE job = ?');
  const insertStmt = db.prepare('INSERT INTO events(seq, job, type, data, created) VALUES(?, ?, ?, ?, ?)');

  for (const ownerId of compactTargets) {
    const rawDbRows = selectStmt.all(ownerId) as Array<{ seq: number; job: string; type: string; data: string; created: string }>;
    if (rawDbRows.length === 0) continue;
    if (rawDbRows.length === 1 && !DROPPED_COMPACTION_EVENT_TYPES.has(rawDbRows[0].type) && rawDbRows[0].type !== 'test_output') continue;
    const parsed = rawDbRows.map((r) => ({ ...r, data: JSON.parse(r.data) }));
    const { rows, deletedCount, changed } = compactOwnerEventRows(parsed);
    if (!changed) continue;
    if (!dryRun) {
      transaction(() => {
        deleteStmt.run(ownerId);
        for (const r of rows) {
          insertStmt.run(r.seq, r.job, r.type, JSON.stringify(r.data), r.created);
        }
      });
    }
    counts.eventRowsCoalesced += Math.max(0, deletedCount);
    counts.eventRowsDeleted += Math.max(0, deletedCount);
    dbMutated = true;
  }

  return dbMutated;
}

function checkpointAndVacuumPass(
  policy: MaintenancePolicy,
  dbMutated: boolean,
  options: RunMaintenanceOptions,
  counts: MaintenanceCounts
): void {
  if (options.dryRun) {
    counts.vacuumSkippedReason = 'dry_run';
    return;
  }

  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch (e) {
    counts.errors.push(`wal_checkpoint: ${String(e)}`);
  }

  let freelistBytes = 0;
  try {
    const pageSize = Number((db.prepare('PRAGMA page_size').get() as any)?.page_size || 4096);
    const freelistCount = Number((db.prepare('PRAGMA freelist_count').get() as any)?.freelist_count || 0);
    freelistBytes = pageSize * freelistCount;
  } catch {}

  const shouldVacuum =
    Boolean(options.forceVacuum) ||
    freelistBytes >= policy.vacuumMinReclaimBytes ||
    (dbMutated && policy.vacuumMinReclaimBytes === 0);

  if (!shouldVacuum) {
    counts.vacuumSkippedReason = 'below_threshold';
  } else if (hasActiveExecution()) {
    counts.vacuumSkippedReason = 'active_work_in_progress';
  } else {
    try {
      db.exec('VACUUM');
      counts.vacuumRan = true;
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {}
    } catch (e) {
      counts.errors.push(`vacuum: ${String(e)}`);
      counts.vacuumSkippedReason = 'database_busy';
    }
  }

  try {
    db.exec('PRAGMA optimize');
  } catch {}
}

/** Run the full storage, Git, release, and SQLite maintenance pass (serialized against concurrent runs). */
export async function runMaintenance(options: RunMaintenanceOptions = {}): Promise<MaintenanceCounts> {
  const prevRun = activeRun;
  const runPromise = (async () => {
    if (prevRun) await prevRun.catch(() => {});
    const startedMs = Date.now();
    const nowMs = options.nowMs ?? startedMs;
    const reason = options.reason ?? 'manual';
    const dryRun = Boolean(options.dryRun);
    const policy = getMaintenancePolicy();
    const prevStatus = getMaintenanceStatus();
    const repoGcAt = { ...(prevStatus.repoGcAt || {}) };

    const dbBefore = getDbFileStats().totalBytes;
    const counts = emptyCounts(dbBefore);

    try {
      const selection = readActiveSelection();
      const { protectedIds: protectedRelIds, protectedPaths } = computeProtectedReleases(policy, selection);

      const worktreesByRepo = await pruneJobWorktreesPass(policy, protectedPaths, nowMs, dryRun, counts);
      await pruneOrphanDirsPass(policy, protectedPaths, nowMs, dryRun, counts);
      await pruneDeploymentsPass(policy, nowMs, dryRun, counts);
      await pruneReleasesPass(policy, protectedRelIds, protectedPaths, nowMs, dryRun, counts);
      await pruneGitReposPass(policy, protectedRelIds, worktreesByRepo, repoGcAt, nowMs, options, counts);
      const purgedRecords = await pruneDbRecordsPass(policy, nowMs, dryRun, counts);
      const compactedEvents = compactEventsPass(policy, nowMs, dryRun, counts);
      checkpointAndVacuumPass(policy, purgedRecords || compactedEvents, options, counts);
    } catch (e) {
      counts.errors.push(String(e));
    }

    const dbAfter = dryRun ? dbBefore : getDbFileStats().totalBytes;
    counts.dbBytesAfter = dbAfter;
    counts.dbBytesReclaimed = dryRun ? 0 : Math.max(0, dbBefore - dbAfter);
    counts.bytesReclaimed = counts.fsBytesReclaimed + counts.dbBytesReclaimed;

    if (!dryRun) {
      const finishedMs = Date.now();
      const finishedAt = new Date(finishedMs).toISOString();
      const recordsPurgedNow =
        counts.previewGrantsPurged +
        counts.invitesPurged +
        counts.approvalsPurged +
        counts.deliveriesPurged +
        counts.watchesPurged +
        counts.triggersPurged +
        counts.auditPurged +
        counts.sourceSyncsPurged +
        counts.selfDeploymentRunsPurged +
        counts.workspaceMemoryEditsPurged +
        counts.adminActionsPurged +
        counts.externalOperationsPurged +
        counts.releasesRecordsPruned;

      const updatedStatus: MaintenanceStatus = {
        running: false,
        lastRunAt: new Date(startedMs).toISOString(),
        lastFinishedAt: finishedAt,
        lastReason: reason,
        lastDurationMs: Math.max(0, finishedMs - startedMs),
        lastResult: counts,
        nextRunAt: nextRunAtIso,
        repoGcAt,
        totals: {
          runs: prevStatus.totals.runs + 1,
          worktreesPruned: prevStatus.totals.worktreesPruned + counts.worktreesPruned,
          orphanDirsPruned: prevStatus.totals.orphanDirsPruned + counts.orphanDirsPruned,
          branchesPruned: prevStatus.totals.branchesPruned + counts.branchesPruned,
          releasesPruned:
            prevStatus.totals.releasesPruned + counts.releasesWorktreesPruned + counts.releasesRecordsPruned,
          deploymentsPruned: prevStatus.totals.deploymentsPruned + counts.deploymentsPruned,
          jobsPurged: prevStatus.totals.jobsPurged + counts.jobsPurged,
          recordsPurged: prevStatus.totals.recordsPurged + recordsPurgedNow,
          eventsCompacted: prevStatus.totals.eventsCompacted + counts.eventRowsDeleted,
          bytesReclaimed: prevStatus.totals.bytesReclaimed + counts.bytesReclaimed,
          dbBytesReclaimed: prevStatus.totals.dbBytesReclaimed + counts.dbBytesReclaimed,
          fsBytesReclaimed: prevStatus.totals.fsBytesReclaimed + counts.fsBytesReclaimed,
          lastError: counts.errors.length > 0 ? counts.errors[0] : null
        }
      };
      put('system', { id: 'maintenanceStatus', ...updatedStatus });
    }

    return counts;
  })();

  activeRun = runPromise;
  try {
    return await runPromise;
  } finally {
    if (activeRun === runPromise) {
      activeRun = null;
    }
  }
}

export async function waitForMaintenance(): Promise<void> {
  if (activeRun) {
    await activeRun.catch(() => {});
  }
}

function scheduleNextRun(): void {
  if (schedulerTimer) {
    clearTimeout(schedulerTimer);
    schedulerTimer = undefined;
  }
  if (!schedulerRunning) {
    nextRunAtIso = null;
    return;
  }
  const policy = getMaintenancePolicy();
  if (!policy.enabled) {
    nextRunAtIso = null;
    return;
  }
  const delayMs = Math.max(60_000, policy.intervalMinutes * 60_000);
  nextRunAtIso = new Date(Date.now() + delayMs).toISOString();
  schedulerTimer = setTimeout(async () => {
    if (!schedulerRunning) return;
    const currentPolicy = getMaintenancePolicy();
    if (currentPolicy.enabled && !activeRun) {
      await runMaintenance({ reason: 'scheduled' }).catch(() => {});
    }
    scheduleNextRun();
  }, delayMs);
  schedulerTimer.unref?.();
}

/** Start the periodic background maintenance scheduler and return a cleanup callback for graceful shutdown. */
export function startMaintenanceScheduler(): () => void {
  schedulerRunning = true;
  scheduleNextRun();
  return () => {
    schedulerRunning = false;
    if (schedulerTimer) {
      clearTimeout(schedulerTimer);
      schedulerTimer = undefined;
    }
    nextRunAtIso = null;
  };
}
