import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import http from 'node:http';

const dataRoot = await mkdtemp(join(tmpdir(), 'orchestra-admin-chat-approvals-'));
process.env.RELAY_DATA_DIR = dataRoot;

const s = await import('../src/server/store.js');
const { createApp } = await import('../src/server/app.js');
const {
  createSession,
  workspaceTools,
  shutdownWorkspace
} = await import('../src/server/workspace-runtime.js');
const { proposeAction, decideAction } = await import('../src/server/admin-control.js');

let app: any;
let owner: any;
let ownerDevice: any;
let ownerToken = '';
let mockConn: any;
let mockServer: http.Server;

before(async () => {
  const invite = s.issueInvite(undefined, 'owner');
  const redeemed = s.redeemInvite(invite.token, 'Owner Admin');
  owner = redeemed.user;
  ownerToken = redeemed.token;
  ownerDevice = s.all('devices').find((d: any) => d.userId === owner.id)!;

  mockServer = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const sendChunk = (delta: any, finish: any = null) =>
      res.write(`data: ${JSON.stringify({ id: 'adm-fixture', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'fixture', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    const last = parsed.messages.at(-1);
    if (last?.role === 'user' && JSON.stringify(last.content).includes('propose deploy')) {
      const target = s.all('releases').find((r: any) => r.sha === 'e'.repeat(40));
      assert.ok(target, 'Expected ready release in store');
      sendChunk({
        role: 'assistant',
        tool_calls: [{
          index: 0,
          id: 'call_deploy_1',
          type: 'function',
          function: {
            name: 'request_admin_action',
            arguments: JSON.stringify({
              reason: 'Activate verified test release',
              action: JSON.stringify({ kind: 'deploy', deploymentId: target.id, sha: target.sha }),
            }),
          },
        }],
      });
      sendChunk({}, 'tool_calls');
    } else {
      sendChunk({ role: 'assistant', content: 'Approval card submitted. Ready when you approve.' });
      sendChunk({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const port = (mockServer.address() as any).port;
  mockConn = s.put('connections', {
    name: 'Admin OpenAI Fixture',
    provider: 'admin-openai-fixture',
    ownerId: owner.id,
    status: 'connected',
    secret: s.encrypt({ type: 'api_key', key: 'admin-fixture-key' }),
    config: {
      name: 'Admin OpenAI Fixture',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], contextWindow: 32000, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    },
  });

  app = await createApp();
  await app.ready();
});

after(async () => {
  await shutdownWorkspace();
  await app?.close();
  await new Promise<void>((resolve) => mockServer?.close(() => resolve()));
  s.db.close();
  await rm(dataRoot, { recursive: true, force: true }).catch(() => {});
});

function api(url: string, method = 'GET', payload?: any, headers: Record<string, string> = {}) {
  return app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${ownerToken}`, ...headers },
    payload,
  });
}

