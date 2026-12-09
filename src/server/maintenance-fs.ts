import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { all, dataDir, del, get, put } from './store.js';
import { removeConsole } from './consoles.js';
import { removeDeployment } from './deployments.js';
import { sanitizeCacheKey } from './docker.js';
import { detachWorktreesOnBranch, emitBranchUpdated, git, locked, worktreeBranchName } from './git.js';
import { gitOutput } from './git-process.js';
import { isReadOnlyJob } from './jobs.js';
import { memoryRoot } from './workspace-data.js';
import {
  DAY_MS,
  HOUR_MS,
  RUNNING_JOB_STATUSES,
  isTerminalJob,
  measurePathStats,
  normalizePathSet,
  pathMatchesProtected,
  rowTimestampMs,
  type MaintenanceCounts,
  type MaintenancePolicy,
  type RunMaintenanceOptions
} from './maintenance-types.js';

export async function pruneJobWorktreesPass(
  policy: MaintenancePolicy,
  protectedPaths: Set<string>,
  nowMs: number,
  dryRun: boolean,
  counts: MaintenanceCounts
): Promise<Map<string, number>> {
  const worktreesByRepo = new Map<string, number>();
  const readOnlyMs = policy.readOnlyWorktreeHours * HOUR_MS;
  const closedChangeMs = policy.closedChangeWorktreeDays * DAY_MS;
  const standaloneMs = policy.standaloneWorktreeDays * DAY_MS;

  const activeDeployPaths = normalizePathSet(
    all('deployments')
      .filter((d) => ['starting', 'running'].includes(d.status))
      .map((d) => d.path)
  );
  const activeDeployJobIds = new Set(
    all('deployments')
      .filter((d) => ['starting', 'running'].includes(d.status) && d.jobId)
      .map((d) => d.jobId)
  );

  for (const job of all('jobs')) {
    if (!job.path || job.worktreePruned) continue;
    if (!isTerminalJob(job)) continue;
    if (activeDeployJobIds.has(job.id)) continue;
    if (pathMatchesProtected(job.path, protectedPaths) || pathMatchesProtected(job.path, activeDeployPaths)) continue;

    let eligible = false;
    const jobMs = rowTimestampMs(job, nowMs);
    if (isReadOnlyJob(job)) {
      eligible = nowMs - jobMs >= readOnlyMs;
    } else if (job.changeId) {
      const change = get('changes', job.changeId);
      if (!change) {
        eligible = nowMs - jobMs >= closedChangeMs;
      } else if (change.status !== 'open') {
        const changeMs = rowTimestampMs(change, nowMs);
        const ageSinceClosed = Math.min(nowMs - jobMs, nowMs - changeMs);
        eligible = ageSinceClosed >= closedChangeMs;
      }
    } else if (!job.deploymentId || !get('externalDeployments', job.deploymentId)) {
      eligible = nowMs - jobMs >= standaloneMs;
    }

    if (!eligible) continue;

    const repo = job.repoId ? get('repos', job.repoId) : undefined;
    const wtBytes = existsSync(job.path) ? (await measurePathStats(job.path)).bytes : 0;

    if (dryRun) {
      counts.worktreesPruned++;
      counts.fsBytesReclaimed += wtBytes;
      continue;
    }

    if (repo?.path && existsSync(repo.path)) {
      let removed = false;
      await locked(repo.id, async () => {
        const fresh = get('jobs', job.id);
        if (!fresh || !fresh.path || !isTerminalJob(fresh)) return;
        if (existsSync(fresh.path)) {
          await git(repo.path, 'worktree', 'remove', '--force', fresh.path).catch(() => {});
          await rm(fresh.path, { recursive: true, force: true }).catch(() => {});
        }
        await git(repo.path, 'worktree', 'prune').catch(() => {});
        const prevMs = rowTimestampMs(fresh, nowMs);
        put('jobs', {
          id: fresh.id,
          path: null,
          worktreePruned: true,
          ...(!fresh.retentionAt ? { retentionAt: new Date(prevMs).toISOString() } : {})
        });
        removed = true;
      }).catch((e) => {
        counts.errors.push(`worktree ${job.id}: ${String(e)}`);
      });
      if (removed) {
        counts.worktreesPruned++;
        counts.fsBytesReclaimed += wtBytes;
        worktreesByRepo.set(repo.id, (worktreesByRepo.get(repo.id) || 0) + 1);
      }
    } else {
      if (existsSync(job.path)) {
        await rm(job.path, { recursive: true, force: true }).catch(() => {});
      }
      const prevMs = rowTimestampMs(job, nowMs);
      put('jobs', {
        id: job.id,
        path: null,
        worktreePruned: true,
        ...(!job.retentionAt ? { retentionAt: new Date(prevMs).toISOString() } : {})
      });
      counts.worktreesPruned++;
      counts.fsBytesReclaimed += wtBytes;
    }
  }

  return worktreesByRepo;
}

