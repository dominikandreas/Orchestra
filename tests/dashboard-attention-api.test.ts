import { test, beforeAll, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';

process.env.NODE_ENV = 'test';
const { root: dir } = await createTempRoot('orchestra-dash-attn-');
const store = await import('../src/server/store.js');
const { createApp } = await import('../src/server/app.js');
const { sanitizePipelineReason, PIPELINE_SUMMARY_REASON_LIMIT } = await import('../src/server/change-pipeline-summary.js');

let app: any;
let ownerToken = '';
let memberToken = '';
let outsiderToken = '';
let p1: any;
let p2: any;
let r1: any;
let r2: any;
const SECRET = 'Zq7-custom-secret-ABCDEFGH-123456';

beforeAll(async () => {
  app = await createApp();
  ownerToken = store.redeemInvite(store.issueInvite(undefined, 'owner').token, 'Owner').token;
  p1 = store.put('projects', { name: 'One' });
  p2 = store.put('projects', { name: 'Two' });
  memberToken = store.redeemInvite(store.issueInvite(undefined, 'operator', [p1.id]).token, 'Member').token;
  outsiderToken = store.redeemInvite(store.issueInvite(undefined, 'operator', [p2.id]).token, 'Outsider').token;
  r1 = store.put('repos', { projectId: p1.id, name: 'r1', status: 'ready' });
  r2 = store.put('repos', { projectId: p2.id, name: 'r2', status: 'ready' });
});
afterAll(async () => {
  await app.close();
  await cleanupTempRoot(dir, store.db);
});

const getChanges = async (token: string) => {
  const res = await app.inject({ method: 'GET', url: '/api/state', headers: { authorization: 'Bearer ' + token } });
  assert.equal(res.statusCode, 200);
  return res.json().changes as any[];
};
const mkChange = (repo: any, project: any, extra: any = {}) =>
  store.put('changes', { repoId: repo.id, projectId: project.id, title: 'C', source: 's', target: 'main', sourceSha: 'a', targetSha: 'b', status: 'open', ...extra });
const mkPipeline = (change: any, extra: any = {}) =>
  store.put('changePipelines', {
    id: change.id, changeId: change.id, repoId: change.repoId, projectId: change.projectId,
    status: 'paused', stage: 'implement', reason: 'Waiting', settings: { prompt: 'PRIVATE-SETTINGS' },
    evidence: [{ log: 'RAW-LOG' }], nextPrompt: 'PRIVATE-PROMPT', currentJobId: 'job-x', ...extra
  });

test('open change with paused/blocked pipeline gets a minimal summary and nothing else leaks', async () => {
  const paused = mkChange(r1, p1, { title: 'paused' });
  const blocked = mkChange(r1, p1, { title: 'blocked' });
  mkPipeline(paused, { reason: 'Task blocked: job-1' });
  mkPipeline(blocked, { status: 'blocked', stage: 'test', reason: 'Tests are not configured or were not run' });
  const changes = await getChanges(memberToken);
  const a = changes.find((c) => c.id === paused.id);
  const b = changes.find((c) => c.id === blocked.id);
  assert.deepEqual(a.pipeline, { status: 'paused', stage: 'implement', reason: 'Task blocked: job-1' });
  assert.deepEqual(b.pipeline, { status: 'blocked', stage: 'test', reason: 'Tests are not configured or were not run' });
  const raw = JSON.stringify(changes);
  for (const leaked of ['PRIVATE-SETTINGS', 'RAW-LOG', 'PRIVATE-PROMPT', 'job-x']) assert.ok(!raw.includes(leaked), leaked);
});

test('running, ready, stopped and missing pipelines produce no summary; resume and close clear it', async () => {
  const c = mkChange(r1, p1, { title: 'lifecycle' });
  assert.equal((await getChanges(memberToken)).find((x) => x.id === c.id).pipeline, undefined);
  mkPipeline(c);
  assert.equal((await getChanges(memberToken)).find((x) => x.id === c.id).pipeline.status, 'paused');
  store.put('changePipelines', { id: c.id, status: 'running', reason: null });
  assert.equal((await getChanges(memberToken)).find((x) => x.id === c.id).pipeline, undefined);
  store.put('changePipelines', { id: c.id, status: 'blocked', reason: 'again' });
  assert.equal((await getChanges(memberToken)).find((x) => x.id === c.id).pipeline.status, 'blocked');
  store.put('changes', { id: c.id, status: 'closed' });
  assert.equal((await getChanges(memberToken)).find((x) => x.id === c.id).pipeline, undefined);
  for (const status of ['ready', 'stopped', 'finished']) {
    const o = mkChange(r1, p1);
    mkPipeline(o, { status });
    assert.equal((await getChanges(memberToken)).find((x) => x.id === o.id).pipeline, undefined, status);
  }
});

test('project isolation: pipelines are only visible to members and must match the change project', async () => {
  const c2 = mkChange(r2, p2, { title: 'other-project' });
  mkPipeline(c2, { reason: 'p2 only' });
  assert.equal((await getChanges(memberToken)).find((x) => x.id === c2.id), undefined);
  assert.equal((await getChanges(outsiderToken)).find((x) => x.id === c2.id).pipeline.reason, 'p2 only');
  const mismatch = mkChange(r1, p1, { title: 'mismatch' });
  mkPipeline(mismatch, { projectId: p2.id, reason: 'wrong project' });
  const wrongRepo = mkChange(r1, p1, { title: 'wrong repo' });
  mkPipeline(wrongRepo, { repoId: r2.id, reason: 'wrong repo' });
  const stale = mkChange(r1, p1, { title: 'stale link' });
  store.put('changePipelines', { id: 'other-id', changeId: stale.id, repoId: r1.id, projectId: p1.id, status: 'paused', stage: 'design', reason: 'stale' });
  const mine = await getChanges(memberToken);
  assert.equal(mine.find((x) => x.id === mismatch.id).pipeline, undefined);
  assert.equal(mine.find((x) => x.id === wrongRepo.id).pipeline, undefined);
  assert.equal(mine.find((x) => x.id === stale.id).pipeline, undefined);
  assert.ok(await getChanges(ownerToken));
});

test('reasons are redacted before truncation, collapsed and length limited', async () => {
  store.put('connections', { name: 'C', ownerId: 'o', provider: 'test', secret: store.encrypt({ key: SECRET, type: 'api_key' }), status: 'connected' });
  // A secret straddling the truncation boundary must not leave a recognisable prefix.
  const prefix = 'x'.repeat(PIPELINE_SUMMARY_REASON_LIMIT - 10);
  const out = sanitizePipelineReason(prefix + ' ' + SECRET + ' tail');
  assert.ok(out && out.length <= PIPELINE_SUMMARY_REASON_LIMIT);
  assert.ok(!out!.includes('Zq7'), out);
  assert.ok(!out!.includes('ABCDEFGH'));
  assert.equal(sanitizePipelineReason('Authorization: Bearer abcdefghijklmnop12345'), 'Authorization: [REDACTED]');
  assert.equal(sanitizePipelineReason('line1\n\n  line2\t\u0007x'), 'line1 line2 x');
  assert.equal(sanitizePipelineReason('   '), undefined);
  assert.equal(sanitizePipelineReason(42), undefined);
  const long = sanitizePipelineReason('word '.repeat(500))!;
  assert.ok(long.length <= PIPELINE_SUMMARY_REASON_LIMIT && long.endsWith('\u2026'));

  const c = mkChange(r1, p1, { title: 'redaction e2e' });
  mkPipeline(c, { reason: 'failed with token=' + SECRET + ' and ' + 'y'.repeat(400) });
  const row = (await getChanges(memberToken)).find((x) => x.id === c.id);
  assert.ok(!JSON.stringify(row).includes(SECRET));
  assert.ok(row.pipeline.reason.length <= PIPELINE_SUMMARY_REASON_LIMIT);
});
