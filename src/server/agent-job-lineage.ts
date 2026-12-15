import { all, get, allEvents, GLOBAL_WORKSPACE_PROJECT_ID, type Row } from './store.js';
import { summarizeJob } from './protocol.js';

export const ACTIVE_JOB_STATUSES = new Set(['queued', 'running', 'awaiting_approval']);
export const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'blocked', 'idle']);
export const PIPELINE_SETTLED_STATUSES = new Set(['ready', 'finished', 'paused', 'blocked', 'stopped']);
export const SUBAGENT_ACTIVE_STATUSES = new Set(['queued', 'running']);
export const ACTION_SETTLED_STATUSES = new Set(['completed', 'rejected', 'failed', 'interrupted']);
export const RELEASE_SETTLED_STATUSES = new Set(['ready', 'failed', 'active', 'superseded']);

export const RESULT_PREVIEW_LIMIT = 1500;

export type AgentScope = {
  kind: 'workspace';
  projectId: string;
  threadId: string;
  runId: string;
  userId: string;
  deviceId: string;
  changeId?: string;
  isAdmin?: boolean;
};

export type WatchHandler = {
  isThreadBusy: (threadId: string) => boolean;
  startResumedTurn: (watch: Row, promptText: string) => unknown;
};

export type ToolWrapper = (
  name: string,
  description: string,
  parameters: any,
  fn: (args: any, signal?: AbortSignal) => Promise<any> | any
) => any;

export function isGlobalWorkspaceScope(scope: AgentScope): boolean {
  return scope.projectId === GLOBAL_WORKSPACE_PROJECT_ID;
}

export function scopedProjectIdOf(scope: AgentScope): string | undefined {
  return isGlobalWorkspaceScope(scope) ? undefined : scope.projectId;
}

export function canUseAdminTargets(scope: AgentScope): boolean {
  return Boolean(scope.isAdmin);
}

export function assertInProject(kind: string, id: string, projectId: string): Row {
  const row = get(kind, id);
  if (!row || row.projectId !== projectId) throw Error('Project resource access denied');
  return row;
}

export function getScopedRecord(kind: string, id: string, scope: AgentScope, missingMessage: string): Row {
  const projectId = scopedProjectIdOf(scope);
  if (projectId) return assertInProject(kind, id, projectId);
  const row = get(kind, id);
  if (!row) throw Error(missingMessage);
  return row;
}

export function truncateText(text: unknown, limit: number): { value: string | undefined; length: number; truncated: boolean } {
  if (typeof text !== 'string') return { value: undefined, length: 0, truncated: false };
  if (text.length <= limit) return { value: text, length: text.length, truncated: false };
  return { value: text.slice(0, limit) + '\n…', length: text.length, truncated: true };
}

export function sanitizeSession(s: Row): Record<string, any> {
  const { sessionFile: _sf, ...safe } = s;
  return safe;
}

export type Lineage = {
  jobs: Row[];
  pipelines: Row[];
  workflows: Row[];
  sessions: Row[];
  threadJobIds: Set<string>;
  runJobIds: Set<string>;
  threadPipelineIds: Set<string>;
  runPipelineIds: Set<string>;
  threadWorkflowIds: Set<string>;
  childJobMap: Map<string, Row[]>;
};

