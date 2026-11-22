import { Type } from 'typebox';
import { z } from 'zod';
import { all, get, put, del, audit, event, allEvents, eventBus, redact, admin, transaction, GLOBAL_WORKSPACE_PROJECT_ID, type Row } from './store.js';
import { summarizeJob, summarizePipeline, summarizeRelease } from './protocol.js';
import { compactActionRow, sortActiveFirstNewest, summarizeJobForAgent as summarizeJobContextForAgent } from './agent-context.js';
import { usable } from './providers.js';
import { projectAccess } from './project-access.js';
import { access as workspaceAccess } from './workspace-data.js';
import { resumeChangePipeline } from './change-pipeline.js';

export const ACTIVE_JOB_STATUSES = new Set(['queued', 'running', 'awaiting_approval']);
export const TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'blocked', 'idle']);
export const PIPELINE_SETTLED_STATUSES = new Set(['ready', 'finished', 'paused', 'blocked', 'stopped']);
export const SUBAGENT_ACTIVE_STATUSES = new Set(['queued', 'running']);
export const ACTION_SETTLED_STATUSES = new Set(['completed', 'rejected', 'failed', 'interrupted']);
export const RELEASE_SETTLED_STATUSES = new Set(['ready', 'failed', 'active']);

const MAX_WATCHES_PER_THREAD = 20;
const MAX_WATCH_DEPTH = 20;
const RESULT_PREVIEW_LIMIT = 1500;
const PIPELINE_STAGES = ['design', 'research', 'implement', 'review', 'test', 'address'] as const;
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const;

export type AgentScope =
  | { kind: 'admin'; threadId: string; runId: string; userId: string }
  | { kind: 'project'; projectId: string; threadId: string; runId: string; userId: string; changeId?: string }
  | { kind: 'workspace'; projectId: string; threadId: string; runId: string; userId: string; deviceId: string; isAdmin?: boolean };

export type WatchHandler = {
  isThreadBusy: (threadId: string) => boolean;
  startResumedTurn: (watch: Row, promptText: string) => void;
};

type ToolWrapper = (
  name: string,
  description: string,
  parameters: any,
  fn: (args: any, signal?: AbortSignal) => Promise<any> | any
) => any;

function isProjectScopedKind(kind: string): kind is 'project' | 'workspace' {
  return kind === 'project' || kind === 'workspace';
}

function isGlobalWorkspaceScope(scope: AgentScope): boolean {
  return scope.kind === 'workspace' && scope.projectId === GLOBAL_WORKSPACE_PROJECT_ID;
}

function scopedProjectIdOf(scope: AgentScope): string | undefined {
  return scope.kind === 'admin' || isGlobalWorkspaceScope(scope) ? undefined : scope.projectId;
}

function canUseAdminTargets(scope: AgentScope): boolean {
  return scope.kind === 'admin' || (scope.kind === 'workspace' && Boolean(scope.isAdmin));
}

function assertInProject(kind: string, id: string, projectId: string): Row {
  const row = get(kind, id);
  if (!row || row.projectId !== projectId) throw Error('Project resource access denied');
  return row;
}

function getScopedRecord(kind: string, id: string, scope: AgentScope, missingMessage: string): Row {
  const projectId = scopedProjectIdOf(scope);
  if (projectId) return assertInProject(kind, id, projectId);
  const row = get(kind, id);
  if (!row) throw Error(missingMessage);
  return row;
}

function truncateText(text: unknown, limit: number): { value: string | undefined; length: number; truncated: boolean } {
  if (typeof text !== 'string') return { value: undefined, length: 0, truncated: false };
  if (text.length <= limit) return { value: text, length: text.length, truncated: false };
  return { value: text.slice(0, limit) + '\n…', length: text.length, truncated: true };
}

function sanitizeSession(s: Row): Record<string, any> {
  const { sessionFile: _sf, ...safe } = s;
  return safe;
}

