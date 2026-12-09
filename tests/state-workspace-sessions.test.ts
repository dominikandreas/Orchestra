import { test, beforeAll, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';

const { root: dir } = await createTempRoot('relay-state-ws-test-');

const store = await import('../src/server/store.js');
const { createApp } = await import('../src/server/app.js');

let app: any;
let adminToken: string;
let memberToken: string;
let projA: any;
let projB: any;

beforeAll(async () => {
  app = await createApp();
  await app.ready();

  const invAdmin = store.issueInvite(undefined, 'owner');
  adminToken = store.redeemInvite(invAdmin.token, 'Admin User').token;

  projA = store.put('projects', { name: 'Alpha', description: 'Alpha project' });
  projB = store.put('projects', { name: 'Beta', description: 'Beta project' });

  const invMember = store.issueInvite(undefined, 'operator', [projA.id]);
  memberToken = store.redeemInvite(invMember.token, 'Alpha Member').token;

  // Store a secret so we can verify redaction in workspaceSessions
  store.put('connections', {
    name: 'Secret Provider',
    provider: 'openai',
    ownerId: 'u-admin',
    status: 'connected',
    secret: store.encrypt({ key: 'sk-super-secret-token-99999' })
  });
});

afterAll(async () => {
  await app.close();
  await cleanupTempRoot(dir, store.db);
});

test('GET /api/state returns visibility-filtered, redacted, sorted workspaceSessions with pendingApprovalCount, lastActivity, and fresh ETag', async () => {
  const sAlphaOlder = store.put('workspaceSessions', {
    projectId: projA.id,
    title: 'Older Alpha chat with sk-super-secret-token-99999',
    agentName: 'Orchestra',
    mode: 'host',
    status: 'idle',
    pinned: false,
    archived: false,
    sessionFile: '/private/path/secret.jsonl',
    created: '2026-12-01T10:00:00.000Z',
    updated: '2026-12-01T10:00:00.000Z'
  });

  const sAlphaNewer = store.put('workspaceSessions', {
    projectId: projA.id,
    title: 'Active Alpha chat',
    agentName: 'Ada',
    mode: 'host',
    status: 'running',
    pinned: true,
    archived: false,
    sessionFile: '/private/path/active.jsonl',
    created: '2026-12-02T10:00:00.000Z',
    updated: '2026-12-02T10:00:00.000Z'
  });

  const sBeta = store.put('workspaceSessions', {
    projectId: projB.id,
    title: 'Secret Beta chat',
    agentName: 'Orchestra',
    mode: 'host',
    status: 'idle',
    created: '2026-12-03T10:00:00.000Z',
    updated: '2026-12-03T10:00:00.000Z'
  });

  const sGlobal = store.put('workspaceSessions', {
    projectId: store.GLOBAL_WORKSPACE_PROJECT_ID,
    title: 'Global Admin Maintenance',
    agentName: 'Orchestra',
    mode: 'host',
    status: 'idle',
    created: '2026-12-04T10:00:00.000Z',
    updated: '2026-12-04T10:00:00.000Z'
  });

  // Add one active pending approval, one expired pending approval, and one approved approval for sAlphaNewer
  store.put('workspaceApprovals', {
    sessionId: sAlphaNewer.id,
    projectId: projA.id,
    command: 'ls',
    cwd: '/tmp',
    status: 'pending',
    expires: Date.now() + 60_000
  });
  store.put('workspaceApprovals', {
    sessionId: sAlphaNewer.id,
    projectId: projA.id,
    command: 'pwd',
    cwd: '/tmp',
    status: 'pending',
    expires: Date.now() - 10_000
  });
  store.put('workspaceApprovals', {
    sessionId: sAlphaNewer.id,
    projectId: projA.id,
    command: 'echo ok',
    cwd: '/tmp',
    status: 'approved',
    expires: Date.now() + 60_000
  });

  // Add a newer turn to sAlphaOlder and backdate seeded timestamps cleanly so ordering is deterministic
  const tOlder = store.put('workspaceTurns', {
    sessionId: sAlphaOlder.id,
    projectId: projA.id,
    status: 'completed'
  });
  const setTs = (kind: string, id: string, created: string, updated: string) => {
    const row = store.get(kind, id)!;
    const patched = { ...row, created, updated };
    store.db.prepare("UPDATE records SET data = ? WHERE kind = ? AND id = ?").run(JSON.stringify(patched), kind, id);
  };
  setTs("workspaceSessions", sAlphaOlder.id, "2026-12-01T10:00:00.000Z", "2026-12-01T10:00:00.000Z");
  setTs("workspaceSessions", sAlphaNewer.id, "2026-12-02T10:00:00.000Z", "2026-12-02T10:00:00.000Z");
  setTs("workspaceSessions", sBeta.id, "2026-12-03T10:00:00.000Z", "2026-12-03T10:00:00.000Z");
  setTs("workspaceSessions", sGlobal.id, "2026-12-04T10:00:00.000Z", "2026-12-04T10:00:00.000Z");
  setTs("workspaceTurns", tOlder.id, "2026-12-05T10:00:00.000Z", "2026-12-05T12:00:00.000Z");

  // 1. Admin sees all projects + __global__ (both summary and full views)
  for (const url of ['/api/state?view=summary', '/api/state']) {
    const res = await app.inject({
      method: 'GET',
      url,
      headers: { authorization: `Bearer ${adminToken}` }
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.ok(Array.isArray(body.workspaceSessions), `Expected workspaceSessions on ${url}`);
    const ids = body.workspaceSessions.map((s: any) => s.id);
    assert.deepEqual(ids, [sAlphaOlder.id, sGlobal.id, sBeta.id, sAlphaNewer.id]);

    const older = body.workspaceSessions.find((s: any) => s.id === sAlphaOlder.id);
    assert.equal(older.sessionFile, undefined, 'Internal sessionFile must never leak');
    assert.ok(!older.title.includes('sk-super-secret-token-99999'), 'Secrets in title must be redacted');
    assert.equal(older.lastActivity, '2026-12-05T12:00:00.000Z');
    assert.equal(older.pendingApprovalCount, 0);

    const newer = body.workspaceSessions.find((s: any) => s.id === sAlphaNewer.id);
    assert.equal(newer.pendingApprovalCount, 1, 'Only active non-expired pending approvals count');
    assert.equal(newer.pinned, true);
  }

  // 2. Non-admin member of Alpha ONLY sees Alpha sessions (NO Beta, NO __global__)
  const memberRes = await app.inject({
    method: 'GET',
    url: '/api/state?view=summary',
    headers: { authorization: `Bearer ${memberToken}` }
  });
  assert.equal(memberRes.statusCode, 200);
  const memberBody = memberRes.json();
  const memberIds = memberBody.workspaceSessions.map((s: any) => s.id);
  assert.deepEqual(memberIds, [sAlphaOlder.id, sAlphaNewer.id]);
  assert.ok(!memberIds.includes(sBeta.id), 'Member must not see unauthorized project sessions');
  assert.ok(!memberIds.includes(sGlobal.id), 'Non-admin must never see __global__ sessions');

  // 3. ETag invalidates when a new workspace session event is written
  const initialEtag = memberRes.headers.etag;
  assert.ok(initialEtag);
  const cached304 = await app.inject({
    method: 'GET',
    url: '/api/state?view=summary',
    headers: { authorization: `Bearer ${memberToken}`, 'if-none-match': initialEtag }
  });
  assert.equal(cached304.statusCode, 304);

  // Append a new event directly to sAlphaNewer with a newer timestamp
  store.event(sAlphaNewer.id, 'text', { text: 'Fresh output' });
  const afterEvent = await app.inject({
    method: 'GET',
    url: '/api/state?view=summary',
    headers: { authorization: `Bearer ${memberToken}`, 'if-none-match': initialEtag }
  });
  assert.equal(afterEvent.statusCode, 200, 'ETag must change after new workspace session event');
  assert.notEqual(afterEvent.headers.etag, initialEtag);
  const refreshedIds = afterEvent.json().workspaceSessions.map((s: any) => s.id);
  assert.equal(refreshedIds[0], sAlphaNewer.id, 'Newest event timestamp promotes session to top');
});

test('workspace session summaries expose canonical scope/turn counts and cleanup removes empty change rows', async () => {
  const ws = await import('../src/server/workspace.js');
  const mig = await import('../src/server/data-migrations.js');
  const activity = await import('../src/web/activity.js');

  const proj = store.put('projects', { name: 'Cleanupville' });
  const chg = store.put('changes', { projectId: proj.id, title: 'Rewire the trellis', status: 'open' });

  const emptyChange = store.put('workspaceSessions', {
    projectId: proj.id, changeId: chg.id, conversationScope: 'change',
    title: 'Change conversation', agentName: 'Orchestra', mode: 'host', status: 'idle'
  });
  const pinnedEmpty = store.put('workspaceSessions', {
    projectId: proj.id, changeId: chg.id, conversationScope: 'change',
    title: 'Change conversation', agentName: 'Orchestra', mode: 'host', status: 'idle', pinned: true
  });
  const liveEmpty = store.put('workspaceSessions', {
    projectId: proj.id, changeId: chg.id, conversationScope: 'change',
    title: 'Change conversation', agentName: 'Orchestra', mode: 'host', status: 'running'
  });
  const withTurns = store.put('workspaceSessions', {
    projectId: proj.id, changeId: chg.id, conversationScope: 'change',
    title: 'Change conversation', agentName: 'Orchestra', mode: 'host', status: 'idle'
  });
  store.put('workspaceTurns', { sessionId: withTurns.id, projectId: proj.id, status: 'completed', message: 'hello' });
  const eventOnly = store.put('workspaceSessions', {
    projectId: proj.id, changeId: chg.id, conversationScope: 'change',
    title: 'Change conversation', agentName: 'Orchestra', mode: 'host', status: 'idle'
  });
  store.event(eventOnly.id, 'text', { text: 'streamed-delta' });
  const approvalGuarded = store.put('workspaceSessions', {
    projectId: proj.id, changeId: chg.id, conversationScope: 'change',
    title: 'Change conversation', agentName: 'Orchestra', mode: 'host', status: 'idle'
  });
  store.put('workspaceApprovals', { sessionId: approvalGuarded.id, projectId: proj.id, status: 'pending' });
  const plain = store.put('workspaceSessions', {
    projectId: proj.id, title: 'Ordinary chat', agentName: 'Ada', mode: 'host', status: 'idle'
  });

  // Summary enrichment: scope/changeId/turn counts flow to the sidebar payload.
  const { sessions } = ws.enrichWorkspaceSessions(store.all('workspaceSessions').filter((r: any) => r.projectId === proj.id));
  const byId = new Map(sessions.map((x: any) => [x.id, ws.summarizeWorkspaceSession(x)]));
  assert.equal(byId.get(emptyChange.id)!?.conversationScope, 'change');
  assert.equal(byId.get(emptyChange.id)!?.changeId, chg.id);
  assert.equal(byId.get(emptyChange.id)!?.turnCount, 0);
  assert.equal(byId.get(emptyChange.id)!?.hasTurns, false);
  assert.equal(byId.get(withTurns.id)!?.turnCount, 1);
  assert.equal(byId.get(withTurns.id)!?.hasTurns, true);
  assert.equal(byId.get(plain.id)!?.conversationScope, undefined);

  // Sidebar helper hides only the empty canonical change row.
  assert.equal(activity.isEmptyCanonicalChangeConversation(byId.get(emptyChange.id)!), true);
  assert.equal(activity.isEmptyCanonicalChangeConversation(byId.get(pinnedEmpty.id)!), false);
  assert.equal(activity.isEmptyCanonicalChangeConversation(byId.get(liveEmpty.id)!), false);
  assert.equal(activity.isEmptyCanonicalChangeConversation(byId.get(withTurns.id)!), false);
  assert.equal(activity.isEmptyCanonicalChangeConversation(byId.get(plain.id)!), false);

  // Event-only rows are hidden from CHATS (no turns/messages yet) but retained server-side.
  assert.equal(byId.get(eventOnly.id)!?.hasTurns, false);
  assert.equal(activity.isEmptyCanonicalChangeConversation(byId.get(eventOnly.id)!), true);
  // Rows with pending approvals are never hidden, even without turns.
  assert.ok((byId.get(approvalGuarded.id)!.pendingApprovalCount || 0) > 0);
  assert.equal(activity.isEmptyCanonicalChangeConversation(byId.get(approvalGuarded.id)!), false);

  // Migration removes only the truly empty row, retitles the dusty generic row with turns, keeps the rest.
  const result = mig.cleanupEmptyCanonicalChangeConversations();
  assert.equal(result.removed, 1);
  assert.equal(store.get('workspaceSessions', emptyChange.id), undefined);
  assert.ok(store.get('workspaceSessions', pinnedEmpty.id));
  assert.ok(store.get('workspaceSessions', liveEmpty.id));
  assert.ok(store.get('workspaceSessions', eventOnly.id), 'event-only sessions are retained');
  assert.ok(store.get('workspaceSessions', approvalGuarded.id), 'sessions with pending approvals are retained');
  assert.equal(store.get('workspaceSessions', withTurns.id)?.title, 'Rewire the trellis');
  assert.equal(store.get('workspaceSessions', plain.id)?.title, 'Ordinary chat');
});