export function collectLineage(scope: AgentScope, includeChildren = true, includeWorkflows = true): Lineage {
  const scopedProjectId = scopedProjectIdOf(scope);
  const jobs = scopedProjectId ? all('jobs').filter(j => j.projectId === scopedProjectId) : all('jobs');
  const pipelines = scopedProjectId ? all('changePipelines').filter(p => p.projectId === scopedProjectId) : all('changePipelines');
  const workflows = scopedProjectId ? all('workflows').filter(w => w.projectId === scopedProjectId) : all('workflows');
  const sessions = scopedProjectId ? all('workspaceSessions').filter(s => s.projectId === scopedProjectId) : all('workspaceSessions');

  const threadPipelineIds = new Set<string>();
  const runPipelineIds = new Set<string>();
  for (const p of pipelines) {
    const matchesThread = p.workspaceSessionId === scope.threadId || p.parentProjectThreadId === scope.threadId;
    const matchesRun = p.workspaceTurnId === scope.runId || p.parentRunId === scope.runId;
    if (matchesThread) threadPipelineIds.add(p.id);
    if (matchesRun) runPipelineIds.add(p.id);
  }

  const threadJobIds = new Set<string>();
  const runJobIds = new Set<string>();
  for (const j of jobs) {
    const matchesThread =
      j.workspaceSessionId === scope.threadId ||
      j.projectThreadId === scope.threadId ||
      j.parentProjectThreadId === scope.threadId ||
      j.parentThreadId === scope.threadId;
    const matchesRun =
      j.workspaceTurnId === scope.runId ||
      j.parentRunId === scope.runId ||
      j.projectRunId === scope.runId;
    if (matchesThread || (j.pipelineId && threadPipelineIds.has(j.pipelineId))) threadJobIds.add(j.id);
    if (matchesRun || (j.pipelineId && runPipelineIds.has(j.pipelineId))) runJobIds.add(j.id);
  }

  const threadWorkflowIds = new Set<string>();
  for (const w of workflows) {
    const matchesThread =
      w.workspaceSessionId === scope.threadId ||
      w.projectThreadId === scope.threadId ||
      w.parentProjectThreadId === scope.threadId ||
      w.parentThreadId === scope.threadId;
    if (matchesThread) threadWorkflowIds.add(w.id);
  }

  // Transitive closure across child jobs (reviewAfter/parentJobId), forks, and job-proposed workflows.
  let changed = true;
  while (changed) {
    changed = false;
    if (includeWorkflows) {
      for (const w of workflows) {
        if (!threadWorkflowIds.has(w.id) && w.jobId && threadJobIds.has(w.jobId)) {
          threadWorkflowIds.add(w.id);
          changed = true;
        }
      }
      for (const j of jobs) {
        if (!threadJobIds.has(j.id) && j.workflowId && threadWorkflowIds.has(j.workflowId)) {
          threadJobIds.add(j.id);
          changed = true;
        }
      }
    }
    if (includeChildren) {
      for (const j of jobs) {
        if (!threadJobIds.has(j.id) && ((j.parentJobId && threadJobIds.has(j.parentJobId)) || (j.forkedFrom && threadJobIds.has(j.forkedFrom)))) {
          threadJobIds.add(j.id);
          changed = true;
        }
        if (!runJobIds.has(j.id) && ((j.parentJobId && runJobIds.has(j.parentJobId)) || (j.forkedFrom && runJobIds.has(j.forkedFrom)))) {
          runJobIds.add(j.id);
          changed = true;
        }
      }
    }
  }

  const childJobMap = new Map<string, Row[]>();
  for (const j of jobs) {
    const parents = [j.parentJobId, j.forkedFrom].filter((id): id is string => typeof id === 'string' && id.length > 0);
    for (const pid of new Set(parents)) {
      const list = childJobMap.get(pid) || [];
      list.push(j);
      childJobMap.set(pid, list);
    }
  }

  return { jobs, pipelines, workflows, sessions, threadJobIds, runJobIds, threadPipelineIds, runPipelineIds, threadWorkflowIds, childJobMap };
}

/** Pipelines directly associated with the given jobs (job.pipelineId or pipeline.currentJobId). */
export function pipelinesRelatedToJobs(jobs: Row[], pipelines: Row[]): Row[] {
  const jobIds = new Set(jobs.map(j => j.id));
  const pipelineIds = new Set(jobs.map(j => j.pipelineId).filter((id): id is string => typeof id === 'string' && id.length > 0));
  return pipelines.filter(p => pipelineIds.has(p.id) || (p.currentJobId && jobIds.has(p.currentJobId)));
}

export function expandDescendantJobs(seedIds: string[], scopeProjectId?: string): Row[] {
  const allJobs = scopeProjectId ? all('jobs').filter(j => j.projectId === scopeProjectId) : all('jobs');
  const byId = new Map(allJobs.map(j => [j.id, j]));
  const selected = new Set<string>();
  const queue: string[] = [];
  for (const id of seedIds) {
    if (byId.has(id) && !selected.has(id)) {
      selected.add(id);
      queue.push(id);
    }
  }
  while (queue.length > 0) {
    const parentId = queue.shift()!;
    for (const j of allJobs) {
      if (!selected.has(j.id) && (j.parentJobId === parentId || j.forkedFrom === parentId)) {
        selected.add(j.id);
        queue.push(j.id);
      }
    }
  }
  return [...selected].map(id => byId.get(id)!).filter(Boolean);
}

export function expandDescendantSessions(seedIds: string[], scopeProjectId?: string): Row[] {
  const allSessions = scopeProjectId ? all('workspaceSessions').filter(s => s.projectId === scopeProjectId) : all('workspaceSessions');
  const byId = new Map(allSessions.map(s => [s.id, s]));
  const selected = new Set<string>();
  const queue: string[] = [];
  for (const id of seedIds) {
    if (byId.has(id) && !selected.has(id)) {
      selected.add(id);
      queue.push(id);
    }
  }
  while (queue.length > 0) {
    const parentId = queue.shift()!;
    for (const s of allSessions) {
      if (!selected.has(s.id) && s.parentSessionId === parentId) {
        selected.add(s.id);
        queue.push(s.id);
      }
    }
  }
  return [...selected].map(id => byId.get(id)!).filter(Boolean);
}

