import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = await mkdtemp(join(tmpdir(), 'orchestra-restart-recovery-'));
process.env.RELAY_DATA_DIR = join(root, 'data');
process.env.ORCHESTRA_DATA_DIR = process.env.RELAY_DATA_DIR;

const s = await import('../src/server/store.js');
const g = await import('../src/server/git.js');
const control = await import('../src/server/admin-control.js');
const convApi = await import('../src/server/project-conversation.js');
const jobs = await import('../src/server/jobs.js');
const pipeline = await import('../src/server/change-pipeline.js');
const workspaceData = await import('../src/server/workspace-data.js');
const workspaceRuntime = await import('../src/server/workspace-runtime.js');

let owner: any;
let operator: any;
let device: any;
let opDevice: any;
let project: any;
let repo: any;
let scope: any;
let connection: any;

const wireRequests: any[] = [];
const heldResponses = new Set<http.ServerResponse>();
let holdMatcher: ((parsed: any) => boolean) | null = null;
let onHeldRequest: (() => void) | null = null;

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

const server = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const parsed = JSON.parse(body);
  wireRequests.push(parsed);

  if (holdMatcher && holdMatcher(parsed)) {
    heldResponses.add(res);
    res.on('close', () => heldResponses.delete(res));
    onHeldRequest?.();
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const chunk = (delta: any, finish: any = null) =>
    res.write(
      `data: ${JSON.stringify({
        id: 'restart-fixture',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'fixture',
        choices: [{ index: 0, delta, finish_reason: finish }]
      })}\n\n`
    );

  const lastUser = parsed.messages.filter((m: any) => m.role === 'user').at(-1);
  const lastText = wireText(lastUser);
  const hasTool = parsed.messages.some((m: any) => m.role === 'tool');
  const isDockerJob = parsed.tools?.some((t: any) => t.function.name === 'workspace');

  if (isDockerJob && !hasTool) {
    chunk({
      role: 'assistant',
      tool_calls: [
        {
          index: 0,
          id: 'ws_step_1',
          type: 'function',
          function: {
            name: 'workspace',
            arguments: JSON.stringify({ command: "printf 'resumed work\\n' > continued.txt" })
          }
        }
      ]
    });
    chunk({}, 'tool_calls');
  } else if (lastText.includes('Automatic continuation after service restart')) {
    chunk({ role: 'assistant', content: 'Continued cleanly after service restart.' });
    chunk({}, 'stop');
  } else {
    chunk({ role: 'assistant', content: `Completed: ${lastText.slice(-120)}` });
    chunk({}, 'stop');
  }
  res.end('data: [DONE]\n\n');
});

async function until(predicate: () => boolean | Promise<boolean>, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error('Timed out waiting for condition');
}

function releaseHeld() {
  for (const res of heldResponses) {
    try {
      res.destroy();
    } catch {}
  }
  heldResponses.clear();
}

before(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as any).port;
  owner = s.put('users', { name: 'Ada Owner', role: 'owner' });
  device = s.put('devices', { userId: owner.id });
  project = s.put('projects', { name: 'Restart Project' });
  operator = s.put('users', { name: 'Op User', role: 'operator', projects: [project.id] });
  opDevice = s.put('devices', { userId: operator.id });

  const source = join(root, 'repo-source');
  await mkdir(source, { recursive: true });
  await g.command('git', ['init', '-b', 'main', source]);
  await g.git(source, 'config', 'user.name', 'Test');
  await g.git(source, 'config', 'user.email', 'test@example.invalid');
  await writeFile(join(source, 'app.ts'), 'export const ok = true;\n');
  await g.git(source, 'add', '.');
  await g.git(source, 'commit', '-m', 'init');
  repo = await g.importRepository(source, 'Restart Repo', project.id, 'main');
  scope = workspaceData.mapRepositories(project.id)[0];

  connection = s.put('connections', {
    name: 'Restart Fixture',
    provider: 'restart-fixture',
    ownerId: owner.id,
    shared: true,
    projects: [project.id],
    status: 'connected',
    secret: s.encrypt({ type: 'api_key', key: 'fixture-key' }),
    config: {
      name: 'Restart Fixture',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      models: [
        {
          id: 'fixture',
          name: 'Fixture',
          reasoning: false,
          input: ['text'],
          contextWindow: 64000,
          maxTokens: 2048,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
        }
      ]
    }
  });
});

