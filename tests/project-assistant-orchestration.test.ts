import { test, beforeAll, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = await mkdtemp(join(tmpdir(), 'orchestra-pa-orch-'));
process.env.RELAY_DATA_DIR = join(root, 'data');
process.env.ORCHESTRA_DATA_DIR = process.env.RELAY_DATA_DIR;

const s = await import('../src/server/store.js');
const d = await import('../src/server/workspace-data.js');
const w = await import('../src/server/workspace-runtime.js');
const g = await import('../src/server/git.js');
const rules = await import('../src/server/assistant-rules.js');
const { createApp } = await import('../src/server/app.js');
const { invalidateExtensionProvidersCache } = await import('../src/server/providers.js');
const { setWatchKindActive } = await import('../src/server/agent-jobs.js');
const { saveConnectionDraft, approveConnection } = await import('../src/server/external.js');

const wire: any[] = [];
const server = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
  wire.push(body);
  const lastUser = [...(body.messages || [])].reverse().find((m: any) => m.role === 'user');
  const promptText = Array.isArray(lastUser?.content)
    ? lastUser.content.map((p: any) => p.text || '').join('\n')
    : String(lastUser?.content || '');

  const writeSse = (chunksList: Array<{ delta: any; finish?: string | null }>) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const c of chunksList) {
      res.write(
        `data: ${JSON.stringify({
          id: 'pa-orch',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'fixture',
          choices: [{ index: 0, delta: c.delta, finish_reason: c.finish ?? null }]
        })}\n\n`
      );
    }
    res.end('data: [DONE]\n\n');
  };

  const reply = (text: string) => {
    writeSse([
      { delta: { role: 'assistant', content: text } },
      { delta: {}, finish: 'stop' }
    ]);
  };

  if (promptText.includes('SPAWN-WATCH-CHILD')) {
    const toolMsgs = (body.messages || []).filter((m: any) => m.role === 'toolResult' || m.role === 'tool');
    if (toolMsgs.length === 0) {
      writeSse([
        {
          delta: {
            role: 'assistant',
            tool_calls: [{
              index: 0,
              id: 'call_spawn_sub',
              type: 'function',
              function: {
                name: 'spawn_agent',
                arguments: JSON.stringify({ title: 'Subtask review', message: 'CHILD-PING finish subtask' })
              }
            }]
          }
        },
        { delta: {}, finish: 'tool_calls' }
      ]);
      return;
    }
    const afterWatch = toolMsgs.some((m: any) => JSON.stringify(m).includes('watchId'));
    if (!afterWatch) {
      const childMatch = JSON.stringify(toolMsgs).match(/"sessionId"\s*:\s*"([^"]+)"/) || JSON.stringify(toolMsgs).match(/\\"sessionId\\":\\"([^"\\]+)\\"/);
      const childId = childMatch?.[1];
      writeSse([
        {
          delta: {
            role: 'assistant',
            tool_calls: [{
              index: 0,
              id: 'call_watch_sub',
              type: 'function',
              function: {
                name: 'watch_jobs',
                arguments: JSON.stringify({
                  ...(childId ? { subagentSessionIds: [childId] } : {}),
                  resumeMessage: 'Inspect subagent result and continue'
                })
              }
            }]
          }
        },
        { delta: {}, finish: 'tool_calls' }
      ]);
      return;
    }
    reply('Spawned child and registered watch.');
    return;
  }

  if (promptText.includes('[Scheduled continuation')) {
    reply('Resumed after watched work completed.');
    return;
  }

  if (promptText.includes('CHILD-PING')) {
    reply('Child subagent deliverable complete.');
    return;
  }

  reply('Assistant ok.');
});

let app: any;
let owner: any;
let ownerDevice: any;
let operator: any;
let operatorDevice: any;
let viewer: any;
let project: any;
let foreignProject: any;
let selfProject: any;
let repo: any;
let foreignRepo: any;
let selfRepo: any;
let scope: any;
let connection: any;
let healthServer: http.Server;
let healthPort = 0;
let mockBinDir = '';
let originalPath = '';
let dockerLogPath = '';

