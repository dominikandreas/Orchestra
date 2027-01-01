import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { audit, all, get, put, del, transaction, type Row } from '../store.js';
import {
  resolvePreviewSubdomainForCreate,
  resolvePreviewSubdomainForUpdate,
  revokePreviewGrantsForTarget,
  type PreviewTargetRef
} from '../deployment-preview-settings.js';
import { httpError } from '../http-error.js';
import { command, createWorktree, revision, locked, branches, git, onBranchUpdated } from '../git.js';
import { defaultSandboxImage } from '../sandbox-image.js';
import { IMAGE_REGEX } from '../../shared/project-setup.js';
export { IMAGE_REGEX };
export const DOCKER_CONTAINER_ID = /^[a-f0-9]{64}$/;
export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LAST_USED_THROTTLE_MS = 60_000;

export type DeploymentOptions = {
  branch?: string;
  publicAccess?: boolean;
  lifetimeMinutes?: number;
  customName?: string | null;
  previewSubdomain?: string | null;
  dashboardHost?: unknown;
  supersedesDeploymentId?: string;
  actorId?: string;
};

type DeploymentClosedListener = (id: string) => void;
const deploymentClosedListeners: DeploymentClosedListener[] = [];

export function onDeploymentClosed(listener: DeploymentClosedListener): void {
  deploymentClosedListeners.push(listener);
}

function emitDeploymentClosed(id: string): void {
  for (const listener of deploymentClosedListeners) {
    try {
      listener(id);
    } catch {}
  }
}

export const lastUsedSeenAt = new Map<string, number>();
const lastUsedPersistedAt = new Map<string, number>();

function recordDeploymentLastUsed(id: string, now = Date.now()) {
  lastUsedSeenAt.set(id, now);
  lastUsedPersistedAt.set(id, now);
}

export function clearDeploymentLastUsed(id: string) {
  lastUsedSeenAt.delete(id);
  lastUsedPersistedAt.delete(id);
}

export function touchDeploymentLastUsed(p: Row, now = Date.now()) {
  lastUsedSeenAt.set(p.id, now);
  const lastPersisted = lastUsedPersistedAt.get(p.id) ?? (typeof p.lastUsed === 'number' ? p.lastUsed : 0);
  if (now - lastPersisted >= LAST_USED_THROTTLE_MS) {
    lastUsedPersistedAt.set(p.id, now);
    put('deployments', { id: p.id, lastUsed: now });
  }
}

async function runAndWaitForDeploymentContainer(params: {
  deploymentId: string;
  name: string;
  repoId: string;
  branch: string;
  path: string;
  containerPort: number;
  image: string;
  previewCommand: string;
  timeoutMessage: string;
}): Promise<{ port: number; containerId: string | null; containerPort: number }> {
  const id = await command('docker', [
    'run', '-d',
    '--name', params.name,
    '--label', 'relay.managed=true',
    '--label', `relay.deployment=${params.deploymentId}`,
    '--label', `relay.repo=${params.repoId}`,
    '--label', `relay.branch=${params.branch}`,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--init',
    '--pids-limit=1024',
    '--memory=4g',
    '--cpus=2',
    '--user', `${process.getuid?.() || 1000}:${process.getgid?.() || 1000}`,
    '-p', `127.0.0.1::${params.containerPort}`,
    '--mount', `type=bind,source=${params.path},target=/workspace`,
    '--mount', `type=bind,source=${params.path}/.git,target=/workspace/.git,readonly`,
    '-w', '/workspace',
    '-e', 'HOME=/tmp',
    params.image,
    'bash', '-lc', params.previewCommand
  ], undefined, 180000);

  const port = Number((await command('docker', ['port', params.name, `${params.containerPort}/tcp`])).split(':').at(-1));
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(1000) });
      ready = r.status < 500;
      if (ready) break;
    } catch {}
    await new Promise(r => setTimeout(r, 1000));
  }
  if (!ready) throw Error(params.timeoutMessage);
  return { port, containerId: DOCKER_CONTAINER_ID.test(id) ? id : null, containerPort: params.containerPort };
}