after(async () => {
  releaseHeld();
  await workspaceRuntime.shutdownWorkspace();
  await jobs.shutdownJobs();
  await control.waitForAdminActions();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  s.db.close();
  await rm(root, { recursive: true, force: true });
});

test('Global Admin Workspace session automatically continues interrupted turns after shutdown/restart without replaying host actions', async () => {
  const session = workspaceRuntime.createSession(owner.id, device.id, s.GLOBAL_WORKSPACE_PROJECT_ID, {
    title: 'Global Restart Recovery',
    mode: 'host',
    permissionMode: 'manual'
  });

  // Simulate an active turn held mid-stream at the provider when service shuts down.
  let requestSeen = false;
  holdMatcher = (p) => wireText(p.messages.filter((m: any) => m.role === 'user').at(-1)).includes('Deploy and verify');
  onHeldRequest = () => {
    requestSeen = true;
  };

  const turn1 = workspaceRuntime.startTurn(owner.id, device.id, session.id, {
    message: 'Deploy and verify live service',
    connectionId: connection.id,
    model: 'fixture',
    allowEdits: false,
    allowCommands: false
  });

  await until(() => requestSeen);
  assert.equal(s.get('workspaceTurns', turn1.id)?.promptPersisted, true);

  // Also record a running host action and a pending approval action on the session.
  const interruptedAction = s.put('adminActions', {
    authorId: owner.id,
    workspaceSessionId: session.id,
    workspaceTurnId: turn1.id,
    reason: 'Host command in flight',
    action: { kind: 'host', command: 'systemctl restart', cwd: root, timeout: 30 },
    status: 'running'
  });
  const pendingApproval = s.put('adminActions', {
    authorId: owner.id,
    workspaceSessionId: session.id,
    workspaceTurnId: turn1.id,
    reason: 'Pending deploy approval',
    action: { kind: 'deploy', deploymentId: session.id, sha: 'a'.repeat(40) },
    status: 'awaiting_approval'
  });

  // Graceful shutdown interrupts the active turn.
  await workspaceRuntime.shutdownWorkspace();
  releaseHeld();
  holdMatcher = null;
  onHeldRequest = null;

  const afterShutdown = s.get('workspaceTurns', turn1.id)!;
  assert.equal(afterShutdown.status, 'interrupted');
  assert.equal(afterShutdown.restartPending, true);

  // Startup recovery interrupts running actions (never replays them) and keeps awaiting_approval.
  await workspaceRuntime.recoverWorkspace();
  assert.equal(s.get('adminActions', interruptedAction.id)?.status, 'interrupted');
  assert.equal(s.get('adminActions', pendingApproval.id)?.status, 'awaiting_approval');

  // Auto-continuation starts a new turn on the same session and finishes it.
  const resumedTurns = workspaceRuntime.resumeInterruptedWorkspaceTurns();
  assert.equal(resumedTurns.length, 1);
  const turn2 = resumedTurns[0];
  assert.equal(turn2.resumedFromTurnId, turn1.id);
  assert.equal(turn2.restartDepth, 1);

  // Calling resumeInterruptedWorkspaceTurns again must be idempotent.
  assert.equal(workspaceRuntime.resumeInterruptedWorkspaceTurns().length, 0);

  await until(() => s.get('workspaceTurns', turn2.id)?.status === 'completed');

  const updatedTurn1 = s.get('workspaceTurns', turn1.id)!;
  assert.equal(updatedTurn1.status, 'interrupted');
  assert.equal(updatedTurn1.restartPending, false);
  assert.equal(updatedTurn1.continuedByTurnId, turn2.id);
  assert.equal(updatedTurn1.error, null);

  // Ensure continuation prompt carried approval updates + anti-duplicate instructions without adding a fake user chat bubble.
  const evs = s.allEvents(session.id);
  assert.equal(evs.filter((e: any) => e.type === 'user').length, 1);
  const assistantReply = evs.find((e: any) => e.type === 'result' && e.data?.turnId === turn2.id);
  assert.ok(assistantReply);
  assert.match(assistantReply.data.text, /Continued cleanly after service restart/);

  const lastWire = wireRequests.at(-1);
  const lastPrompt = wireText(lastWire.messages.filter((m: any) => m.role === 'user').at(-1));
  assert.ok(lastPrompt.includes('[Automatic continuation after service restart]'));
  assert.ok(lastPrompt.includes(interruptedAction.id));
  assert.ok(lastPrompt.includes(pendingApproval.id));
  assert.ok(lastPrompt.includes('Pending approval action(s)'));
  assert.ok(lastPrompt.includes('Interrupted action(s)'));
  // Original user prompt must still be in Pi transcript.
  assert.ok(JSON.stringify(lastWire.messages).includes('Deploy and verify live service'));
});