async function waitTurn(turnId: string) {
  for (let n = 0; n < 600; n++) {
    const t = s.get('workspaceTurns', turnId)!;
    if (!['queued', 'running'].includes(t.status)) return t;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error(`Turn ${turnId} timed out`);
}

async function until(pred: () => boolean, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error('Condition timed out');
}

function toolInvoke(tools: any[]) {
  return async (name: string, args: any = {}) => {
    const found = tools.find((t) => t.name === name);
    assert.ok(found, `Expected tool "${name}" to be present`);
    const res = await found.execute(`call_${name}`, args);
    return JSON.parse(res.content[0].text);
  };
}

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  await new Promise<void>((resolve) => {
    healthServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    healthServer.listen(0, '127.0.0.1', () => {
      healthPort = (healthServer.address() as any).port;
      resolve();
    });
  });

  // Mock docker CLI for deployment tool tests (deploy_app, redeploy_app, deployment_logs, stop_deployment)
  mockBinDir = join(root, 'mock-bin');
  await mkdir(mockBinDir, { recursive: true });
  dockerLogPath = join(root, 'docker-calls.log');
  await writeFile(
    join(mockBinDir, 'docker'),
    `#!/usr/bin/env bash
set -e
echo "$@" >> "${dockerLogPath}"
cmd="$1"
shift || true
case "$cmd" in
  run)
    echo "mock-container-id"
    ;;
  port)
    echo "127.0.0.1:${healthPort}"
    ;;
  logs)
    echo "mock server listening on ${healthPort}"
    ;;
  rm|kill|info)
    echo "ok"
    ;;
  *)
    echo "ok"
    ;;
esac
`,
    { mode: 0o755 }
  );
  await chmod(join(mockBinDir, 'docker'), 0o755);
  originalPath = process.env.PATH || '';
  process.env.PATH = `${mockBinDir}:${originalPath}`;

  app = await createApp();

  const ownerInv = s.issueInvite(undefined, 'owner');
  const rOwner = s.redeemInvite(ownerInv.token, 'PA Owner');
  owner = rOwner.user;
  ownerDevice = s.put('devices', { userId: owner.id });

  project = s.put('projects', { name: 'App Project', description: 'Main product app' });
  foreignProject = s.put('projects', { name: 'Foreign Project' });
  selfProject = s.put('projects', { name: 'Orchestra Self Project' });

  const opInv = s.issueInvite(undefined, 'operator', [project.id, selfProject.id]);
  const rOp = s.redeemInvite(opInv.token, 'PA Operator');
  operator = rOp.user;
  operatorDevice = s.put('devices', { userId: operator.id });

  const viewInv = s.issueInvite(undefined, 'viewer', [project.id]);
  const rView = s.redeemInvite(viewInv.token, 'PA Viewer');
  viewer = rView.user;
  s.put('devices', { userId: viewer.id });

  const sourcePath = join(root, 'app-source');
  await mkdir(sourcePath, { recursive: true });
  await g.command('git', ['init', '-b', 'main', sourcePath]);
  await g.git(sourcePath, 'config', 'user.name', 'Fixture');
  await g.git(sourcePath, 'config', 'user.email', 'fixture@local');
  await writeFile(join(sourcePath, 'index.js'), 'console.log("v1");\n');
  await g.git(sourcePath, 'add', '.');
  await g.git(sourcePath, 'commit', '-m', 'initial');

  repo = await g.importRepository(sourcePath, 'App Repo', project.id);
  repo = s.put('repos', {
    id: repo.id,
    port: healthPort,
    previewCommand: 'node index.js',
    testCommand: 'true',
    requireReview: true,
    autonomy: 'prepare'
  });
  scope = d.mapRepositories(project.id)[0];

  const foreignSrc = join(root, 'foreign-source');
  await mkdir(foreignSrc, { recursive: true });
  await g.command('git', ['init', '-b', 'main', foreignSrc]);
  await g.git(foreignSrc, 'config', 'user.name', 'Fixture');
  await g.git(foreignSrc, 'config', 'user.email', 'fixture@local');
  await writeFile(join(foreignSrc, 'app.txt'), 'foreign\n');
  await g.git(foreignSrc, 'add', '.');
  await g.git(foreignSrc, 'commit', '-m', 'foreign initial');
  foreignRepo = await g.importRepository(foreignSrc, 'Foreign Repo', foreignProject.id);

  const selfSrc = join(root, 'self-source');
  await mkdir(selfSrc, { recursive: true });
  await g.command('git', ['init', '-b', 'main', selfSrc]);
  await g.git(selfSrc, 'config', 'user.name', 'Fixture');
  await g.git(selfSrc, 'config', 'user.email', 'fixture@local');
  await writeFile(join(selfSrc, 'package.json'), '{"name":"orchestra-self"}\n');
  await g.git(selfSrc, 'add', '.');
  await g.git(selfSrc, 'commit', '-m', 'self initial');
  selfRepo = await g.importRepository(selfSrc, 'Self Repo', selfProject.id);
  selfRepo = s.put('repos', { id: selfRepo.id, self: true, status: 'ready' });

  connection = s.put('connections', {
    name: 'Fixture',
    provider: 'pa-fixture',
    ownerId: owner.id,
    shared: true,
    projects: [project.id, foreignProject.id, selfProject.id],
    status: 'connected',
    secret: s.encrypt({ type: 'api_key', key: 'fixture-key' }),
    config: {
      name: 'Fixture',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${(server.address() as any).port}/v1`,
      models: [{
        id: 'fixture',
        name: 'Fixture',
        reasoning: false,
        input: ['text'],
        contextWindow: 32000,
        maxTokens: 2048,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      }]
    }
  });

  await app.ready();
});

afterAll(async () => {
  process.env.PATH = originalPath;
  await app.close();
  await new Promise<void>((r) => server.close(() => r()));
  await new Promise<void>((r) => healthServer.close(() => r()));
  s.db.close();
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

test('separate AGENTS.md rules and Agy bridges for Project Assistant vs child subagents and task workers', async () => {
  const paTemplate = rules.loadRuleTemplate('project-assistant');
  const subTemplate = rules.loadRuleTemplate('workspace-subagent');
  const workerTemplate = rules.loadRuleTemplate('job-worker');

  assert.match(paTemplate, /Do NOT implement code changes directly yourself/i);
  assert.match(paTemplate, /plan_change/);
  assert.match(paTemplate, /merge_change/);
  assert.match(paTemplate, /redeploy_app/);
  assert.doesNotMatch(paTemplate, /Do not merge, activate deployments/i);
  assert.doesNotMatch(paTemplate, /no implementation jobs, change requests or stages are needed/i);

  assert.match(subTemplate, /Do NOT merge changes/i);
  assert.match(subTemplate, /withheld from subagents/i);

  assert.match(workerTemplate, /submit_review/);
  assert.match(workerTemplate, /choose_next_stage/);

  // Wire up a mock Agy runner plugin capturing AGENTS.md and MCP config for parent vs child turns
  const observedPath = join(root, 'observed-agy-turns.json');
  const extPath = join(root, 'pa-agy-ext.mjs');
  await writeFile(
    extPath,
    `
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export default function (pi) {
  pi.registerProvider('agy', {
    name: 'Agy',
    baseUrl: 'cli:agy',
    api: 'agy-runner',
    apiKey: 'agy',
    models: [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const cwd = context?.cwd || process.cwd();
      const rulesFile = join(cwd, '.agents', 'plugins', 'orchestra', 'rules', 'AGENTS.md');
      const mcpFile = join(cwd, '.agents', 'plugins', 'orchestra', 'mcp_config.json');
      const prev = existsSync(${JSON.stringify(observedPath)}) ? JSON.parse(readFileSync(${JSON.stringify(observedPath)}, 'utf8')) : [];
      prev.push({
        rules: existsSync(rulesFile) ? readFileSync(rulesFile, 'utf8') : '',
        hasMcp: existsSync(mcpFile),
        mcpText: existsSync(mcpFile) ? readFileSync(mcpFile, 'utf8') : ''
      });
      writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify(prev));
      queueMicrotask(() => {
        const msg = { role: 'assistant', api: model.api, provider: model.provider, model: model.id, content: [{ type: 'text', text: 'Agy ok' }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: Date.now() };
        stream.push({ type: 'start', partial: msg });
        stream.push({ type: 'text_start', contentIndex: 0, partial: msg });
        stream.push({ type: 'text_delta', contentIndex: 0, delta: 'Agy ok', partial: msg });
        stream.push({ type: 'text_end', contentIndex: 0, content: 'Agy ok', partial: msg });
        stream.push({ type: 'done', reason: 'stop', message: msg });
      });
      return stream;
    }
  });
}
`
  );
  const plugin = s.put('adminPlugins', { name: 'PA Agy Fixture', kind: 'extension', status: 'enabled', path: extPath });
  const agyConn = s.put('connections', {
    name: 'Agy CLI',
    provider: 'agy',
    ownerId: owner.id,
    shared: true,
    projects: [project.id],
    status: 'connected'
  });
  invalidateExtensionProvidersCache();

  try {
    const parent = w.createSession(owner.id, ownerDevice.id, project.id, {
      title: 'Top Project Assistant',
      mode: 'host',
      permissionMode: 'yolo',
      scopeId: scope.id,
      connectionId: agyConn.id,
      model: 'gemini-4-hydrogen'
    });
    const pTurn = w.startTurn(owner.id, ownerDevice.id, parent.id, {
      message: 'Check project assistant AGENTS.md',
      connectionId: agyConn.id,
      model: 'gemini-4-hydrogen',
      allowEdits: false,
      allowCommands: false
    });
    assert.equal((await waitTurn(pTurn.id)).status, 'completed');

    const child = w.createSession(owner.id, ownerDevice.id, project.id, {
      title: 'Child Subagent Session',
      mode: 'host',
      permissionMode: 'yolo',
      parentSessionId: parent.id,
      scopeId: scope.id,
      connectionId: agyConn.id,
      model: 'gemini-4-hydrogen'
    });
    const cTurn = w.startTurn(owner.id, ownerDevice.id, child.id, {
      message: 'Check subagent AGENTS.md',
      connectionId: agyConn.id,
      model: 'gemini-4-hydrogen',
      allowEdits: false,
      allowCommands: false
    });
    assert.equal((await waitTurn(cTurn.id)).status, 'completed');

    const recorded = JSON.parse(await readFile(observedPath, 'utf8'));
    assert.equal(recorded.length, 2);

    const [parentObs, childObs] = recorded;
    assert.equal(parentObs.hasMcp, true);
    assert.match(parentObs.rules, /Orchestra Project Assistant MCP Tools/);
    assert.match(parentObs.rules, /Orchestra Project Assistant Rules/);
    assert.match(parentObs.rules, /`merge_change`/);
    assert.match(parentObs.rules, /`redeploy_app`/);
    assert.match(parentObs.rules, /`plan_change`/);
    assert.doesNotMatch(parentObs.rules, /Do not merge, activate deployments/i);

    assert.equal(childObs.hasMcp, true);
    assert.match(childObs.rules, /Orchestra Subagent MCP Tools/);
    assert.match(childObs.rules, /Orchestra Workspace Subagent Rules/);
    assert.match(childObs.rules, /Do NOT merge changes/);
    assert.doesNotMatch(childObs.rules, /`merge_change`/);
    assert.doesNotMatch(childObs.rules, /`redeploy_app`/);
    assert.doesNotMatch(childObs.rules, /`plan_change`/);
  } finally {
    s.del('adminPlugins', plugin.id);
    s.del('connections', agyConn.id);
    invalidateExtensionProvidersCache();
  }
});

test('workspaceTools preserve tools[0]=list_files, withhold orchestration/merge/deploy tools from subagents, and scope self tools to self admins', async () => {
  const paSession = w.createSession(owner.id, ownerDevice.id, project.id, { scopeId: scope.id });
  const paTurn = s.put('workspaceTurns', {
    sessionId: paSession.id,
    projectId: project.id,
    authorId: owner.id,
    deviceId: ownerDevice.id,
    scopeRevision: scope.revision,
    connectionId: connection.id,
    model: 'fixture',
    status: 'running'
  });
  const mappedScope = await d.resolveScope(project.id, scope.id);
  const paTools = w.workspaceTools(paTurn, mappedScope, new AbortController().signal);
  assert.equal(paTools[0].name, 'list_files');

  const paNames = new Set(paTools.map((t: any) => t.name));
  for (const expected of [
    'project_state', 'project_knowledge', 'save_project_knowledge',
    'project_metrics', 'workspace_metrics', 'list_sessions', 'inspect_session',
    'repo_tree', 'repo_file', 'repo_search', 'repo_commits',
    'inspect_change', 'plan_change', 'start_change_pipeline', 'stop_change_pipeline',
    'start_job', 'steer_job', 'check_jobs', 'inspect_job', 'wait_for_jobs', 'watch_jobs',
    'resume_job', 'resume_pipeline', 'check_subagents',
    'create_change', 'refresh_change', 'merge_change', 'close_change',
    'list_deployments', 'deploy_app', 'redeploy_app', 'stop_deployment', 'deployment_logs', 'external_deploy_action',
    'create_project', 'import_repo', 'create_external_deployment', 'revise_external_deployment'
  ]) {
    assert.ok(paNames.has(expected), `Project Assistant missing tool ${expected}`);
  }
  // Normal project (no repo.self) must not mount self-release tools
  for (const selfOnly of ['self_status', 'sync_self_sources', 'prepare_release', 'verify_docker_tests', 'request_deploy_approval', 'request_rollback']) {
    assert.equal(paNames.has(selfOnly), false, `Self tool ${selfOnly} leaked into non-self project`);
  }

  // Child subagent session receives only scoped subagent tools, never merge/deploy/orchestration
  const subSession = w.createSession(owner.id, ownerDevice.id, project.id, { parentSessionId: paSession.id, scopeId: scope.id });
  const subTurn = s.put('workspaceTurns', {
    sessionId: subSession.id,
    projectId: project.id,
    authorId: owner.id,
    deviceId: ownerDevice.id,
    scopeRevision: scope.revision,
    connectionId: connection.id,
    model: 'fixture',
    status: 'running'
  });
  const subTools = w.workspaceTools(subTurn, mappedScope, new AbortController().signal);
  assert.equal(subTools[0].name, 'list_files');
  const subNames = new Set(subTools.map((t: any) => t.name));
  assert.ok(subNames.has('check_subagents'));
  assert.ok(subNames.has('check_jobs'));
  for (const withheld of [
    'plan_change', 'start_change_pipeline', 'start_job', 'steer_job',
    'create_change', 'merge_change', 'close_change', 'refresh_change',
    'deploy_app', 'redeploy_app', 'stop_deployment', 'external_deploy_action',
    'prepare_release', 'request_deploy_approval',
    'create_project', 'import_repo', 'create_external_deployment', 'revise_external_deployment'
  ]) {
    assert.equal(subNames.has(withheld), false, `Child subagent unexpectedly exposed ${withheld}`);
  }

  // Operator in self project must NOT receive self_status / prepare_release; admin in self project DOES
  const selfOpSession = w.createSession(operator.id, operatorDevice.id, selfProject.id, {});
  const selfOpTurn = s.put('workspaceTurns', {
    sessionId: selfOpSession.id,
    projectId: selfProject.id,
    authorId: operator.id,
    deviceId: operatorDevice.id,
    connectionId: connection.id,
    model: 'fixture',
    status: 'running'
  });
  const selfOpNames = new Set(w.workspaceTools(selfOpTurn, undefined, new AbortController().signal).map((t: any) => t.name));
  assert.equal(selfOpNames.has('self_status'), false);
  assert.equal(selfOpNames.has('request_deploy_approval'), false);
  assert.equal(selfOpNames.has('create_project'), false);
  assert.equal(selfOpNames.has('import_repo'), false);
  assert.equal(selfOpNames.has('create_external_deployment'), false);
  assert.equal(selfOpNames.has('revise_external_deployment'), false);

  const selfAdminSession = w.createSession(owner.id, ownerDevice.id, selfProject.id, {});
  const selfAdminTurn = s.put('workspaceTurns', {
    sessionId: selfAdminSession.id,
    projectId: selfProject.id,
    authorId: owner.id,
    deviceId: ownerDevice.id,
    connectionId: connection.id,
    model: 'fixture',
    status: 'running'
  });
  const selfAdminTools = w.workspaceTools(selfAdminTurn, undefined, new AbortController().signal);
  const selfAdminNames = new Set(selfAdminTools.map((t: any) => t.name));
  for (const selfTool of ['self_status', 'sync_self_sources', 'prepare_release', 'verify_docker_tests', 'request_deploy_approval', 'request_rollback']) {
    assert.ok(selfAdminNames.has(selfTool), `Self admin missing tool ${selfTool}`);
  }

  // Cross-project isolation check
  const invoke = toolInvoke(paTools);
  const foreignChange = await g.createChange(foreignRepo, 'main', 'main', 'Wait', owner.id).catch(() =>
    s.put('changes', { repoId: foreignRepo.id, projectId: foreignProject.id, title: 'Foreign Change', source: 'feat', target: 'main', status: 'open', authorId: owner.id })
  );
  const foreignJob = s.put('jobs', { repoId: foreignRepo.id, projectId: foreignProject.id, authorId: owner.id, status: 'completed', title: 'Foreign Job' });
  const foreignDep = s.put('deployments', { repoId: foreignRepo.id, projectId: foreignProject.id, userId: owner.id, status: 'running', branch: 'main', name: 'foreign-c' });
  await assert.rejects(() => invoke('inspect_change', { changeId: foreignChange.id }), /access denied|outside project/);
  await assert.rejects(() => invoke('merge_change', { changeId: foreignChange.id }), /access denied|outside project/);
  await assert.rejects(() => invoke('inspect_job', { jobId: foreignJob.id }), /access denied|outside project/);
  await assert.rejects(() => invoke('redeploy_app', { deploymentId: foreignDep.id }), /not found in this project/);
  await assert.rejects(() => invoke('start_job', { repoId: foreignRepo.id, kind: 'implement', prompt: 'x' }), /access denied|outside project/);

  for (const id of [paTurn.id, subTurn.id, selfOpTurn.id, selfAdminTurn.id]) {
    s.put('workspaceTurns', { id, status: 'completed' });
  }
});

test('Project Assistant delegates jobs and pipelines, auto-resumes via watch_jobs, enforces merge gates & admin force-merge', async () => {
  // 1. Subagent delegation + watch_jobs auto-resume across workspaceTurns
  setWatchKindActive('workspace', true);
  const paSession = w.createSession(owner.id, ownerDevice.id, project.id, { scopeId: scope.id, mode: 'host' });
  const firstTurn = w.startTurn(owner.id, ownerDevice.id, paSession.id, {
    message: 'SPAWN-WATCH-CHILD',
    connectionId: connection.id,
    model: 'fixture',
    allowEdits: true,
    allowCommands: false
  });
  const doneFirst = await waitTurn(firstTurn.id);
  assert.equal(doneFirst.status, 'completed', doneFirst.error);

  const child = s.all('workspaceSessions').find((c) => c.parentSessionId === paSession.id);
  assert.ok(child, 'Child subagent session must be created');
  await until(() => {
    const second = s.all('workspaceTurns').find((t) => t.sessionId === paSession.id && t.id !== firstTurn.id);
    return Boolean(second && second.status === 'completed');
  }, 6000);

  const resumedTurn = s.all('workspaceTurns').find((t) => t.sessionId === paSession.id && t.id !== firstTurn.id)!;
  assert.ok(resumedTurn.watchId, 'Auto-resumed turn must carry watchId');
  assert.equal(resumedTurn.watchDepth, 1);
  assert.match(resumedTurn.message, /\[Scheduled continuation/);

  // 2. Plan change + start subagent jobs + check_jobs scopes + merge_change with gate checks
  const toolTurn = s.put('workspaceTurns', {
    sessionId: paSession.id,
    projectId: project.id,
    authorId: owner.id,
    deviceId: ownerDevice.id,
    scopeRevision: scope.revision,
    connectionId: connection.id,
    model: 'fixture',
    status: 'running'
  });
  const mappedScope = await d.resolveScope(project.id, scope.id);
  const invoke = toolInvoke(w.workspaceTools(toolTurn, mappedScope, new AbortController().signal));

  const planned = await invoke('plan_change', {
    title: 'Add feature v2',
    description: 'Implement feature v2 via subagents',
    startPipeline: false,
    mode: 'adaptive'
  });
  assert.equal(planned.status, 'open');
  assert.equal(planned.repoId, repo.id);

  // Simulate subagent implement job advancing the change branch in bare repo
  const implJob = await invoke('start_job', {
    changeId: planned.id,
    kind: 'implement',
    prompt: 'Implement v2 in feature branch',
    reviewAfter: true
  });
  assert.equal(implJob.changeId, planned.id);
  assert.equal(implJob.reviewAfter, true);

  const threadChecks = await invoke('check_jobs', { scope: 'thread' });
  assert.ok(threadChecks.jobs.some((j: any) => j.id === implJob.id));

  // Commit feature change to planned.source branch directly in bare repo via temporary worktree
  const wt = await g.createWorktree(repo, `pa-test-impl-${Date.now()}`, planned.source);
  try {
    await writeFile(join(wt, 'index.js'), 'console.log("v2");\n');
    await g.git(wt, 'config', 'user.name', 'Subagent');
    await g.git(wt, 'config', 'user.email', 'sub@local');
    await g.git(wt, 'add', '.');
    await g.git(wt, 'commit', '-m', 'implement v2');
    const newSha = await g.git(wt, 'rev-parse', 'HEAD');
    await g.git(repo.path, 'update-ref', `refs/heads/${planned.source}`, newSha, planned.sourceSha);
  } finally {
    await g.git(repo.path, 'worktree', 'remove', '--force', wt).catch(() => {});
  }

  const refreshed = await invoke('refresh_change', { changeId: planned.id });
  assert.notEqual(refreshed.sourceSha, planned.sourceSha);

  // Merge must fail before test check + approved review exist
  await assert.rejects(() => invoke('merge_change', { changeId: planned.id }), /passing latest test run/i);

  // Operator cannot force-merge
  const opSession = w.createSession(operator.id, operatorDevice.id, project.id, { scopeId: scope.id });
  const opTurn = s.put('workspaceTurns', {
    sessionId: opSession.id,
    projectId: project.id,
    authorId: operator.id,
    deviceId: operatorDevice.id,
    scopeRevision: scope.revision,
    connectionId: connection.id,
    model: 'fixture',
    status: 'running'
  });
  const opInvoke = toolInvoke(w.workspaceTools(opTurn, mappedScope, new AbortController().signal));
  await assert.rejects(
    () => opInvoke('merge_change', { changeId: planned.id, force: true, reason: 'Bypass as operator' }),
    /Only administrators can force-merge/
  );
  s.put('workspaceTurns', { id: opTurn.id, status: 'completed' });

  // Add passing test check & approved review for exact revisions -> normal merge_change succeeds
  s.put('checks', {
    changeId: planned.id,
    repoId: repo.id,
    jobId: implJob.id,
    sourceSha: refreshed.sourceSha,
    targetSha: refreshed.targetSha,
    status: 'passed',
    exitCode: 0,
    log: 'All tests passed'
  });
  s.put('reviews', {
    changeId: planned.id,
    jobId: implJob.id,
    sourceSha: refreshed.sourceSha,
    targetSha: refreshed.targetSha,
    verdict: 'approved',
    body: 'Looks great after tests passed',
    ai: true,
    authorId: owner.id
  });

  const merged = await invoke('merge_change', { changeId: planned.id });
  assert.equal(merged.status, 'merged');
  assert.ok(merged.mergedSha);
  assert.equal(await g.revision(repo, 'main'), merged.mergedSha);
  assert.ok(s.all('audit').some((a) => a.action === 'change.merge' && a.target === planned.id));

  // Admin force-merge succeeds & audits change.force_merge
  const forceChange = await invoke('plan_change', { title: 'Hotfix', startPipeline: false });
  const ftWt = await g.createWorktree(repo, `pa-hotfix-${Date.now()}`, forceChange.source);
  try {
    await writeFile(join(ftWt, 'hotfix.txt'), 'urgent\n');
    await g.git(ftWt, 'config', 'user.name', 'Subagent');
    await g.git(ftWt, 'config', 'user.email', 'sub@local');
    await g.git(ftWt, 'add', '.');
    await g.git(ftWt, 'commit', '-m', 'hotfix');
    const hfSha = await g.git(ftWt, 'rev-parse', 'HEAD');
    await g.git(repo.path, 'update-ref', `refs/heads/${forceChange.source}`, hfSha, forceChange.sourceSha);
  } finally {
    await g.git(repo.path, 'worktree', 'remove', '--force', ftWt).catch(() => {});
  }
  await invoke('refresh_change', { changeId: forceChange.id });
  const forced = await invoke('merge_change', { changeId: forceChange.id, force: true, reason: 'Emergency prod fix' });
  assert.equal(forced.status, 'merged');
  assert.ok(s.all('audit').some((a) => a.action === 'change.force_merge' && a.target === forceChange.id));

  // close_change declines open change
  const declinable = await invoke('plan_change', { title: 'Obsolete', startPipeline: false });
  const closed = await invoke('close_change', { changeId: declinable.id, reason: 'Superseded' });
  assert.equal(closed.status, 'closed');
  await assert.rejects(() => invoke('merge_change', { changeId: declinable.id }), /not open/);

  // plan_change(startPipeline=true) tags the actual pipeline ID with workspaceSessionId/workspaceTurnId
  const autoPlanned = await invoke('plan_change', {
    title: 'Pipeline lineage check',
    description: 'Verify plan_change tags changePipelines by pipeline ID',
    startPipeline: true,
    mode: 'adaptive'
  });
  assert.ok(autoPlanned.pipeline?.id);
  const taggedPipeline = s.get('changePipelines', autoPlanned.pipeline.id);
  assert.equal(taggedPipeline?.changeId, autoPlanned.id);
  assert.equal(taggedPipeline?.workspaceSessionId, paSession.id);
  assert.equal(taggedPipeline?.workspaceTurnId, toolTurn.id);
  const paThreadCheck = await invoke('check_jobs', { scope: 'thread' });
  assert.ok(paThreadCheck.pipelines.some((p: any) => p.id === autoPlanned.pipeline.id));
  await invoke('stop_change_pipeline', { changeId: autoPlanned.id });
  await invoke('close_change', { changeId: autoPlanned.id, reason: 'Lineage test cleanup' });

  s.put('workspaceTurns', { id: toolTurn.id, status: 'completed' });
});

test('Project Assistant redeploys Docker apps, handles External Deployments, and manages Self releases for admins', async () => {
  // 1. Docker deployment + update-in-place redeploy + restart + logs + stop
  const paSession = w.createSession(owner.id, ownerDevice.id, project.id, { scopeId: scope.id });
  const turn = s.put('workspaceTurns', {
    sessionId: paSession.id,
    projectId: project.id,
    authorId: owner.id,
    deviceId: ownerDevice.id,
    scopeRevision: scope.revision,
    connectionId: connection.id,
    model: 'fixture',
    status: 'running'
  });
  const invoke = toolInvoke(w.workspaceTools(turn, await d.resolveScope(project.id, scope.id), new AbortController().signal));

  const startedDep = await invoke('deploy_app', { branch: 'main', customName: 'Prod App' });
  assert.equal(startedDep.status, 'running');
  assert.equal(startedDep.branch, 'main');
  assert.equal(startedDep.sha, await g.revision(repo, 'main'));
  assert.ok(startedDep.url.startsWith(`/deployment/${startedDep.id}/open`));

  const listed = await invoke('list_deployments', {});
  assert.ok(listed.dockerDeployments.some((x: any) => x.id === startedDep.id));

  // Advance main branch and test in-place update via redeploy_app
  const advanceWt = await g.createWorktree(repo, `pa-deploy-adv-${Date.now()}`, 'main');
  let nextMainSha = '';
  try {
    await writeFile(join(advanceWt, 'index.js'), 'console.log("v3");\n');
    await g.git(advanceWt, 'config', 'user.name', 'Updater');
    await g.git(advanceWt, 'config', 'user.email', 'upd@local');
    await g.git(advanceWt, 'add', '.');
    await g.git(advanceWt, 'commit', '-m', 'release v3');
    nextMainSha = await g.git(advanceWt, 'rev-parse', 'HEAD');
    await g.git(repo.path, 'update-ref', 'refs/heads/main', nextMainSha, startedDep.sha);
  } finally {
    await g.git(repo.path, 'worktree', 'remove', '--force', advanceWt).catch(() => {});
  }

  const redeployedUpdate = await invoke('redeploy_app', { deploymentId: startedDep.id });
  assert.equal(redeployedUpdate.mode, 'updated');
  assert.equal(redeployedUpdate.deployment.id, startedDep.id);
  assert.equal(redeployedUpdate.deployment.sha, nextMainSha);
  assert.equal(redeployedUpdate.deployment.status, 'running');

  const logs = await invoke('deployment_logs', { deploymentId: startedDep.id, lines: 50 });
  assert.match(logs.log, /mock server listening/);

  const restarted = await invoke('redeploy_app', { deploymentId: startedDep.id, forceRestart: true });
  assert.equal(restarted.mode, 'restarted');
  assert.equal(restarted.deployment.status, 'running');

  const stopped = await invoke('stop_deployment', { deploymentId: restarted.deployment.id });
  assert.equal(stopped.status, 'stopped');
  assert.ok(existsSync(dockerLogPath));

  // 2. External Deployments
  const extDep = s.put('externalDeployments', {
    projectId: project.id,
    repoId: repo.id,
    name: 'Prod SSH Server',
    policy: 'manual',
    status: 'authoring'
  });
  const extDraft = saveConnectionDraft(extDep.id, {
    content: 'export default async function () { return { ok: true }; }',
    notes: 'Mock host connection',
    checkoutPaths: ['/srv/app']
  }, owner);
  approveConnection(extDep.id, extDraft.digest, owner);

  // Operator must be denied deploy operation
  const opSession = w.createSession(operator.id, operatorDevice.id, project.id, {});
  const opTurn = s.put('workspaceTurns', {
    sessionId: opSession.id,
    projectId: project.id,
    authorId: operator.id,
    deviceId: operatorDevice.id,
    connectionId: connection.id,
    model: 'fixture',
    status: 'running'
  });
  const opInvoke = toolInvoke(w.workspaceTools(opTurn, undefined, new AbortController().signal));
  await assert.rejects(
    () => opInvoke('external_deploy_action', { deploymentId: extDep.id, operation: 'deploy' }),
    /access denied/
  );
  s.put('workspaceTurns', { id: opTurn.id, status: 'completed' });

  // Admin deploy in manual policy resolves base SHA automatically & waits for approval
  const extManualRes = await invoke('external_deploy_action', { deploymentId: extDep.id, operation: 'deploy' });
  assert.equal(extManualRes.status, 'awaiting_approval');
  assert.equal(extManualRes.approvalRequired, true);
  assert.equal(extManualRes.revision, nextMainSha);
  assert.equal(extManualRes.workspaceSessionId, paSession.id);
  assert.equal(extManualRes.workspaceTurnId, turn.id);
  assert.equal(extManualRes.commit.sha, nextMainSha);
  const rollback = await invoke('external_deploy_action', {
    deploymentId: extDep.id,
    operation: 'rollback',
    revision: nextMainSha,
    timeoutSeconds: 42
  });
  assert.equal(rollback.timeoutMs, 42000);
  assert.equal(rollback.workspaceTurnId, turn.id);
  const watch = (id: string) =>
    invoke('watch_jobs', { externalOperationIds: [id], resumeMessage: 'Check deployment results' });
  const foreign = s.put('externalOperations', { projectId: selfProject.id, operation: 'deploy', status: 'running' });
  await assert.rejects(() => watch(foreign.id), /access denied/);
  const tracked = s.put('externalOperations', {
    projectId: project.id,
    deploymentId: extDep.id,
    operation: 'deploy',
    status: 'ready',
    actorId: owner.id
  });
  const watching = await watch(tracked.id);
  assert.deepEqual(watching.watching.externalOperationIds, [tracked.id]);
  await invoke('watch_jobs', { action: 'cancel', watchId: watching.watchId });
  const cancelled = await invoke('external_deploy_action', {
    deploymentId: extDep.id,
    operation: 'cancel',
    operationId: tracked.id
  });
  assert.equal(cancelled.status, 'cancelled');
  for (const status of ['succeeded', 'failed', 'timed_out', 'cancelled', 'rejected', 'interrupted', 'awaiting_approval']) {
    s.put('externalOperations', { id: tracked.id, status });
    assert.equal((await watch(tracked.id)).alreadyDone, true);
  }
  for (let i = 0; i < 6; i++)
    s.put('externalOperations', {
      deploymentId: extDep.id,
      projectId: project.id,
      status: 'succeeded',
      operation: 'inspect',
      result: { healthy: true }
    });
  const listing = await invoke('list_deployments', { repoId: repo.id });
  const extListed = listing.externalDeployments.find((x: any) => x.id === extDep.id);
  assert.equal(extListed.lastHealth.healthy, true);
  assert.equal(extListed.recentReadOperations.length, 3);
  assert.ok(extListed.recentOperations.some((x: any) => x.id === rollback.id));
  assert.equal(extListed.pendingApprovalCount, 3);

  // 3. Self-Repository Release Approval tools (in selfProject)
  const selfSession = w.createSession(owner.id, ownerDevice.id, selfProject.id, {});
  const selfTurn = s.put('workspaceTurns', {
    sessionId: selfSession.id,
    projectId: selfProject.id,
    authorId: owner.id,
    deviceId: ownerDevice.id,
    connectionId: connection.id,
    model: 'fixture',
    status: 'running'
  });
  const selfInvoke = toolInvoke(w.workspaceTools(selfTurn, undefined, new AbortController().signal));
  const readyRel = s.put('releases', {
    sha: await g.revision(selfRepo, 'main'),
    source: 'main',
    status: 'ready',
    health: 'passed',
    workspaceSessionId: selfSession.id
  });
  const buildingRel = s.put('releases', {
    sha: 'b'.repeat(40),
    source: 'main',
    status: 'building',
    workspaceSessionId: selfSession.id
  });

  await assert.rejects(
    () => selfInvoke('request_deploy_approval', { releaseId: buildingRel.id, reason: 'Too early' }),
    /not "ready"/
  );
  const deployAct = await selfInvoke('request_deploy_approval', { releaseId: readyRel.id, reason: 'Deploy tested release' });
  assert.equal(deployAct.status, 'awaiting_approval');
  assert.equal(deployAct.action.kind, 'deploy');

  const deduped = await selfInvoke('request_deploy_approval', { releaseId: readyRel.id, reason: 'Retry duplicate' });
  assert.equal(deduped.alreadyPending, true);
  assert.equal(deduped.id, deployAct.id);

  s.put('workspaceTurns', { id: selfTurn.id, status: 'completed' });
  s.put('workspaceTurns', { id: turn.id, status: 'completed' });
});

test('Self-repo admin gates enforce admin on create_change/merge_change/close_change/delete_change and pipeline lineage commits atomically', async () => {
  // Create a feature branch in selfRepo so create_change can target it
  const wt = await g.createWorktree(selfRepo, `self-gate-${Date.now()}`, 'main');
  try {
    await writeFile(join(wt, 'gate-test.txt'), 'self gate\n');
    await g.git(wt, 'config', 'user.name', 'Admin');
    await g.git(wt, 'config', 'user.email', 'admin@local');
    await g.git(wt, 'add', '.');
    await g.git(wt, 'commit', '-m', 'self branch commit');
  } finally {
    await g.git(repo.path, 'worktree', 'remove', '--force', wt).catch(() => {});
  }
  const branchName = (await g.git(selfRepo.path, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/'))
    .split('\n')
    .find((b) => b.includes('self-gate-'))!;
  assert.ok(branchName, 'Expected self feature branch');

  const opSession = w.createSession(operator.id, operatorDevice.id, selfProject.id, {});
  const opTurn = s.put('workspaceTurns', {
    sessionId: opSession.id,
    projectId: selfProject.id,
    authorId: operator.id,
    deviceId: operatorDevice.id,
    connectionId: connection.id,
    model: 'fixture',
    status: 'running'
  });
  const opInvoke = toolInvoke(w.workspaceTools(opTurn, undefined, new AbortController().signal));

  const adminSession = w.createSession(owner.id, ownerDevice.id, selfProject.id, {});
  const adminTurn = s.put('workspaceTurns', {
    sessionId: adminSession.id,
    projectId: selfProject.id,
    authorId: owner.id,
    deviceId: ownerDevice.id,
    connectionId: connection.id,
    model: 'fixture',
    status: 'running'
  });
  const adminInvoke = toolInvoke(w.workspaceTools(adminTurn, undefined, new AbortController().signal));

  // Operator cannot create_change on selfRepo
  await assert.rejects(
    () => opInvoke('create_change', { repoId: selfRepo.id, source: branchName, title: 'Unauthorized self change' }),
    /Administrator access required/
  );

  // Admin creates the change on selfRepo
  const selfChange = await adminInvoke('create_change', {
    repoId: selfRepo.id,
    source: branchName,
    title: 'Admin self change'
  });
  assert.equal(selfChange.status, 'open');

  // Operator cannot merge_change (even without force), close_change, or delete_change on selfRepo
  await assert.rejects(
    () => opInvoke('merge_change', { changeId: selfChange.id }),
    /Administrator access required/
  );
  await assert.rejects(
    () => opInvoke('close_change', { changeId: selfChange.id, reason: 'Operator close' }),
    /Administrator access required/
  );
  await assert.rejects(
    () => opInvoke('delete_change', { changeId: selfChange.id }),
    /Administrator access required/
  );

  // Admin can close_change and delete_change on selfRepo
  const closedSelf = await adminInvoke('close_change', { changeId: selfChange.id, reason: 'Closed by admin' });
  assert.equal(closedSelf.status, 'closed');
  const deletedSelf = await adminInvoke('delete_change', { changeId: selfChange.id });
  assert.equal(deletedSelf.ok, true);

  // Atomic lineage tagging: very first changePipelines change event with status='running' already carries lineage
  const observedEvents: any[] = [];
  const onChange = (ev: any) => {
    if (ev?.kind === 'changePipelines') {
      const row = s.get('changePipelines', ev.id);
      observedEvents.push({ ev, row });
    }
  };
  s.eventBus.on('change', onChange);
  try {
    // 1. plan_change with startPipeline=true
    const planned = await adminInvoke('plan_change', {
      repoId: selfRepo.id,
      title: 'Atomic lineage via plan_change',
      startPipeline: true,
      mode: 'adaptive'
    });
    const planEv = observedEvents.find((x) => x.ev.id === planned.pipeline.id && x.row?.status === 'running');
    assert.ok(planEv, 'Expected change event for plan_change pipeline');
    assert.equal(planEv.ev.workspaceSessionId, adminSession.id);
    assert.equal(planEv.row.workspaceSessionId, adminSession.id);
    assert.equal(planEv.row.workspaceTurnId, adminTurn.id);
    await adminInvoke('stop_change_pipeline', { changeId: planned.id });
    await adminInvoke('close_change', { changeId: planned.id });

    // 2. start_change_pipeline on an open change
    observedEvents.length = 0;
    const manualChange = await adminInvoke('plan_change', {
      repoId: selfRepo.id,
      title: 'Atomic lineage via start_change_pipeline',
      startPipeline: false
    });
    const startedPipe = await adminInvoke('start_change_pipeline', {
      changeId: manualChange.id,
      mode: 'adaptive'
    });
    const startEv = observedEvents.find((x) => x.ev.id === startedPipe.id && x.row?.status === 'running');
    assert.ok(startEv, 'Expected change event for start_change_pipeline');
    assert.equal(startEv.ev.workspaceSessionId, adminSession.id);
    assert.equal(startEv.row.workspaceSessionId, adminSession.id);
    assert.equal(startEv.row.workspaceTurnId, adminTurn.id);
    await adminInvoke('stop_change_pipeline', { changeId: manualChange.id });

    // 3. start_job on selfRepo targeting existing change
    observedEvents.length = 0;
    const jobPipe = await adminInvoke('start_job', {
      repoId: selfRepo.id,
      changeId: manualChange.id,
      kind: 'implement',
      prompt: 'Check atomic lineage'
    });
    const jobEv = observedEvents.find((x) => x.ev.id === jobPipe.id && x.row?.status === 'running');
    assert.ok(jobEv, 'Expected change event for start_job self pipeline');
    assert.equal(jobEv.ev.workspaceSessionId, adminSession.id);
    assert.equal(jobEv.row.workspaceSessionId, adminSession.id);
    assert.equal(jobEv.row.workspaceTurnId, adminTurn.id);
    await adminInvoke('stop_change_pipeline', { changeId: manualChange.id });
    await adminInvoke('close_change', { changeId: manualChange.id });
  } finally {
    s.eventBus.off('change', onChange);
    s.put('workspaceTurns', { id: opTurn.id, status: 'completed' });
    s.put('workspaceTurns', { id: adminTurn.id, status: 'completed' });
  }
});

test('deploy_app, redeploy_app, and list_deployments handle previewSubdomain transfer, clear, in-place update, conflict safety, and previewOrigin metadata', async () => {
  const paSession = w.createSession(owner.id, ownerDevice.id, project.id, { scopeId: scope.id });
  const turn = s.put('workspaceTurns', {
    sessionId: paSession.id,
    projectId: project.id,
    authorId: owner.id,
    deviceId: ownerDevice.id,
    scopeRevision: scope.revision,
    connectionId: connection.id,
    model: 'fixture',
    status: 'running'
  });
  const invoke = toolInvoke(w.workspaceTools(turn, await d.resolveScope(project.id, scope.id), new AbortController().signal));
  const createdIds: string[] = [];

  const prevBase = process.env.ORCHESTRA_BASE_URL;
  const prevPreview = process.env.ORCHESTRA_PREVIEW_BASE_URL;
  const prevRelayPreview = process.env.RELAY_PREVIEW_BASE_URL;
  delete process.env.RELAY_PREVIEW_BASE_URL;
  try {
    // 1. Unconfigured preview origin omits previewOrigin while keeping previewSubdomain and /deployment/:id/open url
    delete process.env.ORCHESTRA_PREVIEW_BASE_URL;
    process.env.ORCHESTRA_BASE_URL = 'https://dashboard.example.test';
    const unconfDep = await invoke('deploy_app', { branch: 'main', customName: 'Unconf App', previewSubdomain: 'unconf-app' });
    createdIds.push(unconfDep.id);
    assert.equal(unconfDep.previewSubdomain, 'unconf-app');
    assert.equal(unconfDep.publicAccess, false);
    assert.equal(unconfDep.previewOrigin, undefined);
    assert.equal(unconfDep.url, `/deployment/${unconfDep.id}/open`);

    // 2. Origin mode active exposes previewOrigin in deploy_app, list_deployments, and redeploy_app
    process.env.ORCHESTRA_PREVIEW_BASE_URL = 'https://preview.example.test';
    const namedDep = await invoke('deploy_app', { branch: 'main', customName: 'Portal Web', publicAccess: true, previewSubdomain: 'portal-web' });
    createdIds.push(namedDep.id);
    assert.equal(namedDep.previewSubdomain, 'portal-web');
    assert.equal(namedDep.previewOrigin, 'https://portal-web.preview.example.test');
    assert.equal(namedDep.url, 'https://portal-web.preview.example.test/');

    const otherDep = await invoke('deploy_app', { branch: 'main', previewSubdomain: 'taken-elsewhere' });
    createdIds.push(otherDep.id);

    // Explicit "" disables auto-derivation from customName
    const disabledAutoDep = await invoke('deploy_app', { branch: 'main', customName: 'Should Not Slugify', previewSubdomain: '' });
    createdIds.push(disabledAutoDep.id);
    assert.equal(disabledAutoDep.previewSubdomain, null);
    assert.match(disabledAutoDep.previewOrigin, /^https:\/\/d-[0-9a-f]{32}\.preview\.example\.test$/);

    const listed = await invoke('list_deployments', {});
    const listedNamed = listed.dockerDeployments.find((x: any) => x.id === namedDep.id);
    assert.ok(listedNamed);
    assert.equal(listedNamed.publicAccess, true);
    assert.equal(listedNamed.previewSubdomain, 'portal-web');
    assert.equal(listedNamed.previewOrigin, 'https://portal-web.preview.example.test');
    assert.equal(listedNamed.url, 'https://portal-web.preview.example.test/');

    // 3. Cold restart with conflicting previewSubdomain fails BEFORE stopping the running deployment
    await assert.rejects(
      () => invoke('redeploy_app', { deploymentId: namedDep.id, forceRestart: true, previewSubdomain: 'taken-elsewhere' }),
      /already in use/
    );
    assert.equal(s.get('deployments', namedDep.id)?.status, 'running');
    assert.equal(s.get('deployments', namedDep.id)?.previewSubdomain, 'portal-web');

    // 4. Cold restart without previewSubdomain atomically transfers old deployment's subdomain & revokes old grants
    s.put('previewGrants', { deploymentId: namedDep.id, userId: owner.id, host: 'portal-web.preview.example.test', hash: s.hash('old-tok'), expires: Date.now() + 60_000 });
    const coldRestarted = await invoke('redeploy_app', { deploymentId: namedDep.id, forceRestart: true });
    createdIds.push(coldRestarted.deployment.id);
    assert.equal(coldRestarted.mode, 'restarted');
    assert.notEqual(coldRestarted.deployment.id, namedDep.id);
    assert.equal(coldRestarted.previewSubdomain, 'portal-web');
    assert.equal(coldRestarted.previewOrigin, 'https://portal-web.preview.example.test');
    assert.equal(coldRestarted.url, 'https://portal-web.preview.example.test/');
    assert.equal(s.get('deployments', namedDep.id)?.previewSubdomain, null);
    assert.equal(s.all('previewGrants').filter((g: any) => g.deploymentId === namedDep.id).length, 0);

    // 5. In-place update (SHA advanced) supports changing previewSubdomain
    const wt = await g.createWorktree(repo, `pa-sub-adv-${Date.now()}`, 'main');
    try {
      await writeFile(join(wt, 'sub.txt'), 'v4\n');
      await g.git(wt, 'config', 'user.name', 'Updater');
      await g.git(wt, 'config', 'user.email', 'upd@local');
      await g.git(wt, 'add', '.');
      await g.git(wt, 'commit', '-m', 'release v4');
      const nextSha = await g.git(wt, 'rev-parse', 'HEAD');
      await g.git(repo.path, 'update-ref', 'refs/heads/main', nextSha, coldRestarted.deployment.sha);
    } finally {
      await g.git(repo.path, 'worktree', 'remove', '--force', wt).catch(() => {});
    }

    assert.equal(coldRestarted.deployment.publicAccess, true);
    const updatedInPlace = await invoke('redeploy_app', { deploymentId: coldRestarted.deployment.id, publicAccess: false, previewSubdomain: 'portal-v2' });
    assert.equal(updatedInPlace.deployment.publicAccess, false);
    assert.equal(updatedInPlace.mode, 'updated');
    assert.equal(updatedInPlace.deployment.id, coldRestarted.deployment.id);
    assert.equal(updatedInPlace.previewSubdomain, 'portal-v2');
    assert.equal(updatedInPlace.previewOrigin, 'https://portal-v2.preview.example.test');

    // 6. Cold restart with previewSubdomain="" clears old deployment's subdomain and leaves new deployment with null
    const clearedRestart = await invoke('redeploy_app', { deploymentId: updatedInPlace.deployment.id, forceRestart: true, previewSubdomain: '' });
    createdIds.push(clearedRestart.deployment.id);
    assert.equal(clearedRestart.mode, 'restarted');
    assert.equal(clearedRestart.previewSubdomain, null);
    assert.match(clearedRestart.previewOrigin, /^https:\/\/d-[0-9a-f]{32}\.preview\.example\.test$/);
    assert.equal(s.get('deployments', updatedInPlace.deployment.id)?.previewSubdomain, null);
  } finally {
    if (prevBase === undefined) delete process.env.ORCHESTRA_BASE_URL; else process.env.ORCHESTRA_BASE_URL = prevBase;
    if (prevPreview === undefined) delete process.env.ORCHESTRA_PREVIEW_BASE_URL; else process.env.ORCHESTRA_PREVIEW_BASE_URL = prevPreview;
    if (prevRelayPreview === undefined) delete process.env.RELAY_PREVIEW_BASE_URL; else process.env.RELAY_PREVIEW_BASE_URL = prevRelayPreview;
    const { removeDeployment } = await import('../src/server/deployments.js');
    for (const id of createdIds) await removeDeployment(id).catch(() => {});
    s.put('workspaceTurns', { id: turn.id, status: 'completed' });
  }
});


test('create_external_deployment and revise_external_deployment admin MCP tools enforce scope, active-job guard, and digest preservation', async () => {
  const { saveConnectionDraft, approveConnection } = await import('../src/server/external.js');

  // Exposed in __global__ admin session as well
  const globalSession = w.createSession(owner.id, ownerDevice.id, s.GLOBAL_WORKSPACE_PROJECT_ID, {});
  const globalTurn = s.put('workspaceTurns', {
    sessionId: globalSession.id,
    projectId: s.GLOBAL_WORKSPACE_PROJECT_ID,
    authorId: owner.id,
    deviceId: ownerDevice.id,
    connectionId: connection.id,
    model: 'fixture',
    status: 'running'
  });
  try {
    const globalTools = w.workspaceTools(globalTurn, undefined, new AbortController().signal);
    const globalNames = new Set(globalTools.map((t: any) => t.name));
    assert.ok(globalNames.has('create_external_deployment'));
    assert.ok(globalNames.has('revise_external_deployment'));
  } finally {
    s.put('workspaceTurns', { id: globalTurn.id, status: 'completed' });
  }

  // Project-scoped admin session
  const session = w.createSession(owner.id, ownerDevice.id, project.id, { scopeId: scope.id });
  const turn = s.put('workspaceTurns', {
    sessionId: session.id,
    projectId: project.id,
    authorId: owner.id,
    deviceId: ownerDevice.id,
    scopeRevision: scope.revision,
    connectionId: connection.id,
    model: 'fixture',
    status: 'running'
  });

  const invoke = async (name: string, params: Record<string, any>) => {
    const mappedScope = await d.resolveScope(project.id, scope.id);
    const tools = w.workspaceTools(turn, mappedScope, new AbortController().signal);
    const tool = tools.find((t: any) => t.name === name);
    assert.ok(tool, `Missing tool ${name}`);
    const res = await tool.execute('tc-ext', params, new AbortController().signal);
    const text = res.content?.[0]?.text || '';
    if (res.isError) throw new Error(text);
    return JSON.parse(text);
  };

  try {
    // Project scope check on create_external_deployment
    await assert.rejects(
      () => invoke('create_external_deployment', {
        repoId: selfRepo.id,
        name: 'Cross-project host',
        prompt: 'Should fail scope check'
      }),
      /not found|access denied|Project/i
    );

    // Create external deployment in project scope (defaults repoId to project repo)
    const created = await invoke('create_external_deployment', {
      name: 'Prod Host',
      prompt: 'Inspect host status and logs'
    });
    assert.equal(created.status, 'authoring');
    assert.equal(created.policy, 'manual');
    assert.equal(created.repoId, repo.id);
    assert.equal(created.projectId, project.id);
    assert.equal(created.approvalRequired, true);
    assert.match(created.approvalHint, /Deployments -> External Deployments/);
    assert.ok(created.jobId);

    const job1 = s.get('jobs', created.jobId);
    assert.ok(job1);
    assert.equal(job1.kind, 'deployment_connection');
    assert.equal(job1.deploymentId, created.id);
    assert.equal(job1.autonomy, 'prepare');

    // Active onboarding job rejects revise_external_deployment
    s.put('jobs', { id: job1.id, status: 'running' });
    await assert.rejects(
      () => invoke('revise_external_deployment', {
        deploymentId: created.id,
        prompt: 'Revise while running'
      }),
      /Finish or cancel the current onboarding job first/
    );

    // Settle job, save draft & approve exact digest, then revise
    const draft = saveConnectionDraft(
      created.id,
      {
        content: '#!/usr/bin/env bash\necho ok\n',
        notes: 'Initial connection',
        checkoutPaths: [repo.path]
      },
      owner,
      job1.id
    );
    const approved = approveConnection(created.id, draft.digest, owner);
    assert.equal(approved.approvedDigest, draft.digest);
    assert.equal(approved.status, 'linked');
    s.put('jobs', { id: job1.id, status: 'succeeded' });

    const revised = await invoke('revise_external_deployment', {
      deploymentId: created.id,
      prompt: 'Add deploy operation'
    });
    assert.equal(revised.status, 'linked');
    assert.equal(revised.approvedDigest, approved.approvedDigest);
    assert.equal(revised.approvedBy, approved.approvedBy);
    assert.equal(revised.approvedAt, approved.approvedAt);
    assert.equal(revised.approvalRequired, true);
    assert.match(revised.approvalHint, /Deployments -> External Deployments/);
    assert.notEqual(revised.pendingJobId, job1.id);

    const job2 = s.get('jobs', revised.pendingJobId);
    assert.ok(job2);
    assert.equal(job2.kind, 'deployment_connection');
    assert.equal(job2.deploymentId, created.id);

    // Cross-project revise is rejected from project-scoped session
    const otherDeployment = s.put('externalDeployments', {
      repoId: selfRepo.id,
      projectId: selfProject.id,
      name: 'Self External',
      prompt: 'Self host',
      authorId: owner.id,
      status: 'authoring',
      policy: 'manual'
    });
    await assert.rejects(
      () => invoke('revise_external_deployment', {
        deploymentId: otherDeployment.id,
        prompt: 'Cross-project revise'
      }),
      /Project resource access denied/
    );
  } finally {
    s.put('workspaceTurns', { id: turn.id, status: 'completed' });
  }
});
