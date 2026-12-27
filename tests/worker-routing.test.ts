import { afterAll, spyOn, test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Fastify from 'fastify';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';
import { createGitRepoFixture } from './helpers/git-fixture.js';
import { startOpenAISseMock } from './helpers/openai-sse-mock.js';
import { unavailableWorkerDefault } from '../src/shared/worker-models.js';

const { root } = await createTempRoot('orchestra-worker-routing-');
const s = await import('../src/server/store.js');
const workspace = await import('../src/server/workspace-runtime.js');
const { registerJobRoutes } = await import('../src/server/routes/jobs.js');
const { createAppContext } = await import('../src/server/routes/context.js');
const { registerWorkspaceRoutes } = await import('../src/server/workspace.js');
const { registerProjectConversationRoutes } = await import('../src/server/project-conversation.js');
const { advanceChangePipelines } = await import('../src/server/change-pipeline.js');
const routing = await import('../src/server/worker-routing.js');
const { prepareRoutingPlan, resolveWorkerRoute, selectWorkerRoute, workerRole } = routing;
const jobs = await import('../src/server/jobs.js');
const g = await import('../src/server/git.js');
const project = s.put('projects', { name: 'Routing' });
const foreign = s.put('projects', { name: 'Other project' });
const owner = s.put('users', { role: 'owner' });
const actor = s.put('users', { role: 'operator', projects: [project.id] });
const device = s.put('devices', { userId: actor.id });
const viewer = s.put('users', { role: 'viewer', projects: [project.id] });
const viewerDevice = s.put('devices', { userId: viewer.id });
const { repo } = await createGitRepoFixture({ dir: join(root, 'repo'), projectId: project.id, files: { 'README.md': 'Fixture\n' } });
const requests: string[] = [];
const mock = await startOpenAISseMock(({ body, sendText }) => {
 requests.push(body.model);
 sendText('Fixture response');
});
const connection = (id: string, models: string[], projectId = project.id) => s.put('connections', {
 id, name: id, provider: id, ownerId: owner.id, shared: true, projects: [projectId], status: 'connected',
 secret: s.encrypt({ type: 'api_key', key: 'local-fixture-key' }),
 config: { name: id, api: 'openai-completions', baseUrl: mock.baseUrl, models: models.map(id => ({
  id, name: id,
  reasoning: id === 'gpt-main-fixture' || id === 'no-effort-fixture',
  ...(id === 'gpt-main-fixture' ? { thinkingLevelMap: { max: 'max' } } : {}),
  ...(id === 'no-effort-fixture' ? { thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null } } : {}),
  input: ['text'], contextWindow: 32000, maxTokens: 2048,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
 })) },
});
const architect = connection('architect-fixture', ['architect-only']);
const impl = connection('impl-fixture', ['claude-sonnet-fixture']);
const review = connection('review-fixture', ['gpt-main-fixture', 'gpt-mini-fixture', 'no-effort-fixture']);
const outside = connection('foreign-fixture', ['gemini-pro-fixture'], foreign.id);
s.put('repos', { id: repo.id, connectionId: architect.id, model: 'architect-only', thinkingLevel: 'high' });
const chat = workspace.createSession(actor.id, device.id, project.id, { mode: 'host' });
s.put('workspaceSessions', { id: chat.id, connectionId: architect.id, model: 'architect-only', thinkingLevel: 'off' });
const api = Fastify();
api.setErrorHandler((e: Error & { statusCode?: number }, _req, reply) => reply.code(e.statusCode ?? 400).send({ error: e.message }));
api.addHook('preHandler', async req => {
 Object.assign(req, req.headers['x-viewer'] ? { user: viewer, device: viewerDevice } : { user: actor, device });
});
registerWorkspaceRoutes(api);
registerJobRoutes(api, createAppContext());
registerProjectConversationRoutes(api);
const url = `/api/workspace/sessions/${chat.id}/worker-models`;
const request = (method: 'GET' | 'PUT', payload?: object, endpoint = url, viewOnly = false) =>
 api.inject({ method, url: endpoint, payload, headers: viewOnly ? { 'x-viewer': '1' } : {} });
