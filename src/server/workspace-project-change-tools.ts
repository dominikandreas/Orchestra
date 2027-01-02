import { jobActionRequiresAdmin } from './job-action-policy.js';
import { prepareRoutingPlan, workerCatalog, workerChoiceSchema, workerRole, workerSettings } from './worker-routing.js';
import { Type } from 'typebox';
import { z } from 'zod';
import { put, admin, audit, type Row } from './store.js';
import { summarizeJob } from './protocol.js';
import { createChange, refreshChange, mergeChange } from './git.js';
import { enqueue, signalJob } from './jobs.js';
import { planProjectChange } from './planned-change.js';
import { startChangePipeline, stopChangePipeline } from './change-pipeline.js';
import { registerSelf } from './self.js';
import { usable } from './providers.js';
import { createAgentJobTools } from './agent-jobs.js';
import { deleteChangeCascade } from './cleanup.js';
import {
  PIPELINE_MODES,
  PIPELINE_STAGES,
  THINKING_LEVELS,
  type ProjectToolRuntime
} from './workspace-project-tool-helpers.js';
import { workerEfforts } from '../shared/worker-models.js';
import { MAX_CHANGE_DESCRIPTION_CHARS } from '../shared/constants.js';
import { zodToTypeBox } from '../shared/tool-schema.js';

export const startJobSchema = z.strictObject({
  repoId: z.string().optional(), changeId: z.string().optional(), self: z.boolean().optional(),
  agentId: z.string().optional(), title: z.string().optional(), prompt: z.string().optional(),
  kind: z.enum(['implement', 'review', 'address', 'conflict', 'test', 'coverage', 'improve', 'adapt']),
  initialStage: z.enum(PIPELINE_STAGES).optional(), standalone: z.boolean().optional(),
  reviewAfter: z.boolean().optional(), autonomy: z.enum(['approve', 'prepare', 'auto']).optional(),
  thinkingLevel: z.enum(THINKING_LEVELS).optional()
});

const autoStartJobSchema = startJobSchema.extend({
  worker: workerChoiceSchema.optional(),
  reviewWorker: workerChoiceSchema.optional(),
});

function toolStagesSchema<const T extends readonly string[]>(efforts: T) {
  const stage = z.object({
    connectionId: z.string().min(1).max(200).optional(),
    model: z.string().min(1).max(200).optional(),
    thinkingLevel: z.enum(efforts).optional(),
  }).optional();
  return z.object({
    research: stage,
    design: stage,
    implement: stage,
    test: stage,
    review: stage,
    address: stage,
  }).optional();
}
const inheritStages = toolStagesSchema(THINKING_LEVELS);
const workerStages = toolStagesSchema(workerEfforts);

function assertStageConnectionsUsable(
  stages: Record<string, { connectionId?: string; model?: string } | undefined> | undefined,
  user: Row,
  projectId: string,
): void {
  if (!stages) return;
  for (const [stage, entry] of Object.entries(stages)) {
    if (!entry) continue;
    if (Boolean(entry.connectionId) !== Boolean(entry.model)) {
      throw Error('Stage ' + stage + ': set both connection and model, or inherit both');
    }
    const connectionId = entry.connectionId;
    if (connectionId && !usable(connectionId, user.id, projectId)) {
      throw Error('Stage ' + stage + ' model provider connection is unavailable for pipeline execution');
    }
  }
}

export const planChangeSchema = z.object({
  repoId: z.string().optional(),
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(MAX_CHANGE_DESCRIPTION_CHARS).optional(),
  target: z.string().trim().min(1).max(200).optional(),
  baseChangeId: z.string().trim().min(1).max(200).optional(),
  stackOnto: z.string().trim().min(1).max(200).optional(),
  connectionId: z.string().trim().min(1).max(200).optional(),
  model: z.string().trim().min(1).max(200).optional(),
  startPipeline: z.boolean().default(true),
  mode: z.enum(PIPELINE_MODES).optional(),
  initialStage: z.enum(PIPELINE_STAGES).optional(),
  autonomy: z.enum(['approve', 'prepare', 'auto']).optional(),
  thinkingLevel: z.enum(THINKING_LEVELS).optional(),
  maxStages: z.number().int().min(2).max(40).optional(),
  maxRepairCycles: z.number().int().min(0).max(40).optional(),
  stages: inheritStages
});

