import { get, put, audit, type Row } from './store.js';
import { httpError } from './http-error.js';
import { externalAccess, requireExternalAdmin } from './external.js';
import { enqueue } from './jobs/enqueue.js';

/**
 * Create an external deployment record and enqueue its initial `deployment_connection`
 * onboarding job. Marks the deployment `failed` if enqueue throws.
 */
export function createExternalDeployment(repoId: string, name: string, prompt: string, user: Row): Row {
  requireExternalAdmin(user);
  const r = get('repos', repoId);
  if (!r) throw httpError(404, 'Repository not found');
  if (r.status !== 'ready') throw Error('Repository is not ready');
  const d = put('externalDeployments', {
    repoId: r.id,
    projectId: r.projectId,
    pendingConnectionId: null,
    pendingJobId: null,
    revisionStatus: null,
    name,
    prompt,
    authorId: user.id,
    status: 'authoring',
    policy: 'manual'
  });
  try {
    const j = enqueue(
      {
        repoId: r.id,
        kind: 'deployment_connection',
        title: `Connect deployment: ${name}`,
        prompt,
        autonomy: 'prepare'
      },
      user
    );
    put('jobs', { id: j.id, deploymentId: d.id });
    audit(user.id, 'external.link.request', d.id);
    return put('externalDeployments', { id: d.id, jobId: j.id });
  } catch (e) {
    put('externalDeployments', { id: d.id, status: 'failed', error: String(e) });
    throw e;
  }
}

/**
 * Enqueue a revision `deployment_connection` job for an existing external deployment
 * without disrupting the approved connection.
 */
export function reviseExternalDeployment(deploymentId: string, prompt: string, user: Row): Row {
  const d = externalAccess(user, deploymentId, true);
  if (
    [d.jobId, d.pendingJobId].some(
      (id) => id && ['queued', 'running', 'awaiting_approval'].includes(get('jobs', id)?.status)
    )
  ) {
    throw httpError(409, 'Finish or cancel the current onboarding job first');
  }
  const j = enqueue(
    {
      repoId: d.repoId,
      kind: 'deployment_connection',
      title: `Revise connection: ${d.name}`,
      prompt,
      autonomy: 'prepare'
    },
    user
  );
  put('jobs', { id: j.id, deploymentId: d.id });
  audit(user.id, 'external.connection.revise', d.id);
  const active = get('externalConnections', d.connectionId);
  if (active && active.digest === d.approvedDigest)
    return put('externalDeployments', { id: d.id, pendingJobId: j.id, revisionStatus: 'authoring' });
  return put('externalDeployments', {
    id: d.id,
    jobId: j.id,
    status: 'authoring',
    approvedDigest: null,
    approvedBy: null,
    approvedAt: null
  });
}
