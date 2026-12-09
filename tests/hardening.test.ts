import { afterAll, beforeAll, test } from 'bun:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const root = await mkdtemp(join(tmpdir(), 'orchestra-hardening-'));
process.env.RELAY_DATA_DIR = join(root, 'data');
process.env.ORCHESTRA_DATA_DIR = process.env.RELAY_DATA_DIR;
delete process.env.RELAY_TLS_CERT;
delete process.env.RELAY_TLS_KEY;

const s = await import('../src/server/store.js');
const git = await import('../src/server/git.js');
const jobs = await import('../src/server/jobs.js');
const control = await import('../src/server/admin-control.js');
const cleanup = await import('../src/server/cleanup.js');
const { recoverStartupState } = await import('../src/server/startup.js');
const { BoundedTimestampMap } = await import('../src/server/routes/context.js');
const { createApp } = await import('../src/server/app.js');

const app = await createApp();
await app.ready();

const ownerSetup = s.redeemInvite(s.issueInvite(undefined, 'owner').token, 'Owner');
const owner = ownerSetup.user;
const ownerToken = ownerSetup.token;

const project = s.put('projects', { name: 'Hardening Project' });
const otherProject = s.put('projects', { name: 'Other Project' });
const operatorSetup = s.redeemInvite(s.issueInvite(undefined, 'operator', [project.id]).token, 'Operator');
const operator = operatorSetup.user;
const operatorToken = operatorSetup.token;
const viewerSetup = s.redeemInvite(s.issueInvite(undefined, 'viewer', [project.id]).token, 'Viewer');
const viewerToken = viewerSetup.token;

const sourceRepo = join(root, 'source-repo');
let repo: any;

beforeAll(async () => {
  await git.command('git', ['init', '-b', 'main', sourceRepo]);
  await git.git(sourceRepo, 'config', 'user.name', 'Hardening Test');
  await git.git(sourceRepo, 'config', 'user.email', 'hardening@example.invalid');
  await writeFile(join(sourceRepo, 'README.md'), 'hello\n');
  await git.git(sourceRepo, 'add', '.');
  await git.git(sourceRepo, 'commit', '-m', 'init');
  repo = await git.importRepository(sourceRepo, 'Main Repo', project.id, 'main');
});

afterAll(async () => {
  await jobs.shutdownJobs();
  await control.shutdownAdminActions();
  await app.close();
  s.db.close();
  await rm(root, { recursive: true, force: true });
});

const req = (method: string, url: string, token?: string, payload?: unknown) =>
  app.inject({
    method: method as any,
    url,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    ...(payload !== undefined ? { payload: payload as any } : {})
  });

test('owner invitations and device revocation require an owner and token responses are not cacheable', async () => {
  const adminUser = s.redeemInvite(s.issueInvite(undefined, 'admin').token, 'Admin');
  const otherOwner = s.redeemInvite(s.issueInvite(undefined, 'owner').token, 'Other owner');
  const device = s.all('devices').find((d) => d.userId === otherOwner.user.id)!;
  const before = s.all('invites').length;
  const deniedInvite = await req('POST', '/api/invites', adminUser.token, { userId: otherOwner.user.id });
  assert.equal(deniedInvite.statusCode, 403);
  assert.equal(deniedInvite.headers['cache-control'], 'no-store');
  assert.equal(s.all('invites').length, before);
  assert.equal((await req('DELETE', `/api/devices/${device.id}`, adminUser.token)).statusCode, 403);
  assert.ok(s.get('devices', device.id));

  const issued = await req('POST', '/api/invites', ownerToken, { userId: otherOwner.user.id });
  assert.equal(issued.statusCode, 200, issued.body);
  assert.equal(issued.headers['cache-control'], 'no-store');
  const token = new URL(issued.json().url).hash.slice(1);
  const redeemed = await req('POST', '/api/redeem', undefined, { token, name: 'Owner device' });
  assert.equal(redeemed.statusCode, 200, redeemed.body);
  assert.equal(redeemed.headers['cache-control'], 'no-store');
  assert.equal((await req('DELETE', `/api/devices/${device.id}`, ownerToken)).statusCode, 200);
  assert.equal(s.get('devices', device.id), undefined);
});

test('device deletion uses current target and actor roles after account changes', async () => {
  const administrator = s.redeemInvite(s.issueInvite(undefined, 'admin').token, 'Device admin');
  const target = s.redeemInvite(s.issueInvite(undefined, 'operator').token, 'Device target');
  const targetDevice = s.all('devices').find(d => d.userId === target.user.id)!;
  assert.equal((await req('PATCH', `/api/users/${target.user.id}`, ownerToken, { role: 'owner' })).statusCode, 200);
  assert.equal((await req('DELETE', `/api/devices/${targetDevice.id}`, administrator.token)).statusCode, 403);
  assert.ok(s.get('devices', targetDevice.id));
  assert.equal((await req('PATCH', `/api/users/${administrator.user.id}`, ownerToken, { role: 'operator' })).statusCode, 200);
  assert.equal((await req('PATCH', `/api/users/${target.user.id}`, administrator.token, { disabled: true })).statusCode, 403);
  assert.notEqual(s.get('users', target.user.id)?.disabled, true);
});

test('existing-account invites cannot acquire a later owner role', async () => {
  const adminUser = s.redeemInvite(s.issueInvite(undefined, 'admin').token, 'Invite admin');
  const target = s.redeemInvite(s.issueInvite(undefined, 'operator').token, 'Promoted user');
  const issued = await req('POST', '/api/invites', adminUser.token, { userId: target.user.id });
  assert.equal(issued.statusCode, 200, issued.body);
  const token = new URL(issued.json().url).hash.slice(1);
  const promoted = await req('PATCH', `/api/users/${target.user.id}`, ownerToken, { role: 'owner' });
  assert.equal(promoted.statusCode, 200, promoted.body);
  const count = s.all('devices').filter(d => d.userId === target.user.id).length;
  const redemption = await req('POST', '/api/redeem', undefined, { token, name: 'Unexpected owner' });
  assert.equal(redemption.statusCode, 400, redemption.body);
  assert.equal(s.all('devices').filter(d => d.userId === target.user.id).length, count);
  const replacement = await req('POST', '/api/invites', ownerToken, { userId: target.user.id });
  assert.equal(replacement.statusCode, 200, replacement.body);
  const freshToken = new URL(replacement.json().url).hash.slice(1);
  assert.equal((await req('POST', '/api/redeem', undefined, { token: freshToken, name: 'Owner device' })).statusCode, 200);
});

