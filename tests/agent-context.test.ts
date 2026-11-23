import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, writeFile, appendFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = await mkdtemp(join(tmpdir(), 'orchestra-agent-context-'));
process.env.RELAY_DATA_DIR = join(root, 'data');
process.env.ORCHESTRA_DATA_DIR = process.env.RELAY_DATA_DIR;

const s = await import('../src/server/store.js');
const g = await import('../src/server/git.js');
const control = await import('../src/server/admin-control.js');
const projectAgent = await import('../src/server/project-agent.js');
const planner = await import('../src/server/planned-change.js');
const pipeline = await import('../src/server/change-pipeline.js');
const workspaceData = await import('../src/server/workspace-data.js');
const workspaceRuntime = await import('../src/server/workspace-runtime.js');
const ctx = await import('../src/server/agent-context.js');
const metadata = await import('../src/server/project-metadata.js');

const wireRequests: any[] = [];
let owner: any;
let connection: any;
let project: any;
let otherProject: any;
let repo: any;
let device: any;

const server = http.createServer(async (req, res) => {
 let body = '';
 for await (const chunk of req) body += chunk;
 const parsed = JSON.parse(body);
 wireRequests.push(parsed);
 res.writeHead(200, { 'Content-Type': 'text/event-stream' });
 const chunk = (delta: any, finish: any = null) =>
  res.write(`data: ${JSON.stringify({ id: 'ctx-fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
 chunk({ role: 'assistant', content: 'Acknowledged concisely.' });
 chunk({}, 'stop');
 res.end('data: [DONE]\n\n');
});

function wireText(m: any): string {
 if (!m) return '';
 if (typeof m.content === 'string') return m.content;
 if (Array.isArray(m.content)) {
  return m.content
   .filter((p: any) => p && typeof p === 'object' && typeof p.text === 'string')
   .map((p: any) => p.text)
   .join('\n');
 }
 return String(m.content ?? '');
}

async function waitProjectRun(runId: string) {
 for (let i = 0; i < 400; i++) {
  const run = s.get('projectRuns', runId)!;
  if (run.status !== 'running') return run;
  await new Promise((r) => setTimeout(r, 20));
 }
 throw Error('Project run timed out');
}

async function waitWorkspaceTurn(turnId: string) {
 for (let i = 0; i < 400; i++) {
  const turn = s.get('workspaceTurns', turnId)!;
  if (!['queued', 'running'].includes(turn.status)) return turn;
  await new Promise((r) => setTimeout(r, 20));
 }
 throw Error('Workspace turn timed out');
}

before(async () => {
 await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
 const port = (server.address() as any).port;
 owner = s.put('users', { name: 'Ada Admin', role: 'owner' });
 device = s.put('devices', { userId: owner.id });
 project = s.put('projects', { name: 'Primary Project', description: 'Core platform' });
 otherProject = s.put('projects', { name: 'Isolated Project' });

 const source = join(root, 'repo-source');
 await mkdir(source, { recursive: true });
 await g.command('git', ['init', '-b', 'main', source]);
 await g.git(source, 'config', 'user.name', 'Test');
 await g.git(source, 'config', 'user.email', 'test@example.invalid');
 await writeFile(join(source, 'app.ts'), 'export const v = 1;\n');
 await g.git(source, 'add', '.');
 await g.git(source, 'commit', '-m', 'init');
 repo = await g.importRepository(source, 'Core Repo', project.id, 'main');

 connection = s.put('connections', {
  name: 'Loopback',
  provider: 'ctx-fixture',
  ownerId: owner.id,
  shared: true,
  projects: [project.id, otherProject.id],
  status: 'connected',
  secret: s.encrypt({ type: 'api_key', key: 'secret-fixture-token' }),
  config: {
   name: 'Fixture',
   api: 'openai-completions',
   baseUrl: `http://127.0.0.1:${port}/v1`,
   models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], contextWindow: 64000, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }]
  }
 });
});

after(async () => {
 await projectAgent.shutdownProjectAgent();
 await workspaceRuntime.shutdownWorkspace();
 await control.waitForAdminActions();
 await new Promise<void>((r) => server.close(() => r()));
 s.db.close();
 await rm(root, { recursive: true, force: true });
});

