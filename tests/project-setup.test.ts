import { afterAll, test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempRoot, createTempRoot } from './helpers/temp-dir.js';
import type { VerificationDeps } from '../src/server/project-setup.js';

const { root } = await createTempRoot('setup-');
const s = await import('../src/server/store.js');
const w = await import('../src/server/workspace-runtime.js');
const { createApp } = await import('../src/server/app.js');
const { git, createLocalRepository, importRepository, branches } = await import('../src/server/git.js');
const { verifySetupCommand, inspectRepositoryFast } = await import('../src/server/project-setup.js');
const { renderWorkspacePrompt } = await import('../src/server/assistant-rules.js');
const { deleteRepoCascade, deleteProjectCascade } = await import('../src/server/cleanup.js');
const app = await createApp();
await app.ready();
const project = s.put('projects', { name: 'App' });
const other = s.put('projects', { name: 'Other' });
const foreign = s.put('repos', { projectId: other.id });
const owner = s.redeemInvite(s.issueInvite(undefined, 'owner').token, 'Owner');
const member = s.redeemInvite(s.issueInvite(undefined, 'operator', [project.id]).token, 'Member');
const viewer = s.redeemInvite(s.issueInvite(undefined, 'viewer', [project.id]).token, 'Viewer');
const secret = 'fixture-sensitive-token';
const connection = s.put('connections', { ownerId: owner.user.id, provider: 'openai', shared: true, projects: [project.id],
  status: 'connected', secret: s.encrypt({ key: secret }), config: { models: [{ id: 'fixture' }] } });
const source = await createLocalRepository(join(root, 'repo'), 'App');
await mkdir(join(source, '.github/workflows'), { recursive: true });
for (const path of ['bun.lock', 'pyproject.toml', 'Dockerfile', '.github/workflows/build.yaml']) await writeFile(join(source, path), '');
await writeFile(join(source, 'package.json'), JSON.stringify({ scripts: { test: 'exit 1', dev: 'vite' } }));
await git(source, 'add', '.');
await git(source, 'commit', '-m', 'fixture');
const repo = await importRepository(source, 'App', project.id);
const repoId = repo.id;
const base = `/api/projects/${project.id}/setup`;
const stored = () => s.get('projectSetups', project.id)!;
function request(url: string, payload?: object, who = owner) {
  return app.inject({ method: payload ? 'POST' : 'GET', url, headers: { authorization: `Bearer ${who.token}` }, payload });
}
function tools(who = owner) {
  const deviceId = s.all('devices').find(d => d.userId === who.user.id)!.id;
  const session = w.createSession(who.user.id, deviceId, project.id, {});
  const turn = s.put('workspaceTurns', { sessionId: session.id, deviceId, projectId: project.id,
    authorId: who.user.id, status: 'running', connectionId: connection.id, model: 'fixture' });
  return w.workspaceTools(turn, undefined, new AbortController().signal);
}
const adminTools = tools();
async function invoke(name: string, input: object) {
  const result = await adminTools.find(t => t.name === name)!.execute('call', input);
  return JSON.parse(result.content[0].text);
}

afterAll(async () => { await app.close(); await cleanupTempRoot(root, s.db); });

test('inspect route retains scripts and commands and discovers manifests and CI without running scripts', async () => {
  const result = (await request(`/api/repos/${repoId}/inspect`)).json();
  assert.deepEqual(result.branches, ['main']);
  assert.equal(result.scripts.test, 'exit 1');
  assert.match(result.suggestions.testCommand, /bun run test/);
  assert.deepEqual(result.fingerprint.workflows, ['.github/workflows/build.yaml']);
  assert.deepEqual(result.fingerprint.ecosystems, ['bun', 'node', 'python', 'docker']);
  assert.equal(result.fingerprint.suggestedPort, 5173);
  await git(source, 'rm', 'bun.lock');
  await writeFile(join(source, 'package-lock.json'), '{}');
  await git(source, 'add', '.');
  await git(source, 'commit', '-m', 'npm');
  assert.equal((await inspectRepositoryFast({ ...repo, path: source })).suggestions.testCommand, 'npm ci && npm test');
});

test('setup reads enforce membership, distinguish default knowledge and require admin for elevated writes', async () => {
  assert.equal((await request(`/api/projects/${other.id}/setup`, undefined, member)).statusCode, 403);
  const result = (await request(base, undefined, viewer)).json();
  assert.equal(result.readiness.hasKnowledge, false);
  assert.deepEqual(result.readiness.unconfiguredRepoIds, [repoId]);
  assert.equal(result.repos.length, 1);
  for (const action of ['start', 'apply-repo', 'verify', 'start-external', 'dismiss']) {
    assert.equal((await request(`${base}/${action}`, { target: 'repo', key: repoId }, member)).statusCode, 403);
  }
  assert.equal((await request(`${base}/apply-knowledge`, {}, viewer)).statusCode, 403);
});