type Lineage = {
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

function collectLineage(scope: AgentScope, includeChildren = true, includeWorkflows = true): Lineage {
  const scopedProjectId = scopedProjectIdOf(scope);
  const jobs = scopedProjectId ? all('jobs').filter(j => j.projectId === scopedProjectId) : all('jobs');
  const pipelines = scopedProjectId ? all('changePipelines').filter(p => p.projectId === scopedProjectId) : all('changePipelines');
  const workflows = scopedProjectId ? all('workflows').filter(w => w.projectId === scopedProjectId) : all('workflows');
  const sessions = scopedProjectId ? all('workspaceSessions').filter(s => s.projectId === scopedProjectId) : all('workspaceSessions');

  const threadPipelineIds = new Set<string>();
  const runPipelineIds = new Set<string>();
  for (const p of pipelines) {
    const matchesThread = scope.kind === 'admin'
      ? p.adminThreadId === scope.threadId
      : scope.kind === 'workspace'
        ? p.workspaceSessionId === scope.threadId
        : p.parentProjectThreadId === scope.threadId;
    const matchesRun = scope.kind === 'admin'
      ? p.adminRunId === scope.runId
      : scope.kind === 'workspace'
        ? p.workspaceTurnId === scope.runId
        : p.parentRunId === scope.runId;
    if (matchesThread) threadPipelineIds.add(p.id);
    if (matchesRun) runPipelineIds.add(p.id);
  }

  const threadJobIds = new Set<string>();
  const runJobIds = new Set<string>();
  for (const j of jobs) {
    const matchesThread = scope.kind === 'admin'
      ? j.adminThreadId === scope.threadId
      : scope.kind === 'workspace'
        ? j.workspaceSessionId === scope.threadId
        : (j.projectThreadId === scope.threadId || j.parentProjectThreadId === scope.threadId || j.parentThreadId === scope.threadId);
    const matchesRun = scope.kind === 'admin'
      ? j.adminRunId === scope.runId
      : scope.kind === 'workspace'
        ? j.workspaceTurnId === scope.runId
        : (j.parentRunId === scope.runId || j.projectRunId === scope.runId);
    if (matchesThread || (j.pipelineId && threadPipelineIds.has(j.pipelineId))) threadJobIds.add(j.id);
    if (matchesRun || (j.pipelineId && runPipelineIds.has(j.pipelineId))) runJobIds.add(j.id);
  }

  const threadWorkflowIds = new Set<string>();
  for (const w of workflows) {
    const matchesThread = scope.kind === 'admin'
      ? w.adminThreadId === scope.threadId
      : scope.kind === 'workspace'
        ? w.workspaceSessionId === scope.threadId
        : (w.projectThreadId === scope.threadId || w.parentProjectThreadId === scope.threadId || w.parentThreadId === scope.threadId);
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

function expandDescendantJobs(seedIds: string[], scopeProjectId?: string): Row[] {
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

function expandDescendantSessions(seedIds: string[], scopeProjectId?: string): Row[] {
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

function resumeEligibility(job: Row, scopeKind: 'admin' | 'project' | 'workspace'): { canResume: boolean; resumeHint: string } {
  if (ACTIVE_JOB_STATUSES.has(job.status)) {
    if (job.status === 'awaiting_approval') {
      return { canResume: false, resumeHint: 'Awaiting human approval in the dashboard; resume cannot bypass approval.' };
    }
    return { canResume: false, resumeHint: `Job is currently ${job.status}.` };
  }
  if (job.deploymentId && scopeKind !== 'admin') {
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

function summarizeJobBriefForAgent(
  job: Row,
  options: {
    scopeKind: 'admin' | 'project' | 'workspace';
    threadJobIds?: Set<string>;
    runJobIds?: Set<string>;
    childJobs?: Row[];
    includeActions?: boolean;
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
  const { canResume, resumeHint } = resumeEligibility(job, options.scopeKind);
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

function summarizeSubagentSession(session: Row, turns: Row[] = all('workspaceTurns'), deliveries: Row[] = all('workspaceDeliveries')): Record<string, any> {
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

function summarizeWorkflowForAgent(wf: Row, jobs: Row[], threadWorkflowIds?: Set<string>): Record<string, any> {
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

function buildJobCounts(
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
 const hasActiveWork = counts.active > 0 || activePipelines > 0 || hasActiveActions || buildingReleases > 0;
 const trackedItems = jobs.length + pipelines.length + pendingActions.length + releases.length;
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

const checkJobsSchema = z.object({
  scope: z.enum(['thread', 'run', 'project', 'all']).optional(),
  jobIds: z.array(z.string().min(1)).max(100).optional(),
  projectId: z.string().min(1).optional(),
  status: z.enum(['all', 'active', 'done', 'attention', 'queued', 'running', 'awaiting_approval', 'completed', 'failed', 'blocked', 'interrupted', 'cancelled', 'idle']).default('all'),
  kind: z.string().min(1).optional(),
  includeChildren: z.boolean().default(true),
  includeWorkflows: z.boolean().default(true),
  includeSubagents: z.boolean().default(true),
  limit: z.number().int().min(1).max(200).optional()
});

function compactWatchRow(w: Row): Record<string, any> {
  const { resumeMessage, ...rest } = w;
  if (typeof resumeMessage !== 'string') return rest;
  const trimmed = truncateText(resumeMessage, 300);
  return {
    ...rest,
    resumeMessage: trimmed.value,
    ...(trimmed.truncated ? { resumeMessageTruncated: true, resumeMessageLength: trimmed.length } : {})
  };
}

export function checkAgentJobs(scope: AgentScope, rawArgs: unknown) {
  const args = checkJobsSchema.parse(rawArgs || {});
  const limit = Math.min(Math.max(1, Number(args.limit) || 40), 200);
  const actionWatchLimit = Math.min(limit, 25);
  const scopeProjectId = scopedProjectIdOf(scope);
  const allowAdminTargets = canUseAdminTargets(scope);
  const canCrossProject = scope.kind === 'admin' || isGlobalWorkspaceScope(scope);
  const defaultScope = scope.kind === 'workspace' ? (isGlobalWorkspaceScope(scope) ? 'all' : 'project') : 'thread';
  let effectiveScope = args.scope || defaultScope;
  if (scopeProjectId && effectiveScope === 'all') effectiveScope = 'project';
  if (scopeProjectId && args.projectId && args.projectId !== scopeProjectId) {
    throw Error('Project resource access denied');
  }

  const lineage = collectLineage(scope, args.includeChildren, args.includeWorkflows);
  const explicitJobSet = new Set<string>();
  if (args.jobIds?.length) {
    const expanded = [];
    for (const id of args.jobIds) {
      const j = getScopedRecord('jobs', id, scope, `Job "${id}" not found`);
      expanded.push(j.id);
    }
    const items = args.includeChildren ? expandDescendantJobs(expanded, scopeProjectId) : expanded.map(id => get('jobs', id)!);
    for (const j of items) explicitJobSet.add(j.id);
  }

  let selectedJobs = lineage.jobs.filter(j => {
    if (explicitJobSet.size > 0) return explicitJobSet.has(j.id);
    if (effectiveScope === 'run') return lineage.runJobIds.has(j.id);
    if (effectiveScope === 'thread') return lineage.threadJobIds.has(j.id);
    return true;
  });

  if (args.projectId && canCrossProject) {
    selectedJobs = selectedJobs.filter(j => j.projectId === args.projectId);
  }
  if (args.kind) {
    selectedJobs = selectedJobs.filter(j => j.kind === args.kind);
  }
  if (args.status !== 'all') {
    selectedJobs = selectedJobs.filter(j => {
      if (args.status === 'active') return ACTIVE_JOB_STATUSES.has(j.status);
      if (args.status === 'done') return TERMINAL_JOB_STATUSES.has(j.status);
      if (args.status === 'attention') return ['awaiting_approval', 'blocked', 'failed', 'interrupted'].includes(j.status);
      return j.status === args.status;
    });
  }

  selectedJobs = sortActiveFirstNewest(selectedJobs, ['queued', 'running', 'awaiting_approval', 'blocked']);

  let selectedPipelines = lineage.pipelines.filter(p => {
    if (args.projectId && canCrossProject && p.projectId !== args.projectId) return false;
    if (effectiveScope === 'run') return lineage.runPipelineIds.has(p.id);
    if (effectiveScope === 'thread') return lineage.threadPipelineIds.has(p.id);
    return true;
  });
  selectedPipelines = sortActiveFirstNewest(selectedPipelines, ['running', 'paused', 'blocked']);

  let selectedWorkflows = args.includeWorkflows
    ? lineage.workflows.filter(w => {
        if (args.projectId && canCrossProject && w.projectId !== args.projectId) return false;
        if (effectiveScope === 'thread' || effectiveScope === 'run') {
          return lineage.threadWorkflowIds.has(w.id) || Boolean(scopeProjectId && w.projectId === scopeProjectId);
        }
        return true;
      })
    : [];
  selectedWorkflows.sort((a, b) => (b.enabled ? 1 : 0) - (a.enabled ? 1 : 0) || String(b.updated || b.created || '').localeCompare(String(a.updated || a.created || '')));

  const allTurns = args.includeSubagents ? all('workspaceTurns') : [];
  const allDeliveries = args.includeSubagents ? all('workspaceDeliveries') : [];
  const workspaceChildIds = scope.kind === 'workspace' && effectiveScope === 'thread'
    ? new Set(expandDescendantSessions([scope.threadId], scopeProjectId).filter(s => s.id !== scope.threadId).map(s => s.id))
    : undefined;
  let selectedSubagents = args.includeSubagents && (effectiveScope === 'project' || effectiveScope === 'all' || (canCrossProject && Boolean(args.projectId)) || (scope.kind === 'workspace' && effectiveScope === 'thread'))
    ? lineage.sessions
        .filter(s => {
          if (args.projectId && canCrossProject && s.projectId !== args.projectId) return false;
          if (scope.kind === 'workspace') {
            if (s.id === scope.threadId) return false;
            if (workspaceChildIds) return workspaceChildIds.has(s.id);
          }
          return true;
        })
        .map(s => summarizeSubagentSession(s, allTurns, allDeliveries))
        .sort((a, b) => (b.isActive ? 1 : 0) - (a.isActive ? 1 : 0) || String(b.updated || b.created || '').localeCompare(String(a.updated || a.created || '')))
    : [];

  const rawThreadActions = allowAdminTargets
    ? sortActiveFirstNewest(
        all('adminActions').filter(a => scope.kind === 'admin' ? a.threadId === scope.threadId : a.workspaceSessionId === scope.threadId),
        ['awaiting_approval', 'running']
      )
    : [];

  const scopedReleases = allowAdminTargets
    ? all('releases')
        .filter(r => {
          if (scope.kind === 'admin') {
            return effectiveScope === 'all' ? true : effectiveScope === 'run' ? r.adminRunId === scope.runId : r.adminThreadId === scope.threadId;
          }
          return (effectiveScope === 'project' || effectiveScope === 'all') ? true : effectiveScope === 'run' ? r.workspaceTurnId === scope.runId : r.workspaceSessionId === scope.threadId;
        })
        .sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')))
        .slice(0, Math.min(limit, 20))
        .map(summarizeRelease)
    : [];

  const rawWatches = sortActiveFirstNewest(
    all('agentWatches').filter(w => w.kind === scope.kind && w.threadId === scope.threadId),
    ['watching']
  );

  const summary = buildJobCounts(selectedJobs, selectedPipelines, selectedSubagents as Array<{ isActive: boolean }>, selectedWorkflows, rawThreadActions, scopedReleases);

  const boundedJobs = selectedJobs.slice(0, limit);
  const boundedPipelines = selectedPipelines.slice(0, limit);
  const boundedWorkflows = selectedWorkflows.slice(0, limit);
  const boundedSubagents = selectedSubagents.slice(0, limit);
  const boundedActions = rawThreadActions.slice(0, actionWatchLimit).map(compactActionRow);
  const boundedWatches = rawWatches.slice(0, actionWatchLimit).map(compactWatchRow);

  const truncated =
    boundedJobs.length < selectedJobs.length ||
    boundedPipelines.length < selectedPipelines.length ||
    boundedWorkflows.length < selectedWorkflows.length ||
    boundedSubagents.length < selectedSubagents.length ||
    boundedActions.length < rawThreadActions.length ||
    boundedWatches.length < rawWatches.length;

  return {
    scope: effectiveScope,
    threadId: scope.threadId,
    runId: scope.runId,
    ...(scopeProjectId ? { projectId: scopeProjectId } : {}),
    summary,
    jobs: boundedJobs.map(j =>
      summarizeJobBriefForAgent(j, {
        scopeKind: scope.kind,
        threadJobIds: lineage.threadJobIds,
        runJobIds: lineage.runJobIds,
        childJobs: lineage.childJobMap.get(j.id) || [],
        includeActions: allowAdminTargets
      })
    ),
    pipelines: boundedPipelines.map(p => summarizePipeline(p)),
    workflows: boundedWorkflows.map(w => summarizeWorkflowForAgent(w, lineage.jobs, lineage.threadWorkflowIds)),
    subagents: boundedSubagents,
    ...(allowAdminTargets ? { actions: boundedActions, releases: scopedReleases } : {}),
    watches: boundedWatches,
    ...(truncated ? {
      truncated: true,
      totalCounts: {
        jobs: selectedJobs.length,
        pipelines: selectedPipelines.length,
        workflows: selectedWorkflows.length,
        subagents: selectedSubagents.length,
        ...(allowAdminTargets ? { actions: rawThreadActions.length } : {}),
        watches: rawWatches.length
      }
    } : {})
  };
}

const inspectJobSchema = z.object({
  jobId: z.string().min(1),
  includeThinking: z.boolean().optional(),
  includeFullTools: z.boolean().optional(),
  includeLogs: z.boolean().optional(),
  afterSeq: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(200).optional()
});

export function inspectAgentJob(scope: AgentScope, rawArgs: unknown) {
  const args = inspectJobSchema.parse(rawArgs || {});
  const scopeProjectId = scopedProjectIdOf(scope);
  const allowAdminTargets = canUseAdminTargets(scope);
  const job = getScopedRecord('jobs', args.jobId, scope, 'Job not found');
  const base = summarizeJobContextForAgent(job, allEvents(job.id), all('checks').filter(c => c.jobId === job.id), {
    includeThinking: args.includeThinking,
    includeFullTools: args.includeFullTools,
    includeLogs: args.includeLogs,
    afterSeq: args.afterSeq,
    limit: args.limit
  });

  const reviews = all('reviews').filter(r => r.jobId === job.id);
  const childRows = all('jobs').filter(j =>
    (j.parentJobId === job.id || j.forkedFrom === job.id) &&
    (!scopeProjectId || j.projectId === scopeProjectId)
  );
  const childJobs = childRows.map(c => summarizeJobBriefForAgent(c, { scopeKind: scope.kind, includeActions: allowAdminTargets }));

  const pipelineRow = job.pipelineId ? get('changePipelines', job.pipelineId) : undefined;
  const pipeline = pipelineRow ? summarizePipeline(pipelineRow) : null;
  const resolvedChangeId = job.changeId || pipelineRow?.changeId;
  const changeRow = resolvedChangeId ? get('changes', resolvedChangeId) : undefined;
  const change = changeRow && (!scopeProjectId || changeRow.projectId === scopeProjectId)
    ? {
        id: changeRow.id,
        title: changeRow.title,
        status: changeRow.status,
        source: changeRow.source,
        target: changeRow.target,
        sourceSha: changeRow.sourceSha,
        targetSha: changeRow.targetSha,
        conflict: changeRow.conflict
      }
    : null;
  const wfRow = job.workflowId ? get('workflows', job.workflowId) : undefined;
  const workflow = wfRow && (!scopeProjectId || wfRow.projectId === scopeProjectId)
    ? { id: wfRow.id, name: wfRow.name, trigger: wfRow.trigger, enabled: wfRow.enabled, intervalMinutes: wfRow.intervalMinutes, nextRun: wfRow.nextRun, error: wfRow.error }
    : null;
  const actions = allowAdminTargets
    ? all('adminActions').filter(a => a.jobId === job.id).map(compactActionRow)
    : undefined;
  const { canResume, resumeHint } = resumeEligibility(job, scope.kind);

  return {
    ...base,
    reviews,
    childJobs,
    pipeline,
    change,
    workflow,
    ...(actions !== undefined ? { actions } : {}),
    canResume,
    resumeHint
  };
}

const resumeJobSchema = z.object({
  jobId: z.string().min(1),
  prompt: z.string().max(20000).optional(),
  thinkingLevel: z.enum(THINKING_LEVELS).optional()
});

export function resumeAgentJob(scope: AgentScope, rawArgs: unknown, guardFn: () => Row) {
  const actor = guardFn();
  const args = resumeJobSchema.parse(rawArgs || {});
  const j = getScopedRecord('jobs', args.jobId, scope, 'Job not found');
  if (j.deploymentId && !(scope.kind === 'admin' || (scope.kind === 'workspace' && admin(actor)))) {
    throw Error('Administrator access required for deployment connection jobs');
  }
  if (['running', 'queued'].includes(j.status)) throw Error('Job is already active');
  if (j.status === 'awaiting_approval') throw Error('Approve this job before it can run; resume cannot bypass approval');
  const repo = get('repos', j.repoId);
  if (!repo) throw Error('Repository not found');
  const targetConnId = j.connectionId || repo.connectionId;
  const targetModel = j.model || repo.model;
  const targetThinking = args.thinkingLevel || j.thinkingLevel || repo.thinkingLevel || 'off';
  const conn = targetConnId ? usable(targetConnId, actor.id, j.projectId) : undefined;
  if (j.kind !== 'test' && !conn) {
    throw Error('No connected model provider available to resume this job');
  }

  guardFn();
  const resumeText = args.prompt?.trim() || '';
  if (resumeText) {
    event(j.id, 'user', { text: resumeText, mode: 'resume' });
  }
  audit(actor.id, 'job.resume', j.id);
  const updated = put('jobs', {
    id: j.id,
    status: 'queued',
    error: null,
    restartPending: false,
    restartDepth: 0,
    connectionId: targetConnId,
    provider: conn?.provider || j.provider,
    model: targetModel,
    thinkingLevel: targetThinking,
    resumePrompt: resumeText || (j.sessionFile ? 'Continue the previous task. Inspect the current state before repeating actions.' : null)
  });
  return summarizeJobBriefForAgent(updated, { scopeKind: scope.kind, includeActions: canUseAdminTargets(scope) });
}

const resumePipelineSchema = z.object({
  changeId: z.string().min(1),
  stage: z.enum(PIPELINE_STAGES).optional(),
  prompt: z.string().trim().max(4000).optional()
});

export function resumeAgentPipeline(scope: AgentScope, rawArgs: unknown, guardFn: () => Row) {
  const actor = guardFn();
  const args = resumePipelineSchema.parse(rawArgs || {});
  getScopedRecord('changes', args.changeId, scope, 'Change request not found');
  const pipeline = get('changePipelines', args.changeId);
  if (!pipeline) throw Error('Pipeline not found');
  const targetStage = args.stage || (PIPELINE_STAGES.includes(pipeline.stage) ? pipeline.stage : 'research');
  guardFn();
  const resumed = resumeChangePipeline(args.changeId, { stage: targetStage, ...(args.prompt ? { prompt: args.prompt } : {}) }, actor);
  return summarizePipeline(resumed);
}

type WatchTargets = {
  jobIds: string[];
  pipelineIds: string[];
  workflowIds: string[];
  subagentSessionIds: string[];
  actionIds: string[];
  releaseIds: string[];
};

type EvaluationResult = {
  satisfied: boolean;
  needsApproval: boolean;
  allDone: boolean;
  totalTargets: number;
  settledCount: number;
  pendingCount: number;
  awaitingApprovalJobIds: string[];
  items: Array<{
    targetType: 'job' | 'pipeline' | 'workflow' | 'subagent' | 'action' | 'release';
    id: string;
    title: string;
    status: string;
    settled: boolean;
    needsApproval?: boolean;
    summary?: string;
    error?: string;
  }>;
  jobs: Record<string, any>[];
  pipelines: Array<Record<string, any> | null>;
  workflows: Record<string, any>[];
  subagents: Record<string, any>[];
  actions: Record<string, any>[];
  releases: Record<string, any>[];
};

function evaluateTargets(
  targets: WatchTargets,
  options: {
    scopeProjectId?: string;
    scopeKind: 'admin' | 'project' | 'workspace';
    allowAdminTargets?: boolean;
    baselineJobIds?: string[];
    includeChildren?: boolean;
    waitMode?: 'all' | 'any';
    waitOnApproval?: boolean;
  }
): EvaluationResult {
  const includeChildren = options.includeChildren !== false;
  const waitMode = options.waitMode || 'all';
  const waitOnApproval = options.waitOnApproval === true;
  const allowAdminTargets = options.scopeKind === 'admin' || Boolean(options.allowAdminTargets);
  const baseline = new Set(options.baselineJobIds || []);

  const items: EvaluationResult['items'] = [];
  const jobMap = new Map<string, Row>();
  const awaitingApprovalJobIds: string[] = [];
  const pipelineRows: Row[] = [];
  const workflowRows: Row[] = [];
  const subagentRows: Record<string, any>[] = [];
  const actionRows: Record<string, any>[] = [];
  const releaseRows: Record<string, any>[] = [];

  const allJobs = options.scopeProjectId ? all('jobs').filter(j => j.projectId === options.scopeProjectId) : all('jobs');
  const allTurns = all('workspaceTurns');
  const allDeliveries = all('workspaceDeliveries');

  // 1. Direct jobs + optional descendant jobs
  const directAndChildJobs = includeChildren
    ? expandDescendantJobs(targets.jobIds, options.scopeProjectId)
    : targets.jobIds.map(id => get('jobs', id)).filter((j): j is Row => Boolean(j && (!options.scopeProjectId || j.projectId === options.scopeProjectId)));

  for (const id of targets.jobIds) {
    if (!directAndChildJobs.some(j => j.id === id)) {
      items.push({ targetType: 'job', id, title: id, status: 'missing', settled: true, error: 'Job was deleted or missing' });
    }
  }
  for (const j of directAndChildJobs) {
    jobMap.set(j.id, j);
    const settled = TERMINAL_JOB_STATUSES.has(j.status);
    const isApproval = j.status === 'awaiting_approval';
    if (isApproval) awaitingApprovalJobIds.push(j.id);
    items.push({
      targetType: 'job',
      id: j.id,
      title: j.title || j.id,
      status: j.status,
      settled,
      needsApproval: isApproval,
      summary: truncateText(j.result, 400).value,
      error: j.error || undefined
    });
  }

  // 2. Pipelines
  for (const pid of targets.pipelineIds) {
    const p = get('changePipelines', pid);
    if (!p || (options.scopeProjectId && p.projectId !== options.scopeProjectId)) {
      items.push({ targetType: 'pipeline', id: pid, title: pid, status: 'missing', settled: true, error: 'Pipeline was deleted or missing' });
      continue;
    }
    pipelineRows.push(p);
    const currentJob = p.currentJobId ? get('jobs', p.currentJobId) : undefined;
    if (currentJob && (!options.scopeProjectId || currentJob.projectId === options.scopeProjectId)) {
      jobMap.set(currentJob.id, currentJob);
    }
    const settled = PIPELINE_SETTLED_STATUSES.has(p.status);
    const isApproval = currentJob?.status === 'awaiting_approval';
    if (isApproval && currentJob) awaitingApprovalJobIds.push(currentJob.id);
    const change = get('changes', p.changeId);
    items.push({
      targetType: 'pipeline',
      id: p.id,
      title: change?.title ? `Pipeline: ${change.title}` : `Pipeline ${p.id}`,
      status: `${p.status} (${p.stage})`,
      settled,
      needsApproval: isApproval,
      summary: p.reason || `stage ${p.stage}, ${p.stageCount || 0} stages`,
      error: ['blocked', 'paused'].includes(p.status) ? p.reason : undefined
    });
  }

  // 3. Scheduled / triggered workflows
  for (const wfId of targets.workflowIds) {
    const wf = get('workflows', wfId);
    if (!wf || (options.scopeProjectId && wf.projectId !== options.scopeProjectId)) {
      items.push({ targetType: 'workflow', id: wfId, title: wfId, status: 'missing', settled: true, error: 'Workflow was deleted or missing' });
      continue;
    }
    workflowRows.push(wf);
    const triggeredJobs = allJobs.filter(j => j.workflowId === wf.id && !baseline.has(j.id));
    const expanded = includeChildren ? expandDescendantJobs(triggeredJobs.map(j => j.id), options.scopeProjectId) : triggeredJobs;
    for (const j of expanded) jobMap.set(j.id, j);
    if (expanded.length === 0) {
      items.push({
        targetType: 'workflow',
        id: wf.id,
        title: wf.name || wf.id,
        status: wf.enabled ? 'waiting_for_run' : 'disabled',
        settled: false,
        summary: wf.trigger === 'schedule' ? `Next run at ${new Date(wf.nextRun).toISOString()}` : `Waiting for ${wf.trigger}`,
        error: wf.error || undefined
      });
    } else {
      const allSettled = expanded.every(j => TERMINAL_JOB_STATUSES.has(j.status));
      const anyApproval = expanded.some(j => j.status === 'awaiting_approval');
      for (const j of expanded) if (j.status === 'awaiting_approval') awaitingApprovalJobIds.push(j.id);
      const latest = expanded.sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')))[0];
      items.push({
        targetType: 'workflow',
        id: wf.id,
        title: wf.name || wf.id,
        status: allSettled ? latest.status : 'running',
        settled: allSettled,
        needsApproval: anyApproval,
        summary: `${expanded.length} triggered job(s); latest ${latest.id} (${latest.status})`,
        error: latest.error || wf.error || undefined
      });
    }
  }

  // 4. Workspace subagent sessions
  const directAndChildSessions = includeChildren
    ? expandDescendantSessions(targets.subagentSessionIds, options.scopeProjectId)
    : targets.subagentSessionIds.map(id => get('workspaceSessions', id)).filter((s): s is Row => Boolean(s && (!options.scopeProjectId || s.projectId === options.scopeProjectId)));

  for (const sid of targets.subagentSessionIds) {
    if (!directAndChildSessions.some(s => s.id === sid)) {
      items.push({ targetType: 'subagent', id: sid, title: sid, status: 'missing', settled: true, error: 'Subagent session missing' });
    }
  }
  for (const s of directAndChildSessions) {
    const projected = summarizeSubagentSession(s, allTurns, allDeliveries);
    subagentRows.push(projected);
    const settled = !projected.isActive;
    items.push({
      targetType: 'subagent',
      id: s.id,
      title: `${s.agentName || 'Subagent'} · ${s.title || s.id}`,
      status: projected.latestTurn?.status || s.status,
      settled,
      summary: truncateText(projected.recentEvents.findLast((e: any) => e.type === 'result')?.data?.text, 400).value,
      error: projected.latestTurn?.error || undefined
    });
  }

  // 5. Admin actions
  for (const aid of targets.actionIds) {
    if (!allowAdminTargets) continue;
    const a = get('adminActions', aid);
    if (!a || (options.scopeProjectId && a.projectId && a.projectId !== options.scopeProjectId)) {
      items.push({ targetType: 'action', id: aid, title: aid, status: 'missing', settled: true, error: 'Admin action missing' });
      continue;
    }
    actionRows.push(compactActionRow(a));
    const settled = ACTION_SETTLED_STATUSES.has(a.status);
    items.push({
      targetType: 'action',
      id: a.id,
      title: a.reason || a.action?.kind || a.id,
      status: a.status,
      settled,
      needsApproval: a.status === 'awaiting_approval',
      summary: truncateText(typeof a.result === 'string' ? a.result : JSON.stringify(a.result), 400).value,
      error: a.error || undefined
    });
  }

  // 6. Orchestra releases
  for (const rid of targets.releaseIds) {
    if (!allowAdminTargets) continue;
    const r = get('releases', rid);
    if (!r) {
      items.push({ targetType: 'release', id: rid, title: rid, status: 'missing', settled: true, error: 'Release was deleted or missing' });
      continue;
    }
    releaseRows.push(summarizeRelease(r));
    const settled = RELEASE_SETTLED_STATUSES.has(r.status);
    items.push({
      targetType: 'release',
      id: r.id,
      title: r.sha ? `Release ${r.sha.slice(0, 8)}` : `Release ${r.id}`,
      status: r.status,
      settled,
      summary: r.status === 'ready'
        ? `sha=${r.sha}, health=${r.health || 'unknown'}`
        : r.status === 'active'
          ? `active sha=${r.sha}`
          : undefined,
      error: r.error || undefined
    });
  }

  const totalTargets = items.length;
  const settledCount = items.filter(i => i.settled).length;
  const pendingItems = items.filter(i => !i.settled);
  const pendingCount = pendingItems.length;
  const allPendingNeedApproval = pendingCount > 0 && pendingItems.every(i => i.needsApproval);
  const allDone = totalTargets > 0 && pendingCount === 0;
  const needsApproval = !waitOnApproval && allPendingNeedApproval;
  const satisfied = waitMode === 'any'
    ? (settledCount > 0 || needsApproval)
    : (allDone || needsApproval);

  const uniqueAwaiting = [...new Set(awaitingApprovalJobIds)];
  return {
    satisfied,
    needsApproval,
    allDone,
    totalTargets,
    settledCount,
    pendingCount,
    awaitingApprovalJobIds: uniqueAwaiting,
    items,
    jobs: [...jobMap.values()].map(j => summarizeJobBriefForAgent(j, { scopeKind: options.scopeKind, includeActions: allowAdminTargets })),
    pipelines: pipelineRows.map(p => summarizePipeline(p)),
    workflows: workflowRows.map(w => summarizeWorkflowForAgent(w, allJobs)),
    subagents: subagentRows,
    actions: actionRows,
    releases: releaseRows
  };
}

function resolveWatchTargets(
  scope: AgentScope,
  input: {
    jobIds?: string[];
    pipelineIds?: string[];
    workflowIds?: string[];
    subagentSessionIds?: string[];
    actionIds?: string[];
    releaseIds?: string[];
  }
): { targets: WatchTargets; hasExplicit: boolean } {
  const jobIds: string[] = [];
  const pipelineIds: string[] = [];
  const workflowIds: string[] = [];
  const subagentSessionIds: string[] = [];
  const actionIds: string[] = [];
  const releaseIds: string[] = [];
  const allowAdminTargets = canUseAdminTargets(scope);

  for (const id of input.jobIds || []) {
    jobIds.push(getScopedRecord('jobs', id, scope, `Job "${id}" not found`).id);
  }
  for (const id of input.pipelineIds || []) {
    getScopedRecord('changes', id, scope, `Change pipeline "${id}" not found`);
    const p = get('changePipelines', id);
    if (!p) throw Error(`Pipeline for change "${id}" not found`);
    pipelineIds.push(p.id);
  }
  for (const id of input.workflowIds || []) {
    workflowIds.push(getScopedRecord('workflows', id, scope, `Workflow "${id}" not found`).id);
  }
  for (const id of input.subagentSessionIds || []) {
    subagentSessionIds.push(getScopedRecord('workspaceSessions', id, scope, `Subagent session "${id}" not found`).id);
  }
  for (const id of input.actionIds || []) {
    if (!allowAdminTargets) throw Error('Admin actions are not available to project agents');
    const a = get('adminActions', id);
    if (!a || (scope.kind === 'workspace' && scope.projectId !== GLOBAL_WORKSPACE_PROJECT_ID && a.workspaceSessionId !== scope.threadId && a.projectId !== scope.projectId)) {
      throw Error(`Admin action "${id}" not found`);
    }
    actionIds.push(a.id);
  }
  for (const id of input.releaseIds || []) {
    if (!allowAdminTargets) throw Error('Releases are not available to project agents');
    if (scope.kind === 'workspace' && scope.projectId !== GLOBAL_WORKSPACE_PROJECT_ID && !all('repos').some(r => r.projectId === scope.projectId && r.self)) {
      throw Error('Releases are only available inside the self-repository project');
    }
    const r = get('releases', id);
    if (!r) throw Error(`Release "${id}" not found`);
    releaseIds.push(r.id);
  }

  const hasExplicit = jobIds.length + pipelineIds.length + workflowIds.length + subagentSessionIds.length + actionIds.length + releaseIds.length > 0;
  if (!hasExplicit) {
    const lineage = collectLineage(scope, true, true);
    const activePipelineSet = new Set<string>();
    for (const p of lineage.pipelines) {
      if (lineage.threadPipelineIds.has(p.id) && !PIPELINE_SETTLED_STATUSES.has(p.status)) {
        pipelineIds.push(p.id);
        activePipelineSet.add(p.id);
      }
    }
    for (const j of lineage.jobs) {
      if (lineage.threadJobIds.has(j.id) && ACTIVE_JOB_STATUSES.has(j.status) && !(j.pipelineId && activePipelineSet.has(j.pipelineId))) {
        jobIds.push(j.id);
      }
    }
    if (scope.kind === 'workspace') {
      const turns = all('workspaceTurns');
      for (const s of lineage.sessions) {
        if (s.parentSessionId !== scope.threadId) continue;
        const isActive = SUBAGENT_ACTIVE_STATUSES.has(s.status) || turns.some(t => t.sessionId === s.id && SUBAGENT_ACTIVE_STATUSES.has(t.status));
        if (isActive) subagentSessionIds.push(s.id);
      }
    }
    if (allowAdminTargets) {
      for (const a of all('adminActions')) {
        const owned = scope.kind === 'admin' ? a.threadId === scope.threadId : a.workspaceSessionId === scope.threadId;
        if (owned && !ACTION_SETTLED_STATUSES.has(a.status)) actionIds.push(a.id);
      }
      for (const r of all('releases')) {
        const owned = scope.kind === 'admin' ? r.adminThreadId === scope.threadId : r.workspaceSessionId === scope.threadId;
        if (owned && !RELEASE_SETTLED_STATUSES.has(r.status)) releaseIds.push(r.id);
      }
    }
  }

  return {
    targets: {
      jobIds: [...new Set(jobIds)],
      pipelineIds: [...new Set(pipelineIds)],
      workflowIds: [...new Set(workflowIds)],
      subagentSessionIds: [...new Set(subagentSessionIds)],
      actionIds: [...new Set(actionIds)],
      releaseIds: [...new Set(releaseIds)]
    },
    hasExplicit
  };
}

function computeBaselineWorkflowJobs(workflowIds: string[], scopeProjectId?: string): string[] {
  if (!workflowIds.length) return [];
  const wfSet = new Set(workflowIds);
  return all('jobs')
    .filter(j => (!scopeProjectId || j.projectId === scopeProjectId) && j.workflowId && wfSet.has(j.workflowId) && TERMINAL_JOB_STATUSES.has(j.status))
    .map(j => j.id);
}

const waitForJobsSchema = z.object({
  jobIds: z.array(z.string().min(1)).max(100).optional(),
  pipelineIds: z.array(z.string().min(1)).max(50).optional(),
  workflowIds: z.array(z.string().min(1)).max(50).optional(),
  subagentSessionIds: z.array(z.string().min(1)).max(50).optional(),
  actionIds: z.array(z.string().min(1)).max(50).optional(),
  releaseIds: z.array(z.string().min(1)).max(50).optional(),
  includeChildren: z.boolean().default(true),
  waitFor: z.enum(['all', 'any']).default('all'),
  waitOnApproval: z.boolean().default(false),
  timeoutSeconds: z.number().min(0).max(300).default(30)
});

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Error('Wait aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(Error('Wait aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function waitForAgentWork(scope: AgentScope, rawArgs: unknown, guardFn: () => Row, signal?: AbortSignal) {
  guardFn();
  const args = waitForJobsSchema.parse(rawArgs || {});
  const { targets } = resolveWatchTargets(scope, args);
  const totalCount = targets.jobIds.length + targets.pipelineIds.length + targets.workflowIds.length + targets.subagentSessionIds.length + targets.actionIds.length + targets.releaseIds.length;
  if (totalCount === 0) {
    const current = checkAgentJobs(scope, { scope: 'thread' });
    return {
      timedOut: false,
      elapsedMs: 0,
      nothingActive: true,
      allDone: !current.summary.hasActiveWork,
      ...current
    };
  }

  const scopeProjectId = scopedProjectIdOf(scope);
  const allowAdminTargets = canUseAdminTargets(scope);
  const baselineJobIds = computeBaselineWorkflowJobs(targets.workflowIds, scopeProjectId);
  const start = Date.now();
  const deadline = start + args.timeoutSeconds * 1000;

  for (;;) {
    guardFn();
    if (signal?.aborted) throw Error('Wait aborted');
    const evalResult = evaluateTargets(targets, {
      scopeProjectId,
      scopeKind: scope.kind,
      allowAdminTargets,
      baselineJobIds,
      includeChildren: args.includeChildren,
      waitMode: args.waitFor,
      waitOnApproval: args.waitOnApproval
    });

    if (evalResult.satisfied) {
      return {
        timedOut: false,
        elapsedMs: Date.now() - start,
        ...evalResult
      };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        timedOut: true,
        elapsedMs: Date.now() - start,
        ...evalResult
      };
    }
    await sleepWithAbort(Math.min(150, remaining), signal);
  }
}

const watchJobsSchema = z.object({
  action: z.enum(['watch', 'list', 'cancel']).default('watch'),
  watchId: z.string().min(1).optional(),
  jobIds: z.array(z.string().min(1)).max(100).optional(),
  pipelineIds: z.array(z.string().min(1)).max(50).optional(),
  workflowIds: z.array(z.string().min(1)).max(50).optional(),
  subagentSessionIds: z.array(z.string().min(1)).max(50).optional(),
  actionIds: z.array(z.string().min(1)).max(50).optional(),
  releaseIds: z.array(z.string().min(1)).max(50).optional(),
  includeChildren: z.boolean().default(true),
  mode: z.enum(['all', 'any']).default('all'),
  resumeMessage: z.string().trim().min(1).max(10000).optional()
});

// Watch monitor state
type WatchKind = 'admin' | 'project' | 'workspace';
const handlers = new Map<WatchKind, WatchHandler>();
const activeKinds = new Set<WatchKind>();
let watchListenerAttached = false;
let watchTimer: ReturnType<typeof setTimeout> | undefined;
let processingWatches = false;

export function registerWatchHandler(kind: WatchKind, handler: WatchHandler) {
  handlers.set(kind, handler);
  activeKinds.add(kind);
  ensureWatchListener();
}

export function setWatchKindActive(kind: WatchKind, isActive: boolean) {
  if (isActive) {
    activeKinds.add(kind);
    ensureWatchListener();
  } else {
    activeKinds.delete(kind);
    if (activeKinds.size === 0 && watchTimer) {
      clearTimeout(watchTimer);
      watchTimer = undefined;
    }
  }
}

export function cleanupThreadWatches(threadId: string) {
  for (const w of all('agentWatches').filter(w => w.threadId === threadId)) {
    del('agentWatches', w.id);
  }
}

function hasWatchingRows(): boolean {
  try {
    return all('agentWatches').some(w => w.status === 'watching');
  } catch {
    return false;
  }
}

const WATCH_EVENT_KINDS = new Set([
  'jobs',
  'changePipelines',
  'workspaceSessions',
  'workspaceTurns',
  'adminActions',
  'adminRuns',
  'projectRuns',
  'agentWatches',
  'releases'
]);

function ensureWatchListener() {
  if (watchListenerAttached) return;
  watchListenerAttached = true;
  eventBus.on('change', (ev: any) => {
    if (!ev || !WATCH_EVENT_KINDS.has(ev.kind)) return;
    if (activeKinds.size === 0) return;
    if (!hasWatchingRows()) return;
    notifyWatchMonitor();
  });
}

export function notifyWatchMonitor() {
  if (activeKinds.size === 0) return;
  if (watchTimer) return;
  watchTimer = setTimeout(() => {
    watchTimer = undefined;
    void processWatches().catch(() => {});
  }, 15);
  watchTimer.unref?.();
}

function formatWatchContinuationPrompt(watch: Row, evalResult: EvaluationResult): string {
  const lines = evalResult.items.map(item => {
    const parts = [`- ${item.targetType} "${item.title}" (${item.id}): status=${item.status}`];
    if (item.error) parts.push(`error=${item.error}`);
    else if (item.summary) parts.push(`output=${item.summary}`);
    return parts.join(', ');
  });
  const header = `[Scheduled continuation — watched work finished (${evalResult.settledCount}/${evalResult.totalTargets} settled)]`;
  const hint = 'Use check_jobs, inspect_job, or inspect_change if you need full outputs, logs, or diffs before proceeding.';
  const rawPrompt = `${header}\n${lines.join('\n')}\n\n${hint}\n\nContinuation goal:\n${watch.resumeMessage}`;
  return String(redact(rawPrompt));
}

export async function processWatches() {
  if (processingWatches || activeKinds.size === 0) return;
  processingWatches = true;
  try {
    let watches: Row[];
    try {
      watches = all('agentWatches').filter(w => w.status === 'watching');
    } catch {
      return;
    }
    for (const w of watches) {
      const handler = handlers.get(w.kind);
      if (!handler || !activeKinds.has(w.kind)) continue;

      if (w.kind === 'admin') {
        const thread = get('adminThreads', w.threadId);
        if (!thread || thread.authorId !== w.authorId) {
          put('agentWatches', { id: w.id, status: 'cancelled', error: 'Conversation no longer exists' });
          continue;
        }
      } else if (w.kind === 'workspace') {
        const session = get('workspaceSessions', w.threadId);
        if (!session || session.projectId !== w.projectId || session.status === 'cancelled') {
          put('agentWatches', { id: w.id, status: 'cancelled', error: 'Workspace conversation no longer exists' });
          continue;
        }
      } else {
        const thread = get('projectThreads', w.threadId);
        if (!thread || thread.projectId !== w.projectId) {
          put('agentWatches', { id: w.id, status: 'cancelled', error: 'Project conversation no longer exists' });
          continue;
        }
      }

      if (handler.isThreadBusy(w.threadId)) continue;

      const watchUser = get('users', w.authorId);
      const allowAdminTargets = w.kind === 'admin' || (w.kind === 'workspace' && Boolean(watchUser && !watchUser.disabled && admin(watchUser)));
      const evalResult = evaluateTargets(
        {
          jobIds: w.jobIds || [],
          pipelineIds: w.pipelineIds || [],
          workflowIds: w.workflowIds || [],
          subagentSessionIds: w.subagentSessionIds || [],
          actionIds: w.actionIds || [],
          releaseIds: w.releaseIds || []
        },
        {
          scopeProjectId: isProjectScopedKind(w.kind) && w.projectId !== GLOBAL_WORKSPACE_PROJECT_ID ? w.projectId : undefined,
          scopeKind: w.kind,
          allowAdminTargets,
          baselineJobIds: w.baselineJobIds || [],
          includeChildren: w.includeChildren !== false,
          waitMode: w.mode || 'all',
          waitOnApproval: true
        }
      );

      if (!evalResult.satisfied) continue;

      const claimed = transaction(() => {
        const current = get('agentWatches', w.id);
        if (!current || current.status !== 'watching') return { ok: false as const, reason: 'already_handled' };

        const user = get('users', current.authorId);
        if (!user || user.disabled) {
          put('agentWatches', { id: current.id, status: 'failed', error: 'User access revoked or disabled' });
          return { ok: false as const, reason: 'revoked' };
        }
        if (current.kind === 'admin') {
          if (!admin(user)) {
            put('agentWatches', { id: current.id, status: 'failed', error: 'Administrator access revoked' });
            return { ok: false as const, reason: 'revoked' };
          }
          const c = get('connections', current.connectionId);
          if (!c || c.status !== 'connected' || (c.ownerId !== current.authorId && !c.shared)) {
            put('agentWatches', { id: current.id, status: 'failed', error: 'Model provider connection unavailable' });
            return { ok: false as const, reason: 'revoked' };
          }
        } else if (current.kind === 'workspace') {
          try {
            workspaceAccess(current.authorId, current.deviceId, current.projectId, true);
          } catch (e: any) {
            put('agentWatches', { id: current.id, status: 'failed', error: e?.message || 'Workspace access revoked' });
            return { ok: false as const, reason: 'revoked' };
          }
          if (!usable(current.connectionId, current.authorId, current.projectId)) {
            put('agentWatches', { id: current.id, status: 'failed', error: 'Project model provider access revoked' });
            return { ok: false as const, reason: 'revoked' };
          }
        } else {
          try {
            projectAccess(current.authorId, current.projectId, true);
          } catch (e: any) {
            put('agentWatches', { id: current.id, status: 'failed', error: e?.message || 'Project access revoked' });
            return { ok: false as const, reason: 'revoked' };
          }
          if (!usable(current.connectionId, current.authorId, current.projectId)) {
            put('agentWatches', { id: current.id, status: 'failed', error: 'Project model provider access revoked' });
            return { ok: false as const, reason: 'revoked' };
          }
        }
        if (handler.isThreadBusy(current.threadId)) {
          return { ok: false as const, reason: 'busy' };
        }
        const updated = put('agentWatches', {
          id: current.id,
          status: 'triggered',
          triggeredAt: new Date().toISOString(),
          summary: { total: evalResult.totalTargets, settled: evalResult.settledCount }
        });
        return { ok: true as const, watch: updated };
      });

      if (!claimed.ok) continue;

      try {
        const promptText = formatWatchContinuationPrompt(claimed.watch, evalResult);
        handler.startResumedTurn(claimed.watch, promptText);
      } catch (err: any) {
        const msg = err?.message || String(err);
        if (msg.includes('Wait for this turn to finish') || msg.includes('already has an active turn') || msg.includes('executing or stopping')) {
          put('agentWatches', { id: claimed.watch.id, status: 'watching', triggeredAt: null, summary: null });
        } else {
          put('agentWatches', { id: claimed.watch.id, status: 'failed', error: redact(msg) });
        }
      }
    }
  } finally {
    processingWatches = false;
  }
}

export function watchAgentJobs(
  scope: AgentScope,
  rawArgs: unknown,
  selection: { connectionId: string; model: string; thinkingLevel?: string },
  guardFn: () => Row
) {
  const actor = guardFn();
  const args = watchJobsSchema.parse(rawArgs || {});

  if (args.action === 'list') {
    const watches = all('agentWatches').filter(w => w.kind === scope.kind && w.threadId === scope.threadId);
    return { ok: true, watches };
  }

  if (args.action === 'cancel') {
    if (!args.watchId) throw Error('watchId is required to cancel a watch');
    const w = get('agentWatches', args.watchId);
    if (!w || w.kind !== scope.kind || w.threadId !== scope.threadId) {
      throw Error('Watch not found for this conversation');
    }
    if (w.status !== 'watching') return { ok: true, watch: w };
    const updated = put('agentWatches', { id: w.id, status: 'cancelled', cancelledAt: new Date().toISOString() });
    return { ok: true, watch: updated };
  }

  if (!args.resumeMessage?.trim()) {
    throw Error('resumeMessage is required when creating a watch');
  }

  const runKind = scope.kind === 'admin' ? 'adminRuns' : scope.kind === 'workspace' ? 'workspaceTurns' : 'projectRuns';
  const currentRun = get(runKind, scope.runId);
  const watchDepth = Number(currentRun?.watchDepth || 0);
  if (watchDepth >= MAX_WATCH_DEPTH) {
    throw Error('Maximum automatic watch resumption depth reached for this conversation; send a user message to continue.');
  }

  const activeWatches = all('agentWatches').filter(w => w.kind === scope.kind && w.threadId === scope.threadId && w.status === 'watching');
  if (activeWatches.length >= MAX_WATCHES_PER_THREAD) {
    throw Error(`Too many active watches (${MAX_WATCHES_PER_THREAD}) on this conversation; cancel unused watches first.`);
  }

  if (scope.kind === 'admin') {
    const conn = get('connections', selection.connectionId);
    if (!conn || conn.status !== 'connected' || (conn.ownerId !== actor.id && !conn.shared)) {
      throw Error('Model provider connection is unavailable for watch resumption');
    }
  } else if (!usable(selection.connectionId, actor.id, scope.projectId)) {
    throw Error('Model provider connection is unavailable for watch resumption');
  }

  const { targets, hasExplicit } = resolveWatchTargets(scope, args);
  const totalTargets = targets.jobIds.length + targets.pipelineIds.length + targets.workflowIds.length + targets.subagentSessionIds.length + targets.actionIds.length + targets.releaseIds.length;
  const scopeProjectId = scopedProjectIdOf(scope);
  const allowAdminTargets = canUseAdminTargets(scope);

  if (totalTargets === 0) {
    const current = checkAgentJobs(scope, { scope: 'thread' });
    if (current.summary.total > 0 && !current.summary.hasActiveWork) {
      return { ok: true, alreadyDone: true, ...current };
    }
    throw Error('No active or specified jobs, pipelines, workflows, or subagents found to watch.');
  }

  const baselineJobIds = computeBaselineWorkflowJobs(targets.workflowIds, scopeProjectId);
  const immediate = evaluateTargets(targets, {
    scopeProjectId,
    scopeKind: scope.kind,
    allowAdminTargets,
    baselineJobIds,
    includeChildren: args.includeChildren,
    waitMode: args.mode,
    waitOnApproval: true
  });

  if (immediate.satisfied) {
    return { ok: true, alreadyDone: true, ...immediate };
  }

  const warnings: string[] = [];
  for (const wfId of targets.workflowIds) {
    const wf = get('workflows', wfId);
    if (wf && !wf.enabled) {
      warnings.push(`Workflow "${wf.name}" (${wf.id}) is currently disabled; watch will remain active until enabled and a run finishes.`);
    }
  }

  guardFn();
  activeKinds.add(scope.kind);
  ensureWatchListener();

  const watch = put('agentWatches', {
    kind: scope.kind,
    threadId: scope.threadId,
    runId: scope.runId,
    authorId: actor.id,
    ...(scope.kind === 'project' ? { projectId: scope.projectId, changeId: scope.changeId } : {}),
    ...(scope.kind === 'workspace' ? {
      projectId: scope.projectId,
      deviceId: scope.deviceId,
      allowEdits: currentRun?.allowEdits === true,
      allowCommands: currentRun?.allowCommands === true
    } : {}),
    connectionId: selection.connectionId,
    model: selection.model,
    thinkingLevel: selection.thinkingLevel || 'off',
    jobIds: targets.jobIds,
    pipelineIds: targets.pipelineIds,
    workflowIds: targets.workflowIds,
    subagentSessionIds: targets.subagentSessionIds,
    actionIds: targets.actionIds,
    releaseIds: targets.releaseIds,
    baselineJobIds,
    includeChildren: args.includeChildren,
    mode: args.mode,
    resumeMessage: args.resumeMessage,
    watchDepth,
    status: 'watching',
    hasExplicitTargets: hasExplicit
  });

  return {
    ok: true,
    watchId: watch.id,
    status: 'watching',
    mode: args.mode,
    includeChildren: args.includeChildren,
    watching: targets,
    awaitingApprovalJobIds: immediate.awaitingApprovalJobIds,
    ...(warnings.length ? { warnings } : {})
  };
}

export function createAgentJobTools(
  scope: AgentScope,
  selection: { connectionId: string; model: string; thinkingLevel?: string },
  guardFn: () => Row,
  wrapTool: ToolWrapper
) {
  const scopeLabel =
    scope.kind === 'admin'
      ? 'this assistant (or across the workspace)'
      : scope.kind === 'workspace'
        ? 'this project assistant session (or across this project)'
        : 'this project/change conversation (or across this project)';
  const isGlobalWs = isGlobalWorkspaceScope(scope);
  const canCrossProject = scope.kind === 'admin' || isGlobalWs;
  const scopeEnum =
    scope.kind === 'admin'
      ? Type.Union([Type.Literal('thread'), Type.Literal('run'), Type.Literal('all')])
      : isGlobalWs
        ? Type.Union([Type.Literal('thread'), Type.Literal('run'), Type.Literal('project'), Type.Literal('all')])
        : Type.Union([Type.Literal('thread'), Type.Literal('run'), Type.Literal('project')]);
  const allowAdminTargets = canUseAdminTargets(scope);

  return [
    wrapTool(
      'check_jobs',
      `Check on jobs, change pipelines, scheduled workflows, and subagents created by ${scopeLabel} so work can resume when background tasks finish.`,
      Type.Object({
        scope: Type.Optional(scopeEnum),
        jobIds: Type.Optional(Type.Array(Type.String())),
        ...(canCrossProject ? { projectId: Type.Optional(Type.String()) } : {}),
        status: Type.Optional(Type.Union(['all', 'active', 'done', 'attention', 'queued', 'running', 'awaiting_approval', 'completed', 'failed', 'blocked', 'interrupted', 'cancelled', 'idle'].map(v => Type.Literal(v)))),
        kind: Type.Optional(Type.String()),
        includeChildren: Type.Optional(Type.Boolean()),
        includeWorkflows: Type.Optional(Type.Boolean()),
        includeSubagents: Type.Optional(Type.Boolean()),
        limit: Type.Optional(Type.Number())
      }),
      a => checkAgentJobs(scope, a)
    ),
    wrapTool(
      'inspect_job',
      scope.kind === 'admin'
        ? 'Inspect a specific job in detail, including sanitized status/result/error, coalesced execution events, test checks, reviews, child jobs, pending approvals, and linked change/pipeline/workflow.'
        : 'Inspect a job and its execution events, checks, reviews, child jobs, and linked change/pipeline/workflow within this project only.',
      Type.Object({
        jobId: Type.String(),
        includeThinking: Type.Optional(Type.Boolean()),
        includeFullTools: Type.Optional(Type.Boolean()),
        includeLogs: Type.Optional(Type.Boolean()),
        afterSeq: Type.Optional(Type.Number()),
        limit: Type.Optional(Type.Number())
      }),
      a => inspectAgentJob(scope, a)
    ),
    wrapTool(
      'wait_for_jobs',
      allowAdminTargets
        ? 'Wait synchronously (up to timeoutSeconds, default 30, max 300) for specified jobs, pipelines, scheduled workflows, subagents, admin actions, or releases (or active work created by this conversation) to finish or need attention, so work can resume immediately in this turn.'
        : 'Wait synchronously (up to timeoutSeconds, default 30, max 300) for specified jobs, pipelines, scheduled workflows, or subagents (or active work created by this conversation) to finish or need attention, so work can resume immediately in this turn.',
      Type.Object({
        jobIds: Type.Optional(Type.Array(Type.String())),
        pipelineIds: Type.Optional(Type.Array(Type.String())),
        workflowIds: Type.Optional(Type.Array(Type.String())),
        subagentSessionIds: Type.Optional(Type.Array(Type.String())),
        ...(allowAdminTargets ? { actionIds: Type.Optional(Type.Array(Type.String())), releaseIds: Type.Optional(Type.Array(Type.String())) } : {}),
        includeChildren: Type.Optional(Type.Boolean()),
        waitFor: Type.Optional(Type.Union([Type.Literal('all'), Type.Literal('any')])),
        waitOnApproval: Type.Optional(Type.Boolean()),
        timeoutSeconds: Type.Optional(Type.Number())
      }),
      (a, signal) => waitForAgentWork(scope, a, guardFn, signal)
    ),
    wrapTool(
      'watch_jobs',
      allowAdminTargets
        ? 'Register, list, or cancel an automatic continuation watch that resumes this conversation when watched jobs, child jobs, pipelines, scheduled workflows, subagents, admin actions, or release builds finish. Use when background work takes longer than the current turn.'
        : 'Register, list, or cancel an automatic continuation watch that resumes this conversation when watched jobs, child jobs, pipelines, scheduled workflows, or subagents finish. Use when background work takes longer than the current turn.',
      Type.Object({
        action: Type.Optional(Type.Union([Type.Literal('watch'), Type.Literal('list'), Type.Literal('cancel')])),
        watchId: Type.Optional(Type.String()),
        jobIds: Type.Optional(Type.Array(Type.String())),
        pipelineIds: Type.Optional(Type.Array(Type.String())),
        workflowIds: Type.Optional(Type.Array(Type.String())),
        subagentSessionIds: Type.Optional(Type.Array(Type.String())),
        ...(allowAdminTargets ? { actionIds: Type.Optional(Type.Array(Type.String())), releaseIds: Type.Optional(Type.Array(Type.String())) } : {}),
        includeChildren: Type.Optional(Type.Boolean()),
        mode: Type.Optional(Type.Union([Type.Literal('all'), Type.Literal('any')])),
        resumeMessage: Type.Optional(Type.String())
      }),
      a => watchAgentJobs(scope, a, selection, guardFn)
    ),
    wrapTool(
      'resume_job',
      'Resume an interrupted, failed, blocked, cancelled, idle, or completed job, optionally with a follow-up prompt. Cannot bypass human approval on awaiting_approval jobs.',
      Type.Object({
        jobId: Type.String(),
        prompt: Type.Optional(Type.String()),
        thinkingLevel: Type.Optional(Type.Union(THINKING_LEVELS.map(v => Type.Literal(v))))
      }),
      a => resumeAgentJob(scope, a, guardFn)
    ),
    wrapTool(
      'resume_pipeline',
      'Resume a paused, blocked, finished, or ready change pipeline at a chosen stage (defaults to its current stage).',
      Type.Object({
        changeId: Type.String(),
        stage: Type.Optional(Type.Union(PIPELINE_STAGES.map(v => Type.Literal(v)))),
        prompt: Type.Optional(Type.String())
      }),
      a => resumeAgentPipeline(scope, a, guardFn)
    )
  ];
}

export function createCheckSubagentsTool(session: Row, wrapTool: ToolWrapper) {
  return wrapTool(
    'check_subagents',
    'Inspect child subagent sessions spawned by this session (or a specific session in this project), including their turns, deliverables, errors, and recent output. Non-blocking; child writers start only after your turn yields.',
    Type.Object({
      sessionId: Type.Optional(Type.String()),
      includeDescendants: Type.Optional(Type.Boolean())
    }),
    raw => {
      const a = z.object({ sessionId: z.string().min(1).optional(), includeDescendants: z.boolean().default(true) }).parse(raw || {});
      const scopedProject = session.projectId === GLOBAL_WORKSPACE_PROJECT_ID ? undefined : session.projectId;
      const seedIds = a.sessionId
        ? [(scopedProject ? assertInProject('workspaceSessions', a.sessionId, scopedProject) : (get('workspaceSessions', a.sessionId) ?? (() => { throw Error('Subagent session not found'); })())).id]
        : all('workspaceSessions').filter(s => (!scopedProject || s.projectId === scopedProject) && s.parentSessionId === session.id).map(s => s.id);
      const sessions = a.includeDescendants
        ? expandDescendantSessions(seedIds, scopedProject)
        : seedIds.map(id => get('workspaceSessions', id)!).filter(Boolean);
      const turns = all('workspaceTurns');
      const deliveries = all('workspaceDeliveries');
      const subagents = sessions.map(s => summarizeSubagentSession(s, turns, deliveries));
      const activeCount = subagents.filter(s => s.isActive).length;
      return {
        parentSessionId: session.id,
        summary: {
          total: subagents.length,
          active: activeCount,
          done: subagents.length - activeCount,
          allDone: subagents.length > 0 && activeCount === 0
        },
        subagents
      };
    }
  );
}

export function createWorkspaceJobTools(session: Row, wrapTool: ToolWrapper) {
  return [
    createCheckSubagentsTool(session, wrapTool),
    wrapTool(
      'check_jobs',
      'Read-only check on project jobs, pipelines, and scheduled workflows in this project, plus subagents spawned by this session.',
      Type.Object({
        jobIds: Type.Optional(Type.Array(Type.String())),
        status: Type.Optional(Type.Union(['all', 'active', 'done', 'attention', 'queued', 'running', 'awaiting_approval', 'completed', 'failed', 'blocked', 'interrupted', 'cancelled', 'idle'].map(v => Type.Literal(v)))),
        includeWorkflows: Type.Optional(Type.Boolean()),
        includeSubagents: Type.Optional(Type.Boolean())
      }),
      raw => {
        const a = z.object({
          jobIds: z.array(z.string().min(1)).max(100).optional(),
          status: z.enum(['all', 'active', 'done', 'attention', 'queued', 'running', 'awaiting_approval', 'completed', 'failed', 'blocked', 'interrupted', 'cancelled', 'idle']).default('all'),
          includeWorkflows: z.boolean().default(true),
          includeSubagents: z.boolean().default(true)
        }).parse(raw || {});
        const scopedProject = session.projectId === GLOBAL_WORKSPACE_PROJECT_ID ? undefined : session.projectId;
        const projectJobs = scopedProject ? all('jobs').filter(j => j.projectId === scopedProject) : all('jobs');
        let jobs = projectJobs;
        if (a.jobIds?.length) {
          const ids = a.jobIds.map(id => (scopedProject ? assertInProject('jobs', id, scopedProject) : (get('jobs', id) ?? (() => { throw Error(`Job "${id}" not found`); })())).id);
          jobs = expandDescendantJobs(ids, scopedProject);
        }
        if (a.status !== 'all') {
          jobs = jobs.filter(j => {
            if (a.status === 'active') return ACTIVE_JOB_STATUSES.has(j.status);
            if (a.status === 'done') return TERMINAL_JOB_STATUSES.has(j.status);
            if (a.status === 'attention') return ['awaiting_approval', 'blocked', 'failed', 'interrupted'].includes(j.status);
            return j.status === a.status;
          });
        }
        jobs.sort((x, y) => String(y.updated || y.created || '').localeCompare(String(x.updated || x.created || '')));
        const pipelines = scopedProject ? all('changePipelines').filter(p => p.projectId === scopedProject) : all('changePipelines');
        const workflows = a.includeWorkflows ? (scopedProject ? all('workflows').filter(w => w.projectId === scopedProject) : all('workflows')) : [];
        const childSeeds = all('workspaceSessions').filter(s => (!scopedProject || s.projectId === scopedProject) && s.parentSessionId === session.id).map(s => s.id);
        const subagentRows = a.includeSubagents ? expandDescendantSessions(childSeeds, scopedProject) : [];
        const turns = a.includeSubagents ? all('workspaceTurns') : [];
        const deliveries = a.includeSubagents ? all('workspaceDeliveries') : [];
        const subagents = subagentRows.map(s => summarizeSubagentSession(s, turns, deliveries));
        return {
          projectId: session.projectId,
          sessionId: session.id,
          summary: buildJobCounts(jobs, pipelines, subagents as Array<{ isActive: boolean }>, workflows, []),
          jobs: jobs.map(j => summarizeJobBriefForAgent(j, { scopeKind: 'project' })),
          pipelines: pipelines.map(p => summarizePipeline(p)),
          workflows: workflows.map(w => summarizeWorkflowForAgent(w, projectJobs)),
          subagents
        };
      }
    )
  ];
}