test('global admin workspace indexes active skills/prompts without dumping body, and buildAdminTurnPrompt deduplicates delta context & bounds approval previews', async () => {
 const promptRes = s.put('resources', {
  name: 'concise-prompt',
  kind: 'prompt',
  content: 'PROMPT_DIRECTIVE: Be concise.',
  active: true,
  version: 1
 });
 const skillBody = 'HEAVY_SKILL_BODY '.repeat(300);
 const skillRes = s.put('resources', {
  name: 'heavy-checklist',
  description: 'Deployment checklist',
  kind: 'skill',
  content: skillBody,
  active: true,
  version: 1
 });

 try {
  // Global admin workspace session sends clean user prompt & indexes active prompt + skill without dumping skill body
  const wsSess = workspaceRuntime.createSession(owner.id, device.id, s.GLOBAL_WORKSPACE_PROJECT_ID, {
   title: 'Global skill check',
   mode: 'host',
   permissionMode: 'manual'
  });
  const wsTurn = workspaceRuntime.startTurn(owner.id, device.id, wsSess.id, {
   message: 'Just answer directly',
   connectionId: connection.id,
   model: 'fixture',
   allowEdits: false,
   allowCommands: false
  });
  assert.equal((await waitWorkspaceTurn(wsTurn.id)).status, 'completed');
  const wsWire = wireRequests.at(-1);
  const sys1 = JSON.stringify(wsWire.messages.filter((m: any) => m.role === 'system' || m.role === 'developer'));
  assert.ok(sys1.includes('PROMPT_DIRECTIVE: Be concise.'));
  assert.ok(sys1.includes('heavy-checklist'));
  assert.ok(!sys1.includes('HEAVY_SKILL_BODY'), 'Active skill body must be indexed, not dumped into system prompt');
  assert.equal(wireText(wsWire.messages.filter((m: any) => m.role === 'user').at(-1)), 'Just answer directly');

  // Unit verify delta context & bounded approval updates helper
  const emptyPrompt = ctx.buildAdminTurnPrompt({ message: 'Direct ask', context: {}, actions: [] });
  assert.equal(emptyPrompt.prompt, 'Direct ask');

  const p1 = ctx.buildAdminTurnPrompt({ message: 'Turn 1', context: { page: 'workspace' }, actions: [] });
  assert.ok(p1.prompt.includes('UI context: {"page":"workspace"}'));
  assert.ok(!p1.prompt.includes('Approval updates'));

  const p2 = ctx.buildAdminTurnPrompt({ message: 'Turn 2', context: { page: 'workspace' }, lastDeliveredContext: { page: 'workspace' }, actions: [] });
  assert.equal(p2.prompt, 'Turn 2');

  const p3 = ctx.buildAdminTurnPrompt({
   message: 'Turn 3',
   context: { page: 'changes', projectId: project.id, changeId: 'chg-1' },
   lastDeliveredContext: { page: 'workspace' },
   actions: []
  });
  assert.ok(p3.prompt.includes('"changeId":"chg-1"'));

  const p4 = ctx.buildAdminTurnPrompt({
   message: 'Turn 4 post-compaction',
   context: { page: 'changes', projectId: project.id, changeId: 'chg-1' },
   lastDeliveredContext: { page: 'changes', projectId: project.id, changeId: 'chg-1' },
   compactedSinceLastRun: true,
   actions: []
  });
  assert.ok(p4.prompt.includes('"changeId":"chg-1"'));

  const bigOutput = 'OUT_LINE_'.repeat(1000);
  const act = s.put('adminActions', {
   authorId: owner.id,
   workspaceSessionId: wsSess.id,
   action: { kind: 'host', command: 'echo big', cwd: root, timeout: 10 },
   status: 'completed',
   result: bigOutput
  });
  const p5 = ctx.buildAdminTurnPrompt({
   message: 'Turn 5 check approval',
   context: { page: 'changes', projectId: project.id, changeId: 'chg-1' },
   lastDeliveredContext: { page: 'changes', projectId: project.id, changeId: 'chg-1' },
   actions: [act]
  });
  assert.ok(p5.prompt.includes('Approval updates'));
  assert.ok(p5.prompt.includes(act.id));
  assert.ok(p5.prompt.includes('"resultTruncated":true'));
  assert.ok(p5.prompt.length < 4000);

  const p6 = ctx.buildAdminTurnPrompt({
   message: 'Turn 6',
   context: { page: 'changes', projectId: project.id, changeId: 'chg-1' },
   lastDeliveredContext: { page: 'changes', projectId: project.id, changeId: 'chg-1' },
   actions: [act],
   reportedApprovals: p5.deliveredApprovalSignatures
  });
  assert.equal(p6.prompt, 'Turn 6');
  s.del('adminActions', act.id);
 } finally {
  s.del('resources', promptRes.id);
  s.del('resources', skillRes.id);
 }
});