test('Global Admin Workspace pre-prompt crash replays original message and enforces security/depth/newer-message guards', async () => {
  // 1. Pre-prompt interruption (crash before promptPersisted) replays original user message.
  const sPre = workspaceRuntime.createSession(owner.id, device.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { title: 'Pre-prompt' });
  s.event(sPre.id, 'user', { text: 'Pre-prompt original request', authorId: owner.id });
  const rPre = s.put('workspaceTurns', {
    sessionId: sPre.id,
    projectId: s.GLOBAL_WORKSPACE_PROJECT_ID,
    authorId: owner.id,
    deviceId: device.id,
    message: 'Pre-prompt original request',
    status: 'running',
    connectionId: connection.id,
    model: 'fixture',
    allowEdits: false,
    allowCommands: false
  });
  await workspaceRuntime.recoverWorkspace();
  assert.equal(s.get('workspaceTurns', rPre.id)?.status, 'interrupted');
  const resumedPre = workspaceRuntime.resumeInterruptedWorkspaceTurns();
  assert.equal(resumedPre.length, 1);
  await until(() => s.get('workspaceTurns', resumedPre[0].id)?.status === 'completed');
  const preReply = s.allEvents(sPre.id).find((e: any) => e.type === 'result' && e.data?.turnId === resumedPre[0].id);
  assert.ok(preReply?.data?.text.includes('Pre-prompt original request'));
  const preWirePrompt = wireText(wireRequests.at(-1).messages.filter((m: any) => m.role === 'user').at(-1));
  assert.ok(preWirePrompt.includes('Pre-prompt original request'));
  assert.ok(!preWirePrompt.includes('Automatic continuation'));

  // 2. Historical interrupted turn without restartPending is NOT resumed.
  const sOld = workspaceRuntime.createSession(owner.id, device.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { title: 'Old interrupted' });
  s.put('workspaceTurns', {
    sessionId: sOld.id,
    projectId: s.GLOBAL_WORKSPACE_PROJECT_ID,
    authorId: owner.id,
    deviceId: device.id,
    message: 'Old turn',
    status: 'interrupted',
    connectionId: connection.id,
    model: 'fixture'
  });
  assert.equal(workspaceRuntime.resumeInterruptedWorkspaceTurns().length, 0);

  // 3. Disabled admin does NOT auto-resume global admin workspace turn.
  const tempAdmin = s.put('users', { name: 'Temp Admin', role: 'admin', disabled: true });
  const tempDev = s.put('devices', { userId: tempAdmin.id });
  const sDisabled = workspaceRuntime.createSession(owner.id, device.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { title: 'Disabled admin' });
  s.put('workspaceSessions', { id: sDisabled.id, authorId: tempAdmin.id, connectionId: connection.id, model: 'fixture' });
  const rDisabled = s.put('workspaceTurns', {
    sessionId: sDisabled.id,
    projectId: s.GLOBAL_WORKSPACE_PROJECT_ID,
    authorId: tempAdmin.id,
    deviceId: tempDev.id,
    message: 'Should not resume',
    status: 'interrupted',
    restartPending: true,
    connectionId: connection.id,
    model: 'fixture'
  });
  assert.equal(workspaceRuntime.resumeInterruptedWorkspaceTurns().length, 0);
  assert.equal(s.get('workspaceTurns', rDisabled.id)?.restartPending, false);
  assert.match(s.get('workspaceTurns', rDisabled.id)?.error || '', /workspace access is unavailable/);

  // 4. Max restart depth stops loop.
  const sMax = workspaceRuntime.createSession(owner.id, device.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { title: 'Max depth' });
  const rMax = s.put('workspaceTurns', {
    sessionId: sMax.id,
    projectId: s.GLOBAL_WORKSPACE_PROJECT_ID,
    authorId: owner.id,
    deviceId: device.id,
    message: 'Max depth turn',
    status: 'interrupted',
    restartPending: true,
    restartDepth: 5,
    connectionId: connection.id,
    model: 'fixture'
  });
  assert.equal(workspaceRuntime.resumeInterruptedWorkspaceTurns().length, 0);
  assert.match(s.get('workspaceTurns', rMax.id)?.error || '', /repeatedly/);

  // 5. Newer turn cancels auto-continuation of older interrupted turn.
  const sNewer = workspaceRuntime.createSession(owner.id, device.id, s.GLOBAL_WORKSPACE_PROJECT_ID, { title: 'Newer turn' });
  const rOld = s.put('workspaceTurns', {
    sessionId: sNewer.id,
    projectId: s.GLOBAL_WORKSPACE_PROJECT_ID,
    authorId: owner.id,
    deviceId: device.id,
    message: 'Older turn',
    status: 'interrupted',
    restartPending: true,
    connectionId: connection.id,
    model: 'fixture',
    created: '2026-01-01T00:00:00.000Z'
  });
  s.put('workspaceTurns', {
    sessionId: sNewer.id,
    projectId: s.GLOBAL_WORKSPACE_PROJECT_ID,
    authorId: owner.id,
    deviceId: device.id,
    message: 'Newer user message',
    status: 'completed',
    created: '2026-01-02T00:00:00.000Z'
  });
  assert.equal(workspaceRuntime.resumeInterruptedWorkspaceTurns().length, 0);
  assert.equal(s.get('workspaceTurns', rOld.id)?.restartPending, false);
});
test('Project Coordinator automatically continues interrupted turns and enforces project access', async () => {
  let requestSeen = false;
  holdMatcher = (p) => wireText(p.messages.filter((m: any) => m.role === 'user').at(-1)).includes('Coordinate feature rollout');
  onHeldRequest = () => {
    requestSeen = true;
  };

  const run1 = convApi.startProjectConversationTurn(operator.id, opDevice.id, project.id, undefined, {
    message: 'Coordinate feature rollout',
    connectionId: connection.id,
    model: 'fixture',
    thinkingLevel: 'off'
  });
  await until(() => requestSeen);
  assert.equal(s.get('workspaceTurns', run1.id)?.promptPersisted, true);

  await workspaceRuntime.shutdownWorkspace();
  releaseHeld();
  holdMatcher = null;
  onHeldRequest = null;

  assert.equal(s.get('workspaceTurns', run1.id)?.status, 'interrupted');
  assert.equal(s.get('workspaceTurns', run1.id)?.restartPending, true);

  await workspaceRuntime.recoverWorkspace();
  const resumed = workspaceRuntime.resumeInterruptedWorkspaceTurns();
  assert.equal(resumed.length, 1);
  const run2 = resumed[0];
  assert.equal(run2.resumedFromTurnId, run1.id);
  assert.equal(run2.restartDepth, 1);

  await until(() => s.get('workspaceTurns', run2.id)?.status === 'completed');
  const conv = convApi.projectConversation(operator.id, opDevice.id, project.id);
  assert.equal(conv.messages.filter((m: any) => m.role === 'user').length, 1);
  assert.ok(conv.messages.some((m: any) => m.role === 'assistant' && m.runId === run2.id && m.text.includes('Continued cleanly after service restart')));
  assert.equal(s.get('workspaceTurns', run1.id)?.continuedByTurnId, run2.id);
  assert.equal(s.get('workspaceTurns', run1.id)?.error, null);

  // Revoked operator must NOT auto-resume.
  const revokedOp = s.put('users', { name: 'Revoked Op', role: 'operator', projects: [] });
  const revokedDev = s.put('devices', { userId: revokedOp.id });
  const tRevoked = convApi.projectConversationSession(operator.id, opDevice.id, project.id);
  const rRevoked = s.put('workspaceTurns', {
    sessionId: tRevoked.id,
    projectId: project.id,
    authorId: revokedOp.id,
    deviceId: revokedDev.id,
    message: 'Should not resume',
    status: 'interrupted',
    restartPending: true,
    connectionId: connection.id,
    model: 'fixture'
  });
  assert.equal(workspaceRuntime.resumeInterruptedWorkspaceTurns().length, 0);
  assert.match(s.get('workspaceTurns', rRevoked.id)?.error || '', /access is unavailable/);

  // Pre-prompt crash in Project Coordinator replays original user message cleanly.
  const chPre = s.put('changes', { repoId: repo.id, projectId: project.id, title: 'Coord pre-prompt', status: 'open', authorId: operator.id });
  const chThread = convApi.projectConversationSession(operator.id, opDevice.id, project.id, chPre.id);
  const chRun = s.put('workspaceTurns', {
    sessionId: chThread.id,
    projectId: project.id,
    authorId: operator.id,
    deviceId: opDevice.id,
    message: 'Coordinator pre-prompt message',
    allowEdits: false,
    allowCommands: false,
    status: 'running',
    connectionId: connection.id,
    model: 'fixture'
  });
  await workspaceRuntime.recoverWorkspace();
  const chResumed = workspaceRuntime.resumeInterruptedWorkspaceTurns();
  assert.equal(chResumed.length, 1);
  await until(() => s.get('workspaceTurns', chResumed[0].id)?.status === 'completed');
  const chConv = convApi.projectConversation(operator.id, opDevice.id, project.id, chPre.id);
  const chAssistant = chConv.messages.find((m: any) => m.runId === chResumed[0].id && m.role === 'assistant');
  assert.ok(chAssistant?.text.includes('Coordinator pre-prompt message'));
  assert.equal(s.get('workspaceTurns', chRun.id)?.continuedByTurnId, chResumed[0].id);
});