export async function prepareDeploymentStart(
  repo: Row,
  job: Row | undefined,
  userId: string,
  branchOrOpts?: string | DeploymentOptions,
  existingId?: string
) {
  if (!repo.previewCommand) throw Object.assign(Error('Set a deployment/preview command in repository settings first.'), { statusCode: 400 });
  const image = repo.image || defaultSandboxImage();
  if (!IMAGE_REGEX.test(image)) throw Object.assign(Error('Invalid container image in repository settings.'), { statusCode: 400 });
  const containerPort = Number(repo.port) || 5173;

  let branch: string | undefined;
  let lifetimeMinutes = 30;
  let customName: string | undefined;
  let previewSubdomain: string | null | undefined;
  let dashboardHost: unknown;
  let supersedesDeploymentId: string | undefined;

  if (typeof branchOrOpts === 'string') {
    branch = branchOrOpts;
  } else if (branchOrOpts) {
    branch = branchOrOpts.branch;
    if (branchOrOpts.lifetimeMinutes !== undefined) lifetimeMinutes = branchOrOpts.lifetimeMinutes;
    customName = branchOrOpts.customName?.trim() || undefined;
    previewSubdomain = branchOrOpts.previewSubdomain;
    dashboardHost = branchOrOpts.dashboardHost;
    supersedesDeploymentId = branchOrOpts.supersedesDeploymentId;
  }

  const excludeTarget: PreviewTargetRef | undefined = existingId
    ? { kind: 'deployment', id: existingId }
    : supersedesDeploymentId
      ? { kind: 'deployment', id: supersedesDeploymentId }
      : undefined;

  // Pre-validate explicit subdomain before running git revision checks.
  resolvePreviewSubdomainForCreate({
    previewSubdomain,
    customName,
    dashboardHost,
    exclude: excludeTarget
  });

  let targetBranch = branch || (job?.sourceBranch && job.sourceBranch !== 'auto' ? job.sourceBranch : undefined) || repo.base || 'main';
  let targetSha: string | undefined;
  try {
    targetSha = await revision(repo, targetBranch);
  } catch {
    if (!branch) {
      const allB: string[] = await branches(repo).catch(() => []);
      if (allB.length > 0) {
        targetBranch = allB.includes(targetBranch) ? targetBranch : (allB.includes(repo.base) ? repo.base : allB[0]);
        targetSha = await revision(repo, targetBranch).catch(() => undefined);
      }
    }
  }
  if (!targetSha) throw Object.assign(Error(`Branch "${targetBranch}" not found in repository`), { statusCode: 400 });

  const now = Date.now();
  const p = transaction(() => {
    const resolvedSubdomain = resolvePreviewSubdomainForCreate({
      previewSubdomain,
      customName,
      dashboardHost,
      exclude: excludeTarget
    });
    // Inherit at commit so a concurrent disable during git/docker work isn't
    // undone by restarting from an old snapshot.
    const previous = excludeTarget && get('deployments', excludeTarget.id);
    const requested = typeof branchOrOpts === 'object' ? branchOrOpts.publicAccess : undefined;
    const publicAccess = (requested ?? previous?.publicAccess) === true;
    const accessChanged = publicAccess !== (previous?.publicAccess === true);
    if (existingId && accessChanged) revokePreviewGrantsForTarget({ kind: 'deployment', id: existingId });
    if (supersedesDeploymentId && supersedesDeploymentId !== existingId) {
      if (previous?.previewSubdomain != null) {
        put('deployments', { id: supersedesDeploymentId, previewSubdomain: null });
      }
      revokePreviewGrantsForTarget({ kind: 'deployment', id: supersedesDeploymentId });
    }
    const created = put('deployments', {
      ...(existingId ? { id: existingId } : {}),
      repoId: repo.id,
      projectId: repo.projectId,
      jobId: job?.id,
      branch: targetBranch,
      sha: targetSha,
      userId,
      status: 'starting',
      publicAccess,
      lifetimeMinutes,
      customName: customName ?? (existingId ? null : undefined),
      previewSubdomain: resolvedSubdomain,
      error: null,
      lastUsed: now
    });
    if (accessChanged || (!existingId && publicAccess)) {
      const actorId = typeof branchOrOpts === 'object' ? branchOrOpts.actorId : undefined;
      audit(actorId ?? userId, publicAccess ? 'deployment.publicAccess.enable' : 'deployment.publicAccess.disable', created.id);
    }
    return created;
  });
  recordDeploymentLastUsed(p.id, now);

  return { deployment: p, image, containerPort };
}