export function resumeEligibility(job: Row, allowAdminTargets: boolean): { canResume: boolean; resumeHint: string } {
  if (ACTIVE_JOB_STATUSES.has(job.status)) {
    if (job.status === 'awaiting_approval') {
      return { canResume: false, resumeHint: 'Awaiting human approval in the dashboard; resume cannot bypass approval.' };
    }
    return { canResume: false, resumeHint: `Job is currently ${job.status}.` };
  }
  if (job.deploymentId && !allowAdminTargets) {
    return { canResume: false, resumeHint: 'Deployment connection jobs require administrator access to resume.' };
  }
  if (job.pipelineId) {
    const pipeline = get('changePipelines', job.pipelineId);
    if (pipeline && ['paused', 'blocked'].includes(pipeline.status)) {
      return {
        canResume: true,
        resumeHint: `Linked change pipeline is ${pipeline.status} at stage "${pipeline.stage}" (${pipeline.reason || 'see pipeline'}). Prefer resume_pipeline for change ${job.changeId}, or resume_job for this task.`
      };
    }
  }
  return {
    canResume: true,
    resumeHint: job.status === 'completed'
      ? 'Job already completed; call resume_job only if you want a follow-up continuation in its session.'
      : `Job is ${job.status}; can be resumed with resume_job.`
  };
}

export function summarizeJobBriefForAgent(
  job: Row,
  options: {
    scopeKind: 'project' | 'workspace';
    threadJobIds?: Set<string>;
    runJobIds?: Set<string>;
    childJobs?: Row[];
    includeActions?: boolean;
    allowAdminTargets?: boolean;
  }
): Record<string, any> {
  const base = summarizeJob(job);
  const { value: resultPreview, length: resultLength, truncated: resultTruncated } = truncateText(job.result, RESULT_PREVIEW_LIMIT);
  const checks = all('checks').filter(c => c.jobId === job.id).map(c => ({
    id: c.id,
    status: c.status,
    exitCode: c.exitCode,
    created: c.created,
    logLength: typeof c.log === 'string' ? c.log.length : 0
  }));
  const reviews = all('reviews').filter(r => r.jobId === job.id).map(r => ({
    id: r.id,
    verdict: r.verdict,
    bodyPreview: truncateText(r.body, 500).value,
    sourceSha: r.sourceSha,
    targetSha: r.targetSha,
    created: r.created
  }));
  const children = (options.childJobs || []).map(c => ({
    id: c.id,
    title: c.title,
    kind: c.kind,
    status: c.status,
    parentJobId: c.parentJobId,
    forkedFrom: c.forkedFrom,
    created: c.created,
    finished: c.finished
  }));
  const pendingActions = options.includeActions
    ? all('adminActions').filter(a => a.jobId === job.id && a.status === 'awaiting_approval').map(a => a.id)
    : undefined;
  const { canResume, resumeHint } = resumeEligibility(job, Boolean(options.allowAdminTargets ?? options.includeActions));
  return {
    ...base,
    ...(resultPreview !== undefined ? { resultPreview, resultLength, resultTruncated } : {}),
    checks,
    reviews,
    childJobs: children,
    ...(pendingActions !== undefined ? { pendingApprovalActionIds: pendingActions } : {}),
    createdByCurrentThread: options.threadJobIds ? options.threadJobIds.has(job.id) : false,
    createdByCurrentRun: options.runJobIds ? options.runJobIds.has(job.id) : false,
    canResume,
    resumeHint
  };
}