test('account changes permanently invalidate pending existing-account invites', async () => {
  const target = s.redeemInvite(s.issueInvite(undefined, 'operator').token, 'Invite lifecycle');
  const roleInvite = await req('POST', '/api/invites', ownerToken, { userId: target.user.id });
  const roleToken = new URL(roleInvite.json().url).hash.slice(1);
  assert.equal((await req('PATCH', `/api/users/${target.user.id}`, ownerToken, { role: 'admin' })).statusCode, 200);
  assert.equal((await req('PATCH', `/api/users/${target.user.id}`, ownerToken, { role: 'operator' })).statusCode, 200);
  assert.equal((await req('POST', '/api/redeem', undefined, { token: roleToken, name: 'stale' })).statusCode, 400);
  const disabledInvite = await req('POST', '/api/invites', ownerToken, { userId: target.user.id });
  const disabledToken = new URL(disabledInvite.json().url).hash.slice(1);
  assert.equal((await req('PATCH', `/api/users/${target.user.id}`, ownerToken, { disabled: true })).statusCode, 200);
  assert.equal((await req('PATCH', `/api/users/${target.user.id}`, ownerToken, { disabled: false })).statusCode, 200);
  assert.equal((await req('POST', '/api/redeem', undefined, { token: disabledToken, name: 'stale' })).statusCode, 400);
  assert.equal(s.all('devices').filter(d => d.userId === target.user.id).length, 1);
});

test('POST /api/deployments/cleanup & /api/previews/cleanup enforce admin/operator authorization', async () => {
  const depProj = s.put('deployments', { projectId: project.id, repoId: repo.id, status: 'stopped', branch: 'main' });
  const depOther = s.put('deployments', { projectId: otherProject.id, repoId: repo.id, status: 'stopped', branch: 'main' });

  // Viewer and non-admin operator cannot run global cleanup (omitted or 'all')
  for (const endpoint of ['/api/deployments/cleanup', '/api/previews/cleanup']) {
    assert.equal((await req('POST', endpoint, viewerToken, {})).statusCode, 403);
    assert.equal((await req('POST', endpoint, viewerToken, { projectId: 'all' })).statusCode, 403);
    assert.equal((await req('POST', endpoint, operatorToken, {})).statusCode, 403);
    assert.equal((await req('POST', endpoint, operatorToken, { projectId: 'all' })).statusCode, 403);
    assert.equal((await req('POST', endpoint, viewerToken, { projectId: project.id })).statusCode, 403);
    assert.equal((await req('POST', endpoint, operatorToken, { projectId: otherProject.id })).statusCode, 403);
    assert.equal((await req('POST', endpoint, ownerToken, { projectId: s.GLOBAL_WORKSPACE_PROJECT_ID })).statusCode, 400);
  }
  assert.ok(s.get('deployments', depProj.id));
  assert.ok(s.get('deployments', depOther.id));

  // Scoped operator cleanup removes only project deployment
  const opClean = await req('POST', '/api/deployments/cleanup', operatorToken, { projectId: project.id });
  assert.equal(opClean.statusCode, 200);
  assert.equal(opClean.json().count, 1);
  assert.equal(s.get('deployments', depProj.id), undefined);
  assert.ok(s.get('deployments', depOther.id));

  // Admin global cleanup removes remaining stopped deployment and audits
  const adminClean = await req('POST', '/api/previews/cleanup', ownerToken, { projectId: 'all' });
  assert.equal(adminClean.statusCode, 200);
  assert.equal(s.get('deployments', depOther.id), undefined);
  assert.ok(s.all('audit').some((a) => a.action === 'deployment.cleanup' && a.target === 'all'));
});

test('PATCH /api/resources/:id validates TS syntax and syncs active extension files on disk', async () => {
  const createRes = await req('POST', '/api/resources', ownerToken, {
    projectId: project.id,
    name: 'live-ext',
    kind: 'extension',
    content: 'export default function init() { return 1; }'
  });
  assert.equal(createRes.statusCode, 200);
  const extId = createRes.json().id;

  const actRes = await req('POST', `/api/resources/${extId}/activate`, ownerToken, {});
  assert.equal(actRes.statusCode, 200);
  const diskPath = s.get('resources', extId)?.path;
  assert.ok(diskPath && existsSync(diskPath));
  assert.equal(await readFile(diskPath, 'utf8'), 'export default function init() { return 1; }');

  // Invalid TS content update on active extension must be rejected and preserve disk file
  const badPatch = await req('PATCH', `/api/resources/${extId}`, ownerToken, {
    content: 'export default function broken( { return ;;;'
  });
  assert.equal(badPatch.statusCode, 400);
  assert.equal(await readFile(diskPath, 'utf8'), 'export default function init() { return 1; }');

  // Valid content update on active extension without active:true rewrites disk file
  const goodPatch = await req('PATCH', `/api/resources/${extId}`, ownerToken, {
    content: 'export default function init() { return 2; }'
  });
  assert.equal(goodPatch.statusCode, 200);
  assert.equal(await readFile(diskPath, 'utf8'), 'export default function init() { return 2; }');
  assert.ok(s.all('audit').some((a) => a.action === 'resource.update' && a.target === extId));

  await req('DELETE', `/api/resources/${extId}`, ownerToken);
});

