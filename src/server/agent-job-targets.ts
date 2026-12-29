import { z } from 'zod';
import { all, get, allEvents, storeRevision, eventsRevision, GLOBAL_WORKSPACE_PROJECT_ID, type Row } from './store.js';
import { summarizePipeline, summarizePipelineBrief, summarizeRelease } from './protocol.js';
import { compactActionRow, sortActiveFirstNewest, summarizeJobForAgent as summarizeJobContextForAgent } from './agent-context.js';
import {
  ACTIVE_JOB_STATUSES,
  ACTION_SETTLED_STATUSES,
  PIPELINE_SETTLED_STATUSES,
  RELEASE_SETTLED_STATUSES,
  SUBAGENT_ACTIVE_STATUSES,
  TERMINAL_JOB_STATUSES,
  buildJobCounts,
  canUseAdminTargets,
  collectLineage,
  expandDescendantJobs,
  expandDescendantSessions,
  getScopedRecord,
  isGlobalWorkspaceScope,
  pipelinesRelatedToJobs,
  resumeEligibility,
  scopedProjectIdOf,
  summarizeJobBriefForAgent,
  summarizeSubagentSession,
  summarizeWorkflowForAgent,
  truncateText,
  type AgentScope
} from './agent-job-lineage.js';

// Single-source check_jobs field blocks (Phase 3 M5b): the model-facing projection is
// derived via zodToTypeBox(buildCheckJobsSchema(canCrossProject)) in agent-jobs.ts; the
// runtime parse keeps the full shape (projectId/'all' scope are gated inside checkAgentJobs).
const checkHeadFields = {
  jobIds: z.array(z.string().min(1)).max(100).optional()
};
const checkProjectField = {
  projectId: z.string().min(1).optional()
};
const checkTailFields = {
  status: z.enum(['all', 'active', 'done', 'attention', 'queued', 'running', 'awaiting_approval', 'completed', 'failed', 'blocked', 'interrupted', 'cancelled', 'idle']).default('all'),
  kind: z.string().min(1).optional(),
  includeChildren: z.boolean().default(true),
  includeWorkflows: z.boolean().default(true),
  includeSubagents: z.boolean().default(true),
  limit: z.number().int().min(1).max(200).optional()
};

const checkJobsSchema = z.object({
  scope: z.enum(['thread', 'run', 'project', 'all']).optional(),
  ...checkHeadFields,
  ...checkProjectField,
  ...checkTailFields
});

