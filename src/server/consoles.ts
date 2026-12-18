import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { startSandbox, stopSandbox } from './docker.js';
import { IMAGE_REGEX } from './deployments/lifecycle.js';
import {
  branches,
  command,
  createChange,
  createWorktree,
  emitBranchUpdated,
  git,
  locked,
  revision
} from './git.js';
import { httpError } from './http-error.js';
import { emitAutomation, stageJobChanges } from './jobs.js';
import { defaultSandboxImage } from './sandbox-image.js';
import { all, audit, dataDir, del, get, put, redact, transaction, type Row } from './store.js';
import {
  resolvePreviewSubdomainForCreate,
  resolvePreviewSubdomainForUpdate,
  revokePreviewGrantsForTarget
} from './deployment-preview-settings.js';
import type { DiffOptions } from './structured-diff.js';
import {
  structuredWorktreeDiff,
  structuredWorktreeFileDiff,
  worktreeDiff,
  type WorktreeDiffTarget
} from './worktree-diff.js';

const LAST_USED_THROTTLE_MS = 60_000;

export const consoleLastUsedSeenAt = new Map<string, number>();
const consoleLastUsedPersistedAt = new Map<string, number>();

type ConsoleClosedListener = (id: string) => void;
const consoleClosedListeners: ConsoleClosedListener[] = [];

export function onConsoleClosed(listener: ConsoleClosedListener): void {
  consoleClosedListeners.push(listener);
}

function emitConsoleClosed(id: string): void {
  for (const listener of consoleClosedListeners) {
    try {
      listener(id);
    } catch {}
  }
}

function recordConsoleLastUsed(id: string, now = Date.now()): void {
  consoleLastUsedSeenAt.set(id, now);
  consoleLastUsedPersistedAt.set(id, now);
}

export function clearConsoleLastUsed(id: string): void {
  consoleLastUsedSeenAt.delete(id);
  consoleLastUsedPersistedAt.delete(id);
}

export function touchConsoleLastUsed(c: Row, now = Date.now()): void {
  consoleLastUsedSeenAt.set(c.id, now);
  const lastPersisted = consoleLastUsedPersistedAt.get(c.id) ?? (typeof c.lastUsed === 'number' ? c.lastUsed : 0);
  if (now - lastPersisted >= LAST_USED_THROTTLE_MS) {
    consoleLastUsedPersistedAt.set(c.id, now);
    put('consoles', { id: c.id, lastUsed: now });
  }
}

export type StartConsoleOptions = {
  repo: Row;
  user: Row;
  change?: Row;
  job?: Row;
  branch?: string;
  sha?: string;
  customName?: string | null;
  previewSubdomain?: string | null;
  dashboardHost?: unknown;
  publishPort?: number | null;
  networkMode?: 'bridge' | 'none';
  lifetimeMinutes?: number;
};

function validateRefName(ref: string): void {
  if (!ref || ref.startsWith('-') || ref.includes('..') || ref.includes(':') || /[\x00-\x1f\s]/.test(ref)) {
    throw httpError(400, `Invalid branch or ref "${ref}"`);
  }
}

export async function resolveConsoleImage(repo: Row, job?: Row): Promise<string> {
  if (job?.imageId && typeof job.imageId === 'string' && IMAGE_REGEX.test(job.imageId)) {
    try {
      const inspectedId = (
        await command('docker', ['image', 'inspect', '--format', '{{.Id}}', job.imageId], undefined, 10000)
      ).trim();
      if (inspectedId && inspectedId === job.imageId) {
        return job.imageId;
      }
    } catch {}
  }
  if (job?.image && typeof job.image === 'string' && IMAGE_REGEX.test(job.image)) {
    return job.image;
  }
  const fallback = repo.image || defaultSandboxImage();
  if (!IMAGE_REGEX.test(fallback)) {
    throw httpError(400, 'Invalid container image in repository settings.');
  }
  return fallback;
}

