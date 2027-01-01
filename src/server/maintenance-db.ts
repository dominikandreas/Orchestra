import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { all, dataDir, db, del, deleteEventsForJob, get, noteEventsChange, put, transaction, type Row } from './store.js';
import { canCoalesceEventPair } from './protocol.js';
import { deleteJobCascade } from './cleanup.js';
import { DEFAULT_CHECK_LOG_TAIL } from './agent-context.js';
import {
  DAY_MS,
  DROPPED_COMPACTION_EVENT_TYPES,
  HOUR_MS,
  MAX_AUDIT_ROWS,
  MAX_COMPACTED_TEST_OUTPUT_CHARS,
  SETTLED_PIPELINE_CHECK_LOG_CHARS,
  compactTailLog,
  hasActiveExecution,
  isTerminalJob,
  measurePathStats,
  rowTimestampMs,
  type MaintenanceCounts,
  type MaintenancePolicy,
  type RunMaintenanceOptions
} from './maintenance-types.js';

export function compactOwnerEventRows(rawRows: Array<{ seq: number; job: string; type: string; data: any; created: string }>) {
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

export async function pruneDbRecordsPass(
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
    // A workspace trigger may reference a job, check or already merged change.
    const staleChange = !trig.workspace && (!change || change.status !== 'open');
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
      if (!['running', 'cancelling', 'ready', 'awaiting_approval'].includes(op.status)) {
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
    const kept = { read: 0, deploy: 0 };
    for (const op of ops) {
      if (['running', 'cancelling', 'ready', 'awaiting_approval'].includes(op.status) || lastOpIds.has(op.id)) {
        continue;
      }
      const group = ['deploy', 'rollback'].includes(op.operation) ? 'deploy' : 'read';
      const limit = group === 'deploy' ? policy.externalOpsMaxPerDeployment : policy.externalReadOpsMaxPerDeployment;
      if (kept[group]++ < limit) {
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
  for (const d of all('deployments')) if (d.jobId) protectedJobIds.add(d.jobId);
  for (const c of all('consoles')) if (c.jobId) protectedJobIds.add(c.jobId);
  for (const ext of all('externalDeployments')) for (const id of [ext.jobId, ext.pendingJobId]) if (id) protectedJobIds.add(id);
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

export function compactEventsPass(
  policy: MaintenancePolicy,
  nowMs: number,
  dryRun: boolean,
  counts: MaintenanceCounts
): boolean {
  let dbMutated = false;
  const graceMs = policy.eventCompactionGraceHours * HOUR_MS;

  const jobs = all('jobs');
  const workspaceSessions = all('workspaceSessions');
  const workspaceTurns = all('workspaceTurns');

  const liveOwners = new Set<string>([
    ...jobs.map((j) => j.id),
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
      noteEventsChange();
    }
    counts.eventRowsCoalesced += Math.max(0, deletedCount);
    counts.eventRowsDeleted += Math.max(0, deletedCount);
    dbMutated = true;
  }

  return dbMutated;
}

export function checkpointAndVacuumPass(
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
