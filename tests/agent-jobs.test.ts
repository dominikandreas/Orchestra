import { test, beforeAll, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';
import { createGitRepoFixture } from './helpers/git-fixture.js';
import { startOpenAISseMock } from './helpers/openai-sse-mock.js';

const { root } = await createTempRoot('orchestra-agent-jobs-');

const s = await import('../src/server/store.js');
const g = await import('../src/server/git.js');
const jobs = await import('../src/server/jobs.js');
const control = await import('../src/server/admin-control.js');
const conv = await import('../src/server/project-conversation.js');
const pipeline = await import('../src/server/change-pipeline.js');
const workspaceRuntime = await import('../src/server/workspace-runtime.js');
const { MAX_JOB_PROMPT_CHARS } = await import('../src/shared/constants.js');

let owner: any;
let ownerDevice: any;
let operator: any;
let operatorDevice: any;
let outsider: any;
let project: any;
let otherProject: any;
let repo: any;
let otherRepo: any;
let connection: any;
const wireRequests: any[] = [];

const mockAi = await startOpenAISseMock(async ({ body: parsed, send: chunk }) => {
 wireRequests.push(parsed);

 const messages = parsed.messages || [];
 const lastMsg = messages.at(-1);
 const userTexts = messages.filter((m: any) => m.role === 'user').map((m: any) => JSON.stringify(m.content)).join('\n');
 const toolResults = messages.filter((m: any) => m.role === 'tool');

 // Flow 1: Real Pi admin turn starts a job, registers a watch, then handles the resumed continuation turn.
 if (lastMsg?.role === 'user' && JSON.stringify(lastMsg.content).includes('AUTO_RESUME_ADMIN_FIXTURE')) {
  chunk({
   role: 'assistant',
   tool_calls: [{
    index: 0,
    id: 'call_start_admin_job',
    type: 'function',
    function: {
     name: 'start_job',
     arguments: JSON.stringify({ repoId: repo.id, title: 'Watched admin job', prompt: 'Do watched work', kind: 'implement', reviewAfter: true })
    }
   }]
  });
  chunk({}, 'tool_calls');
 } else if (lastMsg?.role === 'tool' && userTexts.includes('AUTO_RESUME_ADMIN_FIXTURE') && !JSON.stringify(lastMsg.content).includes('watchId') && toolResults.length === 1) {
  const started = JSON.parse(lastMsg.content);
  chunk({
   role: 'assistant',
   tool_calls: [{
    index: 0,
    id: 'call_watch_admin_job',
    type: 'function',
    function: {
     name: 'watch_jobs',
     arguments: JSON.stringify({ jobIds: [started.id], resumeMessage: 'Verify watched job and review are complete' })
    }
   }]
  });
  chunk({}, 'tool_calls');
 } else if (lastMsg?.role === 'user' && JSON.stringify(lastMsg.content).includes('[Scheduled continuation') && JSON.stringify(lastMsg.content).includes('Verify watched job and review are complete')) {
  chunk({
   role: 'assistant',
   tool_calls: [{
    index: 0,
    id: 'call_check_after_resume',
    type: 'function',
    function: { name: 'check_jobs', arguments: JSON.stringify({}) }
   }]
  });
  chunk({}, 'tool_calls');
 } else if (lastMsg?.role === 'tool' && userTexts.includes('Verify watched job and review are complete')) {
  const checked = JSON.parse(lastMsg.content);
  chunk({ role: 'assistant', content: `Resumed with allDone=${checked.summary.allDone}, jobs=${checked.summary.total}.` });
  chunk({}, 'stop');
 } else if (lastMsg?.role === 'user' && JSON.stringify(lastMsg.content).includes('FAST_COMPLETE_WATCH_RACE')) {
  // Simulate a fast job completing BEFORE this turn finishes!
  const fastJob = s.all('jobs').find(j => j.title === 'Fast race job')!;
  chunk({
   role: 'assistant',
   tool_calls: [{
    index: 0,
    id: 'call_watch_race',
    type: 'function',
    function: {
     name: 'watch_jobs',
     arguments: JSON.stringify({ jobIds: [fastJob.id], resumeMessage: 'Handle fast race completion' })
    }
   }]
  });
  chunk({}, 'tool_calls');
 } else if (lastMsg?.role === 'tool' && userTexts.includes('FAST_COMPLETE_WATCH_RACE')) {
  // Mark fastJob completed WHILE this turn is still active between tool result and final text!
  const fastJob = s.all('jobs').find(j => j.title === 'Fast race job')!;
  s.put('jobs', { id: fastJob.id, status: 'completed', result: 'Fast race output' });
  await new Promise(r => setTimeout(r, 40));
  chunk({ role: 'assistant', content: 'Watch registered while fast job was completing.' });
  chunk({}, 'stop');
 } else if (lastMsg?.role === 'user' && JSON.stringify(lastMsg.content).includes('Handle fast race completion')) {
  chunk({ role: 'assistant', content: 'Fast race continuation executed cleanly after turn yielded.' });
  chunk({}, 'stop');
 } else {
  chunk({ role: 'assistant', content: 'Acknowledged.' });
  chunk({}, 'stop');
 }

}, { id: 'agent-jobs-fixture' });

async function until<T>(predicate: () => T | undefined | null | false, timeoutMs = 8000): Promise<T> {
 const deadline = Date.now() + timeoutMs;
 while (Date.now() < deadline) {
  const val = predicate();
  if (val) return val;
  await new Promise(r => setTimeout(r, 20));
 }
 throw Error('Timed out waiting for condition');
}

beforeAll(async () => {
 owner = s.put('users', { name: 'Admin Owner', role: 'owner' });
 ownerDevice = s.put('devices', { userId: owner.id });
 project = s.put('projects', { name: 'Alpha Project' });
 otherProject = s.put('projects', { name: 'Secret Beta Project' });
 operator = s.put('users', { name: 'Alpha Operator', role: 'operator', projects: [project.id] });
 operatorDevice = s.put('devices', { userId: operator.id });
 outsider = s.put('users', { name: 'Beta Outsider', role: 'operator', projects: [otherProject.id] });

 ({ repo } = await createGitRepoFixture({ dir: join(root, 'repo-alpha'), projectId: project.id, name: 'Alpha Repo', base: 'main', userEmail: 'test@example.invalid', files: { 'README.md': '# Alpha\n' }, commitMessage: 'init', gitModule: g }));
 ({ repo: otherRepo } = await createGitRepoFixture({ dir: join(root, 'repo-beta'), projectId: otherProject.id, name: 'Beta Repo', base: 'main', userEmail: 'test@example.invalid', files: { 'README.md': '# Beta\n' }, commitMessage: 'init', gitModule: g }));

 const modelConfig = {
  name: 'Fixture',
  api: 'openai-completions',
  baseUrl: mockAi.baseUrl,
  models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], contextWindow: 64000, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }]
 };
 connection = s.put('connections', {
  name: 'Loopback',
  provider: 'agent-jobs-fixture',
  ownerId: owner.id,
  shared: true,
  projects: [project.id],
  status: 'connected',
  secret: s.encrypt({ type: 'api_key', key: 'fixture-key-alpha' }),
  config: modelConfig
 });
 s.put('connections', {
  name: 'Beta Conn',
  provider: 'agent-jobs-fixture',
  ownerId: outsider.id,
  shared: true,
  projects: [otherProject.id],
  status: 'connected',
  secret: s.encrypt({ type: 'api_key', key: 'fixture-key-beta' }),
  config: modelConfig
 });
});