test('Jobs and Change Pipelines recover interrupted tasks into queued state without pausing running pipelines', async () => {
  // Active running job tied to a running pipeline + awaiting_approval action.
  const ch = await g.createChange(repo, 'main', 'main', 'Pipeline dummy', owner.id).catch(() =>
    s.put('changes', {
      repoId: repo.id,
      projectId: project.id,
      title: 'Pipeline recovery test',
      source: 'relay/pipe-rec',
      target: 'main',
      sourceSha: 'a'.repeat(40),
      targetSha: 'b'.repeat(40),
      status: 'open',
      authorId: owner.id
    })
  );
  const jPipe = s.put('jobs', {
    repoId: repo.id,
    projectId: project.id,
    authorId: owner.id,
    changeId: ch.id,
    pipelineId: ch.id,
    kind: 'implement',
    title: 'Pipeline implement task',
    prompt: 'Implement feature X',
    connectionId: connection.id,
    model: 'fixture',
    status: 'running',
    promptPersisted: true
  });
  s.put('changePipelines', {
    id: ch.id,
    changeId: ch.id,
    repoId: repo.id,
    projectId: project.id,
    authorId: owner.id,
    runId: 'pipe-run-1',
    status: 'running',
    stage: 'implement',
    mode: 'adaptive',
    currentJobId: jPipe.id,
    evidence: []
  });
  const orphanAction = s.put('adminActions', {
    authorId: owner.id,
    jobId: jPipe.id,
    status: 'awaiting_approval',
    action: { kind: 'host', command: 'echo orphan', cwd: root }
  });

  // Standalone test job should keep resumePrompt = null.
  const jTest = s.put('jobs', {
    repoId: repo.id,
    projectId: project.id,
    authorId: owner.id,
    kind: 'test',
    title: 'Test job',
    prompt: 'Run tests',
    status: 'running',
    promptPersisted: true
  });

  // Stopped pipeline job must NOT be re-queued.
  const chStopped = s.put('changes', {
    repoId: repo.id,
    projectId: project.id,
    title: 'Stopped pipeline',
    source: 'relay/stopped',
    target: 'main',
    status: 'open',
    authorId: owner.id
  });
  const jStoppedPipe = s.put('jobs', {
    repoId: repo.id,
    projectId: project.id,
    authorId: owner.id,
    changeId: chStopped.id,
    pipelineId: chStopped.id,
    kind: 'implement',
    title: 'Stopped pipe task',
    prompt: 'Do not run',
    connectionId: connection.id,
    model: 'fixture',
    status: 'running'
  });
  s.put('changePipelines', {
    id: chStopped.id,
    changeId: chStopped.id,
    repoId: repo.id,
    projectId: project.id,
    authorId: owner.id,
    status: 'stopped',
    stage: 'implement',
    currentJobId: jStoppedPipe.id
  });

  // Awaiting approval job must remain awaiting_approval.
  const jApproval = s.put('jobs', {
    repoId: repo.id,
    projectId: project.id,
    authorId: owner.id,
    kind: 'implement',
    title: 'Needs approval',
    prompt: 'Wait',
    connectionId: connection.id,
    model: 'fixture',
    status: 'awaiting_approval'
  });

  jobs.recoverJobs();
  assert.equal(s.get('jobs', jPipe.id)?.status, 'interrupted');
  assert.equal(s.get('adminActions', orphanAction.id)?.status, 'rejected');

  const resumed = jobs.resumeInterruptedJobs();
  assert.deepEqual(
    resumed.map((r) => r.id).sort(),
    [jPipe.id, jTest.id].sort()
  );

  const resumedPipeJob = s.get('jobs', jPipe.id)!;
  assert.equal(resumedPipeJob.status, 'queued');
  assert.equal(resumedPipeJob.restartDepth, 1);
  assert.match(resumedPipeJob.resumePrompt || '', /Automatic continuation after service restart/);

  assert.equal(s.get('jobs', jTest.id)?.status, 'queued');
  assert.equal(s.get('jobs', jTest.id)?.resumePrompt, null);
  assert.equal(s.get('jobs', jStoppedPipe.id)?.status, 'interrupted');
  assert.equal(s.get('jobs', jApproval.id)?.status, 'awaiting_approval');

  // Advancing pipelines now sees jPipe as queued and keeps the pipeline running!
  pipeline.advanceChangePipelines();
  assert.equal(s.get('changePipelines', ch.id)?.status, 'running');
  assert.equal(s.get('changePipelines', ch.id)?.currentJobId, jPipe.id);

  // Clean up queued jobs so later tests aren't affected.
  s.put('jobs', { id: jPipe.id, status: 'cancelled' });
  s.put('jobs', { id: jTest.id, status: 'cancelled' });
  s.put('changePipelines', { id: ch.id, status: 'stopped' });
});