test('Core API validation, state, audit, and active-execution delete guards', async () => {
  // PATCH /api/repos/:id rejects empty base & invalid connectionId, allows connectionId: ""
  assert.equal((await req('PATCH', `/api/repos/${repo.id}`, ownerToken, { base: '' })).statusCode, 400);
  assert.equal((await req('PATCH', `/api/repos/${repo.id}`, ownerToken, { connectionId: 'missing-conn' })).statusCode, 400);
  const clearRepoConn = await req('PATCH', `/api/repos/${repo.id}`, ownerToken, { connectionId: '' });
  assert.equal(clearRepoConn.statusCode, 200);
  assert.equal(clearRepoConn.json().connectionId, '');

  // MCP servers URL & stdio/sse guards
  assert.equal((await req('POST', '/api/mcp-servers', ownerToken, { name: 'BadProto', type: 'sse', url: 'javascript:alert(1)' })).statusCode, 400);
  assert.equal((await req('POST', '/api/mcp-servers', ownerToken, { name: 'NoUrl', type: 'sse' })).statusCode, 400);
  assert.equal((await req('POST', '/api/mcp-servers', ownerToken, { name: 'NoCmd', type: 'stdio' })).statusCode, 400);
  const goodMcp = await req('POST', '/api/mcp-servers', ownerToken, { name: 'GoodSSE', type: 'sse', url: 'https://example.invalid/mcp', enabled: false, projectId: project.id });
  assert.equal(goodMcp.statusCode, 200);
  assert.equal((await req('PATCH', `/api/mcp-servers/${goodMcp.json().id}`, ownerToken, { type: 'stdio' })).statusCode, 400);
  const patchMcp = await req('PATCH', `/api/mcp-servers/${goodMcp.json().id}`, ownerToken, { type: 'stdio', command: 'echo', url: '' });
  assert.equal(patchMcp.statusCode, 200);
  assert.ok(s.all('audit').some((a) => a.action === 'mcp_server.update' && a.target === goodMcp.json().id));
  s.del('mcpServers', goodMcp.json().id);

  // Connections validate http(s) baseUrl and project IDs
  assert.equal((await req('POST', '/api/connections', ownerToken, {
    name: 'BadConn', provider: 'custom', projects: [],
    config: { name: 'Bad', baseUrl: 'file:///etc/passwd', api: 'openai-completions', models: [{ id: 'm', name: 'M' }] }
  })).statusCode, 400);
  assert.equal((await req('POST', '/api/connections', ownerToken, {
    name: 'GlobalConn', provider: 'openai', projects: [s.GLOBAL_WORKSPACE_PROJECT_ID]
  })).statusCode, 400);

  // Invites & users validation
  const disabledUser = s.put('users', { role: 'viewer', name: 'Disabled', disabled: true, projects: [project.id] });
  assert.equal((await req('POST', '/api/invites', ownerToken, { userId: disabledUser.id })).statusCode, 400);
  assert.equal((await req('POST', '/api/invites', ownerToken, { role: 'viewer', projects: [s.GLOBAL_WORKSPACE_PROJECT_ID] })).statusCode, 400);
  const invRes = await req('POST', '/api/invites', ownerToken, { userId: operator.id, role: 'admin', projects: [otherProject.id] });
  assert.equal(invRes.statusCode, 200);
  const invRow = s.get('invites', invRes.json().id)!;
  assert.equal(invRow.role, 'operator');
  assert.deepEqual(invRow.projects, [project.id]);
  assert.equal((await req('DELETE', `/api/invites/${invRow.id}`, ownerToken)).statusCode, 200);
  assert.equal((await req('DELETE', `/api/invites/${invRow.id}`, ownerToken)).statusCode, 404);
  assert.ok(s.all('audit').some((a) => a.action === 'invite.delete' && a.target === invRow.id));

  assert.equal((await req('DELETE', `/api/devices/${randomUUID()}`, ownerToken)).statusCode, 404);
  assert.equal((await req('PATCH', `/api/users/${operator.id}`, ownerToken, { projects: [s.GLOBAL_WORKSPACE_PROJECT_ID] })).statusCode, 400);
  assert.equal((await req('PATCH', `/api/users/${operator.id}`, ownerToken, { projects: [project.id] })).statusCode, 200);
  assert.ok(s.all('audit').some((a) => a.action === 'user.update' && a.target === operator.id));

  // Jobs: PATCH connectionId, signalJob guards, action cancel audit
  const completedJob = s.put('jobs', { repoId: repo.id, projectId: project.id, authorId: owner.id, status: 'completed', kind: 'implement' });
  assert.equal((await req('PATCH', `/api/jobs/${completedJob.id}`, ownerToken, { connectionId: 'invalid-conn' })).statusCode, 400);
  assert.equal((await req('PATCH', `/api/jobs/${completedJob.id}`, ownerToken, { connectionId: '' })).statusCode, 200);
  assert.throws(() => jobs.signalJob(completedJob.id, 'cancel'), /already finished/);
  assert.equal((await req('POST', `/api/jobs/${completedJob.id}/action`, ownerToken, { action: 'cancel' })).statusCode, 400);

  const queuedJob = s.put('jobs', { repoId: repo.id, projectId: project.id, authorId: owner.id, status: 'queued', kind: 'implement' });
  assert.equal((await req('POST', `/api/jobs/${queuedJob.id}/action`, ownerToken, { action: 'cancel' })).statusCode, 200);
  assert.ok(s.all('audit').some((a) => a.action === 'job.cancel' && a.target === queuedJob.id));

  // Active execution delete guard (409)
  const wt = await git.createWorktree(repo, 'active-guard', repo.base);
  await writeFile(join(wt, 'a.txt'), '1\n');
  await git.git(wt, 'add', '.');
  await git.git(wt, 'commit', '-m', 'a');
  const chg = await git.createChange(repo, 'relay/active-guard', 'main', 'Active guard change', owner.id);
  const activeJob = s.put('jobs', { repoId: repo.id, projectId: project.id, changeId: chg.id, authorId: owner.id, status: 'running', kind: 'implement' });
  assert.equal((await req('DELETE', `/api/changes/${chg.id}`, ownerToken)).statusCode, 409);
  assert.equal((await req('DELETE', `/api/repos/${repo.id}`, ownerToken)).statusCode, 409);

  // Closed change cannot be reviewed
  s.put('jobs', { id: activeJob.id, status: 'cancelled' });
  assert.equal((await req('POST', `/api/changes/${chg.id}/close`, ownerToken)).statusCode, 200);
  assert.equal((await req('POST', `/api/changes/${chg.id}/review`, ownerToken, { body: 'Late', verdict: 'approved' })).statusCode, 400);
  assert.equal((await req('DELETE', `/api/changes/${chg.id}`, ownerToken)).statusCode, 200);
});