export async function pruneOrphanDirsPass(
  policy: MaintenancePolicy,
  protectedPaths: Set<string>,
  nowMs: number,
  dryRun: boolean,
  counts: MaintenanceCounts
): Promise<void> {
  const orphanMs = policy.orphanWorktreeHours * HOUR_MS;
  const activeJobIds = new Set(
    all('jobs')
      .filter((j) => RUNNING_JOB_STATUSES.has(j.status) || j.restartPending)
      .map((j) => j.id)
  );
  const referencedJobIds = new Set(all('jobs').map((j) => j.id));
  const referencedReleaseIds = new Set(all('releases').map((r) => r.id));
  const referencedDeployIds = new Set(all('deployments').map((d) => d.id));
  const referencedConsoleIds = new Set(all('consoles').map((c) => c.id));
  const referencedPaths = normalizePathSet([
    ...protectedPaths,
    ...all('jobs').map((j) => j.path),
    ...all('releases').map((r) => r.path),
    ...all('deployments').map((d) => d.path),
    ...all('consoles').map((c) => c.path)
  ]);

  const removeIfOld = async (dirPath: string): Promise<boolean> => {
    let st;
    try {
      st = lstatSync(dirPath);
    } catch {
      return false;
    }
    if (nowMs - st.mtimeMs < orphanMs) return false;
    const stats = await measurePathStats(dirPath);
    if (!dryRun) {
      await rm(dirPath, { recursive: true, force: true }).catch((e) => {
        counts.errors.push(`orphan ${dirPath}: ${String(e)}`);
      });
    }
    counts.orphanDirsPruned++;
    counts.fsBytesReclaimed += stats.bytes;
    return true;
  };

  // 1. Orphan directories inside .data/worktrees
  const worktreesDir = join(dataDir, 'worktrees');
  if (existsSync(worktreesDir)) {
    for (const name of readdirSync(worktreesDir)) {
      const fullPath = join(worktreesDir, name);
      if (pathMatchesProtected(fullPath, referencedPaths)) continue;
      if (referencedJobIds.has(name)) continue;
      if (name.startsWith('release-') && referencedReleaseIds.has(name.slice('release-'.length))) continue;
      if (name.startsWith('deploy-') && referencedDeployIds.has(name.slice('deploy-'.length))) continue;
      if (name.startsWith('console-') && referencedConsoleIds.has(name.slice('console-'.length))) continue;
      if (name.startsWith('test-')) {
        const runningMatch = [...activeJobIds].some((jid) => name.startsWith(`test-${jid}-`));
        if (runningMatch) continue;
      }
      await removeIfOld(fullPath);
    }
  }

  // 2. Leftover .data/external-runs/<opId>
  const externalRunsDir = join(dataDir, 'external-runs');
  if (existsSync(externalRunsDir)) {
    const activeExternalOps = new Set(
      all('externalOperations')
        .filter((op) => ['running', 'ready', 'awaiting_approval'].includes(op.status))
        .map((op) => op.id)
    );
    for (const name of readdirSync(externalRunsDir)) {
      if (activeExternalOps.has(name)) continue;
      await removeIfOld(join(externalRunsDir, name));
    }
  }

  // 3. Orphan session directories across runtimes
  const checkOrphanSet = async (rootDir: string, liveIds: Set<string>) => {
    if (!existsSync(rootDir)) return;
    for (const name of readdirSync(rootDir)) {
      if (liveIds.has(name)) continue;
      await removeIfOld(join(rootDir, name));
    }
  };
  await checkOrphanSet(join(dataDir, 'sessions'), referencedJobIds);
  await checkOrphanSet(join(dataDir, 'workspace-sessions'), new Set(all('workspaceSessions').map((s) => s.id)));

  // 4. Workspace checkouts (deleted repos or leftover .initializing-*)
  const checkoutsDir = join(dataDir, 'workspace-checkouts');
  if (existsSync(checkoutsDir)) {
    const liveCheckoutNames = new Set(all('repos').map((r) => encodeURIComponent(r.id)));
    const activeTurn = all('workspaceTurns').some((t) => ['queued', 'running'].includes(t.status));
    for (const name of readdirSync(checkoutsDir)) {
      if (name.includes('.initializing-')) {
        if (!activeTurn) await removeIfOld(join(checkoutsDir, name));
        continue;
      }
      if (!liveCheckoutNames.has(name)) {
        await removeIfOld(join(checkoutsDir, name));
      }
    }
  }

  // 5. Project metadata & workspace memory orphans
  const liveProjects = new Set(all('projects').map((p) => p.id));
  const metaDir = join(dataDir, 'project-metadata');
  if (existsSync(metaDir)) {
    for (const name of readdirSync(metaDir)) {
      if (name.includes('.initializing-') || name.includes('.incomplete-')) {
        await removeIfOld(join(metaDir, name));
        continue;
      }
      if (!liveProjects.has(name)) {
        await removeIfOld(join(metaDir, name));
      }
    }
  }

  const memoryDir = join(dataDir, 'workspace-memory');
  if (existsSync(memoryDir)) {
    const liveMemNames = new Set(all('projects').map((p) => basename(memoryRoot(p.id))));
    for (const name of readdirSync(memoryDir)) {
      if (!liveMemNames.has(name)) {
        await removeIfOld(join(memoryDir, name));
      }
    }
  }

  // 6. Orphan repo bun-cache and npm-cache dirs (always preserve self/self-release/default)
  const liveCacheKeys = new Set([
    'self',
    'self-release',
    'default',
    ...all('repos').map((r) => sanitizeCacheKey(r.id))
  ]);
  for (const cacheName of ['bun-cache', 'npm-cache']) {
    const cacheDir = join(dataDir, cacheName);
    if (!existsSync(cacheDir)) continue;
    for (const name of readdirSync(cacheDir)) {
      if (!liveCacheKeys.has(name)) {
        await removeIfOld(join(cacheDir, name));
      }
    }
  }
}

