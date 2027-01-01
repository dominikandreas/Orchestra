import { test, beforeAll, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import http from 'node:http';
import Fastify from 'fastify';
import { unavailableWorkerDefault } from '../src/shared/worker-models.js';

const root = await mkdtemp(join(tmpdir(), 'orchestra-project-agent-'));
process.env.RELAY_DATA_DIR = join(root, 'data');
process.env.ORCHESTRA_DATA_DIR = process.env.RELAY_DATA_DIR;

const s = await import('../src/server/store.js');
const conv = await import('../src/server/project-conversation.js');
const workspaceRuntime = await import('../src/server/workspace-runtime.js');
const startup = await import('../src/server/startup.js');

const project = s.put('projects', { name: 'Scoped project' });
const otherProject = s.put('projects', { name: 'Other project' });
const operator = s.put('users', { role: 'operator', projects: [project.id], name: 'Operator' });
const colleague = s.put('users', { role: 'operator', projects: [project.id], name: 'Colleague' });
const viewer = s.put('users', { role: 'viewer', projects: [project.id] });
const outsider = s.put('users', { role: 'operator', projects: [otherProject.id] });
const devicesByUser = new Map<string, any>([
  [operator.id, s.put('devices', { userId: operator.id })],
  [colleague.id, s.put('devices', { userId: colleague.id })],
  [viewer.id, s.put('devices', { userId: viewer.id })],
  [outsider.id, s.put('devices', { userId: outsider.id })]
]);
const repo = s.put('repos', { projectId: project.id, name: 'Repo', status: 'ready', autonomy: 'prepare' });
const otherRepo = s.put('repos', { projectId: otherProject.id, name: 'Other repo' });
const change = s.put('changes', { projectId: project.id, repoId: repo.id, status: 'open', title: 'Scoped change', source: 'feat/s', target: 'main' });
const otherChange = s.put('changes', { projectId: otherProject.id, repoId: otherRepo.id, status: 'open' });
const otherJob = s.put('jobs', { projectId: otherProject.id, repoId: otherRepo.id, status: 'queued', title: 'Private job' });

let connection: any;
const wire: any[] = [];
const server = http.createServer(async (req, res) => {
  let body = '';
  for await (const b of req) body += b;
  const parsed = JSON.parse(body);
  wire.push(parsed);
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const chunk = (delta: any, finish: any = null) =>
    res.write(
      `data: ${JSON.stringify({
        id: 'project-fixture',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'fixture',
        choices: [{ index: 0, delta, finish_reason: finish }]
      })}\n\n`
    );
  const last = parsed.messages.at(-1);
  if (last.role === 'user' && JSON.stringify(last.content).includes('delegate fixture')) {
    chunk({
      role: 'assistant',
      tool_calls: [
        {
          index: 0,
          id: 'project_call',
          type: 'function',
          function: {
            name: 'start_job',
            arguments: JSON.stringify({
              repoId: repo.id,
              title: 'Delegated fixture',
              prompt: 'Implement fixture',
              kind: 'implement',
              autonomy: 'auto'
            })
          }
        }
      ]
    });
    chunk({}, 'tool_calls');
  } else {
    chunk({ role: 'assistant', content: 'Coordinator remembers the project. Delegated work remains tracked.' });
    chunk({}, 'stop');
  }
  res.end('data: [DONE]\n\n');
});

const app = Fastify();
app.setErrorHandler((e: any, _req, reply) => reply.code(e.statusCode || 400).send({ error: e.message }));
app.addHook('preHandler', async (req: any) => {
  const userId = String(req.headers['x-user'] || '');
  req.user = s.get('users', userId);
  req.device = devicesByUser.get(userId);
});
conv.registerProjectConversationRoutes(app);

const request = (method: string, path: string, user = operator, payload?: any) =>
  app.inject({ method: method as any, url: '/api' + path, headers: { 'x-user': user.id }, payload });
const body = (message: string) => ({ message, connectionId: connection.id, model: 'fixture', thinkingLevel: 'high' });

async function wait(id: string) {
  for (let n = 0; n < 500; n++) {
    const r = s.get('workspaceTurns', id)!;
    if (!['queued', 'running'].includes(r.status)) return r;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error('Coordinator fixture timed out');
}

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  connection = s.put('connections', {
    name: 'Project fixture',
    provider: 'project-agent-fixture',
    ownerId: operator.id,
    status: 'connected',
    secret: s.encrypt({ type: 'api_key', key: 'project-fixture-secret' }),
    config: {
      name: 'Project fixture',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${(server.address() as any).port}/v1`,
      models: [
        {
          id: 'fixture',
          name: 'Fixture',
          reasoning: false,
          input: ['text'],
          contextWindow: 32000,
          maxTokens: 2048,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
        }
      ]
    }
  });
});

afterAll(async () => {
  await workspaceRuntime.shutdownWorkspace();
  await app.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  s.db.close();
  await rm(root, { recursive: true, force: true });
});

test('project and change conversations are canonical workspace sessions across operators and scoped', async () => {
  const first = await request('GET', `/projects/${project.id}/conversation`);
  assert.equal(first.statusCode, 200);
  const second = await request('GET', `/projects/${project.id}/conversation`, colleague);
  assert.equal(first.json().thread.id, second.json().thread.id);
  assert.equal(first.json().session.id, first.json().thread.id);
  assert.equal(first.json().session.conversationScope, 'project');
  const c1 = await request('GET', `/changes/${change.id}/conversation`);
  const c2 = await request('GET', `/changes/${change.id}/conversation`, colleague);
  assert.equal(c1.json().thread.id, c2.json().thread.id);
  assert.equal(c1.json().session.conversationScope, 'change');
  assert.equal(c1.json().session.changeId, change.id);
  assert.notEqual(first.json().thread.id, c1.json().thread.id);
  // Lazy creation: reads (GET conversation, tag/ETag, SSE subscription) never create rows.
  assert.equal(s.all('workspaceSessions').length, 0);
  // The first write lazily creates the canonical rows, titled after the change.
  const createdChange = conv.projectConversationSession(operator.id, devicesByUser.get(operator.id).id, project.id, change.id, true);
  assert.equal(s.get('workspaceSessions', createdChange.id)?.conversationScope, 'change');
  assert.equal(s.get('workspaceSessions', createdChange.id)?.changeId, change.id);
  assert.equal(s.get('workspaceSessions', createdChange.id)?.title, 'Scoped change');
  assert.equal(createdChange.id, c1.json().thread.id);
  const createdProject = conv.projectConversationSession(operator.id, devicesByUser.get(operator.id).id, project.id, undefined, true);
  assert.equal(createdProject.id, first.json().thread.id);
  assert.equal(s.all('workspaceSessions').length, 2);
  assert.equal((await request('GET', `/projects/${project.id}/conversation`, viewer)).statusCode, 200);
  assert.equal((await request('POST', `/projects/${project.id}/conversation`, viewer, body('not allowed'))).statusCode, 403);
  assert.equal((await request('GET', `/projects/${project.id}/conversation`, outsider)).statusCode, 403);
  assert.equal((await request('GET', `/changes/${otherChange.id}/conversation`)).statusCode, 403);
  assert.throws(() => conv.projectConversationSession(operator.id, devicesByUser.get(operator.id).id, project.id, otherChange.id), /outside project|access/i);
  const anonymous = await app.inject({ url: `/api/projects/${project.id}/conversation` });
  assert.equal(anonymous.statusCode, 401);
});

test('stop on a virgin canonical conversation is a no-op without creating a row, and stays write-guarded', async () => {
  const fresh = s.put('changes', { projectId: project.id, repoId: repo.id, status: 'open', title: 'Fresh stop target', source: 'feat/fresh', target: 'main' });
  const before = s.all('workspaceSessions').length;
  // Resolving the deterministic id (as the SSE events route does) creates no row.
  assert.equal(s.get('workspaceSessions', conv.canonicalConversationId(project.id, fresh.id)), undefined);
  // An operator with write access stops nothing and still creates no row.
  const noop = await conv.stopProjectConversationTurn(operator.id, devicesByUser.get(operator.id).id, project.id, fresh.id);
  assert.deepEqual(noop, { ok: true });
  assert.equal(s.get('workspaceSessions', conv.canonicalConversationId(project.id, fresh.id)), undefined);
  assert.equal(s.all('workspaceSessions').length, before);
  // A read-only viewer stopping the same virgin conversation is refused, not silently ok.
  assert.equal((await request('POST', `/changes/${fresh.id}/conversation/stop`, viewer, {})).statusCode, 403);
  assert.equal(s.get('workspaceSessions', conv.canonicalConversationId(project.id, fresh.id)), undefined);
  // Peek stubs are stable: identical bodies across reads (no per-GET timestamp churn).
  const tagA = conv.projectConversationTag(operator.id, devicesByUser.get(operator.id).id, project.id, fresh.id);
  const bodyA = conv.projectConversation(operator.id, devicesByUser.get(operator.id).id, project.id, fresh.id);
  const tagB = conv.projectConversationTag(operator.id, devicesByUser.get(operator.id).id, project.id, fresh.id);
  const bodyB = conv.projectConversation(operator.id, devicesByUser.get(operator.id).id, project.id, fresh.id);
  assert.equal(tagA, tagB);
  assert.deepEqual(bodyA.thread, bodyB.thread);
  s.del('changes', fresh.id);
});

test('real persistent workspace session delegates through enqueue with default changeId and restores context', async () => {
  const path = `/changes/${change.id}/conversation`;
  const response = await request('POST', path, operator, body('delegate fixture remember this requirement'));
  assert.equal(response.statusCode, 200, response.body);
  const run = response.json();
  assert.equal((await wait(run.id)).status, 'completed');
  const telemetry = s.get('workspaceTurns', run.id)!.telemetry;
  assert.equal(telemetry.provider, connection.provider);
  assert.ok(telemetry.toolCallCount >= 1 && telemetry.turnCount >= 2);
  const snapshot = (await request('GET', path)).json();
  assert.equal(snapshot.messages.length, 2);
  assert.equal(snapshot.turns.length, 1);
  assert.ok(snapshot.runs[0].events.some((e: any) => e.type === 'tool_result'));
  const job = s.all('jobs').find((j) => j.workspaceSessionId === snapshot.session.id)!;
  assert.ok(job);
  assert.equal(job.changeId, change.id);
  assert.equal(job.workspaceTurnId, run.id);
  assert.equal(job.projectThreadId, snapshot.thread.id);
  assert.equal(job.parentRunId, run.id);
  assert.equal(job.projectId, project.id);
  assert.equal(job.status, 'queued');
  assert.equal(job.autonomy, 'prepare');
  assert.equal(job.thinkingLevel, 'high');
  const stored = s.get('workspaceSessions', snapshot.session.id)!;
  assert.ok(stored.sessionFile);
  assert.ok((await readFile(stored.sessionFile, 'utf8')).includes('remember this requirement'));
  assert.equal(snapshot.thread.sessionFile, undefined);
  assert.equal(snapshot.session.sessionFile, undefined);

  const next = await request('POST', path, operator, body('What did we agree?'));
  assert.equal((await wait(next.json().id)).status, 'completed');
  assert.equal(s.get('workspaceSessions', snapshot.session.id)?.sessionFile, stored.sessionFile);
  const lastWire = wire.at(-1);
  assert.ok(JSON.stringify(lastWire.messages).includes('remember this requirement'));
  assert.ok(JSON.stringify(lastWire.messages[0]).includes(change.id), 'System prompt should include changeId');
  const tools = lastWire.tools.map((t: any) => t.function.name);
  assert.ok(tools.includes('project_knowledge'));
  assert.ok(tools.includes('inspect_job'));
  assert.ok(tools.includes('inspect_change'));
  for (const forbidden of ['terminal', 'read', 'write', 'edit', 'request_admin_action']) {
    assert.ok(!tools.includes(forbidden), forbidden);
  }
  const finished = (await request('GET', path, colleague)).json();
  assert.equal(finished.messages.length, 4);
  assert.equal(finished.runs.length, 2);
});

test('canonical chat uses defaults only on first write and preserves explicit inherit', async () => {
  const fresh = s.put('changes', {projectId: project.id, repoId: repo.id, title: 'Worker policy', status: 'open'});
  const path = '/changes/' + fresh.id + '/conversation';
  const canonicalId = conv.canonicalConversationId(project.id, fresh.id);
  const workerModels = {mode: 'auto', preset: 'capable', pool: {kind: 'subset', connectionIds: [connection.id]}};
  const invalidDefaults = {mode: 'auto', preset: 'capable', pool: {kind: 'subset', connectionIds: ['missing-connection']}};
  const beforeSessions = s.all('workspaceSessions').length;

  assert.equal((await request('GET', path)).json().newConversation, true);

  // Unauthorized callers consistently get 403 on virgin canonical POST with workerModels (no 403-vs-400 oracle).
  for (const denied of [viewer, outsider]) {
    const res = await request('POST', path, denied, {workerModels: {}});
    assert.equal(res.statusCode, 403, res.body);
  }
  assert.equal(s.get('workspaceSessions', canonicalId), undefined);

  // Malformed message body fails message schema validation before worker default validation.
  const badMessage = await request('POST', path, operator, {...body('x'.repeat(20001)), workerModels: invalidDefaults});
  assert.equal(badMessage.statusCode, 400);
  assert.notEqual(badMessage.json().error, unavailableWorkerDefault);
  assert.equal(s.get('workspaceSessions', canonicalId), undefined);

  // Valid message with unavailable workerModels fails closed with exact message and creates no session row.
  const badDefaults = await request('POST', path, operator, {...body('delegate fixture with invalid defaults'), workerModels: invalidDefaults});
  assert.equal(badDefaults.statusCode, 400);
  assert.equal(badDefaults.json().error, unavailableWorkerDefault);
  assert.equal(s.get('workspaceSessions', canonicalId), undefined);
  assert.equal(s.all('workspaceSessions').length, beforeSessions);

  const started = await request('POST', path, operator, {...body('delegate fixture with defaults'), workerModels});
  assert.equal(started.statusCode, 200, started.body);
  assert.equal((await wait(started.json().id)).status, 'completed');
  const snapshot = (await request('GET', path)).json();
  assert.equal(snapshot.newConversation, false);
  assert.deepEqual(snapshot.session.workerModels, workerModels);

  // Unauthorized callers still get 403 on existing canonical POST with workerModels.
  for (const denied of [viewer, outsider]) {
    const res = await request('POST', path, denied, {workerModels: {}});
    assert.equal(res.statusCode, 403, res.body);
  }

  const delegated = s.all('jobs').find(j => j.workspaceSessionId === snapshot.session.id)!;
  assert.deepEqual(delegated.workerRouting.plan.allowedConnectionIds, [connection.id]);
  assert.equal(delegated.workerRouting.plan.preset, 'capable');
  assert.equal((await request('PUT', path + '/worker-models', operator, {mode:'inherit'})).statusCode, 200);
  const next = await request('POST', path, operator, {...body('another message'), workerModels});
  assert.equal((await wait(next.json().id)).status, 'completed');
  assert.deepEqual((await request('GET', path + '/worker-models')).json().settings, {mode:'inherit'});
});

test('tools cannot inspect, steer or delegate outside the project; permissions and provider scope are rechecked', async () => {
  const session = conv.projectConversationSession(operator.id, devicesByUser.get(operator.id).id, project.id, undefined, true);
  const run = s.put('workspaceTurns', {
    sessionId: session.id,
    projectId: project.id,
    authorId: operator.id,
    deviceId: devicesByUser.get(operator.id).id,
    connectionId: connection.id,
    model: 'fixture',
    allowEdits: false,
    allowCommands: false,
    status: 'running'
  });
  const tools = workspaceRuntime.workspaceTools(run, undefined, new AbortController().signal);
  const invoke = (name: string, args: any) => tools.find((t) => t.name === name)!.execute('fixture', args);
  for (const name of ['project_metrics', 'workspace_metrics']) {
    await assert.rejects(() => invoke(name, { projectId: otherProject.id }), /access denied/);
    const metrics = JSON.parse((await invoke(name, {repoId:otherRepo.id})).content[0].text);
    assert.equal(metrics.jobs.count, 0);
  }
  const privateSession = s.put('workspaceSessions', { projectId:project.id, authorId:colleague.id });
  await assert.rejects(() => invoke('inspect_session', {sessionId:privateSession.id}), /not found/);
  assert.ok(!(await invoke('list_sessions', {})).content[0].text.includes(privateSession.id));
  s.del('workspaceSessions',privateSession.id);
  await assert.rejects(() => invoke('inspect_job', { jobId: otherJob.id }), /access denied/);
  await assert.rejects(() => invoke('steer_job', { jobId: otherJob.id, action: 'cancel' }), /outside project/);
  await assert.rejects(() => invoke('inspect_change', { changeId: otherChange.id }), /outside project/);
  await assert.rejects(() => invoke('start_job', { repoId: otherRepo.id, title: 'No', prompt: 'No', kind: 'implement' }), /outside project/);
  await assert.rejects(() => invoke('start_job', { repoId: repo.id, changeId: otherChange.id, title: 'No', prompt: 'No', kind: 'implement' }), /outside project/);
  await assert.rejects(() => invoke('bash', { command: 'echo hi' }), /not permitted/);

  const knowledge = JSON.parse((await invoke('project_knowledge', {})).content[0].text);
  assert.equal(knowledge.projectId, project.id);
  assert.ok(knowledge.revision);
  assert.ok(knowledge.files.some((f: any) => f.path === 'knowledge.md'));
  const result = JSON.parse((await invoke('project_state', {})).content[0].text);
  assert.equal(result.repos.length, 1);
  assert.ok(!JSON.stringify(result).includes('Private job'));

  s.put('users', { id: operator.id, projects: [] });
  await assert.rejects(() => invoke('project_state', {}), /revoked|access denied/);
  s.put('users', { id: operator.id, projects: [project.id] });
  s.put('connections', { id: connection.id, status: 'disconnected' });
  await assert.rejects(() => invoke('project_state', {}), /revoked/);
  s.put('connections', { id: connection.id, status: 'connected' });
  s.put('workspaceTurns', { id: run.id, status: 'completed' });
  await assert.rejects(() => invoke('project_state', {}), /no longer running/);
  assert.equal(s.get('jobs', otherJob.id)?.status, 'queued');
});

test('change-scoped sessions default omitted changeId in inspect_change and start_change_pipeline', async () => {
  const changeSession = conv.projectConversationSession(operator.id, devicesByUser.get(operator.id).id, project.id, change.id, true);
  const run = s.put('workspaceTurns', {
    sessionId: changeSession.id,
    projectId: project.id,
    authorId: operator.id,
    deviceId: devicesByUser.get(operator.id).id,
    connectionId: connection.id,
    model: 'fixture',
    allowEdits: false,
    allowCommands: false,
    status: 'running'
  });
  const tools = workspaceRuntime.workspaceTools(run, undefined, new AbortController().signal);
  const invoke = (name: string, args: any = {}) => tools.find((t) => t.name === name)!.execute('chg', args);
  const inspected = JSON.parse((await invoke('inspect_change', { includeDiff: false })).content[0].text);
  assert.equal(inspected.change.id, change.id);
  const piped = JSON.parse((await invoke('start_change_pipeline', {})).content[0].text);
  assert.equal(piped.changeId, change.id);
  assert.equal(piped.status, 'running');
  s.del('changePipelines', change.id);
  s.put('workspaceTurns', { id: run.id, status: 'completed' });
});

test('POST rejects foreign project-shared connections; only project operators can stop, recovery persists interruption', async () => {
  const foreign = s.put('connections', { ownerId: outsider.id, status: 'connected', shared: true, projects: [otherProject.id] });
  assert.equal(
    (await request('POST', `/projects/${project.id}/conversation`, operator, { ...body('No provider access'), connectionId: foreign.id })).statusCode,
    400
  );
  const session = conv.projectConversationSession(operator.id, devicesByUser.get(operator.id).id, project.id, undefined, true);
  const run = s.put('workspaceTurns', {
    sessionId: session.id,
    projectId: project.id,
    authorId: operator.id,
    deviceId: devicesByUser.get(operator.id).id,
    status: 'running'
  });
  assert.equal((await request('POST', `/projects/${project.id}/conversation`, operator, body('Concurrent'))).statusCode, 400);
  assert.equal((await request('POST', `/projects/${project.id}/conversation/stop`, viewer, {})).statusCode, 403);
  assert.equal((await request('POST', `/projects/${project.id}/conversation/stop`, colleague, {})).statusCode, 200);
  assert.equal(s.get('workspaceTurns', run.id)?.status, 'cancelled');
  const interrupted = s.put('workspaceTurns', {
    sessionId: session.id,
    projectId: project.id,
    authorId: operator.id,
    deviceId: devicesByUser.get(operator.id).id,
    status: 'running'
  });
  await workspaceRuntime.recoverWorkspace();
  assert.equal(s.get('workspaceTurns', interrupted.id)?.status, 'interrupted');
});

test('coordinator knowledge saves are audited, project-scoped and reject revoked writes waiting on the lock', async () => {
  const m = await import('../src/server/project-metadata.js');
  const g = await import('../src/server/git.js');
  const session = conv.projectConversationSession(operator.id, devicesByUser.get(operator.id).id, project.id, undefined, true);
  const run = s.put('workspaceTurns', {
    sessionId: session.id,
    projectId: project.id,
    authorId: operator.id,
    deviceId: devicesByUser.get(operator.id).id,
    connectionId: connection.id,
    model: 'fixture',
    allowEdits: false,
    allowCommands: false,
    status: 'running'
  });
  const invokeFor = (r: any, name: string, args: any) =>
    workspaceRuntime.workspaceTools(r, undefined, new AbortController().signal).find((t) => t.name === name)!.execute('fixture', args);
  const invoke = (name: string, args: any) => invokeFor(run, name, args);
  const first = await m.projectKnowledge(project);
  const args = { path: 'knowledge.md', content: 'Coordinator agreement', revision: first.revision };
  for (const actor of [viewer, outsider]) {
    const denied = s.put('workspaceTurns', {
      sessionId: session.id,
      projectId: project.id,
      authorId: actor.id,
      deviceId: devicesByUser.get(actor.id).id,
      connectionId: connection.id,
      status: 'running'
    });
    await assert.rejects(async () => await invokeFor(denied, 'save_project_knowledge', args), /revoked|access denied/);
  }
  for (const revision of [undefined, '', ' ']) {
    await assert.rejects(() => invoke('save_project_knowledge', { ...args, revision }), /revision is required/);
  }
  // Supplying another project never redirects the project-bound coordinator.
  await assert.rejects(() => invoke('save_project_knowledge', { ...args, projectId: otherProject.id }), /access denied/);
  const saved = JSON.parse((await invoke('save_project_knowledge', args)).content[0].text);
  assert.equal(saved.projectId, project.id);
  assert.equal(s.all('audit').filter((a) => a.action === 'project.knowledge.update' && a.target === `${project.id}:knowledge.md` && a.actor === operator.id).length, 1);
  await assert.rejects(() => invoke('save_project_knowledge', { ...args, content: 'stale' }), /changed/);

  const history = await m.projectMetadataHistory(project.id);
  const auditCount = s.all('audit').length;
  for (const revoke of ['membership', 'provider', 'turn']) {
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((r) => (entered = r));
    const lock = g.locked(`project-metadata:${project.id}`, async () => {
      entered();
      await new Promise<void>((r) => (release = r));
    });
    await held;
    const pending = invoke('save_project_knowledge', { ...args, content: revoke, revision: saved.revision });
    const rejected = assert.rejects(pending, /revoked|no longer running/);
    await new Promise((r) => setTimeout(r, 10));
    if (revoke === 'membership') s.put('users', { id: operator.id, projects: [] });
    if (revoke === 'provider') s.put('connections', { id: connection.id, status: 'disconnected' });
    if (revoke === 'turn') s.put('workspaceTurns', { id: run.id, status: 'cancelled' });
    release();
    await lock;
    await rejected;
    s.put('users', { id: operator.id, projects: [project.id] });
    s.put('connections', { id: connection.id, status: 'connected' });
    s.put('workspaceTurns', { id: run.id, status: 'running' });
    assert.deepEqual(await m.projectMetadataHistory(project.id), history);
  }
  assert.equal(s.all('audit').length, auditCount);
  assert.equal((await m.projectKnowledge(project)).revision, saved.revision);
  s.put('workspaceTurns', { id: run.id, status: 'completed' });
});

test('migrateLegacyProjectConversations idempotently migrates legacy threads, runs, messages, and cleans up stale state', async () => {
  const legProject = s.put('projects', { name: 'Legacy Migrate Project' });
  s.put('users', { id: operator.id, projects: [project.id, legProject.id] });
  const legChange = s.put('changes', { projectId: legProject.id, repoId: repo.id, status: 'open', title: 'Legacy Chg' });
  const legThreadId = conv.canonicalConversationId(legProject.id, legChange.id);
  const legSessionDir = join(s.dataDir, 'project-agent', 'sessions', legThreadId);
  await mkdir(legSessionDir, { recursive: true });
  const legSessionFile = join(legSessionDir, 'legacy.jsonl');
  await writeFile(legSessionFile, '{"type":"session"}\n');

  s.put('projectThreads', {
    id: legThreadId,
    projectId: legProject.id,
    changeId: legChange.id,
    title: 'Legacy change conv',
    connectionId: connection.id,
    model: 'fixture',
    thinkingLevel: 'medium',
    sessionFile: legSessionFile
  });
  const legUserMsg = s.put('projectMessages', {
    threadId: legThreadId,
    projectId: legProject.id,
    authorId: operator.id,
    role: 'user',
    text: 'Legacy question'
  });
  const legRun = s.put('projectRuns', {
    threadId: legThreadId,
    projectId: legProject.id,
    changeId: legChange.id,
    authorId: operator.id,
    status: 'completed',
    connectionId: connection.id,
    model: 'fixture',
    userMessageId: legUserMsg.id
  });
  s.event(legRun.id, 'text', 'Legacy answer');
  s.put('projectMessages', {
    threadId: legThreadId,
    projectId: legProject.id,
    role: 'assistant',
    text: 'Legacy answer',
    runId: legRun.id
  });

  const first = await startup.migrateLegacyProjectConversations();
  assert.equal(first.migratedThreads, 1);
  assert.equal(first.migratedRuns, 1);
  assert.equal(s.all('projectThreads').length, 0);
  assert.equal(s.all('projectRuns').length, 0);
  assert.equal(s.all('projectMessages').length, 0);
  assert.equal(existsSync(join(s.dataDir, 'project-agent')), false);

  const migratedSess = s.get('workspaceSessions', legThreadId)!;
  assert.ok(migratedSess);
  assert.equal(migratedSess.conversationScope, 'change');
  assert.equal(migratedSess.changeId, legChange.id);
  assert.ok(migratedSess.sessionFile && existsSync(migratedSess.sessionFile));
  assert.equal(s.get('workspaceTurns', legRun.id)?.sessionId, legThreadId);

  const snap = conv.projectConversation(operator.id, devicesByUser.get(operator.id).id, legProject.id, legChange.id);
  assert.equal(snap.messages.length, 2);
  assert.equal(snap.messages[0].text, 'Legacy question');
  assert.equal(snap.messages[1].text, 'Legacy answer');

  // Second invocation is an idempotent no-op
  const second = await startup.migrateLegacyProjectConversations();
  assert.equal(second.migratedThreads, 0);
  assert.equal(second.migratedRuns, 0);
});