const input = { summary: secret, repos: [{ repoId, testCommand: 'bun test' }], knowledge: [{ content: '# App' }],
  externalDeployments: [{ id: 'web', repoId, name: 'Web', prompt: 'Prepare staging', reason: 'Existing CI' }],
  followUps: [{ id: 'ci', repoId, title: 'CI', description: 'Add tests' }] };
const propose = (data: object) => invoke('propose_project_setup', data);
test('setup tools scope, validate and redact proposals', async () => {
  assert.ok(!tools(member).some(t => ['get_project_setup','propose_project_setup'].includes(t.name)));
  await assert.rejects(invoke('get_project_setup', { projectId: '__global__' }));
  await assert.rejects(invoke('get_project_setup', { projectId: other.id }));
  for (const patch of [{ repoId: foreign.id }, { image: 'bad image' }, { port: 0 }]) {
    await assert.rejects(propose({ repos: [{ repoId, ...patch }] }));
  }
  await assert.rejects(propose({ knowledge: [{ path: '../foo', content: '' }] }));
  await propose(input);
  assert.equal(stored().summary, '[REDACTED]');
  assert.equal((await invoke('get_project_setup', {})).readiness.pendingProposalsCount, 3);
});

test('dismiss, apply and start preserve decisions, revision checks and manual onboarding', async () => {
  const dismiss = { target: 'knowledge', key: 'knowledge.md' };
  assert.equal((await request(`${base}/dismiss`, dismiss, member)).statusCode, 200);
  await propose(input);
  assert.equal(stored().knowledge['knowledge.md'].status, 'dismissed');
  await request(`${base}/dismiss`, { ...dismiss, dismissed: false }, member);
  assert.equal((await request(`${base}/apply-knowledge`, { expectedRevision: 'stale' }, member)).statusCode, 400);
  assert.equal((await request(`${base}/apply-knowledge`, {}, member)).statusCode, 200);
  assert.equal((await request(`${base}/apply-repo`, { repoId, overrides: { port: 4000 } })).statusCode, 200);
  assert.equal(s.get('repos', repoId)?.port, 4000);
  const deployment = (await request(`${base}/start-external`, { suggestionId: 'web' })).json();
  assert.equal(deployment.policy, 'manual');
  assert.equal(deployment.pendingConnectionId, null);
  const external = await import('../src/server/external.js');
  const draft = external.saveConnectionDraft(deployment.id, { content: 'export default async () => ({})', notes: 'Review', checkoutPaths: [] }, owner.user);
  assert.throws(() => external.approveConnection(deployment.id, 'stale', owner.user), /exact digest/);
  assert.notEqual(s.get('externalDeployments', deployment.id)?.approvedDigest, draft.digest);
  assert.equal(s.get('jobs', deployment.jobId)?.kind, 'deployment_connection');
  await propose(input);
  assert.equal(stored().externalDeployments.web.deploymentId, deployment.id);
  assert.equal(stored().repos[repoId].status, 'applied');
  assert.equal(stored().knowledge['knowledge.md'].status, 'applied');
  const state = (await request(base)).json();
  assert.equal(state.readiness.hasKnowledge, true);
  assert.equal(state.readiness.needsSetup, false);
  await propose({ repos: [{ repoId, testCommand: 'npm test' }] });
  assert.equal(stored().repos[repoId].status, 'proposed');
  assert.ok(s.all('audit').some(a => a.action === 'project.setup.apply-repo'));
});

test('start creates and reuses a host setup session without requiring a model; prompt excludes subagents', async () => {
  const first = (await request(`${base}/start`, { goal: 'Run tests' })).json();
  assert.equal(first.dispatched, false);
  assert.match(first.kickoffPrompt, /Run tests/);
  assert.ok(first.kickoffPrompt.includes(repoId));
  assert.match(first.kickoffPrompt, /ecosystems/);
  assert.equal(first.session.conversationScope, 'setup');
  assert.equal(first.session.mode, 'host');
  assert.equal(first.setup.goal, 'Run tests');
  assert.equal((await request(`${base}/start`, {})).json().session.id, first.session.id);
  s.put('workspaceSessions', { id: first.session.id, archived: true });
  assert.equal((await request(base)).json().setup.activeSessionId, undefined);
  assert.notEqual((await request(`${base}/start`, {})).json().session.id, first.session.id);
  const ctx = { ...first.session, effectiveIdentity: '', allowCommands: false, allowEdits: false };
  assert.match(renderWorkspacePrompt(ctx).systemPrompt, /Debian\/bash-capable/);
  assert.doesNotMatch(renderWorkspacePrompt({ ...ctx, parentSessionId: 'child' }).systemPrompt, /Debian\/bash-capable/);
});

