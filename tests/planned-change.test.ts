import { test, afterAll, afterEach } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';

const dir = await mkdtemp(join(tmpdir(), 'orchestra-planned-'));
process.env.RELAY_DATA_DIR = dir;
process.env.ORCHESTRA_DATA_DIR = dir;
const store = await import('../src/server/store.js');
const git = await import('../src/server/git.js');
const planner = await import('../src/server/planned-change.js');
const pipelines = await import('../src/server/change-pipeline.js');
const metadata = await import('../src/server/project-metadata.js');
const { MAX_CHANGE_DESCRIPTION_CHARS, MAX_PIPELINE_PROMPT_CHARS } = await import('../src/shared/constants.js');
afterEach(() => { for (const p of store.all('changePipelines')) store.del('changePipelines', p.id); });
afterAll(async () => { store.db.close(); await rm(dir, { recursive: true, force: true }); });

async function fixture(autonomy = 'prepare') {
  const project = store.put('projects', { name: 'Calendar', description: 'Scheduling for teams' });
  const user = store.put('users', { role: 'member', projects: [project.id] });
  const path = join(dir, `source-${project.id}`);
  await git.createLocalRepository(path, 'Calendar');
  const repo = await git.importRepository(path, 'Calendar', project.id, 'main');
  store.put('repos', { id: repo.id, autonomy, requireReview: true });
  const input = { repoId: repo.id, title: 'Add calendar reminders', description: 'Notify participants before meetings.' };
  const plan = (extra: any = {}) => planner.planProjectChange(project.id, { ...input, ...extra }, user);
  return { project, user, repo, path, input, plan };
}

async function snapshot(repo: any) {
  return { rows: store.all('changes'), threads: store.all('workspaceSessions'), pipelines: store.all('changePipelines'), jobs: store.all('jobs'), branches: await git.branchDetails(repo) };
}

test('plans without code changes: unique meaningful source, pinned empty diff, saved request and canonical conversation', async () => {
  const f = await fixture();
  const before = await git.revision(f.repo, 'main');
  const c = await f.plan();
  assert.match(c.source, /^relay\/add-calendar-reminders-[0-9a-f-]{36}$/);
  assert.equal(c.target, 'main');
  assert.equal(c.sourceSha, before);
  assert.equal(c.targetSha, before);
  assert.equal(await git.revision(f.repo, c.source), before);
  assert.equal(await git.diffChange(c), '');
  assert.equal(c.description, f.input.description);
  assert.equal(c.status, 'open');
  assert.equal(c.threadId, store.hash(JSON.stringify(['project-conversation', f.project.id, c.id])));
  // Lazy creation: planning (or pipeline dispatch) must not add an empty CHATS row.
  assert.equal(store.get('workspaceSessions', c.threadId), undefined);
  assert.ok(c.pipeline);
  // Omitted mode/initialStage defaults to adaptive research on every entry point.
  assert.equal(c.pipeline.mode, 'adaptive');
  assert.equal(c.pipeline.stage, 'research');
  assert.equal(c.pipeline.currentJobId, null);
  assert.equal(store.all('jobs').length, 0);
  const second = await f.plan({ startPipeline: false });
  assert.notEqual(second.source, c.source);
  assert.equal(second.pipeline, null);
  assert.equal(store.get('changePipelines', second.id), undefined);
  assert.equal(await git.revision(f.repo, 'main'), before);
});

test('existing non-base target is used, not main or an arbitrary revision expression', async () => {
  const f = await fixture();
  await git.git(f.path, 'checkout', '-b', 'release');
  await writeFile(join(f.path, 'release.txt'), 'release');
  await git.git(f.path, 'add', '.');
  await git.git(f.path, 'commit', '-m', 'Release baseline');
  const releaseSha = await git.git(f.path, 'rev-parse', 'HEAD');
  await git.git(f.repo.path, 'fetch', 'origin', 'release:release');
  const c = await f.plan({ target: 'release', startPipeline: false });
  assert.equal(c.target, 'release');
  assert.equal(c.sourceSha, releaseSha);
  assert.equal(c.targetSha, releaseSha);
  assert.equal(await git.diffChange(c), '');
});

