import { MAX_JOB_PROMPT_CHARS, MAX_PIPELINE_PROMPT_CHARS, THINKING_LEVELS } from '../shared/constants.js';
import { workerEfforts } from '../shared/worker-models.js';
import { workerRole, type RoutingPlan } from './worker-routing.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { httpError } from './http-error.js';
import { randomUUID } from 'node:crypto';
import { enqueue, signalJob } from './jobs.js';
import { DEFAULT_CHECK_LOG_TAIL, formatPipelineContext, truncateText } from './agent-context.js';
import { all, get, put, admin, transaction, canOperate, canProject, type Row } from './store.js';
import { canonicalConversationId } from './workspace-data.js';

import { PIPELINE_STAGES,PIPELINE_DECISIONS,adaptiveStagePrompt,type PipelineStage,type PipelineDecision } from './pipeline-stages.js';
export { PIPELINE_STAGES,PIPELINE_DECISIONS,adaptiveStagePrompt } from './pipeline-stages.js';
export { RECOMMENDED_PIPELINE_MODEL } from './model-catalog.js';
export type { PipelineStage,PipelineDecision } from './pipeline-stages.js';
const stageEnum = z.enum(PIPELINE_STAGES);
function modelForStage<const T extends readonly string[]>(efforts: T) {
  return z.object({
    connectionId: z.string().min(1).max(200).nullable().optional(),
    model: z.string().min(1).max(200).nullable().optional(),
    thinkingLevel: z.enum(efforts).nullable().optional(),
  }).strict().refine(v => Boolean(v.connectionId) === Boolean(v.model), 'Set both connection and model, or inherit both');
}
export const stageModelSchema = modelForStage(THINKING_LEVELS);
// Extended efforts apply to saved Auto plans, not to legacy defaults or Inherit.
export const workerStageModelSchema = modelForStage(workerEfforts);
const stageDefaultsSchema = z.object({
  stages: z.partialRecord(stageEnum, stageModelSchema).default({}),
}).strict();
const STAGE_DEFAULTS_ID = 'pipelineStageDefaults';
/** Installation-wide default model per pipeline stage. Empty entries fall back to the
 * pipeline's own selection, then the repository default. */
export function pipelineStageDefaults(): Record<string, { connectionId?: string | null; model?: string | null; thinkingLevel?: string | null }> {
  return get('system', STAGE_DEFAULTS_ID)?.stages || {};
}
export async function savePipelineStageDefaults(input: unknown, user: Row) {
  if (!user || user.disabled || !admin(user)) throw httpError(403, 'Active administrator access required');
  const parsed = stageDefaultsSchema.parse(input ?? {});
  const stages: Record<string, any> = {};
  for (const [stage, value] of Object.entries(parsed.stages)) {
    if (!value) continue;
    const entry = { connectionId: value.connectionId || null, model: value.model || null, thinkingLevel: value.thinkingLevel || null };
    if(entry.connectionId){const c=get('connections',entry.connectionId);if(!c||c.status!=='connected'||c.ownerId!==user.id&&!c.shared)throw Error('Stage connection is unavailable');if(!entry.model)throw Error('Choose an explicit model for a stage connection');const {runtime}=await import('./providers.js');if(!(await runtime(c.id)).getModel(c.provider,entry.model))throw Error(`Configured model for ${stage} is unavailable`);}
    if (entry.model && !entry.connectionId) throw Error(`Choose a connection for the ${stage} stage model`);
    if (entry.connectionId || entry.thinkingLevel) stages[stage] = entry;
  }
  return put('system', { id: STAGE_DEFAULTS_ID, stages, updatedBy: user.id }).stages;
}
/** Resolve the model for one stage: per-pipeline stage override, installation stage
 * default, pipeline-wide selection, then (inside enqueue) the repository default. */