afterAll(async () => {
 await workspaceRuntime.shutdownWorkspace();
 await control.waitForAdminActions();
 await mockAi.close();
 await cleanupTempRoot(root, s.db);
});

test('global admin workspace check_jobs and inspect_job track created jobs, child reviews, pipelines, scheduled workflows, and deployment resume eligibility', async () => {
 const t1 = workspaceRuntime.createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { title: 'Admin Session 1' });
 const t2 = workspaceRuntime.createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { title: 'Admin Session 2' });
 const turnOpts = { projectId: s.GLOBAL_WORKSPACE_PROJECT_ID, authorId: owner.id, deviceId: ownerDevice.id, connectionId: connection.id, model: 'fixture', allowEdits: false, allowCommands: false };
 const run1 = s.put('workspaceTurns', { sessionId: t1.id, ...turnOpts, status: 'running' });
 const run1b = s.put('workspaceTurns', { sessionId: t1.id, ...turnOpts, status: 'completed' });
 const run2 = s.put('workspaceTurns', { sessionId: t2.id, ...turnOpts, status: 'running' });

 const tools1 = workspaceRuntime.workspaceTools(run1, undefined, new AbortController().signal);
 const call1 = async (name: string, args: any = {}) => JSON.parse((await tools1.find(t => t.name === name)!.execute('c', args)).content[0].text);

 const j1 = await call1('start_job', { repoId: repo.id, title: 'Admin Job 1', prompt: 'Work 1', kind: 'implement', reviewAfter: true });
 assert.equal(s.get('jobs', j1.id)?.workspaceSessionId, t1.id);
 assert.equal(s.get('jobs', j1.id)?.workspaceTurnId, run1.id);

 // Job created in an earlier turn of the same session + child review job + job-proposed scheduled workflow
 const j1Earlier = s.put('jobs', {
  repoId: repo.id,
  projectId: project.id,
  authorId: owner.id,
  kind: 'implement',
  title: 'Earlier Thread Job',
  status: 'completed',
  result: 'Earlier finished',
  workspaceSessionId: t1.id,
  workspaceTurnId: run1b.id,
  sessionFile: '/secret/path/session.jsonl',
  context: 'SECRET_CONTEXT_DATA',
  resumePrompt: 'SECRET_RESUME_PROMPT'
 });
 const childReview = s.put('jobs', {
  repoId: repo.id,
  projectId: project.id,
  authorId: owner.id,
  kind: 'review',
  title: 'Review: Admin Job 1',
  status: 'completed',
  parentJobId: j1.id,
  result: 'LGTM'
 });
 const wf = s.put('workflows', {
  projectId: project.id,
  repoId: repo.id,
  authorId: owner.id,
  name: 'Scheduled follow-up',
  trigger: 'schedule',
  enabled: true,
  intervalMinutes: 10,
  nextRun: Date.now() + 60000,
  jobId: j1.id
 });
 const schedJob = s.put('jobs', {
  repoId: repo.id,
  projectId: project.id,
  authorId: owner.id,
  kind: 'test',
  title: 'Scheduled run',
  workflowId: wf.id,
  status: 'completed',
  result: 'Tests passed'
 });

 // Deployment connection job is resume-eligible for admin workspace sessions
 const depJob = s.put('jobs', {
  repoId: repo.id,
  projectId: project.id,
  authorId: owner.id,
  deploymentId: 'dep-ext-1',
  kind: 'test',
  title: 'Deploy connection check',
  status: 'completed',
  workspaceSessionId: t1.id
 });
 const inspectedDep = await call1('inspect_job', { jobId: depJob.id });
 assert.equal(inspectedDep.canResume, true);
 s.del('jobs', depJob.id);

 // Unrelated job in another session
 const tools2 = workspaceRuntime.workspaceTools(run2, undefined, new AbortController().signal);
 const jOther = JSON.parse((await tools2.find(t => t.name === 'start_job')!.execute('c', { repoId: otherRepo.id, title: 'Other Thread Job', prompt: 'Other', kind: 'implement' })).content[0].text);

 // Self-improvement pipeline propagates workspaceSessionId / workspaceTurnId to pipeline and stage jobs
 const selfStart = await call1('start_job', { self: true, title: 'Self check test', prompt: 'Improve something', kind: 'adapt' });
 const selfPipe = s.get('changePipelines', selfStart.id)!;
 assert.equal(selfPipe.workspaceSessionId, t1.id);
 assert.equal(selfPipe.workspaceTurnId, run1.id);
 const dispatchedIds: string[] = [];
 pipeline.advanceChangePipelines({
  enqueue(input: any, actor: any) {
   const row = s.put('jobs', { ...input, projectId: selfPipe.projectId, authorId: actor.id, status: 'queued' });
   dispatchedIds.push(row.id);
   return row;
  }
 });
 assert.equal(dispatchedIds.length, 1);
 const stageJob = s.get('jobs', dispatchedIds[0])!;
 assert.equal(stageJob.workspaceSessionId, t1.id);
 assert.equal(stageJob.workspaceTurnId, run1.id);

 // check_jobs default scope='thread' sees all t1 jobs (including child review, earlier run, scheduled job, self stage job) and excludes t2
 const threadCheck = await call1('check_jobs', {});
 const threadJobIds = new Set(threadCheck.jobs.map((j: any) => j.id));
 assert.ok(threadJobIds.has(j1.id));
 assert.ok(threadJobIds.has(j1Earlier.id));
 assert.ok(threadJobIds.has(childReview.id));
 assert.ok(threadJobIds.has(schedJob.id));
 assert.ok(threadJobIds.has(stageJob.id));
 assert.ok(!threadJobIds.has(jOther.id), 'Other thread job must not appear in default thread scope');
 assert.equal(threadCheck.summary.hasActiveWork, true);
 assert.equal(threadCheck.summary.allDone, false);
 assert.ok(threadCheck.pipelines.some((p: any) => p.id === selfPipe.id));
 assert.ok(threadCheck.workflows.some((w: any) => w.id === wf.id && w.createdByCurrentThread === true));

 // Sanitization checks
 const rawThreadCheck = JSON.stringify(threadCheck);
 assert.ok(!rawThreadCheck.includes('/secret/path/session.jsonl'));
 assert.ok(!rawThreadCheck.includes('SECRET_CONTEXT_DATA'));
 assert.ok(!rawThreadCheck.includes('SECRET_RESUME_PROMPT'));

 // scope='run' narrows to run1 jobs
 const runCheck = await call1('check_jobs', { scope: 'run' });
 const runJobIds = new Set(runCheck.jobs.map((j: any) => j.id));
 assert.ok(runJobIds.has(j1.id));
 assert.ok(runJobIds.has(childReview.id));
 assert.ok(runJobIds.has(stageJob.id));
 assert.ok(!runJobIds.has(j1Earlier.id));

 // scope='all' sees t2 job as well
 const allCheck = await call1('check_jobs', { scope: 'all' });
 assert.ok(allCheck.jobs.some((j: any) => j.id === jOther.id));

 // inspect_job returns enriched metadata (childJobs, reviews, pipeline, workflow, canResume)
 s.put('reviews', { changeId: selfStart.id, jobId: childReview.id, verdict: 'approved', body: 'Clean', sourceSha: 'a', targetSha: 'b' });
 const inspected1 = await call1('inspect_job', { jobId: j1.id });
 assert.equal(inspected1.childJobs.length, 1);
 assert.equal(inspected1.childJobs[0].id, childReview.id);
 assert.equal(inspected1.canResume, false);

 const inspectedStage = await call1('inspect_job', { jobId: stageJob.id });
 assert.equal(inspectedStage.pipeline.id, selfPipe.id);
 assert.equal(inspectedStage.change.id, selfStart.id);

 const inspectedSched = await call1('inspect_job', { jobId: schedJob.id });
 assert.equal(inspectedSched.workflow.id, wf.id);
 assert.equal(inspectedSched.canResume, true);

 // Finish active jobs and verify allDone flips to true
 s.put('jobs', { id: j1.id, status: 'completed', result: 'Done 1' });
 s.put('jobs', { id: stageJob.id, status: 'completed', result: 'Research done' });
 s.put('changePipelines', { id: selfPipe.id, status: 'finished', currentJobId: null });
 const doneCheck = await call1('check_jobs', {});
 assert.equal(doneCheck.summary.hasActiveWork, false);
 assert.equal(doneCheck.summary.allDone, true);

 s.put('workspaceTurns', { id: run1.id, status: 'completed' });
 s.put('workspaceTurns', { id: run2.id, status: 'completed' });
});

