import { existsSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { transaction, all, del, deleteEventsForJob, get, put, dataDir, type Row } from './store.js';
import { detachWorktreesOnBranch, git, locked, worktreeBranchName } from './git.js';
import { removeConsole } from './consoles.js';
import { removeDeployment } from './deployments.js';
import { sanitizeCacheKey, stopSandbox } from './docker.js';
import { memoryRoot } from './workspace-data.js';
import { projectMetadataPath } from './project-metadata.js';

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/;
const WATCH_TARGET_FIELDS = ['jobIds', 'pipelineIds', 'workflowIds', 'subagentSessionIds', 'actionIds', 'releaseIds'] as const;

function safeSegment(id: string): string {
  return encodeURIComponent(String(id || ''));
}

function safeJoin(base: string, id: string): string | undefined {
  return SAFE_ID_RE.test(id) ? join(base, id) : undefined;
}

function pruneWatchTargets(field: 'jobIds' | 'pipelineIds', targetId: string): void {
  for (const w of all('agentWatches')) {
    const list = w[field];
    if (!Array.isArray(list) || !list.includes(targetId)) continue;
    const filtered = list.filter((x: string) => x !== targetId);
    const nextWatch = { ...w, [field]: filtered };
    const hasAnyTarget = WATCH_TARGET_FIELDS.some((k) => Array.isArray(nextWatch[k]) && nextWatch[k].length > 0);
    if (!hasAnyTarget && w.status === 'watching') {
      del('agentWatches', w.id);
    } else {
      put('agentWatches', { id: w.id, [field]: filtered });
    }
  }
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

/** Delete a workspace session and all associated turns, approvals, deliveries, leases, processes, events, and Pi files. */
export async function deleteWorkspaceSessionCascade(session: Row): Promise<void> {
  const turns = all('workspaceTurns').filter((t) => t.sessionId === session.id);
  const turnIds = new Set(turns.map((t) => t.id));
  await Promise.allSettled(
    turns.filter((t) => t.container).map((t) => stopSandbox(t.container))
  );
  for (const t of turns) {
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
  for (const child of all('workspaceSessions').filter((c) => c.parentSessionId === session.id)) {
    put('workspaceSessions', { id: child.id, parentSessionId: null });
  }
  for (const forkChild of all('workspaceSessions').filter((c) => c.forkedFromSessionId === session.id)) {
    put('workspaceSessions', { id: forkChild.id, forkedFromSessionId: null });
  }
  // Preserve audit/release/action records when a session is deleted by unlinking session references.
  for (const act of all('adminActions').filter((a) => a.workspaceSessionId === session.id)) {
    put('adminActions', { id: act.id, workspaceSessionId: null, workspaceTurnId: null });
  }
  deleteEventsForJob(session.id);
  const wsDir = safeJoin(join(dataDir, 'workspace-sessions'), session.id);
  if (wsDir) {
    await rm(wsDir, { recursive: true, force: true }).catch(() => {});
  }
  del('workspaceSessions', session.id);
}

/** Delete a job and all associated worktrees, containers, session files, events, reviews, and checks. */
export async function deleteJobCascade(job: Row, options?: { skipGitCleanup?: boolean }): Promise<void> {
  await Promise.allSettled([
    stopSandbox(`relay-job-${job.id}`),
    stopSandbox(`relay-test-${job.id}`),
  ]);

  const linkedDeployments = all('deployments').filter((d) => d.jobId === job.id);
  for (const dep of linkedDeployments) {
    await removeDeployment(dep.id).catch(() => {});
  }

  const repo = job.repoId ? get('repos', job.repoId) : undefined;
  const defaultWorktree = safeJoin(join(dataDir, 'worktrees'), job.id);
  if (!options?.skipGitCleanup && repo?.path && existsSync(repo.path)) {
    await locked(repo.id, async () => {
      if (job.path && existsSync(job.path)) {
        await git(repo.path, 'worktree', 'remove', '--force', job.path).catch(() => {});
        await rm(job.path, { recursive: true, force: true }).catch(() => {});
      }
      if (defaultWorktree && job.path !== defaultWorktree && existsSync(defaultWorktree)) {
        await rm(defaultWorktree, { recursive: true, force: true }).catch(() => {});
      }
      await git(repo.path, 'worktree', 'prune').catch(() => {});
      if (SAFE_ID_RE.test(job.id)) {
        const candidateBranches = new Set<string>();
        if (job.title) candidateBranches.add(worktreeBranchName(job.id, job.title));
        candidateBranches.add(`relay/${job.id}`);
        for (const branch of candidateBranches) {
          if (!branch.startsWith('relay/') || branch === repo.base) continue;
          const referencedByChange = all('changes').some(
            (c) => c.repoId === repo.id && (c.source === branch || c.target === branch)
          );
          const referencedByDeployment = all('deployments').some(
            (d) => d.repoId === repo.id && d.branch === branch
          );
          if (referencedByChange || referencedByDeployment) continue;
          await detachWorktreesOnBranch(repo.path, branch).catch(() => {});
          await git(repo.path, 'branch', '-D', '--end-of-options', branch).catch(() => {});
        }
      }
    }).catch(() => {});
  } else {
    if (job.path && existsSync(job.path)) {
      await rm(job.path, { recursive: true, force: true }).catch(() => {});
    }
    if (defaultWorktree && job.path !== defaultWorktree && existsSync(defaultWorktree)) {
      await rm(defaultWorktree, { recursive: true, force: true }).catch(() => {});
    }
  }

  const sessionDir = safeJoin(join(dataDir, 'sessions'), job.id);
  if (sessionDir) {
    await rm(sessionDir, { recursive: true, force: true }).catch(() => {});
  }
  for (const ck of all('checks').filter((x) => x.jobId === job.id)) del('checks', ck.id);
  for (const rv of all('reviews').filter((x) => x.jobId === job.id)) del('reviews', rv.id);
  for (const a of all('adminActions').filter((x) => x.jobId === job.id)) del('adminActions', a.id);
  for (const w of all('agentWatches').filter((x) => x.jobId === job.id)) del('agentWatches', w.id);
  pruneWatchTargets('jobIds', job.id);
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
  for (const s of all('workspaceSessions').filter((x) => x.changeId === change.id)) {
    await deleteWorkspaceSessionCascade(s);
  }
  for (const j of all('jobs').filter((x) => x.changeId === change.id)) {
    put('jobs', { id: j.id, changeId: null });
  }
  for (const con of all('consoles').filter((x) => x.lastCreatedChangeId === change.id || x.changeId === change.id)) {
    put('consoles', {
      id: con.id,
      ...(con.lastCreatedChangeId === change.id ? { lastCreatedChangeId: null } : {}),
      ...(con.changeId === change.id ? { changeId: null } : {})
    });
  }
  pruneWatchTargets('pipelineIds', change.id);

  const repo = change.repoId ? get('repos', change.repoId) : undefined;
  if (repo?.path && existsSync(repo.path) && change.source?.startsWith('relay/') && change.source !== repo.base) {
    await locked(repo.id, async () => {
      const referencedByChange = all('changes').some(
        (c) => c.id !== change.id && c.repoId === repo.id && (c.source === change.source || c.target === change.source)
      );
      const referencedByDeployment = all('deployments').some(
        (d) => d.repoId === repo.id && d.branch === change.source
      );
      if (!referencedByChange && !referencedByDeployment) {
        await detachWorktreesOnBranch(repo.path, change.source).catch(() => {});
        await git(repo.path, 'branch', '-D', '--end-of-options', change.source).catch(() => {});
      }
    }).catch(() => {});
  }

  del('changes', change.id);
}

async function deleteExternalOperationDirs(opId: string): Promise<void> {
  const dir = safeJoin(join(dataDir, 'external-runs'), opId);
  if (dir) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function deleteExternalDeploymentCascade(ext: Row): Promise<void> {
  // Remove records synchronously before yielding for filesystem cleanup.
  const dirs: Promise<void>[] = [];
  for (const op of all('externalOperations').filter((x) => x.deploymentId === ext.id)) {
    dirs.push(deleteExternalOperationDirs(op.id));
    del('externalOperations', op.id);
  }
  for (const conn of all('externalConnections').filter((x) => x.deploymentId === ext.id)) {
    del('externalConnections', conn.id);
  }
  del('externalDeployments', ext.id);
  await Promise.all(dirs);
}

/** Delete a repository and all associated changes, jobs, deployments, workflows, workspace checkouts, and caches. */
export async function deleteRepoCascade(repo: Row): Promise<void> {
  for (const dep of all('deployments').filter((d) => d.repoId === repo.id)) {
    await removeDeployment(dep.id).catch(() => {});
  }
  for (const con of all('consoles').filter((c) => c.repoId === repo.id)) {
    await removeConsole(con.id).catch(() => {});
  }
  for (const ext of all('externalDeployments').filter((x) => x.repoId === repo.id)) {
    await deleteExternalDeploymentCascade(ext);
  }
  for (const op of all('externalOperations').filter((x) => x.repoId === repo.id)) {
    await deleteExternalOperationDirs(op.id);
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
  const cacheKey = sanitizeCacheKey(repo.id);
  await Promise.all([
    rm(join(dataDir, 'bun-cache', cacheKey), { recursive: true, force: true }).catch(() => {}),
    rm(join(dataDir, 'npm-cache', cacheKey), { recursive: true, force: true }).catch(() => {})
  ]);
  transaction(() => {
    const setup = get('projectSetups', repo.projectId);
    if (setup) {
      delete setup.repos[repo.id];
      for (const map of [setup.verifications, setup.externalDeployments]) {
        for (const key of Object.keys(map)) if (map[key].repoId === repo.id) delete map[key];
      }
      setup.followUps = setup.followUps.filter((p: { repoId?: string }) => p.repoId !== repo.id);
      put('projectSetups', setup);
    }
    del('repos', repo.id);
  });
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
  for (const s of all('mcpServers').filter((x) => x.projectId === project.id)) {
    del('mcpServers', s.id);
  }
  for (const c of all('changes').filter((x) => x.projectId === project.id)) {
    await deleteChangeCascade(c);
  }
  for (const j of all('jobs').filter((x) => x.projectId === project.id)) {
    await deleteJobCascade(j, { skipGitCleanup: true });
  }
  for (const s of all('workspaceSessions').filter((x) => x.projectId === project.id)) {
    await deleteWorkspaceSessionCascade(s);
  }
  const orphanTurns = all('workspaceTurns').filter((x) => x.projectId === project.id);
  await Promise.allSettled(
    orphanTurns.filter((t) => t.container).map((t) => stopSandbox(t.container))
  );
  for (const t of orphanTurns) {
    for (const p of all('workspaceProcesses').filter((x) => x.turnId === t.id)) {
      del('workspaceProcesses', p.id);
    }
    del('workspaceLeases', t.id);
    del('workspaceTurns', t.id);
  }
  for (const a of all('workspaceApprovals').filter((x) => x.projectId === project.id)) del('workspaceApprovals', a.id);
  for (const d of all('workspaceDeliveries').filter((x) => x.projectId === project.id)) del('workspaceDeliveries', d.id);
  for (const e of all('workspaceMemoryEdits').filter((x) => x.projectId === project.id)) del('workspaceMemoryEdits', e.id);
  for (const s of all('workspaceScopes').filter((x) => x.projectId === project.id)) del('workspaceScopes', s.id);
  for (const m of all('workspaceMigrations').filter((x) => x.id === project.id || x.projectId === project.id)) del('workspaceMigrations', m.id);
  for (const w of all('agentWatches').filter((x) => x.projectId === project.id)) del('agentWatches', w.id);
  for (const dep of all('deployments').filter((d) => d.projectId === project.id)) {
    await removeDeployment(dep.id).catch(() => {});
  }
  for (const con of all('consoles').filter((c) => c.projectId === project.id)) {
    await removeConsole(con.id).catch(() => {});
  }
  for (const g of all('previewGrants')) {
    const dep = g.deploymentId ? get('deployments', g.deploymentId) : undefined;
    const con = g.consoleId ? get('consoles', g.consoleId) : undefined;
    if (
      g.projectId === project.id ||
      (!dep && g.deploymentProjectId === project.id) ||
      (!con && g.consoleProjectId === project.id)
    ) {
      del('previewGrants', g.id);
    }
  }
  for (const ext of all('externalDeployments').filter((x) => x.projectId === project.id)) {
    await deleteExternalDeploymentCascade(ext);
  }
  for (const op of all('externalOperations').filter((x) => x.projectId === project.id)) {
    await deleteExternalOperationDirs(op.id);
    del('externalOperations', op.id);
  }
  for (const conn of all('externalConnections').filter((x) => x.projectId === project.id)) {
    del('externalConnections', conn.id);
  }

  for (const u of all('users')) {
    if (Array.isArray(u.projects) && u.projects.includes(project.id)) {
      put('users', { id: u.id, projects: u.projects.filter((id: string) => id !== project.id) });
    }
  }
  for (const c of all('connections')) {
    if (Array.isArray(c.projects) && c.projects.includes(project.id)) {
      put('connections', { id: c.id, projects: c.projects.filter((id: string) => id !== project.id) });
    }
  }
  const now = new Date().toISOString();
  for (const a of all('adminActions').filter((x) => x.projectId === project.id)) {
    if (a.status === 'awaiting_approval') {
      put('adminActions', { id: a.id, status: 'rejected', error: 'Project was deleted', decided: now, projectId: null });
    } else {
      put('adminActions', { id: a.id, projectId: null });
    }
  }

  if (SAFE_ID_RE.test(project.id)) {
    await removeMatchingPrefixes(join(dataDir, 'project-metadata'), [project.id]);
    const metaDir = projectMetadataPath(project.id);
    if (existsSync(metaDir)) await rm(metaDir, { recursive: true, force: true }).catch(() => {});
  }
  await rm(memoryRoot(project.id), { recursive: true, force: true }).catch(() => {});
  for (const f of all('findings')) if (f.projectId === project.id) del('findings', f.id);
  del('projectSetups', project.id);
  del('projects', project.id);
}