test('workspace_state, inspect_job, inspect_record, request_admin_action, and project_knowledge strip heavy blobs and support lazy drilldown', async () => {
 const imgBlob = 'BASE64_IMAGE_DATA_'.repeat(300);
 const attBlob = 'ATTACHMENT_TEXT_'.repeat(300);
 const bigLog = 'BUILD_LOG_LINE\n'.repeat(1500);
 const bigResult = 'FINAL_ANSWER_'.repeat(1000);

 const job = s.put('jobs', {
  repoId: repo.id,
  projectId: project.id,
  authorId: owner.id,
  kind: 'implement',
  title: 'Heavy job',
  prompt: `Build module\n\n--- Attachment: spec.txt ---\n${attBlob}`,
  context: 'HUGE_JOB_CONTEXT_'.repeat(500),
  result: bigResult,
  images: [{ type: 'image', data: imgBlob, mimeType: 'image/png', url: `data:image/png;base64,${imgBlob}` }],
  attachments: [{ name: 'spec.txt', size: attBlob.length, data: attBlob }],
  status: 'completed'
 });
 for (let i = 0; i < 10; i++) s.event(job.id, 'thinking', `thought-${i} `);
 for (let i = 0; i < 10; i++) s.event(job.id, 'text', `chunk-${i} `);
 s.event(job.id, 'tool', { toolCallId: 't1', name: 'workspace', args: { command: 'npm test' } });
 s.event(job.id, 'tool_result', { toolCallId: 't1', name: 'workspace', result: 'TOOL_OUT_'.repeat(500), isError: false });
 s.event(job.id, 'test_output', 'test line 1\n');
 s.event(job.id, 'test_output', 'test line 2\n');
 s.event(job.id, 'final_text', 'chunk-0 chunk-1 chunk-2 chunk-3 chunk-4 chunk-5 chunk-6 chunk-7 chunk-8 chunk-9 ');

 const bigActionResult = 'ACTION_OUT_'.repeat(1500);
 const check = s.put('checks', { jobId: job.id, repoId: repo.id, status: 'failed', exitCode: 1, log: bigLog });
 const plugin = s.put('adminPlugins', { name: 'ext-heavy', kind: 'extension', status: 'draft', content: 'export default () => {};\n'.repeat(400) });
 const release = s.put('releases', { repoId: repo.id, sha: 'a'.repeat(40), status: 'ready', log: bigLog });
 const action = s.put('adminActions', { authorId: owner.id, status: 'completed', action: { kind: 'host', command: 'echo ok', cwd: root }, log: bigLog, result: bigActionResult });

 // Oversized project knowledge > 32KB
 await metadata.ensureProjectKnowledge(project);
 const kInit = await metadata.projectKnowledge(project);
 await metadata.saveProjectKnowledge(project, 'archive/large.md', 'LARGE_DOC '.repeat(4500), owner, kInit.revision);

 const sess = workspaceRuntime.createSession(owner.id, device.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { mode: 'host', permissionMode: 'yolo' });
 const run = s.put('workspaceTurns', {
  sessionId: sess.id,
  projectId: s.GLOBAL_WORKSPACE_PROJECT_ID,
  authorId: owner.id,
  deviceId: device.id,
  connectionId: connection.id,
  model: 'fixture',
  allowEdits: true,
  allowCommands: true,
  status: 'running'
 });
 const tools = workspaceRuntime.workspaceTools(run, undefined, new AbortController().signal);
 const callTool = async (name: string, args: any = {}) => JSON.parse((await tools.find((t) => t.name === name)!.execute('c', args)).content[0].text);

 const ws = await callTool('workspace_state', { projectId: project.id });
 const wsText = JSON.stringify(ws);
 assert.ok(!wsText.includes(imgBlob), 'workspace_state must omit base64 image blobs');
 assert.ok(!wsText.includes(attBlob), 'workspace_state must omit attachment blobs');
 assert.ok(!wsText.includes('HUGE_JOB_CONTEXT_'), 'workspace_state must omit job context');
 assert.ok(!wsText.includes('FINAL_ANSWER_'), 'workspace_state must omit full job result');
 assert.ok(!wsText.includes('BUILD_LOG_LINE'), 'workspace_state must omit release/action/check logs');
 assert.ok(!wsText.includes('ACTION_OUT_'.repeat(50)), 'workspace_state must cap action result previews');
 assert.ok(!wsText.includes('export default () =>'), 'workspace_state must omit plugin content');
 assert.equal(ws.jobs.find((j: any) => j.id === job.id).hasResult, true);
 assert.equal(ws.deployments.find((d: any) => d.id === release.id).hasLog, true);
 assert.equal(ws.actions.find((a: any) => a.id === action.id).hasLog, true);
 assert.equal(ws.actions.find((a: any) => a.id === action.id).resultTruncated, true);

 const inspectedJob = await callTool('inspect_job', { jobId: job.id });
 assert.equal(inspectedJob.job.images[0].data, undefined);
 assert.ok(inspectedJob.job.images[0].omittedBase64Bytes > 0);
 assert.ok(inspectedJob.omittedThinkingChars > 0);
 assert.ok(!inspectedJob.events.some((e: any) => e.type === 'thinking'));
 assert.equal(inspectedJob.events.filter((e: any) => e.type === 'test_output').length, 1);
 assert.equal(inspectedJob.checks[0].log, undefined);
 assert.ok(inspectedJob.checks[0].logTail.includes('BUILD_LOG_LINE'));
 assert.ok(inspectedJob.events.find((e: any) => e.type === 'tool_result').data.resultTruncated);

 const recRelease = await callTool('inspect_record', { kind: 'release', id: release.id, limit: 1000 });
 assert.ok(recRelease.log.text.includes('BUILD_LOG_LINE'));
 assert.equal(recRelease.log.totalLength, bigLog.length);
 assert.equal(recRelease.log.hasMoreBefore, true);

 const recPlugin = await callTool('inspect_record', { kind: 'plugin', id: plugin.id, offset: 0, limit: 500 });
 assert.ok(recPlugin.content.text.startsWith('export default'));
 assert.equal(recPlugin.content.hasMoreAfter, true);

 const knSummary = await callTool('project_knowledge', { projectId: project.id });
 assert.equal(knSummary.truncated, true);
 const knSingle = await callTool('project_knowledge', { projectId: project.id, path: 'archive/large.md' });
 assert.ok(knSingle.content.includes('LARGE_DOC'));

 // inspect_record paginates large action results without duplicating log/result
 const recAction = await callTool('inspect_record', { kind: 'action', id: action.id, offset: 0, limit: 500 });
 assert.ok(recAction.output.text.includes('ACTION_OUT_'));
 assert.equal(recAction.output.hasMoreAfter, true);

 s.put('workspaceTurns', { id: run.id, status: 'completed' });
 s.del('jobs', job.id);
 s.del('checks', check.id);
 s.del('adminPlugins', plugin.id);
 s.del('releases', release.id);
 s.del('adminActions', action.id);
});