test('project coordinator tools enforce strict project scoping, wait_for_jobs, resume_job, and resume_pipeline', async () => {
 const foreignJob = s.put('jobs', { repoId: otherRepo.id, projectId: otherProject.id, authorId: outsider.id, status: 'running', title: 'Foreign job' });
 const foreignChange = s.put('changes', { repoId: otherRepo.id, projectId: otherProject.id, source: 'f', target: 'main', status: 'open', title: 'Foreign change' });
 const foreignPipeline = s.put('changePipelines', { id: foreignChange.id, changeId: foreignChange.id, projectId: otherProject.id, repoId: otherRepo.id, status: 'paused', stage: 'implement' });
 const foreignWorkflow = s.put('workflows', { projectId: otherProject.id, repoId: otherRepo.id, name: 'Foreign wf', trigger: 'schedule', enabled: true, intervalMinutes: 5, nextRun: Date.now() });
 const foreignSubagent = workspaceRuntime.createSession(outsider.id, s.put('devices', { userId: outsider.id }).id, otherProject.id, { title: 'Foreign subagent' });

 const thread = conv.projectConversationSession(operator.id, operatorDevice.id, project.id, undefined, true);
 const run = s.put('workspaceTurns', { sessionId: thread.id, projectId: project.id, authorId: operator.id, deviceId: operatorDevice.id, connectionId: connection.id, model: 'fixture', allowEdits: false, allowCommands: false, status: 'running' });
 const tools = workspaceRuntime.workspaceTools(run, undefined, new AbortController().signal);
 const invoke = async (name: string, args: any = {}) => JSON.parse((await tools.find((t: any) => t.name === name)!.execute('p', args)).content[0].text);

 // Cross-project isolation
 await assert.rejects(() => invoke('check_jobs', { jobIds: [foreignJob.id] }), /access denied/);
 await assert.rejects(() => invoke('inspect_job', { jobId: foreignJob.id }), /access denied/);
 await assert.rejects(() => invoke('wait_for_jobs', { jobIds: [foreignJob.id] }), /access denied/);
 await assert.rejects(() => invoke('wait_for_jobs', { pipelineIds: [foreignPipeline.id] }), /access denied/);
 await assert.rejects(() => invoke('wait_for_jobs', { workflowIds: [foreignWorkflow.id] }), /access denied/);
 await assert.rejects(() => invoke('wait_for_jobs', { subagentSessionIds: [foreignSubagent.id] }), /access denied/);
 await assert.rejects(() => invoke('watch_jobs', { jobIds: [foreignJob.id], resumeMessage: 'No' }), /access denied/);
 await assert.rejects(() => invoke('resume_job', { jobId: foreignJob.id }), /access denied/);
 await assert.rejects(() => invoke('resume_pipeline', { changeId: foreignChange.id }), /access denied/);

 // Create project job & approval-gated job
 const created = await invoke('start_job', { repoId: repo.id, title: 'Project waited job', prompt: 'Build it', kind: 'implement' });
 const approvalJob = await invoke('start_job', { repoId: repo.id, title: 'Needs approval', prompt: 'Build guarded', kind: 'implement', autonomy: 'approve' });
 assert.equal(approvalJob.status, 'awaiting_approval');

 // resume_job must NEVER bypass approval
 await assert.rejects(() => invoke('resume_job', { jobId: approvalJob.id }), /Approve this job/);

 // wait_for_jobs returns needsApproval immediately when only awaiting_approval job is waited on with waitOnApproval=false
 const approvalWait = await invoke('wait_for_jobs', { jobIds: [approvalJob.id], timeoutSeconds: 5 });
 assert.equal(approvalWait.timedOut, false);
 assert.equal(approvalWait.needsApproval, true);
 assert.deepEqual(approvalWait.awaitingApprovalJobIds, [approvalJob.id]);

 // wait_for_jobs returns timedOut=true cleanly when job stays running
 const timedOutWait = await invoke('wait_for_jobs', { jobIds: [created.id], timeoutSeconds: 0.25 });
 assert.equal(timedOutWait.timedOut, true);
 assert.equal(timedOutWait.allDone, false);

 // wait_for_jobs succeeds as soon as job (and its child review) finishes
 setTimeout(() => {
  const child = s.put('jobs', { repoId: repo.id, projectId: project.id, authorId: operator.id, kind: 'review', title: 'Child review', parentJobId: created.id, status: 'queued' });
  s.put('jobs', { id: created.id, status: 'completed', result: 'Implemented OK' });
  setTimeout(() => {
   s.put('jobs', { id: child.id, status: 'completed', result: 'Reviewed OK' });
  }, 80);
 }, 60);
 const okWait = await invoke('wait_for_jobs', { jobIds: [created.id], timeoutSeconds: 5 });
 assert.equal(okWait.timedOut, false);
 assert.equal(okWait.allDone, true);
 assert.equal(okWait.jobs.length, 2);

 // resume_job works on interrupted/failed jobs and sets resumePrompt
 s.put('jobs', { id: created.id, status: 'interrupted', error: 'Service restarted' });
 const resumed = await invoke('resume_job', { jobId: created.id, prompt: 'Continue after restart', thinkingLevel: 'medium' });
 assert.equal(resumed.status, 'queued');
 assert.equal(s.get('jobs', created.id)?.resumePrompt, 'Continue after restart');
 assert.equal(s.get('jobs', created.id)?.thinkingLevel, 'medium');

 // Deployment job cannot be resumed by non-admin project operator
 const deployJob = s.put('jobs', { repoId: repo.id, projectId: project.id, authorId: owner.id, kind: 'deployment_connection', deploymentId: 'ext-1', status: 'interrupted', title: 'Ext deploy' });
 await assert.rejects(() => invoke('resume_job', { jobId: deployJob.id }), /Administrator access required/);

 // resume_pipeline resumes paused/blocked pipeline
 const ch = s.put('changes', { repoId: repo.id, projectId: project.id, title: 'Blocked change', source: 'relay/blk', target: 'main', status: 'open', conflict: false });
 s.put('changePipelines', { id: ch.id, changeId: ch.id, repoId: repo.id, projectId: project.id, status: 'blocked', stage: 'implement', mode: 'adaptive', decisions: [] });
 const resumedPipe = await invoke('resume_pipeline', { changeId: ch.id, stage: 'address', prompt: 'Retry fix' });
 assert.equal(resumedPipe.status, 'running');
 assert.equal(resumedPipe.stage, 'address');

 // wait_for_jobs aborts immediately if turn is cancelled or access revoked mid-wait
 const abortJob = s.put('jobs', { repoId: repo.id, projectId: project.id, authorId: operator.id, status: 'running', title: 'Abort wait' });
 const waitPromise = invoke('wait_for_jobs', { jobIds: [abortJob.id], timeoutSeconds: 10 });
 setTimeout(() => { s.put('workspaceTurns', { id: run.id, status: 'cancelled' }); }, 80);
 await assert.rejects(waitPromise, /no longer running/);

 s.put('workspaceTurns', { id: run.id, status: 'completed' });
});