test('polling queues read-only design first with metadata and requested model; approval policy is retained', async () => {
  const f = await fixture('approve');
  await metadata.createProjectMetadata(f.project.id, { name: 'Calendar', description: 'Accessible scheduling', knowledge: 'All reminders must respect user timezones.' });
  const c = await f.plan({ connectionId: 'later-provider', model: 'selected-model', thinkingLevel: 'high', mode: 'fixed' });
  const calls: any[] = [];
  const dependencies = { enqueue(input: any, actor: any) {
    calls.push(input);
    return store.put('jobs', { ...input, authorId: actor.id, status: input.autonomy === 'approve' && input.kind === 'implement' ? 'awaiting_approval' : 'queued' });
  } };
  const tick = () => pipelines.advanceChangePipelines(dependencies);
  const state = () => store.get('changePipelines', c.id)!;
  tick(); tick();
  assert.equal(calls.length, 1);
  const design = calls[0];
  assert.equal(design.kind, 'review');
  assert.equal(design.changeId, undefined);
  assert.equal(design.sourceBranch, c.source);
  assert.equal(design.targetBranch, c.source);
  assert.equal(design.connectionId, 'later-provider');
  assert.equal(design.model, 'selected-model');
  assert.equal(design.thinkingLevel, 'high');
  assert.equal(design.autonomy, 'approve');
  assert.match(design.prompt, /Design the requested change/);
  assert.match(design.prompt, /do not edit files/i);
  assert.match(design.prompt, /Notify participants/);
  assert.match(design.prompt, /respect user timezones/);
  assert.equal(store.get('jobs', state().currentJobId)!.projectThreadId, c.threadId);
  for (const artifact of ['Design artifact', 'Research artifact']) {
    store.put('jobs', { id: state().currentJobId, status: 'completed', result: artifact });
    tick();
  }
  assert.equal(state().stage, 'implement');
  assert.equal(store.get('jobs', state().currentJobId)!.status, 'awaiting_approval');
  assert.equal(calls[2].sourceBranch, c.source);
  assert.equal(store.get('changes', c.id)!.status, 'open');
  assert.equal(await git.revision(f.repo, c.target), c.targetSha);
});

test('no provider is required at creation; the real queue may be blocked later without deleting the plan', async () => {
  const f = await fixture('auto');
  const c = await f.plan();
  assert.ok(c.pipeline);
  assert.equal(c.pipeline.settings.autonomy, 'prepare');
  const { enqueue } = await import('../src/server/jobs.js');
  pipelines.advanceChangePipelines({ enqueue });
  const p = store.get('changePipelines', c.id)!;
  assert.equal(store.get('jobs', p.currentJobId)!.status, 'blocked');
  pipelines.advanceChangePipelines({ enqueue });
  assert.equal(store.get('changePipelines', c.id)!.status, 'paused');
  assert.equal(store.get('changes', c.id)!.status, 'open');
  assert.equal(await git.revision(f.repo, c.source), c.sourceSha);
  assert.equal(store.get('repos', f.repo.id)!.autonomy, 'auto');
});

test('invalid input and targets do not mutate records or branches', async () => {
  const f = await fixture();
  const before = await snapshot(f.repo);
  for (const extra of [
    { title: '' }, { title: '   ' }, { description: 'x'.repeat(MAX_CHANGE_DESCRIPTION_CHARS + 1) },
    { thinkingLevel: 'unlimited' }, { startPipeline: 'false' }, { source: 'existing' },
    { target: 'missing' }, { target: 'main~0' }, { target: '--all' }, { target: 'main..bad' },
    { connectionId: '' }, { model: '' }, { autonomy: 'sideways' }, { maxStages: 1 }, { maxStages: 41 }, { maxRepairCycles: 41 }, { baseChangeId: '' },
    { target: 'main', baseChangeId: 'some-id' }, { baseChangeId: 'a', stackOnto: 'b' },
  ]) {
    await assert.rejects(f.plan(extra));
    assert.deepEqual(await snapshot(f.repo), before);
  }
});