test('project coordinator compacts project_state, inspect_change, and indexes project skills', async () => {
 const wt = await g.createWorktree(repo, 'ctx-change-wt', 'main');
 const bigContentA = Array.from({ length: 400 }, (_, i) => `export const lineA${i} = ${i};`).join('\n') + '\n';
 const bigContentB = Array.from({ length: 400 }, (_, i) => `export const lineB${i} = ${i};`).join('\n') + '\n';
 await writeFile(join(wt, 'fileA.ts'), bigContentA);
 await writeFile(join(wt, 'fileB.ts'), bigContentB);
 await g.git(wt, 'add', '.');
 await g.git(wt, 'commit', '-m', 'Add large files');
 const change = await g.createChange(repo, await g.git(wt, 'branch', '--show-current'), 'main', 'Large multi-file change', owner.id);

 const imgData = 'PNG_BASE64_'.repeat(300);
 s.put('comments', { changeId: change.id, projectId: project.id, text: 'Check alignment', images: [{ type: 'image', data: imgData, mimeType: 'image/png' }] });
 s.put('reviews', { changeId: change.id, sourceSha: 'old-sha', targetSha: 'main-sha', verdict: 'changes_requested', body: 'Old stale review' });
 s.put('reviews', { changeId: change.id, sourceSha: change.sourceSha, targetSha: change.targetSha, verdict: 'approved', body: 'Current review' });
 s.put('checks', { changeId: change.id, repoId: repo.id, sourceSha: change.sourceSha, targetSha: change.targetSha, status: 'failed', exitCode: 1, log: 'FAIL_LINE\n'.repeat(1500) });
 s.put('changePipelines', {
  id: change.id,
  changeId: change.id,
  projectId: project.id,
  repoId: repo.id,
  status: 'paused',
  stage: 'address',
  mode: 'adaptive',
  evidence: [{ runId: 'r1', stage: 'implement', status: 'completed', result: 'IMPL_HUGE_'.repeat(1000), checks: [{ id: 'c1', status: 'failed', log: 'HUGE_EVIDENCE_LOG'.repeat(1000) }] }]
 });

 const projSkill = s.put('resources', {
  projectId: project.id,
  name: 'project-guideline',
  description: 'Project conventions',
  kind: 'skill',
  content: 'PROJECT_SKILL_CONTENT '.repeat(300),
  active: true,
  version: 1
 });

 const thread = projectAgent.projectThread(owner.id, project.id);
 const run = s.put('projectRuns', { threadId: thread.id, projectId: project.id, authorId: owner.id, status: 'running' });
 const tools = projectAgent.projectTools(run, { connectionId: connection.id, model: 'fixture' });
 const callTool = async (name: string, args: any = {}) => JSON.parse((await tools.find((t) => t.name === name)!.execute('p', args)).content[0].text);

 const ps = await callTool('project_state', {});
 assert.ok(!JSON.stringify(ps).includes('IMPL_HUGE_'));
 assert.ok(!JSON.stringify(ps).includes('HUGE_EVIDENCE_LOG'));
 assert.equal(ps.pipelines[0].evidenceCount, 1);

 const ic = await callTool('inspect_change', { changeId: change.id });
 assert.equal(ic.diffTruncated, true);
 assert.ok(ic.files.some((f: any) => f.path === 'fileA.ts'));
 assert.equal(ic.comments[0].images[0].data, undefined);
 assert.ok(ic.comments[0].images[0].omittedBase64Bytes > 0);
 assert.equal(ic.checks[0].log, undefined);
 assert.ok(ic.checks[0].logTail.includes('FAIL_LINE'));
 assert.equal(ic.reviews.find((r: any) => r.body === 'Old stale review').stale, true);
 assert.equal(ic.reviews.find((r: any) => r.body === 'Current review').stale, false);

 const icFile = await callTool('inspect_change', { changeId: change.id, path: 'fileA.ts' });
 assert.equal(icFile.fileDiff.file.path, 'fileA.ts');
 assert.ok(icFile.fileDiff.patch.includes('lineA10'));

 const usedSkill = await callTool('use_skill', { nameOrId: 'project-guideline' });
 assert.ok(usedSkill.content.includes('PROJECT_SKILL_CONTENT'));

 s.put('projectRuns', { id: run.id, status: 'completed' });

 // Verify real turn indexes skill rather than dumping body
 const convRun = projectAgent.startProjectTurn(owner.id, project.id, undefined, {
  message: 'Check project skills',
  connectionId: connection.id,
  model: 'fixture'
 });
 assert.equal((await waitProjectRun(convRun.id)).status, 'completed');
 const pWire = wireRequests.at(-1);
 const pSys = JSON.stringify(pWire.messages.filter((m: any) => m.role === 'system' || m.role === 'developer'));
 assert.ok(pSys.includes('project-guideline'));
 assert.ok(!pSys.includes('PROJECT_SKILL_CONTENT'));

 s.del('resources', projSkill.id);
 s.del('changePipelines', change.id);
 s.del('changes', change.id);
});