const auto = { mode: 'auto', preset: 'balanced', pool: { kind: 'subset', connectionIds: [impl.id, review.id] } } as const;
const invoke = async (name: string, args: object) => {
 const turn = s.put('workspaceTurns', { sessionId: chat.id, projectId: project.id, authorId: actor.id, deviceId: device.id,
  connectionId: architect.id, model: 'architect-only', thinkingLevel: 'off', status: 'running' });
 const tools = workspace.workspaceTools(turn, undefined, new AbortController().signal);
 try { return JSON.parse((await tools.find(t => t.name === name)!.execute('fixture', args)).content[0].text); }
 finally { s.put('workspaceTurns', { id: turn.id, status: 'completed' }); }
};

afterAll(async () => {
 await api.close();
 await mock.close();
 await cleanupTempRoot(root, s.db);
});

test('session creation validates defaults before insert and routes from the first delegation', async () => {
 const create = (payload: object) => api.inject({method:'POST', url:`/api/workspace/projects/${project.id}/sessions`, payload});
 const count = s.all('workspaceSessions').length;
 for (const workerModels of [
  {...auto, pool:{kind:'subset', connectionIds:[outside.id]}},
  {...auto, pins:{review:{connectionId:review.id, model:'removed'}}},
  {...auto, secret:'unknown'}
 ]) {
  const rejected = await create({workerModels});
  assert.equal(rejected.statusCode, 400);
  assert.equal(rejected.json().error, unavailableWorkerDefault);
 }
 assert.equal(s.all('workspaceSessions').length, count);
 const workerModels = {...auto, pins:{review:{connectionId:review.id, model:'gpt-mini-fixture'}}};
 const response = await create({workerModels});
 assert.equal(response.statusCode, 200, response.body);
 const id = response.json().id;
 const plan = await prepareRoutingPlan(id, repo, actor.id);
 assert.ok(plan);
 assert.deepEqual(plan.allowedConnectionIds, auto.pool.connectionIds);
 const route = await resolveWorkerRoute({...chat, id:'job', repoId:repo.id, projectId:project.id, authorId:actor.id}, {plan, role:'review', choiceKey:'job'});
 assert.equal(route.state === 'selected' && route.model, 'gpt-mini-fixture');
 for (const payload of [{}, {parentSessionId:id, workerModels}]) {
  const created = await create(payload);
  assert.equal(created.statusCode, 200, created.body);
  assert.equal(await prepareRoutingPlan(created.json().id, repo, actor.id), undefined);
 }
});

test('chat-only settings leave the architect tuple unmodified and enforce project, pool, and pins', async () => {
 const initial = await request('GET');
 assert.equal(initial.statusCode, 200, initial.body);
 assert.deepEqual(initial.json().settings, { mode: 'inherit' });
 assert.deepEqual(new Set(initial.json().connections.map((c: any) => c.id)), new Set([architect.id, impl.id, review.id]));
 const legacy = await invoke('start_job', { repoId: repo.id, kind: 'review' });
 assert.equal(legacy.workerRouting, undefined);
 assert.equal(legacy.connectionId, architect.id);
 assert.equal(legacy.model, 'architect-only');
 assert.equal(legacy.thinkingLevel, 'off');
 const projectEndpoint = `/api/projects/${project.id}/conversation/worker-models`;
 const count = s.all('workspaceSessions').length;
 assert.equal((await request('GET', undefined, projectEndpoint)).statusCode, 200);
 assert.equal(s.all('workspaceSessions').length, count);
 assert.equal((await request('PUT', auto, url, true)).statusCode, 403);
 for (const connectionIds of [[], [impl.id, impl.id], [outside.id]]) {
  assert.equal((await request('PUT', { ...auto, pool: { kind: 'subset', connectionIds } })).statusCode, 400);
 }
 for (const pin of [{ connectionId: impl.id, model: 'gpt-main-fixture' }, { connectionId: architect.id, model: 'architect-only' }]) {
  assert.match((await request('PUT', { ...auto, pins: { implementation: pin } })).json().error, /implementation pin/);
 }
 assert.equal((await request('PUT', auto)).statusCode, 200);
 const saved = s.get('workspaceSessions', chat.id)!;
 assert.deepEqual([saved.connectionId, saved.model, saved.thinkingLevel], [architect.id, 'architect-only', 'off']);
 const listed = await invoke('list_worker_models', { repoId: repo.id });
 assert.deepEqual(new Set(listed.connections.map((c: any) => c.id)), new Set([impl.id, review.id]));
 await assert.rejects(() => prepareRoutingPlan(chat.id, { ...repo, projectId: foreign.id }, actor.id), /target project access denied/);
 await assert.rejects(() => invoke('start_job', { repoId: repo.id, kind: 'review', worker: { connectionId: impl.id, model: 'claude-sonnet-fixture', thinkingLevel: 'high' } }), /thinkingLevel is not supported/);
});

