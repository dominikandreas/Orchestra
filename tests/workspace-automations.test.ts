import { afterAll, test } from 'bun:test';
import assert from 'node:assert/strict';
import { cleanupTempRoot, createTempRoot } from './helpers/temp-dir.js';
const { root } = await createTempRoot('workspace-automations-');
const s = await import('../src/server/store.js');
const { createApp } = await import('../src/server/app.js');
const { workspaceTools } = await import('../src/server/workspace-runtime.js');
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
function request(token: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) {
  return app.inject({ method, url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
}
const { registerPumpTrigger } = await import('../src/server/workspace-turn-state.js');
registerPumpTrigger(() => {}); // inspect real queued turns without calling a model
const { wakeWorkspace, ensureObserverSession } = await import('../src/server/jobs/workspace-automation.js');
const { scanAutomation, watchAutomationLifecycle } = await import('../src/server/jobs/automation.js');
const path = '/api/workflows';
const connection = s.put('connections', { ownerId: owner.user.id, status: 'connected', provider: 'openai' });
const base = { projectId: project.id, targetType: 'workspace_session', name: 'Scout' };
async function create(extra = {}) {
  const r = await request(owner.token, 'POST', path, { ...base, connectionId: connection.id, model: 'fake', ...extra });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
}

test('workspace CRUD, admin-only global, scope and repo compatibility', async () => {
  const global = { ...base, projectId: '__global__' };
  for (const body of [global, { ...base, projectId: other.id }])
    assert.equal((await request(operator.token, 'POST', path, body)).statusCode, 403);
  assert.equal((await request(owner.token, 'POST', path, { ...global, autonomyTier: 'auto_changes' })).statusCode, 400);
  const w = await create(global);
  assert.equal(w.autonomyTier, 'propose');
  assert.equal(w.capabilityProfile, 'observer');
  assert.equal(w.onlyWhenActive, true);
  assert.equal(ensureObserverSession(w).projectId, '__global__');
  const url = `${path}/${w.id}`;
  for (const op of ['/session', '/run'])
    assert.equal((await request(operator.token, 'POST', url + op, {})).statusCode, 403);
  assert.equal((await request(operator.token, 'PATCH', url, { enabled: false })).statusCode, 403);
  assert.equal((await request(operator.token, 'DELETE', url)).statusCode, 403);
  assert.equal((await request(owner.token, 'PATCH', url, { enabled: false })).json().enabled, false);
  assert.equal((await request(owner.token, 'DELETE', url)).statusCode, 200);
  assert.ok(!s.get('workflows', w.id));
  assert.equal((await request(operator.token, 'POST', path, base)).statusCode, 200);
  const repo = s.put('repos', { projectId: project.id });
  const legacy = await request(operator.token, 'POST', path, { repoId: repo.id, name: 'old', trigger: 'schedule' });
  assert.equal(legacy.json().targetType, 'repo_job');
  assert.equal(legacy.json().repoId, repo.id);
});

test('zero-turn idle tick, scoped watermark, manual wake and busy session reuse', async () => {
  const w = await create({ trigger: 'schedule' });
  const url = `${path}/${w.id}`;
  s.put('jobs', { projectId: other.id, status: 'completed' });
  s.put('jobs', { projectId: project.id, status: 'running' });
  assert.deepEqual(wakeWorkspace(w, 'schedule'), { skipped: 'idle' });
  assert.ok(s.get('workflows', w.id)?.lastSkippedAt);
  assert.equal(s.all('workspaceTurns').length, 0);
  const session = (await request(owner.token, 'POST', url + '/session', {})).json().workspaceSessionId;
  assert.equal(s.get('workspaceSessions', session)?.conversationScope, 'observer');
  const job = s.put('jobs', { projectId: project.id, status: 'completed' });
  const run = wakeWorkspace(w, 'schedule');
  assert.ok('turnId' in run);
  assert.equal(run.workspaceSessionId, session);
  assert.equal(s.get('workflows', w.id)?.lastActivityWatermark, job.updated);
  assert.match(s.get('workspaceTurns', run.turnId!)?.message, new RegExp(job.id));
  assert.deepEqual(wakeWorkspace(w, 'manual'), { skipped: 'busy' });
  s.put('workspaceTurns', { id: run.turnId, status: 'completed' });
  assert.deepEqual(wakeWorkspace(w, 'schedule'), { skipped: 'idle' });
  const manual = await request(owner.token, 'POST', url + '/run', {});
  assert.equal(manual.json().workspaceSessionId, session);
  s.put('workspaceTurns', { id: manual.json().turnId, status: 'completed' });
});

test('committed lifecycle events, threshold, regression and cooldown', async () => {
  const stop = watchAutomationLifecycle();
  try {
    for (const [trigger, kind, status] of [
      ['change_merged', 'changes', 'merged'],
      ['pipeline_settled', 'changePipelines', 'ready'],
      ['pipeline_repair_threshold', 'changePipelines', 'running'],
      ['job_blocked', 'jobs', 'blocked'],
      ['check_regression', 'checks', 'failed']
    ]) {
      const w = await create({ trigger, cooldownMinutes: 30 });
      const data = { projectId: project.id, repoId: 'repo', changeId: 'change', status };
      if (kind === 'checks') s.put(kind, { ...data, status: 'passed' });
      if (trigger === 'pipeline_repair_threshold') {
        s.put(kind, { ...data, repairCycles: 1 });
        await Promise.resolve();
        assert.ok(!s.get('workflows', w.id)?.lastRunAt);
      }
      s.put(kind, { ...data, repairCycles: 2 });
      await Promise.resolve();
      const sid = s.get('workflows', w.id)?.workspaceSessionId;
      const turns = () => s.all('workspaceTurns').filter((t) => t.sessionId === sid);
      assert.equal(turns().length, 1, trigger);
      s.put('workspaceTurns', { id: turns()[0].id, status: 'completed' });
      if (kind === 'checks') s.put(kind, { ...data, status: 'passed' });
      s.put(kind, { ...data, repairCycles: 2 });
      await Promise.resolve();
      assert.equal(turns().length, 1);
      assert.equal(s.get('workflows', w.id)?.lastSkipReason, 'cooldown', trigger);
    }
  } finally {
    stop();
  }
});

test('real tool surface enforces staged, safe, bounded prepare and hard boundaries', async () => {
  const git = await import('../src/server/git.js');
  const source = `${root}/source`;
  await git.createLocalRepository(source, 'Calendar');
  const repo = await git.importRepository(source, 'Calendar', project.id, 'main');
  const w = await create({ capabilityProfile: 'orchestrator' });
  const session = ensureObserverSession(w);
  const turn = s.put('workspaceTurns', {
    sessionId: session.id,
    projectId: project.id,
    authorId: owner.user.id,
    deviceId: device.id,
    connectionId: connection.id,
    model: 'fake',
    status: 'running',
    allowEdits: true,
    allowCommands: true
  });
  const tools = workspaceTools(turn, undefined, new AbortController().signal);
  for (const name of [
    'plan_change',
    'merge_change',
    'deploy_app',
    'request_deploy_approval',
    'update_repo_settings',
    'bash',
    'create_skill',
    'save_project_knowledge'
  ])
    assert.ok(!tools.some((t) => t.name === name), name);
  const run = async (name: string, args: object) =>
    JSON.parse((await tools.find((t) => t.name === name)!.execute('id', args)).content[0].text);
  let seq = 0;
  const propose = async (action: object, extra = {}) =>
    run('propose_finding', {
      title: 'Fix',
      summary: 'Fix tests',
      fingerprint: `f-${seq++}`,
      severity: 'medium',
      confidence: 'high',
      evidence: { files: ['tests.ts'] },
      category: 'test_health',
      repoId: repo.id,
      action,
      ...extra
    });
  const skill = { type: 'create_skill', name: 'Review', content: 'Check tests', activate: true };
  const plan = { type: 'plan_change' };
  assert.equal((await propose(skill)).finding.status, 'open');
  assert.equal(s.all('resources').length, 0);
  await assert.rejects(
    run('update_memory', { path: 'MEMORY.md', revision: 'x', content: 'no' }),
    /Private agent memory/
  );
  s.put('workflows', { id: w.id, autonomyTier: 'auto_safe' });
  const draft = (await propose(skill)).finding;
  assert.equal(s.get('resources', draft.execution.appliedSkillId)?.active, false);
  await run('update_finding', { id: draft.id, status: 'resolved', note: 'Verified inactive' });
  const knowledge = (await propose({ type: 'update_knowledge', mode: 'append', content: 'More notes' })).finding;
  assert.equal(
    knowledge.execution.appliedKnowledgeRevision,
    (await git.projectKnowledge(project, { path: 'knowledge.md' })).revision
  );
  assert.equal((await propose(plan)).finding.status, 'open');
  s.put('workflows', { id: w.id, autonomyTier: 'auto_changes' });
  assert.equal((await propose({ type: 'update_repo_settings', settings: { name: 'bad' } })).finding.status, 'open');
  assert.equal((await propose(plan, { confidence: 'low' })).finding.status, 'open');
  assert.equal((await propose(plan, { evidence: {} })).finding.status, 'open');
  const active = s.put('jobs', { projectId: project.id, repoId: repo.id, status: 'running' });
  assert.match((await propose(plan)).deferred, /busy/);
  s.put('jobs', { id: active.id, status: 'completed' });
  s.put('workflows', { id: w.id, quietHours: '00:00-00:00' });
  assert.match((await propose(plan)).deferred, /quiet hours/);
  s.put('workflows', { id: w.id, quietHours: null });
  const result = await propose(plan);
  assert.equal(result.finding.status, 'accepted', JSON.stringify(result));
  const change = result.finding.execution.spawnedChangeId;
  assert.equal(s.get('changes', change)?.observerAutomationId, w.id);
  assert.equal(s.get('changePipelines', change)?.settings.autonomy, 'prepare');
  assert.match((await propose(plan)).deferred, /limit/);
  s.put('workflows', { id: w.id, maxOpenAutoChanges: 2 });
  assert.match((await propose(plan)).deferred, /busy/); // running pipeline
  s.put('workflows', { id: w.id, requireIdleRepo: false });
  assert.equal((await propose(plan)).finding.status, 'accepted');
  assert.match((await propose(plan)).deferred, /limit/);
  assert.ok(s.all('audit').some((a) => a.action === 'observer.plan_change'));
});

test('agent default, scheduled unconditional tick, live device and permission revalidation', async () => {
  const identity = await request(operator.token, 'POST', '/api/agents', {
    name: 'Triage',
    instructions: 'Inspect recent failures',
    capabilityProfile: 'steward',
    projectId: project.id
  });
  const conn = s.put('connections', { ownerId: operator.user.id, status: 'connected', provider: 'openai' });
  const response = await request(operator.token, 'POST', path, {
    ...base,
    connectionId: conn.id,
    model: 'fake',
    agentId: identity.json().id,
    trigger: 'schedule',
    onlyWhenActive: false
  });
  const w = response.json();
  assert.equal(w.capabilityProfile, 'steward');
  const session = ensureObserverSession(w);
  assert.equal(session.agentId, identity.json().id);
  assert.equal(session.capabilityProfile, 'steward');
  const replacement = s.put('devices', { userId: operator.user.id, hash: 'replacement' });
  s.del('devices', w.deviceId);
  s.put('workflows', { id: w.id, nextRun: 0, lastActivityWatermark: '9999-12-31T23:59:59.999Z' });
  await scanAutomation();
  const turn = s.all('workspaceTurns').find((t) => t.sessionId === session.id)!;
  assert.equal(turn.deviceId, replacement.id);
  assert.ok(s.get('workflows', w.id)?.nextRun > Date.now());
  s.put('workspaceTurns', { id: turn.id, status: 'completed' });
  s.put('users', { id: operator.user.id, projects: [] });
  assert.throws(() => wakeWorkspace(w, 'manual'), /revoked/);
});