export async function pruneDeploymentsPass(
  policy: MaintenancePolicy,
  nowMs: number,
  dryRun: boolean,
  counts: MaintenanceCounts
): Promise<void> {
  const cutoffMs = policy.stoppedDeploymentHours * HOUR_MS;
  const targets = all('deployments').filter((d) => ['stopped', 'failed'].includes(d.status));
  for (const dep of targets) {
    if (nowMs - rowTimestampMs(dep, nowMs) < cutoffMs) continue;
    const owningJob = dep.jobId ? get('jobs', dep.jobId) : undefined;
    const sharedWorktree = Boolean(owningJob?.path && dep.path && owningJob.path === dep.path);
    const bytes = !sharedWorktree && dep.path && existsSync(dep.path) ? (await measurePathStats(dep.path)).bytes : 0;
    if (!dryRun) {
      await removeDeployment(dep.id).catch((e) => counts.errors.push(`deployment ${dep.id}: ${String(e)}`));
    }
    counts.deploymentsPruned++;
    counts.fsBytesReclaimed += bytes;
  }
}

export async function pruneConsolesPass(
  policy: MaintenancePolicy,
  nowMs: number,
  dryRun: boolean,
  counts: MaintenanceCounts
): Promise<void> {
  const cutoffMs = policy.stoppedConsoleHours * HOUR_MS;
  const targets = all('consoles').filter((c) => ['stopped', 'failed'].includes(c.status));
  for (const con of targets) {
    if (nowMs - rowTimestampMs(con, nowMs) < cutoffMs) continue;
    const bytes = con.path && existsSync(con.path) ? (await measurePathStats(con.path)).bytes : 0;
    if (!dryRun) {
      await removeConsole(con.id).catch((e) => counts.errors.push(`console ${con.id}: ${String(e)}`));
    }
    counts.consolesPruned++;
    counts.fsBytesReclaimed += bytes;
  }
}