test('project scope, ready repository and fresh persisted user permissions are required', async () => {
  const f = await fixture();
  const other = await fixture();
  const before = await snapshot(f.repo);
  await assert.rejects(f.plan({ repoId: other.repo.id }), /belong to project/);
  for (const status of ['importing', 'error']) {
    store.put('repos', { id: f.repo.id, status });
    await assert.rejects(f.plan(), /not ready/);
  }
  store.put('repos', { id: f.repo.id, status: 'ready' });
  for (const patch of [{ role: 'viewer' }, { role: 'member', disabled: true }, { disabled: false, projects: [] }]) {
    store.put('users', { id: f.user.id, ...patch });
    // The original caller object still claims membership and operation rights.
    await assert.rejects(f.plan(), /access denied/);
  }
  store.del('users', f.user.id);
  await assert.rejects(f.plan(), /access denied/);
  assert.deepEqual(await snapshot(f.repo), before);
});

test('pipeline persistence failure rolls back the created CR, conversation and branch', async () => {
  const f = await fixture();
  const before = await snapshot(f.repo);
  store.db.exec(`CREATE TEMP TRIGGER reject_planned_pipeline BEFORE INSERT ON records WHEN NEW.kind = 'changePipelines' BEGIN SELECT RAISE(ABORT, 'simulated pipeline failure'); END;`);
  try { await assert.rejects(f.plan(), /simulated pipeline failure/); }
  finally { store.db.exec('DROP TRIGGER reject_planned_pipeline'); }
  assert.deepEqual(await snapshot(f.repo), before);
});

test('POST route accepts a plan and uses authenticated user with fresh permissions', async () => {
  const f = await fixture();
  const app = Fastify();
  app.setErrorHandler((error: any, _req, reply) => reply.code(400).send({ error: error.message }));
  app.addHook('preHandler', async (req: any) => { req.user = f.user; });
  planner.registerPlannedChangeRoutes(app);
  try {
    const url = `/api/projects/${f.project.id}/changes`;
    const response = await app.inject({ method: 'POST', url, payload: { ...f.input, startPipeline: false } });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().description, f.input.description);
    assert.equal(response.json().pipeline, null);
    store.put('users', { id: f.user.id, role: 'viewer' });
    const before = await snapshot(f.repo);
    assert.equal((await app.inject({ method: 'POST', url, payload: f.input })).statusCode, 400);
    assert.deepEqual(await snapshot(f.repo), before);
  } finally { await app.close(); }
});

test('stacking, limits, autonomy and per-stage models flow into the pipeline', async () => {
  const f = await fixture();
  const parent = await f.plan({ startPipeline: false });
  const child = await f.plan({
    startPipeline: true,
    baseChangeId: parent.id,
    mode: 'fixed',
    initialStage: 'implement',
    autonomy: 'auto',
    maxStages: 7,
    maxRepairCycles: 5,
    stages: { implement: { thinkingLevel: 'high' } },
  });
  assert.equal(child.target, parent.source);
  const p = store.get('changePipelines', child.id)!;
  assert.equal(p.stage, 'implement');
  assert.equal(p.mode, 'fixed');
  assert.equal(p.settings.autonomy, 'auto');
  assert.equal(p.settings.maxStages, 7);
  assert.equal(p.maxRepairCycles, 5);
  assert.deepEqual(p.settings.stages, { implement: { thinkingLevel: 'high' } });
  const stacked = await f.plan({ stackOnto: parent.id, startPipeline: false });
  assert.equal(stacked.target, parent.source);
  store.put('changes', { id: parent.id, status: 'closed' });
  await assert.rejects(f.plan({ baseChangeId: parent.id, startPipeline: false }), /not open/);
  const other = await fixture();
  await assert.rejects(other.plan({ baseChangeId: parent.id, startPipeline: false }), /another repository/);
});