test('BoundedTimestampMap and /api/redeem rate limiter bound memory', async () => {
  const map = new BoundedTimestampMap(4, 1000, 2);
  map.set('a', 100);
  map.set('b', 200);
  map.set('c', 2000); // prunes expired 'a' and 'b' (> 1000ms old)
  assert.equal(map.get('a'), undefined);
  assert.equal(map.get('b'), undefined);
  assert.equal(map.size, 1);
  map.set('d', 2001);
  map.set('e', 2002);
  map.set('f', 2003);
  map.set('g', 2004);
  assert.equal(map.size, 4);
  assert.equal(map.get('c'), undefined);

  // Redeem map stays bounded across >1024 distinct IPs without erroring
  for (let i = 0; i < 1030; i++) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/redeem',
      remoteAddress: `10.0.${Math.floor(i / 250)}.${i % 250}`,
      payload: { token: 'invalid-token', name: 'Test' }
    });
    assert.equal(res.statusCode, 400);
  }
});

test('recoverStartupState & shutdownAdminActions handle actions, repos, releases, deployments, and hostCommand', async () => {
  const nonWsAction = s.put('adminActions', { authorId: owner.id, status: 'running', reason: 'Host task' });
  const deadJob = s.put('jobs', { repoId: repo.id, projectId: project.id, authorId: owner.id, status: 'cancelled' });
  const stalePending = s.put('adminActions', { authorId: owner.id, status: 'awaiting_approval', jobId: deadJob.id, reason: 'Stale' });
  const importingRepo = s.put('repos', { projectId: project.id, name: 'Importing', status: 'importing' });
  const buildingRel = s.put('releases', { status: 'building', sha: 'a'.repeat(40) });
  const startingDep = s.put('deployments', { projectId: project.id, repoId: repo.id, status: 'starting', name: 'relay-deploy-starting' });
  const deadRunningDep = s.put('deployments', { projectId: project.id, repoId: repo.id, status: 'running', name: 'dead-container' });
  const liveRunningDep = s.put('deployments', { projectId: project.id, repoId: repo.id, status: 'running', name: 'live-container' });

  await recoverStartupState({
    inspectContainerRunning: async (name) => name === 'live-container'
  });

  assert.equal(s.get('adminActions', nonWsAction.id)?.status, 'interrupted');
  assert.equal(s.get('adminActions', stalePending.id)?.status, 'rejected');
  assert.equal(s.get('repos', importingRepo.id)?.status, 'error');
  assert.equal(s.get('releases', buildingRel.id)?.status, 'failed');
  assert.equal(s.get('deployments', startingDep.id)?.status, 'failed');
  assert.equal(s.get('deployments', deadRunningDep.id)?.status, 'stopped');
  assert.equal(s.get('deployments', liveRunningDep.id)?.status, 'running');
  // Releases table was not polluted with deployments
  assert.equal(s.get('releases', startingDep.id), undefined);

  for (const id of [nonWsAction.id, stalePending.id]) s.del('adminActions', id);
  s.del('repos', importingRepo.id);
  s.del('releases', buildingRel.id);
  for (const id of [startingDep.id, deadRunningDep.id, liveRunningDep.id]) s.del('deployments', id);
});

test('admin-control validation, force:false merge, running delete 409, cwd check, and throttled hostCommand logs', async () => {
  assert.throws(() => control.proposeAction(owner.id, '   ', { kind: 'host', command: 'echo hi', cwd: root }));
  assert.throws(() => control.proposeAction(owner.id, 'bad source', { kind: 'plugin_install', source: 'npm:pkg; rm -rf /' }));
  assert.throws(() => control.proposeAction(owner.id, 'bad turn', { kind: 'host', command: 'echo hi', cwd: root }, { workspaceTurnId: randomUUID() }));

  // Missing extension digest rejected by POST /api/workspace/actions
  const badExtAct = await req('POST', '/api/workspace/actions', ownerToken, {
    reason: 'Enable missing ext',
    action: { kind: 'extension_enable', pluginId: randomUUID(), digest: 'abc' }
  });
  assert.equal(badExtAct.statusCode, 400);

  // DELETE /api/workspace/actions/:id returns 404 for missing and 409 for running
  assert.equal((await req('DELETE', `/api/workspace/actions/${randomUUID()}`, ownerToken)).statusCode, 404);
  const runningAct = s.put('adminActions', { authorId: owner.id, status: 'running', reason: 'Busy' });
  assert.equal((await req('DELETE', `/api/workspace/actions/${runningAct.id}`, ownerToken)).statusCode, 409);
  s.del('adminActions', runningAct.id);

  // merge with force: false respects merge gates and fails when unreviewed
  const wt = await git.createWorktree(repo, 'merge-noforce', repo.base);
  await writeFile(join(wt, 'nf.txt'), 'nf\n');
  await git.git(wt, 'add', '.');
  await git.git(wt, 'commit', '-m', 'nf');
  const chg = await git.createChange(repo, 'relay/merge-noforce', 'main', 'No force', owner.id);
  s.put('repos', { id: repo.id, requireReview: true, testCommand: '' });
  const mergeAct = control.proposeAction(owner.id, 'Merge without force', {
    kind: 'merge',
    changeId: chg.id,
    sourceSha: chg.sourceSha,
    targetSha: chg.targetSha,
    force: false
  });
  await control.decideAction(mergeAct.id, 'approve', owner.id);
  await control.waitForAdminActions();
  assert.equal(s.get('adminActions', mergeAct.id)?.status, 'failed');
  assert.equal(s.get('changes', chg.id)?.status, 'open');
  s.put('repos', { id: repo.id, requireReview: false });
  await cleanup.deleteChangeCascade(chg);

  // hostCommand non-existent cwd fails cleanly
  const badCwdAct = control.proposeAction(owner.id, 'Missing cwd', {
    kind: 'host',
    command: 'echo hi',
    cwd: join(root, 'does-not-exist')
  });
  await control.decideAction(badCwdAct.id, 'approve', owner.id);
  await control.waitForAdminActions();
  assert.equal(s.get('adminActions', badCwdAct.id)?.status, 'failed');
  assert.match(s.get('adminActions', badCwdAct.id)?.error || '', /does not exist/i);

  // Fast-exiting hostCommand flushes final log output on close
  const fastAct = control.proposeAction(owner.id, 'Fast output', {
    kind: 'host',
    command: 'printf "fast-line-1\\nfast-line-2"',
    cwd: root
  });
  await control.decideAction(fastAct.id, 'approve', owner.id);
  await control.waitForAdminActions();
  const fastRow = s.get('adminActions', fastAct.id)!;
  assert.equal(fastRow.status, 'completed');
  assert.match(fastRow.log || '', /fast-line-2/);
});