export async function pruneReleasesPass(
  policy: MaintenancePolicy,
  protectedIds: Set<string>,
  protectedPaths: Set<string>,
  nowMs: number,
  dryRun: boolean,
  counts: MaintenanceCounts
): Promise<void> {
  const releaseWtMs = policy.releaseWorktreeDays * DAY_MS;
  const releaseRecMs = policy.releaseRecordRetentionDays * DAY_MS;
  const selfRepo = all('repos').find((r) => r.self);

  for (const rel of all('releases')) {
    if (protectedIds.has(rel.id)) continue;
    if (pathMatchesProtected(rel.path, protectedPaths)) continue;
    const ageMs = nowMs - rowTimestampMs(rel, nowMs);

    if (rel.path && !rel.pruned && ageMs >= releaseWtMs) {
      const wtBytes = existsSync(rel.path) ? (await measurePathStats(rel.path)).bytes : 0;
      if (!dryRun) {
        const repo = (rel.repoId && get('repos', rel.repoId)) || selfRepo;
        const doRemove = async () => {
          if (repo?.path && existsSync(repo.path)) {
            await git(repo.path, 'worktree', 'remove', '--force', rel.path).catch(() => {});
            await rm(rel.path, { recursive: true, force: true }).catch(() => {});
            await git(repo.path, 'worktree', 'prune').catch(() => {});
            await detachWorktreesOnBranch(repo.path, `relay/release-${rel.id}`).catch(() => {});
            await git(repo.path, 'branch', '-D', `relay/release-${rel.id}`).catch(() => {});
          } else if (existsSync(rel.path)) {
            await rm(rel.path, { recursive: true, force: true }).catch(() => {});
          }
        };
        if (repo?.id) {
          await locked(repo.id, doRemove).catch((e) => counts.errors.push(`release ${rel.id}: ${String(e)}`));
        } else {
          await doRemove();
        }
        const trimmedLog =
          typeof rel.log === 'string' && rel.log.length > 4000
            ? { log: rel.log.slice(-4000), logTruncated: true }
            : {};
        const prevMs = rowTimestampMs(rel, nowMs);
        put('releases', {
          id: rel.id,
          path: null,
          pruned: true,
          prunedAt: new Date(nowMs).toISOString(),
          ...(!rel.retentionAt ? { retentionAt: new Date(prevMs).toISOString() } : {}),
          ...trimmedLog
        });
      }
      counts.releasesWorktreesPruned++;
      counts.fsBytesReclaimed += wtBytes;
    }

    const freshRel = dryRun ? rel : get('releases', rel.id);
    if (!freshRel || protectedIds.has(freshRel.id)) continue;
    const isDisposableStatus = Boolean(
      freshRel.pruned || freshRel.status === 'failed' || freshRel.status === 'superseded'
    );
    const hasLivePath = Boolean(freshRel.path && existsSync(freshRel.path));
    if (isDisposableStatus && !hasLivePath && ageMs >= releaseRecMs) {
      if (!dryRun) {
        del('releases', freshRel.id);
      }
      counts.releasesRecordsPruned++;
    }
  }
}