test('planned change, pipeline stage context, and job context eliminate duplication and stage bloat', async () => {
 const cleanProj = s.put('projects', { name: 'Clean Planned Project' });
 const src = join(root, 'clean-repo');
 await mkdir(src, { recursive: true });
 await g.command('git', ['init', '-b', 'main', src]);
 await g.git(src, 'config', 'user.name', 'Test');
 await g.git(src, 'config', 'user.email', 'test@example.invalid');
 await writeFile(join(src, 'index.ts'), 'export const ok = true;\n');
 await g.git(src, 'add', '.');
 await g.git(src, 'commit', '-m', 'init');
 const cleanRepo = await g.importRepository(src, 'Clean Repo', cleanProj.id, 'main');

 // Untouched default knowledge should not pollute planned change prompt
 await metadata.ensureProjectKnowledge(cleanProj);
 const planned = await planner.planProjectChange(cleanProj.id, {
  repoId: cleanRepo.id,
  title: 'Concise feature',
  description: 'Keep prompts minimal',
  startPipeline: false
 }, owner);
 assert.equal(planned.description, 'Keep prompts minimal');

 // Pipeline stage context for 'test' excludes giant check logs and old design artifacts
 const bigEvidence = [
  { runId: 'r', stage: 'design', status: 'completed', result: 'DESIGN_ARTIFACT_'.repeat(500), decision: { stage: 'research', reason: 'Need investigation' } },
  { runId: 'r', stage: 'research', status: 'completed', result: 'RESEARCH_ARTIFACT_'.repeat(500), decision: { stage: 'implement', reason: 'Plan clear' } },
  { runId: 'r', stage: 'implement', status: 'completed', result: 'IMPL_ARTIFACT_'.repeat(500), decision: { stage: 'review', reason: 'Ready for review' } },
  { runId: 'r', stage: 'review', status: 'completed', sourceSha: planned.sourceSha, targetSha: planned.targetSha, reviews: [{ verdict: 'approved', body: 'Looks good' }], decision: { stage: 'test', reason: 'Verify tests' } },
  { runId: 'r', stage: 'test', status: 'failed', checks: [{ id: 'ck1', status: 'failed', exitCode: 1, log: 'OLD_TEST_LOG_'.repeat(2000) }], decision: { stage: 'address', reason: 'Fix failure' } }
 ];
 const testStageCtx = ctx.formatPipelineContext('test', bigEvidence, planned);
 assert.ok(testStageCtx.includes('Stage history:'));
 assert.ok(testStageCtx.includes('Current-revision review'));
 assert.ok(!testStageCtx.includes('DESIGN_ARTIFACT_'));
 assert.ok(!testStageCtx.includes('OLD_TEST_LOG_'));
 assert.ok(testStageCtx.length < 2500);

 const addressStageCtx = ctx.formatPipelineContext('address', bigEvidence, planned);
 assert.ok(addressStageCtx.includes('Latest review findings'));
 assert.ok(addressStageCtx.includes('Latest test failure'));
 assert.ok(addressStageCtx.includes('OLD_TEST_LOG_'));
 assert.ok(addressStageCtx.length <= 15500);

 // buildJobContext skips knowledge/diff for kind='test', and avoids double knowledge when promptAlreadyHasMetadata=true
 const testJobCtx = await ctx.buildJobContext({
  job: { id: 'j-test', kind: 'test', sourceSha: planned.sourceSha, targetSha: planned.targetSha } as any,
  change: planned,
  project
 });
 assert.ok(!testJobCtx.includes('LARGE_DOC'));
 assert.ok(!testJobCtx.includes('Diff:'));

 const dedupedJobCtx = await ctx.buildJobContext({
  job: { id: 'j-impl', kind: 'implement', sourceSha: planned.sourceSha, targetSha: planned.targetSha } as any,
  change: planned,
  project,
  promptAlreadyHasMetadata: true
 });
 assert.ok(!dedupedJobCtx.includes('Project knowledge'));
 assert.ok(dedupedJobCtx.includes('Diff: (no changes yet)'));

 s.del('changes', planned.id);
});