test('cleanup.ts cascades clean mcpServers, users/connections project refs, adminActions, branches, watches, and block traversal IDs', async () => {
  // Traversal IDs never delete outside dataDir
  const outsideDir = join(root, 'outside-secret');
  await mkdir(outsideDir, { recursive: true });
  await writeFile(join(outsideDir, 'keep.txt'), 'safe');
  await cleanup.deleteWorkspaceSessionCascade({ id: '../../outside-secret', created: '', updated: '' });
  assert.ok(existsSync(join(outsideDir, 'keep.txt')));

  // deleteChangeCascade unlinks jobs.changeId, deletes unused relay/ branch, and prunes agentWatches.pipelineIds
  const wt = await git.createWorktree(repo, 'cleanup-chg', repo.base);
  await writeFile(join(wt, 'cl.txt'), 'cl\n');
  await git.git(wt, 'add', '.');
  await git.git(wt, 'commit', '-m', 'cl');
  const chg = await git.createChange(repo, 'relay/cleanup-chg', 'main', 'Cleanup branch test', owner.id);
  const jobRef = s.put('jobs', { repoId: repo.id, projectId: project.id, changeId: chg.id, status: 'running' });
  const watchThread = s.put('workspaceSessions', { projectId: project.id, status: 'idle' });
  const watchConn = s.put('connections', { name: 'WatchConn', ownerId: owner.id, provider: 'openai', status: 'connected', shared: true, projects: [project.id] });
  const watch = s.put('agentWatches', { kind: 'workspace', projectId: project.id, threadId: watchThread.id, authorId: owner.id, connectionId: watchConn.id, model: 'fixture', status: 'watching', pipelineIds: [chg.id], jobIds: [jobRef.id] });
  await cleanup.deleteChangeCascade(chg);
  assert.equal(s.get('jobs', jobRef.id)?.changeId, null);
  assert.deepEqual(s.get('agentWatches', watch.id)?.pipelineIds, []);
  const branchesAfter = await git.branches(repo);
  assert.equal(branchesAfter.includes('relay/cleanup-chg'), false);

  // deleteJobCascade prunes jobIds and removes empty watching watch
  await cleanup.deleteJobCascade(jobRef);
  assert.equal(s.get('agentWatches', watch.id), undefined);

  // deleteProjectCascade cleans mcpServers, workspaceProcesses, users[].projects, connections[].projects, and adminActions
  const tempProj = s.put('projects', { name: 'Cascade Proj' });
  const tempUser = s.put('users', { role: 'operator', projects: [tempProj.id, project.id] });
  const tempConn = s.put('connections', { name: 'C', ownerId: owner.id, provider: 'test', shared: true, projects: [tempProj.id, project.id] });
  const tempMcp = s.put('mcpServers', { name: 'ProjMcp', projectId: tempProj.id, type: 'stdio', command: 'echo' });
  const orphanTurn = s.put('workspaceTurns', { projectId: tempProj.id, sessionId: 'missing-sess', status: 'completed' });
  const orphanProc = s.put('workspaceProcesses', { turnId: orphanTurn.id, pid: 999999 });
  const pendingAct = s.put('adminActions', { projectId: tempProj.id, authorId: owner.id, status: 'awaiting_approval', reason: 'Pending' });
  const completedAct = s.put('adminActions', { projectId: tempProj.id, authorId: owner.id, status: 'completed', reason: 'Done' });

  await cleanup.deleteProjectCascade(tempProj);
  assert.equal(s.get('projects', tempProj.id), undefined);
  assert.equal(s.get('mcpServers', tempMcp.id), undefined);
  assert.equal(s.get('workspaceTurns', orphanTurn.id), undefined);
  assert.equal(s.get('workspaceProcesses', orphanProc.id), undefined);
  assert.deepEqual(s.get('users', tempUser.id)?.projects, [project.id]);
  assert.deepEqual(s.get('connections', tempConn.id)?.projects, [project.id]);
  assert.equal(s.get('adminActions', pendingAct.id)?.status, 'rejected');
  assert.equal(s.get('adminActions', pendingAct.id)?.projectId, null);
  assert.equal(s.get('adminActions', completedAct.id)?.status, 'completed');
  assert.equal(s.get('adminActions', completedAct.id)?.projectId, null);
});

test('deleteJobCascade preserves deployment-referenced relay branch & deleteWorkspaceSessionCascade unlinks children', async () => {
  const wt = await git.createWorktree(repo, 'dep-keep-branch', repo.base);
  await writeFile(join(wt, 'dk.txt'), 'dk\n');
  await git.git(wt, 'add', '.');
  await git.git(wt, 'commit', '-m', 'dk');
  const branch = 'relay/dep-keep-branch';
  const dep = s.put('deployments', { projectId: project.id, repoId: repo.id, status: 'stopped', branch });
  const job = s.put('jobs', { repoId: repo.id, projectId: project.id, title: 'dep keep branch', path: wt, status: 'completed' });
  // Ensure branch exists
  assert.ok((await git.branches(repo)).includes(branch));
  await cleanup.deleteJobCascade({ ...job, title: undefined, id: 'dep-keep-branch' });
  // relay/dep-keep-branch is still referenced by deployment, so it must survive
  assert.ok((await git.branches(repo)).includes(branch));
  s.del('deployments', dep.id);
  s.del('jobs', job.id);

  // deleteWorkspaceSessionCascade unlinks parent/fork pointers and preserves adminActions
  const parentSess = s.put('workspaceSessions', { projectId: project.id, status: 'idle' });
  const childSess = s.put('workspaceSessions', { projectId: project.id, parentSessionId: parentSess.id, forkedFromSessionId: parentSess.id, status: 'idle' });
  const sessAct = s.put('adminActions', { projectId: project.id, workspaceSessionId: parentSess.id, workspaceTurnId: 'turn-1', status: 'completed', reason: 'Keep' });
  await cleanup.deleteWorkspaceSessionCascade(parentSess);
  assert.equal(s.get('workspaceSessions', parentSess.id), undefined);
  assert.equal(s.get('workspaceSessions', childSess.id)?.parentSessionId, null);
  assert.equal(s.get('workspaceSessions', childSess.id)?.forkedFromSessionId, null);
  assert.equal(s.get('adminActions', sessAct.id)?.workspaceSessionId, null);
  assert.equal(s.get('adminActions', sessAct.id)?.workspaceTurnId, null);
  s.del('workspaceSessions', childSess.id);
  s.del('adminActions', sessAct.id);
});