async function resolveConsoleTarget(opts: StartConsoleOptions): Promise<{ branch: string; sha: string }> {
  const { repo, change, job } = opts;
  if (!repo.path || !existsSync(repo.path)) {
    throw httpError(400, 'Repository workspace is not ready');
  }

  let targetBranch = repo.base || 'main';
  let candidateSha: string | undefined;

  if (change) {
    targetBranch = change.source || repo.base || 'main';
    candidateSha = change.sourceSha || (change.source ? await revision(repo, change.source).catch(() => undefined) : undefined);
  } else if (job) {
    targetBranch = (job.sourceBranch && job.sourceBranch !== 'auto' ? job.sourceBranch : undefined) || repo.base || 'main';
    candidateSha =
      job.sourceSha ||
      (job.sourceBranch && job.sourceBranch !== 'auto' ? await revision(repo, job.sourceBranch).catch(() => undefined) : undefined) ||
      (await revision(repo, repo.base || 'main').catch(() => undefined));
  } else if (opts.sha) {
    if (opts.branch) validateRefName(opts.branch);
    targetBranch = opts.branch || repo.base || 'main';
    candidateSha = opts.sha;
  } else if (opts.branch) {
    validateRefName(opts.branch);
    targetBranch = opts.branch;
    candidateSha = await revision(repo, targetBranch).catch(() => undefined);
    if (!candidateSha) {
      throw httpError(400, `Branch "${targetBranch}" not found in repository`);
    }
  } else {
    candidateSha = await revision(repo, targetBranch).catch(() => undefined);
    if (!candidateSha) {
      const allB: string[] = await branches(repo).catch(() => []);
      if (allB.length > 0) {
        targetBranch = allB.includes(targetBranch) ? targetBranch : allB.includes(repo.base) ? repo.base : allB[0];
        candidateSha = await revision(repo, targetBranch).catch(() => undefined);
      }
    }
  }

  if (!candidateSha) {
    throw httpError(400, `Revision for "${targetBranch}" not found in repository`);
  }
  const verifiedSha = await git(repo.path, 'rev-parse', '--verify', '--end-of-options', `${candidateSha}^{commit}`).catch(() => '');
  if (!verifiedSha) {
    throw httpError(400, 'Target revision not found in repository');
  }
  return { branch: targetBranch, sha: verifiedSha };
}

function resolveDefaultPublishPort(repo: Row): number {
  const raw = Number(repo.port);
  return Number.isInteger(raw) && raw >= 1 && raw <= 65535 ? raw : 5173;
}

async function cleanupConsoleWorktree(repo: Row | undefined, worktreePath: string | undefined): Promise<void> {
  if (!worktreePath) return;
  if (repo?.path && existsSync(repo.path)) {
    await locked(repo.id, async () => {
      if (existsSync(worktreePath)) {
        await git(repo.path, 'worktree', 'remove', '--force', worktreePath).catch(() => {});
        await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
      }
      await git(repo.path, 'worktree', 'prune').catch(() => {});
    }).catch(() => {});
  } else if (existsSync(worktreePath)) {
    await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
  }
}