export function stageModel(p: Row, stage: PipelineStage) {
  const override = p.settings?.stages?.[stage] || {};
  const fallback = pipelineStageDefaults()[stage] || {};
  const pick = override.connectionId ? override : fallback.connectionId ? fallback : null;
  return {
    connectionId: pick?.connectionId || p.settings?.connectionId || undefined,
    model: pick ? (pick.model || undefined) : (p.settings?.model || undefined),
    thinkingLevel: override.thinkingLevel || fallback.thinkingLevel || p.settings?.thinkingLevel || undefined,
  };
}
// Dispatch must be synchronous and persist to the same store: enqueue and the pointer
// commit together. Agents are executed only by the existing jobs queue, never here.
export type PipelineLineage = {
  workspaceSessionId?: string;
  workspaceTurnId?: string;
  parentProjectThreadId?: string;
  parentRunId?: string;
  workerPlan?: RoutingPlan;
};
export type PipelineDependencies = {
  enqueue?: typeof enqueue;
  cancel?: (id: string) => void;
};
const settingsSchema = z.object({
  connectionId: z.string().min(1).max(200).nullable().optional(),
  model: z.string().min(1).max(200).nullable().optional(),
  thinkingLevel: z.enum(THINKING_LEVELS).optional(),
  autonomy: z.enum(['approve', 'prepare', 'auto']).optional(),
  prompt: z.string().trim().max(MAX_PIPELINE_PROMPT_CHARS).optional(),
  /** fixed: design → research → implement → review → test. adaptive: the agent picks each follow-up stage. */
  mode: z.enum(['fixed', 'adaptive']).optional(),
  initialStage: stageEnum.optional(),
  maxStages: z.number().int().min(2).max(40).optional(),
  maxRepairCycles: z.number().int().min(0).max(40).optional(),
  stages: z.partialRecord(stageEnum, stageModelSchema).optional(),
}).strict();
const workerSettingsSchema = settingsSchema.extend({
  stages: z.partialRecord(stageEnum, workerStageModelSchema).optional(),
});
const activeStatuses = ['queued', 'running', 'awaiting_approval'];
const restartable = ['stopped', 'ready', 'finished'];
const instructions: Record<PipelineStage, string> = {
  design: 'Design the requested change. Output a design artifact with goals, constraints, alternatives, acceptance criteria and risks. Read only: do not edit files, commit code or implement anything.',
  research: 'Research the request (and any prior design) against the repository. Output an artifact with relevant files, existing patterns, feasibility, dependencies and a concrete implementation and test plan. Read only: do not edit files, commit code or implement anything.',
  implement: 'Implement the design and research plan on the existing change source branch. Do not merge. Include evidence and remaining risks.',
  review: 'Independently review this exact change for correctness, regressions and test coverage. Record an honest verdict with submit_review; approve only with no unresolved concerns. Do not edit files or merge.',
  test: 'Run the configured repository tests against the candidate merge. Do not merge.',
  address: 'Address the recorded review findings and test failures on the existing change source branch. Do not merge. Explain each fix and remaining risks.',
};

