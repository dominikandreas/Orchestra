import { existsSync } from 'node:fs';
import { Type } from 'typebox';
import { z } from 'zod';
import { all, get, put, audit, event, admin, canProject, canOperate, transaction, waitForStoreCondition, GLOBAL_WORKSPACE_PROJECT_ID, type Row } from './store.js';
import { summarizePipeline } from './protocol.js';
import { usable } from './providers.js';
import { jobActionRequiresAdmin, reactivateJobPipeline } from './job-action-policy.js';
import { PIPELINE_STAGES, THINKING_LEVELS } from '../shared/constants.js';
import { resumeChangePipeline } from './change-pipeline.js';
import {
  ACTIVE_JOB_STATUSES,
  TERMINAL_JOB_STATUSES,
  assertInProject,
  buildJobCounts,
  canUseAdminTargets,
  expandDescendantJobs,
  expandDescendantSessions,
  getScopedRecord,
  isGlobalWorkspaceScope,
  scopedProjectIdOf,
  summarizeJobBriefForAgent,
  summarizeSubagentSession,
  summarizeWorkflowForAgent,
  type AgentScope,
  type ToolWrapper
} from './agent-job-lineage.js';
import {
  checkAgentJobs,
  computeBaselineWorkflowJobs,
  evaluateTargets,
  inspectAgentJob,
  resolveWatchTargets,
  type EvaluationResult
} from './agent-job-targets.js';
import {
  watchAgentJobs
} from './agent-job-watches.js';

export {
  ACTIVE_JOB_STATUSES,
  TERMINAL_JOB_STATUSES,
  PIPELINE_SETTLED_STATUSES,
  SUBAGENT_ACTIVE_STATUSES,
  ACTION_SETTLED_STATUSES,
  RELEASE_SETTLED_STATUSES,
  type AgentScope,
  type WatchHandler
} from './agent-job-lineage.js';
export { checkAgentJobs, inspectAgentJob } from './agent-job-targets.js';
export {
  registerWatchHandler,
  setWatchKindActive,
  notifyWatchMonitor,
  processWatches,
  watchAgentJobs
} from './agent-job-watches.js';



const resumeJobSchema = z.object({
  jobId: z.string().min(1),
  prompt: z.string().max(20000).optional(),
  thinkingLevel: z.enum(THINKING_LEVELS).optional()
});

