import { test, beforeAll, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';

const { root } = await createTempRoot('orchestra-status-scope-');

const s = await import('../src/server/store.js');
const state = await import('../src/server/agent-context-state.js');
const targets = await import('../src/server/agent-job-targets.js');
const protocol = await import('../src/server/protocol.js');

afterAll(async () => {
 await cleanupTempRoot(root, s.db);
});

let project: any;
let other: any;
let scope: any;
let standalone: any;
let linkedJob: any;
let linkedChild: any;
let linkedPipeline: any;
const HUGE = 'EVIDENCE_HUGE_'.repeat(2000);

function pipelineFixture(projectId: string, status: string, changeId: string, extra: any = {}) {
 return s.put('changePipelines', {
  id: changeId,
  changeId,
  projectId,
  status,
  stage: 'address',
  mode: 'adaptive',
  reason: 'blocked '.repeat(200),
  nextPrompt: 'PROMPT_HUGE_'.repeat(300),
  settings: { reviewer: { model: 'x', prompt: 'SETTINGS_HUGE_'.repeat(300) } },
  evidence: [{ stage: 'implement', status: 'completed', result: HUGE, checks: [{ id: 'c', status: 'failed', log: 'LOG_HUGE_'.repeat(2000) }] }],
  ...extra
 });
}

beforeAll(() => {
 const owner = s.put('users', { name: 'Scope Owner', role: 'owner' });
 const device = s.put('devices', { userId: owner.id });
 project = s.put('projects', { name: 'Scoped' });
 other = s.put('projects', { name: 'Other' });
 const sess = s.put('workspaceSessions', { projectId: project.id, authorId: owner.id, deviceId: device.id, title: 't' });
 scope = { kind: 'workspace', projectId: project.id, threadId: sess.id, runId: 'run-x', userId: owner.id, deviceId: device.id };

 // Unrelated history: 12 paused/blocked pipelines on closed changes + one on an open change.
 for (let i = 0; i < 12; i++) {
  const ch = s.put('changes', { projectId: project.id, title: `old ${i}`, status: i % 2 ? 'merged' : 'closed' });
  pipelineFixture(project.id, i % 2 ? 'blocked' : 'paused', ch.id);
 }
 const openChange = s.put('changes', { projectId: project.id, title: 'live', status: 'open' });
 pipelineFixture(project.id, 'paused', openChange.id);
 // Other project noise
 for (let i = 0; i < 3; i++) {
  const ch = s.put('changes', { projectId: other.id, title: `other ${i}`, status: 'open' });
  pipelineFixture(other.id, 'blocked', ch.id);
 }
 // Newer settled pipeline on a merged change: must sort after actionable rows with includeClosed.
 const settledChange = s.put('changes', { projectId: project.id, title: 'settled', status: 'merged' });
 pipelineFixture(project.id, 'finished', settledChange.id, { updated: '2999-01-01T00:00:00.000Z' });

 standalone = s.put('jobs', { projectId: project.id, kind: 'review', title: 'standalone review', status: 'running', workspaceSessionId: sess.id });

 const linkedChange = s.put('changes', { projectId: project.id, title: 'linked', status: 'open' });
 linkedPipeline = pipelineFixture(project.id, 'running', linkedChange.id);
 linkedJob = s.put('jobs', { projectId: project.id, kind: 'implement', title: 'linked impl', status: 'running', pipelineId: linkedPipeline.id, workspaceSessionId: sess.id });
 linkedChild = s.put('jobs', { projectId: project.id, kind: 'review', title: 'child', status: 'completed', parentJobId: linkedJob.id });
 s.put('changePipelines', { id: linkedPipeline.id, currentJobId: linkedJob.id });
});

test('check_jobs for a clean standalone job ignores unrelated pipelines', () => {
 const r: any = targets.checkAgentJobs(scope, { jobIds: [standalone.id] });
 assert.equal(r.pipelines.length, 0);
 assert.equal(r.summary.pausedOrBlockedPipelines, 0);
 assert.equal(r.summary.activePipelines, 0);
 assert.equal(r.summary.hasFailuresOrBlocks, false);
 assert.equal(r.summary.total, 1);
 const text = JSON.stringify(r);
 assert.ok(!text.includes('EVIDENCE_HUGE_'));
 assert.ok(text.length < 4000, `payload ${text.length}`);
});

test('check_jobs for a linked job includes only its pipeline, compactly, plus child expansion', () => {
 const r: any = targets.checkAgentJobs(scope, { jobIds: [linkedJob.id] });
 assert.deepEqual(r.pipelines.map((p: any) => p.id), [linkedPipeline.id]);
 assert.equal(r.pipelines[0].evidenceCount, 1);
 assert.equal(r.summary.activePipelines, 1);
 assert.equal(r.summary.pausedOrBlockedPipelines, 0);
 assert.ok(r.jobs.some((j: any) => j.id === linkedChild.id), 'child expanded');
 const text = JSON.stringify(r);
 assert.ok(!text.includes('EVIDENCE_HUGE_') && !text.includes('SETTINGS_HUGE_') && !text.includes('PROMPT_HUGE_') && !text.includes('LOG_HUGE_'));
 assert.deepEqual(r.pipelines[0].omittedFields, ['settings']);

 // child job id resolves to the parent's pipeline only via its own pipelineId; descendants of explicit jobs are covered
 const noChildren: any = targets.checkAgentJobs(scope, { jobIds: [linkedJob.id], includeChildren: false });
 assert.deepEqual(noChildren.pipelines.map((p: any) => p.id), [linkedPipeline.id]);
 // detail inspection keeps the full pipeline
 const detail: any = targets.inspectAgentJob(scope, { jobId: linkedJob.id });
 assert.equal(detail.pipeline.evidence.length, 1);
});

test('global scope: projectId filter applies before jobIds pipeline scoping', () => {
 const globalScope: any = { ...scope, projectId: s.GLOBAL_WORKSPACE_PROJECT_ID };
 const matching: any = targets.checkAgentJobs(globalScope, { jobIds: [linkedJob.id], projectId: project.id });
 assert.deepEqual(matching.pipelines.map((p: any) => p.id), [linkedPipeline.id]);
 assert.equal(matching.summary.activePipelines, 1);
 const conflicting: any = targets.checkAgentJobs(globalScope, { jobIds: [linkedJob.id], projectId: other.id });
 assert.equal(conflicting.pipelines.length, 0);
 assert.equal(conflicting.summary.activePipelines, 0);
 assert.equal(conflicting.summary.pausedOrBlockedPipelines, 0);
 assert.equal(conflicting.summary.hasFailuresOrBlocks, false);
});

test('check_jobs jobIds cannot cross projects', () => {
 const foreign = s.put('jobs', { projectId: other.id, kind: 'review', status: 'running' });
 assert.throws(() => targets.checkAgentJobs(scope, { jobIds: [foreign.id] }));
});

test('project_state defaults to current pipelines, honors limit/includeClosed, isolates projects', () => {
 const ps: any = state.compactProjectState(project, {});
 assert.equal(ps.pipelines.length, 2); // live (paused, open change) + linked (running)
 assert.equal(ps.pipelines[0].status, 'running');
 assert.equal(ps.counts.pipelines, 2);
 assert.equal(ps.counts.totalProjectPipelines, 15);
 assert.equal(ps.counts.pipelinesTruncated, false);

 const limited: any = state.compactProjectState(project, { limit: 1 });
 assert.equal(limited.pipelines.length, 1);
 assert.equal(limited.counts.pipelinesTruncated, true);
 assert.equal(limited.counts.pipelines, 2);

 const hist: any = state.compactProjectState(project, { includeClosed: true, limit: 5 });
 assert.equal(hist.pipelines.length, 5);
 assert.equal(hist.counts.pipelines, 15);
 assert.equal(hist.counts.pipelinesTruncated, true);
 assert.ok(hist.pipelines.every((p: any) => p.status === 'running' || p.status === 'paused' || p.status === 'blocked'));

 const otherState: any = state.compactProjectState(other, { includeClosed: true });
 assert.equal(otherState.pipelines.length, 3);
});

test('workspace_state honors the same pipeline filters and stays bounded', () => {
 const ws: any = state.compactWorkspaceState({ projectId: project.id });
 assert.equal(ws.pipelines.length, 2);
 assert.equal(ws.counts.totalPipelinesInScope, 15);
 assert.ok(ws.pipelines.every((p: any) => p.projectId === project.id));
 const all: any = state.compactWorkspaceState({ includeClosed: true, limit: 3 });
 assert.equal(all.pipelines.length, 3);
 assert.equal(all.counts.pipelinesTruncated, true);
 const text = JSON.stringify(all);
 assert.ok(!text.includes('EVIDENCE_HUGE_') && !text.includes('PROMPT_HUGE_') && !text.includes('SETTINGS_HUGE_'));
 assert.ok(JSON.stringify(ws.pipelines).length < 2500);
});

test('records before/after fixture sizes', () => {
 const rows = s.all('changePipelines').filter((p: any) => p.projectId === project.id);
 const before = JSON.stringify(rows.map((p: any) => protocol.summarizePipeline(p))).length;
 const after = JSON.stringify(state.compactProjectState(project, {}).pipelines).length;
 const checkAfter = JSON.stringify(targets.checkAgentJobs(scope, { jobIds: [standalone.id] })).length;
 console.log(`[status-scoping sizes] all-pipeline old summary=${before}B, project_state default=${after}B, check_jobs standalone=${checkAfter}B`);
 assert.ok(after < before / 10);
});