export function summarizeSubagentSession(session: Row, turns: Row[] = all('workspaceTurns'), deliveries: Row[] = all('workspaceDeliveries')): Record<string, any> {
  const sessionTurns = turns.filter(t => t.sessionId === session.id).sort((a, b) => String(a.created || '').localeCompare(String(b.created || '')));
  const latestTurn = sessionTurns.at(-1);
  const isActive = SUBAGENT_ACTIVE_STATUSES.has(session.status) || sessionTurns.some(t => SUBAGENT_ACTIVE_STATUSES.has(t.status));
  const relevantDeliveries = deliveries
    .filter(d => d.fromSessionId === session.id || d.toSessionId === session.id)
    .map(d => ({
      id: d.id,
      fromSessionId: d.fromSessionId,
      toSessionId: d.toSessionId,
      agentName: d.agentName,
      status: d.status,
      textPreview: truncateText(d.text, 500).value,
      created: d.created
    }));
  const recentEvents = allEvents(session.id)
    .filter(e => ['result', 'status', 'child_result', 'communication'].includes(e.type))
    .slice(-5);
  return {
    ...sanitizeSession(session),
    isActive,
    turnCount: sessionTurns.length,
    latestTurn: latestTurn
      ? {
          id: latestTurn.id,
          status: latestTurn.status,
          error: latestTurn.error,
          created: latestTurn.created,
          updated: latestTurn.updated
        }
      : null,
    turns: sessionTurns.map(t => ({
      id: t.id,
      status: t.status,
      messagePreview: truncateText(t.message, 300).value,
      error: t.error,
      allowEdits: t.allowEdits,
      allowCommands: t.allowCommands,
      created: t.created,
      updated: t.updated
    })),
    deliveries: relevantDeliveries,
    recentEvents
  };
}

export function summarizeWorkflowForAgent(wf: Row, jobs: Row[], threadWorkflowIds?: Set<string>): Record<string, any> {
  const wfJobs = jobs.filter(j => j.workflowId === wf.id).sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')));
  const latest = wfJobs[0];
  return {
    id: wf.id,
    name: wf.name,
    projectId: wf.projectId,
    repoId: wf.repoId,
    kind: wf.kind,
    trigger: wf.trigger,
    enabled: wf.enabled,
    intervalMinutes: wf.intervalMinutes,
    nextRun: wf.nextRun,
    error: wf.error,
    jobId: wf.jobId,
    createdByCurrentThread: threadWorkflowIds ? threadWorkflowIds.has(wf.id) : false,
    activeJobCount: wfJobs.filter(j => ACTIVE_JOB_STATUSES.has(j.status)).length,
    totalJobCount: wfJobs.length,
    latestJob: latest ? { id: latest.id, title: latest.title, status: latest.status, created: latest.created, finished: latest.finished, error: latest.error } : null
  };
}

export function buildJobCounts(
 jobs: Row[],
 pipelines: Row[],
 subagents: Array<{ isActive: boolean }>,
 workflows: Row[],
 pendingActions: Row[],
 releases: Array<{ status?: string }> = []
) {
 const counts = {
  total: jobs.length,
  active: 0,
  queued: 0,
  running: 0,
  awaitingApproval: 0,
  completed: 0,
  failed: 0,
  blocked: 0,
  interrupted: 0,
  cancelled: 0,
  idle: 0
 };
 for (const j of jobs) {
  if (ACTIVE_JOB_STATUSES.has(j.status)) counts.active++;
  if (j.status === 'queued') counts.queued++;
  else if (j.status === 'running') counts.running++;
  else if (j.status === 'awaiting_approval') counts.awaitingApproval++;
  else if (j.status === 'completed') counts.completed++;
  else if (j.status === 'failed') counts.failed++;
  else if (j.status === 'blocked') counts.blocked++;
  else if (j.status === 'interrupted') counts.interrupted++;
  else if (j.status === 'cancelled') counts.cancelled++;
  else if (j.status === 'idle') counts.idle++;
 }
 const activePipelines = pipelines.filter(p => !PIPELINE_SETTLED_STATUSES.has(p.status)).length;
 const pausedOrBlockedPipelines = pipelines.filter(p => ['paused', 'blocked'].includes(p.status)).length;
 const activeSubagents = subagents.filter(s => s.isActive).length;
 const scheduledWorkflows = workflows.filter(w => w.trigger === 'schedule').length;
 const pendingApprovals = counts.awaitingApproval + pendingActions.filter(a => a.status === 'awaiting_approval').length;
 const hasActiveActions = pendingActions.some(a => Boolean(a.status && ['awaiting_approval', 'running'].includes(a.status)));
 const buildingReleases = releases.filter(r => r.status === 'building').length;
 const hasActiveWork = counts.active > 0 || activePipelines > 0 || activeSubagents > 0 || hasActiveActions || buildingReleases > 0;
 const trackedItems = jobs.length + pipelines.length + subagents.length + pendingActions.length + releases.length;
 const allDone = trackedItems > 0 && !hasActiveWork;
 return {
  ...counts,
  activePipelines,
  pausedOrBlockedPipelines,
  activeSubagents,
  scheduledWorkflows,
  pendingApprovals,
  buildingReleases,
  hasActiveWork,
  allDone,
  subagentsAllDone: subagents.length > 0 && activeSubagents === 0,
  hasFailuresOrBlocks: counts.failed > 0 || counts.blocked > 0 || counts.interrupted > 0 || pausedOrBlockedPipelines > 0
 };
}