export function resumeAgentJob(scope: AgentScope, rawArgs: unknown, guardFn: () => Row) {
  const actor = guardFn();
  const args = resumeJobSchema.parse(rawArgs || {});
  const j = getScopedRecord('jobs', args.jobId, scope, 'Job not found');
  if (!admin(actor) && jobActionRequiresAdmin(j, actor)) {
    throw Error('Administrator access required for this job');
  }
  if ((j.deploymentId || !['review', 'test'].includes(j.kind)) && (j.worktreePruned || (j.path && !existsSync(j.path)))) throw Error('Task workspace directory is missing or was pruned. Fork this task to recreate it.');
  if (['running', 'queued'].includes(j.status)) throw Error('Job is already active');
  if (j.status === 'awaiting_approval') throw Error('Approve this job before it can run; resume cannot bypass approval');
  const repo = get('repos', j.repoId);
  if (!repo) throw Error('Repository not found');
  const targetConnId = j.connectionId || repo.connectionId;
  const targetModel = j.model || repo.model;
  const targetThinking = args.thinkingLevel || j.thinkingLevel || repo.thinkingLevel || 'off';
  const conn = targetConnId ? usable(targetConnId, actor.id, j.projectId) : undefined;
  if (j.kind !== 'test' && (!conn || !usable(targetConnId, j.authorId, j.projectId))) {
    throw Error('No connected model provider available to resume this job');
  }

  guardFn();
  const resumeText = args.prompt?.trim() || '';
  const updated = transaction(() => {
    const fresh = get('jobs', j.id);
    if (!fresh) throw Error('Job not found');
    const guardedActor = guardFn();
    const freshActor = get('users', guardedActor.id);
    const device = get('devices', scope.deviceId);
    const author = get('users', fresh.authorId);
    const freshRepo = get('repos', fresh.repoId);
    if (!freshActor || freshActor.id !== scope.userId || freshActor.disabled || !device || device.userId !== freshActor.id ||
        !fresh.projectId || !get('projects', fresh.projectId) || !canOperate(freshActor, fresh.projectId) ||
        !author || author.disabled || !canProject(author, fresh.projectId)) throw Error('Project access denied');
    if (scopedProjectIdOf(scope) && fresh.projectId !== scopedProjectIdOf(scope)) throw Error('Project resource access denied');
    // Inputs resolved before the lock must still describe the same execution.
    if (fresh.repoId !== j.repoId || fresh.projectId !== j.projectId || fresh.authorId !== j.authorId ||
        fresh.connectionId !== j.connectionId || fresh.model !== j.model || fresh.thinkingLevel !== j.thinkingLevel ||
        fresh.kind !== j.kind || fresh.path !== j.path || fresh.worktreePruned !== j.worktreePruned ||
        !freshRepo || freshRepo.projectId !== fresh.projectId || freshRepo.connectionId !== repo.connectionId ||
        freshRepo.model !== repo.model || freshRepo.thinkingLevel !== repo.thinkingLevel) throw Error('Job changed; retry the action');
    if ((fresh.deploymentId || !['review', 'test'].includes(fresh.kind)) &&
        (fresh.worktreePruned || (fresh.path && !existsSync(fresh.path)))) throw Error('Task workspace directory is missing or was pruned. Fork this task to recreate it.');
    if (!admin(freshActor) && jobActionRequiresAdmin(fresh, freshActor)) throw Error('Administrator access required for this job');
    const freshConnection = targetConnId ? usable(targetConnId, freshActor.id, fresh.projectId) : undefined;
    if (fresh.kind !== 'test' && (!freshConnection || !usable(targetConnId, fresh.authorId, fresh.projectId))) throw Error('No connected model provider available to resume this job');
    if (['running', 'queued'].includes(fresh.status)) throw Error('Job is already active');
    if (fresh.status === 'awaiting_approval') throw Error('Approve this job before it can run; resume cannot bypass approval');
    reactivateJobPipeline(fresh);
    if (resumeText) {
      event(j.id, 'user', { text: resumeText, mode: 'resume' });
    }
    audit(actor.id, 'job.resume', j.id);
    return put('jobs', {
      id: j.id,
      status: 'queued',
      error: null,
      finished: null,
      restartPending: false,
      restartDepth: 0,
      connectionId: targetConnId,
      provider: freshConnection?.provider || fresh.provider,
      model: targetModel,
      thinkingLevel: targetThinking,
      resumePrompt: resumeText || (j.sessionFile ? 'Continue the previous task. Inspect the current state before repeating actions.' : null)
    });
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
  const evalOpts = {
    scopeProjectId,
    scopeKind: scope.kind,
    allowAdminTargets,
    baselineJobIds,
    includeChildren: args.includeChildren,
    waitMode: args.waitFor,
    waitOnApproval: args.waitOnApproval
  };
  let lastEval: EvaluationResult | undefined;
  const satisfiedEval = await waitForStoreCondition<EvaluationResult>({
    kinds: ['jobs', 'changePipelines', 'workspaceSessions', 'workspaceTurns', 'adminActions', 'releases'],
    timeoutMs: args.timeoutSeconds * 1000,
    fallbackIntervalMs: 1000,
    signal,
    check: () => {
      guardFn();
      const res = evaluateTargets(targets, evalOpts);
      lastEval = res;
      return res.satisfied ? res : undefined;
    }
  });
  if (signal?.aborted) throw Error('Wait aborted');
  if (satisfiedEval) {
    return {
      timedOut: false,
      elapsedMs: Date.now() - start,
      ...satisfiedEval
    };
  }
  guardFn();
  const finalEval = lastEval ?? evaluateTargets(targets, evalOpts);
  if (finalEval.satisfied) {
    return {
      timedOut: false,
      elapsedMs: Date.now() - start,
      ...finalEval
    };
  }
  return {
    timedOut: true,
    elapsedMs: Date.now() - start,
    ...finalEval
  };
}

export function createAgentJobTools(
  scope: AgentScope,
  selection: { connectionId: string; model: string; thinkingLevel?: string },
  guardFn: () => Row,
  wrapTool: ToolWrapper
) {
  const isGlobalWs = isGlobalWorkspaceScope(scope);
  const scopeLabel = isGlobalWs
    ? 'this global workspace session (or across all projects)'
    : 'this project assistant session (or across this project)';
  const canCrossProject = isGlobalWs;
  const scopeEnum = isGlobalWs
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
      isGlobalWs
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
          jobs: jobs.map(j => summarizeJobBriefForAgent(j, { scopeKind: 'workspace' })),
          pipelines: pipelines.map(p => summarizePipeline(p)),
          workflows: workflows.map(w => summarizeWorkflowForAgent(w, projectJobs)),
          subagents
        };
      }
    )
  ];
}