test('new admin Agy setup dispatches a redacted kickoff in host YOLO mode', async () => {
  const agy = s.put('connections', { ownerId: owner.user.id, provider: 'agy', status: 'connected', projects: [project.id] });
  const result = (await request(base + '/start', { forceNew: true, goal: secret,
    connectionId: agy.id, model: 'fixture', thinkingLevel: 'high' })).json();
  assert.equal(result.dispatched, true);
  const turn = s.all('workspaceTurns').find(t => t.sessionId === result.session.id)!;
  assert.ok(turn.message.includes('[REDACTED]'));
  assert.ok(!turn.message.includes(secret));
  const session = s.get('workspaceSessions', result.session.id)!;
  assert.equal(session.connectionId, agy.id);
  assert.equal(session.model, 'fixture');
  assert.equal(session.thinkingLevel, 'high');
  assert.equal(session.permissionMode, 'yolo');
});

test('reusing a manual Agy setup keeps the redacted draft without enabling YOLO', async () => {
  const agy = s.put('connections', { ownerId: owner.user.id, provider: 'agy', status: 'connected', projects: [project.id] });
  const first = (await request(base + '/start', { forceNew: true, connectionId: agy.id })).json();
  s.put('workspaceSessions', { id: first.session.id, permissionMode: 'manual' });
  const result = (await request(base + '/start', { goal: secret, connectionId: agy.id, model: 'fixture' })).json();
  assert.equal(result.session.id, first.session.id);
  assert.equal(result.session.permissionMode, 'manual');
  assert.equal(result.dispatched, false);
  assert.ok(result.kickoffPrompt.includes('[REDACTED]'));
  assert.ok(!result.kickoffPrompt.includes(secret));
});

test('verification uses real temporary git branches and cleans up on success, failure and exceptions', async () => {
  let stopped = 0;
  let now = 0;
  const verify = async (kind: 'test' | 'preview', deps: VerificationDeps) => {
    const before = stopped;
    const result = await verifySetupCommand(project, { kind, repoId, command: 'run', timeoutSeconds: 1 }, owner.user.id, {
      startSandbox: async () => ({ publishedPort: 4256 }), stopSandbox: async () => { stopped++; },
      now: () => now, sleep: async ms => { now += ms; }, fetch: async () => new Response(null, { status: 503 }),
      dockerExec: async () => new Promise(() => {}), ...deps
    });
    assert.equal(stopped, before + 1);
    assert.deepEqual(await branches(repo), ['main']);
    assert.equal(result.timeoutSeconds, 5);
    assert.equal(stored().verifications[`${repoId}:${kind}`].status, result.status);
    return result;
  };
  const success = await verify('test', { dockerExec: async (_, __, capture) => {
    capture(Buffer.from('x'.repeat(80000) + secret));
    return { exitCode: 0 };
  } });
  assert.equal(success.status, 'passed');
  assert.equal(success.output.length, 16384);
  assert.ok(success.output.endsWith('[REDACTED]'));
  assert.equal((await verify('test', { dockerExec: async () => ({ exitCode: 1 }) })).status, 'failed');
  assert.equal((await verify('test', { startSandbox: async () => { throw Error('failed'); } })).status, 'failed');
  assert.equal((await verify('preview', { fetch: async () => new Response(null, { status: 404 }) })).status, 'passed');
  assert.match((await verify('preview', { dockerExec: async () => ({ exitCode: 0 }) })).error!, /exited/);
  assert.match((await verify('preview', {})).error!, /timed out/);
  assert.ok(s.all('audit').some(a => a.action === 'project.setup.verify'));
});

test('cascades prune only repo-specific state then remove setup', async () => {
  await deleteRepoCascade(repo);
  assert.deepEqual(stored().repos, {});
  assert.deepEqual(stored().externalDeployments, {});
  assert.deepEqual(stored().followUps, []);
  assert.deepEqual(stored().verifications, {});
  assert.ok(stored().knowledge['knowledge.md']);
  await deleteProjectCascade(project);
  assert.equal(stored(), undefined);
});
