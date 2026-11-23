import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

const root = await mkdtemp(join(tmpdir(), 'orchestra-admin-test-'));
process.env.RELAY_DATA_DIR = join(root, 'data');

const s = await import('../src/server/store.js');
const control = await import('../src/server/admin-control.js');
const wsRuntime = await import('../src/server/workspace-runtime.js');
const { createApp } = await import('../src/server/app.js');

let app: any;
let owner: any;
let ownerDevice: any;
let ownerToken: string;
let viewerToken: string;
let operatorOtherToken: string;
let connection: any;
let project: any;
let repo: any;
const requests: any[] = [];
const marker = join(root, 'approved.txt');
let knowledgeProject: any;
const publishedKnowledge = '# Agreed project decisions\n\nCanonical metadata only.\n';

const server = http.createServer(async (req, res) => {
  let body = '';
  for await (const b of req) body += b;
  const parsed = JSON.parse(body);
  requests.push(parsed);
  const hasTool = parsed.messages.some((m: any) => m.role === 'tool');
  const text = parsed.messages.filter((m: any) => m.role === 'user').map((m: any) => JSON.stringify(m.content)).join('\n');
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const chunk = (delta: any, finish: any = null) =>
    res.write(`data: ${JSON.stringify({ id: 'admin-fixture', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'fixture', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);

  if (text.includes('knowledge-only fixture')) {
    const results = parsed.messages.filter((m: any) => m.role === 'tool');
    const initial = results[0] ? JSON.parse(results[0].content) : undefined;
    const saved = results[1] ? JSON.parse(results[1].content) : undefined;
    const steps = [
      { name: 'project_knowledge', args: { projectId: knowledgeProject.id } },
      { name: 'save_project_knowledge', args: { projectId: knowledgeProject.id, path: 'knowledge.md', content: publishedKnowledge, revision: initial?.revision } },
      { name: 'project_knowledge', args: { projectId: knowledgeProject.id } },
      { name: 'project_knowledge_history', args: { projectId: knowledgeProject.id } },
      { name: 'project_knowledge_revision', args: { projectId: knowledgeProject.id, revision: saved?.revision } }
    ];
    const step = steps[results.length];
    if (step) {
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `knowledge_${results.length}`, type: 'function', function: { name: step.name, arguments: JSON.stringify(step.args) } }] });
      chunk({}, 'tool_calls');
    } else {
      chunk({ role: 'assistant', content: `Canonical metadata verified for ${knowledgeProject.id}, knowledge.md, revision ${saved.revision}.` });
      chunk({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
    return;
  }

  if (!hasTool && parsed.tools?.length) {
    let name = 'workspace_state';
    let args: any = {};
    if (text.includes('host fixture')) {
      name = 'request_admin_action';
      args = { reason: 'Write a test marker after approval', action: JSON.stringify({ kind: 'host', command: `printf approved > '${marker}'`, cwd: root, timeout: 10 }) };
    } else if (text.includes('orchestrate fixture')) {
      name = 'start_job';
      args = { repoId: repo.id, title: 'Contextual improvement', prompt: 'Implement fixture change', kind: 'implement', reviewAfter: true, autonomy: 'auto' };
    } else if (text.includes('self fixture')) {
      name = 'start_job';
      args = { self: true, title: 'Improve Orchestra fixture', prompt: 'Adapt the app', kind: 'adapt', reviewAfter: true };
    } else if (text.includes('plugin fixture')) {
      name = 'extension_ping';
    }
    chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_admin', type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    chunk({}, 'tool_calls');
  } else {
    chunk({ role: 'assistant', content: 'Fixture request handled. Check tracked work and approvals.' });
    chunk({}, 'stop');
  }
  res.end('data: [DONE]\n\n');
});

const request = (method: string, url: string, token = ownerToken, payload?: any) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload });

async function chat(text: string, projectId = s.GLOBAL_WORKSPACE_PROJECT_ID) {
  const session = wsRuntime.createSession(owner.id, ownerDevice.id, projectId, { mode: 'host', permissionMode: 'manual' });
  const turn = wsRuntime.startTurn(owner.id, ownerDevice.id, session.id, {
    message: text,
    connectionId: connection.id,
    model: 'fixture',
    allowEdits: false,
    allowCommands: false
  });
  for (let n = 0; n < 500; n++) {
    const cur = s.get('workspaceTurns', turn.id);
    if (cur && !['queued', 'running'].includes(cur.status)) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(s.get('workspaceTurns', turn.id)?.status, 'completed', s.get('workspaceTurns', turn.id)?.error);
  return { session: s.get('workspaceSessions', session.id)!, turn: s.get('workspaceTurns', turn.id)!, events: s.allEvents(session.id) };
}

before(async () => {
  app = await createApp();
  await app.ready();
  const r = s.redeemInvite(s.issueInvite(undefined, 'owner').token, 'Admin');
  owner = r.user;
  ownerToken = r.token;
  ownerDevice = s.all('devices').find((d: any) => d.userId === owner.id)!;
  viewerToken = s.redeemInvite(s.issueInvite(undefined, 'viewer').token, 'Viewer').token;
  project = s.put('projects', { name: 'Fixture' });
  const otherProject = s.put('projects', { name: 'Other' });
  operatorOtherToken = s.redeemInvite(s.issueInvite(undefined, 'operator', [otherProject.id]).token, 'OtherOp').token;
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as any).port;
  repo = s.put('repos', { name: 'Repo', projectId: project.id, autonomy: 'prepare', status: 'ready' });
  connection = s.put('connections', {
    name: 'Fixture',
    provider: 'orchestra-admin-fixture',
    ownerId: owner.id,
    shared: true,
    status: 'connected',
    secret: s.encrypt({ type: 'api_key', key: 'admin-fixture-key' }),
    config: {
      name: 'Fixture',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], contextWindow: 32000, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }]
    }
  });
});

after(async () => {
  await wsRuntime.shutdownWorkspace();
  await control.waitForAdminActions();
  await app.close();
  await new Promise<void>((r) => server.close(() => r()));
  s.db.close();
});

test('workspace admin endpoints reject non-admins, enforce scoping, and legacy /api/admin* routes are removed', async () => {
  assert.equal((await request('GET', '/api/admin', ownerToken)).statusCode, 404);
  assert.equal((await request('GET', '/api/admin/threads', ownerToken)).statusCode, 404);
  assert.equal((await request('GET', '/api/admin/actions', ownerToken)).statusCode, 404);

  assert.equal((await request('GET', '/api/workspace/actions', viewerToken)).statusCode, 403);
  assert.equal((await request('POST', '/api/workspace/actions', viewerToken, { reason: 'No', action: { kind: 'host', command: 'true', cwd: root } })).statusCode, 403);
  assert.equal((await request('GET', '/api/workspace/plugins', viewerToken)).statusCode, 403);
  assert.equal((await request('GET', '/api/workspace/projects/__global__', viewerToken)).statusCode, 403);

  const globalSess = wsRuntime.createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { title: 'Admin Global' });
  assert.equal((await request('GET', `/api/workspace/sessions/${globalSess.id}`, operatorOtherToken)).statusCode, 403);

  const projSess = wsRuntime.createSession(owner.id, ownerDevice.id, project.id, { title: 'Project Private' });
  assert.equal((await request('GET', `/api/workspace/sessions/${projSess.id}`, operatorOtherToken)).statusCode, 400);
});

test('real Pi admin workspace turn receives project context and starts a tracked review pipeline without bypassing policy', async () => {
  const { session, events } = await chat('orchestrate fixture', project.id);
  const j = s.all('jobs').find((j) => j.workspaceSessionId === session.id)!;
  assert.ok(j);
  assert.equal(j.reviewAfter, true);
  assert.equal(j.autonomy, 'prepare');
  assert.equal(j.status, 'queued');
  assert.equal(j.connectionId, connection.id);
  const wire = requests.at(-1);
  assert.ok(JSON.stringify(wire.messages).includes(repo.id));
  assert.ok(wire.tools.some((t: any) => t.function.name === 'start_job'));
  assert.ok(events.some((e: any) => e.type === 'result'));
});

test('host tool only proposes; human approval executes exactly once', async () => {
  const { session } = await chat('host fixture');
  const a = s.all('adminActions').find((a) => a.workspaceSessionId === session.id)!;
  assert.equal(a.status, 'awaiting_approval');
  await assert.rejects(() => access(marker));
  assert.equal((await request('POST', `/api/workspace/actions/${a.id}/decision`, viewerToken, { decision: 'approve' })).statusCode, 403);
  await assert.rejects(() => access(marker));
  assert.equal((await request('POST', `/api/workspace/actions/${a.id}/decision`, ownerToken, { decision: 'approve' })).statusCode, 200);
  await control.waitForAdminActions();
  assert.equal(s.get('adminActions', a.id)?.status, 'completed', s.get('adminActions', a.id)?.error);
  assert.equal(await readFile(marker, 'utf8'), 'approved');
  assert.equal((await request('POST', `/api/workspace/actions/${a.id}/decision`, ownerToken, { decision: 'approve' })).statusCode, 400);
});

test('rejected, stale, and revoked approvals cannot execute', async () => {
  const a = control.proposeAction(owner.id, 'Reject fixture', { kind: 'host', command: 'exit 7', cwd: root });
  await control.decideAction(a.id, 'reject', owner.id);
  await assert.rejects(() => control.decideAction(a.id, 'approve', owner.id));
  const p = control.draftPlugin(owner.id, { name: 'Stale', content: 'export default function() {}' });
  const b = control.proposeAction(owner.id, 'Enable', { kind: 'extension_enable', pluginId: p.id, digest: p.digest });
  s.put('adminPlugins', { id: p.id, digest: 'changed' });
  await control.decideAction(b.id, 'approve', owner.id);
  await control.waitForAdminActions();
  assert.equal(s.get('adminActions', b.id)?.status, 'failed');
  const other = s.put('users', { role: 'admin', name: 'Revoked' });
  const c = control.proposeAction(other.id, 'Revoked', { kind: 'host', command: 'exit 8', cwd: root });
  s.put('users', { id: other.id, disabled: true });
  await assert.rejects(() => control.decideAction(c.id, 'approve', owner.id), /administrator/);
});

test('Pi extension stays a draft until approved, loads into host workspace session, and exposes /api/workspace/plugins', async () => {
  const content = `export default function(pi) { pi.registerTool({name:'extension_ping',label:'Ping',description:'Fixture ping',parameters:{type:'object',properties:{}},execute:async()=>({content:[{type:'text',text:'approved-extension-pong'}],details:{}})})\n}`;
  const draftRes = await request('POST', '/api/workspace/plugins', ownerToken, { name: 'Ping', content });
  assert.equal(draftRes.statusCode, 200);
  const p = draftRes.json();
  assert.equal(control.pluginPaths().length, 0);

  const listBefore = await request('GET', '/api/workspace/plugins', ownerToken);
  assert.equal(listBefore.statusCode, 200);
  assert.ok(listBefore.json().plugins.some((x: any) => x.id === p.id && x.status === 'draft'));

  const a = control.proposeAction(owner.id, 'Enable exact extension', { kind: 'extension_enable', pluginId: p.id, digest: p.digest });
  await control.decideAction(a.id, 'approve', owner.id);
  await control.waitForAdminActions();
  assert.equal(s.get('adminActions', a.id)?.status, 'completed', s.get('adminActions', a.id)?.error);
  await chat('plugin fixture');
  assert.ok(JSON.stringify(requests.at(-1).messages).includes('approved-extension-pong'));
  const off = control.proposeAction(owner.id, 'Disable', { kind: 'extension_disable', pluginId: p.id, digest: p.digest });
  await control.decideAction(off.id, 'approve', owner.id);
  await control.waitForAdminActions();
  assert.equal(control.pluginPaths().length, 0);
});

test('Pi package install is approval gated and uses its package manager', async (t) => {
  const { DefaultPackageManager } = await import('@earendil-works/pi-coding-agent');
  let called = '';
  t.mock.method(DefaultPackageManager.prototype, 'installAndPersist', async (source: string) => { called = source; });
  const a = control.proposeAction(owner.id, 'Install test package', { kind: 'plugin_install', source: 'npm:fixture-package@1.0.0' });
  assert.equal(called, '');
  await control.decideAction(a.id, 'approve', owner.id);
  await control.waitForAdminActions();
  assert.equal(called, 'npm:fixture-package@1.0.0');
  assert.equal(s.get('adminActions', a.id)?.status, 'completed', s.get('adminActions', a.id)?.error);
});

test('self-adaptation starts one tracked adaptive stage', async () => {
  await chat('self fixture');
  const p = s.all('changePipelines').find((p) => s.get('repos', p.repoId)?.self)!;
  assert.ok(p);
  assert.equal(p.mode, 'adaptive');
  assert.equal(p.stage, 'research');
  assert.equal(p.currentJobId, null);
  assert.equal(p.stageCount, 0);
  assert.equal(s.get('changes', p.changeId)?.status, 'open');
});

test('restart interrupts admin work and does not replay approved host operations', async () => {
  const sess = wsRuntime.createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { title: 'Restart' });
  const a = s.put('adminActions', { workspaceSessionId: sess.id, status: 'running' });
  const r = s.put('workspaceTurns', { sessionId: sess.id, projectId: s.GLOBAL_WORKSPACE_PROJECT_ID, authorId: owner.id, deviceId: ownerDevice.id, status: 'running' });
  await wsRuntime.recoverWorkspace();
  assert.equal(s.get('adminActions', a.id)?.status, 'interrupted');
  assert.equal(s.get('workspaceTurns', r.id)?.status, 'interrupted');
});

test('admin approval executes merge action with admin authorization', async () => {
  const git = await import('../src/server/git.js');
  const rootSource = join(root, 'admin-repo-source');
  await git.command('git', ['init', '-b', 'main', rootSource]);
  await git.git(rootSource, 'config', 'user.name', 'Tests');
  await git.git(rootSource, 'config', 'user.email', 'tests@example.com');
  await (await import('node:fs/promises')).writeFile(join(rootSource, 'hello.txt'), 'hi\n');
  await git.git(rootSource, 'add', '.');
  await git.git(rootSource, 'commit', '-m', 'init');
  const r = await git.importRepository(rootSource, 'Admin Merge Repo', repo.projectId);
  const wt = await git.createWorktree(r, 'admin-merge', r.base);
  await (await import('node:fs/promises')).writeFile(join(wt, 'merge-target.txt'), 'merge\n');
  await git.git(wt, 'add', '.');
  await git.git(wt, 'commit', '-m', 'feature commit');
  const c = await git.createChange(r, 'relay/admin-merge', 'main', 'Admin merge feature', owner.id);
  const a = control.proposeAction(owner.id, 'Admin requested merge', { kind: 'merge', changeId: c.id, sourceSha: c.sourceSha, targetSha: c.targetSha });
  assert.equal(a.status, 'awaiting_approval');
  await control.decideAction(a.id, 'approve', owner.id);
  await control.waitForAdminActions();
  assert.equal(s.get('adminActions', a.id)?.status, 'completed', s.get('adminActions', a.id)?.error);
  assert.equal(s.get('changes', c.id)?.status, 'merged');
});

test('workspace session message accepts and persists thinking effort and forwards it to start_job', async () => {
  const session = wsRuntime.createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { mode: 'host' });
  const invalid = await request('POST', `/api/workspace/sessions/${session.id}/messages`, ownerToken, {
    message: 'Test thinking',
    connectionId: connection.id,
    model: 'fixture',
    thinkingLevel: 'invalid_level'
  });
  assert.equal(invalid.statusCode, 400);

  const patchRes = await request('PATCH', `/api/workspace/sessions/${session.id}`, ownerToken, { thinkingLevel: 'high' });
  assert.equal(patchRes.statusCode, 200);
  assert.equal(s.get('workspaceSessions', session.id)?.thinkingLevel, 'high');

  const turn = s.put('workspaceTurns', {
    sessionId: session.id,
    projectId: s.GLOBAL_WORKSPACE_PROJECT_ID,
    authorId: owner.id,
    deviceId: ownerDevice.id,
    connectionId: connection.id,
    model: 'fixture',
    thinkingLevel: 'high',
    allowEdits: false,
    allowCommands: false,
    status: 'running'
  });
  const tools = wsRuntime.workspaceTools(turn, undefined, new AbortController().signal);
  const startJob = tools.find((t) => t.name === 'start_job')!;
  assert.ok(startJob);
  const res = await startJob.execute('call_start_job', { repoId: repo.id, title: 'Thinking job', prompt: 'Solve with high effort', kind: 'implement' });
  const parsedRes = JSON.parse(res.content[0].text);
  assert.equal(s.get('jobs', parsedRes.id)?.thinkingLevel, 'high');

  const customRes = await startJob.execute('call_start_job_2', { repoId: repo.id, title: 'Custom thinking job', prompt: 'Solve with minimal effort', kind: 'implement', thinkingLevel: 'minimal' });
  const parsedCustom = JSON.parse(customRes.content[0].text);
  assert.equal(s.get('jobs', parsedCustom.id)?.thinkingLevel, 'minimal');
  s.put('workspaceTurns', { id: turn.id, status: 'completed' });
});

test('global workspace project lists sessions and supports deleting sessions/actions', async () => {
  const s1 = s.put('workspaceSessions', { projectId: s.GLOBAL_WORKSPACE_PROJECT_ID, authorId: owner.id, title: 'Older session', created: '2026-01-01T00:00:00.000Z', updated: '2026-01-01T00:00:00.000Z' });
  const s2 = s.put('workspaceSessions', { projectId: s.GLOBAL_WORKSPACE_PROJECT_ID, authorId: owner.id, title: 'Newer session', created: '2026-01-02T00:00:00.000Z', updated: '2026-01-02T00:00:00.000Z' });
  const projRes = await request('GET', '/api/workspace/projects/__global__', ownerToken);
  assert.equal(projRes.statusCode, 200);
  const sessions = projRes.json().sessions;
  assert.ok(sessions.some((x: any) => x.id === s1.id));
  assert.ok(sessions.some((x: any) => x.id === s2.id));

  const delRes = await request('DELETE', `/api/workspace/sessions/${s1.id}`, ownerToken);
  assert.equal(delRes.statusCode, 200);
  assert.equal(s.get('workspaceSessions', s1.id), undefined);

  const action = s.put('adminActions', { authorId: owner.id, status: 'failed', reason: 'Test' });
  const delAct = await request('DELETE', `/api/workspace/actions/${action.id}`, ownerToken);
  assert.equal(delAct.statusCode, 200);
  assert.equal(s.get('adminActions', action.id), undefined);
});

test('revoked author action can still be rejected by an active administrator', async () => {
  const other = s.put('users', { role: 'admin', name: 'Revoked2' });
  const c = control.proposeAction(other.id, 'Revoked proposal', { kind: 'host', command: 'exit 8', cwd: root });
  s.put('users', { id: other.id, disabled: true });
  const res = await control.decideAction(c.id, 'reject', owner.id);
  assert.equal(res.status, 'rejected');
});

test('follow-up prompts preserve exact chronological order of user prompt and assistant response', async () => {
  const session = wsRuntime.createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { mode: 'host' });
  const t1 = wsRuntime.startTurn(owner.id, ownerDevice.id, session.id, { message: 'Initial prompt 1', connectionId: connection.id, model: 'fixture', allowEdits: false, allowCommands: false });
  for (let n = 0; n < 500; n++) { if (!['queued', 'running'].includes(s.get('workspaceTurns', t1.id)?.status)) break; await new Promise((r) => setTimeout(r, 20)); }
  assert.equal(s.get('workspaceTurns', t1.id)?.status, 'completed');

  const t2 = wsRuntime.startTurn(owner.id, ownerDevice.id, session.id, { message: 'Follow-up prompt 2', connectionId: connection.id, model: 'fixture', allowEdits: false, allowCommands: false });
  for (let n = 0; n < 500; n++) { if (!['queued', 'running'].includes(s.get('workspaceTurns', t2.id)?.status)) break; await new Promise((r) => setTimeout(r, 20)); }
  assert.equal(s.get('workspaceTurns', t2.id)?.status, 'completed');

  const evs = s.allEvents(session.id).filter((e) => e.type === 'user' || e.type === 'result');
  assert.equal(evs.length, 4);
  assert.equal(evs[0].type, 'user');
  assert.equal(evs[0].data.text, 'Initial prompt 1');
  assert.equal(evs[1].type, 'result');
  assert.equal(evs[2].type, 'user');
  assert.equal(evs[2].data.text, 'Follow-up prompt 2');
  assert.equal(evs[3].type, 'result');
});

test('turns can be edited and deleted in workspace session', async () => {
  const session = wsRuntime.createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { mode: 'host' });
  const turn = s.put('workspaceTurns', {
    sessionId: session.id,
    projectId: s.GLOBAL_WORKSPACE_PROJECT_ID,
    authorId: owner.id,
    deviceId: ownerDevice.id,
    message: 'Original text',
    status: 'completed'
  });
  s.event(session.id, 'user', { turnId: turn.id, authorId: owner.id, text: 'Original text' });

  const editRes = await request('PATCH', `/api/workspace/sessions/${session.id}/turns/${turn.id}`, ownerToken, { message: 'Edited text' });
  assert.equal(editRes.statusCode, 200);
  assert.equal(s.get('workspaceTurns', turn.id)?.message, 'Edited text');

  const delRes = await request('DELETE', `/api/workspace/sessions/${session.id}/turns/${turn.id}`, ownerToken);
  assert.equal(delRes.statusCode, 200);
  assert.equal(s.get('workspaceTurns', turn.id), undefined);
});

test('sessions can be forked into separate sessions with forkedFromSessionId and copied turns/events', async () => {
  const session = wsRuntime.createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { mode: 'host' });
  const turn1 = s.put('workspaceTurns', { sessionId: session.id, projectId: s.GLOBAL_WORKSPACE_PROJECT_ID, authorId: owner.id, deviceId: ownerDevice.id, message: 'Turn 1 user', status: 'completed', created: '2026-01-01T00:00:01.000Z' });
  s.event(session.id, 'user', { turnId: turn1.id, authorId: owner.id, text: 'Turn 1 user' });
  s.event(session.id, 'result', { turnId: turn1.id, text: 'Turn 1 assistant' });
  const turn2 = s.put('workspaceTurns', { sessionId: session.id, projectId: s.GLOBAL_WORKSPACE_PROJECT_ID, authorId: owner.id, deviceId: ownerDevice.id, message: 'Turn 2 user', status: 'completed', created: '2026-01-01T00:00:03.000Z' });
  s.event(session.id, 'user', { turnId: turn2.id, authorId: owner.id, text: 'Turn 2 user' });
  s.event(session.id, 'result', { turnId: turn2.id, text: 'Turn 2 assistant' });
  const turn3 = s.put('workspaceTurns', { sessionId: session.id, projectId: s.GLOBAL_WORKSPACE_PROJECT_ID, authorId: owner.id, deviceId: ownerDevice.id, message: 'Turn 3 user', status: 'completed', created: '2026-01-01T00:00:05.000Z' });
  s.event(session.id, 'user', { turnId: turn3.id, authorId: owner.id, text: 'Turn 3 user' });
  s.event(session.id, 'result', { turnId: turn3.id, text: 'Turn 3 assistant' });

  const forkRes = await request('POST', `/api/workspace/sessions/${session.id}/fork`, ownerToken, { title: 'Forked Conversation' });
  assert.equal(forkRes.statusCode, 200);
  const forkedData = forkRes.json();
  assert.equal(forkedData.forkedFromSessionId, session.id);
  assert.equal(forkedData.title, 'Forked Conversation');
  const forkedSnap = (await request('GET', `/api/workspace/sessions/${forkedData.id}?after=0`, ownerToken)).json();
  assert.equal(forkedSnap.turns.length, 3);

  const partialRes = await request('POST', `/api/workspace/sessions/${session.id}/fork`, ownerToken, { title: 'Partial Fork', upToTurnId: turn2.id });
  assert.equal(partialRes.statusCode, 200);
  const partialData = partialRes.json();
  assert.equal(partialData.forkedFromSessionId, session.id);
  assert.equal(partialData.title, 'Partial Fork');
  const partialSnap = (await request('GET', `/api/workspace/sessions/${partialData.id}?after=0`, ownerToken)).json();
  assert.equal(partialSnap.turns.length, 2);
  assert.equal(partialSnap.turns[1].message, 'Turn 2 user');
});

test('sessions can use and create agent skills via workspace tools', async () => {
  const session = wsRuntime.createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { mode: 'host' });
  const turn = s.put('workspaceTurns', {
    sessionId: session.id,
    projectId: s.GLOBAL_WORKSPACE_PROJECT_ID,
    authorId: owner.id,
    deviceId: ownerDevice.id,
    connectionId: connection.id,
    model: 'fixture',
    allowEdits: false,
    allowCommands: false,
    status: 'running'
  });
  const tools = wsRuntime.workspaceTools(turn, undefined, new AbortController().signal);

  const createSkillTool = tools.find((t) => t.name === 'create_skill')!;
  assert.ok(createSkillTool);
  const createResult = await createSkillTool.execute('call_create_skill', {
    name: 'deploy-verification',
    description: 'Verifies container and HTTP endpoints before signoff',
    content: '1. Check docker ps\n2. Verify health endpoint\n3. Confirm SSL status'
  });
  const parsed = JSON.parse(createResult.content[0].text);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.skill.name, 'deploy-verification');
  assert.equal(parsed.skill.active, true);

  const listSkillTool = tools.find((t) => t.name === 'list_skills')!;
  const listed = JSON.parse((await listSkillTool.execute('call_list_skills', {})).content[0].text);
  assert.ok(listed.some((sk: any) => sk.name === 'deploy-verification'));

  const useSkillTool = tools.find((t) => t.name === 'use_skill')!;
  const used = JSON.parse((await useSkillTool.execute('call_use_skill', { nameOrId: 'deploy-verification' })).content[0].text);
  assert.equal(used.name, 'deploy-verification');
  assert.ok(used.content.includes('Check docker ps'));

  const deactivateSkillTool = tools.find((t) => t.name === 'deactivate_skill')!;
  const deactivated = JSON.parse((await deactivateSkillTool.execute('call_deactivate_skill', { nameOrId: 'deploy-verification' })).content[0].text);
  assert.equal(deactivated.ok, true);
  assert.equal(deactivated.skill.active, false);
  s.put('workspaceTurns', { id: turn.id, status: 'completed' });
});

test('skill resources can be activated, deactivated via PATCH/POST and deleted via API', async () => {
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/resources',
    headers: { authorization: `Bearer ${ownerToken}` },
    payload: { name: 'ci-cleanup', kind: 'skill', content: 'echo "cleaning containers"' }
  });
  assert.equal(createRes.statusCode, 200);
  const skill = createRes.json();
  assert.equal(skill.name, 'ci-cleanup');
  assert.equal(skill.active, false);

  const activateRes = await app.inject({ method: 'POST', url: `/api/resources/${skill.id}/activate`, headers: { authorization: `Bearer ${ownerToken}` } });
  assert.equal(activateRes.statusCode, 200);
  assert.equal(activateRes.json().active, true);

  const patchRes = await app.inject({ method: 'PATCH', url: `/api/resources/${skill.id}`, headers: { authorization: `Bearer ${ownerToken}` }, payload: { active: false } });
  assert.equal(patchRes.statusCode, 200);
  assert.equal(patchRes.json().active, false);

  await app.inject({ method: 'POST', url: `/api/resources/${skill.id}/activate`, headers: { authorization: `Bearer ${ownerToken}` } });

  const postDeactivateRes = await app.inject({ method: 'POST', url: `/api/resources/${skill.id}/deactivate`, headers: { authorization: `Bearer ${ownerToken}` } });
  assert.equal(postDeactivateRes.statusCode, 200);
  assert.equal(postDeactivateRes.json().active, false);

  const deleteRes = await app.inject({ method: 'DELETE', url: `/api/resources/${skill.id}`, headers: { authorization: `Bearer ${ownerToken}` } });
  assert.equal(deleteRes.statusCode, 200);
  assert.equal(deleteRes.json().ok, true);
  assert.equal(s.get('resources', skill.id), undefined);
});

test('workspace session exposes token counts and supports manual compaction endpoint', async () => {
  const session = wsRuntime.createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { mode: 'host' });
  const snap0 = (await request('GET', `/api/workspace/sessions/${session.id}?after=0`, ownerToken)).json();
  assert.ok(snap0.tokens);
  assert.equal(typeof snap0.tokens.total, 'number');
  assert.ok(Array.isArray(snap0.compactions));

  const turn = wsRuntime.startTurn(owner.id, ownerDevice.id, session.id, {
    message: 'Hello assistant tokens',
    connectionId: connection.id,
    model: 'fixture',
    allowEdits: false,
    allowCommands: false
  });
  for (let n = 0; n < 500; n++) {
    if (!['queued', 'running'].includes(s.get('workspaceTurns', turn.id)?.status)) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(s.get('workspaceTurns', turn.id)?.status, 'completed');

  const snapAfter = (await request('GET', `/api/workspace/sessions/${session.id}?after=0`, ownerToken)).json();
  assert.ok(snapAfter.tokens);
  assert.ok(snapAfter.tokens.total >= 0);

  const compactRes = await request('POST', `/api/workspace/sessions/${session.id}/compact`, ownerToken, { instructions: 'Keep concise' });
  if (compactRes.statusCode === 200) {
    assert.equal(compactRes.json().ok, true);
  } else {
    assert.equal(compactRes.statusCode, 400);
    assert.ok(compactRes.json().error.includes('compact') || compactRes.json().error.includes('short'));
  }
});

test('deployment activation and rollback always require explicit approval even in YOLO', () => {
  const sess = wsRuntime.createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { mode: 'host', permissionMode: 'yolo' });
  for (const action of [{ kind: 'deploy', deploymentId: sess.id, sha: 'abc' }, { kind: 'rollback', selection: 'abc' }]) {
    const a = control.proposeAction(owner.id, 'Explicit deployment approval', action, { workspaceSessionId: sess.id });
    assert.equal(a.status, 'awaiting_approval');
    assert.equal(a.approvalMode, 'manual');
  }
});

test('real Pi metadata-only workflow publishes and verifies without repository, code job, build or deployment', async () => {
  const m = await import('../src/server/project-metadata.js');
  knowledgeProject = s.put('projects', { name: 'Knowledge only', description: 'Preserve description' });
  const initial = await m.createProjectMetadata(knowledgeProject.id, { name: knowledgeProject.name, description: knowledgeProject.description, knowledge: 'Before' });
  const seeded = await m.updateProjectMetadata(knowledgeProject.id, { files: { 'knowledge.md': 'Before', 'other.md': 'Preserve this' } }, initial.revision);
  const kinds = ['projects', 'repos', 'jobs', 'changes', 'changePipelines', 'releases', 'adminActions', 'selfAutomationRuns'];
  const before = Object.fromEntries(kinds.map((k) => [k, s.all(k)]));
  const { session, turn, events } = await chat('knowledge-only fixture: publish agreed knowledge, not code', knowledgeProject.id);
  const readback = await m.projectKnowledge(knowledgeProject);
  const state = await m.readProjectMetadata(knowledgeProject.id);
  assert.notEqual(readback.revision, seeded.revision);
  assert.equal(state.metadata.knowledge, publishedKnowledge);
  assert.equal(state.metadata.files?.['knowledge.md'], publishedKnowledge);
  assert.equal(state.metadata.files?.['other.md'], 'Preserve this');
  assert.equal(state.metadata.name, knowledgeProject.name);
  assert.equal(state.metadata.description, knowledgeProject.description);
  assert.equal((await m.projectMetadataHistory(knowledgeProject.id))[0].revision, readback.revision);
  for (const kind of kinds) assert.deepEqual(s.all(kind), before[kind], kind);
  assert.equal(s.all('audit').filter((a) => a.action === 'project.knowledge.update' && a.target === `${knowledgeProject.id}:knowledge.md`).length, 1);
  const calls = events.filter((e: any) => e.type === 'tool' && e.data?.turnId === turn.id).map((e: any) => e.data.name);
  assert.deepEqual(calls, ['project_knowledge', 'save_project_knowledge', 'project_knowledge', 'project_knowledge_history', 'project_knowledge_revision']);
  const wire = requests.at(-1);
  const prompt = JSON.stringify(wire.messages.filter((m: any) => m.role === 'system' || m.role === 'developer'));
  for (const rule of ['project_knowledge_history', 'project_knowledge_revision', 'Do NOT implement code changes directly', 'start_job']) {
    assert.ok(prompt.includes(rule), rule);
  }
  assert.ok(events.some((e: any) => e.type === 'result' && String(e.data?.text || '').includes(readback.revision)));
});

test('Workspace knowledge tools validate scope, revisions and live administrator/turn access', async () => {
  const m = await import('../src/server/project-metadata.js');
  const g = await import('../src/server/git.js');
  const user = s.put('users', { role: 'admin', name: 'Knowledge administrator' });
  const dev = s.put('devices', { userId: user.id });
  const proj = s.put('projects', { name: 'Guarded' });
  const sess = wsRuntime.createSession(user.id, dev.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { mode: 'host' });
  const turn = s.put('workspaceTurns', {
    sessionId: sess.id,
    projectId: s.GLOBAL_WORKSPACE_PROJECT_ID,
    authorId: user.id,
    deviceId: dev.id,
    connectionId: connection.id,
    model: 'fixture',
    allowEdits: false,
    allowCommands: false,
    status: 'running'
  });
  const tools = wsRuntime.workspaceTools(turn, undefined, new AbortController().signal);
  const invoke = async (name: string, args: any) => JSON.parse((await tools.find((t) => t.name === name)!.execute('knowledge', args)).content[0].text);
  for (const projectId of [undefined, '', '../invalid', 'missing-project', 23]) {
    await assert.rejects(() => invoke('project_knowledge', { projectId }));
  }
  const first = await invoke('project_knowledge', { projectId: proj.id });
  const args = { projectId: proj.id, path: 'knowledge.md', content: 'Agreed', revision: first.revision };
  for (const patch of [{ revision: undefined }, { revision: '' }, { revision: ' ' }, { revision: 1 }, { path: 42 }, { content: 42 }, { path: '../escape' }]) {
    await assert.rejects(() => invoke('save_project_knowledge', { ...args, ...patch }));
  }
  const saved = await invoke('save_project_knowledge', args);
  await assert.rejects(() => invoke('save_project_knowledge', { ...args, content: 'Stale' }), /changed/);
  assert.equal((await invoke('save_project_knowledge', { ...args, revision: saved.revision })).revision, saved.revision);
  const history = await m.projectMetadataHistory(proj.id);
  const auditCount = s.all('audit').length;
  for (const revoke of ['disabled', 'demoted', 'cancelled', 'deleted-project']) {
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((r) => (entered = r));
    const lock = g.locked(`project-metadata:${proj.id}`, async () => { entered(); await new Promise<void>((r) => (release = r)); });
    await held;
    const pending = invoke('save_project_knowledge', { ...args, revision: saved.revision, content: revoke });
    const rejected = assert.rejects(pending, /administrator|access denied|Workspace access revoked|Execution cancelled|Turn no longer running|Project not found/i);
    await new Promise((r) => setTimeout(r, 10));
    if (revoke === 'disabled') s.put('users', { id: user.id, disabled: true });
    if (revoke === 'demoted') s.put('users', { id: user.id, role: 'operator', projects: [proj.id] });
    if (revoke === 'cancelled') s.put('workspaceTurns', { id: turn.id, status: 'cancelled' });
    if (revoke === 'deleted-project') s.del('projects', proj.id);
    release();
    await lock;
    await rejected;
    s.put('users', { id: user.id, role: 'admin', disabled: false });
    s.put('workspaceTurns', { id: turn.id, status: 'running' });
    s.put('projects', proj);
    assert.deepEqual(await m.projectMetadataHistory(proj.id), history);
    assert.equal((await m.projectKnowledge(proj)).revision, saved.revision);
  }
  assert.equal(s.all('audit').length, auditCount);
  s.put('workspaceTurns', { id: turn.id, status: 'completed' });
});