test('request_admin_action validates releases, deduplicates pending deploys, and preserves direct proposeAction compatibility', async () => {
  const session = createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, {
    mode: 'host',
    permissionMode: 'manual'
  });
  const turn = s.put('workspaceTurns', {
    sessionId: session.id,
    projectId: s.GLOBAL_WORKSPACE_PROJECT_ID,
    authorId: owner.id,
    deviceId: ownerDevice.id,
    connectionId: mockConn.id,
    model: 'fixture',
    allowEdits: false,
    allowCommands: false,
    status: 'running'
  });
  const tools = workspaceTools(turn, undefined, new AbortController().signal);
  const requestTool = tools.find((t: any) => t.name === 'request_admin_action')!;
  const rollbackTool = tools.find((t: any) => t.name === 'request_rollback')!;

  const sha = 'b'.repeat(40);
  const notReady = s.put('releases', { sha, source: 'main', status: 'building', health: 'pending' });
  const ready = s.put('releases', { sha, source: 'main', status: 'ready', health: 'passed', verifiedAt: '2026-11-20T12:00:00.000Z', changeId: 'chg-1' });

  await assert.rejects(
    () => requestTool.execute('c1', { reason: 'Bad release', action: JSON.stringify({ kind: 'deploy', deploymentId: 'does-not-exist', sha }) }),
    /Release not found/
  );
  await assert.rejects(
    () => requestTool.execute('c2', { reason: 'Unready release', action: JSON.stringify({ kind: 'deploy', deploymentId: notReady.id, sha }) }),
    /not "ready"/
  );
  await assert.rejects(
    () => requestTool.execute('c3', { reason: 'Wrong sha', action: JSON.stringify({ kind: 'deploy', deploymentId: ready.id, sha: 'c'.repeat(40) }) }),
    /Release SHA does not match/
  );

  // Accepts both object and JSON string, and deduplicates pending identical deploy on same session
  const firstRes = await requestTool.execute('c4', {
    reason: 'Deploy ready release',
    action: { kind: 'deploy', deploymentId: ready.id, sha } as any,
  });
  const firstAction = JSON.parse(firstRes.content[0].text);
  assert.equal(firstAction.workspaceSessionId, session.id);
  assert.equal(firstAction.workspaceTurnId, turn.id);
  assert.equal(firstAction.status, 'awaiting_approval');

  const dupRes = await requestTool.execute('c5', {
    reason: 'Duplicate deploy ask',
    action: JSON.stringify({ kind: 'deploy', deploymentId: ready.id, sha }),
  });
  const dupAction = JSON.parse(dupRes.content[0].text);
  assert.equal(dupAction.id, firstAction.id);

  // Request rollback also binds workspaceSessionId & workspaceTurnId
  await writeFile(join(dataRoot, 'active-release.json'), JSON.stringify({ id: ready.id, sha: ready.sha }));
  const rollbackRes = await rollbackTool.execute('c6', { reason: 'Rollback check' });
  const rbAction = JSON.parse(rollbackRes.content[0].text);
  assert.equal(rbAction.workspaceTurnId, turn.id);
  assert.equal(rbAction.workspaceSessionId, session.id);
  assert.equal(rbAction.status, 'awaiting_approval');

  // Direct proposeAction without releases table row remains backwards-compatible
  const legacyDeploy = proposeAction(owner.id, 'Legacy test deploy', { kind: 'deploy', deploymentId: randomUUID(), sha });
  assert.equal(legacyDeploy.status, 'awaiting_approval');

  s.put('workspaceTurns', { id: turn.id, status: 'completed' });
});

test('GET /api/workspace/sessions/:id includes enriched actions and invalidates ETag on action or linked release changes', async () => {
  const sha = 'd'.repeat(40);
  const rel = s.put('releases', { sha, source: 'main', status: 'ready', health: 'passed', verifiedAt: '2026-11-20T12:30:00.000Z' });
  const session = createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { mode: 'host' });
  const turn = s.put('workspaceTurns', {
    sessionId: session.id,
    projectId: s.GLOBAL_WORKSPACE_PROJECT_ID,
    authorId: owner.id,
    deviceId: ownerDevice.id,
    status: 'completed'
  });

  const initialRes = await api(`/api/workspace/sessions/${session.id}?after=0`);
  assert.equal(initialRes.statusCode, 200);
  assert.deepEqual(initialRes.json().actions, []);
  const etag0 = initialRes.headers.etag as string;
  assert.ok(etag0);

  // POST /api/workspace/actions accepts optional workspaceSessionId
  const createRes = await api('/api/workspace/actions', 'POST', {
    reason: 'Run diagnostic host check',
    action: { kind: 'host', command: 'uptime', cwd: '/tmp' },
    workspaceSessionId: session.id,
    projectId: s.GLOBAL_WORKSPACE_PROJECT_ID,
  });
  assert.equal(createRes.statusCode, 200);
  const hostAction = createRes.json();
  assert.equal(hostAction.workspaceSessionId, session.id);

  const deployAction = proposeAction(owner.id, 'Deploy SHA dddd', { kind: 'deploy', deploymentId: rel.id, sha }, {
    workspaceSessionId: session.id,
    workspaceTurnId: turn.id,
    projectId: s.GLOBAL_WORKSPACE_PROJECT_ID
  });

  const notModifiedCheck0 = await api(`/api/workspace/sessions/${session.id}?after=0`, 'GET', undefined, { 'if-none-match': etag0 });
  assert.equal(notModifiedCheck0.statusCode, 200, 'Adding session actions must bust ETag');
  const body1 = notModifiedCheck0.json();
  assert.equal(body1.actions.length, 2);
  const deploySummary = body1.actions.find((a: any) => a.id === deployAction.id);
  assert.equal(deploySummary.workspaceTurnId, turn.id);
  assert.equal(deploySummary.releaseSummary.id, rel.id);
  assert.equal(deploySummary.releaseSummary.health, 'passed');
  const etag1 = notModifiedCheck0.headers.etag as string;
  assert.notEqual(etag1, etag0);

  // Unchanged fetch hits 304
  const cachedRes = await api(`/api/workspace/sessions/${session.id}?after=0`, 'GET', undefined, { 'if-none-match': etag1 });
  assert.equal(cachedRes.statusCode, 304);

  // Updating linked release busts ETag
  s.put('releases', { id: rel.id, health: 'failed' });
  const afterRelUpdate = await api(`/api/workspace/sessions/${session.id}?after=0`, 'GET', undefined, { 'if-none-match': etag1 });
  assert.equal(afterRelUpdate.statusCode, 200);
  s.put('releases', { id: rel.id, status: 'superseded' });
  const afterRelStatusUpdate = await api(`/api/workspace/sessions/${session.id}?after=0`, 'GET', undefined, { 'if-none-match': afterRelUpdate.headers.etag as string });
  assert.equal(afterRelStatusUpdate.statusCode, 200);
  assert.equal(afterRelStatusUpdate.json().actions.find((a: any) => a.id === deployAction.id).releaseSummary.status, 'superseded');

  // Deciding an action updates status and busts ETag
  await decideAction(deployAction.id, 'reject', owner.id);
  const afterDecision = await api(`/api/workspace/sessions/${session.id}?after=0`, 'GET', undefined, { 'if-none-match': afterRelStatusUpdate.headers.etag as string });
  assert.equal(afterDecision.statusCode, 200);
  assert.equal(afterDecision.json().actions.find((a: any) => a.id === deployAction.id).status, 'rejected');
});

