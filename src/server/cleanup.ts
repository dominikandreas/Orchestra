import { existsSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { all, del, deleteEventsForJob, get, dataDir, type Row } from './store.js';
import { detachWorktreesOnBranch, git, locked, worktreeBranchName } from './git.js';
import { removeDeployment } from './deployments.js';
import { sanitizeCacheKey, stopSandbox } from './docker.js';
import { memoryRoot } from './workspace-data.js';
import { projectMetadataPath } from './project-metadata.js';

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/;

function safeSegment(id: string): string {
  return encodeURIComponent(String(id || ''));
}

async function removeMatchingPrefixes(dir: string, prefixes: string[]): Promise<void> {
  if (!existsSync(dir)) return;
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  await Promise.all(
    entries
      .filter((name) => prefixes.some((prefix) => name === prefix || name.startsWith(`${prefix}.`)))
      .map((name) => rm(join(dir, name), { recursive: true, force: true }).catch(() => {}))
  );
}

/** Delete a project agent thread and its associated messages, runs, events, watches, and Pi session files. */
export async function deleteProjectThreadCascade(thread: Row): Promise<void> {
  for (const w of all('agentWatches').filter((x) => x.threadId === thread.id)) {
    del('agentWatches', w.id);
  }
  for (const r of all('projectRuns').filter((x) => x.threadId === thread.id)) {
    deleteEventsForJob(r.id);
    del('projectRuns', r.id);
  }
  for (const m of all('projectMessages').filter((x) => x.threadId === thread.id)) {
    del('projectMessages', m.id);
  }
  await rm(join(dataDir, 'project-agent', 'sessions', thread.id), { recursive: true, force: true }).catch(() => {});
  del('projectThreads', thread.id);
}

/** Delete a workspace session and all associated turns, approvals, deliveries, leases, processes, events, and Pi files. */
export async function deleteWorkspaceSessionCascade(session: Row): Promise<void> {
  const turnIds = new Set(all('workspaceTurns').filter((t) => t.sessionId === session.id).map((t) => t.id));
  for (const t of all('workspaceTurns').filter((x) => x.sessionId === session.id)) {
    del('workspaceLeases', t.id);
    for (const p of all('workspaceProcesses').filter((x) => x.turnId === t.id)) {
      del('workspaceProcesses', p.id);
    }
    del('workspaceTurns', t.id);
  }
  for (const a of all('workspaceApprovals').filter((x) => x.sessionId === session.id || turnIds.has(x.turnId))) {
    del('workspaceApprovals', a.id);
  }
  for (const d of all('workspaceDeliveries').filter((x) => x.fromSessionId === session.id || x.toSessionId === session.id)) {
    del('workspaceDeliveries', d.id);
  }
  for (const e of all('workspaceMemoryEdits').filter((x) => x.sessionId === session.id)) {
    del('workspaceMemoryEdits', e.id);
  }
  for (const w of all('agentWatches').filter((x) => x.threadId === session.id)) {
    del('agentWatches', w.id);
  }
  deleteEventsForJob(session.id);
  await rm(join(dataDir, 'workspace-sessions', session.id), { recursive: true, force: true }).catch(() => {});
  del('workspaceSessions', session.id);
}

/** Delete a job and all associated worktrees, containers, session files, events, reviews, and checks. */
export async function deleteJobCascade(job: Row, options?: { skipGitCleanup?: boolean }): Promise<void> {
  await Promise.allSettled([
    stopSandbox(`relay-job-${job.id}`),
    stopSandbox(`relay-test-${job.id}`),
  ]);

  const linkedDeployments = all('deployments')
    .concat(all('previews'))
    .filter((d) => d.jobId === job.id);
  for (const dep of linkedDeployments) {
    await removeDeployment(dep.id).catch(() => {});
  }

  const repo = job.repoId ? get('repos', job.repoId) : undefined;
  const defaultWorktree = join(dataDir, 'worktrees', job.id);
  if (!options?.skipGitCleanup && repo?.path && existsSync(repo.path)) {
    await locked(repo.id, async () => {
      if (job.path && existsSync(job.path)) {
        await git(repo.path, 'worktree', 'remove', '--force', job.path).catch(() => {});
        await rm(job.path, { recursive: true, force: true }).catch(() => {});
      }
      if (job.path !== defaultWorktree && existsSync(defaultWorktree)) {
        await rm(defaultWorktree, { recursive: true, force: true }).catch(() => {});
      }
      await git(repo.path, 'worktree', 'prune').catch(() => {});
      const candidateBranches = new Set<string>();
      if (job.title) candidateBranches.add(worktreeBranchName(job.id, job.title));
      candidateBranches.add(`relay/${job.id}`);
      for (const branch of candidateBranches) {
        if (!branch.startsWith('relay/') || branch === repo.base) continue;
        const referencedByChange = all('changes').some(
          (c) => c.repoId === repo.id && (c.source === branch || c.target === branch)
        );
        if (referencedByChange) continue;
        await detachWorktreesOnBranch(repo.path, branch).catch(() => {});
        await git(repo.path, 'branch', '-D', branch).catch(() => {});
      }
    }).catch(() => {});
  } else {
    if (job.path && existsSync(job.path)) {
      await rm(job.path, { recursive: true, force: true }).catch(() => {});
    }
    if (job.path !== defaultWorktree && existsSync(defaultWorktree)) {
      await rm(defaultWorktree, { recursive: true, force: true }).catch(() => {});
    }
  }

  await rm(join(dataDir, 'sessions', job.id), { recursive: true, force: true }).catch(() => {});
  for (const ck of all('checks').filter((x) => x.jobId === job.id)) del('checks', ck.id);
  for (const rv of all('reviews').filter((x) => x.jobId === job.id)) del('reviews', rv.id);
  for (const a of all('adminActions').filter((x) => x.jobId === job.id)) del('adminActions', a.id);
  for (const w of all('agentWatches').filter((x) => x.jobId === job.id)) del('agentWatches', w.id);
  deleteEventsForJob(job.id);
  del('jobs', job.id);
}

/** Delete a change request and its associated comments, reviews, checks, pipelines, triggers, and conversation threads. */
export async function deleteChangeCascade(change: Row): Promise<void> {
  for (const item of all('comments').filter((x) => x.changeId === change.id)) del('comments', item.id);
  for (const item of all('reviews').filter((x) => x.changeId === change.id)) del('reviews', item.id);
  for (const item of all('checks').filter((x) => x.changeId === change.id)) del('checks', item.id);
  for (const item of all('changePipelines').filter((x) => x.changeId === change.id || x.id === change.id)) {
    del('changePipelines', item.id);
  }
  for (const trig of all('triggers')) {
    const parts = String(trig.id || '').split(':');
    if (parts[1] === change.id) del('triggers', trig.id);
  }
  for (const t of all('projectThreads').filter((x) => x.changeId === change.id)) {
    await deleteProjectThreadCascade(t);
  }
  for (const r of all('projectRuns').filter((x) => x.changeId === change.id)) {
    deleteEventsForJob(r.id);
    del('projectRuns', r.id);
  }
  for (const m of all('projectMessages').filter((x) => x.changeId === change.id)) {
    del('projectMessages', m.id);
  }
  del('changes', change.id);
}

async function deleteExternalDeploymentCascade(ext: Row): Promise<void> {
  for (const op of all('externalOperations').filter((x) => x.deploymentId === ext.id)) {
    await rm(join(dataDir, 'external-runs', op.id), { recursive: true, force: true }).catch(() => {});
    del('externalOperations', op.id);
  }
  for (const conn of all('externalConnections').filter((x) => x.deploymentId === ext.id)) {
    del('externalConnections', conn.id);
  }
  del('externalDeployments', ext.id);
}

/** Delete a repository and all associated changes, jobs, deployments, workflows, workspace checkouts, and caches. */
export async function deleteRepoCascade(repo: Row): Promise<void> {
  for (const dep of all('deployments').concat(all('previews')).filter((d) => d.repoId === repo.id)) {
    await removeDeployment(dep.id).catch(() => {});
  }
  for (const ext of all('externalDeployments').filter((x) => x.repoId === repo.id)) {
    await deleteExternalDeploymentCascade(ext);
  }
  for (const op of all('externalOperations').filter((x) => x.repoId === repo.id)) {
    await rm(join(dataDir, 'external-runs', op.id), { recursive: true, force: true }).catch(() => {});
    del('externalOperations', op.id);
  }
  for (const conn of all('externalConnections').filter((x) => x.repoId === repo.id)) {
    del('externalConnections', conn.id);
  }
  for (const s of all('workspaceScopes').filter((x) => x.repoId === repo.id)) {
    del('workspaceScopes', s.id);
  }
  for (const c of all('changes').filter((x) => x.repoId === repo.id)) {
    await deleteChangeCascade(c);
  }
  for (const j of all('jobs').filter((x) => x.repoId === repo.id)) {
    await deleteJobCascade(j, { skipGitCleanup: true });
  }
  for (const ck of all('checks').filter((x) => x.repoId === repo.id)) {
    del('checks', ck.id);
  }
  const workflowIds = new Set(all('workflows').filter((w) => w.repoId === repo.id).map((w) => w.id));
  for (const wId of workflowIds) {
    del('workflows', wId);
  }
  for (const trig of all('triggers')) {
    const workflowId = String(trig.id || '').split(':')[0];
    if (workflowIds.has(workflowId)) del('triggers', trig.id);
  }

  if (repo.path) {
    await rm(repo.path, { recursive: true, force: true }).catch(() => {});
  }
  const checkoutsDir = join(dataDir, 'workspace-checkouts');
  await removeMatchingPrefixes(checkoutsDir, [safeSegment(repo.id)]);
  const cacheDir = join(dataDir, 'npm-cache', sanitizeCacheKey(repo.id));
  await rm(cacheDir, { recursive: true, force: true }).catch(() => {});
  del('repos', repo.id);
}

/** Delete an empty project (after repos have been deleted) and clean all remaining project state and metadata directories. */
export async function deleteProjectCascade(project: Row): Promise<void> {
  for (const w of all('workflows').filter((x) => x.projectId === project.id)) {
    for (const trig of all('triggers')) {
      if (String(trig.id || '').split(':')[0] === w.id) del('triggers', trig.id);
    }
    del('workflows', w.id);
  }
  for (const res of all('resources').filter((x) => x.projectId === project.id)) {
    if (res.path) await rm(res.path, { force: true }).catch(() => {});
    del('resources', res.id);
  }
  for (const a of all('agents').filter((x) => x.projectId === project.id)) {
    del('agents', a.id);
  }
  for (const c of all('changes').filter((x) => x.projectId === project.id)) {
    await deleteChangeCascade(c);
  }
  for (const j of all('jobs').filter((x) => x.projectId === project.id)) {
    await deleteJobCascade(j, { skipGitCleanup: true });
  }
  for (const t of all('projectThreads').filter((x) => x.projectId === project.id)) {
    await deleteProjectThreadCascade(t);
  }
  for (const r of all('projectRuns').filter((x) => x.projectId === project.id)) {
    deleteEventsForJob(r.id);
    del('projectRuns', r.id);
  }
  for (const m of all('projectMessages').filter((x) => x.projectId === project.id)) {
    del('projectMessages', m.id);
  }
  for (const s of all('workspaceSessions').filter((x) => x.projectId === project.id)) {
    await deleteWorkspaceSessionCascade(s);
  }
  for (const t of all('workspaceTurns').filter((x) => x.projectId === project.id)) {
    del('workspaceLeases', t.id);
    del('workspaceTurns', t.id);
  }
  for (const a of all('workspaceApprovals').filter((x) => x.projectId === project.id)) del('workspaceApprovals', a.id);
  for (const d of all('workspaceDeliveries').filter((x) => x.projectId === project.id)) del('workspaceDeliveries', d.id);
  for (const e of all('workspaceMemoryEdits').filter((x) => x.projectId === project.id)) del('workspaceMemoryEdits', e.id);
  for (const s of all('workspaceScopes').filter((x) => x.projectId === project.id)) del('workspaceScopes', s.id);
  for (const m of all('workspaceMigrations').filter((x) => x.id === project.id || x.projectId === project.id)) del('workspaceMigrations', m.id);
  for (const w of all('agentWatches').filter((x) => x.projectId === project.id)) del('agentWatches', w.id);
  for (const dep of all('deployments').concat(all('previews')).filter((d) => d.projectId === project.id)) {
    await removeDeployment(dep.id).catch(() => {});
  }
  for (const g of all('previewGrants')) {
    const dep = g.deploymentId ? get('deployments', g.deploymentId) || get('previews', g.deploymentId) : undefined;
    if (g.projectId === project.id || (!dep && g.deploymentProjectId === project.id)) del('previewGrants', g.id);
  }
  for (const ext of all('externalDeployments').filter((x) => x.projectId === project.id)) {
    await deleteExternalDeploymentCascade(ext);
  }
  for (const op of all('externalOperations').filter((x) => x.projectId === project.id)) {
    await rm(join(dataDir, 'external-runs', op.id), { recursive: true, force: true }).catch(() => {});
    del('externalOperations', op.id);
  }
  for (const conn of all('externalConnections').filter((x) => x.projectId === project.id)) {
    del('externalConnections', conn.id);
  }

  if (SAFE_ID_RE.test(project.id)) {
    await removeMatchingPrefixes(join(dataDir, 'project-metadata'), [project.id]);
    const metaDir = projectMetadataPath(project.id);
    if (existsSync(metaDir)) await rm(metaDir, { recursive: true, force: true }).catch(() => {});
  }
  await rm(memoryRoot(project.id), { recursive: true, force: true }).catch(() => {});
  del('projects', project.id);
}
