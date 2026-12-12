import { admin, get, put, type Row } from './store.js';

// A job executes as its original author; configuration is as security-sensitive
// as steering because it controls a later run under that identity.
export function jobActionRequiresAdmin(job: Row, actor: Row): boolean {
  const author = get('users', job.authorId);
  const agent = job.agentId ? get('agents', job.agentId) : undefined;
  return !!(job.deploymentId || job.kind === 'system' || agent?.kind === 'system' ||
    job.tools?.includes('host_terminal') || agent?.tools?.includes('host_terminal') ||
    !author || (admin(author) && author.id !== actor.id));
}

// Call inside the same transaction that queues the job.
export function reactivateJobPipeline(job: Row): void {
  if (!job.pipelineId) return;
  const pipeline = get('changePipelines', job.pipelineId);
  if (job.workerRouting && (!pipeline || pipeline.runId !== job.pipelineRunId || pipeline.currentJobId !== job.id || !['running', 'paused', 'blocked'].includes(pipeline.status))) {
    throw Object.assign(Error('This Auto task no longer belongs to the current pipeline stage. Resume the current pipeline instead.'), { statusCode: 409 });
  }
  if (!pipeline || pipeline.currentJobId !== job.id || !['paused', 'blocked'].includes(pipeline.status)) return;
  const evidence = Array.isArray(pipeline.evidence)
    ? pipeline.evidence.filter((ev: any, idx: number) =>
        !(idx === pipeline.evidence.length - 1 && ev?.jobId === job.id && ev?.status !== 'completed'))
    : pipeline.evidence;
  put('changePipelines', { id: pipeline.id, status: 'running', reason: null, finished: null, evidence });
}