export async function launchDeploymentContainer(
  deployment: Row,
  repo: Row,
  job?: Row,
  image = repo.image || defaultSandboxImage(),
  containerPort = Number(repo.port) || 5173
) {
  const name = `relay-deploy-${deployment.id}`;
  try {
    const path = job?.path || await locked(repo.id, () => createWorktree(repo, `deploy-${deployment.id}`, deployment.branch));
    await command('docker', ['rm', '-f', name]).catch(() => {});
    const endpoint = await runAndWaitForDeploymentContainer({
      deploymentId: deployment.id,
      name,
      repoId: repo.id,
      branch: deployment.branch,
      path,
      containerPort,
      image,
      previewCommand: repo.previewCommand,
      timeoutMessage: 'Deployment did not become ready within 60 seconds. Check container logs.'
    });
    return put('deployments', {
      id: deployment.id,
      status: 'running',
      previewInstance: randomUUID(),
      ...endpoint,
      name,
      path,
      branch: deployment.branch,
      sha: deployment.sha,
      error: null
    });
  } catch (e) {
    put('deployments', { id: deployment.id, status: 'failed', name, error: String(e) });
    throw e;
  }
}

export async function startDeployment(
  repo: Row,
  job: Row | undefined,
  userId: string,
  branchOrOpts?: string | DeploymentOptions
) {
  const prepared = await prepareDeploymentStart(repo, job, userId, branchOrOpts);
  return launchDeploymentContainer(
    prepared.deployment,
    repo,
    job,
    prepared.image,
    prepared.containerPort
  );
}

export async function updateDeployment(deploymentId: string, newSha?: string) {
  const d = get('deployments', deploymentId);
  if (!d || !d.path || !d.branch) return;
  if (['stopped'].includes(d.status)) return;
  const repo = get('repos', d.repoId);
  if (!repo) return;

  const currentSha = newSha || await revision(repo, d.branch).catch(() => undefined);
  if (!currentSha || currentSha === d.sha) return;

  put('deployments', { id: d.id, status: 'starting', error: null });
  try {
    if (!repo.previewCommand) throw Object.assign(Error('Set a deployment/preview command in repository settings first.'), { statusCode: 400 });
    const image = repo.image || defaultSandboxImage();
    if (!IMAGE_REGEX.test(image)) throw Object.assign(Error('Invalid container image in repository settings.'), { statusCode: 400 });
    const containerPort = Number(repo.port) || 5173;

    let wtPath = d.path;
    await locked(repo.id, async () => {
      if (!existsSync(wtPath)) {
        wtPath = await createWorktree(repo, `deploy-${d.id}`, d.branch);
        put('deployments', { id: d.id, path: wtPath });
      }
      await git(wtPath, 'reset', '--hard', currentSha);
      await git(wtPath, 'clean', '-fd');
      put('deployments', { id: d.id, sha: currentSha });
    });

    emitDeploymentClosed(d.id);
    if (d.name) {
      await command('docker', ['rm', '-f', d.name]).catch(() => {});
    }
    const name = d.name || `relay-deploy-${d.id}`;
    const endpoint = await runAndWaitForDeploymentContainer({
      deploymentId: d.id,
      name,
      repoId: repo.id,
      branch: d.branch,
      path: wtPath,
      containerPort,
      image,
      previewCommand: repo.previewCommand,
      timeoutMessage: 'Deployment did not become ready within 60 seconds after branch update.'
    });
    const now = Date.now();
    recordDeploymentLastUsed(d.id, now);
    return put('deployments', { id: d.id, status: 'running', previewInstance: randomUUID(), ...endpoint, name, path: wtPath, branch: d.branch, sha: currentSha, error: null, lastUsed: now });
  } catch (e) {
    put('deployments', { id: d.id, status: 'failed', error: String(e) });
  }
}