export async function startConsole(opts: StartConsoleOptions): Promise<Row> {
  const { repo, user, change, job } = opts;
  const networkMode: 'bridge' | 'none' = opts.networkMode === 'none' ? 'none' : 'bridge';
  let publishPort: number | null;
  if (networkMode === 'none') {
    if (opts.publishPort !== undefined && opts.publishPort !== null) {
      throw httpError(400, 'Cannot publish a port when networkMode is "none"');
    }
    publishPort = null;
  } else if (opts.publishPort === null) {
    publishPort = null;
  } else if (opts.publishPort === undefined) {
    publishPort = resolveDefaultPublishPort(repo);
  } else {
    if (!Number.isInteger(opts.publishPort) || opts.publishPort < 1 || opts.publishPort > 65535) {
      throw httpError(400, 'Invalid publishPort');
    }
    publishPort = opts.publishPort;
  }

  const lifetimeMinutes = opts.lifetimeMinutes !== undefined ? opts.lifetimeMinutes : 60;
  if (!Number.isInteger(lifetimeMinutes) || lifetimeMinutes < 0 || lifetimeMinutes > 525600) {
    throw httpError(400, 'Invalid lifetimeMinutes');
  }
  const customName = opts.customName ? opts.customName.trim() || undefined : undefined;
  resolvePreviewSubdomainForCreate({
    previewSubdomain: opts.previewSubdomain,
    customName,
    dashboardHost: opts.dashboardHost
  });
  const { branch, sha } = await resolveConsoleTarget(opts);
  const image = await resolveConsoleImage(repo, job);

  const id = randomUUID();
  const name = `relay-console-${id}`;
  const worktreeName = `console-${id}`;
  const worktreePath = join(dataDir, 'worktrees', worktreeName);
  const now = Date.now();

  transaction(() => {
    const resolvedSubdomain = resolvePreviewSubdomainForCreate({
      previewSubdomain: opts.previewSubdomain,
      customName,
      dashboardHost: opts.dashboardHost
    });
    put('consoles', {
      id,
      projectId: repo.projectId,
      repoId: repo.id,
      ...(change ? { changeId: change.id } : {}),
      ...(job ? { jobId: job.id } : {}),
      userId: user.id,
      branch,
      sha,
      ...(customName ? { customName } : {}),
      previewSubdomain: resolvedSubdomain,
      name,
      path: worktreePath,
      image,
      networkMode,
      publishPort,
      port: null,
      lifetimeMinutes,
      lastUsed: now,
      status: 'starting',
      error: null
    });
  });
  recordConsoleLastUsed(id, now);

  try {
    await locked(repo.id, async () => {
      const current = get('consoles', id);
      if (!current || current.status === 'stopped') return;
      await createWorktree(repo, worktreeName, sha, undefined, { detached: true });
    });

    const preStart = get('consoles', id);
    if (!preStart) {
      await cleanupConsoleWorktree(repo, worktreePath);
      throw httpError(409, 'Console was deleted while starting');
    }
    if (preStart.status === 'stopped') {
      return preStart;
    }

    await stopSandbox(name);
    const sandboxInfo = await startSandbox(name, worktreePath, image, false, {
      cacheKey: repo.self ? 'self' : repo.id,
      ...(publishPort !== null ? { publishPort } : {}),
      networkMode,
      extraLabels: {
        'relay.console': id,
        'relay.repo': repo.id,
        'relay.project': repo.projectId
      }
    });

    const latest = get('consoles', id);
    if (!latest) {
      await stopSandbox(name);
      await cleanupConsoleWorktree(repo, worktreePath);
      throw httpError(409, 'Console was deleted while starting');
    }
    if (latest.status === 'stopped') {
      await stopSandbox(name);
      return latest;
    }

    const finishNow = Date.now();
    recordConsoleLastUsed(id, finishNow);
    return put('consoles', {
      id,
      status: 'running',
      ...(sandboxInfo.imageId ? { imageId: sandboxInfo.imageId } : {}),
      port: sandboxInfo.publishedPort ?? null,
      lastUsed: finishNow,
      error: null
    });
  } catch (e: any) {
    await stopSandbox(name);
    const current = get('consoles', id);
    if (!current) {
      await cleanupConsoleWorktree(repo, worktreePath);
      throw httpError(409, 'Console was deleted while starting');
    }
    if (current.status === 'stopped') {
      return current;
    }
    put('consoles', {
      id,
      status: 'failed',
      port: null,
      error: redact(e instanceof Error ? e.message : String(e))
    });
    if (e && typeof e.statusCode === 'number') throw e;
    throw httpError(500, redact(e instanceof Error ? e.message : String(e)));
  }
}

export async function stopConsole(id: string): Promise<Row> {
  const c = get('consoles', id);
  if (!c) throw httpError(404, 'Console not found');
  emitConsoleClosed(id);
  if (c.name) await stopSandbox(c.name);
  clearConsoleLastUsed(id);
  return put('consoles', { id, status: 'stopped', port: null });
}