export const startChangePipelineSchema = z.object({
  changeId: z.string().optional(),
  mode: z.enum(PIPELINE_MODES).optional(),
  initialStage: z.enum(PIPELINE_STAGES).optional(),
  prompt: z.string().optional(),
  connectionId: z.string().trim().min(1).max(200).optional(),
  model: z.string().trim().min(1).max(200).optional(),
  autonomy: z.enum(['approve', 'prepare', 'auto']).optional(),
  thinkingLevel: z.enum(THINKING_LEVELS).optional(),
  maxStages: z.number().int().min(2).max(40).optional(),
  maxRepairCycles: z.number().int().min(0).max(40).optional(),
  stages: inheritStages
});

export function createProjectChangeTools(rt: ProjectToolRuntime) {
  const {
    turn,
    session,
    selection,
    guardFn,
    wrapTool,
    initialIsAdmin,
    isGlobal,
    assertNonSelfOrAdmin,
    resolveProjectRepo,
    resolveScopedChange,
    resolveScopedRepo,
    resolveScopedJob
  } = rt;
  const lineage = {
    workspaceSessionId: session.id,
    workspaceTurnId: turn.id,
    ...(session.conversationScope
      ? {
          projectThreadId: session.id,
          parentProjectThreadId: session.id,
          parentThreadId: session.id,
          parentRunId: turn.id,
          projectRunId: turn.id
        }
      : {})
  };

  const auto = workerSettings(session.id).mode === 'auto';
  const planSchema = auto ? planChangeSchema.extend({ stages: workerStages }) : planChangeSchema;
  const pipelineSchema = auto ? startChangePipelineSchema.extend({ stages: workerStages }) : startChangePipelineSchema;
  const autoHelp = auto ? ' Auto Worker models: use list_worker_models for eligible pairs. Only per-stage choices are used; omit them for role-based routing. Saved user pins take priority.' : '';

  return [
    ...(auto ? [wrapTool(
      'list_worker_models',
      'List the Auto worker pool, role pins, and eligible connection/model pairs and reasoning efforts for the target repository. Does not change the architect model.',
      Type.Object({repoId:Type.Optional(Type.String())}),
      async (a) => {
        const {user} = guardFn();
        const repo = resolveProjectRepo(a.repoId);
        assertNonSelfOrAdmin(repo, 'jobs', user);
        const plan = await prepareRoutingPlan(session.id, repo, user.id);
        if (!plan) return {mode:'inherit'};
        const connections = await workerCatalog(user.id, [repo.projectId], plan.allowedConnectionIds);
        guardFn();
        return {mode:'auto', preset:plan.preset, pins:plan.pins, connections};
      }
    )] : []),
    wrapTool(
      'plan_change',
      'Create a named, reviewable change request before delegating implementation and start its multi-stage subagent workflow (default adaptive research -> implement -> review -> test -> address). Triage: when the root cause file:lines and a small fix scope are already known, set initialStage="implement" (mode="fixed" for simple fixes) and include call sites plus acceptance criteria in the description so implementation can start immediately; otherwise omit initialStage and mode for backend auto (adaptive research). Mode "fixed" runs design -> implement -> review -> test automatically, mode "adaptive" lets each stage agent pick the next stage. Target defaults to repo.base/main (a branch name, never a revision expression); pass baseChangeId (alias stackOnto) to stack onto an open change of the same repository, using the parent change source branch as target (baseChangeId/stackOnto and target are mutually exclusive). When an open change already covers the same area (see project_state), continue it with start_job(changeId) instead of opening a parallel change. Pipeline-wide connectionId/model/thinkingLevel plus per-stage stages overrides (e.g. stages:{research:{connectionId,model,thinkingLevel}, implement:{...}}), autonomy approve/prepare/auto, maxStages 2-40 and maxRepairCycles 0-40 are all settable and validated (per-stage connectionId entries are pre-validated with the same availability check as the pipeline-wide connection). Defaults repoId to the mapped/only project repository.' + autoHelp,
      zodToTypeBox(planSchema),
      async (a) => {
        const { user } = guardFn();
        const repo = resolveProjectRepo(a.repoId);
        assertNonSelfOrAdmin(repo, 'changes', user);
        const payload = planSchema.parse(a || {});
        if (payload.baseChangeId && payload.stackOnto && payload.baseChangeId !== payload.stackOnto) throw Error("Specify either baseChangeId or stackOnto, not both");
        if ((payload.baseChangeId ?? payload.stackOnto) && payload.target !== undefined) throw Error("Specify either target or baseChangeId/stackOnto, not both");
        const stackOntoId = payload.baseChangeId ?? payload.stackOnto;
        const pipelineConnectionId = payload.connectionId ?? selection.connectionId;
        const pipelineModel = payload.model ?? selection.model;

        const workerPlan = payload.startPipeline ? await prepareRoutingPlan(session.id, repo, user.id, payload.stages) : undefined;
        guardFn();
        if (payload.startPipeline && !workerPlan && (!pipelineConnectionId || !usable(pipelineConnectionId, user.id, repo.projectId))) {
          throw Error('Selected model provider connection is unavailable for pipeline execution');
        }
        if (payload.startPipeline && !workerPlan) assertStageConnectionsUsable(payload.stages, user, repo.projectId);
        const change = await planProjectChange(
          repo.projectId,
          {
            repoId: repo.id,
            title: payload.title,
            ...(payload.description ? { description: payload.description } : {}),
            ...(payload.target ? { target: payload.target } : {}),
            ...(stackOntoId ? { baseChangeId: stackOntoId } : {}),
            ...(pipelineConnectionId ? { connectionId: pipelineConnectionId } : {}),
            ...(pipelineModel ? { model: pipelineModel } : {}),
            thinkingLevel: payload.thinkingLevel || selection.thinkingLevel || repo.thinkingLevel || 'off',
            startPipeline: payload.startPipeline,
            ...(payload.mode ? { mode: payload.mode } : {}),
            ...(payload.initialStage ? { initialStage: payload.initialStage } : {}),
            ...(payload.autonomy ? { autonomy: payload.autonomy } : {}),
            ...(payload.maxStages !== undefined ? { maxStages: payload.maxStages } : {}),
            ...(payload.maxRepairCycles !== undefined ? { maxRepairCycles: payload.maxRepairCycles } : {}),
            ...(payload.stages ? { stages: payload.stages } : {})
          },
          user,
          () => {
            guardFn();
          },
          { ...lineage, workerPlan }
        );
        return {
          ...change,
          pipeline: change.pipeline
            ? {
                id: change.pipeline.id,
                status: change.pipeline.status,
                stage: change.pipeline.stage,
                mode: change.pipeline.mode
              }
            : null
        };
      }
    ),
    wrapTool(
      'start_change_pipeline',
      'Start a bounded subagent pipeline (research/design -> implement -> review -> test -> address) for an existing open project change. Omit mode/initialStage for backend auto (fixed starts at design, adaptive at research); fixed runs design -> implement -> review -> test automatically while adaptive lets each stage agent pick the next stage. Accepts the same pipeline-wide connectionId/model/thinkingLevel, per-stage stages overrides (per-stage connectionId entries are pre-validated with the same availability check as the pipeline-wide connection), autonomy approve/prepare/auto, maxStages 2-40 and maxRepairCycles 0-40 controls as plan_change.' + autoHelp,
      zodToTypeBox(pipelineSchema),
      async (raw) => {
        const { user } = guardFn();
        const a = pipelineSchema.parse(raw || {});
        const targetChangeId = a.changeId || session.changeId;
        if (!targetChangeId) throw Error('changeId is required');
        const change = resolveScopedChange(targetChangeId);
        const repo = resolveScopedRepo(change.repoId);
        assertNonSelfOrAdmin(repo, 'pipelines', user);
        const workerPlan = await prepareRoutingPlan(session.id, repo, user.id, a.stages);
        guardFn();
        if (!workerPlan) assertStageConnectionsUsable(a.stages, user, repo.projectId);
        const saved = startChangePipeline(
          change.id,
          {
            ...(a.mode ? { mode: a.mode } : {}),
            ...(a.initialStage ? { initialStage: a.initialStage } : {}),
            ...(a.prompt ? { prompt: a.prompt } : {}),
            ...((a.connectionId ?? selection.connectionId) ? { connectionId: (a.connectionId ?? selection.connectionId)! } : {}),
            ...((a.model ?? selection.model) ? { model: (a.model ?? selection.model)! } : {}),
            ...(a.autonomy ? { autonomy: a.autonomy } : {}),
            ...(a.maxStages !== undefined ? { maxStages: a.maxStages } : {}),
            ...(a.maxRepairCycles !== undefined ? { maxRepairCycles: a.maxRepairCycles } : {}),
            ...(a.stages ? { stages: a.stages } : {}),
            thinkingLevel: a.thinkingLevel || selection.thinkingLevel || repo.thinkingLevel || 'off'
          },
          user,
          { ...lineage, workerPlan }
        );
        return { id: saved.id, changeId: saved.changeId, status: saved.status, stage: saved.stage, mode: saved.mode };
      }
    ),
    wrapTool(
      'stop_change_pipeline',
      'Stop an active project change pipeline and cancel its current subagent task.',
      Type.Object({ changeId: Type.String() }),
      (a) => {
        resolveScopedChange(a.changeId);
        return stopChangePipeline(a.changeId, guardFn().user);
      }
    ),
    wrapTool(
      'start_job',
      'Delegate implementation, independent review, addressing fixes, conflict resolution, or testing to an isolated subagent job (recommended over direct edits). Defaults repoId to the mapped/only project repository. Use reviewAfter=true on implementation jobs when not using plan_change.' + (auto ? ' In Auto, optionally supply worker for the selected stage/job and reviewWorker for reviewAfter on non-self repositories: each is {connectionId, model, thinkingLevel?}. Use list_worker_models for eligible pairs. Saved pins take priority.' : ''),
      zodToTypeBox(auto ? autoStartJobSchema : startJobSchema),
      async (args) => {
        const a: z.infer<typeof autoStartJobSchema> = (auto ? autoStartJobSchema : startJobSchema).parse(args);
        const { user } = guardFn();
        const effectiveChangeId = a.changeId || session.changeId;
        const scopedChange = effectiveChangeId ? resolveScopedChange(effectiveChangeId) : undefined;
        let repo: Row;
        if (a.self) {
          if (!admin(user)) {
            throw Error('Administrator access required for Orchestra self-repository jobs');
          }
          repo = await registerSelf();
          guardFn();
          if (!isGlobal && repo.projectId !== session.projectId) {
            throw Error('Orchestra self-repository is not part of this project');
          }
        } else {
          repo = resolveProjectRepo(a.repoId || scopedChange?.repoId);
        }
        if (scopedChange && scopedChange.repoId !== repo.id) {
          throw Error('Change belongs to another repository');
        }
        if (repo.self) {
          assertNonSelfOrAdmin(repo, 'jobs', user);
          if (a.reviewWorker) throw Error('reviewWorker is not supported on self-repository jobs. For tracked self-repository reviews, use stages.review in plan_change or start_change_pipeline.');
          const standaloneReadOnly = a.standalone === true || (!a.initialStage && ['review', 'test'].includes(a.kind));
          if (standaloneReadOnly) {
            if (!['review', 'test'].includes(a.kind)) {
              throw Error('Only read-only review or test jobs can run standalone on Orchestra; code changes must use the tracked adaptive pipeline.');
            }
            const workerPlan = await prepareRoutingPlan(session.id, repo, user.id, { job: a.worker });
            guardFn();
            const job = enqueue(
              {
                repoId: repo.id,
                changeId: effectiveChangeId,
                title: a.title,
                prompt: a.prompt,
                kind: a.kind,
                autonomy: 'prepare',
                connectionId: selection.connectionId || undefined,
                model: selection.model || undefined,
                thinkingLevel: a.thinkingLevel || selection.thinkingLevel || repo.thinkingLevel || 'off',
                ...lineage,
                reviewAfter: false
              },
              user,
              workerPlan ? {plan:workerPlan,role:workerRole(a.kind),choiceKey:'job'} : undefined
            );
            return summarizeJob(job);
          }
          const initialStage = a.initialStage || (effectiveChangeId && a.kind === 'address' ? 'address' : 'research');
          const workerPlan = await prepareRoutingPlan(session.id, repo, user.id, { [initialStage]: a.worker });
          guardFn();
          const settings = {
            mode: 'adaptive' as const,
            initialStage,
            ...(selection.connectionId ? { connectionId: selection.connectionId } : {}),
            ...(selection.model ? { model: selection.model } : {}),
            thinkingLevel: a.thinkingLevel || selection.thinkingLevel || repo.thinkingLevel || 'off',
            ...(a.prompt ? { prompt: a.prompt } : {})
          };
          if (effectiveChangeId) {
            const saved = startChangePipeline(effectiveChangeId, settings, user, { ...lineage, workerPlan });
            return { id: saved.id, changeId: saved.changeId, status: saved.status, stage: saved.stage, mode: saved.mode };
          }
          const planned = await planProjectChange(
            repo.projectId,
            {
              repoId: repo.id,
              title: a.title || 'Improve Orchestra',
              ...(a.prompt ? { description: a.prompt } : {}),
              mode: 'adaptive',
              initialStage,
              ...(selection.connectionId ? { connectionId: selection.connectionId } : {}),
              ...(selection.model ? { model: selection.model } : {}),
              thinkingLevel: settings.thinkingLevel
            },
            user,
            () => {
              guardFn();
            },
            { ...lineage, workerPlan }
          );
          if (planned.pipeline) {
            return {
              ...planned,
              pipeline: {
                id: planned.pipeline.id,
                status: planned.pipeline.status,
                stage: planned.pipeline.stage,
                mode: planned.pipeline.mode
              }
            };
          }
          return { ...planned, pipeline: null };
        }
        if (a.reviewWorker && !a.reviewAfter) throw Error('reviewWorker requires reviewAfter.');
        const workerPlan = await prepareRoutingPlan(session.id, repo, user.id, { job: a.worker, reviewAfter: a.reviewWorker });
        const freshUser = guardFn().user;
        const job = enqueue(
          {
            agentId: a.agentId, title: a.title, prompt: a.prompt, kind: a.kind,
            autonomy: a.autonomy,
            changeId: effectiveChangeId,
            repoId: repo.id,
            ...(selection.connectionId ? { connectionId: selection.connectionId } : {}),
            ...(selection.model ? { model: selection.model } : {}),
            thinkingLevel: a.thinkingLevel || selection.thinkingLevel || repo.thinkingLevel || 'off',
            ...lineage,
            reviewAfter: a.reviewAfter === true
          },
          freshUser,
          workerPlan ? {plan:workerPlan,role:workerRole(a.kind),choiceKey:'job'} : undefined
        );
        return summarizeJob(job);
      }
    ),
    wrapTool(
      'steer_job',
      'Steer, follow up, or cancel a job.',
      Type.Object({
        jobId: Type.String(),
        action: Type.Union(['steer', 'followup', 'cancel'].map((v) => Type.Literal(v))),
        text: Type.Optional(Type.String())
      }),
      (a) => {
        const job = resolveScopedJob(a.jobId);
        const { user } = guardFn();
        if (!admin(user) && jobActionRequiresAdmin(job, user)) throw Error('Administrator access required for this job');
        if (!['steer', 'followup', 'cancel'].includes(a.action)) throw Error('Invalid job action');
        if (a.action !== 'cancel' && !a.text?.trim()) throw Error('A steering message is required');
        signalJob(a.jobId, a.action, a.text);
        return { ok: true, jobId: a.jobId };
      }
    ),
    ...createAgentJobTools(
      {
        kind: 'workspace',
        projectId: session.projectId,
        threadId: session.id,
        runId: turn.id,
        userId: turn.authorId,
        deviceId: turn.deviceId,
        changeId: session.changeId,
        isAdmin: initialIsAdmin && !rt.projectBound
      },
      selection,
      () => guardFn().user,
      wrapTool
    ),
    wrapTool(
      'create_change',
      'Create an open change request from an existing source branch to a target branch in a project repository.',
      Type.Object({
        repoId: Type.Optional(Type.String()),
        source: Type.String(),
        target: Type.Optional(Type.String()),
        title: Type.String()
      }),
      async (a) => {
        const { user } = guardFn();
        const repo = resolveProjectRepo(a.repoId);
        assertNonSelfOrAdmin(repo, 'changes', user);
        const target = a.target?.trim() || repo.base || 'main';
        const c = await createChange(repo, a.source.trim(), target, a.title.trim(), user.id);
        audit(user.id, 'change.create', c.id);
        return c;
      }
    ),
    wrapTool(
      'refresh_change',
      'Refresh a change request revisions (sourceSha, targetSha, merge conflict status) against Git before reviewing, testing, or merging.',
      Type.Object({ changeId: Type.String() }),
      async (a) => {
        const c = resolveScopedChange(a.changeId);
        return await refreshChange(c);
      }
    ),
    wrapTool(
      'merge_change',
      'Merge an open change request into its target branch. Normal merges strictly enforce configured repository test and review gates. Only administrators may pass force=true with an explicit reason.',
      Type.Object({
        changeId: Type.String(),
        sourceSha: Type.Optional(Type.String()),
        targetSha: Type.Optional(Type.String()),
        force: Type.Optional(Type.Boolean()),
        reason: Type.Optional(Type.String())
      }),
      async (a) => {
        const { user } = guardFn();
        const c = resolveScopedChange(a.changeId);
        const repo = resolveScopedRepo(c.repoId);
        assertNonSelfOrAdmin(repo, 'merges', user);
        if (a.force) {
          if (!admin(user)) throw Error('Only administrators can force-merge a change');
          if (!a.reason?.trim()) throw Error('Force merge requires a reason');
        }
        const opts =
          a.sourceSha || a.targetSha || a.force
            ? {
                sourceSha: a.sourceSha || c.sourceSha,
                targetSha: a.targetSha || c.targetSha,
                ...(a.force ? { force: { actorId: user.id, reason: a.reason.trim() } } : {})
              }
            : undefined;
        const merged = await mergeChange(c.id, opts);
        audit(user.id, 'change.merge', merged.id);
        return {
          id: merged.id,
          repoId: merged.repoId,
          projectId: merged.projectId,
          title: merged.title,
          status: merged.status,
          source: merged.source,
          target: merged.target,
          sourceSha: merged.sourceSha,
          targetSha: merged.targetSha,
          mergedSha: merged.mergedSha
        };
      }
    ),
    wrapTool(
      'close_change',
      'Decline or close an open change request without merging.',
      Type.Object({
        changeId: Type.String(),
        reason: Type.Optional(Type.String())
      }),
      (a) => {
        const { user } = guardFn();
        const c = resolveScopedChange(a.changeId);
        const repo = resolveScopedRepo(c.repoId);
        assertNonSelfOrAdmin(repo, 'changes', user);
        if (c.status !== 'open') throw Error('Only open change requests can be closed');
        const updated = put('changes', {
          id: c.id,
          status: 'closed',
          closedBy: user.id,
          closedAt: new Date().toISOString(),
          ...(a.reason?.trim() ? { closeReason: a.reason.trim() } : {})
        });
        audit(user.id, 'change.close', c.id);
        return updated;
      }
    ),
    wrapTool(
      'delete_change',
      'Permanently delete a change request and its associated comments, reviews, test checks, pipelines, and threads. Allowed for administrators or the change author.',
      Type.Object({ changeId: Type.String() }),
      async (a) => {
        const { user } = guardFn();
        const c = resolveScopedChange(a.changeId);
        const repo = resolveScopedRepo(c.repoId);
        assertNonSelfOrAdmin(repo, 'changes', user);
        if (!admin(user) && c.authorId !== user.id) {
          throw Error('Only administrators or the change author can delete a change');
        }
        await deleteChangeCascade(c);
        audit(user.id, 'change.delete', c.id);
        return { ok: true, id: c.id };
      }
    )
  ];
}
