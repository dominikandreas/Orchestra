import { audit, get, put } from './store.js';
import {
  DEFAULT_MAINTENANCE_POLICY,
  computeProtectedReleases,
  computeStorageUsage,
  emptyCounts,
  emptyStatus,
  getDbFileStats,
  maintenancePolicySchema,
  readActiveSelection,
  type MaintenanceCounts,
  type MaintenancePolicy,
  type MaintenanceStatus,
  type RunMaintenanceOptions
} from './maintenance-types.js';
import {
  pruneConsolesPass,
  pruneDeploymentsPass,
  pruneGitReposPass,
  pruneJobWorktreesPass,
  pruneOrphanDirsPass,
  pruneReleasesPass
} from './maintenance-fs.js';
import {
  checkpointAndVacuumPass,
  compactEventsPass,
  pruneDbRecordsPass
} from './maintenance-db.js';

export {
  DEFAULT_MAINTENANCE_POLICY,
  maintenancePolicySchema,
  computeStorageUsage,
  type MaintenancePolicy,
  type MaintenanceCounts,
  type MaintenanceStatus,
  type MaintenanceStorageUsage,
  type RunMaintenanceOptions
} from './maintenance-types.js';

let activeRun: Promise<MaintenanceCounts> | null = null;
let schedulerTimer: ReturnType<typeof setTimeout> | undefined;
let schedulerRunning = false;
let nextRunAtIso: string | null = null;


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
  const base = emptyStatus(Boolean(activeRun), nextRunAtIso);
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

export async function getMaintenanceState() {
  const [policy, status, storage] = await Promise.all([
    Promise.resolve(getMaintenancePolicy()),
    Promise.resolve(getMaintenanceStatus()),
    computeStorageUsage()
  ]);
  return { policy, status, storage };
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
      await pruneConsolesPass(policy, nowMs, dryRun, counts);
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
          consolesPruned: (prevStatus.totals.consolesPruned || 0) + counts.consolesPruned,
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
