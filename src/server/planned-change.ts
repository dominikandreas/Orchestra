import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import { canOperate, del, get, put, transaction, type Row } from './store.js';
import { canonicalConversationId } from './workspace-data.js';
import { createChange, emitBranchUpdated, git, locked, revision, worktreeBranchName } from './git.js';
import { projectMetadataPath, readProjectMetadata } from './project-metadata.js';
import { formatKnowledgeFiles } from './agent-context.js';
import {
  MAX_CHANGE_DESCRIPTION_CHARS,
  MAX_PIPELINE_METADATA_CONTEXT_CHARS,
  MAX_PIPELINE_PROMPT_CHARS,
} from '../shared/constants.js';
import { startChangePipeline, stageModelSchema, workerStageModelSchema, type PipelineLineage } from './change-pipeline.js';

export const PIPELINE_METADATA_HEADER = '\n\nProject metadata context (reference material):\n';

export function assemblePipelinePrompt(
  request: string,
  metadataContext: string,
  maxChars = MAX_PIPELINE_PROMPT_CHARS,
): string {
  if (!metadataContext) return request.slice(0, maxChars);
  const remainingMetadataBudget = maxChars - request.length - PIPELINE_METADATA_HEADER.length;
  if (remainingMetadataBudget <= 0) return request.slice(0, maxChars);
  return request + PIPELINE_METADATA_HEADER + metadataContext.slice(0, remainingMetadataBudget);
}

const text = z.string().trim().min(1).max(200);
const stageEnum = z.enum(['research','design','implement','test','review','address']);
const schema = z.object({
  repoId: text,
  title: text,
  description: z.string().trim().max(MAX_CHANGE_DESCRIPTION_CHARS).optional(),
  target: text.optional(),
  baseChangeId: text.optional(),
  stackOnto: text.optional(),
  connectionId: text.optional(),
  model: text.optional(),
  thinkingLevel: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh']).optional(),
  startPipeline: z.boolean().default(true),
  mode:z.enum(['fixed','adaptive']).optional(),
  initialStage:stageEnum.optional(),
  autonomy: z.enum(['approve','prepare','auto']).optional(),
  maxStages: z.number().int().min(2).max(40).optional(),
  maxRepairCycles: z.number().int().min(0).max(40).optional(),
  stages: z.partialRecord(stageEnum, stageModelSchema).optional(),
}).strict();
const workerSchema = schema.extend({
  stages: z.partialRecord(stageEnum, workerStageModelSchema).optional(),
});

function access(projectId: string, repoId: string, actorId: string) {
  // Never trust a coordinator's or HTTP session's cached role/project list.
  const user = get('users', actorId);
  const project = get('projects', projectId);
  if (!user || user.disabled || !project || !canOperate(user, projectId)) throw Error('Project access denied');
  const repo = get('repos', repoId);
  if (!repo || repo.projectId !== projectId) throw Error('Repository does not belong to project');
  if (repo.status !== 'ready' || !repo.path) throw Error('Repository is not ready');
  return { user, project, repo };
}

/** Creates an empty, pinned change before implementation. Safe for coordinator tools.
 * Returns the change fields plus its canonical threadId and optional pipeline.
 * No provider, agent execution, worktree, automation trigger or merge is needed here.
 */