export async function restartConsole(id: string): Promise<Row> {
  const c = get('consoles', id);
  if (!c) throw httpError(404, 'Console not found');
  if (c.status === 'starting') throw httpError(409, 'Console is already starting');
  const repo = get('repos', c.repoId);
  if (!repo) throw httpError(404, 'Repository not found');

  emitConsoleClosed(id);

  const networkMode: 'bridge' | 'none' = c.networkMode === 'none' ? 'none' : 'bridge';
  const publishPort = networkMode === 'none' ? null : typeof c.publishPort === 'number' ? c.publishPort : null;
  const image = c.image && IMAGE_REGEX.test(c.image) ? c.image : repo.image || defaultSandboxImage();
  if (!IMAGE_REGEX.test(image)) {
    throw httpError(400, 'Invalid container image in repository settings.');
  }

  const containerName = c.name || `relay-console-${id}`;
  const worktreeName = `console-${id}`;
  const wtPath = c.path || join(dataDir, 'worktrees', worktreeName);
  const now = Date.now();

  recordConsoleLastUsed(id, now);
  put('consoles', { id, status: 'starting', port: null, error: null, lastUsed: now });

  try {
    await locked(repo.id, async () => {
      const current = get('consoles', id);
      if (!current || current.status === 'stopped') return;
      if (!existsSync(wtPath) || !existsSync(join(wtPath, '.git'))) {
        if (!repo.path || !existsSync(repo.path)) {
          throw httpError(400, 'Repository workspace is not ready');
        }
        await createWorktree(repo, worktreeName, c.sha, undefined, { detached: true });
      }
    });

    const preStart = get('consoles', id);
    if (!preStart) {
      await cleanupConsoleWorktree(repo, wtPath);
      throw httpError(409, 'Console was deleted while restarting');
    }
    if (preStart.status === 'stopped') {
      return preStart;
    }

    await stopSandbox(containerName);
    const sandboxInfo = await startSandbox(containerName, wtPath, image, false, {
      cacheKey: repo.self ? 'self' : repo.id,
      ...(publishPort !== null ? { publishPort } : {}),
      networkMode,
      extraLabels: {
        'relay.console': id,
        'relay.repo': repo.id,
        'relay.project': repo.projectId
      }
    });

    const latest = get('consoles', id);
    if (!latest) {
      await stopSandbox(containerName);
      await cleanupConsoleWorktree(repo, wtPath);
      throw httpError(409, 'Console was deleted while restarting');
    }
    if (latest.status === 'stopped') {
      await stopSandbox(containerName);
      return latest;
    }

    const finishNow = Date.now();
    recordConsoleLastUsed(id, finishNow);
    return put('consoles', {
      id,
      status: 'running',
      name: containerName,
      path: wtPath,
      image,
      ...(sandboxInfo.imageId ? { imageId: sandboxInfo.imageId } : {}),
      port: sandboxInfo.publishedPort ?? null,
      lastUsed: finishNow,
      error: null
    });
  } catch (e: any) {
    await stopSandbox(containerName);
    const current = get('consoles', id);
    if (!current) {
      await cleanupConsoleWorktree(repo, wtPath);
      throw httpError(409, 'Console was deleted while restarting');
    }
    if (current.status === 'stopped') {
      return current;
    }
    put('consoles', {
      id,
      status: 'failed',
      port: null,
      error: redact(e instanceof Error ? e.message : String(e))
    });
    if (e && typeof e.statusCode === 'number') throw e;
    throw httpError(500, redact(e instanceof Error ? e.message : String(e)));
  }
}

export function configureConsole(
  id: string,
  config: { customName?: string | null; lifetimeMinutes?: number; previewSubdomain?: string | null },
  opts?: { dashboardHost?: unknown }
): Row {
  return transaction(() => {
    const c = get('consoles', id);
    if (!c) throw httpError(404, 'Console not found');
    const patch: { id: string } & Record<string, any> = { id: c.id };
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
        self: { kind: 'console', id: c.id }
      });
      patch.previewSubdomain = resolvedSubdomain;
      if ((c.previewSubdomain ?? null) !== resolvedSubdomain) {
        revokePreviewGrantsForTarget({ kind: 'console', id: c.id });
      }
    }
    return put('consoles', patch);
  });
}

export async function removeConsole(id: string): Promise<{ ok: true; id?: string }> {
  const c = get('consoles', id);
  if (!c) return { ok: true };
  emitConsoleClosed(id);
  clearConsoleLastUsed(id);
  // Delete DB row and grants before awaiting container/worktree teardown so concurrent
  // startConsole/restartConsole checks never observe a half-deleted row and write status="failed".
  del('consoles', id);
  for (const g of all('previewGrants').filter((grant) => grant.consoleId === id)) {
    del('previewGrants', g.id);
  }
  if (c.name) {
    await stopSandbox(c.name);
  }
  const repo = c.repoId ? get('repos', c.repoId) : undefined;
  const fallbackWt = join(dataDir, 'worktrees', `console-${id}`);
  const wtPath = c.path || (existsSync(fallbackWt) ? fallbackWt : undefined);
  await cleanupConsoleWorktree(repo, wtPath);
  return { ok: true, id };
}

export async function cleanupStoppedConsoles(projectId?: string) {
  const targets = all('consoles').filter(
    (c) => (!projectId || projectId === 'all' || c.projectId === projectId) && ['stopped', 'failed'].includes(c.status)
  );
  let count = 0;
  for (const c of targets) {
    await removeConsole(c.id).catch(() => {});
    count++;
  }
  return { ok: true, count, removed: count };
}

function consoleDiffTarget(c: Row): WorktreeDiffTarget {
  return {
    path: c.path,
    resolveBaseSha: async () => c.sha || null
  };
}

export async function consoleDiff(c: Row) {
  return worktreeDiff(consoleDiffTarget(c));
}

export async function structuredConsoleDiff(c: Row, options: DiffOptions = {}) {
  return structuredWorktreeDiff(consoleDiffTarget(c), options);
}