test('canonical worker catalogs require operator access after asynchronous discovery', async () => {
 const branch = 'worker-catalog-access';
 await g.git(repo.path, 'branch', branch, 'main');
 const change = await g.createChange(repo, branch, 'main', 'Worker catalog access', actor.id);
 const count = s.all('workspaceSessions').length;
 const connections = await routing.settingsCatalog(actor.id, project.id);
 for (const endpoint of [
  `/api/projects/${project.id}/conversation/worker-models`,
  `/api/changes/${change.id}/conversation/worker-models`,
 ]) {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<typeof connections>();
  const catalog = spyOn(routing, 'settingsCatalog').mockImplementation(() => {
   started.resolve();
   return release.promise;
  });
  try {
   const pending = request('GET', undefined, endpoint).then(response => response);
   await started.promise;
   // A viewer still has read access but may no longer inspect worker settings.
   s.put('users', { id: actor.id, role: 'viewer' });
   release.resolve(connections);
   const response = await pending;
   assert.equal(response.statusCode, 403, response.body);
  } finally {
   release.resolve(connections);
   catalog.mockRestore();
   s.put('users', { id: actor.id, role: actor.role });
  }
  assert.equal((await request('GET', undefined, endpoint)).statusCode, 200);
  assert.equal(s.all('workspaceSessions').length, count);
 }
});

test('models with no supported worker effort are not advertised or accepted as pins or choices', async () => {
 assert.equal((await request('PUT', auto)).statusCode, 200);
 const listed = await invoke('list_worker_models', { repoId: repo.id });
 const reviewModels = listed.connections.find((c: any) => c.id === review.id).models;
 assert.deepEqual(reviewModels.map((m: any) => m.id).sort(), ['gpt-main-fixture', 'gpt-mini-fixture']);
 const pair = { connectionId: review.id, model: 'no-effort-fixture' };
 const response = await request('PUT', { ...auto, pins: { review: pair } });
 assert.equal(response.statusCode, 400);
 assert.match(response.json().error, /review pin must be a worker-eligible/);
 await assert.rejects(() => invoke('start_job', { repoId: repo.id, kind: 'review', worker: pair }), /connection\/model pair is unavailable/);
});

test('self-repository start_job rejects reviewWorker on both standalone and pipeline paths', async () => {
 assert.equal((await request('PUT', auto)).statusCode, 200);
 s.put('repos', { id: repo.id, self: true });
 s.put('users', { id: actor.id, role: 'owner' });
 try {
  const counts = () => ['changes', 'jobs', 'changePipelines'].map(table => s.all(table).length);
  const before = counts();
  const reviewWorker = { connectionId: review.id, model: 'gpt-main-fixture', thinkingLevel: 'max' };
  await assert.rejects(() => invoke('start_job', { repoId: repo.id, kind: 'review', standalone: true, reviewWorker }), /reviewWorker is not supported on self-repository jobs/);
  await assert.rejects(() => invoke('start_job', { self: true, kind: 'implement', reviewAfter: true, reviewWorker }), /reviewWorker is not supported on self-repository jobs/);
  assert.deepEqual(counts(), before);
 } finally {
  s.put('repos', { id: repo.id, self: false });
  s.put('users', { id: actor.id, role: actor.role });
 }
});