test('watch_jobs automatically resumes Global Admin Workspace when watched job and child review finish (and handles fast-completion race)', async () => {
 // 1. End-to-end real Pi turn starts a job with reviewAfter and watches it
 const session = workspaceRuntime.createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { title: 'Watch Resume Test' });
 const initialRun = workspaceRuntime.startTurn(owner.id, ownerDevice.id, session.id, {
  message: 'AUTO_RESUME_ADMIN_FIXTURE',
  connectionId: connection.id,
  model: 'fixture',
  allowEdits: false,
  allowCommands: false
 });
 await until(() => s.get('workspaceTurns', initialRun.id)?.status === 'completed');

 const mainJob = s.all('jobs').find(j => j.workspaceSessionId === session.id && j.title === 'Watched admin job')!;
 assert.ok(mainJob);
 const watch = s.all('agentWatches').find(w => w.threadId === session.id && w.status === 'watching')!;
 assert.ok(watch, 'watch_jobs should persist an active watch');

 // Completing mainJob while queueing its reviewAfter child must NOT trigger watch early!
 const reviewChild = s.put('jobs', {
  repoId: repo.id,
  projectId: project.id,
  authorId: owner.id,
  kind: 'review',
  title: 'Review: Watched admin job',
  parentJobId: mainJob.id,
  workspaceSessionId: session.id,
  workspaceTurnId: initialRun.id,
  status: 'queued'
 });
 s.put('jobs', { id: mainJob.id, status: 'completed', result: 'Feature implemented' });
 await new Promise(r => setTimeout(r, 80));
 assert.equal(s.get('agentWatches', watch.id)?.status, 'watching', 'Must still wait for child review job');

 // Completing the review child triggers automatic continuation turn on the same session!
 s.put('jobs', { id: reviewChild.id, status: 'completed', result: 'Review approved' });
 const resumedRun = await until(() =>
  s.all('workspaceTurns').find(r => r.sessionId === session.id && r.id !== initialRun.id && r.status === 'completed')
 );
 assert.equal(s.get('agentWatches', watch.id)?.status, 'triggered');
 assert.equal(resumedRun.watchId, watch.id);
 assert.equal(resumedRun.watchDepth, 1);
 assert.ok(s.allEvents(session.id).some((e: any) => e.type === 'result' && String(e.data?.text || '').includes('Resumed with allDone=true')));

 // 2. Fast-completion race: watched job finishes BEFORE the turn that created the watch ends
 const raceSession = workspaceRuntime.createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { title: 'Fast Race Test' });
 s.put('jobs', { repoId: repo.id, projectId: project.id, authorId: owner.id, kind: 'implement', title: 'Fast race job', status: 'running' });
 const raceRun = workspaceRuntime.startTurn(owner.id, ownerDevice.id, raceSession.id, {
  message: 'FAST_COMPLETE_WATCH_RACE',
  connectionId: connection.id,
  model: 'fixture',
  allowEdits: false,
  allowCommands: false
 });
 const raceFollowup = await until(() =>
  s.all('workspaceTurns').find(r => r.sessionId === raceSession.id && r.id !== raceRun.id && r.status === 'completed')
 );
 assert.ok(s.allEvents(raceSession.id).some((e: any) => e.type === 'result' && String(e.data?.text || '').includes('Fast race continuation executed cleanly')));
 assert.equal(raceFollowup.watchDepth, 1);
});