test('accepts descriptions >10k and up to MAX_CHANGE_DESCRIPTION_CHARS with project metadata within MAX_PIPELINE_PROMPT_CHARS', async () => {
  const f = await fixture();
  const knowledgeNote = 'PROJECT_METADATA_SENTINEL: Always verify migrations.';
  await metadata.createProjectMetadata(f.project.id, {
    name: 'Calendar',
    description: 'Accessible scheduling',
    knowledge: knowledgeNote,
  });

  const mediumDesc = 'MID_START-' + 'm'.repeat(15_000) + '-MID_END';
  const medium = await f.plan({ description: mediumDesc });
  assert.equal(medium.description, mediumDesc);
  assert.ok(medium.pipeline);
  assert.ok(medium.pipeline.settings.prompt.length <= MAX_PIPELINE_PROMPT_CHARS);
  assert.ok(medium.pipeline.settings.prompt.includes(mediumDesc));
  assert.ok(medium.pipeline.settings.prompt.includes(knowledgeNote));

  const maxDesc = 'MAX_START-' + 'x'.repeat(MAX_CHANGE_DESCRIPTION_CHARS - 18) + '-MAX_END';
  assert.equal(maxDesc.length, MAX_CHANGE_DESCRIPTION_CHARS);
  const full = await f.plan({ description: maxDesc });
  assert.equal(full.description.length, MAX_CHANGE_DESCRIPTION_CHARS);
  assert.ok(full.pipeline);
  assert.ok(full.pipeline.settings.prompt.length <= MAX_PIPELINE_PROMPT_CHARS);
  assert.ok(full.pipeline.settings.prompt.includes(maxDesc));
  assert.ok(full.pipeline.settings.prompt.includes(knowledgeNote));
});

test('assemblePipelinePrompt omits metadata header cleanly when remaining metadata budget is <= 0', () => {
  const header = planner.PIPELINE_METADATA_HEADER;
  const meta = 'Project: Calendar\nKnowledge line';

  // remainingMetadataBudget === 0 -> omit dangling header
  const exactHeaderBoundary = 'r'.repeat(100 - header.length);
  const zeroBudget = planner.assemblePipelinePrompt(exactHeaderBoundary, meta, 100);
  assert.equal(zeroBudget, exactHeaderBoundary);
  assert.ok(!zeroBudget.includes(header));

  // remainingMetadataBudget < 0 (request fits maxChars, header does not) -> omit header
  const negativeBudgetReq = 'r'.repeat(100 - header.length + 10);
  const negativeBudget = planner.assemblePipelinePrompt(negativeBudgetReq, meta, 100);
  assert.equal(negativeBudget, negativeBudgetReq);
  assert.ok(!negativeBudget.includes(header));

  // request exceeds maxChars -> cap at maxChars and omit header
  const oversizeReq = 'r'.repeat(150);
  const capped = planner.assemblePipelinePrompt(oversizeReq, meta, 100);
  assert.equal(capped.length, 100);
  assert.equal(capped, oversizeReq.slice(0, 100));
  assert.ok(!capped.includes(header));

  // remainingMetadataBudget > 0 -> append header and bounded metadata
  const withRoomReq = 'r'.repeat(100 - header.length - 10);
  const withRoom = planner.assemblePipelinePrompt(withRoomReq, meta, 100);
  assert.equal(withRoom.length, 100);
  assert.equal(withRoom, withRoomReq + header + meta.slice(0, 10));

  // empty metadata -> never emit header
  assert.equal(planner.assemblePipelinePrompt('short req', '', 100), 'short req');
});