test('selection uses role, effort, explicit choices, hard pins and a deterministic tie break', () => {
 const choices = { job: { connectionId: 'claude', model: 'claude-opus-1', thinkingLevel: 'off' as const } };
 const plan = { version: 1 as const, repoId: repo.id, projectId: project.id, authorId: actor.id, allowedConnectionIds: ['claude','openai'], preset: 'capable' as const, choices, pins: {} };
 const efforts = ['off', 'low', 'medium', 'high'] as const;
 const catalog = [{ id: 'claude', name: 'Claude', provider: 'anthropic', models: [{ id: 'claude-opus-1', name: 'Opus', efforts: [...efforts] }] },
  { id: 'openai', name: 'OpenAI', provider: 'openai', models: ['gpt-5', 'gpt-5-mini'].map(id => ({ id, name: id, efforts: [...efforts] })) }];
 const implementation = selectWorkerRoute({ plan, role: 'implementation', choiceKey: 'job' }, catalog);
 assert.deepEqual(implementation, { state: 'selected', connectionId: 'claude', provider: 'anthropic', model: 'claude-opus-1', thinkingLevel: 'off', reason: 'Architect choice' });
 const independent = selectWorkerRoute({ plan, role: 'review', choiceKey: 'reviewAfter', implementationModel: 'claude-opus-1' }, catalog);
 assert.equal(independent.state === 'selected' && independent.model, 'gpt-5');
 assert.match(independent.reason, /different model family/);
 const verification = selectWorkerRoute({ plan, role: workerRole('test', 'test', 'adaptive'), choiceKey: 'test' }, [...catalog].reverse());
 assert.equal(verification.state === 'selected' && verification.model, 'gpt-5-mini');
 assert.equal(verification.state === 'selected' && verification.thinkingLevel, 'low');
 assert.equal(workerRole('review', 'research'), 'planning');
 assert.equal(workerRole('test', 'test', 'fixed'), 'command-only');
 const pinned = { ...plan, pins: { review: { connectionId: 'claude', model: 'claude-opus-1' } } };
 assert.match(selectWorkerRoute({ plan: pinned, role: 'review', choiceKey: 'reviewAfter' }, catalog.slice(1)).reason, /saved review pin.*unavailable/);
});

test('both chat pipeline launch tools persist and route stage choices with max effort', async () => {
 assert.equal((await request('PUT', auto)).statusCode, 200);
 const listed = await invoke('list_worker_models', { repoId: repo.id });
 const advertised = listed.connections.find((c: any) => c.id === review.id).models.find((m: any) => m.id === 'gpt-main-fixture');
 assert.ok(advertised.efforts.includes('max'));
 const chosen = { connectionId: review.id, model: advertised.id, thinkingLevel: 'max' };
 const planned = await invoke('plan_change', { repoId: repo.id, title: 'Through plan_change', initialStage: 'implement', stages: { implement: chosen } });
 assert.deepEqual(s.get('changePipelines', planned.id)?.workerPlan.allowedConnectionIds, [impl.id, review.id].sort());
 assert.deepEqual(s.get('changePipelines', planned.id)?.workerPlan.choices.implement, chosen);
 const branch = 'start-existing-change';
 await g.git(repo.path, 'branch', branch, 'main');
 const change = await g.createChange(repo, branch, 'main', 'Start existing', actor.id);
 await invoke('start_change_pipeline', { changeId: change.id, initialStage: 'review', stages: { review: chosen } });
 advanceChangePipelines();
 const pipeline = s.get('changePipelines', change.id)!;
 const job = s.get('jobs', pipeline.currentJobId)!;
 assert.equal(job.pipelineRunId, pipeline.runId);
 assert.equal(job.workerRouting.role, 'review');
 assert.deepEqual(job.workerRouting.plan, pipeline.workerPlan);
 assert.deepEqual(job.workerRouting.plan.choices.review, chosen);
 assert.equal(job.connectionId, null);
 for (const routed of [job, s.get('jobs', s.get('changePipelines', planned.id)!.currentJobId)!]) {
  assert.deepEqual(await resolveWorkerRoute(routed, routed.workerRouting), {
   state: 'selected', provider: review.provider, ...chosen, reason: 'Architect choice'
  });
 }
});