test('watch_jobs resumes Project Coordinator for scheduled workflows, pipelines, subagents, list/cancel, and revocations', async () => {
 // 1. Scheduled workflow watch: waits for a NEW scheduled job run (ignoring prior baseline completed job)
 const wf = s.put('workflows', {
  projectId: project.id,
  repoId: repo.id,
  authorId: operator.id,
  name: 'Nightly verify',
  kind: 'test',
  trigger: 'schedule',
  enabled: true,
  intervalMinutes: 15,
  nextRun: Date.now() + 60000
 });
 s.put('jobs', { repoId: repo.id, projectId: project.id, authorId: operator.id, workflowId: wf.id, status: 'completed', title: 'Old run' });

 const wfThread = conv.projectConversationSession(operator.id, operatorDevice.id, project.id, undefined, true);
 const wfRun = s.put('workspaceTurns', { sessionId: wfThread.id, projectId: project.id, authorId: operator.id, deviceId: operatorDevice.id, connectionId: connection.id, model: 'fixture', allowEdits: false, allowCommands: false, status: 'running' });
 const wfTools = workspaceRuntime.workspaceTools(wfRun, undefined, new AbortController().signal);
 const invokeWf = (name: string, args: any) => wfTools.find((t: any) => t.name === name)!.execute('wf', args);

 const watchRes = JSON.parse((await invokeWf('watch_jobs', { workflowIds: [wf.id], resumeMessage: 'Check nightly test run' })).content[0].text);
 assert.equal(watchRes.status, 'watching');

 // List & cancel verification on a separate watch
 const cancelWatch = JSON.parse((await invokeWf('watch_jobs', { workflowIds: [wf.id], resumeMessage: 'Will cancel' })).content[0].text);
 const listed = JSON.parse((await invokeWf('watch_jobs', { action: 'list' })).content[0].text);
 assert.equal(listed.watches.filter((w: any) => w.status === 'watching').length, 2);
 await invokeWf('watch_jobs', { action: 'cancel', watchId: cancelWatch.watchId });
 assert.equal(s.get('agentWatches', cancelWatch.watchId)?.status, 'cancelled');

 s.put('workspaceTurns', { id: wfRun.id, status: 'completed' });

 // Trigger new scheduled job and complete it -> triggers continuation turn
 const newSchedJob = jobs.enqueue({ repoId: repo.id, workflowId: wf.id, title: wf.name, kind: 'test' }, operator);
 assert.equal(s.get('agentWatches', watchRes.watchId)?.status, 'watching');
 s.put('jobs', { id: newSchedJob.id, status: 'completed', result: 'Nightly checks passed' });

 const wfResumed = await until(() =>
  s.all('workspaceTurns').find(r => r.sessionId === wfThread.id && r.watchId === watchRes.watchId && r.status === 'completed')
 );
 assert.equal(wfResumed.watchDepth, 1);

 // 2. Pipeline + workspace subagent watch + revocation guard
 const ch = s.put('changes', { repoId: repo.id, projectId: project.id, title: 'Watched pipeline', source: 'relay/wp', target: 'main', status: 'open', conflict: false });
 const p = s.put('changePipelines', { id: ch.id, changeId: ch.id, repoId: repo.id, projectId: project.id, status: 'running', stage: 'implement', mode: 'adaptive' });
 const sub = workspaceRuntime.createSession(owner.id, ownerDevice.id, project.id, { title: 'Watched subagent' });
 const subTurn = s.put('workspaceTurns', { sessionId: sub.id, projectId: project.id, status: 'running' });

 const chThread = conv.projectConversationSession(operator.id, operatorDevice.id, project.id, ch.id, true);
 const chRun = s.put('workspaceTurns', { sessionId: chThread.id, projectId: project.id, authorId: operator.id, deviceId: operatorDevice.id, connectionId: connection.id, model: 'fixture', allowEdits: false, allowCommands: false, status: 'running' });
 const chTools = workspaceRuntime.workspaceTools(chRun, undefined, new AbortController().signal);
 const chWatch = JSON.parse((await chTools.find((t: any) => t.name === 'watch_jobs')!.execute('cw', {
  pipelineIds: [p.id],
  subagentSessionIds: [sub.id],
  resumeMessage: 'Continue after pipeline and subagent finish'
 })).content[0].text);
 s.put('workspaceTurns', { id: chRun.id, status: 'completed' });

 // Settle pipeline first -> still waiting on subagent
 s.put('changePipelines', { id: p.id, status: 'ready', reason: null });
 await new Promise(r => setTimeout(r, 60));
 assert.equal(s.get('agentWatches', chWatch.watchId)?.status, 'watching');

 // Settle subagent -> watch triggers
 s.put('workspaceTurns', { id: subTurn.id, status: 'completed' });
 s.put('workspaceSessions', { id: sub.id, status: 'idle' });
 const chResumed = await until(() =>
  s.all('workspaceTurns').find(r => r.sessionId === chThread.id && r.watchId === chWatch.watchId && r.status === 'completed')
 );
 assert.ok(chResumed);

 // 3. Revoked membership must fail watch instead of running turn
 const revokedThread = conv.projectConversationSession(operator.id, operatorDevice.id, project.id, undefined, true);
 const revokedRun = s.put('workspaceTurns', { sessionId: revokedThread.id, projectId: project.id, authorId: operator.id, deviceId: operatorDevice.id, connectionId: connection.id, model: 'fixture', allowEdits: false, allowCommands: false, status: 'running' });
 const revokedJob = s.put('jobs', { repoId: repo.id, projectId: project.id, authorId: operator.id, status: 'running', title: 'Revoke check' });
 const revWatch = JSON.parse((await workspaceRuntime.workspaceTools(revokedRun, undefined, new AbortController().signal)
  .find((t: any) => t.name === 'watch_jobs')!.execute('rw', { jobIds: [revokedJob.id], resumeMessage: 'Must not run' })).content[0].text);
 s.put('workspaceTurns', { id: revokedRun.id, status: 'completed' });
 s.put('users', { id: operator.id, projects: [] });
 s.put('jobs', { id: revokedJob.id, status: 'completed' });
 await until(() => s.get('agentWatches', revWatch.watchId)?.status === 'failed');
 assert.equal(s.all('workspaceTurns').filter(r => r.watchId === revWatch.watchId).length, 0);
 s.put('users', { id: operator.id, projects: [project.id] });
});