export function getChangePipeline(changeId: string): Row | undefined {
  return get('changePipelines', changeId);
}
function access(changeId: string, user: Row, write = true) {
  const change = get('changes', changeId);
  const repo = change && get('repos', change.repoId);
  if (!change || !repo) throw httpError(404, 'Change request not found');
  if (!user || user.disabled || !(write ? canOperate(user, repo.projectId) : canProject(user, repo.projectId)))
    throw httpError(403, 'Project access denied');
  return { change, repo };
}
function pause(p: Row, reason: string, status = 'paused') {
  return put('changePipelines', { id: p.id, status, reason });
}
// Repository policy caps autonomy in enqueue (min(requested, repo)); pipeline changes
// never auto-merge (maybeAutoMerge excludes persisted changePipelines records,
// including after the pipeline reaches ready).
export function startChangePipeline(changeId: string, input: unknown, user: Row, lineage?: PipelineLineage) {
  const settings = (lineage?.workerPlan ? workerSettingsSchema : settingsSchema).parse(input ?? {});
  return transaction(() => {
    const { change, repo } = access(changeId, user);
    if (change.status !== 'open') throw Object.assign(Error('Change request is closed'), { statusCode: 400 });
    if (change.conflict === true) throw Object.assign(Error('Resolve the actual merge conflict before starting a pipeline'), { statusCode: 400 });
    const workerPlan = lineage?.workerPlan;
    if (workerPlan && (workerPlan.authorId !== user.id || workerPlan.repoId !== repo.id || workerPlan.projectId !== repo.projectId)) throw Error('Worker plan does not match pipeline owner or repository');
    const old = getChangePipeline(changeId);
    if (old && !restartable.includes(old.status)) throw Object.assign(Error('A pipeline already exists; stop it before restarting'), { statusCode: 400 });
    if (old?.currentJobId && activeStatuses.includes(get('jobs', old.currentJobId)?.status))
      throw Object.assign(Error('The previous pipeline task is still active'), { statusCode: 400 });
    // Omitted mode resolves to adaptive (research first), consistent with the
    // plan_change / start_change_pipeline tool defaults. Callers wanting the
    // deterministic fixed sequence (design first) must pass mode:'fixed'
    // explicitly. Previously omitted resolved to fixed/design, which silently
    // flipped UI-created pipelines when the UI stopped sending mode explicitly.
    const mode = settings.mode || 'adaptive';
    return put('changePipelines', {
      id: changeId, changeId, repoId: repo.id, projectId: repo.projectId,
      authorId: user.id, runId: randomUUID(), settings: { ...settings, mode },
      workerPlan: workerPlan ?? null,
      status: 'running', stage: settings.initialStage || (mode === 'adaptive' ? 'research' : 'design'),
      mode, stageCount: 0, decisions: [], repairCycles: 0, maxRepairCycles: settings.maxRepairCycles ?? 3,
      currentJobId: null, reason: null, evidence: old?.evidence || [],
      workspaceSessionId: lineage?.workspaceSessionId ?? null,
      workspaceTurnId: lineage?.workspaceTurnId ?? null,
      parentProjectThreadId: lineage?.parentProjectThreadId ?? null,
      parentRunId: lineage?.parentRunId ?? null,
      started: new Date().toISOString(), finished: null, reviewPassed: false,
    });
  });
}
export function stopChangePipeline(changeId: string, user: Row, dependencies: PipelineDependencies = {}) {
  return transaction(() => {
    access(changeId, user);
    const p = getChangePipeline(changeId);
    if (!p) throw httpError(404, 'Pipeline not found');
    if (p.status === 'stopped') return p;
    const stopped = put('changePipelines', { id: p.id, status: 'stopped', reason: 'Stopped by user', finished: new Date().toISOString() });
    const job = p.currentJobId && get('jobs', p.currentJobId);
    if (job && activeStatuses.includes(job.status)) {
      if (dependencies.cancel) dependencies.cancel(job.id);
      else signalJob(job.id, 'cancel');
    }
    return stopped;
  });
}
function dispatch(p: Row, change: Row, user: Row, dependencies: PipelineDependencies) {
  const stage = p.stage as PipelineStage;
  const readOnly = stage === 'design' || stage === 'research';
  const runEvidence = p.evidence.filter((e: any) => e.runId === p.runId);
  const priorContext = formatPipelineContext(stage, runEvidence, change);
  const adaptive = p.mode === 'adaptive';
  const kind = readOnly ? 'review' : stage;
  const selected: Partial<ReturnType<typeof stageModel>> = p.workerPlan ? {} : stageModel(p, stage);
  const rawRequest = p.settings.prompt || change.description || '';
  const request = stage === 'test'
    ? rawRequest.split('\n\nProject metadata context (reference material):\n')[0] || change.description || change.title
    : rawRequest;
  const job = (dependencies.enqueue || enqueue)({
    repoId: p.repoId, changeId: readOnly ? undefined : change.id,
    kind,
    title: `${stage}: ${change.title}`,
    // Even read-only planning starts from the existing source, not repo.base.
    sourceBranch: change.source, targetBranch: readOnly ? change.source : change.target,
    connectionId: selected.connectionId, model: selected.model,
    thinkingLevel: selected.thinkingLevel,
    autonomy: p.settings.autonomy ?? 'prepare',
    tools: ['workspace'], mcpServers: [],
    prompt: `${instructions[stage]}${adaptive ? `\n${adaptiveStagePrompt(stage)}` : ''}${p.nextPrompt ? `\nCoordinator note for this stage: ${p.nextPrompt}` : ''}\nChange: ${change.title}\nSource: ${change.source} (${change.sourceSha}); target: ${change.target} (${change.targetSha}).${request ? `\nRequest: ${request}` : ''}${priorContext ? `\nPrior stage artifacts and evidence:\n${priorContext}` : ''}`,
  }, user, p.workerPlan ? { plan: p.workerPlan, role: workerRole(kind, stage, p.mode), choiceKey: stage } : undefined);
  // Reference the deterministic canonical conversation id for pipeline lineage without
  // creating the workspaceSessions row: dispatching a stage must not add empty CHATS entries.
  const threadId = canonicalConversationId(p.projectId, change.id);
  put('jobs', {
    id: job.id,
    projectThreadId: threadId,
    parentProjectThreadId: p.parentProjectThreadId || p.workspaceSessionId || threadId,
    parentRunId: p.parentRunId,
    workspaceSessionId: p.workspaceSessionId || threadId,
    ...(p.workspaceTurnId ? { workspaceTurnId: p.workspaceTurnId } : {}),
    pipelineId: p.id,
    pipelineRunId: p.runId,
    pipelineStage: stage,
    pipelineRepairCycle: p.repairCycles,
    pipelineMode: p.mode || 'fixed'
  });
  return put('changePipelines', { id: p.id, currentJobId: job.id, reason: null, nextPrompt: null, stageCount: (p.stageCount ?? 0) + 1 });
}
function currentEvidence(kind: string, job: Row, change: Row) {
  return all(kind).filter(e => e.jobId === job.id && e.changeId === change.id &&
    e.sourceSha === change.sourceSha && e.targetSha === change.targetSha);
}
function step(id: string, dependencies: PipelineDependencies) {
  let p = getChangePipeline(id)!;
  if (p.status === 'ready') {
    const change = get('changes', p.changeId);
    if (!change || change.sourceSha !== p.reviewSourceSha || change.targetSha !== p.reviewTargetSha)
      return pause(p, 'Change revisions changed after pipeline validation');
    return;
  }
  if (p.status !== 'running') return;
  const user = get('users', p.authorId);
  const change = get('changes', p.changeId);
  const repo = get('repos', p.repoId);
  if (!user || user.disabled || !repo || !canOperate(user, repo.projectId)) return pause(p, 'Job owner access was revoked');
  if (!change || change.status !== 'open') return pause(p, 'Change request is closed or missing');
  if (change.conflict === true) return pause(p, 'Actual merge conflict requires human resolution');
  if (!p.currentJobId && (p.stageCount ?? 0)>=(p.settings?.maxStages ?? 16))return pause(p,'Stage budget exhausted','blocked');
  if (!p.currentJobId) return dispatch(p, change, user, dependencies);
  const job = get('jobs', p.currentJobId);
  if (!job) return pause(p, 'Current job is missing');
  if (activeStatuses.includes(job.status)) return;
  const reviews = currentEvidence('reviews', job, change);
  const checks = currentEvidence('checks', job, change);
  const evidence = {
    runId: p.runId, stage: p.stage, cycle: p.repairCycles, jobId: job.id,
    status: job.status, result: job.result, error: job.error, connectionId:job.connectionId, model:job.model, thinkingLevel:job.thinkingLevel,
    sourceSha: job.sourceSha, targetSha: job.targetSha, workerRoute: job.workerRoute,
    reviews: reviews.map(r => ({ id: r.id, verdict: r.verdict, body: r.body })),
    checks: checks.map(c => {
      const rawLog = typeof c.log === 'string' ? c.log : '';
      const bounded = rawLog.length > DEFAULT_CHECK_LOG_TAIL
        ? truncateText(rawLog, DEFAULT_CHECK_LOG_TAIL, { fromTail: true, hint: `inspect check ${c.id} for full log` }).text
        : rawLog;
      return {
        id: c.id,
        status: c.status,
        exitCode: c.exitCode,
        ...(bounded ? { log: bounded } : {}),
        ...(rawLog.length > DEFAULT_CHECK_LOG_TAIL ? { logTruncated: true, logLength: rawLog.length } : {}),
      };
    }),
    decision: job.pipelineDecision || undefined,
  };
  // Record a terminal task once, even when subsequent polls remain paused.
  p = put('changePipelines', { id: p.id, evidence: [...p.evidence, evidence] });
  if (['blocked', 'cancelled', 'interrupted'].includes(job.status)) return pause(p, `Task ${job.status}: ${job.error || job.id}`);
  if (job.status !== 'completed' && !(p.stage === 'test' && job.status === 'failed'))
    return pause(p, `Task did not complete: ${job.status}`);
  if (p.mode === 'adaptive') return adaptiveStep(p, job, change, repo, user, reviews, checks, dependencies);
  let next: PipelineStage;
  switch (p.stage as PipelineStage) {
    case 'design':
    case 'research':
      if (!String(job.result || '').trim()) return pause(p, 'Planning artifact is missing');
      next = p.stage === 'design' ? 'research' : 'implement';
      break;
    case 'implement': case 'address': next = 'review'; break;
    case 'review':
      if (!reviews.length) return pause(p, 'Review evidence is missing or stale');
      p = put('changePipelines', { id: p.id,
        reviewPassed: reviews.every(r => r.verdict === 'approved'),
        reviewSourceSha: change.sourceSha, reviewTargetSha: change.targetSha });
      next = 'test';
      break;
    case 'test': {
      if (!repo.testCommand || checks.some(c => c.status === 'not_run')) return pause(p, 'Tests are not configured or were not run', 'blocked');
      if (!checks.length) return pause(p, 'Test evidence is missing or stale');
      if (p.reviewSourceSha !== change.sourceSha || p.reviewTargetSha !== change.targetSha)
        return pause(p, 'Change revisions changed after review');
      if (p.reviewPassed && job.status === 'completed' && checks.every(c => c.status === 'passed'))
        return put('changePipelines', { id: p.id, status: 'ready', reason: null, currentJobId: null, finished: new Date().toISOString() });
      if (!checks.every(c => ['passed', 'failed'].includes(c.status))) return pause(p, 'Tests did not finish', 'blocked');
      const maxRepairCycles = p.maxRepairCycles ?? 3;
      if ((p.repairCycles ?? 0) >= maxRepairCycles) return pause(p, `Maximum of ${maxRepairCycles} repair cycles exhausted`, 'blocked');
      p = put('changePipelines', { id: p.id, repairCycles: (p.repairCycles ?? 0) + 1, reviewPassed: false });
      next = 'address';
      break;
    }
  }
  p = put('changePipelines', { id: p.id, stage: next!, currentJobId: null });
  return dispatch(p, change, user, dependencies);
}

