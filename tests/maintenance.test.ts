import { test, beforeAll, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { existsSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
const rootDir = await mkdtemp(join(tmpdir(), 'orchestra-maint-test-'));
process.env.RELAY_DATA_DIR = join(rootDir, 'data');
process.env.ORCHESTRA_DATA_DIR = process.env.RELAY_DATA_DIR;

const store = await import('../src/server/store.js');
const git = await import('../src/server/git.js');
const { createApp } = await import('../src/server/app.js');
const jobsMod = await import('../src/server/jobs.js');
const selfMod = await import('../src/server/self.js');
const externalMod = await import('../src/server/external.js');
const workspaceRuntime = await import('../src/server/workspace-runtime.js');
const { planProjectChange } = await import('../src/server/planned-change.js');
await import('../src/server/admin-control.js');
const { memoryRoot } = await import('../src/server/workspace-data.js');
const { projectMetadataPath } = await import('../src/server/project-metadata.js');
const { sanitizeCacheKey } = await import('../src/server/docker.js');
const { deleteJobCascade } = await import('../src/server/cleanup.js');
const {
  runMaintenance,
  getMaintenancePolicy,
  saveMaintenancePolicy,
  startMaintenanceScheduler,
  waitForMaintenance
} = await import('../src/server/maintenance.js');

let app: any;
let owner: any;
let ownerToken: string;
let viewerToken: string;
let project: any;
let repo: any;
let originDir: string;

const req = (method: string, url: string, token?: string, payload?: any) =>
  app.inject({
    method,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    payload
  });

function backdateRecord(kind: string, id: string, iso: string) {
  const row = store.get(kind, id);
  assert.ok(row, `Expected ${kind}:${id} to exist`);
  const updated = { ...row, created: iso, updated: iso, ...(row.finished ? { finished: iso } : {}) };
  store.db.prepare('INSERT OR REPLACE INTO records(kind, id, data) VALUES(?, ?, ?)').run(kind, id, JSON.stringify(updated));
}

beforeAll(async () => {
  app = await createApp();
  const invOwner = store.issueInvite(undefined, 'owner');
  const resOwner = store.redeemInvite(invOwner.token, 'MaintOwner');
  owner = resOwner.user;
  ownerToken = resOwner.token;

  const invViewer = store.issueInvite(undefined, 'viewer');
  const resViewer = store.redeemInvite(invViewer.token, 'MaintViewer');
  viewerToken = resViewer.token;

  project = store.put('projects', { name: 'MaintProject', description: 'Maintenance tests' });

  originDir = join(rootDir, 'origin-repo');
  await git.command('git', ['init', '-b', 'main', originDir]);
  await git.git(originDir, 'config', 'user.name', 'Tester');
  await git.git(originDir, 'config', 'user.email', 'tester@example.com');
  await writeFile(join(originDir, 'README.md'), 'hello\n');
  await git.git(originDir, 'add', '.');
  await git.git(originDir, 'commit', '-m', 'init');

  repo = await git.importRepository(originDir, 'MaintRepo', project.id);
});

afterAll(async () => {
  externalMod.shutdownExternalOperations();
  await waitForMaintenance();
  await app.close();
  store.db.close();
  await rm(rootDir, { recursive: true, force: true }).catch(() => {});
});

test('branch & worktree creation prevention, mergeChange source deletion, and syncRepository --prune', async () => {
  // 1. Detached worktree does NOT create a branch in refs/heads/relay/*
  const detPath = await git.createWorktree(repo, 'det-test-1', repo.base, 'Detached review', { detached: true });
  const headSym = await git.git(detPath, 'symbolic-ref', '-q', 'HEAD').catch(() => 'DETACHED');
  assert.equal(headSym, 'DETACHED');
  const branchListBefore = await git.branches(repo);
  assert.ok(!branchListBefore.some((b) => b.includes('det-test-1')));
  await git.git(repo.path, 'worktree', 'remove', '--force', detPath);

  // 2. mergeChange cleanly deletes c.source when no other open change shares it and detaches worktrees on it
  const wt1 = await git.createWorktree(repo, 'merge-src-1', repo.base);
  await writeFile(join(wt1, 'feat1.txt'), 'feature one\n');
  await git.git(wt1, 'add', '.');
  await git.git(wt1, 'commit', '-m', 'feat 1');
  const sharedBranch = 'relay/merge-src-1';

  const ch1 = await git.createChange(repo, sharedBranch, 'main', 'Change 1', owner.id);
  store.put('repos', { id: repo.id, testCommand: '', requireReview: false });
  store.put('reviews', { changeId: ch1.id, sourceSha: ch1.sourceSha, targetSha: ch1.targetSha, verdict: 'approved' });

  // Open a second change on same source branch -> should keep sharedBranch after ch1 merges
  const ch2 = store.put('changes', {
    repoId: repo.id,
    projectId: project.id,
    title: 'Second open change sharing branch',
    source: sharedBranch,
    target: 'main',
    sourceSha: ch1.sourceSha,
    targetSha: ch1.targetSha,
    status: 'open',
    authorId: owner.id
  });
  await git.mergeChange(ch1.id);
  let curBranches = await git.branches(repo);
  assert.ok(curBranches.includes(sharedBranch), 'Source branch preserved when another open change uses it');

  // Close ch2 and create another branch on ch3 with checked-out wt3 -> mergeChange detaches wt3 and deletes source branch!
  store.put('changes', { id: ch2.id, status: 'closed' });
  const wt3 = await git.createWorktree(repo, 'merge-src-3', repo.base);
  await writeFile(join(wt3, 'feat3.txt'), 'feature three\n');
  await git.git(wt3, 'add', '.');
  await git.git(wt3, 'commit', '-m', 'feat 3');
  const ch3 = await git.createChange(repo, 'relay/merge-src-3', 'main', 'Change 3', owner.id);
  store.put('reviews', { changeId: ch3.id, sourceSha: ch3.sourceSha, targetSha: ch3.targetSha, verdict: 'approved' });
  await git.mergeChange(ch3.id);

  curBranches = await git.branches(repo);
  assert.ok(!curBranches.includes('relay/merge-src-3'), 'Merged source branch deleted automatically');
  const wt3Head = await git.git(wt3, 'symbolic-ref', '-q', 'HEAD').catch(() => 'DETACHED');
  assert.equal(wt3Head, 'DETACHED', 'Worktree on deleted source branch was safely detached');
  assert.ok(!existsSync(join(store.dataDir, 'worktrees', `merge-${ch3.id}`)));
  await git.git(repo.path, 'worktree', 'remove', '--force', wt3);
  await git.git(repo.path, 'branch', '-D', sharedBranch).catch(() => {});

  // 3. syncRepository --prune removes deleted upstream branches from refs/remotes/source/*
  await git.git(originDir, 'checkout', '-b', 'ephemeral-upstream');
  await writeFile(join(originDir, 'up.txt'), 'temp\n');
  await git.git(originDir, 'add', '.');
  await git.git(originDir, 'commit', '-m', 'temp upstream');
  await git.git(originDir, 'checkout', 'main');
  await git.syncRepository(repo);
  const syncedRef = await git.git(repo.path, 'show-ref', 'refs/remotes/source/ephemeral-upstream').catch(() => '');
  assert.ok(syncedRef.length > 0);
  await git.git(originDir, 'branch', '-D', 'ephemeral-upstream');
  await git.syncRepository(repo);
  const prunedRef = await git.git(repo.path, 'show-ref', 'refs/remotes/source/ephemeral-upstream').catch(() => '');
  assert.equal(prunedRef, '');
});

test('cascading delete fixes clean pipelines, triggers, project/admin threads, events, checkouts, npm-cache, and metadata', async () => {
  // Change cascade
  const wt = await git.createWorktree(repo, 'cascade-chg', repo.base);
  await writeFile(join(wt, 'c.txt'), 'chg\n');
  await git.git(wt, 'add', '.');
  await git.git(wt, 'commit', '-m', 'chg commit');
  const chg = await git.createChange(repo, 'relay/cascade-chg', 'main', 'Cascade change', owner.id);
  const wf = store.put('workflows', { projectId: project.id, repoId: repo.id, name: 'WF', trigger: 'change_created', enabled: false });
  const trigKey = `${wf.id}:${chg.id}:${chg.sourceSha}:${chg.targetSha}:ev1`;
  store.put('triggers', { id: trigKey });
  store.put('changePipelines', { id: chg.id, changeId: chg.id, projectId: project.id, status: 'paused', evidence: [] });
  const chgSess = store.put('workspaceSessions', { projectId: project.id, changeId: chg.id, conversationScope: 'change', status: 'idle' });
  const chgTurn = store.put('workspaceTurns', { sessionId: chgSess.id, projectId: project.id, status: 'completed', message: 'hi' });
  store.event(chgSess.id, 'result', { turnId: chgTurn.id, text: 'assistant reply' });
  const pSessDir = join(store.dataDir, 'workspace-sessions', chgSess.id);
  await mkdir(pSessDir, { recursive: true });
  await writeFile(join(pSessDir, 'sess.jsonl'), '{}');

  const delChgRes = await req('DELETE', `/api/changes/${chg.id}`, ownerToken);
  assert.equal(delChgRes.statusCode, 200);
  assert.equal(store.get('changePipelines', chg.id), undefined);
  assert.equal(store.get('triggers', trigKey), undefined);
  assert.equal(store.get('workspaceSessions', chgSess.id), undefined);
  assert.equal(store.get('workspaceTurns', chgTurn.id), undefined);
  assert.equal(store.allEvents(chgSess.id).length, 0);
  assert.ok(!existsSync(pSessDir));
  await git.git(repo.path, 'worktree', 'remove', '--force', wt);
  await git.git(repo.path, 'branch', '-D', 'relay/cascade-chg').catch(() => {});

  // Global admin workspace session & turn cascade (preserves adminActions & adminPlugins)
  const dev = store.put('devices', { userId: owner.id });
  const wsSess1 = workspaceRuntime.createSession(owner.id, dev.id, store.GLOBAL_WORKSPACE_PROJECT_ID, { title: 'Global cascade' });
  const sfDir = join(store.dataDir, 'workspace-sessions', wsSess1.id);
  await mkdir(sfDir, { recursive: true });
  const sf = join(sfDir, 'session.jsonl');
  writeFileSync(
    sf,
    [
      JSON.stringify({ id: 'm1', parentId: null, type: 'message', message: { role: 'user', content: 'first prompt' } }),
      JSON.stringify({ id: 'm2', parentId: 'm1', type: 'message', message: { role: 'assistant', content: 'first answer' } }),
      JSON.stringify({ id: 'm3', parentId: 'm2', type: 'message', message: { role: 'user', content: 'second prompt' } }),
      JSON.stringify({ id: 'm4', parentId: 'm3', type: 'message', message: { role: 'assistant', content: 'second answer' } })
    ].join('\n') + '\n'
  );
  store.put('workspaceSessions', { id: wsSess1.id, sessionFile: sf });
  const wsTurn1 = store.put('workspaceTurns', {
    sessionId: wsSess1.id,
    projectId: store.GLOBAL_WORKSPACE_PROJECT_ID,
    authorId: owner.id,
    deviceId: dev.id,
    message: 'first prompt',
    promptPersisted: true,
    status: 'completed'
  });
  store.event(wsSess1.id, 'text', { turnId: wsTurn1.id, text: 'chunk1' });
  const wsTurn2 = store.put('workspaceTurns', {
    sessionId: wsSess1.id,
    projectId: store.GLOBAL_WORKSPACE_PROJECT_ID,
    authorId: owner.id,
    deviceId: dev.id,
    message: 'second prompt',
    promptPersisted: true,
    status: 'completed'
  });
  store.event(wsSess1.id, 'text', { turnId: wsTurn2.id, text: 'chunk2' });
  const keptAction = store.put('adminActions', { workspaceSessionId: wsSess1.id, workspaceTurnId: wsTurn1.id, status: 'completed', reason: 'test' });
  const keptPlugin = store.put('adminPlugins', { name: 'kept-ext', kind: 'extension', status: 'enabled' });

  workspaceRuntime.deleteTurn(owner.id, dev.id, wsSess1.id, wsTurn1.id);
  assert.equal(store.get('workspaceTurns', wsTurn1.id), undefined);
  assert.ok(!store.allEvents(wsSess1.id).some((e) => e.data?.turnId === wsTurn1.id));
  assert.ok(store.allEvents(wsSess1.id).some((e) => e.data?.turnId === wsTurn2.id));
  assert.equal(store.get('adminActions', keptAction.id)?.workspaceTurnId, null);

  await workspaceRuntime.deleteSession(owner.id, dev.id, wsSess1.id);
  assert.equal(store.get('workspaceSessions', wsSess1.id), undefined);
  assert.equal(store.get('workspaceTurns', wsTurn2.id), undefined);
  assert.equal(store.allEvents(wsSess1.id).length, 0);
  assert.ok(!existsSync(sfDir));
  assert.equal(store.get('adminActions', keptAction.id)?.workspaceSessionId, null);
  assert.equal(store.get('adminPlugins', keptPlugin.id)?.name, 'kept-ext');
  store.del('adminActions', keptAction.id);
  store.del('adminPlugins', keptPlugin.id);

  // Project + Repo cascade
  const p2 = store.put('projects', { name: 'TempProjCascade', description: 'temp' });
  const tempSrc = join(rootDir, 'temp-proj-src');
  await git.command('git', ['init', '-b', 'main', tempSrc]);
  await git.git(tempSrc, 'config', 'user.name', 'Tester');
  await git.git(tempSrc, 'config', 'user.email', 'tester@example.com');
  await writeFile(join(tempSrc, 'a.txt'), 'a\n');
  await git.git(tempSrc, 'add', '.');
  await git.git(tempSrc, 'commit', '-m', 'init');
  const tempRepo = await git.importRepository(tempSrc, 'TempRepo', p2.id);

  // Create job, session dir, checkout dir, npm cache, workspace session, metadata & memory
  const jWt = await git.createWorktree(tempRepo, 'job-cascade-1', tempRepo.base);
  const jRow = store.put('jobs', {
    id: 'job-cascade-1',
    repoId: tempRepo.id,
    projectId: p2.id,
    authorId: owner.id,
    title: 'Job cascade',
    status: 'completed',
    path: jWt
  });
  store.event(jRow.id, 'text', 'job event');
  await mkdir(join(store.dataDir, 'sessions', jRow.id), { recursive: true });
  await mkdir(join(store.dataDir, 'workspace-checkouts', encodeURIComponent(tempRepo.id)), { recursive: true });
  await mkdir(join(store.dataDir, 'bun-cache', sanitizeCacheKey(tempRepo.id)), { recursive: true });
  await mkdir(join(store.dataDir, 'npm-cache', sanitizeCacheKey(tempRepo.id)), { recursive: true });
  const wsSess = store.put('workspaceSessions', { projectId: p2.id, authorId: owner.id, status: 'idle', title: 'ws' });
  store.event(wsSess.id, 'text', { turnId: 't1', agentName: 'Orchestra', text: 'ws msg' });
  await mkdir(join(store.dataDir, 'workspace-sessions', wsSess.id), { recursive: true });
  await mkdir(projectMetadataPath(p2.id), { recursive: true });
  await mkdir(memoryRoot(p2.id), { recursive: true });

  // Deleting project while repo exists must still fail
  const rejectProj = await req('DELETE', `/api/projects/${p2.id}`, ownerToken);
  assert.equal(rejectProj.statusCode, 400);

  // Delete repo first, then project
  const delRepoRes = await req('DELETE', `/api/repos/${tempRepo.id}`, ownerToken);
  assert.equal(delRepoRes.statusCode, 200);
  assert.ok(!existsSync(tempRepo.path));
  assert.ok(!existsSync(jWt));
  assert.ok(!existsSync(join(store.dataDir, 'sessions', jRow.id)));
  assert.ok(!existsSync(join(store.dataDir, 'workspace-checkouts', encodeURIComponent(tempRepo.id))));
  assert.ok(!existsSync(join(store.dataDir, 'bun-cache', sanitizeCacheKey(tempRepo.id))));
  assert.ok(!existsSync(join(store.dataDir, 'npm-cache', sanitizeCacheKey(tempRepo.id))));
  assert.equal(store.allEvents(jRow.id).length, 0);

  const delProjRes = await req('DELETE', `/api/projects/${p2.id}`, ownerToken);
  assert.equal(delProjRes.statusCode, 200);
  assert.equal(store.get('workspaceSessions', wsSess.id), undefined);
  assert.equal(store.allEvents(wsSess.id).length, 0);
  assert.ok(!existsSync(join(store.dataDir, 'workspace-sessions', wsSess.id)));
  assert.ok(!existsSync(projectMetadataPath(p2.id)));
  assert.ok(!existsSync(memoryRoot(p2.id)));
});

test('retention prunes stale worktrees, orphans, branches, releases & deployments while preserving invariants', async () => {
  const now = Date.now();
  const oldIso = new Date(now - 40 * 86400_000).toISOString();
  const mediumOldIso = new Date(now - 5 * 86400_000).toISOString();
  const freshIso = new Date(now - 10 * 60_000).toISOString();

  // 1. Read-only terminal job worktree (detached) past readOnlyWorktreeHours -> pruned, while diff/fork gracefully handle it
  const roWt = await git.createWorktree(repo, 'ro-old', repo.base, 'Old Review', { detached: true });
  const roJob = store.put('jobs', {
    id: 'ro-old',
    repoId: repo.id,
    projectId: project.id,
    authorId: owner.id,
    kind: 'review',
    title: 'Old Review',
    status: 'completed',
    path: roWt,
    sourceSha: await git.revision(repo, repo.base)
  });
  backdateRecord('jobs', roJob.id, mediumOldIso);

  // 2. Idle forked job & active running job -> NEVER pruned
  const idleWt = await git.createWorktree(repo, 'idle-keep', repo.base);
  const idleJob = store.put('jobs', {
    id: 'idle-keep',
    repoId: repo.id,
    projectId: project.id,
    authorId: owner.id,
    kind: 'implement',
    title: 'Idle fork session',
    status: 'idle',
    path: idleWt,
    sourceSha: await git.revision(repo, repo.base)
  });
  backdateRecord('jobs', idleJob.id, oldIso);

  // 3. Open planned-change branch right at repo.base -> EXCLUDED from --merged pruning!
  const planned = await planProjectChange(
    project.id,
    {
      repoId: repo.id,
      title: 'Future planned feature',
      startPipeline: false
    },
    owner
  );
  const plannedBranch = planned.source;

  // 4. Stale merged branch + closed-change branch -> pruned
  const staleWt = await git.createWorktree(repo, 'stale-closed', repo.base);
  await writeFile(join(staleWt, 'stale.txt'), 'stale\n');
  await git.git(staleWt, 'add', '.');
  await git.git(staleWt, 'commit', '-m', 'stale commit');
  await git.git(repo.path, 'worktree', 'remove', '--force', staleWt);
  const closedChg = await git.createChange(repo, 'relay/stale-closed', 'main', 'Closed old change', owner.id);
  store.put('changes', { id: closedChg.id, status: 'closed', closedAt: oldIso });
  backdateRecord('changes', closedChg.id, oldIso);

  // 5. Orphan directories in .data/worktrees & external-runs backdated past orphanWorktreeHours
  const orphanTestWt = join(store.dataDir, 'worktrees', 'test-dead-job-1');
  const orphanMergeWt = join(store.dataDir, 'worktrees', 'merge-dead-chg-1');
  const orphanExtRun = join(store.dataDir, 'external-runs', 'dead-ext-op');
  await mkdir(orphanTestWt, { recursive: true });
  await mkdir(orphanMergeWt, { recursive: true });
  await mkdir(orphanExtRun, { recursive: true });
  const pastMtime = new Date(now - 48 * 3600_000);
  utimesSync(orphanTestWt, pastMtime, pastMtime);
  utimesSync(orphanMergeWt, pastMtime, pastMtime);
  utimesSync(orphanExtRun, pastMtime, pastMtime);

  // Separate repo for self-releases so an active building release protects its own repo without blocking main repo branch pruning
  const selfSrcDir = join(rootDir, 'self-origin');
  await git.command('git', ['init', '-b', 'main', selfSrcDir]);
  await git.git(selfSrcDir, 'config', 'user.name', 'Tester');
  await git.git(selfSrcDir, 'config', 'user.email', 'tester@example.com');
  await writeFile(join(selfSrcDir, 'package.json'), '{"name":"self-test"}');
  await git.git(selfSrcDir, 'add', '.');
  await git.git(selfSrcDir, 'commit', '-m', 'self init');
  const selfRepo = await git.importRepository(selfSrcDir, 'SelfRepo', project.id);
  store.put('repos', { id: selfRepo.id, self: true });

  // 6. Self-releases: protect active-release.json (path + previous + deploymentId), building, newest 2 ready; prune old ready & old failed
  const sha = await git.revision(selfRepo, selfRepo.base);
  const repoSha = await git.revision(repo, repo.base);
  const mkRel = async (id: string, status: string, tsIso: string, withGitWorktree = true) => {
    const wtPath = withGitWorktree
      ? await git.createWorktree(selfRepo, `release-${id}`, sha, undefined, { detached: true })
      : join(store.dataDir, 'worktrees', `release-${id}`);
    if (!withGitWorktree) await mkdir(wtPath, { recursive: true });
    await writeFile(join(wtPath, 'artifact.bin'), 'x'.repeat(2048));
    const digest = await selfMod.releaseFingerprint(wtPath);
    const rel = store.put('releases', {
      id,
      repoId: selfRepo.id,
      sha,
      status,
      path: wtPath,
      evidenceSha: sha,
      artifactDigest: digest,
      verifiedAt: tsIso,
      log: 'L'.repeat(12000)
    });
    backdateRecord('releases', id, tsIso);
    return rel;
  };

  const relPrev = await mkRel('rel-prev', 'active', oldIso);
  const relFailed = await mkRel('rel-failed', 'failed', oldIso);
  const relOldReady = await mkRel('rel-old-ready', 'ready', new Date(now - 10 * 86400_000).toISOString());
  const relNewReady1 = await mkRel('rel-new-1', 'ready', new Date(now - 2 * 3600_000).toISOString());
  const relNewActive = await mkRel('rel-active', 'active', freshIso);
  const relBuilding = await mkRel('rel-building', 'building', oldIso);

  writeFileSync(
    join(store.dataDir, 'active-release.json'),
    JSON.stringify({
      path: relNewActive.path,
      sha,
      artifactDigest: relNewActive.artifactDigest,
      previous: relPrev.path,
      previousSha: sha,
      previousDigest: relPrev.artifactDigest,
      deploymentId: relNewActive.id
    })
  );

  // 7. Stopped deployment past retention vs running deployment
  const depStoppedPath = await git.createWorktree(repo, 'deploy-dep-stop', repoSha);
  const depStopped = store.put('deployments', {
    id: 'dep-stop',
    repoId: repo.id,
    projectId: project.id,
    status: 'stopped',
    path: depStoppedPath,
    name: 'relay-deploy-dep-stop'
  });
  backdateRecord('deployments', depStopped.id, mediumOldIso);

  const depRunPath = await git.createWorktree(repo, 'deploy-dep-run', repoSha);
  const depRunning = store.put('deployments', {
    id: 'dep-run',
    repoId: repo.id,
    projectId: project.id,
    status: 'running',
    path: depRunPath,
    name: 'relay-deploy-dep-run'
  });
  const expGrant = store.put('previewGrants', { hash: 'expired-g', deploymentId: depRunning.id, expires: now - 5000 });
  const keepGrant = store.put('previewGrants', { hash: 'valid-g', deploymentId: depRunning.id, expires: now + 3600_000 });

  try {
  // Run maintenance
  const summary = await runMaintenance({ reason: 'test', nowMs: now, forceVacuum: true });
  assert.ok(summary.worktreesPruned >= 1);
  assert.ok(summary.orphanDirsPruned >= 3);
  assert.ok(summary.branchesPruned >= 1);
  assert.ok(summary.releasesWorktreesPruned >= 1);
  assert.ok(summary.deploymentsPruned >= 1);
  assert.ok(summary.previewGrantsPurged >= 1);
  assert.equal(store.get('previewGrants', expGrant.id), undefined);
  assert.ok(store.get('previewGrants', keepGrant.id));

  // Read-only job pruned -> missing worktree guards work!
  const updatedRoJob = store.get('jobs', roJob.id)!;
  assert.equal(updatedRoJob.path, null);
  assert.equal(updatedRoJob.worktreePruned, true);
  assert.ok(!existsSync(roWt));
  const diff = await jobsMod.jobDiff(updatedRoJob);
  assert.equal(diff.pruned, true);
  assert.equal(diff.files.length, 0);
  const sDiff = await jobsMod.structuredJobDiff(updatedRoJob);
  assert.equal(sDiff.pruned, true);
  // forkJob on pruned job recreates cleanly from saved sourceSha!
  const forked = await jobsMod.forkJob(updatedRoJob, owner, 'Forked pruned');
  assert.ok(forked.path && existsSync(forked.path));
  await deleteJobCascade(forked);

  // Idle forked job & active planned-change branch preserved!
  assert.ok(existsSync(idleWt));
  const branchesAfter = await git.branches(repo);
  assert.ok(branchesAfter.includes(plannedBranch), 'Open planned-change branch at repo.base must NOT be pruned');
  assert.ok(branchesAfter.includes('main'), 'repo.base must NEVER be pruned');
  assert.ok(!branchesAfter.includes('relay/stale-closed'), 'Closed stale change branch pruned');

  // Self-release invariants checked
  assert.ok(existsSync(relPrev.path), 'Rollback previous release in active-release.json preserved');
  assert.ok(existsSync(relNewActive.path), 'Active release preserved');
  assert.ok(existsSync(relNewReady1.path), 'Newest ready release within keepReadyReleases preserved');
  assert.ok(existsSync(relBuilding.path), 'Building release preserved');
  assert.ok(!existsSync(relOldReady.path), 'Old non-kept ready release worktree pruned');
  assert.ok(!existsSync(relFailed.path), 'Old failed release worktree pruned');
  const prunedOldReady = store.get('releases', relOldReady.id)!;
  assert.equal(prunedOldReady.pruned, true);
  assert.equal(prunedOldReady.path, null);
  assert.ok((prunedOldReady.log || '').length <= 4000);
  assert.equal(store.get('releases', relFailed.id), undefined, 'Very old failed release record purged past 30d');
  // Activating pruned release rejects cleanly; rollback to preserved previous succeeds
  await assert.rejects(() => selfMod.activateDeployment(relOldReady.id, owner.id), /pruned/i);
  const rollbackRes = await selfMod.rollbackDeployment(owner.id);
  assert.equal(rollbackRes.ok, true);

  // Stopped deployment removed, running deployment preserved
  assert.equal(store.get('deployments', depStopped.id), undefined);
  assert.ok(!existsSync(depStoppedPath));
  assert.ok(store.get('deployments', depRunning.id));
  assert.ok(existsSync(depRunPath));

  } finally {
    // Cleanup active/idle fixtures so next tests see no active work
    const j = store.get('jobs', idleJob.id);
    if (j) await deleteJobCascade(j).catch(() => {});
    for (const p of [relPrev.path, relNewActive.path, relNewReady1.path, relBuilding.path]) {
      await git.git(selfRepo.path, 'worktree', 'remove', '--force', p).catch(() => {});
    }
    await git.git(repo.path, 'worktree', 'remove', '--force', depRunPath).catch(() => {});
    for (const id of [relBuilding.id, relPrev.id, relNewReady1.id, relNewActive.id]) store.del('releases', id);
    store.del('previewGrants', keepGrant.id);
    store.del('deployments', depRunning.id);
    store.del('changes', planned.id);
    store.del('repos', selfRepo.id);
    await rm(selfRepo.path, { recursive: true, force: true }).catch(() => {});
    await rm(join(store.dataDir, 'active-release.json'), { force: true });
  }
});

test('SQLite DB compaction: events coalescing (string + object), orphan events, log caps, VACUUM guard & reclamation', async () => {
  const now = Date.now();
  const oldIso = new Date(now - 24 * 3600_000).toISOString();

  // 1. Orphan events for nonexistent job
  store.event('deleted-job-orphan', 'text', 'orphan-1');
  store.event('deleted-job-orphan', 'text', 'orphan-2');

  // 2. Finished standard job with string chunks + tool_update/usage/final_text + verbose test_output
  const finJob = store.put('jobs', {
    repoId: repo.id,
    projectId: project.id,
    authorId: owner.id,
    title: 'Finished string events job',
    status: 'completed',
    finished: oldIso
  });
  backdateRecord('jobs', finJob.id, oldIso);
  store.event(finJob.id, 'user', 'go');
  store.event(finJob.id, 'thinking', 'think-1 ');
  store.event(finJob.id, 'thinking', 'think-2');
  store.event(finJob.id, 'text', 'part-1 ');
  store.event(finJob.id, 'usage', { tokens: 10 });
  store.event(finJob.id, 'text', 'part-2');
  store.event(finJob.id, 'tool', { toolCallId: 'c1', name: 'read' });
  store.event(finJob.id, 'tool_update', { toolCallId: 'c1', partialResult: '...' });
  store.event(finJob.id, 'tool_result', { toolCallId: 'c1', result: 'ok' });
  store.event(finJob.id, 'test_output', 'A'.repeat(25000));
  store.event(finJob.id, 'test_output', 'B'.repeat(25000));
  store.event(finJob.id, 'final_text', 'redundant');
  store.event(finJob.id, 'result', 'done');

  // 3. Finished workspace session with object chunks { turnId, agentName, text }
  const ws = store.put('workspaceSessions', {
    projectId: project.id,
    authorId: owner.id,
    status: 'idle',
    title: 'Compacted ws'
  });
  backdateRecord('workspaceSessions', ws.id, oldIso);
  store.event(ws.id, 'text', { turnId: 't1', agentName: 'Orchestra', text: 'hello ' });
  store.event(ws.id, 'usage', { total: 1 });
  store.event(ws.id, 'text', { turnId: 't1', agentName: 'Orchestra', text: 'world' });
  // Different agent/turn should NOT merge
  store.event(ws.id, 'text', { turnId: 't1', agentName: 'Worker', text: 'subagent' });
  store.event(ws.id, 'text', { turnId: 't2', agentName: 'Orchestra', text: 'next turn' });

  // 4. Recent job inside grace window should NOT be compacted
  const recentJob = store.put('jobs', {
    repoId: repo.id,
    projectId: project.id,
    authorId: owner.id,
    title: 'Fresh completed job',
    status: 'completed'
  });
  store.event(recentJob.id, 'text', 'a');
  store.event(recentJob.id, 'text', 'b');
  store.event(recentJob.id, 'usage', { n: 1 });

  // 5. Large bloat in expired invites, approvals, deliveries, watches, stale triggers, externalOperations cap (50), old pipeline evidence & audit
  for (let i = 0; i < 60; i++) {
    store.put('invites', { hash: `exp-${i}`, expires: now - 1000, padding: 'P'.repeat(2000) });
  }
  const veryOldIso = new Date(now - 5 * 86400_000).toISOString();
  const appExp = store.put('workspaceApprovals', { sessionId: ws.id, status: 'consumed', expires: now - 1000 });
  backdateRecord('workspaceApprovals', appExp.id, veryOldIso);
  const delvDone = store.put('workspaceDeliveries', { toSessionId: ws.id, status: 'delivered', text: 'done' });
  backdateRecord('workspaceDeliveries', delvDone.id, veryOldIso);
  const wSettled = store.put('agentWatches', { kind: 'job', status: 'completed', targetIds: [finJob.id] });
  backdateRecord('agentWatches', wSettled.id, veryOldIso);
  const wWatching = store.put('agentWatches', { kind: 'job', status: 'watching', targetIds: [finJob.id] });
  backdateRecord('agentWatches', wWatching.id, veryOldIso);
  const staleTrig = store.put('triggers', { id: 'missing-wf:missing-chg:a:b:ev' });

  const extDep = store.put('externalDeployments', { repoId: repo.id, projectId: project.id, name: 'ext', status: 'linked' });
  let oldestPinnedId = '';
  for (let i = 0; i < 60; i++) {
    const op = store.put('externalOperations', { deploymentId: extDep.id, repoId: repo.id, projectId: project.id, operation: 'deploy', status: 'succeeded' });
    backdateRecord('externalOperations', op.id, new Date(now - (60 - i) * 60_000).toISOString());
    if (i === 0) oldestPinnedId = op.id;
  }
  store.put('externalDeployments', { id: extDep.id, lastOperationId: oldestPinnedId });
  const mixed = store.put("externalDeployments", {repoId: repo.id, projectId: project.id});
  for (let i=0; i<55; i++) store.put("externalOperations", {deploymentId:mixed.id, operation:"status", status:"succeeded"});
  for (const operation of ["deploy","rollback"]) store.put("externalOperations", {deploymentId:mixed.id, operation, status:"succeeded"});
  const chgForPipe = store.put('changes', {
    repoId: repo.id,
    projectId: project.id,
    title: 'Closed pipe change',
    source: 'relay/p',
    target: 'main',
    status: 'merged'
  });
  store.put('changePipelines', {
    id: chgForPipe.id,
    changeId: chgForPipe.id,
    status: 'completed',
    evidence: [{ stage: 'test', checks: [{ id: 'ck1', log: 'X'.repeat(50000) }] }]
  });
  const ckRecent = store.put('checks', { changeId: chgForPipe.id, status: 'passed', log: 'R'.repeat(50000) });
  backdateRecord('checks', ckRecent.id, oldIso);
  const olderThanClosedIso = new Date(now - 5 * 86400_000).toISOString();
  const chgForOldCheck = store.put('changes', {
    repoId: repo.id,
    projectId: project.id,
    title: 'Old closed check change',
    source: 'relay/old-ck',
    target: 'main',
    status: 'closed'
  });
  const ckRow = store.put('checks', { changeId: chgForOldCheck.id, status: 'passed', log: 'Y'.repeat(50000) });
  backdateRecord('checks', ckRow.id, olderThanClosedIso);
  backdateRecord('changes', chgForOldCheck.id, olderThanClosedIso);
  backdateRecord('changes', chgForPipe.id, oldIso);

  // 6. While an active job is 'running', VACUUM must safely skip!
  const activeJob = store.put('jobs', {
    repoId: repo.id,
    projectId: project.id,
    authorId: owner.id,
    title: 'Running job blocks vacuum',
    status: 'running'
  });

  const busyRes = await runMaintenance({ reason: 'test', nowMs: now, forceVacuum: true });
  assert.equal(busyRes.vacuumRan, false);
  assert.equal(busyRes.vacuumSkippedReason, 'active_work_in_progress');
  assert.equal(store.allEvents('deleted-job-orphan').length, 0);
  assert.equal(busyRes.invitesPurged, 60);
  assert.ok(busyRes.approvalsPurged >= 1);
  assert.ok(busyRes.deliveriesPurged >= 1);
  assert.ok(busyRes.watchesPurged >= 1);
  assert.ok(busyRes.triggersPurged >= 1);
  assert.equal(store.get('workspaceApprovals', appExp.id), undefined);
  assert.equal(store.get('workspaceDeliveries', delvDone.id), undefined);
  assert.equal(store.get('agentWatches', wSettled.id), undefined);
  assert.ok(store.get('agentWatches', wWatching.id), 'Active watching watch preserved');
  assert.equal(store.get('triggers', staleTrig.id), undefined);
  assert.ok(store.get('externalOperations', oldestPinnedId), 'lastOperationId preserved even past cap');
  assert.equal(store.all('externalOperations').filter((o) => o.deploymentId === extDep.id).length, 51, 'Kept 50 latest + 1 pinned lastOperationId');
  assert.equal(store.all("externalOperations").filter(o=>o.deploymentId===mixed.id).length,52,"reads do not evict deploy or rollback");
  assert.ok(busyRes.pipelineEvidenceCompacted >= 1);
  assert.equal(busyRes.checkLogsCompacted, 1);
  assert.equal(store.get('checks', ckRecent.id)?.log?.length, 50000, 'Recent closed-change check log preserved inside closedChangeWorktreeDays');
  assert.ok((store.get('checks', ckRow.id)?.log?.length || 0) <= 2000 && store.get('checks', ckRow.id)?.logTruncated);
  const compactedPipeLog = store.get('changePipelines', chgForPipe.id)?.evidence?.[0]?.checks?.[0]?.log || '';
  assert.ok(compactedPipeLog.length > 0 && compactedPipeLog.length <= 2000);

  // Check coalesced job events
  const jobEv = store.allEvents(finJob.id);
  assert.equal(jobEv.find((e: any) => e.type === 'thinking')?.data, 'think-1 think-2');
  assert.equal(jobEv.find((e: any) => e.type === 'text')?.data, 'part-1 part-2');
  assert.ok(!jobEv.some((e: any) => ['tool_update', 'usage', 'final_text'].includes(e.type)));
  const testEv = jobEv.find((e: any) => e.type === 'test_output');
  assert.ok(testEv && typeof testEv.data === 'string' && testEv.data.length <= 32768 && testEv.data.endsWith('B'.repeat(100)));
  assert.ok(jobEv.some((e: any) => e.type === 'tool_result'));
  assert.ok(jobEv.some((e: any) => e.type === 'result'));

  // Check workspace session object coalescing
  const wsEv = store.allEvents(ws.id);
  assert.equal(wsEv.length, 3);
  assert.deepEqual(wsEv[0].data, { turnId: 't1', agentName: 'Orchestra', text: 'hello world' });
  assert.deepEqual(wsEv[1].data, { turnId: 't1', agentName: 'Worker', text: 'subagent' });
  assert.deepEqual(wsEv[2].data, { turnId: 't2', agentName: 'Orchestra', text: 'next turn' });

  // Recent job untouched inside grace window
  assert.equal(store.allEvents(recentJob.id).length, 3);

  // Second run without active job runs VACUUM and shrinks SQLite size (all compactions must be strictly idempotent)
  store.del('jobs', activeJob.id);
  const finJobSeqsBefore = store.allEvents(finJob.id).map((e: any) => e.seq);
  const ckRowUpdatedBefore = store.get('checks', ckRow.id)?.updated;
  const sizeBeforeVac = statSync(join(store.dataDir, 'relay.sqlite')).size;
  const cleanRes = await runMaintenance({ reason: 'test', nowMs: now, forceVacuum: true });
  assert.equal(cleanRes.vacuumRan, true);
  assert.equal(cleanRes.eventRowsCoalesced, 0, 'Event compaction is idempotent on second run');
  assert.equal(cleanRes.eventRowsDeleted, 0, 'Repeated sweep deletes zero event rows');
  assert.equal(cleanRes.checkLogsCompacted, 0, 'Check log compaction is idempotent on second run');
  assert.equal(cleanRes.pipelineEvidenceCompacted, 0, 'Pipeline evidence compaction is idempotent on second run');
  assert.deepEqual(store.allEvents(finJob.id).map((e: any) => e.seq), finJobSeqsBefore, 'Compacted event rows are not rewritten');
  assert.equal(store.get('checks', ckRow.id)?.updated, ckRowUpdatedBefore, 'Compacted check record is not rewritten');
  const sizeAfterVac = statSync(join(store.dataDir, 'relay.sqlite')).size;
  assert.ok(sizeAfterVac <= sizeBeforeVac);
});

test('awaiting_approval does not stall repo/VACUUM, pipelineId protects open planning jobs, and retentionAt preserves release age', async () => {
  const now = Date.now();
  const oldIso = new Date(now - 40 * 86400_000).toISOString();
  const fourDaysAgoIso = new Date(now - 4 * 86400_000).toISOString();

  // 1. awaiting_approval job protects its own branch/worktree while NOT blocking unrelated branch pruning or VACUUM
  const awaitWt = await git.createWorktree(repo, 'await-keep', repo.base, 'Await Approval');
  const awaitJob = store.put('jobs', {
    id: 'await-keep',
    repoId: repo.id,
    projectId: project.id,
    authorId: owner.id,
    kind: 'implement',
    title: 'Await Approval',
    status: 'awaiting_approval',
    path: awaitWt,
    sourceSha: await git.revision(repo, repo.base)
  });
  backdateRecord('jobs', awaitJob.id, oldIso);

  const staleWt = await git.createWorktree(repo, 'stale-while-awaiting', repo.base);
  await git.git(repo.path, 'worktree', 'remove', '--force', staleWt);
  // Ensure the branch has an old commit date via git branch + commit or closedBranchDays=0
  const openChg = store.put('changes', {
    repoId: repo.id,
    projectId: project.id,
    title: 'Long-lived open change',
    source: 'relay/long-open',
    target: 'main',
    status: 'open',
    authorId: owner.id
  });
  const openPipe = store.put('changePipelines', {
    id: openChg.id,
    changeId: openChg.id,
    repoId: repo.id,
    projectId: project.id,
    status: 'paused',
    evidence: []
  });
  // Read-only design job has changeId: undefined and pipelineId: openPipe.id
  const designJob = store.put('jobs', {
    repoId: repo.id,
    projectId: project.id,
    authorId: owner.id,
    kind: 'review',
    title: 'design: Long-lived open change',
    status: 'completed',
    pipelineId: openPipe.id,
    pipelineStage: 'design',
    finished: oldIso
  });
  backdateRecord('jobs', designJob.id, oldIso);

  // Failed release without verifiedAt/finished backdated 4 days ago; worktree pruned at now, record purged at now + 26.5d
  const failWt = join(store.dataDir, 'worktrees', 'release-rel-ret-anchor');
  await mkdir(failWt, { recursive: true });
  await writeFile(join(failWt, 'bin.dat'), 'z'.repeat(1024));
  const failRel = store.put('releases', {
    id: 'rel-ret-anchor',
    repoId: repo.id,
    sha: await git.revision(repo, repo.base),
    status: 'failed',
    path: failWt
  });
  backdateRecord('releases', failRel.id, fourDaysAgoIso);

  try {
    saveMaintenancePolicy({ closedBranchDays: 0 }, owner.id);
    const res1 = await runMaintenance({ reason: 'test', nowMs: now, forceVacuum: true });
    assert.equal(res1.vacuumRan, true, 'awaiting_approval job must not block VACUUM');
    const branchesAfter1 = await git.branches(repo);
    assert.ok(!branchesAfter1.includes('relay/stale-while-awaiting'), 'Unrelated branch pruned despite awaiting_approval job');
    assert.ok(branchesAfter1.includes(git.worktreeBranchName(awaitJob.id, awaitJob.title)), 'awaiting_approval branch protected');
    assert.ok(existsSync(awaitWt), 'awaiting_approval worktree protected');
    assert.ok(store.get('jobs', designJob.id), 'Open-change planning job (pipelineId only) must NOT be purged');

    const prunedRel = store.get('releases', failRel.id)!;
    assert.equal(prunedRel.pruned, true);
    assert.ok(!existsSync(failWt));
    assert.ok(prunedRel.retentionAt, 'retentionAt anchor preserved before worktree prune');

    // 26.5 days later = 30.5 days after original failure -> record is purged on schedule
    const res2 = await runMaintenance({ reason: 'test', nowMs: now + 26.5 * 86400_000 });
    assert.equal(store.get('releases', failRel.id), undefined, 'Failed release record purged 30d after original failure, not delayed by worktree prune');
    assert.ok(res2.releasesRecordsPruned >= 1);
  } finally {
    saveMaintenancePolicy({ closedBranchDays: 7 }, owner.id);
    const aj = store.get('jobs', awaitJob.id);
    if (aj) await deleteJobCascade(aj).catch(() => {});
    const dj = store.get('jobs', designJob.id);
    if (dj) await deleteJobCascade(dj).catch(() => {});
    store.del('changePipelines', openPipe.id);
    store.del('changes', openChg.id);
    await git.git(repo.path, 'branch', '-D', 'relay/stale-while-awaiting').catch(() => {});
    if (store.get('releases', failRel.id)) store.del('releases', failRel.id);
    await rm(failWt, { recursive: true, force: true }).catch(() => {});
  }
});

test('maintenance REST endpoints enforce admin access, update policy, run sweeps, and scheduler stops cleanly', async () => {
  assert.equal((await req('GET', '/api/self/maintenance')).statusCode, 401);
  assert.equal((await req('GET', '/api/self/maintenance', viewerToken)).statusCode, 403);
  assert.equal((await req('PUT', '/api/self/maintenance', viewerToken, { enabled: false })).statusCode, 403);
  assert.equal((await req('POST', '/api/self/maintenance/run', viewerToken, {})).statusCode, 403);

  const getRes = await req('GET', '/api/self/maintenance', ownerToken);
  assert.equal(getRes.statusCode, 200);
  const body = getRes.json();
  assert.equal(body.policy.enabled, true);
  assert.equal(typeof body.storage.db.totalBytes, 'number');
  assert.equal(typeof body.storage.directories.totalDataBytes, 'number');

  const putRes = await req('PUT', '/api/self/maintenance', ownerToken, {
    keepReadyReleases: 3,
    auditRetentionDays: 60
  });
  assert.equal(putRes.statusCode, 200);
  assert.equal(getMaintenancePolicy().keepReadyReleases, 3);
  assert.equal(getMaintenancePolicy().auditRetentionDays, 60);

  const runRes = await req('POST', '/api/self/maintenance/run', ownerToken, { dryRun: true });
  assert.equal(runRes.statusCode, 200);
  assert.equal(runRes.json().lastRun.vacuumSkippedReason, 'dry_run');

  saveMaintenancePolicy({ keepReadyReleases: 2, auditRetentionDays: 90 }, owner.id);

  const stop = startMaintenanceScheduler();
  stop();
  await waitForMaintenance();
});

test('pruned non-read-only job rejects resume and submitChangeForJob, forks from saved commit, while pruned read-only job recreates detached worktree', async () => {
  const now = Date.now();
  const oldIso = new Date(now - 20 * 86400_000).toISOString();

  // Create standalone implement job with its own commit beyond repo.base
  const implWt = await git.createWorktree(repo, 'impl-pruned-job', repo.base, 'Pruned implement task');
  await writeFile(join(implWt, 'work.txt'), 'saved commit work\n');
  await git.git(implWt, 'add', '.');
  await git.git(implWt, 'commit', '-m', 'Task work commit');
  const implSha = await git.git(implWt, 'rev-parse', 'HEAD');
  const baseSha = await git.revision(repo, repo.base);
  const implBranch = await git.git(implWt, 'branch', '--show-current');

  const implJob = store.put('jobs', {
    id: 'impl-pruned-job',
    repoId: repo.id,
    projectId: project.id,
    authorId: owner.id,
    kind: 'implement',
    title: 'Pruned implement task',
    prompt: 'Implement feature',
    status: 'completed',
    path: implWt,
    sourceSha: implSha,
    baseSha,
    finished: oldIso
  });
  backdateRecord('jobs', implJob.id, oldIso);

  // Also create a pruned read-only review job to verify read-only resume still recreates detached worktree
  const revWt = await git.createWorktree(repo, 'rev-pruned-job', repo.base, 'Pruned review task', { detached: true });
  const reviewConnection = store.put('connections', { name: 'Review fixture', provider: 'openai', ownerId: owner.id, status: 'connected' });
  const revJob = store.put('jobs', {
    id: 'rev-pruned-job',
    connectionId: reviewConnection.id,
    repoId: repo.id,
    projectId: project.id,
    authorId: owner.id,
    kind: 'review',
    title: 'Pruned review task',
    prompt: 'Review repo',
    status: 'completed',
    path: revWt,
    sourceSha: baseSha,
    baseSha,
    finished: oldIso
  });
  backdateRecord('jobs', revJob.id, oldIso);

  let forkedImpl: any;
  try {
    // Keep closedBranchDays longer than standaloneWorktreeDays so branch may still exist when worktree is pruned
    saveMaintenancePolicy({ standaloneWorktreeDays: 14, closedBranchDays: 30, readOnlyWorktreeHours: 24 }, owner.id);
    const summary = await runMaintenance({ reason: 'test', nowMs: now });
    assert.ok(summary.worktreesPruned >= 2);

    const prunedImpl = store.get('jobs', implJob.id)!;
    assert.equal(prunedImpl.path, null);
    assert.equal(prunedImpl.worktreePruned, true);
    assert.equal(prunedImpl.sourceSha, implSha);
    assert.ok(!existsSync(implWt));

    // 1. POST /api/jobs/:id/action resume must fail immediately without queueing or creating a worktree
    const actionRes = await req('POST', `/api/jobs/${implJob.id}/action`, ownerToken, {
      action: 'resume',
      text: 'Continue'
    });
    assert.equal(actionRes.statusCode, 400);
    assert.match(actionRes.json().error, /missing or was pruned\. Fork this task/i);
    assert.equal(store.get('jobs', implJob.id)?.status, 'completed');

    // 2. Direct runJob / executeJob must fail with the pruned error without resetting sourceSha or recreating worktree
    await jobsMod.runJob(prunedImpl);
    const afterRunImpl = store.get('jobs', implJob.id)!;
    assert.equal(afterRunImpl.status, 'failed');
    assert.match(afterRunImpl.error, /missing or was pruned\. Fork this task/i);
    assert.equal(afterRunImpl.path, null);
    assert.equal(afterRunImpl.sourceSha, implSha);
    assert.equal(afterRunImpl.worktreePruned, true);
    assert.ok(!existsSync(implWt));

    // 3. submitChangeForJob must reject cleanly on pruned implement job
    await assert.rejects(
      () => jobsMod.submitChangeForJob(afterRunImpl, repo, owner),
      /pruned.*Fork this task/i
    );

    // 4. forkJob must recreate worktree cleanly at saved sourceSha (preserving committed work!)
    forkedImpl = await jobsMod.forkJob(afterRunImpl, owner, 'Forked pruned implement');
    assert.ok(forkedImpl.path && existsSync(forkedImpl.path));
    assert.equal(forkedImpl.sourceSha, implSha);
    assert.equal(await git.git(forkedImpl.path, 'rev-parse', 'HEAD'), implSha);
    assert.equal(existsSync(join(forkedImpl.path, 'work.txt')), true);

    // 5. Pruned read-only review job CAN still resume and recreate a detached worktree
    const prunedRev = store.get('jobs', revJob.id)!;
    assert.equal(prunedRev.path, null);
    assert.equal(prunedRev.worktreePruned, true);
    const revActionRes = await req('POST', `/api/jobs/${revJob.id}/action`, ownerToken, { action: 'resume' });
    assert.equal(revActionRes.statusCode, 200, revActionRes.body);
    await jobsMod.runJob(store.get('jobs', revJob.id)!);
    const resumedRev = store.get('jobs', revJob.id)!;
    assert.ok(resumedRev.path && existsSync(resumedRev.path));
    assert.equal(resumedRev.worktreePruned, false);
    const revHead = await git.git(resumedRev.path, 'symbolic-ref', '-q', 'HEAD').catch(() => 'DETACHED');
    assert.equal(revHead, 'DETACHED');
  } finally {
    saveMaintenancePolicy({ standaloneWorktreeDays: 14, closedBranchDays: 7, readOnlyWorktreeHours: 24 }, owner.id);
    for (const id of [implJob.id, revJob.id, forkedImpl?.id].filter(Boolean)) {
      const j = store.get('jobs', id);
      if (j) await deleteJobCascade(j).catch(() => {});
    }
    if (implBranch) await git.git(repo.path, 'branch', '-D', implBranch).catch(() => {});
  }
});

test('runExternalOperation cleans up external-runs/<opId> connection file in finally on success and failure', async () => {
  const finishOp = async (id: string) => {
    for (let i = 0; i < 400; i++) {
      const o = store.get('externalOperations', id)!;
      if (!['ready', 'running'].includes(o.status)) {
        // Wait briefly for finally block rm() + finish audit after status write
        if (
          !existsSync(join(store.dataDir, 'external-runs', id, 'connection.mjs')) &&
          store.all('audit').some((a) => a.action === 'external.operation.finish' && String(a.target).startsWith(`${id}:`))
        ) {
          return o;
        }
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    throw Error(`External operation ${id} did not finish and clean up in time`);
  };

  const extDep = store.put('externalDeployments', {
    projectId: project.id,
    repoId: repo.id,
    name: 'ExtFinallyCleanup',
    status: 'authoring',
    policy: 'manual'
  });

  // 1. Succeeding operation creates external-runs/<opId> during run and removes connection.mjs in finally
  const okConn = externalMod.saveConnectionDraft(
    extDep.id,
    {
      content: 'export default async (i) => { console.log("CWD=" + process.cwd()); return { ok: true, op: i.operation }; };',
      notes: 'Logs cwd then succeeds.',
      checkoutPaths: []
    },
    owner
  );
  externalMod.approveConnection(extDep.id, okConn.digest, owner);
  const okOp = await externalMod.requestExternalOperation(extDep.id, { operation: 'status' }, owner);
  const doneOk = await finishOp(okOp.id);
  assert.equal(doneOk.status, 'succeeded', doneOk.error);
  const okRunDir = join(store.dataDir, 'external-runs', okOp.id);
  assert.ok(doneOk.log.includes(okRunDir), 'Verified external-runs/<opId> directory was created and used as cwd');
  assert.ok(existsSync(join(okRunDir, 'output.log')));
  assert.ok(!existsSync(join(okRunDir, 'connection.mjs')));

  // 2. Failing operation also removes connection.mjs in finally
  const failConn = externalMod.saveConnectionDraft(
    extDep.id,
    {
      content: 'export default async () => { console.log("FAIL_CWD=" + process.cwd()); throw Error("boom"); };',
      notes: 'Logs cwd then throws.',
      checkoutPaths: []
    },
    owner
  );
  externalMod.approveConnection(extDep.id, failConn.digest, owner);
  const failOp = await externalMod.requestExternalOperation(extDep.id, { operation: 'inspect' }, owner);
  const doneFail = await finishOp(failOp.id);
  assert.equal(doneFail.status, 'failed');
  const failRunDir = join(store.dataDir, 'external-runs', failOp.id);
  assert.ok(doneFail.log.includes(failRunDir), 'Verified external-runs/<opId> directory existed during failing run');
  assert.ok(existsSync(join(failRunDir, 'output.log')));
  assert.ok(!existsSync(join(failRunDir, 'connection.mjs')));

  store.del('externalOperations', okOp.id);
  store.del('externalOperations', failOp.id);
  store.del('externalConnections', okConn.id);
  store.del('externalConnections', failConn.id);
  store.del('externalDeployments', extDep.id);
});

test('structuredJobFileDiff handles untracked and tracked files and shouldRunPostJobTests skips pipeline jobs', async () => {
  const project = store.put('projects', { name: 'Diff & PostTest' });
  const user = store.put('users', { name: 'User', role: 'owner' });
  const srcDir = join(rootDir, 'diff-repo-src');
  await mkdir(srcDir, { recursive: true });
  await git.command('git', ['init', '-b', 'main', srcDir]);
  await git.git(srcDir, 'config', 'user.name', 'Test');
  await git.git(srcDir, 'config', 'user.email', 'test@example.com');
  await writeFile(join(srcDir, 'tracked.txt'), 'line1\n');
  await git.git(srcDir, 'add', '.');
  await git.git(srcDir, 'commit', '-m', 'init');
  const repo = await git.importRepository(srcDir, 'DiffRepo', project.id);
  const wt = await git.createWorktree(repo, 'diff-job', 'main', 'Diff Job');
  await writeFile(join(wt, 'tracked.txt'), 'line1\nline2\n');
  await writeFile(join(wt, 'untracked.txt'), 'hello\nworld');

  const secret = join(rootDir, 'diff-secret');
  await writeFile(secret, 'SECRET_CONTENT');
  await symlink(secret, join(wt, 'untracked-link'));
  const job = store.put('jobs', { repoId: repo.id, projectId: project.id, authorId: user.id, kind: 'implement', title: 'Diff Job', path: wt, status: 'completed' });
  const sDiff = await jobsMod.structuredJobDiff(job);
  assert.ok(sDiff.files.some((f: any) => f.path === 'tracked.txt'));
  assert.ok(sDiff.files.some((f: any) => f.path === 'untracked.txt' && f.status === '?'));
  const untrackedFileDiff = await jobsMod.structuredJobFileDiff(job, 'untracked.txt');
  assert.ok(untrackedFileDiff.patch.includes('--- /dev/null'));
  assert.ok(untrackedFileDiff.patch.includes('+++ b/untracked.txt'));
  assert.equal(untrackedFileDiff.hunks.length, 1);
  const linkDiff = await jobsMod.structuredJobFileDiff(job, 'untracked-link');
  assert.ok(linkDiff.patch.includes(secret));
  assert.ok(!linkDiff.patch.includes('SECRET_CONTENT'));
  const trackedFileDiff = await jobsMod.structuredJobFileDiff(job, 'tracked.txt');
  assert.ok(trackedFileDiff.patch.includes('+line2'));

  assert.equal(jobsMod.shouldRunPostJobTests({ kind: 'implement' } as any), true);
  assert.equal(jobsMod.shouldRunPostJobTests({ kind: 'implement', pipelineId: 'cr-1' } as any), false);
  assert.equal(jobsMod.shouldRunPostJobTests({ kind: 'review' } as any), false);
  assert.equal(jobsMod.shouldRunPostJobTests({ kind: 'test' } as any), false);

  await git.git(repo.path, 'worktree', 'remove', '--force', wt).catch(() => {});
  store.del('jobs', job.id);
});