export async function structuredConsoleFileDiff(
  c: Row,
  path: string,
  options: Pick<DiffOptions, 'includeHidden'> = {}
) {
  return structuredWorktreeFileDiff(consoleDiffTarget(c), path, options);
}

export async function createChangeFromConsole(
  id: string,
  user: Row,
  options: { title?: string; target?: string } = {}
) {
  const c = get('consoles', id);
  if (!c) throw httpError(404, 'Console not found');
  const repo = get('repos', c.repoId);
  if (!repo || !repo.path || !existsSync(repo.path)) throw httpError(404, 'Repository not found');
  if (!c.path || !existsSync(c.path) || !existsSync(join(c.path, '.git'))) {
    throw httpError(400, 'Console workspace directory is missing.');
  }

  const targetBranch = options.target?.trim() || repo.base || 'main';
  validateRefName(targetBranch);
  await revision(repo, targetBranch).catch(() => {
    throw httpError(400, `Target branch "${targetBranch}" not found in repository`);
  });

  return locked(repo.id, async () => {
    const fresh = get('consoles', id);
    if (!fresh) throw httpError(404, 'Console not found');
    if (!fresh.path || !existsSync(fresh.path) || !existsSync(join(fresh.path, '.git'))) {
      throw httpError(400, 'Console workspace directory is missing.');
    }

    await stageJobChanges(fresh.path);
    const hasStaged = Boolean(await git(fresh.path, 'diff', '--cached', '--name-only'));
    const headBefore = await git(fresh.path, 'rev-parse', 'HEAD');
    if (!hasStaged && headBefore === fresh.sha) {
      throw httpError(400, 'No changes to create a change request from.');
    }

    const title = (options.title?.trim() || fresh.customName || `Console changes (${fresh.branch || repo.base || 'main'})`)
      .replace(/[\r\n]/g, ' ')
      .slice(0, 200);

    if (hasStaged) {
      const hasAuthor = await git(fresh.path, 'config', 'user.name').then(() => true, () => false);
      const commitArgs = hasAuthor
        ? ['commit', '-m', `Orchestra: ${title.slice(0, 120)}`]
        : [
            '-c',
            `user.name=${user.name || 'Orchestra'}`,
            '-c',
            'user.email=orchestra@localhost',
            'commit',
            '-m',
            `Orchestra: ${title.slice(0, 120)}`
          ];
      await git(fresh.path, ...commitArgs);
    }

    const newSha = await git(fresh.path, 'rev-parse', 'HEAD');
    let sourceBranch = '';
    for (let attempt = 0; attempt < 5; attempt++) {
      const suffix = attempt === 0 ? Date.now().toString(36) : `${Date.now().toString(36)}-${attempt}`;
      const candidate = `relay/console-${fresh.id.slice(0, 8)}-${suffix}`;
      const exists = await revision(repo, candidate).then(() => true, () => false);
      if (!exists) {
        sourceBranch = candidate;
        break;
      }
    }
    if (!sourceBranch) {
      sourceBranch = `relay/console-${fresh.id.slice(0, 8)}-${randomUUID().slice(0, 8)}`;
    }

    await git(repo.path, 'update-ref', `refs/heads/${sourceBranch}`, newSha, '0'.repeat(40));
    emitBranchUpdated(repo.id, sourceBranch);

    const change = await createChange(repo, sourceBranch, targetBranch, title, user.id);
    emitAutomation('change_created', change);
    const updatedConsole = put('consoles', {
      id: fresh.id,
      sha: newSha,
      lastCreatedChangeId: change.id
    });
    audit(user.id, 'console.create_change', fresh.id);
    return { ok: true, change, console: updatedConsole };
  });
}

export async function sweepIdleConsoles(now = Date.now()): Promise<string[]> {
  const stopped: string[] = [];
  for (const c of all('consoles')) {
    if (c.status !== 'running') continue;
    const timeout = c.lifetimeMinutes !== undefined ? c.lifetimeMinutes : 60;
    const effectiveLastUsed = consoleLastUsedSeenAt.get(c.id) ?? (typeof c.lastUsed === 'number' ? c.lastUsed : undefined);
    // timeout <= 0 means infinite lifetime / never auto-stop
    if (timeout > 0 && effectiveLastUsed !== undefined && effectiveLastUsed < now - timeout * 60000) {
      await stopConsole(c.id).catch(() => {});
      stopped.push(c.id);
    }
  }
  return stopped;
}

export function startConsoleSweeper(intervalMs = 60_000): () => void {
  const timer = setInterval(() => {
    void sweepIdleConsoles().catch(() => {});
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