test('workspace project agent tools check_subagents and check_jobs inspect subagents and project jobs non-blockingly and enforce project scope', async () => {
 const parent = workspaceRuntime.createSession(owner.id, ownerDevice.id, project.id, { title: 'Parent Workspace Agent' });
 const child = workspaceRuntime.createSession(owner.id, ownerDevice.id, project.id, { title: 'Child Subagent', parentSessionId: parent.id });
 s.put('workspaceTurns', { sessionId: child.id, projectId: project.id, status: 'completed', message: 'Check files' });
 s.event(child.id, 'result', { turnId: 't1', agentName: 'Orchestra', text: 'Subagent finished inspection' });
 workspaceRuntime.communicate(owner.id, ownerDevice.id, child.id, parent.id, 'Child report');

 const foreignSession = workspaceRuntime.createSession(outsider.id, s.put('devices', { userId: outsider.id }).id, otherProject.id, { title: 'Foreign workspace' });
 const foreignJob = s.put('jobs', { repoId: otherRepo.id, projectId: otherProject.id, authorId: outsider.id, status: 'completed', title: 'Foreign workspace job' });
 const localJob = s.put('jobs', { repoId: repo.id, projectId: project.id, authorId: owner.id, status: 'completed', title: 'Local project job', result: 'Local result' });

 const turn = s.put('workspaceTurns', { sessionId: parent.id, projectId: project.id, authorId: owner.id, deviceId: ownerDevice.id, status: 'running', connectionId: connection.id });
 const tools = workspaceRuntime.workspaceTools(turn, undefined, new AbortController().signal);
 assert.equal(tools[0].name, 'list_files', 'Preserve tools[0] as list_files');

 const invoke = async (name: string, args: any = {}) => JSON.parse((await tools.find(t => t.name === name)!.execute('w', args)).content[0].text);

 const subRes = await invoke('check_subagents', {});
 assert.equal(subRes.summary.total, 1);
 assert.equal(subRes.summary.allDone, true);
 assert.equal(subRes.subagents[0].id, child.id);
 assert.equal(subRes.subagents[0].deliveries.length, 1);

 const jobsRes = await invoke('check_jobs', {});
 assert.ok(jobsRes.jobs.some((j: any) => j.id === localJob.id));
 assert.ok(!jobsRes.jobs.some((j: any) => j.id === foreignJob.id));

 await assert.rejects(() => invoke('check_subagents', { sessionId: foreignSession.id }), /access denied/);
 await assert.rejects(() => invoke('check_jobs', { jobIds: [foreignJob.id] }), /access denied/);

 s.put('workspaceTurns', { id: turn.id, status: 'completed' });
});

test('check_jobs bounds large admin action results, watches, and total list sizes while preserving summary counts', async () => {
 const thread = workspaceRuntime.createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { title: 'Bounded actions' });
 const run = s.put('workspaceTurns', {
  sessionId: thread.id,
  projectId: s.GLOBAL_WORKSPACE_PROJECT_ID,
  authorId: owner.id,
  deviceId: ownerDevice.id,
  connectionId: connection.id,
  model: 'fixture',
  allowEdits: false,
  allowCommands: false,
  status: 'running'
 });
 const hugeResult = 'HOST_STDOUT_LINE_'.repeat(3500); // ~59 KB
 for (let i = 0; i < 30; i++) {
  s.put('adminActions', {
   workspaceSessionId: thread.id,
   authorId: owner.id,
   reason: `Action ${i}`,
   action: { kind: 'host', command: `echo ${i}`, cwd: root },
   status: i === 0 ? 'awaiting_approval' : 'completed',
   result: i === 0 ? undefined : hugeResult
  });
 }
 const tools = workspaceRuntime.workspaceTools(run, undefined, new AbortController().signal);
 const checkJobsTool = tools.find(t => t.name === 'check_jobs')!;
 const res = JSON.parse((await checkJobsTool.execute('call_bounded', {})).content[0].text);

 assert.equal(res.summary.pendingApprovals, 1, 'summary must still count all actions');
 assert.equal(res.actions.length, 25, 'actions array must be capped');
 assert.equal(res.actions[0].status, 'awaiting_approval', 'active/awaiting_approval actions must sort first');
 assert.equal(res.truncated, true);
 assert.equal(res.totalCounts.actions, 30);
 const completedAction = res.actions.find((a: any) => a.status === 'completed');
 assert.ok(completedAction.resultTruncated, 'large action.result must be truncated');
 assert.ok(completedAction.result.length <= 305);

 s.put('workspaceTurns', { id: run.id, status: 'completed' });
});