test('shutdownAdminActions interrupts running hostCommand and GET /api/jobs/:id/events closes on delete', async () => {
  const sleepAct = control.proposeAction(owner.id, 'Sleep test', {
    kind: 'host',
    command: 'sleep 30',
    cwd: root,
    timeout: 60
  });
  await control.decideAction(sleepAct.id, 'approve', owner.id);
  await new Promise((r) => setTimeout(r, 150));
  await control.shutdownAdminActions();
  assert.equal(s.get('adminActions', sleepAct.id)?.status, 'interrupted');
  control.recoverAdminActions();
  s.del('adminActions', sleepAct.id);

  // SSE stream closes cleanly when job is deleted
  const sseApp = await createApp();
  const address = await sseApp.listen({ port: 0, host: '127.0.0.1' });
  const j = s.put('jobs', { repoId: repo.id, projectId: project.id, authorId: owner.id, status: 'running' });
  const ac = new AbortController();
  const res = await fetch(`${address}/api/jobs/${j.id}/events`, {
    headers: { authorization: `Bearer ${ownerToken}` },
    signal: ac.signal
  });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const first = await reader.read();
  assert.ok(!first.done);
  s.del('jobs', j.id);
  s.event(j.id, 'text', 'after-delete');
  const next = await Promise.race([
    reader.read(),
    new Promise<{ done: boolean }>((resolve) => setTimeout(() => resolve({ done: false }), 2000))
  ]);
  assert.equal(next.done, true);
  ac.abort();
  await sseApp.close();
});