test('Workspace Chat automatically continues interrupted turns and never resumes quarantined or revoked turns', async () => {
  const session = workspaceRuntime.createSession(operator.id, opDevice.id, project.id, {
    title: 'Workspace Restart Session',
    scopeId: scope.id,
    mode: 'host'
  });

  let requestSeen = false;
  holdMatcher = (p) => wireText(p.messages.filter((m: any) => m.role === 'user').at(-1)).includes('Workspace turn in progress');
  onHeldRequest = () => {
    requestSeen = true;
  };

  const turn1 = workspaceRuntime.startTurn(operator.id, opDevice.id, session.id, {
    message: 'Workspace turn in progress',
    connectionId: connection.id,
    model: 'fixture',
    allowEdits: true,
    allowCommands: false
  });
  await until(() => requestSeen);
  assert.equal(s.get('workspaceTurns', turn1.id)?.promptPersisted, true);

  await workspaceRuntime.shutdownWorkspace();
  releaseHeld();
  holdMatcher = null;
  onHeldRequest = null;

  assert.equal(s.get('workspaceTurns', turn1.id)?.status, 'interrupted');
  assert.equal(s.get('workspaceTurns', turn1.id)?.restartPending, true);

  await workspaceRuntime.recoverWorkspace();
  const queued = workspaceRuntime.resumeInterruptedWorkspaceTurns();
  assert.equal(queued.length, 1);
  const turn2 = queued[0];
  assert.equal(turn2.resumedFromTurnId, turn1.id);
  assert.equal(turn2.restartDepth, 1);
  assert.equal(turn2.allowEdits, true);
  assert.equal(turn2.allowCommands, false);

  await until(() => s.get('workspaceTurns', turn2.id)?.status === 'completed');
  assert.equal(s.get('workspaceSessions', session.id)?.status, 'idle');
  assert.equal(s.get('workspaceTurns', turn1.id)?.continuedByTurnId, turn2.id);
  assert.equal(s.get('workspaceTurns', turn1.id)?.error, null);
  const events = s.allEvents(session.id);
  assert.equal(events.filter((e: any) => e.type === 'user').length, 1);
  assert.ok(events.some((e: any) => e.type === 'result' && e.data?.turnId === turn2.id && e.data?.text?.includes('Continued cleanly after service restart')));

  // Quarantined checkout must NEVER auto-resume.
  const qSession = workspaceRuntime.createSession(operator.id, opDevice.id, project.id, {
    title: 'Quarantined',
    scopeId: scope.id,
    mode: 'host'
  });
  const qTurn = s.put('workspaceTurns', {
    sessionId: qSession.id,
    projectId: project.id,
    authorId: operator.id,
    deviceId: opDevice.id,
    scopeRevision: scope.revision,
    message: 'Must not resume when quarantined',
    connectionId: connection.id,
    model: 'fixture',
    status: 'interrupted',
    restartPending: true
  });
  const resolved = await workspaceData.resolveScope(project.id, scope.id);
  const lease = s.put('workspaceLeases', { root: resolved!.root, turnId: 'orphan', quarantined: true });
  assert.equal(workspaceRuntime.resumeInterruptedWorkspaceTurns().length, 0);
  assert.match(s.get('workspaceTurns', qTurn.id)?.error || '', /quarantined/);
  s.del('workspaceLeases', lease.id);

  // Queued turn interrupted by shutdownWorkspace (pre-prompt) replays original message.
  const queuedSession = workspaceRuntime.createSession(operator.id, opDevice.id, project.id, {
    title: 'Queued pre-prompt',
    mode: 'host'
  });
  const queuedTurn = s.put('workspaceTurns', {
    sessionId: queuedSession.id,
    projectId: project.id,
    authorId: operator.id,
    deviceId: opDevice.id,
    message: 'Queued workspace prompt before shutdown',
    connectionId: connection.id,
    model: 'fixture',
    allowEdits: false,
    allowCommands: false,
    status: 'queued'
  });
  await workspaceRuntime.shutdownWorkspace();
  assert.equal(s.get('workspaceTurns', queuedTurn.id)?.status, 'interrupted');
  assert.equal(s.get('workspaceTurns', queuedTurn.id)?.restartPending, true);
  await workspaceRuntime.recoverWorkspace();
  const resumedQueued = workspaceRuntime.resumeInterruptedWorkspaceTurns();
  assert.equal(resumedQueued.length, 1);
  await until(() => s.get('workspaceTurns', resumedQueued[0].id)?.status === 'completed');
  const qEvents = s.allEvents(queuedSession.id);
  assert.ok(qEvents.some((e: any) => e.type === 'result' && e.data?.turnId === resumedQueued[0].id && e.data?.text?.includes('Queued workspace prompt before shutdown')));
});