test('resumeAgentJob wakes linked paused/blocked pipeline atomically, buildJobCounts tracks active subagents, and PIPELINE_STAGES order matches', async () => {
  const { resumeAgentJob, checkAgentJobs, createAgentJobTools } = await import('../src/server/agent-jobs.js');
  const { PIPELINE_STAGES } = await import('../src/server/pipeline-stages.js');

  // 1. PIPELINE_STAGES canonical order in resume_pipeline schema
  const thread = conv.projectConversationSession(owner.id, ownerDevice.id, project.id, undefined, true);
  const run = s.put('workspaceTurns', { sessionId: thread.id, projectId: project.id, authorId: owner.id, deviceId: ownerDevice.id, status: 'running' });
  const tools = createAgentJobTools(
    { kind: 'workspace', projectId: project.id, threadId: thread.id, runId: run.id, userId: owner.id, deviceId: ownerDevice.id },
    { connectionId: connection.id, model: 'fixture' },
    () => owner,
    (name, description, parameters, fn) => ({ name, description, parameters, execute: (_id: string, a: any) => fn(a) })
  );
  const resumePipeTool = tools.find((t: any) => t.name === 'resume_pipeline');
  assert.deepEqual(resumePipeTool.parameters.properties.stage.anyOf.map((x: any) => x.const), [...PIPELINE_STAGES]);

  // 2. resumeAgentJob transitions linked paused/blocked changePipelines back to running
  const cr = s.put('changes', { repoId: repo.id, projectId: project.id, title: 'Resume pipeline job', source: 'feat/r', target: 'main', sourceSha: 's1', targetSha: 't1', status: 'open' });
  const pipeJob = s.put('jobs', { repoId: repo.id, projectId: project.id, changeId: cr.id, authorId: owner.id, kind: 'implement', title: 'Impl', prompt: 'Do it', status: 'failed', error: 'Transient', pipelineId: cr.id, connectionId: connection.id, model: 'fixture' });
  s.put('changePipelines', {
    id: cr.id,
    changeId: cr.id,
    repoId: repo.id,
    projectId: project.id,
    authorId: owner.id,
    runId: 'run-1',
    settings: { mode: 'fixed' },
    status: 'paused',
    stage: 'implement',
    mode: 'fixed',
    currentJobId: pipeJob.id,
    reason: 'Task did not complete: failed',
    finished: new Date().toISOString(),
    evidence: [{ runId: 'run-1', stage: 'implement', jobId: pipeJob.id, status: 'failed' }]
  });
  resumeAgentJob(
    { kind: 'workspace', projectId: project.id, threadId: thread.id, runId: run.id, userId: owner.id, deviceId: ownerDevice.id },
    { jobId: pipeJob.id, prompt: 'Retry now' },
    () => owner
  );
  const updatedPipe = s.get('changePipelines', cr.id)!;
  assert.equal(updatedPipe.status, 'running');
  assert.equal(updatedPipe.reason, null);
  assert.equal(updatedPipe.finished, null);
  assert.equal(updatedPipe.evidence.length, 0);
  assert.equal(s.get('jobs', pipeJob.id)?.status, 'queued');

  // Complete resumed job and advance pipeline cleanly
  s.put('jobs', { id: pipeJob.id, status: 'completed', result: 'Done', sourceSha: 's1', targetSha: 't1' });
  pipeline.advanceChangePipelines({
    enqueue(input: any, actor: any) {
      return s.put('jobs', { ...input, authorId: actor.id, status: 'queued' });
    }
  });
  const advanced = s.get('changePipelines', cr.id)!;
  assert.equal(advanced.stage, 'review');
  assert.equal(advanced.status, 'running');
  s.del('changePipelines', cr.id);

  // 3. buildJobCounts tracks active subagents in hasActiveWork / allDone / subagentsAllDone
  const wsParent = workspaceRuntime.createSession(owner.id, ownerDevice.id, project.id, { title: 'Subagent count parent' });
  const wsChild = workspaceRuntime.createSession(owner.id, ownerDevice.id, project.id, { title: 'Subagent count child', parentSessionId: wsParent.id });
  s.put('workspaceSessions', { id: wsChild.id, status: 'running' });
  const wsChildTurn = s.put('workspaceTurns', { sessionId: wsChild.id, projectId: project.id, status: 'running', message: 'Working' });
  const activeCheck = checkAgentJobs({ kind: 'workspace', projectId: project.id, threadId: wsParent.id, runId: 'r', userId: owner.id, deviceId: ownerDevice.id }, { scope: 'thread' });
  assert.equal(activeCheck.summary.activeSubagents, 1);
  assert.equal(activeCheck.summary.hasActiveWork, true);
  assert.equal(activeCheck.summary.allDone, false);
  assert.equal(activeCheck.summary.subagentsAllDone, false);

  s.put('workspaceTurns', { id: wsChildTurn.id, status: 'completed' });
  s.put('workspaceSessions', { id: wsChild.id, status: 'idle' });
  const settledCheck = checkAgentJobs({ kind: 'workspace', projectId: project.id, threadId: wsParent.id, runId: 'r', userId: owner.id, deviceId: ownerDevice.id }, { scope: 'thread' });
  assert.equal(settledCheck.summary.activeSubagents, 0);
  assert.equal(settledCheck.summary.hasActiveWork, false);
  assert.equal(settledCheck.summary.allDone, true);
  assert.equal(settledCheck.summary.subagentsAllDone, true);

  s.put('workspaceTurns', { id: run.id, status: 'completed' });
});

test('processWatches does not strand watches as triggered when startResumedTurn throws transient or permanent errors', async () => {
  const { registerWatchHandler, processWatches } = await import('../src/server/agent-jobs.js');
  const watchChange = s.put('changes', { repoId: repo.id, projectId: project.id, title: 'Watch error change', source: 'feat/w', target: 'main', sourceSha: 's1', targetSha: 't1', status: 'open' });
  const thread = conv.projectConversationSession(owner.id, ownerDevice.id, project.id, watchChange.id, true);
  const jobDone = s.put('jobs', { repoId: repo.id, projectId: project.id, authorId: owner.id, status: 'completed', title: 'Done' });

  let mode: 'restart' | 'ok' | 'fatal' = 'restart';
  let calls = 0;
  const prevHandler = registerWatchHandler('workspace', {
    isThreadBusy: () => false,
    startResumedTurn: () => {
      calls++;
      if (mode === 'restart') throw Error('Service is restarting; retry in a moment');
      if (mode === 'fatal') throw Error('Permanent handler failure');
    }
  });

  const w1 = s.put('agentWatches', {
    kind: 'workspace',
    threadId: thread.id,
    projectId: project.id,
    authorId: owner.id,
    deviceId: ownerDevice.id,
    connectionId: connection.id,
    model: 'fixture',
    jobIds: [jobDone.id],
    pipelineIds: [],
    workflowIds: [],
    subagentSessionIds: [],
    actionIds: [],
    releaseIds: [],
    baselineJobIds: [],
    includeChildren: true,
    mode: 'all',
    resumeMessage: 'Resume after watch',
    status: 'watching'
  });

  await processWatches();
  assert.equal(calls, 1);
  assert.equal(s.get('agentWatches', w1.id)?.status, 'watching', 'Transient restart error must keep watch in watching');

  mode = 'ok';
  await processWatches();
  assert.equal(calls, 2);
  assert.equal(s.get('agentWatches', w1.id)?.status, 'triggered');

  const w2 = s.put('agentWatches', {
    kind: 'workspace',
    threadId: thread.id,
    projectId: project.id,
    authorId: owner.id,
    deviceId: ownerDevice.id,
    connectionId: connection.id,
    model: 'fixture',
    jobIds: [jobDone.id],
    pipelineIds: [],
    workflowIds: [],
    subagentSessionIds: [],
    actionIds: [],
    releaseIds: [],
    baselineJobIds: [],
    includeChildren: true,
    mode: 'all',
    resumeMessage: 'Fail watch',
    status: 'watching'
  });

  mode = 'fatal';
  await processWatches();
  assert.equal(s.get('agentWatches', w2.id)?.status, 'failed');
  if (prevHandler) registerWatchHandler('workspace', prevHandler);
  s.del('agentWatches', w1.id);
  s.del('agentWatches', w2.id);
});