/** Latest gate evidence for the current revision across this run, independent of order. */
function gates(p: Row, change: Row) {
  const runJobs = new Set(p.evidence.filter((e: any) => e.runId === p.runId).map((e: any) => e.jobId));
  const fresh = (kind: string) => all(kind)
    .filter(e => runJobs.has(e.jobId) && e.changeId === change.id && e.sourceSha === change.sourceSha && e.targetSha === change.targetSha)
    .sort((a, b) => String(b.created).localeCompare(String(a.created)));
  const reviews = fresh('reviews');
  const checks = fresh('checks');
  return {
    reviewed: reviews.length > 0, reviewApproved: reviews.length > 0 && reviews[0].verdict === 'approved',
    tested: checks.length > 0, testsPassed: checks.length > 0 && checks[0].status === 'passed',
  };
}
function adaptiveStep(p: Row, job: Row, change: Row, repo: Row, user: Row, reviews: Row[], checks: Row[], dependencies: PipelineDependencies) {
  const stage = p.stage as PipelineStage;
  const codeStages = p.evidence.some((e: any) => e.runId === p.runId && ['implement', 'address'].includes(e.stage));
  let next: PipelineDecision;
  let reason = '';
  let chosenBy: 'agent' | 'orchestra' = 'orchestra';
  let notePrompt: string | null = null;
  if (stage === 'test') {
    if (!repo.testCommand || checks.some(c => c.status === 'not_run')) return pause(p, 'Tests are not configured or were not run', 'blocked');
    if (!checks.length) return pause(p, 'Test evidence is missing or stale');
    if (!checks.every(c => ['passed', 'failed'].includes(c.status))) return pause(p, 'Tests did not finish', 'blocked');
    const decision=job.pipelineDecision;if(!decision||!PIPELINE_DECISIONS.includes(decision.stage)||!String(decision.reason||'').trim())return pause(p,'Test agent did not choose a valid follow-up','blocked');next=decision.stage;reason=String(decision.reason).slice(0,2000);chosenBy='agent';notePrompt=decision.prompt?String(decision.prompt).slice(0,4000):null;
  } else {
    if ((stage === 'design' || stage === 'research') && !String(job.result || '').trim()) return pause(p, 'Planning artifact is missing');
    if (stage === 'review' && !reviews.length) return pause(p, 'Review evidence is missing or stale');
    const decision = job.pipelineDecision;
    if (decision && PIPELINE_DECISIONS.includes(decision.stage) && String(decision.reason||'').trim()) {
      next = decision.stage; reason = String(decision.reason || '').slice(0, 2000); chosenBy = 'agent';
      notePrompt = decision.prompt ? String(decision.prompt).slice(0, 4000) : null;
    } else {
      return pause(p, 'Agent did not supply a valid follow-up decision and reason; resume explicitly.', 'blocked');
    }
  }
  if (next === 'stop') {
    p = put('changePipelines', { id: p.id, decisions: [...(p.decisions || []), { from: stage, to: next, reason, chosenBy, jobId: job.id, at: new Date().toISOString() }] });
    return put('changePipelines', { id: p.id, status: 'paused', currentJobId: null, reason: `Agent handed back: ${reason || 'no reason given'}` });
  }
  if (next === 'done') {
    const g = gates(p, change);
    if (!codeStages && !(g.reviewApproved && g.testsPassed)) {
      if(change.sourceSha!==change.targetSha)return pause(p,'Completion rejected: existing code changes require tests and independent review','blocked');
      // Planning-only requests with an empty change may finish without merge gates.
      p = put('changePipelines', { id: p.id, decisions: [...(p.decisions || []), { from: stage, to: next, reason, chosenBy, jobId: job.id, at: new Date().toISOString() }] });
      return put('changePipelines', { id: p.id, status: 'finished', currentJobId: null, reason: reason || 'Completed without code changes', finished: new Date().toISOString() });
    }
    if (g.reviewApproved && g.testsPassed) {
      p = put('changePipelines', { id: p.id, decisions: [...(p.decisions || []), { from: stage, to: next, reason, chosenBy, jobId: job.id, at: new Date().toISOString() }] });
      return put('changePipelines', { id: p.id, status: 'ready', reason: null, currentJobId: null, reviewPassed: true,
        reviewSourceSha: change.sourceSha, reviewTargetSha: change.targetSha, finished: new Date().toISOString() });
    }
    // Never finish without gates: route to the missing gate instead.
    reason = `${reason ? `${reason} — ` : ''}done rejected: ${!g.testsPassed ? 'passing tests' : 'an approved review'} for the current revision ${g.testsPassed ? 'is' : 'are'} missing`;
    next = !g.testsPassed ? 'test' : g.reviewed && !g.reviewApproved ? 'address' : 'review';
    chosenBy = 'orchestra';
    notePrompt = null;
  }
  if (stage === 'review') p = put('changePipelines', { id: p.id, reviewPassed: reviews.every(r => r.verdict === 'approved'), reviewSourceSha: change.sourceSha, reviewTargetSha: change.targetSha });
  p = put('changePipelines', { id: p.id, decisions: [...(p.decisions || []), { from: stage, to: next, reason, chosenBy, jobId: job.id, at: new Date().toISOString() }] });
  if ((p.stageCount ?? 0) >= (p.settings?.maxStages ?? 16)) return pause(p, `Maximum of ${p.settings?.maxStages ?? 16} stages reached`, 'blocked');
  if (next === 'address') {
    if ((p.repairCycles ?? 0) >= (p.maxRepairCycles ?? 3)) return pause(p, `Maximum of ${p.maxRepairCycles ?? 3} repair cycles exhausted`, 'blocked');
    p = put('changePipelines', { id: p.id, repairCycles: (p.repairCycles ?? 0) + 1, reviewPassed: false });
  }
  p = put('changePipelines', { id: p.id, stage: next, currentJobId: null, nextPrompt: notePrompt });
  return dispatch(p, change, user, dependencies);
}
/** Resume a paused/blocked pipeline at a stage chosen by a human or coordinator. */
export function resumeChangePipeline(changeId: string, input: unknown, user: Row) {
  const body = z.object({ stage: stageEnum, prompt: z.string().trim().max(MAX_JOB_PROMPT_CHARS).optional() }).strict().parse(input ?? {});
  return transaction(() => {
    const { change } = access(changeId, user);
    const p = getChangePipeline(changeId);
    if (!p) throw httpError(404, 'Pipeline not found');
    if (change.status !== 'open') throw Object.assign(Error('Change request is closed'), { statusCode: 400 });
    if (!['paused', 'blocked', 'finished', 'ready'].includes(p.status)) throw Error('Only a paused, blocked, finished or ready pipeline can be resumed');
    if (p.currentJobId && activeStatuses.includes(get('jobs', p.currentJobId)?.status)) throw Error('The current pipeline task is still active');
    const currentMaxStages = p.settings?.maxStages ?? 16;
    const nextSettings = (p.stageCount ?? 0) >= currentMaxStages
      ? { ...(p.settings || {}), maxStages: Math.max(currentMaxStages, p.stageCount ?? 0) + 8 }
      : p.settings;
    const currentMaxRepairCycles = p.maxRepairCycles ?? 3;
    const nextMaxRepairCycles = body.stage === 'address' && (p.repairCycles ?? 0) >= currentMaxRepairCycles
      ? Math.max(currentMaxRepairCycles, p.repairCycles ?? 0) + 2
      : currentMaxRepairCycles;
    return put('changePipelines', {
      id: p.id,
      status: 'running',
      stage: body.stage,
      settings: nextSettings,
      maxRepairCycles: nextMaxRepairCycles,
      currentJobId: null,
      reason: null,
      finished: null,
      nextPrompt: body.prompt || null,
      decisions: [...(p.decisions || []), { from: p.stage, to: body.stage, reason: body.prompt ? body.prompt.slice(0, 2000) : 'Resumed manually', chosenBy: 'human', at: new Date().toISOString() }]
    });
  });
}