export async function planProjectChange(projectId: string, input: unknown, user: Row, authorize?:()=>void, lineage?: PipelineLineage, observerAutomationId?: string): Promise<Row & { threadId: string; pipeline: Row | null }> {
  const settings = (lineage?.workerPlan ? workerSchema : schema).parse(input);
  if (typeof projectId !== 'string' || !projectId || !user?.id) throw Error('Project access denied');
  access(projectId, settings.repoId, user.id);
  return locked(settings.repoId, async () => {
    authorize?.();
    const initial = access(projectId, settings.repoId, user.id);
    const { repo, project } = initial;
    if (settings.baseChangeId && settings.stackOnto && settings.baseChangeId !== settings.stackOnto) throw Error('Specify either baseChangeId or stackOnto, not both');
    const stackOntoId = settings.baseChangeId ?? settings.stackOnto;
    if (stackOntoId && settings.target !== undefined) throw Error('Specify either target or baseChangeId/stackOnto, not both');
    let target: string;
    if (stackOntoId) {
      const parent = get('changes', stackOntoId);
      if (!parent) throw Error('Parent change not found');
      if (parent.repoId !== settings.repoId) throw Error('Parent change belongs to another repository');
      const parentRepo = get('repos', parent.repoId);
      if (!parentRepo || parentRepo.projectId !== projectId) throw Error('Parent change belongs to another repository');
      if (parent.status !== 'open') throw Error('Parent change is not open');
      target = parent.source;
    } else {
      target = settings.target ?? repo.base ?? 'main';
    }
    // Require a local branch, not a revision expression or arbitrary commit.
    await git(repo.path, 'check-ref-format', `refs/heads/${target}`);
    const sha = await revision(repo, target);
    // Read existing metadata only: invalid requests must not initialize knowledge.
    const metadata = existsSync(projectMetadataPath(projectId)) ? await readProjectMetadata(projectId) : null;
    const request = settings.description ? `${settings.title}\n${settings.description}` : settings.title;
    const files = metadata
      ? Object.entries(metadata.metadata.files ?? { 'knowledge.md': metadata.metadata.knowledge }).map(([path, content]) => ({ path, content }))
      : [];
    const metadataContext = formatKnowledgeFiles(files, {
      maxChars: MAX_PIPELINE_METADATA_CONTEXT_CHARS,
      project: {
        name: metadata?.metadata.name || project.name,
        description: metadata?.metadata.description || project.description || '',
      },
    });
    const prompt = assemblePipelinePrompt(request, metadataContext);
    const source = worktreeBranchName(randomUUID(), settings.title);
    let branchCreated = false;
    let change: Row | undefined;
    let threadId: string | undefined;
    try {
      authorize?.();
      const current = access(projectId, settings.repoId, user.id);
      if (current.repo.path !== repo.path) throw Error('Repository changed during planning');
      await git(repo.path, 'branch', source, sha);
      branchCreated = true;
      change = await createChange(repo, source, target, settings.title, current.user.id);
      // Detect external branch movement rather than silently planning against a
      // different target or accepting an initial code diff.
      if (change.sourceSha !== sha || change.targetSha !== sha) throw Error('Branches changed during planning');
      authorize?.();
      const fresh = access(projectId, settings.repoId, user.id);
      if (fresh.repo.path !== repo.path) throw Error('Repository changed during planning');
      // Lazily reference the deterministic canonical conversation id without creating the
      // workspaceSessions row: the row is created on the first user message (POST .../conversation),
      // so creating a change never adds an empty entry to CHATS.
      const { saved } = transaction(() => {
        const saved = put('changes', { id: change!.id, description: settings.description || '', ...(observerAutomationId ? {observerAutomationId,originWorkflowId:observerAutomationId} : {}) });
        return { saved };
      });
      threadId = canonicalConversationId(projectId, saved.id);
      // startChangePipeline owns its transaction. Do not wrap it in another one,
      // and do not poll/dispatch here: a missing provider can block the queue later.
      const pipeline = settings.startPipeline ? startChangePipeline(saved.id, {
        connectionId: settings.connectionId, model: settings.model, thinkingLevel: settings.thinkingLevel,
        mode:settings.mode,initialStage:settings.initialStage,
        autonomy: fresh.repo.autonomy === 'approve' ? 'approve' : settings.autonomy ?? 'prepare', prompt,
        ...(settings.maxStages !== undefined ? { maxStages: settings.maxStages } : {}),
        ...(settings.maxRepairCycles !== undefined ? { maxRepairCycles: settings.maxRepairCycles } : {}),
        ...(settings.stages ? { stages: settings.stages } : {}),
      }, fresh.user, lineage) : null;
      emitBranchUpdated(repo.id, source);
      return { ...saved, threadId, pipeline };
    } catch (error) {
      transaction(() => {
        if (change) { del('changePipelines', change.id); del('changes', change.id); }
        if (threadId) del('workspaceSessions', threadId);
      });
      if (branchCreated) {
        try { await git(repo.path, 'update-ref', '-d', `refs/heads/${source}`, sha); }
        catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Planning failed; source branch cleanup failed'); }
      }
      throw error;
    }
  });
}

/** Uses the application's existing authenticated req.user policy. */
export function registerPlannedChangeRoutes(app: FastifyInstance) {
  app.post('/api/projects/:id/changes', (req: any) => planProjectChange(req.params.id, req.body, req.user));
}