test('Round 3 security: ?token= rejected on /api/*, ambient/CLI providers require admin, and merge defaults force=false', async () => {
  // 1a. /api/* rejects ?token= query auth while accepting Authorization: Bearer
  const qRes = await app.inject({ method: 'GET', url: `/api/state?token=${encodeURIComponent(ownerToken)}` });
  assert.equal(qRes.statusCode, 401);
  const bRes = await req('GET', '/api/state', ownerToken);
  assert.equal(bRes.statusCode, 200);

  // 1b. CLI provider and ambient auth admin gates
  const { invalidateExtensionProvidersCache } = await import('../src/server/providers.js');
  const cliExtPath = join(root, 'cli-provider-fixture.mjs');
  await writeFile(cliExtPath, `
export default function(pi) {
  pi.registerProvider('cli-fixture', {
    name: 'CLI Fixture',
    baseUrl: 'cli:fixture',
    apiKey: 'cli-fixture-key',
    api: 'agy-runner',
    models: [{
      id: 'cli-model',
      name: 'CLI Model',
      reasoning: false,
      input: ['text'],
      contextWindow: 32000,
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    }]
  });
}
`);
  const cliPlugin = s.put('adminPlugins', { name: 'cli-fixture', kind: 'extension', status: 'enabled', path: cliExtPath });
  invalidateExtensionProvidersCache();

  const beforeOpenAiKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-host-ambient-test-only';
  try {
    // Non-admin cannot create cli: connection; admin can
    const opCli = await req('POST', '/api/connections', operatorToken, {
      name: 'Op CLI',
      provider: 'cli-fixture',
      projects: [project.id]
    });
    assert.equal(opCli.statusCode, 403);

    const adminCli = await req('POST', '/api/connections', ownerToken, {
      name: 'Admin CLI',
      provider: 'cli-fixture',
      projects: [project.id]
    });
    assert.equal(adminCli.statusCode, 200, adminCli.body);
    assert.equal(adminCli.json().status, 'connected');
    s.del('connections', adminCli.json().id);

    // Even if a cli: connection row exists owned by non-admin, /login is forbidden (403)
    const rogueCli = s.put('connections', { name: 'Rogue CLI', provider: 'cli-fixture', ownerId: operator.id, status: 'disconnected', projects: [] });
    assert.equal((await req('POST', `/api/connections/${rogueCli.id}/login`, operatorToken, { method: 'api_key' })).statusCode, 403);
    s.del('connections', rogueCli.id);

    // GET /api/providers & /api/state keep non-empty methods for non-admin on normal providers despite host env auth
    const opProviders = await req('GET', '/api/providers', operatorToken);
    assert.equal(opProviders.statusCode, 200);
    const opOpenAi = opProviders.json().find((p: any) => p.id === 'openai');
    assert.ok(opOpenAi && opOpenAi.methods.includes('api_key'));
    const opCliProv = opProviders.json().find((p: any) => p.id === 'cli-fixture');
    assert.ok(opCliProv);
    assert.deepEqual(opCliProv.methods, []);

    const adminProviders = await req('GET', '/api/providers', ownerToken);
    assert.equal(adminProviders.statusCode, 200);
    assert.deepEqual(adminProviders.json().find((p: any) => p.id === 'openai')?.methods, []);

    const opState = await req('GET', '/api/state', operatorToken);
    assert.equal(opState.statusCode, 200);
    assert.ok(opState.json().providers.find((p: any) => p.id === 'openai')?.methods.includes('api_key'));

    // Non-admin POST /api/connections for openai creates disconnected (does not piggyback on host env)
    const opConnRes = await req('POST', '/api/connections', operatorToken, {
      name: 'Op OpenAI',
      provider: 'openai',
      projects: []
    });
    assert.equal(opConnRes.statusCode, 200, opConnRes.body);
    assert.equal(opConnRes.json().status, 'disconnected');
    const opConnId = opConnRes.json().id;

    // Non-admin ambient login -> 403
    assert.equal((await req('POST', `/api/connections/${opConnId}/login`, operatorToken, { method: 'ambient' })).statusCode, 403);

    // Non-admin api_key login enters explicit pending login (not short-circuited by host env)
    const opKeyLogin = await req('POST', `/api/connections/${opConnId}/login`, operatorToken, { method: 'api_key' });
    assert.equal(opKeyLogin.statusCode, 200, opKeyLogin.body);
    assert.equal(opKeyLogin.json().status, undefined);
    assert.equal((await req('GET', `/api/connections/${opConnId}/login`, operatorToken)).json().status, 'pending');
    assert.equal((await req('POST', `/api/connections/${opConnId}/cancel-login`, operatorToken, { discard: true })).statusCode, 200);

    // Non-admin re-authenticating an already-connected stored connection is not short-circuited by its own stored secret
    const opStoredConn = s.put('connections', {
      name: 'Op Stored OpenAI',
      provider: 'openai',
      ownerId: operator.id,
      status: 'connected',
      secret: s.encrypt({ type: 'api_key', key: 'sk-op-existing' }),
      projects: []
    });
    const reAuthRes = await req('POST', `/api/connections/${opStoredConn.id}/login`, operatorToken, { method: 'api_key' });
    assert.equal(reAuthRes.statusCode, 200, reAuthRes.body);
    assert.equal(reAuthRes.json().status, undefined);
    assert.equal((await req('GET', `/api/connections/${opStoredConn.id}/login`, operatorToken)).json().status, 'pending');
    assert.equal((await req('POST', `/api/connections/${opStoredConn.id}/cancel-login`, operatorToken, { discard: false })).statusCode, 200);
    s.del('connections', opStoredConn.id);

    // Admin ambient connection and login succeed
    const adminConnRes = await req('POST', '/api/connections', ownerToken, {
      name: 'Admin OpenAI',
      provider: 'openai',
      projects: []
    });
    assert.equal(adminConnRes.statusCode, 200, adminConnRes.body);
    assert.equal(adminConnRes.json().status, 'connected');
    const adminLoginRes = await req('POST', `/api/connections/${adminConnRes.json().id}/login`, ownerToken, { method: 'ambient' });
    assert.equal(adminLoginRes.statusCode, 200, adminLoginRes.body);
    assert.equal(adminLoginRes.json().status, 'connected');
    s.del('connections', adminConnRes.json().id);
  } finally {
    if (beforeOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = beforeOpenAiKey;
    s.del('adminPlugins', cliPlugin.id);
    invalidateExtensionProvidersCache();
  }

  // 1c. admin-control.ts merge defaults force=false and requires explicit force=true to bypass gates
  const wt = await git.createWorktree(repo, 'merge-force-default', repo.base);
  await writeFile(join(wt, 'merge-default.txt'), 'merge default content\n');
  await git.git(wt, 'add', '.');
  await git.git(wt, 'commit', '-m', 'merge force default');
  const chg = await git.createChange(repo, 'relay/merge-force-default', 'main', 'Merge force default test', owner.id);
  const prevRequireReview = repo.requireReview;
  s.put('repos', { id: repo.id, requireReview: true });
  try {
    const defaultMerge = control.proposeAction(owner.id, 'Merge without force', {
      kind: 'merge',
      changeId: chg.id,
      sourceSha: chg.sourceSha,
      targetSha: chg.targetSha
    });
    assert.equal(defaultMerge.action.force, false);
    assert.equal(defaultMerge.status, 'awaiting_approval');
    await control.decideAction(defaultMerge.id, 'approve', owner.id);
    await control.waitForAdminActions();
    assert.equal(s.get('adminActions', defaultMerge.id)?.status, 'failed');
    assert.equal(s.get('changes', chg.id)?.status, 'open');
    s.del('adminActions', defaultMerge.id);

    const forcedMerge = control.proposeAction(owner.id, 'Explicit emergency force merge', {
      kind: 'merge',
      changeId: chg.id,
      sourceSha: chg.sourceSha,
      targetSha: chg.targetSha,
      force: true
    });
    assert.equal(forcedMerge.action.force, true);
    await control.decideAction(forcedMerge.id, 'approve', owner.id);
    await control.waitForAdminActions();
    assert.equal(s.get('adminActions', forcedMerge.id)?.status, 'completed');
    assert.equal(s.get('changes', chg.id)?.status, 'merged');
    const forceAudit = s.all('audit').find((a) => a.action === 'change.force_merge' && a.target === chg.id);
    assert.ok(forceAudit);
    assert.equal(forceAudit.actor, owner.id);
    assert.equal(forceAudit.reason, 'Explicit emergency force merge');
    s.del('adminActions', forcedMerge.id);
  } finally {
    s.put('repos', { id: repo.id, requireReview: prevRequireReview });
    s.del('changes', chg.id);
  }
});

test('operators cannot steer or resume privileged jobs and unavailable connections are rejected', async () => {
 const job = s.put('jobs', { projectId: project.id, repoId: repo.id, authorId: owner.id, kind: 'implement', status: 'failed', title: 'privileged', connectionId: 'missing' });
 for (const action of ['steer', 'resume']) {
  const res = await app.inject({ method: 'POST', url: `/api/jobs/${job.id}/action`, headers: { authorization: `Bearer ${operatorToken}` }, payload: { action, text: 'do this' } });
  assert.equal(res.statusCode, 403);
 }
 const ownerRes = await app.inject({ method: 'POST', url: `/api/jobs/${job.id}/action`, headers: { authorization: `Bearer ${ownerToken}` }, payload: { action: 'resume', connectionId: 'missing' } });
 assert.ok(ownerRes.statusCode >= 400);
 assert.equal(s.get('jobs', job.id)?.status, 'failed');
});

test('check and deployment log endpoints redact stored secrets', async () => {
  const secret = 'regression-secret-check-and-deployment';
  s.put('connections', { provider: 'openai', secret: s.encrypt({ key: secret }) });
  const job = s.put('jobs', { projectId: project.id, repoId: repo.id, authorId: owner.id, status: 'completed' });
  const check = s.put('checks', { jobId: job.id, status: 'failed', log: `before ${secret} after` });
  const deployment = s.put('deployments', { projectId: project.id, repoId: repo.id, status: 'failed', error: `failed ${secret}` });
  for (const url of [`/api/checks/${check.id}/log`, `/api/deployments/${deployment.id}/logs`]) {
    const result = await req('GET', url, viewerToken);
    assert.equal(result.statusCode, 200);
    assert.ok(!result.body.includes(secret));
    assert.match(result.json().log, /\[REDACTED\]/);
  }
  const detail = await req('GET', `/api/jobs/${job.id}`, viewerToken);
  assert.equal(detail.statusCode, 200);
  assert.ok(!detail.body.includes(secret));
  assert.match(detail.json().checks[0].log, /\[REDACTED\]/);
});

test('job configuration and actions protect execution identity and snapshot host tools', async () => {
  const cases = [
    { authorId: owner.id },
    { authorId: operator.id, tools: ['host_terminal'] },
    { authorId: 'missing-user' }
  ];
  for (const extra of cases) {
    const job = s.put('jobs', { projectId: project.id, repoId: repo.id, kind: 'implement', status: 'failed', title: 'protected', ...extra });
    for (const [method, suffix, payload] of [
      ['PATCH', '', { title: 'changed' }],
      ['POST', '/action', { action: 'resume', text: 'do this' }],
      ['POST', '/action', { action: 'steer', text: 'do this' }]
    ] as const) {
      const response = await req(method, `/api/jobs/${job.id}${suffix}`, operatorToken, payload);
      assert.equal(response.statusCode, 403);
    }
    assert.equal(s.get('jobs', job.id)?.title, 'protected');
    assert.equal(s.get('jobs', job.id)?.status, 'failed');
  }
});

test('HTTP job resume atomically reactivates its paused pipeline', async () => {
  const conn = s.put('connections', { ownerId: owner.id, provider: 'openai', status: 'connected' });
  const job = s.put('jobs', { projectId: project.id, repoId: repo.id, authorId: owner.id, kind: 'review', status: 'failed', connectionId: conn.id });
  const pipeline = s.put('changePipelines', { projectId: project.id, currentJobId: job.id, status: 'paused', reason: 'failed', finished: 'earlier', evidence: [{ jobId: job.id, status: 'failed' }] });
  s.put('jobs', { id: job.id, pipelineId: pipeline.id });
  const response = await req('POST', `/api/jobs/${job.id}/action`, ownerToken, { action: 'resume' });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(s.get('jobs', job.id)?.status, 'queued');
  const updated = s.get('changePipelines', pipeline.id)!;
  assert.equal(updated.status, 'running');
  assert.equal(updated.reason, null);
  assert.deepEqual(updated.evidence, []);
});

test('job resume rejects a disabled execution author even for an administrator', async () => {
  const author = s.put('users', { role: 'operator', disabled: true, projects: [project.id] });
  const conn = s.put('connections', { ownerId: author.id, provider: 'openai', status: 'connected', shared: true, projects: [project.id] });
  const job = s.put('jobs', { projectId: project.id, repoId: repo.id, authorId: author.id, kind: 'review', status: 'failed', connectionId: conn.id });
  const response = await req('POST', `/api/jobs/${job.id}/action`, ownerToken, { action: 'resume' });
  assert.equal(response.statusCode, 400, response.body);
  assert.equal(s.get('jobs', job.id)?.status, 'failed');
});

test('job resume rejects an execution author who lost project access', async () => {
  const author = s.put('users', { role: 'operator', projects: [] });
  const conn = s.put('connections', { ownerId: author.id, provider: 'openai', status: 'connected', shared: true, projects: [project.id] });
  const job = s.put('jobs', { projectId: project.id, repoId: repo.id, authorId: author.id, kind: 'review', status: 'failed', connectionId: conn.id });
  const pipeline = s.put('changePipelines', { projectId: project.id, currentJobId: job.id, status: 'paused', evidence: [] });
  s.put('jobs', { id: job.id, pipelineId: pipeline.id });
  const response = await req('POST', `/api/jobs/${job.id}/action`, ownerToken, { action: 'resume' });
  assert.equal(response.statusCode, 400, response.body);
  assert.equal(s.get('jobs', job.id)?.status, 'failed');
  assert.equal(s.get('changePipelines', pipeline.id)?.status, 'paused');
});


test('direct entity routes fail closed for absent or deleted project scope', async () => {
  const orphan = s.put('jobs', { title: 'orphan secret', status: 'failed', authorId: owner.id });
  const deletedProject = s.put('projects', { name: 'Deleted scope' });
  const scoped = s.put('jobs', { projectId: deletedProject.id, title: 'deleted project secret', status: 'failed', authorId: owner.id });
  s.put('users', { id: operator.id, projects: [project.id, deletedProject.id] });
  s.del('projects', deletedProject.id);
  const global = s.put('resources', { name: 'Global', kind: 'prompt', content: 'admin only' });
  try {
    for (const token of [operatorToken, ownerToken]) {
      assert.equal((await req('GET', `/api/jobs/${orphan.id}`, token)).statusCode, 403);
      assert.equal((await req('GET', `/api/jobs/${scoped.id}`, token)).statusCode, 403);
      const state = await req('GET', '/api/state?view=summary', token);
      assert.equal(state.statusCode, 200, state.body);
      assert.ok(!state.json().jobs.some((job: any) => job.id === scoped.id));
      assert.ok(!state.json().jobs.some((job: any) => job.id === orphan.id));
    }
    assert.equal(s.canProject(s.get('users', operator.id)!, deletedProject.id), false);
    assert.equal(s.canProject(owner, deletedProject.id), false);
    assert.equal(s.canProject(owner, s.GLOBAL_WORKSPACE_PROJECT_ID), true);
    assert.equal((await req('GET', `/api/resources/${global.id}`, operatorToken)).statusCode, 403);
    assert.equal((await req('GET', `/api/resources/${global.id}`, ownerToken)).statusCode, 200);
  } finally {
    s.put('users', { id: operator.id, projects: [project.id] });
    s.del('jobs', orphan.id);
    s.del('jobs', scoped.id);
    s.del('resources', global.id);
  }
});

test('job configuration requires the selected connection to be usable by its execution author', async () => {
  const author = s.redeemInvite(s.issueInvite(undefined, 'operator', [project.id]).token, 'Job author');
  const connection = s.put('connections', { ownerId: operator.id, provider: 'openai', status: 'connected' });
  const job = s.put('jobs', { projectId: project.id, repoId: repo.id, authorId: author.user.id, kind: 'review', status: 'failed' });
  const denied = await req('PATCH', `/api/jobs/${job.id}`, operatorToken, { connectionId: connection.id });
  assert.equal(denied.statusCode, 400, denied.body);
  assert.notEqual(s.get('jobs', job.id)?.connectionId, connection.id);
  const ownConnection = s.put('connections', { ownerId: author.user.id, provider: 'openai', status: 'connected' });
  const allowed = await req('PATCH', `/api/jobs/${job.id}`, author.token, { connectionId: ownConnection.id });
  assert.equal(allowed.statusCode, 200, allowed.body);
  assert.equal(s.get('jobs', job.id)?.connectionId, ownConnection.id);
});