export async function pruneGitReposPass(
  policy: MaintenancePolicy,
  protectedRelIds: Set<string>,
  worktreesByRepo: Map<string, number>,
  repoGcAt: Record<string, number>,
  nowMs: number,
  options: RunMaintenanceOptions,
  counts: MaintenanceCounts
): Promise<void> {
  const closedBranchMs = policy.closedBranchDays * DAY_MS;
  const orphanMs = policy.orphanWorktreeHours * HOUR_MS;
  const releaseWtMs = policy.releaseWorktreeDays * DAY_MS;
  const gcIntervalMs = policy.gitGcIntervalHours * HOUR_MS;
  const dryRun = Boolean(options.dryRun);

  for (const repo of all('repos')) {
    if (!repo.path || !existsSync(repo.path)) continue;
    const isRepoBusy = () =>
      all('jobs').some((j) => j.repoId === repo.id && (RUNNING_JOB_STATUSES.has(j.status) || Boolean(j.restartPending))) ||
      all('releases').some((r) => r.repoId === repo.id && r.status === 'building') ||
      all('consoles').some((c) => c.repoId === repo.id && c.status === 'starting');
    if (isRepoBusy()) continue;

    await locked(repo.id, async () => {
      if (isRepoBusy()) return;

      if (!dryRun) {
        await git(repo.path, 'worktree', 'prune').catch(() => {});
      }

      const checkedOutBranches = new Set<string>();
      const wtRaw = await gitOutput(repo.path, ['worktree', 'list', '--porcelain', '-z']).catch(() => '');
      for (const block of wtRaw.split('\0\0')) {
        for (const field of block.split('\0')) {
          if (field.startsWith('branch refs/heads/')) {
            checkedOutBranches.add(field.slice('branch refs/heads/'.length));
          }
        }
      }

      const protectedBranches = new Set<string>([repo.base]);
      const changes = all('changes').filter((c) => c.repoId === repo.id);
      for (const c of changes) {
        if (c.status === 'open' || nowMs - rowTimestampMs(c, nowMs) < closedBranchMs) {
          if (c.source) protectedBranches.add(c.source);
          if (c.target) protectedBranches.add(c.target);
        }
      }
      for (const j of all('jobs').filter((x) => x.repoId === repo.id)) {
        const keepJobBranch =
          !isTerminalJob(j) ||
          j.status === 'idle' ||
          Boolean(j.path && !j.worktreePruned) ||
          nowMs - rowTimestampMs(j, nowMs) < closedBranchMs;
        if (keepJobBranch) {
          if (j.sourceBranch && j.sourceBranch !== 'auto') protectedBranches.add(j.sourceBranch);
          if (j.targetBranch && j.targetBranch !== 'auto') protectedBranches.add(j.targetBranch);
          if (j.title) protectedBranches.add(worktreeBranchName(j.id, j.title));
          protectedBranches.add(`relay/${j.id}`);
        }
      }
      for (const d of all('deployments').filter((x) => x.repoId === repo.id)) {
        protectedBranches.add(`relay/deploy-${d.id}`);
      }
      for (const rel of all('releases')) {
        if (protectedRelIds.has(rel.id) || rel.status === 'building') {
          protectedBranches.add(`relay/release-${rel.id}`);
        }
      }

      const refsOut = await gitOutput(repo.path, [
        'for-each-ref',
        '--format=%(refname:short)\t%(committerdate:unix)',
        'refs/heads/relay'
      ]).catch(() => '');

      const mergedOut = repo.base
        ? await gitOutput(repo.path, [
            'for-each-ref',
            '--merged',
            `refs/heads/${repo.base}`,
            '--format=%(refname:short)',
            'refs/heads/relay'
          ]).catch(() => '')
        : '';
      const mergedIntoBase = new Set(mergedOut.split('\n').map((s) => s.trim()).filter(Boolean));

      let repoPruned = 0;
      for (const line of refsOut.split('\n').filter(Boolean)) {
        const [branch, unixStr] = line.split('\t');
        if (!branch || !branch.startsWith('relay/')) continue;
        if (protectedBranches.has(branch) || checkedOutBranches.has(branch)) continue;
        const commitMs = (Number(unixStr) || 0) * 1000;
        const commitAgeMs = commitMs > 0 ? Math.max(0, nowMs - commitMs) : 0;

        let shouldPrune = false;
        if (branch.startsWith('relay/test-') || branch.startsWith('relay/merge-')) {
          shouldPrune = commitAgeMs >= Math.min(orphanMs, closedBranchMs);
        } else if (branch.startsWith('relay/release-')) {
          const relId = branch.slice('relay/release-'.length);
          const rel = get('releases', relId);
          if (!rel || (!protectedRelIds.has(rel.id) && (rel.pruned || rel.status === 'failed' || rel.status === 'superseded'))) {
            shouldPrune = commitAgeMs >= Math.min(orphanMs, releaseWtMs);
          }
        } else if (branch.startsWith('relay/deploy-')) {
          const depId = branch.slice('relay/deploy-'.length);
          if (!get('deployments', depId)) {
            shouldPrune = commitAgeMs >= orphanMs;
          }
        } else if (mergedIntoBase.has(branch)) {
          // Open planned-change branches at repo.base are already excluded via protectedBranches.
          const relatedClosed = changes.some((c) => c.source === branch && c.status !== 'open');
          shouldPrune = relatedClosed || commitAgeMs >= closedBranchMs;
        } else {
          const relatedClosedOld = changes.some(
            (c) => c.source === branch && c.status !== 'open' && nowMs - rowTimestampMs(c, nowMs) >= closedBranchMs
          );
          shouldPrune = relatedClosedOld || commitAgeMs >= closedBranchMs;
        }

        if (!shouldPrune) continue;
        if (!dryRun) {
          const deleted = await git(repo.path, 'branch', '-D', branch).then(
            () => true,
            () => false
          );
          if (deleted) {
            emitBranchUpdated(repo.id, branch);
            counts.branchesPruned++;
            repoPruned++;
          }
        } else {
          counts.branchesPruned++;
          repoPruned++;
        }
      }

      if (!dryRun && !options.skipGitGc) {
        const lastGc = repoGcAt[repo.id] || 0;
        const wtPrunedCount = worktreesByRepo.get(repo.id) || 0;
        if (repoPruned > 0 || wtPrunedCount > 0 || nowMs - lastGc >= gcIntervalMs) {
          await git(repo.path, 'pack-refs', '--all').catch(() => {});
          await git(repo.path, 'gc', '--auto', '--quiet').catch(() => {});
          repoGcAt[repo.id] = nowMs;
          counts.gitReposMaintained++;
        }
      }
    }).catch((e) => {
      counts.errors.push(`repo ${repo.id}: ${String(e)}`);
    });
  }
}