export function notifyBranchUpdated(repoId: string, branchName: string) {
  const repo = get('repos', repoId);
  const matching = all('deployments').filter(d =>
    d.repoId === repoId &&
    (d.branch === branchName || (!d.branch && branchName === repo?.base)) &&
    ['running', 'starting'].includes(d.status)
  );
  for (const d of matching) {
    void updateDeployment(d.id).catch(() => {});
  }
}
onBranchUpdated(notifyBranchUpdated);

export async function syncDeployments() {
  const active = all('deployments').filter(d => d.status === 'running' && d.branch);
  for (const d of active) {
    const repo = get('repos', d.repoId);
    if (!repo) continue;
    try {
      const currentSha = await revision(repo, d.branch);
      if (currentSha && d.sha && currentSha !== d.sha) {
        void updateDeployment(d.id, currentSha).catch(() => {});
      }
    } catch {}
  }
}

export async function stopDeployment(id: string) {
  emitDeploymentClosed(id);
  const p = get('deployments', id);
  if (p) put('deployments', { id, previewInstance: null });
  if (p?.name) await command('docker', ['rm', '-f', p.name]).catch(() => {});
  clearDeploymentLastUsed(id);
  return put('deployments', { id, status: 'stopped' });
}

export async function prepareDeploymentRestart(id: string, options?: Pick<DeploymentOptions, 'publicAccess' | 'actorId'>) {
  const p = get('deployments', id);
  if (!p) throw Error('Deployment not found');
  const repo = get('repos', p.repoId);
  if (!repo) throw Error('Repository not found');
  const job = p.jobId ? get('jobs', p.jobId) : undefined;
  emitDeploymentClosed(p.id);
  put('deployments', { id, previewInstance: null });
  if (p.name) await command('docker', ['rm', '-f', p.name]).catch(() => {});
  const prepared = await prepareDeploymentStart(
    repo,
    job,
    p.userId,
    {
      branch: p.branch,
      publicAccess: options?.publicAccess,
      actorId: options?.actorId,
      lifetimeMinutes: p.lifetimeMinutes,
      customName: p.customName ?? undefined,
      previewSubdomain: p.previewSubdomain ?? null
    },
    p.id
  );
  return { ...prepared, repo, job };
}

export async function restartDeployment(id: string) {
  const prepared = await prepareDeploymentRestart(id);
  return launchDeploymentContainer(
    prepared.deployment,
    prepared.repo,
    prepared.job,
    prepared.image,
    prepared.containerPort
  );
}