/** Schedule from the server queue poll. Safe to call repeatedly or after restart. */
export function advanceChangePipelines(dependencies: PipelineDependencies = {}) {
  for (const p of all('changePipelines').filter(p => ['running','ready'].includes(p.status))) {
    try {
      transaction(() => step(p.id, dependencies));
    } catch (error) {
      // A failed enqueue rolls back both job and pointer. Keep the reason visible
      // rather than retrying a non-transient failure in an unbounded loop.
      transaction(() => {
        const current = getChangePipeline(p.id);
        if (current?.status === 'running') pause(current, String(error), 'blocked');
      });
    }
  }
}

/** Uses the application's authenticated req.user; does not install a second auth policy. */
export function registerChangePipelineRoutes(app: FastifyInstance, dependencies: PipelineDependencies = {}) {
  app.post('/api/changes/:id/pipeline', (req: any) => startChangePipeline(req.params.id, req.body, req.user));
  app.get('/api/changes/:id/pipeline', (req: any) => {
    access(req.params.id, req.user, false);
    return { pipeline: getChangePipeline(req.params.id) || null };
  });
  app.post('/api/changes/:id/pipeline/stop', (req: any) => stopChangePipeline(req.params.id, req.user, dependencies));
  app.post('/api/changes/:id/pipeline/resume', (req: any) => resumeChangePipeline(req.params.id, req.body, req.user));
  app.get('/api/pipeline-stage-defaults', (req: any) => {
    if (!req.user || req.user.disabled) throw httpError(403, 'Access denied');
    return { stages: pipelineStageDefaults(), order: PIPELINE_STAGES };
  });
  app.put('/api/pipeline-stage-defaults', async(req: any) => ({ stages: await savePipelineStageDefaults(req.body, req.user), order: PIPELINE_STAGES }));
}
