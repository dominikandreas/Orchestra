import { dispatchWorkspace } from './workspace-automation.js';
import { onCommittedChange, GLOBAL_WORKSPACE_PROJECT_ID, all, get, put, event, type Row } from '../store.js';
import { refreshChange, mergeChange, syncRepository } from '../git.js';
import { enqueue } from './enqueue.js';
let scanning = false;
export async function scanAutomation() {
  if (scanning) return;
  scanning = true;
  try {
    for (const repo of all('repos').filter((r) => r.status === 'ready')) {
      try {
        await syncRepository(repo);
      } catch (e) {
        put('repos', { id: repo.id, error: String(e) });
      }
    }
    for (const c of all('changes').filter((c) => c.status === 'open')) {
      try {
        const updated = await refreshChange(c);
        if (c.sourceSha !== updated.sourceSha || c.targetSha !== updated.targetSha)
          emitAutomation('change_updated', updated);
        if (updated.conflict) emitAutomation('conflict', updated);
      } catch {}
    }
    for (const w of all('workflows').filter((w) => w.enabled && w.trigger === 'schedule' && w.nextRun <= Date.now())) {
      const u = get('users', w.authorId);
      if (w.targetType === 'workspace_session') dispatchWorkspace(w, 'schedule');
      else if (u) {
        try {
          enqueue({ ...w, title: w.name, workflowId: w.id }, u);
        } catch (e) {
          put('workflows', { id: w.id, error: String(e) });
        }
      }
      put('workflows', { id: w.id, nextRun: Date.now() + w.intervalMinutes * 60000 });
    }
    for (const check of all('checks').filter((c) => c.status === 'failed')) {
      const c = get('changes', check.changeId);
      if (c && c.status === 'open' && c.sourceSha === check.sourceSha && c.targetSha === check.targetSha)
        emitAutomation('test_failed', c, check.id);
    }
  } finally {
    scanning = false;
  }
}
// Observe commits across all execution paths, including recovery and forced merges.
export function watchAutomationLifecycle() {
  return onCommittedChange(({ kind, id }) => {
    if (!id || !['changes', 'changePipelines', 'jobs', 'checks'].includes(kind)) return;
    const row = get(kind, id);
    if (!row) return;
    const publish = (name: string, key = '') => queueMicrotask(() => emitAutomation(name, row, key));
    if (kind === 'changes' && row.status === 'merged') publish('change_merged');
    if (kind === 'jobs' && row.status === 'blocked') publish('job_blocked');
    if (kind === 'changePipelines') {
      if (row.repairCycles) publish('pipeline_repair_threshold');
      if (['finished', 'ready', 'paused', 'blocked', 'failed', 'stopped'].includes(row.status))
        publish('pipeline_settled', row.status);
    }
    if (kind === 'checks' && row.status === 'failed') {
      const previous = all('checks')
        .filter(
          (c) =>
            c.repoId === row.repoId &&
            c.changeId === row.changeId &&
            c.id !== id &&
            c.created <= row.created &&
            ['passed', 'failed'].includes(c.status)
        )
        .sort((a, b) => a.created.localeCompare(b.created))
        .at(-1);
      if (previous?.status === 'passed') publish('check_regression');
    }
  });
}

export function emitAutomation(trigger: string, c: Row, eventId = '') {
  for (const w of all('workflows').filter((w) => w.enabled && w.trigger === trigger)) {
    if (c.originWorkflowId === w.id) continue;
    if (w.targetType === 'workspace_session') {
      if (w.projectId !== GLOBAL_WORKSPACE_PROJECT_ID && w.projectId !== c.projectId) continue;
      if (c.changeId && get('changes', c.changeId)?.observerAutomationId === w.id) continue;
      if (trigger === 'pipeline_repair_threshold' && (c.repairCycles || 0) < (w.minRepairCycles ?? 2)) continue;
      const key = [w.id, c.id, trigger, c.runId, c.sourceSha, c.targetSha, eventId].join(':');
      if (get('triggers', key)) continue;
      put('triggers', { id: key, workspace: true });
      dispatchWorkspace(w, trigger, c);
      continue;
    }
    if (w.repoId !== c.repoId) continue;
    const key = `${w.id}:${c.id}:${c.sourceSha}:${c.targetSha}:${eventId}`;
    if (get('triggers', key)) continue;
    put('triggers', { id: key });
    const attempts = all('jobs').filter((j) => j.workflowId === w.id && j.changeId === c.id);
    if (attempts.length >= 3 || attempts.some((j) => ['queued', 'running', 'awaiting_approval'].includes(j.status)))
      continue;
    const u = get('users', w.authorId);
    if (u)
      try {
        enqueue({ ...w, title: w.name, changeId: c.id, workflowId: w.id, attempt: attempts.length + 1 }, u);
      } catch (e) {
        put('workflows', { id: w.id, error: String(e) });
      }
  }
}
export function queueRequestedReview(job: Row, change: Row, user: Row) {
  const existing = all('jobs').find(
    (j) =>
      j.parentJobId === job.id &&
      j.kind === 'review' &&
      j.reviewSourceSha === change.sourceSha &&
      j.reviewTargetSha === change.targetSha
  );
  if (existing) return existing;
  const review = enqueue(
    {
      repoId: job.repoId,
      changeId: change.id,
      title: `Review: ${job.title}`,
      prompt:
        'Independently review this change for correctness, regressions, and test coverage. Inspect the diff and record an honest verdict. Approve only when ready to merge.',
      kind: 'review',
      autonomy: job.autonomy,
      connectionId: job.connectionId,
      model: job.model,
      thinkingLevel: job.thinkingLevel
    },
    user,
    job.workerRouting
      ? { plan: job.workerRouting.plan, role: 'review', choiceKey: 'reviewAfter', implementationModel: job.model }
      : undefined
  );
  return put('jobs', {
    id: review.id,
    parentJobId: job.id,
    workspaceSessionId: job.workspaceSessionId,
    workspaceTurnId: job.workspaceTurnId,
    projectThreadId: job.projectThreadId,
    parentProjectThreadId: job.parentProjectThreadId,
    parentThreadId: job.parentThreadId,
    parentRunId: job.parentRunId,
    projectRunId: job.projectRunId,
    reviewSourceSha: change.sourceSha,
    reviewTargetSha: change.targetSha
  });
}
export async function maybeAutoMerge(changeId: string) {
  if (all('changePipelines').some((p) => p.changeId === changeId)) return;
  const c = get('changes', changeId);
  if (!c || c.status !== 'open') return;
  const repo = get('repos', c.repoId);
  if (repo?.autonomy !== 'auto' || !repo.testCommand) return;
  const job = all('jobs').find((j) => j.changeId === c.id && j.autonomy === 'auto' && j.kind !== 'review');
  if (!job) return;
  if (
    job.reviewAfter &&
    !all('reviews').some(
      (r) =>
        r.changeId === c.id &&
        r.sourceSha === c.sourceSha &&
        r.targetSha === c.targetSha &&
        r.verdict === 'approved' &&
        get('jobs', r.jobId)?.parentJobId === job.id
    )
  )
    return;
  try {
    await mergeChange(c.id);
    event(job.id, 'notice', 'Merged automatically after current tests and review gates passed.');
  } catch {
    /* Pending gates remain visible on the change request. */
  }
}