export async function configureDeployment(
  id: string,
  config: { publicAccess?: boolean; branch?: string; lifetimeMinutes?: number; customName?: string | null; previewSubdomain?: string | null },
  opts?: { dashboardHost?: unknown; actorId?: string }
) {
  const d = get('deployments', id);
  if (!d) throw httpError(404, 'Deployment not found');
  const repo = get('repos', d.repoId);
  if (!repo) throw Error('Repository not found');

  if (config.previewSubdomain !== undefined) {
    resolvePreviewSubdomainForUpdate({
      previewSubdomain: config.previewSubdomain,
      dashboardHost: opts?.dashboardHost,
      self: { kind: 'deployment', id: d.id }
    });
  }

  let branchChanged = false;
  let targetSha: string | undefined;
  if (config.branch && config.branch !== d.branch) {
    targetSha = await revision(repo, config.branch).catch(() => undefined);
    if (!targetSha) throw Error(`Branch "${config.branch}" not found in repository`);
    branchChanged = true;
  }

  const shouldUpdateRunning = transaction(() => {
    const fresh = get('deployments', id);
    if (!fresh) throw httpError(404, 'Deployment not found');

    const patch: { id: string } & Record<string, any> = { id: fresh.id };
    if (config.publicAccess !== undefined && config.publicAccess !== (fresh.publicAccess === true)) {
      patch.publicAccess = config.publicAccess === true;
      revokePreviewGrantsForTarget({ kind: 'deployment', id });
      if (opts?.actorId) audit(opts.actorId, patch.publicAccess ? 'deployment.publicAccess.enable' : 'deployment.publicAccess.disable', id);
    }
    if (config.lifetimeMinutes !== undefined) {
      patch.lifetimeMinutes = config.lifetimeMinutes;
    }
    if (config.customName !== undefined) {
      patch.customName = config.customName ? config.customName.trim() || null : null;
    }
    if (config.previewSubdomain !== undefined) {
      const resolvedSubdomain = resolvePreviewSubdomainForUpdate({
        previewSubdomain: config.previewSubdomain,
        dashboardHost: opts?.dashboardHost,
        self: { kind: 'deployment', id: fresh.id }
      });
      patch.previewSubdomain = resolvedSubdomain;
      if ((fresh.previewSubdomain ?? null) !== resolvedSubdomain) {
        revokePreviewGrantsForTarget({ kind: 'deployment', id: fresh.id });
      }
    }
    const willUpdateRunning = branchChanged && fresh.status === 'running' && Boolean(fresh.path);
    if (branchChanged && targetSha) {
      patch.branch = config.branch;
      // Do not pre-overwrite d.sha when updateDeployment will run and compare SHAs.
      if (!willUpdateRunning) {
        patch.sha = targetSha;
      }
    }
    put('deployments', patch);
    return willUpdateRunning;
  });

  if (shouldUpdateRunning && targetSha) {
    void updateDeployment(id, targetSha).catch(() => {});
  }

  return get('deployments', id);
}

export async function removeDeployment(id: string) {
  emitDeploymentClosed(id);
  const p = get('deployments', id);
  if (!p) return { ok: true };
  put('deployments', { id, previewInstance: null });
  if (p.name) {
    await command('docker', ['rm', '-f', p.name]).catch(() => {});
  }
  const repo = get('repos', p.repoId);
  const owningJob = p.jobId ? get('jobs', p.jobId) : undefined;
  const isSharedJobWorktree = Boolean(owningJob?.path && p.path && owningJob.path === p.path);
  const worktreePath = !isSharedJobWorktree ? p.path : undefined;
  if (repo?.path && existsSync(repo.path)) {
    await locked(repo.id, async () => {
      if (worktreePath && existsSync(worktreePath)) {
        await git(repo.path, 'worktree', 'remove', '--force', worktreePath).catch(() => {});
        await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
      }
      await git(repo.path, 'worktree', 'prune').catch(() => {});
      await git(repo.path, 'branch', '-D', `relay/deploy-${p.id}`).catch(() => {});
    });
  } else if (worktreePath && existsSync(worktreePath)) {
    await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
  }
  clearDeploymentLastUsed(id);
  del('deployments', id);
  for (const g of all('previewGrants').filter(g => g.deploymentId === id || g.previewId === id)) {
    del('previewGrants', g.id);
  }
  return { ok: true, id };
}

export async function cleanupStoppedDeployments(projectId?: string) {
  const target = all('deployments').filter(d =>
    (!projectId || projectId === 'all' || d.projectId === projectId) &&
    ['stopped', 'failed'].includes(d.status)
  );
  let count = 0;
  for (const d of target) {
    await removeDeployment(d.id).catch(() => {});
    count++;
  }
  return { ok: true, count, removed: count };
}