test('turn run binds workspaceTurnId onto tool-created deploy approval and session SSE emits session_update for adminActions', async () => {
  const sha = 'e'.repeat(40);
  const rel = s.put('releases', { sha, source: 'main', status: 'ready', health: 'passed', verifiedAt: '2026-11-20T13:00:00.000Z' });
  const session = createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { mode: 'host' });
  const otherSession = createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { mode: 'host' });

  // Start real HTTP listener on ephemeral localhost port for SSE check
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const ac = new AbortController();
  const sseRes = await fetch(`${address}/api/workspace/sessions/${session.id}/stream?after=0`, {
    headers: { authorization: `Bearer ${ownerToken}` },
    signal: ac.signal,
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  let sseText = '';
  const readUntil = async (predicate: (text: string) => boolean, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(sseText)) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for SSE match. Buffer:\n${sseText}`);
      const { value, done } = await reader.read();
      if (done) break;
      sseText += decoder.decode(value, { stream: true });
    }
  };

  try {
    await readUntil((t) => t.includes('event: ready'));

    // Action on another session must NOT notify this session
    proposeAction(owner.id, 'Other session action', { kind: 'host', command: 'echo other', cwd: '/tmp' }, { workspaceSessionId: otherSession.id });
    // Start a real turn that calls request_admin_action(kind=deploy)
    const turnRes = await api(`/api/workspace/sessions/${session.id}/messages`, 'POST', {
      message: 'Please propose deploy now',
      connectionId: mockConn.id,
      model: 'fixture',
      thinkingLevel: 'off',
      allowEdits: false,
      allowCommands: false,
    });
    assert.equal(turnRes.statusCode, 200);
    const turn = turnRes.json();

    await readUntil((t) => t.includes('event: session_update') && t.includes(rel.id) && t.includes('awaiting_approval'));
    assert.equal(sseText.includes(otherSession.id), false);

    // Wait for turn completion
    for (let i = 0; i < 200; i++) {
      const current = s.get('workspaceTurns', turn.id);
      if (current && !['queued', 'running'].includes(current.status)) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const snap = (await api(`/api/workspace/sessions/${session.id}?after=0`)).json();
    const linked = snap.actions.find((a: any) => a.workspaceTurnId === turn.id);
    assert.ok(linked, 'Expected tool-proposed deploy action linked to workspaceTurnId');
    assert.equal(linked.action.deploymentId, rel.id);
    assert.equal(linked.status, 'awaiting_approval');
  } finally {
    ac.abort();
    await reader.cancel().catch(() => {});
  }
});
