import { afterAll, test } from 'bun:test';
import assert from 'node:assert/strict';
import { cleanupTempRoot, createTempRoot } from './helpers/temp-dir.js';
const { root } = await createTempRoot('findings-');
const s = await import('../src/server/store.js');
const { createApp } = await import('../src/server/app.js');
const { createSession, workspaceTools } = await import('../src/server/workspace-runtime.js');
const { MAX_CHANGE_DESCRIPTION_CHARS } = await import('../src/shared/constants.js');
const app = await createApp();
afterAll(async () => {
  await app.close();
  await cleanupTempRoot(root, s.db);
});
const project = s.put('projects', { name: 'Allowed' });
const other = s.put('projects', { name: 'Out of scope' });
const owner = s.redeemInvite(s.issueInvite(undefined, 'owner').token, 'Owner');
const operator = s.redeemInvite(s.issueInvite(undefined, 'operator', [project.id]).token, 'Operator');
const device = s.all('devices').find((d) => d.userId === owner.user.id)!;
const tokens = '/api/mcp/tokens';
function request(token: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) {
  return app.inject({ method, url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
}
async function issue(capabilityProfile = 'observer', author = owner, scope = project.id) {
  const res = await request(author.token, 'POST', tokens, { label: 'Client', scope, capabilityProfile });
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
}
const rpc = (token: string, method = 'ping', params = {}) =>
  request(token, 'POST', '/api/mcp', { jsonrpc: '2.0', id: 1, method, params });
async function call(token: string, name: string, args = {}) {
  return (await rpc(token, 'tools/call', { name, arguments: args })).json();
}

const path = '/api/findings';
const proposal = {
  fingerprint: 'flaky',
  category: 'test_health',
  severity: 'high',
  title: 'Fix tests',
  summary: 'Retry',
  action: { type: 'note' }
};
async function create(extra: object = {}) {
  const res = await request(owner.token, 'POST', path, { ...proposal, projectId: project.id, ...extra });
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
}

test('persistent redacted evidence, feedback suppression, explicit reopen and scope isolation', async () => {
  const { token } = await issue();
  const { finding: f } = await create({ title: token, sessionId: 'session', action: { type: 'note', content: token } });
  const url = `${path}/${f.id}`;
  const second = await create({ summary: 'New', evidence: { metrics: { [token]: token }, files: ['src/test.ts'] } });
  assert.equal(second.deduplicated, true);
  assert.equal(second.finding.id, f.id);
  assert.equal(second.finding.occurrenceCount, 2);
  assert.equal(second.finding.summary, 'New');
  assert.ok(second.finding.lastSeenAt);
  const stored = s.get('findings', f.id)!;
  assert.ok(!JSON.stringify(stored).includes(token));
  assert.equal(stored.title, '[REDACTED]');
  const query = await request(
    operator.token,
    'GET',
    path + '?status=open&category=test_health&severity=high&sessionId=session&limit=1'
  );
  assert.equal(query.json().counts.open, 1);
  assert.deepEqual(query.json().items[0], stored);
  assert.equal(
    (await request(operator.token, 'PATCH', url, { title: 'Edited', status: 'dismissed', note: `No ${token}` }))
      .statusCode,
    200
  );
  const suppressed = await create();
  assert.equal(suppressed.existingStatus, 'dismissed');
  assert.equal(suppressed.feedback.note, 'No [REDACTED]');
  assert.equal((await create({ override: true })).finding.title, 'Edited');
  await request(owner.token, 'PATCH', url, {
    status: 'snoozed',
    snoozedUntil: new Date(Date.now() + 60000).toISOString()
  });
  assert.equal((await create()).existingStatus, 'snoozed');
  s.put('findings', { id: f.id, feedback: { snoozedUntil: new Date(0).toISOString() } });
  assert.equal((await create()).finding.status, 'open');
  for (const projectId of [other.id, '__global__']) {
    const foreign = (await create({ projectId })).finding;
    assert.notEqual(foreign.id, f.id);
    assert.equal((await request(operator.token, 'POST', path, { ...proposal, projectId })).statusCode, 403);
    assert.equal((await request(operator.token, 'GET', `${path}?projectId=${projectId}`)).statusCode, 403);
    assert.equal(
      (await request(operator.token, 'PATCH', `${path}/${foreign.id}`, { status: 'resolved' })).statusCode,
      403
    );
    assert.equal((await request(operator.token, 'POST', `${path}/${foreign.id}/apply`, {})).statusCode, 403);
    assert.ok(!(await request(operator.token, 'GET', path)).body.includes(foreign.id));
  }
  for (const event of ['dismiss', 'update', 'snooze'])
    assert.ok(s.all('audit').some((a) => a.action === `finding.${event}` && a.target === f.id));
});

test('observer findings via workspace and HTTP; no execution, live membership and project boundaries', async () => {
  const agent = (
    await request(owner.token, 'POST', '/api/agents', {
      name: 'Scout',
      instructions: 'Inspect',
      projectId: project.id,
      capabilityProfile: 'observer'
    })
  ).json();
  const conn = s.put('connections', { provider: 'agy', ownerId: owner.user.id, status: 'connected' });
  const selection = { connectionId: conn.id, model: 'gemini-3.8-flash-low' };
  const session = createSession(owner.user.id, device.id, project.id, { agentId: agent.id, ...selection });
  const turn = s.put('workspaceTurns', {
    sessionId: session.id,
    projectId: project.id,
    authorId: owner.user.id,
    deviceId: device.id,
    ...selection,
    status: 'running'
  });
  const tools = workspaceTools(turn, undefined, new AbortController().signal);
  const run = async (name: string, args: object) =>
    JSON.parse((await tools.find((t) => t.name === name)!.execute('id', args)).content[0].text);
  const { finding } = await run('propose_finding', { ...proposal, fingerprint: 'internal' });
  assert.equal(finding.sessionId, session.id);
  assert.equal((await run('list_findings', { sessionId: session.id })).items[0].id, finding.id);
  assert.equal((await run('update_finding', { id: finding.id, summary: 'Updated' })).summary, 'Updated');
  await assert.rejects(run('list_findings', { projectId: other.id }));
  assert.ok(!tools.some((t) => ['apply_finding', 'merge_change', 'update_repo_settings'].includes(t.name)));
  const { token } = await issue('observer', operator);
  const invoke = async (name: string, args: object) => {
    const result = await call(token, name, args);
    assert.ok(!result.error && !result.result.isError, JSON.stringify(result));
    return JSON.parse(result.result.content[0].text);
  };
  const external = (await invoke('propose_finding', { ...proposal, fingerprint: 'external' })).finding;
  assert.ok((await invoke('list_findings', {})).items.some((f: { id: string }) => f.id === external.id));
  assert.equal((await invoke('update_finding', { id: external.id, status: 'resolved' })).status, 'resolved');
  const foreign = (await create({ projectId: other.id, fingerprint: 'protected' })).finding;
  assert.ok((await call(token, 'update_finding', { id: foreign.id, status: 'dismissed' })).result.isError);
  s.put('users', { id: operator.user.id, projects: [] });
  try {
    assert.equal((await rpc(token, 'tools/call', { name: 'list_findings' })).statusCode, 403);
  } finally {
    s.put('users', { id: operator.user.id, projects: [project.id] });
  }
});

test('one-click services, audit, admin settings gate, stale edits and duplicate execution', async () => {
  const git = await import('../src/server/git.js');
  const source = `${root}/source`;
  await git.createLocalRepository(source, 'Calendar');
  const repo = await git.importRepository(source, 'Calendar', project.id, 'main');
  async function apply(action: { type: string; [key: string]: unknown }) {
    const f = (await create({ action, repoId: repo.id, fingerprint: action.type })).finding;
    const url = `${path}/${f.id}/apply`;
    const settings = action.type === 'update_repo_settings';
    if (settings) assert.equal((await request(operator.token, 'POST', url, {})).statusCode, 403);
    const token = settings ? owner.token : operator.token;
    assert.equal((await request(token, 'POST', url, { expectedUpdated: 'old' })).statusCode, 409);
    const responses = await Promise.all([1, 2].map(() => request(token, 'POST', url, { title: 'Override' })));
    assert.deepEqual(responses.map((r) => r.statusCode).sort(), [200, 409], responses.map((r) => r.body).join());
    const saved = s.get('findings', f.id)!;
    assert.equal(saved.status, 'accepted');
    assert.ok(saved.execution.appliedAt);
    assert.equal(s.all('audit').filter((a) => a.action === 'finding.apply' && a.target === f.id).length, 1);
    return saved.execution;
  }
  const plan = await apply({ type: 'plan_change' });
  assert.equal(s.get('changes', plan.spawnedChangeId)?.title, 'Override');
  assert.ok(s.get('changePipelines', plan.spawnedChangeId));
  const knowledge = await apply({ type: 'update_knowledge', mode: 'append', content: 'More notes' });
  const file = await git.projectKnowledge(project, { path: 'knowledge.md' });
  assert.equal(file.revision, knowledge.appliedKnowledgeRevision);
  assert.ok(file.content.endsWith('More notes'));
  await apply({ type: 'update_knowledge', mode: 'replace', content: 'Fresh' });
  assert.equal((await git.projectKnowledge(project, { path: 'knowledge.md' })).content, 'Fresh');
  const skill = await apply({ type: 'create_skill', name: 'Review', content: 'Check tests', activate: false });
  assert.equal(s.get('resources', skill.appliedSkillId)?.active, false);
  await apply({ type: 'update_repo_settings', settings: { testCommand: 'bun test' } });
  assert.equal(s.get('repos', repo.id)?.testCommand, 'bun test');
});

test('plan_change findings accept descriptions up to MAX_CHANGE_DESCRIPTION_CHARS while keeping summary capped at 10000', async () => {
  const maxDesc = 'F_START-' + 'd'.repeat(MAX_CHANGE_DESCRIPTION_CHARS - 14) + '-F_END';
  assert.equal(maxDesc.length, MAX_CHANGE_DESCRIPTION_CHARS);

  const okDesc = await request(owner.token, 'POST', path, {
    ...proposal,
    projectId: project.id,
    fingerprint: 'plan-change-max-desc',
    action: { type: 'plan_change', description: maxDesc }
  });
  assert.equal(okDesc.statusCode, 200, okDesc.body);
  assert.equal(okDesc.json().finding.action.description, maxDesc);

  const tooLongDesc = await request(owner.token, 'POST', path, {
    ...proposal,
    projectId: project.id,
    fingerprint: 'plan-change-over-desc',
    action: { type: 'plan_change', description: 'd'.repeat(MAX_CHANGE_DESCRIPTION_CHARS + 1) }
  });
  assert.equal(tooLongDesc.statusCode, 400);

  const okSummary = await request(owner.token, 'POST', path, {
    ...proposal,
    projectId: project.id,
    fingerprint: 'summary-at-limit',
    summary: 's'.repeat(10000)
  });
  assert.equal(okSummary.statusCode, 200, okSummary.body);

  const tooLongSummary = await request(owner.token, 'POST', path, {
    ...proposal,
    projectId: project.id,
    fingerprint: 'summary-over-limit',
    summary: 's'.repeat(10001)
  });
  assert.equal(tooLongSummary.statusCode, 400);
});