test('agent resume revalidates execution inputs, author access and device under the write lock', async () => {
  const { resumeAgentJob } = await import('../src/server/agent-jobs.js');
  const author = s.put('users', { name: 'Temporary author', role: 'operator', projects: [project.id] });
  const device = s.put('devices', { userId: owner.id });
  const scope = { kind: 'workspace' as const, projectId: project.id, threadId: 'thread', runId: 'run', userId: owner.id, deviceId: device.id };
  const makeJob = () => s.put('jobs', { repoId: repo.id, projectId: project.id, authorId: author.id, kind: 'review', title: 'Resume race', status: 'failed', connectionId: connection.id, model: 'fixture' });
  for (const change of ['worktree', 'model', 'author-access', 'device']) {
    s.put('users', { id: author.id, projects: [project.id] });
    s.put('devices', { id: device.id, userId: owner.id });
    const job = makeJob();
    let calls = 0;
    assert.throws(() => resumeAgentJob(scope, { jobId: job.id }, () => {
      if (++calls === 2) {
        if (change === 'worktree') s.put('jobs', { id: job.id, worktreePruned: true });
        if (change === 'model') s.put('jobs', { id: job.id, model: 'changed' });
        if (change === 'author-access') s.put('users', { id: author.id, projects: [] });
        if (change === 'device') s.del('devices', device.id);
      }
      return owner;
    }), /Job changed|Project access denied/);
    assert.equal(s.get('jobs', job.id)?.status, 'failed');
  }
});

test('resumeAgentJob, resumeAgentPipeline, and POST /api/jobs accept MAX_JOB_PROMPT_CHARS and reject +1', async () => {
  const { resumeAgentJob, resumeAgentPipeline } = await import('../src/server/agent-jobs.js');
  const { createApp } = await import('../src/server/app.js');
  const maxPrompt = 'J_START-' + 'p'.repeat(MAX_JOB_PROMPT_CHARS - 14) + '-J_END';
  const overPrompt = 'p'.repeat(MAX_JOB_PROMPT_CHARS + 1);
  assert.equal(maxPrompt.length, MAX_JOB_PROMPT_CHARS);

  const scope = {
    kind: 'workspace' as const,
    projectId: project.id,
    threadId: 'thread-limits',
    runId: 'run-limits',
    userId: owner.id,
    deviceId: ownerDevice.id
  };

  // resumeAgentJob boundary
  const failedJob = s.put('jobs', {
    repoId: repo.id,
    projectId: project.id,
    authorId: owner.id,
    kind: 'review',
    title: 'Resume limit job',
    status: 'failed',
    connectionId: connection.id,
    model: 'fixture'
  });
  assert.throws(() => resumeAgentJob(scope, { jobId: failedJob.id, prompt: overPrompt }, () => owner));
  resumeAgentJob(scope, { jobId: failedJob.id, prompt: maxPrompt }, () => owner);
  assert.equal(s.get('jobs', failedJob.id)?.resumePrompt, maxPrompt);

  // resumeAgentPipeline boundary
  const sha = await g.revision(repo, 'main');
  const change = s.put('changes', {
    repoId: repo.id,
    projectId: project.id,
    title: 'Resume pipeline limit',
    source: 'main',
    target: 'main',
    sourceSha: sha,
    targetSha: sha,
    status: 'open',
    conflict: false
  });
  pipeline.startChangePipeline(change.id, { mode: 'adaptive', initialStage: 'implement' }, owner);
  s.put('changePipelines', { id: change.id, status: 'paused', currentJobId: null });
  assert.throws(() => resumeAgentPipeline(scope, { changeId: change.id, stage: 'implement', prompt: overPrompt }, () => owner));
  resumeAgentPipeline(scope, { changeId: change.id, stage: 'implement', prompt: maxPrompt }, () => owner);
  const resumedPipeline = s.get('changePipelines', change.id)!;
  assert.equal(resumedPipeline.nextPrompt, maxPrompt);
  assert.equal(resumedPipeline.decisions.at(-1).reason, maxPrompt.slice(0, 2000));

  // POST /api/jobs boundary
  const app = await createApp();
  const { token } = s.redeemInvite(s.issueInvite(owner.id).token, 'Limit Check Device');
  let createdJobId: string | undefined;
  try {
    const okRes = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: { authorization: `Bearer ${token}` },
      payload: { repoId: repo.id, title: 'Large prompt job', prompt: maxPrompt, kind: 'review', connectionId: connection.id, model: 'fixture' }
    });
    assert.equal(okRes.statusCode, 200, okRes.body);
    const created = okRes.json();
    createdJobId = created.id;
    assert.equal(created.prompt, maxPrompt);

    const badRes = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: { authorization: `Bearer ${token}` },
      payload: { repoId: repo.id, title: 'Over limit job', prompt: overPrompt, kind: 'review', connectionId: connection.id, model: 'fixture' }
    });
    assert.equal(badRes.statusCode, 400);
  } finally {
    await app.close();
    if (createdJobId) s.del('jobs', createdJobId);
    s.del('jobs', failedJob.id);
    s.del('changePipelines', change.id);
    s.del('changes', change.id);
  }
});