test('Real Docker worker job interrupted by shutdownJobs resumes cleanly after restart', {
  skip: (process.env.ORCHESTRA_DOCKER_TEST || process.env.RELAY_DOCKER_TEST) !== '1',
  timeout: 120000
}, async () => {
  let heldJobRes: http.ServerResponse | null = null;
  let sawToolResult = false;
  holdMatcher = (p) => {
    const isWorker = p.tools?.some((t: any) => t.function.name === 'workspace');
    const hasTool = p.messages.some((m: any) => m.role === 'tool');
    return Boolean(isWorker && hasTool && !sawToolResult);
  };
  onHeldRequest = () => {
    sawToolResult = true;
  };

  const job = jobs.enqueue(
    {
      repoId: repo.id,
      connectionId: connection.id,
      model: 'fixture',
      title: 'Docker interrupt & resume',
      prompt: 'Create continued.txt and finish.',
      kind: 'implement',
      autonomy: 'prepare'
    },
    owner
  );

  const running = jobs.runJob(job);
  await until(() => sawToolResult);
  assert.equal(s.get('jobs', job.id)?.promptPersisted, true);

  await jobs.shutdownJobs();
  releaseHeld();
  holdMatcher = null;
  onHeldRequest = null;
  await running;

  const interrupted = s.get('jobs', job.id)!;
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(interrupted.restartPending, true);
  assert.ok(existsSync(interrupted.sessionFile));

  jobs.recoverJobs();
  const resumed = jobs.resumeInterruptedJobs();
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].id, job.id);
  assert.equal(resumed[0].status, 'queued');

  await jobs.runJob(s.get('jobs', job.id)!);
  const finished = s.get('jobs', job.id)!;
  assert.equal(finished.status, 'completed', finished.error);
  assert.ok(finished.changeId);
  const ch = s.get('changes', finished.changeId)!;
  assert.equal(await g.git(repo.path, 'show', `${ch.source}:continued.txt`), 'resumed work');
  void heldJobRes;
});
