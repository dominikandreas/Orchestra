import { test, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';

const dir = await mkdtemp(join(tmpdir(), 'orchestra-pipeline-'));
process.env.RELAY_DATA_DIR = dir;
process.env.ORCHESTRA_DATA_DIR = dir;
const store = await import('../src/server/store.js');
const pipeline = await import('../src/server/change-pipeline.js');
const workspaceData = await import('../src/server/workspace-data.js');
const { MAX_JOB_PROMPT_CHARS, MAX_PIPELINE_PROMPT_CHARS } = await import('../src/shared/constants.js');
afterAll(async () => { store.db.close(); await rm(dir, { recursive: true, force: true }); });

function fixture(autonomy = 'prepare') {
  const project = store.put('projects', { name: 'Pipeline' });
  const user = store.put('users', { role: 'member', projects: [project.id] });
  const repo = store.put('repos', { projectId: project.id, autonomy, testCommand: 'npm test' });
  const change = store.put('changes', { repoId: repo.id, projectId: project.id, title: 'Feature', source: 'feature/existing', target: 'main', sourceSha: 'source', targetSha: 'target', status: 'open', conflict: false });
  const calls: any[] = [];
  const dependencies = {
    enqueue(input: any, actor: any) {
      calls.push(input);
      return store.put('jobs', { ...input, authorId: actor.id, status: input.kind === 'implement' && autonomy === 'approve' ? 'awaiting_approval' : 'queued' });
    },
    cancel(id: string) { store.put('jobs', { id, status: 'cancelled' }); },
  };
  const state = () => pipeline.getChangePipeline(change.id)!;
  const tick = () => pipeline.advanceChangePipelines(dependencies);
  const job = () => store.get('jobs', state().currentJobId)!;
  const complete = (extra: any = {}) => {
    store.put('jobs', { id: job().id, status: 'completed', result: `${state().stage} artifact`, sourceSha: 'source', targetSha: 'target', ...extra });
    tick();
  };
  const review = (verdict = 'approved') => {
    store.put('reviews', { jobId: job().id, changeId: change.id, sourceSha: 'source', targetSha: 'target', verdict, body: 'Findings' });
    complete();
  };
  const check = (status = 'passed') => {
    store.put('checks', { jobId: job().id, changeId: change.id, sourceSha: 'source', targetSha: 'target', status, log: 'test output' });
    complete({ status: status === 'failed' ? 'failed' : 'completed' });
  };
  const start = (settings: any = {}) => { pipeline.startChangePipeline(change.id, settings, user); tick(); };
  return { user, repo, change, dependencies, calls, state, tick, job, complete, review, check, start };
}

test('design/research are read-only, artifacts flow forward, existing source reused, ready never merges', () => {
  const f = fixture();
  f.start({ mode: 'fixed', connectionId: 'provider', model: 'model', thinkingLevel: 'high', autonomy: 'auto' });
  assert.equal(f.job().kind, 'review');
  assert.equal(f.job().changeId, undefined);
  assert.equal(f.job().targetBranch, f.change.source);
  assert.match(f.job().prompt, /do not edit files/i);
  f.complete();
  assert.equal(f.state().stage, 'research');
  assert.equal(f.job().kind, 'review');
  assert.equal(f.job().changeId, undefined);
  assert.match(f.job().prompt, /design artifact/);
  f.complete();
  assert.equal(f.state().stage, 'implement');
  assert.equal(f.job().changeId, f.change.id);
  assert.equal(f.job().sourceBranch, f.change.source);
  assert.equal(f.job().autonomy, 'auto');
  assert.equal(f.job().connectionId, 'provider');
  assert.equal(f.job().thinkingLevel, 'high');
  assert.equal(f.job().pipelineId, f.change.id);
  assert.match(f.job().prompt, /research artifact/);
  f.complete(); f.review(); f.check();
  assert.equal(f.state().status, 'ready');
  assert.equal(f.state().evidence.length, 5);
  assert.equal(f.state().evidence[3].reviews[0].verdict, 'approved');
  assert.equal(f.state().evidence[4].checks[0].status, 'passed');
  assert.equal(store.get('changes', f.change.id)!.status, 'open');
  f.tick(); assert.equal(f.calls.length, 5);
});

test('ready evidence becomes paused after either revision changes and pipeline tasks share the change conversation', () => {
  const f=fixture();f.start({ mode: 'fixed' });
  const threadId=f.job().projectThreadId;
  assert.equal(threadId, workspaceData.canonicalConversationId(f.change.projectId, f.change.id));
  assert.equal(store.get('workspaceSessions',threadId), undefined);
  assert.equal(f.job().workspaceSessionId,threadId);
  f.complete();assert.equal(f.job().projectThreadId,threadId);
  f.complete();f.complete();f.review();f.check();
  assert.equal(f.state().status,'ready');
  store.put('changes',{id:f.change.id,targetSha:'new-target'});f.tick();
  assert.equal(f.state().status,'paused');assert.match(f.state().reason,/revisions changed/);
  assert.equal(f.calls.length,5);
});

test('rejecting review and failing tests trigger at most three address/review/test cycles', () => {
  const f = fixture(); f.start({ mode: 'fixed' }); f.complete(); f.complete(); f.complete();
  f.review('changes_requested'); f.check();
  for (let cycle = 1; cycle <= 3; cycle++) {
    assert.equal(f.state().stage, 'address');
    assert.equal(f.state().repairCycles, cycle);
    assert.equal(f.job().sourceBranch, f.change.source);
    assert.match(f.job().prompt, /Findings/);
    f.complete(); f.review(); f.check('failed');
  }
  assert.equal(f.state().status, 'blocked');
  assert.match(f.state().reason, /3 repair cycles/);
  assert.equal(f.calls.length, 14);
  f.tick(); assert.equal(f.calls.length, 14);
});

test('maxRepairCycles 0 blocks repair instead of allowing three cycles', () => {
  const f = fixture(); f.start({ mode: 'fixed', maxRepairCycles: 0 }); f.complete(); f.complete(); f.complete();
  f.review('changes_requested'); f.check();
  assert.equal(f.state().status, 'blocked');
  assert.match(f.state().reason, /0 repair cycles/);
  assert.equal(f.state().repairCycles, 0);
});

test('successful repair reaches ready only after fresh review and tests', () => {
  const f = fixture(); f.start({ mode: 'fixed' }); f.complete(); f.complete(); f.complete();
  f.review(); f.check('failed');
  f.complete(); f.review(); f.check();
  assert.equal(f.state().status, 'ready');
  assert.equal(f.state().repairCycles, 1);
});

test('polling persisted pointers is idempotent across queue waits and restart-style calls', () => {
  const f = fixture('approve'); f.start({ mode: 'fixed' });
  const firstId = f.state().currentJobId;
  for (let i = 0; i < 5; i++) pipeline.advanceChangePipelines(f.dependencies);
  assert.equal(f.state().currentJobId, firstId);
  assert.equal(f.calls.length, 1);
  f.complete(); f.complete();
  assert.equal(f.job().status, 'awaiting_approval');
  f.tick(); f.tick(); assert.equal(f.calls.length, 3);
  store.put('jobs', { id: f.job().id, status: 'interrupted' });
  f.tick(); assert.equal(f.state().status, 'paused');
  f.tick(); assert.equal(f.calls.length, 3);
  assert.equal(f.state().evidence.length, 3);
});

test('blocked/cancelled/interrupted tasks pause, and actual conflicts do not dispatch repair', () => {
  for (const status of ['blocked', 'cancelled', 'interrupted']) {
    const f = fixture(); f.start({ mode: 'fixed' });
    store.put('jobs', { id: f.job().id, status });
    f.tick(); assert.equal(f.state().status, 'paused');
    assert.match(f.state().reason, new RegExp(status));
    assert.equal(f.calls.length, 1);
  }
  const f = fixture(); f.start({ mode: 'fixed' });
  store.put('changes', { id: f.change.id, conflict: true });
  f.tick(); assert.equal(f.state().status, 'paused');
  assert.match(f.state().reason, /Actual merge conflict/);
  assert.equal(f.calls.length, 1);
});

test('tests not configured, not run, missing review and stale evidence cannot be ready', () => {
  for (const mode of ['unconfigured', 'not_run', 'missing', 'stale', 'drift']) {
    const f = fixture(); f.start({ mode: 'fixed' }); f.complete(); f.complete(); f.complete();
    if (mode === 'missing') {
      f.complete(); assert.equal(f.state().status, 'paused'); continue;
    }
    f.review();
    if (mode === 'unconfigured') store.put('repos', { id: f.repo.id, testCommand: '' });
    if (mode === 'drift') store.put('changes', { id: f.change.id, targetSha: 'new-target' });
    if (mode === 'stale') {
      store.put('checks', { jobId: f.job().id, changeId: f.change.id, sourceSha: 'old', targetSha: 'target', status: 'passed' });
      f.complete();
    } else f.check(mode === 'not_run' ? 'not_run' : 'passed');
    assert.ok(['blocked', 'paused'].includes(f.state().status), mode);
    assert.notEqual(f.state().status, 'ready');
  }
});

test('enqueue failure rolls back its job and pointer atomically', () => {
  const f = fixture(); pipeline.startChangePipeline(f.change.id, {}, f.user);
  let id = '';
  pipeline.advanceChangePipelines({ enqueue(input: any) {
    id = store.put('jobs', { ...input, status: 'queued' }).id;
    throw Error('simulated dispatch failure');
  } });
  assert.equal(store.get('jobs', id), undefined);
  assert.equal(f.state().currentJobId, null);
  assert.equal(f.state().status, 'blocked');
});

test('start validates access and settings and caps auto jobs without changing repository policies', () => {
  const f = fixture();
  const viewer = store.put('users', { role: 'viewer', projects: [f.repo.projectId] });
  assert.throws(() => pipeline.startChangePipeline(f.change.id, {}, viewer), /access denied/);
  assert.throws(() => pipeline.startChangePipeline(f.change.id, { thinkingLevel: 'unbounded' }, f.user));
  assert.throws(() => pipeline.startChangePipeline(f.change.id, { maxRepairCycles: 100 }, f.user));
  const auto = fixture('auto');
  auto.start({ autonomy: 'auto' });
  assert.equal(auto.job().autonomy, 'auto');
  assert.equal(store.get('repos', auto.repo.id)!.autonomy, 'auto');
  pipeline.stopChangePipeline(auto.change.id, auto.user, auto.dependencies);
  f.start(); assert.throws(() => f.start(), /already exists/);
  store.put('users', { id: f.user.id, disabled: true });
  f.tick(); assert.equal(f.state().status, 'paused');
});

test('real enqueue keeps repository approval gates without running agents', async () => {
  const f = fixture('approve');
  pipeline.startChangePipeline(f.change.id, { autonomy: 'auto' }, f.user);
  // Isolate implementation dispatch: actual enqueue caps the requested autonomy to the
  // repository's approve policy, independently of the injectable test queue.
  store.put('changePipelines', { id: f.change.id, stage: 'implement' });
  const { enqueue } = await import('../src/server/jobs.js');
  pipeline.advanceChangePipelines({ enqueue });
  assert.equal(f.job().status, 'awaiting_approval');
  assert.equal(f.job().autonomy, 'approve');
  assert.equal(f.job().sourceBranch, f.change.source);
  assert.equal(store.get('repos', f.repo.id)!.autonomy, 'approve');
  pipeline.stopChangePipeline(f.change.id, f.user, f.dependencies);
});

test('routes expose persistent pipeline, enforce write access, and stop cancels without further dispatch', async () => {
  const f = fixture();
  const app = Fastify();
  app.setErrorHandler((error: any, _req, reply) => reply.code(error.statusCode || 400).send({ error: error.message }));
  app.addHook('preHandler', async (req: any) => { req.user = req.headers['x-viewer'] ? { ...f.user, role: 'viewer' } : f.user; });
  pipeline.registerChangePipelineRoutes(app, f.dependencies);
  try {
    const url = `/api/changes/${f.change.id}/pipeline`;
    assert.equal((await app.inject({ method: 'POST', url, payload: {}, headers: { 'x-viewer': 'yes' } })).statusCode, 403);
    const created = await app.inject({ method: 'POST', url, payload: { model: 'test' } });
    assert.equal(created.statusCode, 200);
    // Omitted mode/initialStage resolves to adaptive research (the UI omission contract).
    assert.equal(created.json().mode, 'adaptive');
    assert.equal(created.json().stage, 'research');
    f.tick();
    const id = f.job().id;
    const read = await app.inject({ method: 'GET', url, headers: { 'x-viewer': 'yes' } });
    assert.equal(read.json().pipeline.currentJobId, id);
    const stopped = await app.inject({ method: 'POST', url: `${url}/stop` });
    assert.equal(stopped.json().status, 'stopped');
    assert.equal(store.get('jobs', id)!.status, 'cancelled');
    f.tick(); assert.equal(f.calls.length, 1);
    assert.equal((await app.inject({ method: 'POST', url: `${url}/stop` })).json().status, 'stopped');
    const restarted = await app.inject({ method: 'POST', url, payload: { mode: 'fixed' } });
    assert.equal(restarted.statusCode, 200);
    assert.equal(restarted.json().mode, 'fixed');
    assert.equal(restarted.json().stage, 'design');
  } finally { await app.close(); }
});


test('adaptive decisions require reasons, cannot skip revision gates, and schedule once',()=>{
 const f=fixture();f.start({mode:'adaptive',initialStage:'implement'});f.complete({pipelineDecision:{stage:'done',reason:'Implementation complete'}});
 assert.equal(f.state().stage,'test');const id=f.job().id;f.tick();assert.equal(f.job().id,id);
 f.check();assert.equal(f.state().status,'blocked');
});
test('missing agent decision blocks instead of inventing a sequence',()=>{const f=fixture();f.start({mode:'adaptive'});f.complete();assert.equal(f.state().status,'blocked');assert.equal(f.calls.length,1);});
test('explicit incomplete stage model settings are rejected',()=>{const f=fixture();assert.throws(()=>f.start({mode:'adaptive',stages:{research:{model:'missing'}}}));assert.throws(()=>f.start({stages:{research:{connectionId:'missing'}}}));});
test('planning cannot declare existing code changes complete without gates',()=>{const f=fixture();f.start({mode:'adaptive'});f.complete({pipelineDecision:{stage:'done',reason:'Looks fine'}});assert.equal(f.state().status,'blocked');});
test('adaptive independent review and test decisions reach ready only with current evidence',()=>{
 const f=fixture();f.start({mode:'adaptive',initialStage:'implement'});f.complete({pipelineDecision:{stage:'review',reason:'Independent review needed'}});
 store.put('reviews',{jobId:f.job().id,changeId:f.change.id,sourceSha:'source',targetSha:'target',verdict:'approved'});f.complete({pipelineDecision:{stage:'test',reason:'Need test evidence'}});
 store.put('checks',{jobId:f.job().id,changeId:f.change.id,sourceSha:'source',targetSha:'target',status:'passed'});f.complete({pipelineDecision:{stage:'done',reason:'Current tests and independent review passed'}});
 assert.equal(f.state().status,'ready');assert.equal(f.state().decisions.length,3);f.tick();assert.equal(f.calls.length,3);
});

test('resumeChangePipeline extends maxStages when stage budget was exhausted', () => {
  const f = fixture();
  f.start({ mode: 'adaptive', initialStage: 'implement', maxStages: 2 });
  f.complete({ pipelineDecision: { stage: 'review', reason: 'Review needed' } });
  store.put('reviews', { jobId: f.job().id, changeId: f.change.id, sourceSha: 'source', targetSha: 'target', verdict: 'changes_requested', body: 'Fix it' });
  f.complete({ pipelineDecision: { stage: 'address', reason: 'Need fixes' } });
  assert.equal(f.state().status, 'blocked');
  assert.equal(f.state().stageCount, 2);

  const resumed = pipeline.resumeChangePipeline(f.change.id, { stage: 'address', prompt: 'Continue fixing' }, f.user);
  assert.equal(resumed.status, 'running');
  assert.ok((resumed.settings?.maxStages || 0) > 2);
  f.tick();
  assert.equal(f.state().status, 'running');
  assert.equal(f.state().stage, 'address');
  assert.ok(f.job().id);
});

test('resumeChangePipeline to address extends maxRepairCycles in both fixed and adaptive modes', () => {
  // Fixed mode
  const fixed = fixture();
  fixed.start({ mode: 'fixed' });
  store.put('changePipelines', { id: fixed.change.id, status: 'blocked', stage: 'test', currentJobId: null, repairCycles: 3, maxRepairCycles: 3, reason: 'Maximum of 3 repair cycles exhausted' });
  const resumedFixed = pipeline.resumeChangePipeline(fixed.change.id, { stage: 'address', prompt: 'One more repair' }, fixed.user);
  assert.ok((resumedFixed.maxRepairCycles || 0) > 3);
  fixed.tick();
  fixed.complete(); // address -> review
  assert.equal(fixed.state().stage, 'review');
  fixed.review('approved'); // review -> test
  assert.equal(fixed.state().stage, 'test');
  fixed.check('failed'); // repairCycles 3 -> 4 (allowed because maxRepairCycles was extended)
  assert.equal(fixed.state().status, 'running');
  assert.equal(fixed.state().stage, 'address');

  // Adaptive mode
  const adaptive = fixture();
  adaptive.start({ mode: 'adaptive', initialStage: 'review' });
  store.put('reviews', { jobId: adaptive.job().id, changeId: adaptive.change.id, sourceSha: 'source', targetSha: 'target', verdict: 'changes_requested', body: 'Fix' });
  store.put('changePipelines', { id: adaptive.change.id, repairCycles: 3, maxRepairCycles: 3 });
  adaptive.complete({ pipelineDecision: { stage: 'address', reason: 'Need address' } });
  assert.equal(adaptive.state().status, 'blocked');
  const resumedAdaptive = pipeline.resumeChangePipeline(adaptive.change.id, { stage: 'address' }, adaptive.user);
  assert.ok((resumedAdaptive.maxRepairCycles || 0) > 3);
  adaptive.tick();
  assert.equal(adaptive.state().status, 'running');
  assert.equal(adaptive.state().stage, 'address');
  adaptive.complete({ pipelineDecision: { stage: 'test', reason: 'Run tests' } });
  assert.equal(adaptive.state().stage, 'test');
});

test('pipeline dispatch references the canonical conversation without creating an empty CHATS row', () => {
  const f = fixture();
  f.start({ connectionId: 'provider', model: 'model', thinkingLevel: 'high', autonomy: 'auto' });
  const expected = workspaceData.canonicalConversationId(f.change.projectId, f.change.id);
  // No workspaceSessions row is created by start/dispatch: nothing empty lands in CHATS.
  assert.equal(store.get('workspaceSessions', expected), undefined);
  // Pipeline lineage still points at the deterministic canonical id for lazy creation on first message.
  assert.equal(f.job().projectThreadId, expected);
  assert.equal(f.job().workspaceSessionId, expected);
});

function testStage() {
  const f = fixture();
  f.start({ mode: 'adaptive', initialStage: 'test' });
  assert.equal(f.state().stage, 'test');
  return f;
}
const noteCount = (prompt: string, note: string) => prompt.split(`Coordinator note for this stage: ${note}`).length - 1;

test('test-agent note is delivered once to review on pass and cleared afterwards', () => {
  const f = testStage();
  store.put('checks', { jobId: f.job().id, changeId: f.change.id, sourceSha: 'source', targetSha: 'target', status: 'passed', log: 'ok' });
  f.complete({ pipelineDecision: { stage: 'review', reason: 'Tests passed', prompt: 'Focus on handoff' } });
  assert.equal(f.state().stage, 'review');
  assert.equal(noteCount(f.job().prompt, 'Focus on handoff'), 1);
  assert.equal(f.state().nextPrompt, null);
  store.put('reviews', { jobId: f.job().id, changeId: f.change.id, sourceSha: 'source', targetSha: 'target', verdict: 'approved', body: 'ok' });
  f.complete({ pipelineDecision: { stage: 'test', reason: 'Again' } });
  assert.equal(f.state().stage, 'test');
  assert.ok(!f.job().prompt.includes('Focus on handoff'));
});

test('test-agent note reaches address on failure, is capped at 4000 chars, and absent without prompt', () => {
  const f = testStage();
  store.put('checks', { jobId: f.job().id, changeId: f.change.id, sourceSha: 'source', targetSha: 'target', status: 'failed', log: 'bad' });
  f.complete({ status: 'failed', pipelineDecision: { stage: 'address', reason: 'Tests failed', prompt: 'x'.repeat(5000) } });
  assert.equal(f.state().stage, 'address');
  assert.ok(f.job().prompt.includes(`note for this stage: ${'x'.repeat(4000)}\n`));
  const g = testStage();
  store.put('checks', { jobId: g.job().id, changeId: g.change.id, sourceSha: 'source', targetSha: 'target', status: 'passed', log: 'ok' });
  g.complete({ pipelineDecision: { stage: 'review', reason: 'Passed' } });
  assert.ok(!g.job().prompt.includes('Coordinator note'));
});

test('test-agent note is not left behind after stop or invalid decisions', () => {
  const f = testStage();
  store.put('checks', { jobId: f.job().id, changeId: f.change.id, sourceSha: 'source', targetSha: 'target', status: 'passed', log: 'ok' });
  f.complete({ pipelineDecision: { stage: 'stop', reason: 'Hand back', prompt: 'stale?' } });
  assert.equal(f.state().status, 'paused');
  assert.ok(!f.state().nextPrompt);
  const g = testStage();
  store.put('checks', { jobId: g.job().id, changeId: g.change.id, sourceSha: 'source', targetSha: 'target', status: 'passed', log: 'ok' });
  g.complete({ pipelineDecision: { stage: 'review', reason: ' ', prompt: 'stale?' } });
  assert.equal(g.state().status, 'blocked');
  assert.ok(!g.state().nextPrompt);
});

test('startChangePipeline and resumeChangePipeline accept raised limits, reject +1, keep full nextPrompt and cap decision reason at 2000 chars', () => {
  const f = fixture();
  assert.throws(() => pipeline.startChangePipeline(f.change.id, { prompt: 'p'.repeat(MAX_PIPELINE_PROMPT_CHARS + 1) }, f.user));

  const maxStartPrompt = 'P_START-' + 'p'.repeat(MAX_PIPELINE_PROMPT_CHARS - 14) + '-P_END';
  assert.equal(maxStartPrompt.length, MAX_PIPELINE_PROMPT_CHARS);
  const started = pipeline.startChangePipeline(f.change.id, { mode: 'adaptive', initialStage: 'implement', prompt: maxStartPrompt }, f.user);
  assert.equal(started.settings.prompt, maxStartPrompt);

  store.put('changePipelines', { id: f.change.id, status: 'paused', currentJobId: null });
  assert.throws(() => pipeline.resumeChangePipeline(f.change.id, { stage: 'implement', prompt: 'n'.repeat(MAX_JOB_PROMPT_CHARS + 1) }, f.user));

  const maxResumePrompt = 'R_START-' + 'n'.repeat(MAX_JOB_PROMPT_CHARS - 14) + '-R_END';
  assert.equal(maxResumePrompt.length, MAX_JOB_PROMPT_CHARS);
  const resumed = pipeline.resumeChangePipeline(f.change.id, { stage: 'implement', prompt: maxResumePrompt }, f.user);
  assert.equal(resumed.nextPrompt, maxResumePrompt);
  const decision = resumed.decisions.at(-1);
  assert.equal(decision.reason.length, 2000);
  assert.equal(decision.reason, maxResumePrompt.slice(0, 2000));

  f.tick();
  assert.ok(f.job().prompt.includes(`Coordinator note for this stage: ${maxResumePrompt}`));

  store.put('changePipelines', { id: f.change.id, status: 'paused', currentJobId: null });
  const resumedDefault = pipeline.resumeChangePipeline(f.change.id, { stage: 'review' }, f.user);
  assert.equal(resumedDefault.nextPrompt, null);
  assert.equal(resumedDefault.decisions.at(-1).reason, 'Resumed manually');
});