export const buildCheckJobsSchema = (canCrossProject: boolean) =>
  canCrossProject
    ? checkJobsSchema
    : z.object({
        scope: z.enum(['thread', 'run', 'project']).optional(),
        ...checkHeadFields,
        ...checkTailFields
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
  const canCrossProject = isGlobalWorkspaceScope(scope);
  const defaultScope = !isGlobalWorkspaceScope(scope) ? 'project' : 'thread';
  let effectiveScope = args.scope || defaultScope;
  if (scopeProjectId && effectiveScope === 'all') effectiveScope = 'project';
  if (scopeProjectId && args.projectId && args.projectId !== scopeProjectId) {
    throw Error('Project resource access denied');
  }

  const lineage = collectLineage(scope, args.includeChildren, args.includeWorkflows);
  const explicitJobSet = new Set<string>();
  let explicitJobRows: Row[] = [];
  if (args.jobIds?.length) {
    const expanded = [];
    for (const id of args.jobIds) {
      const j = getScopedRecord('jobs', id, scope, `Job "${id}" not found`);
      expanded.push(j.id);
    }
    const items = args.includeChildren ? expandDescendantJobs(expanded, scopeProjectId) : expanded.map(id => get('jobs', id)!);
    for (const j of items) explicitJobSet.add(j.id);
    explicitJobRows = items;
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

  // Explicit jobIds: only pipelines associated with those jobs (and requested descendants).
  // Project/thread history is not pulled into rows, counts, or flags.
  const explicitPipelineIds = explicitJobSet.size > 0
    ? new Set(pipelinesRelatedToJobs(explicitJobRows, lineage.pipelines).map(p => p.id))
    : undefined;
  let selectedPipelines = lineage.pipelines.filter(p => {
    if (args.projectId && canCrossProject && p.projectId !== args.projectId) return false;
    if (explicitPipelineIds) return explicitPipelineIds.has(p.id);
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
  const workspaceChildIds = effectiveScope === 'thread'
    ? new Set(expandDescendantSessions([scope.threadId], scopeProjectId).filter(s => s.id !== scope.threadId).map(s => s.id))
    : undefined;
  let selectedSubagents = args.includeSubagents && (effectiveScope === 'project' || effectiveScope === 'all' || (canCrossProject && Boolean(args.projectId)) || effectiveScope === 'thread')
    ? lineage.sessions
        .filter(s => {
          if (args.projectId && canCrossProject && s.projectId !== args.projectId) return false;
          if (s.id === scope.threadId) return false;
          if (workspaceChildIds) return workspaceChildIds.has(s.id);
          return true;
        })
        .map(s => summarizeSubagentSession(s, allTurns, allDeliveries))
        .sort((a, b) => (b.isActive ? 1 : 0) - (a.isActive ? 1 : 0) || String(b.updated || b.created || '').localeCompare(String(a.updated || a.created || '')))
    : [];

  const rawThreadActions = allowAdminTargets
    ? sortActiveFirstNewest(
        all('adminActions').filter(a => a.workspaceSessionId === scope.threadId),
        ['awaiting_approval', 'running']
      )
    : [];

  const scopedReleases = allowAdminTargets
    ? all('releases')
        .filter(r => (effectiveScope === 'project' || effectiveScope === 'all') ? true : effectiveScope === 'run' ? r.workspaceTurnId === scope.runId : r.workspaceSessionId === scope.threadId)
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
    pipelines: boundedPipelines.map(p => summarizePipelineBrief(p)),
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

export const inspectJobSchema = z.object({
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
  const { canResume, resumeHint } = resumeEligibility(job, allowAdminTargets);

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

export type WatchTargets = {
  jobIds: string[];
  pipelineIds: string[];
  externalOperationIds?: string[];
  workflowIds: string[];
  subagentSessionIds: string[];
  actionIds: string[];
  releaseIds: string[];
};

export type EvaluationResult = {
  satisfied: boolean;
  needsApproval: boolean;
  allDone: boolean;
  totalTargets: number;
  settledCount: number;
  pendingCount: number;
  awaitingApprovalJobIds: string[];
  items: Array<{
    targetType: 'job' | 'pipeline' | 'workflow' | 'subagent' | 'action' | 'release' | 'externalOperation';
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

type EvaluateTargetsOptions = {
  scopeProjectId?: string;
  scopeKind: 'project' | 'workspace';
  allowAdminTargets?: boolean;
  baselineJobIds?: string[];
  includeChildren?: boolean;
  waitMode?: 'all' | 'any';
  waitOnApproval?: boolean;
};

// Deterministic serialization: object keys sorted, arrays keep order, so the
// same logical inputs always produce the same cache key.
function stableStringify(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.keys(value as Record<string, unknown>).sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`);
  return `{${entries.join(',')}}`;
}

// Memoization for the polling hot path (waitForAgentWork re-evaluates every
// second; processWatches re-evaluates per pass). The evaluation is a pure
// function of the record store plus the events table: storeRevision() advances
// on every committed non-ephemeral record change (and on external commits via
// data_version), and eventsRevision() covers allEvents() reads that do not
// bump the record revision. Callers treat results as read-only (they spread or
// map them), so a shared cached object is safe. Bounded LRU: evicting the
// oldest entry keeps memory flat when keys churn.
const EVALUATION_CACHE_LIMIT = 32;
const evaluationCache = new Map<string, EvaluationResult>();

export function evaluateTargets(targets: WatchTargets, options: EvaluateTargetsOptions): EvaluationResult {
  const key = `${storeRevision()}:${eventsRevision()}|${stableStringify(targets)}|${stableStringify(options)}`;
  const cached = evaluationCache.get(key);
  if (cached) {
    // Refresh recency.
    evaluationCache.delete(key);
    evaluationCache.set(key, cached);
    return cached;
  }
  const result = computeEvaluation(targets, options);
  if (evaluationCache.size >= EVALUATION_CACHE_LIMIT) {
    const oldest = evaluationCache.keys().next().value;
    if (oldest !== undefined) evaluationCache.delete(oldest);
  }
  evaluationCache.set(key, result);
  return result;
}

function computeEvaluation(
  targets: WatchTargets,
  options: EvaluateTargetsOptions
): EvaluationResult {
  const includeChildren = options.includeChildren !== false;
  const waitMode = options.waitMode || 'all';
  const waitOnApproval = options.waitOnApproval === true;
  const allowAdminTargets = Boolean(options.allowAdminTargets);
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

  for (const id of targets.externalOperationIds || []) {
    const op = get('externalOperations', id);
    if (!op || (options.scopeProjectId && op.projectId !== options.scopeProjectId)) {
      items.push({ targetType: 'externalOperation', id, title: id, status: 'missing', settled: true });
      continue;
    }
    const settled = [
      'succeeded',
      'failed',
      'timed_out',
      'cancelled',
      'rejected',
      'interrupted',
      'awaiting_approval'
    ].includes(op.status);
    items.push({
      targetType: 'externalOperation',
      id,
      title: 'External ' + op.operation,
      status: op.status,
      settled,
      needsApproval: op.status === 'awaiting_approval'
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
    pipelines: pipelineRows.map(p => summarizePipelineBrief(p)),
    workflows: workflowRows.map(w => summarizeWorkflowForAgent(w, allJobs)),
    subagents: subagentRows,
    actions: actionRows,
    releases: releaseRows
  };
}

export function resolveWatchTargets(
  scope: AgentScope,
  input: {
    jobIds?: string[];
    pipelineIds?: string[];
    externalOperationIds?: string[];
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
    if (!a || (scope.projectId !== GLOBAL_WORKSPACE_PROJECT_ID && a.workspaceSessionId !== scope.threadId && a.projectId !== scope.projectId)) {
      throw Error(`Admin action "${id}" not found`);
    }
    actionIds.push(a.id);
  }
  for (const id of input.releaseIds || []) {
    if (!allowAdminTargets) throw Error('Releases are not available to project agents');
    if (scope.projectId !== GLOBAL_WORKSPACE_PROJECT_ID && !all('repos').some(r => r.projectId === scope.projectId && r.self)) {
      throw Error('Releases are only available inside the self-repository project');
    }
    const r = get('releases', id);
    if (!r) throw Error(`Release "${id}" not found`);
    releaseIds.push(r.id);
  }

  const externalOperationIds = (input.externalOperationIds || []).map(id =>
    getScopedRecord('externalOperations', id, scope, 'External operation not found').id);
  const hasExplicit = externalOperationIds.length + jobIds.length + pipelineIds.length + workflowIds.length + subagentSessionIds.length + actionIds.length + releaseIds.length > 0;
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
    const turns = all('workspaceTurns');
    for (const s of lineage.sessions) {
      if (s.parentSessionId !== scope.threadId) continue;
      const isActive = SUBAGENT_ACTIVE_STATUSES.has(s.status) || turns.some(t => t.sessionId === s.id && SUBAGENT_ACTIVE_STATUSES.has(t.status));
      if (isActive) subagentSessionIds.push(s.id);
    }
    if (allowAdminTargets) {
      for (const a of all('adminActions')) {
        const owned = a.workspaceSessionId === scope.threadId;
        if (owned && !ACTION_SETTLED_STATUSES.has(a.status)) actionIds.push(a.id);
      }
      for (const r of all('releases')) {
        const owned = r.workspaceSessionId === scope.threadId;
        if (owned && !RELEASE_SETTLED_STATUSES.has(r.status)) releaseIds.push(r.id);
      }
    }
  }

  return {
    targets: {
      jobIds: [...new Set(jobIds)],
      pipelineIds: [...new Set(pipelineIds)],
      externalOperationIds: [...new Set(externalOperationIds)],
      workflowIds: [...new Set(workflowIds)],
      subagentSessionIds: [...new Set(subagentSessionIds)],
      actionIds: [...new Set(actionIds)],
      releaseIds: [...new Set(releaseIds)]
    },
    hasExplicit
  };
}

export function computeBaselineWorkflowJobs(workflowIds: string[], scopeProjectId?: string): string[] {
  if (!workflowIds.length) return [];
  const wfSet = new Set(workflowIds);
  return all('jobs')
    .filter(j => (!scopeProjectId || j.projectId === scopeProjectId) && j.workflowId && wfSet.has(j.workflowId) && TERMINAL_JOB_STATUSES.has(j.status))
    .map(j => j.id);
}