test('dispatch and retries use only saved Auto policy, reviewAfter uses its own role, schedules stay legacy', { timeout: 30000 }, async () => {
 assert.equal((await request('PUT', auto)).statusCode, 200);
 const row = await invoke('start_job', { repoId: repo.id, kind: 'implement', prompt: 'Implement fixture', reviewAfter: true,
  worker: { connectionId: impl.id, model: 'claude-sonnet-fixture' } });
 const pin = { connectionId: impl.id, model: 'claude-sonnet-fixture' };
 assert.equal((await request('PUT', { ...auto, pins: { implementation: pin } })).statusCode, 200);
 const pinned = await invoke('start_job', { repoId: repo.id, kind: 'implement', prompt: 'Pinned fixture' });
 const branch = 'standalone-review-change';
 await g.git(repo.path, 'branch', branch, 'main');
 const change = await g.createChange(repo, branch, 'main', 'Review fixture', actor.id);
 const child = jobs.queueRequestedReview({ ...row, model: pin.model, connectionId: impl.id }, change, actor);
 assert.equal(jobs.queueRequestedReview(row, change, actor).id, child.id);
 assert.equal(child.workerRouting.role, 'review');
 assert.equal(child.workerRouting.implementationModel, pin.model);
 assert.deepEqual(child.workerRouting.plan, row.workerRouting.plan);

 const bin = join(root, 'bin');
 await mkdir(bin);
 await writeFile(join(bin, 'docker'), `#!/bin/sh
if [ "$1" = inspect ]; then printf '{"Mounts":[{"Type":"bind","Source":"/dev/null","Destination":"/workspace/.git","Mode":"","RW":false}],"Tmpfs":null,"Pid":0,"Running":true}'; fi
`, { mode: 0o700 });
 const path = process.env.PATH;
 process.env.PATH = `${bin}:${path}`;
 try {
  await jobs.runJob(child);
  const finished = s.get('jobs', child.id)!;
  assert.equal(finished.status, 'completed', finished.error);
  assert.equal(finished.workerRoute.model, 'gpt-main-fixture');
  assert.match(finished.workerRoute.reason, /different model family/);
  assert.equal(requests.at(-1), finished.workerRoute.model);
  s.put('connections', { id: impl.id, status: 'disconnected' });
  s.put('workspaceSessions', { id: chat.id, workerModels: { mode: 'inherit' } });
  // Model and settings changes after launch do not widen a queued run's pool.
  await jobs.runJob(row);
  const fallback = s.get('jobs', row.id)!;
  assert.equal(fallback.status, 'completed', fallback.error);
  assert.equal(fallback.workerRoute.connectionId, review.id);
  assert.match(fallback.workerRoute.reason, /Architect choice unavailable/);
  const beforeApproval = s.put('jobs', { id: pinned.id, status: 'awaiting_approval' });
  const action = `/api/jobs/${pinned.id}/action`;
  const override = await api.inject({ method: 'POST', url: action, payload: { action: 'approve', model: 'architect-only' } });
  assert.equal(override.statusCode, 400, override.body);
  const approved = await api.inject({ method: 'POST', url: action, payload: { action: 'approve' } });
  assert.equal(approved.statusCode, 200, approved.body);
  assert.deepEqual(approved.json().workerRouting, beforeApproval.workerRouting);
  await jobs.runJob(pinned);
  assert.match(s.get('jobs', pinned.id)?.error, /saved implementation pin.*unavailable/);
  assert.equal(s.get('jobs', pinned.id)?.status, 'blocked');
  s.put('connections', { id: review.id, projects: [foreign.id] });
  s.put('jobs', { id: row.id, status: 'running' });
  jobs.recoverJobs();
  assert.ok(jobs.resumeInterruptedJobs().some(j => j.id === row.id));
  await jobs.runJob(s.get('jobs', row.id)!);
  assert.equal(s.get('jobs', row.id)?.status, 'blocked');
  assert.match(s.get('jobs', row.id)?.error, /No eligible implementation model/);
  const resume = await invoke('resume_job', { jobId: row.id });
  assert.equal(resume.status, 'queued');
  await jobs.runJob(s.get('jobs', row.id)!);
  assert.equal(s.get('jobs', row.id)?.status, 'blocked');
  assert.equal(requests.at(-1), fallback.workerRoute.model);
 } finally {
  process.env.PATH = path;
  s.put('connections', { id: impl.id, status: 'connected' });
  s.put('connections', { id: review.id, projects: [project.id] });
 }
 assert.equal((await request('PUT', auto)).statusCode, 200);
 const testJob = await invoke('start_job', { repoId: repo.id, kind: 'test' });
 await jobs.runJob(testJob);
 assert.equal(s.get('jobs', testJob.id)?.workerRoute.state, 'command-only');
 const schedule = s.put('workflows', { name: 'Schedule fixture', repoId: repo.id, authorId: actor.id, enabled: true, trigger: 'schedule',
  kind: 'review', nextRun: 0, intervalMinutes: 10, workspaceSessionId: chat.id });
 await jobs.scanAutomation();
 const scheduled = s.all('jobs').find(job => job.workflowId === schedule.id)!;
 assert.equal(scheduled.workerRouting, undefined);
 assert.equal(scheduled.connectionId, architect.id);
 assert.equal(scheduled.model, 'architect-only');
});