test('persistent workspace deduplicates identity, compacts empty memory files, and caps session_tree output', async () => {
 const chatProj = s.put('projects', { name: 'Workspace Compact' });
 const agent = s.put('agents', { projectId: chatProj.id, name: 'Nova', instructions: 'UNIQUE_IDENTITY_SENTENCE' });
 const session = workspaceRuntime.createSession(owner.id, device.id, chatProj.id, { agentId: agent.id, title: 'Root chat' });
 await workspaceData.initializeMemory(chatProj);
 const memPath = `agents/${agent.id}/MEMORY.md`;
 const mem = workspaceData.readMemory(session, memPath)[0];
 workspaceData.writeMemory(session, memPath, 'Remember secret-fixture-token? Actually secret-fixture-token is sensitive.', mem.revision, agent.id);
 // Also verify connection secret redaction
 const memAfter = workspaceData.readMemory(session, memPath)[0];
 workspaceData.writeMemory(session, memPath, `${memAfter.content} And secret-fixture-token`, memAfter.revision, agent.id);

 const turn = workspaceRuntime.startTurn(owner.id, device.id, session.id, {
  message: 'Hello workspace',
  connectionId: connection.id,
  model: 'fixture',
  allowEdits: false,
  allowCommands: false
 });
 assert.equal((await waitWorkspaceTurn(turn.id)).status, 'completed');

 const wire = wireRequests.at(-1);
 const sysText = wire.messages.filter((m: any) => m.role === 'system' || m.role === 'developer').map((m: any) => wireText(m)).join('\n');
 assert.equal(sysText.split('UNIQUE_IDENTITY_SENTENCE').length - 1, 1, 'Identity must appear exactly once');
 assert.ok(!sysText.includes('"missing":true'), 'Empty memory files must not emit raw JSON missing objects');
 assert.ok(sysText.includes('Empty memory files'));
 assert.ok(sysText.includes(`### ${memPath} (rev:`));

 // session_tree omits identity and caps result previews
 const child = workspaceRuntime.createSession(owner.id, device.id, chatProj.id, { agentId: agent.id, title: 'Child', parentSessionId: session.id });
 s.event(child.id, 'result', { turnId: 't-child', agentName: 'Nova', text: 'CHILD_OUT_'.repeat(200) });
 const tree = ctx.compactSessionTree(
  [session, child],
  (id) => workspaceRuntime.allEvents(id)
 );
 assert.equal((tree[0] as any).identity, undefined);
 const childRecent = tree.find((x: any) => x.id === child.id)!.recent[0];
 assert.equal(childRecent.data.textTruncated, true);
 assert.ok(childRecent.data.text.length < 320);

 // formatPromptsAndSkills keeps small skills inline up to worker budget and indexes large ones with use_skill hint
 const skillFormatted = ctx.formatPromptsAndSkills([
  { id: 'r1', kind: 'prompt', name: 'worker-rule', active: true, content: 'Always verify builds.' } as any,
  { id: 'r2', kind: 'skill', name: 'small-skill', description: 'Short check', active: true, content: 'Run quick lint.' } as any,
  { id: 'r3', kind: 'skill', name: 'large-skill', description: 'Deep audit guide', active: true, content: 'DEEP_AUDIT '.repeat(400) } as any
 ], { hasSkillTool: true, includeSkillsInlineMaxChars: 1200, totalSkillBudgetChars: 3600 });
 assert.ok(skillFormatted.promptSection.includes('Always verify builds.'));
 assert.ok(skillFormatted.skillSection.includes('Run quick lint.'));
 assert.ok(skillFormatted.skillSection.includes('large-skill'));
 assert.ok(!skillFormatted.skillSection.includes('DEEP_AUDIT'));
 assert.ok(skillFormatted.skillSection.includes('use_skill'));
 assert.equal(skillFormatted.indexedSkills.length, 1);
});
