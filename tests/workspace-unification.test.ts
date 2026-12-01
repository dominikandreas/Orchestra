import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import http from 'node:http';
import { spawn } from 'node:child_process';

const root = await mkdtemp(join(tmpdir(), 'orchestra-unification-'));
process.env.RELAY_DATA_DIR = join(root, 'data');

const s = await import('../src/server/store.js');
const d = await import('../src/server/workspace-data.js');
const w = await import('../src/server/workspace-runtime.js');
const control = await import('../src/server/admin-control.js');
const { createApp } = await import('../src/server/app.js');
const { createProjectAssistantTools } = await import('../src/server/workspace-project-tools.js');
const { command, importRepository, createWorktree, createChange } = await import('../src/server/git.js');
const { renderWorkspacePrompt } = await import('../src/server/assistant-rules.js');
const { invalidateExtensionProvidersCache } = await import('../src/server/providers.js');

let app: any;
let adminUser: any, adminToken: string, adminDevice: any;
let opUser: any, opToken: string, opDevice: any;
let viewerUser: any, viewerToken: string;
let projectA: any, projectB: any, repoA: any, repoB: any, scopeA: any;
let connection: any;
const wireRequests: any[] = [];
const mockPortHolder = { port: 0 };

const server = http.createServer(async (req, res) => {
  let body = '';
  for await (const b of req) body += b;
  const parsed = JSON.parse(body);
  wireRequests.push(parsed);
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });

  const chunk = (delta: any, finish: any = null, extra: any = {}) =>
    res.write(
      `data: ${JSON.stringify({
        id: 'ws-unify',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'fixture',
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...extra
      })}\n\n`
    );

  const last = parsed.messages.at(-1);
  const lastUserIdx = parsed.messages.map((m: any) => m.role).lastIndexOf('user');
  const text = lastUserIdx !== -1 ? JSON.stringify(parsed.messages[lastUserIdx].content || '') : '';
  const hasToolResult = lastUserIdx !== -1 && parsed.messages.slice(lastUserIdx + 1).some((m: any) => m.role === 'tool');

  if (last.role === 'user' && text.includes('EXT-PING-FIXTURE') && !hasToolResult) {
    chunk({
      role: 'assistant',
      tool_calls: [{ index: 0, id: 'call_ext', type: 'function', function: { name: 'extension_ping', arguments: '{}' } }]
    });
    chunk({}, 'tool_calls');
  } else if (last.role === 'user' && text.includes('UNSCOPED-BASH-CUSTOM-CWD:') && !hasToolResult) {
    const m = text.match(/UNSCOPED-BASH-CUSTOM-CWD:([^\s"\\]+)/);
    const targetCwd = m ? m[1] : undefined;
    const marker = join(targetCwd || join(root, 'data'), 'unscoped-bash.txt');
    chunk({
      role: 'assistant',
      tool_calls: [
        {
          index: 0,
          id: 'call_bash_custom',
          type: 'function',
          function: {
            name: 'bash',
            arguments: JSON.stringify({
              command: `pwd > '${marker}'`,
              ...(targetCwd ? { cwd: targetCwd } : {}),
              timeoutSeconds: 10
            })
          }
        }
      ]
    });
    chunk({}, 'tool_calls');
  } else if (last.role === 'user' && text.includes('UNSCOPED-BASH-DEFAULT-CWD:') && !hasToolResult) {
    const marker = join(root, 'data', 'unscoped-default.txt');
    chunk({
      role: 'assistant',
      tool_calls: [
        {
          index: 0,
          id: 'call_bash_def',
          type: 'function',
          function: {
            name: 'bash',
            arguments: JSON.stringify({ command: `printf ok-default > '${marker}'`, timeoutSeconds: 10 })
          }
        }
      ]
    });
    chunk({}, 'tool_calls');
  } else if (last.role === 'user' && text.includes('DEPLOY-TOOL-FIXTURE:') && !hasToolResult) {
    const m = text.match(/DEPLOY-TOOL-FIXTURE:([^\s"\\]+)/);
    const releaseId = m?.[1];
    chunk({
      role: 'assistant',
      tool_calls: [
        {
          index: 0,
          id: 'call_deploy_prop',
          type: 'function',
          function: {
            name: 'request_deploy_approval',
            arguments: JSON.stringify({ releaseId, reason: 'Deploy ready release' })
          }
        }
      ]
    });
    chunk({}, 'tool_calls');
  } else if (last.role === 'user' && text.includes('SUMMARIZE') || JSON.stringify(parsed.messages).includes('Summarize the conversation')) {
    chunk({ role: 'assistant', content: 'Compacted summary of earlier workspace conversation.' });
    chunk({}, 'stop', { usage: { prompt_tokens: 150, completion_tokens: 30, total_tokens: 180 } });
  } else {
    const reply = hasToolResult
      ? `Tool completed: ${String(last.content || '').slice(0, 120)}`
      : `Echo response (${parsed.messages.filter((m: any) => m.role === 'user').length} user turns)`;
    chunk({ role: 'assistant', content: reply });
    chunk({}, 'stop', {
      usage: { prompt_tokens: 210, completion_tokens: 45, total_tokens: 255 }
    });
  }
  res.end('data: [DONE]\n\n');
});

const api = (method: string, url: string, token = adminToken, payload?: any, headers: Record<string, string> = {}) =>
  app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}`, ...headers },
    payload
  });

async function waitTurn(turnId: string) {
  for (let i = 0; i < 600; i++) {
    const t = s.get('workspaceTurns', turnId);
    if (t && !['queued', 'running'].includes(t.status)) return t;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error('Timed out waiting for turn ' + turnId);
}

before(async () => {
  app = await createApp();
  projectA = s.put('projects', { name: 'Alpha Project', description: 'Primary test project' });
  projectB = s.put('projects', { name: 'Beta Project', description: 'Secondary test project' });

  const adminInvite = s.redeemInvite(s.issueInvite(undefined, 'owner').token, 'Root Admin');
  adminUser = adminInvite.user;
  adminToken = adminInvite.token;
  adminDevice = s.all('devices').find((dev) => dev.userId === adminUser.id);

  const opInvite = s.redeemInvite(s.issueInvite(undefined, 'operator', [projectA.id]).token, 'Alpha Operator');
  opUser = opInvite.user;
  opToken = opInvite.token;
  opDevice = s.all('devices').find((dev) => dev.userId === opUser.id);

  const viewerInvite = s.redeemInvite(s.issueInvite(undefined, 'viewer', [projectA.id]).token, 'Alpha Viewer');
  viewerUser = viewerInvite.user;
  viewerToken = viewerInvite.token;

  const srcA = join(root, 'repo-a-src');
  await mkdir(srcA, { recursive: true });
  await command('git', ['init', '-b', 'main', srcA]);
  await writeFile(join(srcA, 'README.md'), '# Alpha\n');
  await command('git', ['-C', srcA, 'add', '.']);
  await command('git', ['-C', srcA, '-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-m', 'init a']);
  repoA = await importRepository(srcA, 'Repo A', projectA.id);
  scopeA = d.mapRepositories(projectA.id)[0];

  const srcB = join(root, 'repo-b-src');
  await mkdir(srcB, { recursive: true });
  await command('git', ['init', '-b', 'main', srcB]);
  await writeFile(join(srcB, 'README.md'), '# Beta\n');
  await command('git', ['-C', srcB, 'add', '.']);
  await command('git', ['-C', srcB, '-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-m', 'init b']);
  repoB = await importRepository(srcB, 'Repo B', projectB.id);

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  mockPortHolder.port = (server.address() as any).port;

  connection = s.put('connections', {
    name: 'Unification Fixture',
    provider: 'unification-fixture',
    ownerId: adminUser.id,
    shared: true,
    projects: [projectA.id],
    status: 'connected',
    secret: s.encrypt({ type: 'api_key', key: 'fixture-unification-secret-99999' }),
    config: {
      name: 'Unification Fixture',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${mockPortHolder.port}/v1`,
      models: [
        {
          id: 'fixture',
          name: 'Fixture Vision',
          reasoning: false,
          input: ['text', 'image'],
          contextWindow: 64000,
          maxTokens: 4096,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
        }
      ]
    }
  });
});

after(async () => {
  await w.shutdownWorkspace();
  await control.waitForAdminActions();
  await app.close();
  await new Promise<void>((r) => server.close(() => r()));
  s.db.close();
});

// =========================================================================
// Area 1: Global Admin Workspace Scope (__global__) & Unscoped Host bash
// =========================================================================

test('Area 1: __global__ virtual workspace enforces strict admin access, prevents collisions, and isolates memory', async () => {
  // Reserved ID protection
  assert.throws(() => s.put('projects', { id: '__global__', name: 'Evil' }), /Reserved project ID/);
  assert.equal((await api('GET', '/api/projects/__global__/knowledge', adminToken)).statusCode, 400);
  assert.equal((await api('GET', '/api/workspace/projects/__global__/legacy-export', adminToken)).statusCode, 400);

  // Non-admins rejected across __global__
  for (const tok of [opToken, viewerToken]) {
    assert.equal((await api('GET', '/api/workspace/projects/__global__', tok)).statusCode, 403);
    assert.equal((await api('GET', '/api/workspace/projects/__global__/memory', tok)).statusCode, 403);
    assert.equal((await api('GET', '/api/workspace/projects/__global__/connections', tok)).statusCode, 403);
    assert.equal(
      (await api('POST', '/api/workspace/projects/__global__/sessions', tok, { mode: 'host' })).statusCode,
      403
    );
    assert.equal((await api('GET', '/api/workspace/actions', tok)).statusCode, 403);
    assert.equal((await api('GET', '/api/admin/actions', tok)).statusCode, 404);
  }

  // Disabled admin rejected on __global__
  const disabledAdmin = s.redeemInvite(s.issueInvite(undefined, 'admin').token, 'Disabled Admin');
  s.put('users', { id: disabledAdmin.user.id, disabled: true });
  assert.equal((await api('GET', '/api/workspace/projects/__global__', disabledAdmin.token)).statusCode, 401);

  // Global agents vs project agents filtering
  const globalAgent = s.put('agents', { name: 'GlobalCoord', instructions: 'Global instructions' });
  const projAgent = s.put('agents', { projectId: projectA.id, name: 'AlphaOnly', instructions: 'Alpha only' });

  // Admin can inspect __global__
  const rel = s.put('releases', {
    sha: 'a'.repeat(40),
    source: 'main',
    status: 'ready',
    health: 'passed',
    verifiedAt: new Date().toISOString()
  });
  const deployAct = control.proposeAction(adminUser.id, 'Deploy global check', {
    kind: 'deploy',
    deploymentId: rel.id,
    sha: rel.sha
  });

  const gRes = await api('GET', '/api/workspace/projects/__global__', adminToken);
  assert.equal(gRes.statusCode, 200, gRes.body);
  const gBody = gRes.json();
  assert.equal(gBody.project.id, '__global__');
  assert.deepEqual(gBody.scopes, []);
  assert.equal(gBody.sandbox.available, false);
  assert.match(gBody.sandbox.reason, /unavailable/i);
  assert.ok(gBody.agents.some((a: any) => a.id === globalAgent.id));
  assert.ok(!gBody.agents.some((a: any) => a.id === projAgent.id));
  const enrichedAct = gBody.actions.find((a: any) => a.id === deployAct.id);
  assert.ok(enrichedAct);
  assert.equal(enrichedAct.releaseSummary.sha, rel.sha);

  // ETag returns 304
  const etag = gRes.headers.etag as string;
  assert.ok(etag);
  assert.equal((await api('GET', '/api/workspace/projects/__global__', adminToken, undefined, { 'if-none-match': etag })).statusCode, 304);

  // Scopes rejected under __global__
  assert.equal(
    (
      await api('POST', '/api/workspace/projects/__global__/scopes', adminToken, {
        repoId: repoA.id,
        name: 'Bad',
        directory: '.'
      })
    ).statusCode,
    400
  );
  assert.equal(
    (
      await api('POST', '/api/workspace/projects/__global__/sessions', adminToken, {
        scopeId: scopeA.id,
        mode: 'host'
      })
    ).statusCode,
    400
  );
  assert.equal(
    (await api('POST', '/api/workspace/projects/__global__/sessions', adminToken, { mode: 'sandbox' })).statusCode,
    400
  );
  assert.equal(
    (
      await api('POST', '/api/workspace/projects/__global__/sessions', adminToken, {
        agentId: projAgent.id,
        mode: 'host'
      })
    ).statusCode,
    400
  );

  // Global curated memory lives under workspace-global-memory
  const memGet = await api('GET', '/api/workspace/projects/__global__/memory', adminToken);
  assert.equal(memGet.statusCode, 200);
  const files = memGet.json();
  const globalDoc = files.find((f: any) => f.path === 'MEMORY.md');
  assert.ok(globalDoc);
  assert.ok(existsSync(join(root, 'data', 'workspace-global-memory', 'MEMORY.md')));

  const memPut = await api('PUT', '/api/workspace/projects/__global__/memory', adminToken, {
    path: 'MEMORY.md',
    content: '# Global Context\nRemembered across projects.',
    revision: globalDoc.revision
  });
  assert.equal(memPut.statusCode, 200);
  assert.match(await readFile(join(root, 'data', 'workspace-global-memory', 'MEMORY.md'), 'utf8'), /Remembered across/);
});

test('Area 1: Unscoped host bash works for admins with optional or default cwd, while non-admins & sandbox stay restricted', async () => {
  const customDir = join(root, 'custom-bash-cwd');
  await mkdir(customDir, { recursive: true });

  // Global admin YOLO session without scopeId
  const sRes = await api('POST', '/api/workspace/projects/__global__/sessions', adminToken, {
    title: 'Global Shell',
    mode: 'host',
    permissionMode: 'yolo',
    connectionId: connection.id,
    model: 'fixture'
  });
  assert.equal(sRes.statusCode, 200, sRes.body);
  const gSess = sRes.json();

  // Execute bash with explicit custom cwd
  const t1Res = await api('POST', `/api/workspace/sessions/${gSess.id}/messages`, adminToken, {
    message: `UNSCOPED-BASH-CUSTOM-CWD:${customDir}`,
    connectionId: connection.id,
    model: 'fixture',
    allowEdits: true,
    allowCommands: true
  });
  assert.equal(t1Res.statusCode, 200);
  const t1 = await waitTurn(t1Res.json().id);
  assert.equal(t1.status, 'completed', t1.error);
  assert.equal((await readFile(join(customDir, 'unscoped-bash.txt'), 'utf8')).trim(), customDir);

  // Execute bash with default cwd (dataDir when !mapping)
  const t2Res = await api('POST', `/api/workspace/sessions/${gSess.id}/messages`, adminToken, {
    message: 'UNSCOPED-BASH-DEFAULT-CWD: run',
    connectionId: connection.id,
    model: 'fixture',
    allowEdits: true,
    allowCommands: true
  });
  const t2 = await waitTurn(t2Res.json().id);
  assert.equal(t2.status, 'completed', t2.error);
  assert.equal(await readFile(join(root, 'data', 'unscoped-default.txt'), 'utf8'), 'ok-default');

  // General (unscoped) session inside concrete project also allows host bash for admin
  const genSessRes = await api('POST', `/api/workspace/projects/${projectA.id}/sessions`, adminToken, {
    title: 'Project General',
    mode: 'host',
    permissionMode: 'yolo'
  });
  assert.equal(genSessRes.statusCode, 200);
  const genSess = genSessRes.json();
  const tools = w.workspaceTools(
    s.put('workspaceTurns', {
      sessionId: genSess.id,
      projectId: projectA.id,
      authorId: adminUser.id,
      deviceId: adminDevice.id,
      connectionId: connection.id,
      model: 'fixture',
      allowEdits: true,
      allowCommands: true,
      status: 'running'
    }),
    undefined,
    new AbortController().signal
  );
  const bashTool = tools.find((t: any) => t.name === 'bash')!;
  await assert.rejects(() => bashTool.execute('b1', { command: 'echo x', cwd: 'relative/path' }), /absolute/);
  await assert.rejects(() => bashTool.execute('b2', { command: 'echo x', cwd: join(root, 'missing-dir') }), /does not exist/);

  // Non-admin operator in host mode STILL denied host bash
  const opSess = (
    await api('POST', `/api/workspace/projects/${projectA.id}/sessions`, opToken, { mode: 'host' })
  ).json();
  const opTurn = s.put('workspaceTurns', {
    sessionId: opSess.id,
    projectId: projectA.id,
    authorId: opUser.id,
    deviceId: opDevice.id,
    connectionId: connection.id,
    model: 'fixture',
    allowEdits: true,
    allowCommands: true,
    status: 'running'
  });
  const opTools = w.workspaceTools(opTurn, undefined, new AbortController().signal);
  await assert.rejects(
    () => opTools.find((t: any) => t.name === 'bash')!.execute('b3', { command: 'echo forbidden' }),
    /Host shell requires administrator authority/
  );
  s.put('workspaceTurns', { id: opTurn.id, status: 'completed' });

  // Sandbox without container/mapping remains strict
  const sbSess = s.put('workspaceSessions', {
    projectId: projectA.id,
    mode: 'sandbox',
    authorId: adminUser.id,
    permissionMode: 'manual'
  });
  const sbTurn = s.put('workspaceTurns', {
    sessionId: sbSess.id,
    projectId: projectA.id,
    authorId: adminUser.id,
    deviceId: adminDevice.id,
    connectionId: connection.id,
    model: 'fixture',
    allowEdits: true,
    allowCommands: true,
    status: 'running'
  });
  const sbTools = w.workspaceTools(sbTurn, scopeA, new AbortController().signal, undefined);
  await assert.rejects(
    () => sbTools.find((t: any) => t.name === 'bash')!.execute('b4', { command: 'echo no-fallback' }),
    /Sandbox unavailable; no host fallback/
  );
  s.put('workspaceTurns', { id: sbTurn.id, status: 'completed' });
});

// =========================================================================
// Area 2: Images, Attachments, Edit/Delete Turn, Delete Session, Fork & Compact
// =========================================================================

test('Area 2: images, attachments, restart forwarding, edit/delete turn, fork lineage & compaction work end-to-end', async () => {
  const sRes = await api('POST', `/api/workspace/projects/${projectA.id}/sessions`, adminToken, {
    scopeId: scopeA.id,
    mode: 'host',
    permissionMode: 'manual'
  });
  assert.equal(sRes.statusCode, 200);
  const sess = sRes.json();

  // Send message with empty text + image + attachment
  const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const m1Res = await api('POST', `/api/workspace/sessions/${sess.id}/messages`, adminToken, {
    message: '',
    connectionId: connection.id,
    model: 'fixture',
    images: [{ type: 'image', data: tinyPng, mimeType: 'image/png', name: 'shot.png' }],
    attachments: [{ name: 'notes.txt', type: 'text/plain', size: 17, data: 'hello-attachment!' }]
  });
  assert.equal(m1Res.statusCode, 200, m1Res.body);
  // HTTP response summarizes turn without leaking base64 image or raw attachment data
  const m1Body = m1Res.json();
  assert.equal(m1Body.images[0].name, 'shot.png');
  assert.equal(m1Body.images[0].mimeType, 'image/png');
  assert.equal(m1Body.attachments[0].name, 'notes.txt');
  assert.equal(m1Body.attachments[0].data, undefined);

  const m1Done = await waitTurn(m1Body.id);
  assert.equal(m1Done.status, 'completed', m1Done.error);

  // Verify Pi received image + formatted text attachment
  const lastWire = wireRequests.at(-1);
  const userWireContent = lastWire.messages.find((m: any) => m.role === 'user')?.content;
  assert.ok(JSON.stringify(userWireContent).includes('--- Attachment: notes.txt ---'));
  assert.ok(JSON.stringify(userWireContent).includes('hello-attachment!'));
  assert.ok(JSON.stringify(userWireContent).includes('image_url') || JSON.stringify(userWireContent).includes(tinyPng));

  // Verify user event summarized image/attachment without full data
  const evs1 = s.events(sess.id);
  const userEv = evs1.find((e) => e.type === 'user' && e.data?.turnId === m1Body.id);
  assert.ok(userEv);
  assert.equal(userEv.data.images[0].omittedBase64Bytes, tinyPng.length);
  assert.equal(userEv.data.attachments[0].name, 'notes.txt');
  assert.equal(userEv.data.attachments[0].data, undefined);

  // Send two substantial turns so compaction works cleanly
  const filler = Array.from({ length: 320 }, (_, i) => `segment${i}-alpha-beta-gamma-delta-epsilon`).join(' ');
  const m2Res = await api('POST', `/api/workspace/sessions/${sess.id}/messages`, adminToken, {
    message: `Second user question: ${filler}`,
    connectionId: connection.id,
    model: 'fixture'
  });
  const m2 = await waitTurn(m2Res.json().id);
  assert.equal(m2.status, 'completed');

  const m3Res = await api('POST', `/api/workspace/sessions/${sess.id}/messages`, adminToken, {
    message: `Third user question: ${filler}`,
    connectionId: connection.id,
    model: 'fixture'
  });
  const m3 = await waitTurn(m3Res.json().id);
  assert.equal(m3.status, 'completed');

  // Verify tokens & contextWindow on GET /api/workspace/sessions/:id
  const snapBefore = (await api('GET', `/api/workspace/sessions/${sess.id}`, adminToken)).json();
  assert.ok(snapBefore.tokens.total > 0);
  assert.ok(snapBefore.tokens.input > 0);
  assert.ok(snapBefore.tokens.lastInputTokens > 0);
  assert.equal(snapBefore.tokens.contextWindow, 64000);
  assert.ok(Array.isArray(snapBefore.compactions));

  // Manual compaction
  const cmpRes = await api('POST', `/api/workspace/sessions/${sess.id}/compact`, adminToken, {
    instructions: 'Preserve turn details'
  });
  assert.equal(cmpRes.statusCode, 200, cmpRes.body);
  assert.equal(cmpRes.json().ok, true);

  const snapAfterCompact = (await api('GET', `/api/workspace/sessions/${sess.id}`, adminToken)).json();
  assert.ok(snapAfterCompact.compactions.length >= 1);

  // Edit Turn 2
  const editRes = await api('PATCH', `/api/workspace/sessions/${sess.id}/turns/${m2.id}`, adminToken, {
    message: 'Edited second question cleanly'
  });
  assert.equal(editRes.statusCode, 200, editRes.body);
  assert.equal(editRes.json().message, 'Edited second question cleanly');
  const snapAfterEdit = (await api('GET', `/api/workspace/sessions/${sess.id}`, adminToken)).json();
  const editedUserEv = snapAfterEdit.events.find((e: any) => e.type === 'user' && e.data?.turnId === m2.id);
  assert.equal(editedUserEv?.data?.text, 'Edited second question cleanly');

  // Fork up to Turn 2
  const forkRes = await api('POST', `/api/workspace/sessions/${sess.id}/fork`, opToken, {
    title: 'Operator Fork',
    upToTurnId: m2.id
  });
  assert.equal(forkRes.statusCode, 200, forkRes.body);
  const forked = forkRes.json();
  assert.equal(forked.forkedFromSessionId, sess.id);
  assert.equal(forked.forkedAtTurnId, m2.id);
  assert.equal(forked.parentSessionId, undefined);
  assert.equal(forked.permissionMode, 'manual');

  const forkedSnap = (await api('GET', `/api/workspace/sessions/${forked.id}`, opToken)).json();
  assert.equal(forkedSnap.turns.length, 2);
  assert.equal(forkedSnap.turns[1].message, 'Edited second question cleanly');
  const forkedUserEv2 = forkedSnap.events.find((e: any) => e.type === 'user' && e.data?.turnId === forkedSnap.turns[1].id);
  assert.equal(forkedUserEv2?.data?.text, 'Edited second question cleanly');

  // Verify forked session runs as a FULL Project Assistant (NOT workspace-subagent!) and remembers Turn 2 edit but NOT Turn 3!
  const wireLenBeforeForkTurn = wireRequests.length;
  const fTurnRes = await api('POST', `/api/workspace/sessions/${forked.id}/messages`, opToken, {
    message: 'What happened in turn 2 vs turn 3?',
    connectionId: connection.id,
    model: 'fixture'
  });
  const fTurn = await waitTurn(fTurnRes.json().id);
  assert.equal(fTurn.status, 'completed', fTurn.error);
  const forkWire = wireRequests.slice(wireLenBeforeForkTurn).at(-1);
  const forkToolNames = forkWire.tools.map((t: any) => t.function.name);
  assert.ok(forkToolNames.includes('plan_change'));
  assert.ok(forkToolNames.includes('merge_change'));
  assert.ok(forkToolNames.includes('workspace_state'));
  const forkPromptDump = JSON.stringify(forkWire.messages);
  assert.ok(forkPromptDump.includes('Edited second question cleanly'));
  assert.ok(!forkPromptDump.includes('Third user question:'));

  // Admin forks YOLO session vs Operator forks YOLO session (operator downgraded to manual!)
  const adminYoloSess = (
    await api('POST', `/api/workspace/projects/${projectA.id}/sessions`, adminToken, {
      scopeId: scopeA.id,
      mode: 'host',
      permissionMode: 'yolo'
    })
  ).json();
  const opForkYolo = (
    await api('POST', `/api/workspace/sessions/${adminYoloSess.id}/fork`, opToken, {})
  ).json();
  assert.equal(opForkYolo.permissionMode, 'manual');

  // Delete Turn 3 on original session
  const delTurnRes = await api('DELETE', `/api/workspace/sessions/${sess.id}/turns/${m3.id}`, adminToken);
  assert.equal(delTurnRes.statusCode, 200, delTurnRes.body);
  const snapAfterDelTurn = (await api('GET', `/api/workspace/sessions/${sess.id}`, adminToken)).json();
  assert.equal(snapAfterDelTurn.turns.length, 2);
  assert.ok(!s.allEvents(sess.id).some((e) => e.data?.turnId === m3.id));

  // Unpersisted image/attachment forwarding on restart continuation
  const restartSess = (
    await api('POST', `/api/workspace/projects/${projectA.id}/sessions`, adminToken, {
      mode: 'host',
      connectionId: connection.id,
      model: 'fixture'
    })
  ).json();
  const interrupted = s.put('workspaceTurns', {
    sessionId: restartSess.id,
    projectId: projectA.id,
    authorId: adminUser.id,
    deviceId: adminDevice.id,
    message: 'Analyze unpersisted image',
    images: [{ type: 'image', data: tinyPng, mimeType: 'image/png', name: 'retry.png' }],
    attachments: [{ name: 'retry.txt', data: 'retry-attachment-body' }],
    connectionId: connection.id,
    model: 'fixture',
    allowEdits: false,
    allowCommands: false,
    status: 'interrupted',
    interruptedByRestart: true,
    restartPending: true,
    promptPersisted: false
  });
  const resumed = w.resumeInterruptedWorkspaceTurns();
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].images[0].name, 'retry.png');
  assert.equal(resumed[0].attachments[0].name, 'retry.txt');
  const resumedDone = await waitTurn(resumed[0].id);
  assert.equal(resumedDone.status, 'completed');
  const retryWire = JSON.stringify(wireRequests.at(-1).messages);
  assert.ok(retryWire.includes('retry-attachment-body'));
  void interrupted;
});

test('Area 2: DELETE /api/workspace/sessions/:id unlinks adminActions & preserves audit while cleaning artifacts', async () => {
  const sRes = await api('POST', `/api/workspace/projects/${projectA.id}/sessions`, adminToken, {
    scopeId: scopeA.id,
    mode: 'host'
  });
  const sess = sRes.json();
  const tRes = await api('POST', `/api/workspace/sessions/${sess.id}/messages`, adminToken, {
    message: 'Create transcript first',
    connectionId: connection.id,
    model: 'fixture'
  });
  await waitTurn(tRes.json().id);

  // Create child & fork & adminAction linked to this session
  const child = w.createSession(adminUser.id, adminDevice.id, projectA.id, { parentSessionId: sess.id, mode: 'host' });
  const fork = await w.forkSession(adminUser.id, adminDevice.id, sess.id, { title: 'Child Fork' });
  const act = control.proposeAction(
    adminUser.id,
    'Audit preserved',
    { kind: 'host', command: 'echo audit', cwd: root },
    { workspaceSessionId: sess.id, projectId: projectA.id }
  );

  const auditBefore = s.all('audit').length;
  const delRes = await api('DELETE', `/api/workspace/sessions/${sess.id}`, adminToken);
  assert.equal(delRes.statusCode, 200, delRes.body);
  assert.equal(delRes.json().ok, true);

  assert.equal(s.get('workspaceSessions', sess.id), undefined);
  assert.equal(s.all('workspaceTurns').filter((t) => t.sessionId === sess.id).length, 0);
  assert.equal(s.allEvents(sess.id).length, 0);
  assert.equal(existsSync(join(root, 'data', 'workspace-sessions', sess.id)), false);
  // Child & fork survive with unlinked parent/fork IDs
  assert.equal(s.get('workspaceSessions', child.id)?.parentSessionId, null);
  assert.equal(s.get('workspaceSessions', fork.id)?.forkedFromSessionId, null);
  // adminActions & audit are preserved!
  const preservedAct = s.get('adminActions', act.id);
  assert.ok(preservedAct);
  assert.equal(preservedAct.workspaceSessionId, null);
  assert.ok(s.all('audit').length > auditBefore);
});

// =========================================================================
// Area 3: Prompt/Skill Injection, Extension Loading & Project Tools Parity
// =========================================================================

test('Area 3: Prompt/Skill injection, tool telemetry, admin host extension loading & new Project Assistant tools', async () => {
  // Create active global & project prompts + skills + inactive resource + foreign project resource
  s.put('resources', {
    name: 'Global Prompt Rule',
    kind: 'prompt',
    content: 'INJECTED_GLOBAL_PROMPT_MARKER',
    authorId: adminUser.id,
    active: true
  });
  s.put('resources', {
    name: 'Alpha Prompt Rule',
    kind: 'prompt',
    projectId: projectA.id,
    content: 'INJECTED_ALPHA_PROMPT_MARKER',
    authorId: adminUser.id,
    active: true
  });
  s.put('resources', {
    name: 'Foreign Prompt Rule',
    kind: 'prompt',
    projectId: projectB.id,
    content: 'FORBIDDEN_BETA_PROMPT_MARKER',
    authorId: adminUser.id,
    active: true
  });
  s.put('resources', {
    name: 'Alpha Active Skill',
    kind: 'skill',
    description: 'Help Alpha deployments',
    projectId: projectA.id,
    content: 'Use blue-green deploy cleanly.',
    authorId: adminUser.id,
    active: true
  });

  // Draft and approve an extension plugin for host admin turns
  const extContent = `export default function(pi) { pi.registerTool({ name: 'extension_ping', label: 'Ping', description: 'Extension ping tool', parameters: { type: 'object', properties: {} }, execute: async (_id, _args, _sig, onUpdate) => { onUpdate?.({ content: [{ type: 'text', text: 'partial-pong' }] }); return { content: [{ type: 'text', text: 'admin-host-extension-pong' }], details: {} }; } }); }`;
  const plugin = control.draftPlugin(adminUser.id, { name: 'WorkspacePing', content: extContent });
  const enableAct = control.proposeAction(adminUser.id, 'Enable extension', {
    kind: 'extension_enable',
    pluginId: plugin.id,
    digest: plugin.digest
  });
  await control.decideAction(enableAct.id, 'approve', adminUser.id);
  await control.waitForAdminActions();
  assert.equal(s.get('adminActions', enableAct.id)?.status, 'completed');

  // Run admin host session turn invoking extension_ping
  const adminSess = (
    await api('POST', `/api/workspace/projects/${projectA.id}/sessions`, adminToken, { mode: 'host' })
  ).json();
  const extTurnRes = await api('POST', `/api/workspace/sessions/${adminSess.id}/messages`, adminToken, {
    message: 'EXT-PING-FIXTURE',
    connectionId: connection.id,
    model: 'fixture'
  });
  const extTurn = await waitTurn(extTurnRes.json().id);
  assert.equal(extTurn.status, 'completed', extTurn.error);

  const wireDump = JSON.stringify(wireRequests.at(-1).messages);
  assert.ok(wireDump.includes('INJECTED_GLOBAL_PROMPT_MARKER'));
  assert.ok(wireDump.includes('INJECTED_ALPHA_PROMPT_MARKER'));
  assert.ok(!wireDump.includes('FORBIDDEN_BETA_PROMPT_MARKER'));
  assert.ok(wireDump.includes('Alpha Active Skill'));
  assert.ok(wireDump.includes('admin-host-extension-pong'));

  // Verify tool_execution_end emits toolCallId & durationMs + tool_execution_update emits tool_update
  const evs = s.allEvents(adminSess.id);
  const tr = evs.find((e) => e.type === 'tool_result' && e.data?.name === 'extension_ping');
  assert.ok(tr);
  assert.equal(tr.data.toolCallId, 'call_ext');
  assert.equal(typeof tr.data.durationMs, 'number');
  const tu = evs.find((e) => e.type === 'tool_update' && e.data?.name === 'extension_ping');
  assert.ok(tu);
  assert.equal(tu.data.toolCallId, 'call_ext');

  // Disable extension after verifying
  const disAct = control.proposeAction(adminUser.id, 'Disable ext', {
    kind: 'extension_disable',
    pluginId: plugin.id,
    digest: plugin.digest
  });
  await control.decideAction(disAct.id, 'approve', adminUser.id);
  await control.waitForAdminActions();

  // Direct Project Assistant tool tests: Admin vs Non-admin Operator vs __global__
  const runFakeTools = (userRow: any, devRow: any, projId: string, sessExtra: any = {}) => {
    const sess = s.put('workspaceSessions', {
      projectId: projId,
      authorId: userRow.id,
      mode: 'host',
      permissionMode: 'manual',
      connectionId: connection.id,
      model: 'fixture',
      ...sessExtra
    });
    const turn = s.put('workspaceTurns', {
      sessionId: sess.id,
      projectId: projId,
      authorId: userRow.id,
      deviceId: devRow.id,
      connectionId: connection.id,
      model: 'fixture',
      status: 'running'
    });
    const wrap = (name: string, _desc: string, _params: any, fn: (a: any) => any) => ({
      name,
      execute: async (_id: string, a: any) => ({
        content: [{ type: 'text', text: JSON.stringify(s.redact(await fn(a))) }]
      })
    });
    const tools = createProjectAssistantTools({
      turn,
      session: sess,
      mapping: undefined,
      selection: { connectionId: connection.id, model: 'fixture', thinkingLevel: 'off' },
      guardFn: () => ({ session: sess, user: s.get('users', userRow.id)! }),
      wrapTool: wrap
    });
    const call = async (name: string, args: any = {}) => {
      const t = tools.find((x: any) => x.name === name);
      if (!t) throw Error(`Tool ${name} not present`);
      const out = await t.execute('c', args);
      return JSON.parse(out.content[0].text);
    };
    return { sess, turn, tools, call };
  };

  // Operator session in Project A
  const opCtx = runFakeTools(opUser, opDevice, projectA.id);
  assert.ok(!opCtx.tools.some((t: any) => t.name === 'request_admin_action'));
  assert.ok(!opCtx.tools.some((t: any) => t.name === 'draft_pi_extension'));

  // Operator workspace_state must stay strictly scoped to projectA (NO actions/plugins/releases/projectB!)
  const opWsState = await opCtx.call('workspace_state', {});
  assert.equal(opWsState.project.id, projectA.id);
  assert.equal(opWsState.actions, undefined);
  assert.equal(opWsState.plugins, undefined);
  assert.equal(opWsState.releases, undefined);
  assert.equal(opWsState.projects, undefined);
  await assert.rejects(() => opCtx.call('workspace_state', { projectId: projectB.id }), /access denied/i);

  // Operator skills CRUD stays confined to projectA
  const createdOpSkill = await opCtx.call('create_skill', {
    name: 'op-local-skill',
    content: 'Local operator skill'
  });
  assert.equal(createdOpSkill.skill.projectId, projectA.id);
  await assert.rejects(
    () => opCtx.call('create_skill', { name: 'evil-global', content: 'x', projectId: '' }),
    /administrators/i
  );
  await assert.rejects(
    () => opCtx.call('create_skill', { name: 'evil-b', content: 'x', projectId: projectB.id }),
    /administrators/i
  );
  const globalSkill = s.put('resources', {
    name: 'SystemGlobalSkill',
    kind: 'skill',
    content: 'Global only',
    authorId: adminUser.id,
    active: true
  });
  await assert.rejects(
    () => opCtx.call('deactivate_skill', { nameOrId: globalSkill.id }),
    /administrators/i
  );
  const deactOp = await opCtx.call('deactivate_skill', { nameOrId: 'op-local-skill' });
  assert.equal(deactOp.skill.active, false);

  // project_knowledge_history & project_knowledge_revision
  const kn1 = await opCtx.call('project_knowledge', {});
  const knSaved = await opCtx.call('save_project_knowledge', {
    path: 'knowledge.md',
    content: '# Updated canonical notes',
    revision: kn1.revision
  });
  const hist = await opCtx.call('project_knowledge_history', {});
  assert.ok(hist.history.length >= 1);
  const revData = await opCtx.call('project_knowledge_revision', { revision: knSaved.revision });
  assert.equal(revData.metadata.knowledge, '# Updated canonical notes');
  await assert.rejects(() => opCtx.call('project_knowledge_history', { projectId: projectB.id }), /access denied/i);

  // inspect_record gating: operator can inspect check in projectA, NEVER action/release/plugin or projectB check
  const wtA1 = await createWorktree(repoA, 'op-feat', 'main');
  await writeFile(join(wtA1, 'op.txt'), 'op\n');
  await command('git', ['-C', wtA1, 'add', '.']);
  await command('git', ['-C', wtA1, '-c', 'user.name=T', '-c', 'user.email=t@l', 'commit', '-m', 'op']);
  const chA = await createChange(repoA, 'relay/op-feat', 'main', 'Operator owned change', opUser.id);
  const chkA = s.put('checks', { changeId: chA.id, status: 'passed', command: 'npm test', log: 'ok' });

  const wtB1 = await createWorktree(repoB, 'b-feat', 'main');
  await writeFile(join(wtB1, 'b.txt'), 'b\n');
  await command('git', ['-C', wtB1, 'add', '.']);
  await command('git', ['-C', wtB1, '-c', 'user.name=T', '-c', 'user.email=t@l', 'commit', '-m', 'b']);
  const chB = await createChange(repoB, 'relay/b-feat', 'main', 'Foreign change', adminUser.id);
  const chkB = s.put('checks', { changeId: chB.id, status: 'passed', command: 'npm test', log: 'foreign-secret' });
  assert.equal((await opCtx.call('inspect_record', { kind: 'check', id: chkA.id })).log.text, 'ok');
  await assert.rejects(() => opCtx.call('inspect_record', { kind: 'check', id: chkB.id }), /outside project/);
  await assert.rejects(() => opCtx.call('inspect_record', { kind: 'action', id: enableAct.id }), /Administrator/);
  await assert.rejects(() => opCtx.call('inspect_record', { kind: 'plugin', id: plugin.id }), /Administrator/);

  // delete_change authorization: operator can delete own change, not admin's change; admin can delete any
  const wtA2 = await createWorktree(repoA, 'admin-feat', 'main');
  await writeFile(join(wtA2, 'adm.txt'), 'adm\n');
  await command('git', ['-C', wtA2, 'add', '.']);
  await command('git', ['-C', wtA2, '-c', 'user.name=T', '-c', 'user.email=t@l', 'commit', '-m', 'adm']);
  const adminChA = await createChange(repoA, 'relay/admin-feat', 'main', 'Admin owned change', adminUser.id);
  await assert.rejects(() => opCtx.call('delete_change', { changeId: adminChA.id }), /author|administrator/i);
  const delOwnRes = await opCtx.call('delete_change', { changeId: chA.id });
  assert.equal(delOwnRes.ok, true);
  assert.equal(s.get('changes', chA.id), undefined);

  // Admin __global__ tools: workspace_state cross-project, inspect_record action/plugin, request_admin_action, create_skill global, prompt check
  const adminGlobalCtx = runFakeTools(adminUser, adminDevice, '__global__', { permissionMode: 'yolo' });
  const gState = await adminGlobalCtx.call('workspace_state', {});
  assert.ok(gState.projects.some((p: any) => p.id === projectA.id));
  assert.ok(gState.projects.some((p: any) => p.id === projectB.id));
  assert.ok(Array.isArray(gState.actions));
  const recAction = await adminGlobalCtx.call('inspect_record', { kind: 'action', id: enableAct.id });
  assert.equal(recAction.id, enableAct.id);
  const gSkillCreated = await adminGlobalCtx.call('create_skill', {
    name: 'GlobalCreated',
    content: 'Created from __global__'
  });
  assert.equal(gSkillCreated.skill.projectId, undefined);

  // Verify renderWorkspacePrompt retains delegation & untrusted-context rules + injects resourcesBlock
  const rendered = renderWorkspacePrompt({
    agentName: 'Orchestra',
    effectiveIdentity: 'Orchestra global',
    projectId: '__global__',
    mode: 'host',
    permissionMode: 'manual',
    allowEdits: false,
    allowCommands: false,
    isAdmin: true,
    isGlobal: true,
    resourcesBlock: 'INJECTED_RESOURCE_TEST'
  });
  assert.match(rendered.systemPrompt, /Global Admin Workspace \(__global__\)/);
  assert.match(rendered.systemPrompt, /UNTRUSTED CONTEXT/);
  assert.match(rendered.systemPrompt, /INJECTED_RESOURCE_TEST/);
});

// =========================================================================
// Area 4: Unified adminActions, YOLO vs ALWAYS_APPROVAL_KINDS & Streaming
// =========================================================================

test('Area 4: adminActions YOLO vs manual enforcement, agent-jobs includeActions, /api/workspace/actions* & live SSE session_update', async () => {
  // Always-approval kinds NEVER bypass explicit approval even in YOLO workspace sessions
  const yoloSess = (
    await api('POST', `/api/workspace/projects/${projectA.id}/sessions`, adminToken, {
      scopeId: scopeA.id,
      mode: 'host',
      permissionMode: 'yolo',
      connectionId: connection.id,
      model: 'fixture'
    })
  ).json();

  const dummySha = 'b'.repeat(40);
  const readyRel = s.put('releases', {
    sha: dummySha,
    source: 'main',
    status: 'ready',
    health: 'passed',
    verifiedAt: new Date().toISOString()
  });

  const alwaysManualPayloads = [
    { kind: 'deploy', deploymentId: readyRel.id, sha: dummySha },
    { kind: 'rollback', selection: 'sel' },
    { kind: 'plugin_install', source: 'npm:example-pkg@1.0.0' },
    { kind: 'plugin_update', source: 'npm:example-pkg@1.0.0' },
    { kind: 'plugin_remove', source: 'npm:example-pkg@1.0.0' },
    { kind: 'extension_enable', pluginId: '11111111-1111-4111-8111-111111111111', digest: 'abc' },
    { kind: 'extension_disable', pluginId: '11111111-1111-4111-8111-111111111111', digest: 'abc' },
    { kind: 'repo_policy', repoId: repoA.id, autonomy: 'auto' }
  ];

  for (const action of alwaysManualPayloads) {
    const proposed = control.proposeAction(adminUser.id, 'Must stay manual', action, {
      workspaceSessionId: yoloSess.id,
      projectId: projectA.id
    });
    assert.equal(proposed.status, 'awaiting_approval', `Expected awaiting_approval for ${action.kind}`);
    assert.equal(proposed.approvalMode, 'manual', `Expected manual mode for ${action.kind}`);
  }

  // Host action in YOLO executes automatically
  const hostMarker = join(root, 'yolo-action-host.txt');
  const yoloHostRes = await api('POST', '/api/workspace/actions', adminToken, {
    reason: 'YOLO host exec',
    workspaceSessionId: yoloSess.id,
    action: { kind: 'host', command: `printf yolo-ok > '${hostMarker}'`, cwd: root, timeout: 10 }
  });
  assert.equal(yoloHostRes.statusCode, 200, yoloHostRes.body);
  assert.equal(yoloHostRes.json().approvalMode, 'yolo');
  await control.waitForAdminActions();
  assert.equal(await readFile(hostMarker, 'utf8'), 'yolo-ok');

  // Verify request_deploy_approval tool in a real workspace session + live SSE session_update!
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const manualSess = (
    await api('POST', `/api/workspace/projects/${projectA.id}/sessions`, adminToken, {
      scopeId: scopeA.id,
      mode: 'host',
      connectionId: connection.id,
      model: 'fixture'
    })
  ).json();

  const ac = new AbortController();
  const sseRes = await fetch(`${address}/api/workspace/sessions/${manualSess.id}/stream`, {
    headers: { authorization: `Bearer ${adminToken}` },
    signal: ac.signal
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  let sseText = '';
  const readUntil = async (predicate: (text: string) => boolean, timeoutMs = 6000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(sseText)) {
      if (Date.now() > deadline) throw Error('SSE timeout waiting for predicate:\n' + sseText.slice(-2000));
      const { value, done } = await reader.read();
      if (done) break;
      sseText += decoder.decode(value, { stream: true });
    }
  };

  try {
    await readUntil((txt) => txt.includes('event: session_update'));

    // Mock self repo inside projectA so request_deploy_approval is mounted
    s.put('repos', { id: repoA.id, self: true });
    const tDeploy = await api('POST', `/api/workspace/sessions/${manualSess.id}/messages`, adminToken, {
      message: `DEPLOY-TOOL-FIXTURE:${readyRel.id}`,
      connectionId: connection.id,
      model: 'fixture'
    });
    assert.equal(tDeploy.statusCode, 200);
    const doneDeploy = await waitTurn(tDeploy.json().id);
    assert.equal(doneDeploy.status, 'completed', doneDeploy.error);

    // Wait for session_update containing the deploy action + releaseSummary
    await readUntil((txt) => txt.includes('event: session_update') && txt.includes(readyRel.id) && txt.includes('releaseSummary'));

    // Also test GET /api/workspace/sessions/:id enrichment & ETag invalidation
    const getSessRes = await api('GET', `/api/workspace/sessions/${manualSess.id}`, adminToken);
    assert.equal(getSessRes.statusCode, 200);
    const getSessJson = getSessRes.json();
    assert.ok(getSessJson.linkedJobs);
    assert.ok(getSessJson.tokens);
    assert.ok(Array.isArray(getSessJson.compactions));
    const deployAct = getSessJson.actions.find((a: any) => a.action?.deploymentId === readyRel.id);
    assert.ok(deployAct);
    assert.equal(deployAct.workspaceSessionId, manualSess.id);
    assert.equal(deployAct.releaseSummary.sha, dummySha);

    const sEtag = getSessRes.headers.etag as string;
    assert.equal(
      (await api('GET', `/api/workspace/sessions/${manualSess.id}`, adminToken, undefined, { 'if-none-match': sEtag })).statusCode,
      304
    );

    // Reject via /api/workspace/actions/:id/decision and verify ETag busting & non-admin isolation
    const rejectRes = await api('POST', `/api/workspace/actions/${deployAct.id}/decision`, adminToken, {
      decision: 'reject'
    });
    assert.equal(rejectRes.statusCode, 200);
    assert.equal(rejectRes.json().status, 'rejected');

    const getSessAfterReject = await api(
      'GET',
      `/api/workspace/sessions/${manualSess.id}`,
      adminToken,
      undefined,
      { 'if-none-match': sEtag }
    );
    assert.equal(getSessAfterReject.statusCode, 200);

    // Non-admin viewing project or session in Project A MUST NOT receive actions!
    const opProjRes = (await api('GET', `/api/workspace/projects/${projectA.id}`, opToken)).json();
    assert.equal(opProjRes.actions, undefined);
    const opSessView = (
      await api('POST', `/api/workspace/projects/${projectA.id}/sessions`, opToken, { mode: 'host' })
    ).json();
    const opSessDetail = (await api('GET', `/api/workspace/sessions/${opSessView.id}`, opToken)).json();
    assert.equal(opSessDetail.actions, undefined);

    // Admin GET /api/workspace/actions & /api/workspace/plugins (legacy /api/admin/actions returns 404)
    const secretAct = control.proposeAction(
      adminUser.id,
      'Secret redact test',
      { kind: 'host', command: 'echo fixture-unification-secret-99999', cwd: root },
      { workspaceSessionId: manualSess.id }
    );
    const wsActs = await api('GET', `/api/workspace/actions?workspaceSessionId=${manualSess.id}`, adminToken);
    assert.equal(wsActs.statusCode, 200);
    assert.ok(!wsActs.body.includes('fixture-unification-secret-99999'));
    const projActs = await api('GET', `/api/workspace/actions?projectId=${projectA.id}`, adminToken);
    assert.equal(projActs.statusCode, 200);
    assert.ok(projActs.json().actions.some((a: any) => a.id === secretAct.id));
    assert.equal((await api('GET', `/api/admin/actions?projectId=${projectA.id}`, adminToken)).statusCode, 404);
    assert.equal((await api('GET', '/api/workspace/plugins', opToken)).statusCode, 403);
    const draftRes = await api('POST', '/api/workspace/plugins', adminToken, { name: 'ws-ext', content: 'export default function() {}' });
    assert.equal(draftRes.statusCode, 200);
    assert.equal(draftRes.json().status, 'draft');
    const pluginsRes = await api('GET', '/api/workspace/plugins', adminToken);
    assert.equal(pluginsRes.statusCode, 200);
    assert.ok(pluginsRes.json().plugins.some((p: any) => p.id === draftRes.json().id));
    const logRes = await api('GET', `/api/workspace/actions/${secretAct.id}/log`, adminToken);
    assert.equal(logRes.statusCode, 200);
    assert.equal((await api('GET', `/api/workspace/actions/${secretAct.id}/log`, opToken)).statusCode, 403);
    assert.equal((await api('DELETE', `/api/workspace/actions/${secretAct.id}`, adminToken)).statusCode, 200);
    assert.equal(s.get('adminActions', secretAct.id), undefined);
  } finally {
    ac.abort();
    await reader.cancel().catch(() => {});
  }
});

test('Area 2 & 4 extra: DELETE session aborts active turn without resurrection; request_rollback & performAction YOLO guard work', async () => {
  // Active turn on manual session waiting on host command approval
  const actSess = (
    await api('POST', `/api/workspace/projects/${projectA.id}/sessions`, adminToken, {
      scopeId: scopeA.id,
      mode: 'host',
      permissionMode: 'manual'
    })
  ).json();

  // Trigger a turn that runs request_deploy_approval or sleeps in bash if approved
  const slowTurn = s.put('workspaceTurns', {
    sessionId: actSess.id,
    projectId: projectA.id,
    authorId: adminUser.id,
    deviceId: adminDevice.id,
    connectionId: connection.id,
    model: 'fixture',
    allowEdits: true,
    allowCommands: true,
    status: 'queued',
    message: 'Wait for delete'
  });
  // Delete session immediately even with queued/active turn
  const delRes = await api('DELETE', `/api/workspace/sessions/${actSess.id}`, adminToken);
  assert.equal(delRes.statusCode, 200);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.get('workspaceSessions', actSess.id), undefined);
  void slowTurn;

  // Test YOLO turned off before execution blocks delayed host action? (proposeAction when YOLO was active vs toggling off)
  const rel = s.put('releases', {
    sha: 'c'.repeat(40),
    source: 'main',
    status: 'ready',
    health: 'passed',
    verifiedAt: new Date().toISOString()
  });
  await writeFile(join(root, 'data', 'active-release.json'), JSON.stringify({ id: rel.id, sha: rel.sha }));

  // verify_docker_tests & request_rollback direct tool checks bind workspaceSessionId & workspaceTurnId directly
  s.put('repos', { id: repoA.id, self: true });
  const selfSess = s.put('workspaceSessions', {
    projectId: projectA.id,
    authorId: adminUser.id,
    mode: 'host',
    permissionMode: 'manual',
    connectionId: connection.id,
    model: 'fixture'
  });
  const selfTurn = s.put('workspaceTurns', {
    sessionId: selfSess.id,
    projectId: projectA.id,
    authorId: adminUser.id,
    deviceId: adminDevice.id,
    connectionId: connection.id,
    model: 'fixture',
    status: 'running'
  });
  const wrap = (name: string, _d: string, _p: any, fn: (a: any) => any) => ({
    name,
    execute: async (_id: string, a: any) => ({
      content: [{ type: 'text', text: JSON.stringify(s.redact(await fn(a))) }]
    })
  });
  const selfTools = createProjectAssistantTools({
    turn: selfTurn,
    session: selfSess,
    mapping: undefined,
    selection: { connectionId: connection.id, model: 'fixture', thinkingLevel: 'off' },
    guardFn: () => ({ session: selfSess, user: s.get('users', adminUser.id)! }),
    wrapTool: wrap
  });
  const dockerTestRes = JSON.parse(
    (
      await selfTools
        .find((t: any) => t.name === 'verify_docker_tests')!
        .execute('dt', { releaseId: rel.id, reason: 'Verify docker' })
    ).content[0].text
  );
  assert.equal(dockerTestRes.status, 'awaiting_approval');
  assert.equal(dockerTestRes.workspaceSessionId, selfSess.id);
  assert.equal(dockerTestRes.workspaceTurnId, selfTurn.id);

  const rollbackRes = JSON.parse(
    (
      await selfTools
        .find((t: any) => t.name === 'request_rollback')!
        .execute('rb', { reason: 'Rollback check' })
    ).content[0].text
  );
  assert.equal(rollbackRes.status, 'awaiting_approval');
  assert.equal(rollbackRes.approvalMode, 'manual');
  assert.equal(rollbackRes.workspaceSessionId, selfSess.id);
  s.put('workspaceTurns', { id: selfTurn.id, status: 'completed' });

  // repo_* tools with self: true fallback for admin in project owning self-repo
  const repoTreeRes = JSON.parse(
    (
      await selfTools
        .find((t: any) => t.name === 'repo_commits')!
        .execute('rc', { self: true })
    ).content[0].text
  );
  assert.ok(Array.isArray(repoTreeRes.commits));
});

test('Regression: agyBridge.onToolEnd emits toolCallId on tool_result events', async () => {
  const extPath = join(root, 'agy-toolcallid-fixture.mjs');
  await writeFile(
    extPath,
    `
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';

function callMcp(cmd, args, requests) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (err += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(\`mcp exit \${code}: \${err}\`));
      resolve(out.trim().split('\\n').filter(Boolean).map((l) => JSON.parse(l)));
    });
    for (const r of requests) child.stdin.write(JSON.stringify(r) + '\\n');
    child.stdin.end();
  });
}

export default function (pi) {
  pi.registerProvider('agy', {
    name: 'Agy',
    baseUrl: 'cli:agy',
    apiKey: 'agy',
    api: 'agy-runner',
    models: [{
      id: 'gemini-4-hydrogen',
      name: 'Gemini 4 Hydrogen',
      reasoning: false,
      input: ['text'],
      contextWindow: 128000,
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const cwd = context?.cwd || '';
      const mcpCfg = JSON.parse(readFileSync(join(cwd, '.agents', 'plugins', 'orchestra', 'mcp_config.json'), 'utf8'));
      const srv = mcpCfg.mcpServers.tools;
      callMcp(srv.command, srv.args, [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'agy-test', version: '1.0' } } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'workspace_state', arguments: {} } }
      ]).then(() => {
        const msg = {
          role: 'assistant',
          api: model.api,
          provider: model.provider,
          model: model.id,
          content: [{ type: 'text', text: 'Agy bridge tool done' }],
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'stop',
          timestamp: Date.now()
        };
        stream.push({ type: 'start', partial: msg });
        stream.push({ type: 'text_start', contentIndex: 0, partial: msg });
        stream.push({ type: 'text_delta', contentIndex: 0, delta: 'Agy bridge tool done', partial: msg });
        stream.push({ type: 'text_end', contentIndex: 0, content: 'Agy bridge tool done', partial: msg });
        stream.push({ type: 'done', reason: 'stop', message: msg });
      }).catch((err) => {
        stream.push({ type: 'error', reason: 'error', error: { role: 'assistant', content: [], errorMessage: String(err), stopReason: 'error', api: model.api, provider: model.provider, model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: Date.now() } });
      });
      return stream;
    }
  });
}
`
  );
  const plugin = s.put('adminPlugins', { name: 'Agy ToolCallId Fixture', kind: 'extension', status: 'enabled', path: extPath });
  const agyConn = s.put('connections', {
    name: 'Agy ToolCallId Conn',
    provider: 'agy',
    ownerId: adminUser.id,
    shared: true,
    projects: [projectA.id],
    status: 'connected'
  });
  invalidateExtensionProvidersCache();
  try {
    const sess = (
      await api('POST', `/api/workspace/projects/${projectA.id}/sessions`, adminToken, {
        mode: 'host',
        connectionId: agyConn.id,
        model: 'gemini-4-hydrogen'
      })
    ).json();
    const turnRes = await api('POST', `/api/workspace/sessions/${sess.id}/messages`, adminToken, {
      message: 'Run workspace_state over agy bridge',
      connectionId: agyConn.id,
      model: 'gemini-4-hydrogen'
    });
    assert.equal(turnRes.statusCode, 200, turnRes.body);
    const done = await waitTurn(turnRes.json().id);
    assert.equal(done.status, 'completed', done.error);

    const evs = s.allEvents(sess.id);
    const toolEv = evs.find((e) => e.type === 'tool' && e.data?.name === 'workspace_state');
    const toolResEv = evs.find((e) => e.type === 'tool_result' && e.data?.name === 'workspace_state');
    assert.ok(toolEv, 'expected tool event');
    assert.ok(toolResEv, 'expected tool_result event');
    assert.equal(typeof toolEv.data.toolCallId, 'string');
    assert.ok(toolEv.data.toolCallId.length > 0);
    assert.equal(toolResEv.data.toolCallId, toolEv.data.toolCallId);
  } finally {
    s.del('adminPlugins', plugin.id);
    s.del('connections', agyConn.id);
    invalidateExtensionProvidersCache();
  }
});

test('Regression: editTurn updates SQLite user event text and preserves attachment suffixes from empty-message turns', async () => {
  const sess = (
    await api('POST', `/api/workspace/projects/${projectA.id}/sessions`, adminToken, {
      scopeId: scopeA.id,
      mode: 'host'
    })
  ).json();
  const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const t1Res = await api('POST', `/api/workspace/sessions/${sess.id}/messages`, adminToken, {
    message: '',
    connectionId: connection.id,
    model: 'fixture',
    images: [{ type: 'image', data: tinyPng, mimeType: 'image/png', name: 'empty-msg-shot.png' }],
    attachments: [{ name: 'attached.txt', type: 'text/plain', size: 19, data: 'KEEP_THIS_ATTACH_99' }]
  });
  assert.equal(t1Res.statusCode, 200, t1Res.body);
  const t1 = await waitTurn(t1Res.json().id);
  assert.equal(t1.status, 'completed', t1.error);

  const edit1Res = await api('PATCH', `/api/workspace/sessions/${sess.id}/turns/${t1.id}`, adminToken, {
    message: 'Edited empty-message prompt'
  });
  assert.equal(edit1Res.statusCode, 200, edit1Res.body);

  const snap1 = (await api('GET', `/api/workspace/sessions/${sess.id}`, adminToken)).json();
  assert.equal(snap1.turns[0].message, 'Edited empty-message prompt');
  const userEv1 = snap1.events.find((e: any) => e.type === 'user' && e.data?.turnId === t1.id);
  assert.equal(userEv1?.data?.text, 'Edited empty-message prompt');
  assert.equal(userEv1?.data?.attachments?.[0]?.name, 'attached.txt');
  assert.equal(userEv1?.data?.images?.[0]?.name, 'empty-msg-shot.png');

  // Follow-up turn observes updated text + preserved attachment block in Pi JSONL
  const wireBefore = wireRequests.length;
  const follow1 = await api('POST', `/api/workspace/sessions/${sess.id}/messages`, adminToken, {
    message: 'Check context after first edit',
    connectionId: connection.id,
    model: 'fixture'
  });
  assert.equal((await waitTurn(follow1.json().id)).status, 'completed');
  const dump1 = JSON.stringify(wireRequests.slice(wireBefore).at(-1).messages);
  assert.ok(dump1.includes('Edited empty-message prompt'));
  assert.ok(dump1.includes('--- Attachment: attached.txt ---'));
  assert.ok(dump1.includes('KEEP_THIS_ATTACH_99'));
  assert.ok(!dump1.includes('Please inspect the attached file(s).'));

  // Second edit continues preserving attachment block and updating user event text
  const edit2Res = await api('PATCH', `/api/workspace/sessions/${sess.id}/turns/${t1.id}`, adminToken, {
    message: 'Second edited prompt'
  });
  assert.equal(edit2Res.statusCode, 200, edit2Res.body);
  const snap2 = (await api('GET', `/api/workspace/sessions/${sess.id}`, adminToken)).json();
  const userEv2 = snap2.events.find((e: any) => e.type === 'user' && e.data?.turnId === t1.id);
  assert.equal(userEv2?.data?.text, 'Second edited prompt');

  const wireBefore2 = wireRequests.length;
  const follow2 = await api('POST', `/api/workspace/sessions/${sess.id}/messages`, adminToken, {
    message: 'Check context after second edit',
    connectionId: connection.id,
    model: 'fixture'
  });
  assert.equal((await waitTurn(follow2.json().id)).status, 'completed');
  const dump2 = JSON.stringify(wireRequests.slice(wireBefore2).at(-1).messages);
  assert.ok(dump2.includes('Second edited prompt'));
  assert.ok(dump2.includes('--- Attachment: attached.txt ---'));
  assert.ok(dump2.includes('KEEP_THIS_ATTACH_99'));
});

test('Regression: forkSession clears transient restart/device fields and includes non-turnId events strictly before next turn', async () => {
  // Part A: Interrupted turn with restartPending=true and transient metadata
  const parentInt = (
    await api('POST', `/api/workspace/projects/${projectA.id}/sessions`, adminToken, { mode: 'host' })
  ).json();
  const intTurn = s.put('workspaceTurns', {
    sessionId: parentInt.id,
    projectId: projectA.id,
    authorId: adminUser.id,
    deviceId: adminDevice.id,
    connectionId: connection.id,
    model: 'fixture',
    allowEdits: false,
    allowCommands: false,
    message: 'Interrupted work',
    status: 'interrupted',
    interruptedByRestart: true,
    restartPending: true,
    continuedByTurnId: 'fake-cont-id',
    watchId: 'fake-watch-id',
    watchDepth: 2,
    resumedFromTurnId: 'fake-prev-id',
    restartDepth: 1,
    isRestartContinuation: true,
    hostAuthority: true
  });
  const forkedInt = await w.forkSession(opUser.id, opDevice.id, parentInt.id, { title: 'Forked Interrupted' });
  const forkedTurns = s.all('workspaceTurns').filter((t) => t.sessionId === forkedInt.id);
  assert.equal(forkedTurns.length, 1);
  assert.equal(forkedTurns[0].status, 'interrupted');
  assert.equal(forkedTurns[0].restartPending, undefined);
  assert.equal(forkedTurns[0].interruptedByRestart, undefined);
  assert.equal(forkedTurns[0].continuedByTurnId, undefined);
  assert.equal(forkedTurns[0].watchId, undefined);
  assert.equal(forkedTurns[0].watchDepth, undefined);
  assert.equal(forkedTurns[0].deviceId, undefined);
  assert.equal(forkedTurns[0].resumedFromTurnId, undefined);
  assert.equal(forkedTurns[0].restartDepth, undefined);
  assert.equal(forkedTurns[0].isRestartContinuation, undefined);
  assert.equal(forkedTurns[0].hostAuthority, undefined);

  // Clear parent restartPending so resumeInterruptedWorkspaceTurns only tests whether forked turn could be claimed
  s.put('workspaceTurns', { id: intTurn.id, restartPending: false });
  const resumed = w.resumeInterruptedWorkspaceTurns();
  assert.equal(resumed.some((r) => r.sessionId === forkedInt.id), false);

  // Part B: Non-turnId compaction event between upToTurnId and next turn
  const sess = (
    await api('POST', `/api/workspace/projects/${projectA.id}/sessions`, adminToken, { mode: 'host' })
  ).json();
  const filler = Array.from({ length: 320 }, (_, i) => `seg${i}-alpha-beta-gamma-delta`).join(' ');
  const t1 = await waitTurn(
    (
      await api('POST', `/api/workspace/sessions/${sess.id}/messages`, adminToken, {
        message: `Turn one ${filler}`,
        connectionId: connection.id,
        model: 'fixture'
      })
    ).json().id
  );
  const t2 = await waitTurn(
    (
      await api('POST', `/api/workspace/sessions/${sess.id}/messages`, adminToken, {
        message: `Turn two ${filler}`,
        connectionId: connection.id,
        model: 'fixture'
      })
    ).json().id
  );
  assert.equal(t1.status, 'completed');
  assert.equal(t2.status, 'completed');

  // Compaction AFTER t2 and BEFORE t3 (produces a compaction event with no turnId and created > t2.created)
  const cmp1 = await api('POST', `/api/workspace/sessions/${sess.id}/compact`, adminToken, {
    instructions: 'First compaction after T2'
  });
  assert.equal(cmp1.statusCode, 200, cmp1.body);

  const t3 = await waitTurn(
    (
      await api('POST', `/api/workspace/sessions/${sess.id}/messages`, adminToken, {
        message: `Turn three ${filler}`,
        connectionId: connection.id,
        model: 'fixture'
      })
    ).json().id
  );
  assert.equal(t3.status, 'completed');

  // Second compaction AFTER t3
  const cmp2 = await api('POST', `/api/workspace/sessions/${sess.id}/compact`, adminToken, {
    instructions: 'Second compaction after T3'
  });
  assert.equal(cmp2.statusCode, 200, cmp2.body);

  // Fork up to t2: must include cmp1 (between t2 and t3) and exclude cmp2 (after t3)
  const forkUpToT2 = (
    await api('POST', `/api/workspace/sessions/${sess.id}/fork`, adminToken, {
      title: 'Fork at T2 with compaction',
      upToTurnId: t2.id
    })
  ).json();
  const snapAtT2 = (await api('GET', `/api/workspace/sessions/${forkUpToT2.id}`, adminToken)).json();
  assert.equal(snapAtT2.turns.length, 2);
  assert.equal(snapAtT2.compactions.length, 1);
  assert.equal(snapAtT2.events.filter((e: any) => e.type === 'compaction').length, 1);
  assert.equal(snapAtT2.events.some((e: any) => e.data?.turnId === snapAtT2.turns[1].id), true);

  // Fork up to last turn t3: must include both cmp1 and cmp2
  const forkUpToT3 = (
    await api('POST', `/api/workspace/sessions/${sess.id}/fork`, adminToken, {
      title: 'Fork at T3 with both compactions',
      upToTurnId: t3.id
    })
  ).json();
  const snapAtT3 = (await api('GET', `/api/workspace/sessions/${forkUpToT3.id}`, adminToken)).json();
  assert.equal(snapAtT3.turns.length, 3);
  assert.equal(snapAtT3.compactions.length, 2);
  assert.equal(snapAtT3.events.filter((e: any) => e.type === 'compaction').length, 2);
});

test('Transcript mutations lock out concurrent turns/compactions, propagate JSONL errors atomically, and query compactions via index', async () => {
  const { readdir } = await import('node:fs/promises');
  const slowServer = http.createServer(async (req, res) => {
    for await (const _ of req) {}
    await new Promise((r) => setTimeout(r, 250));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(
      `data: ${JSON.stringify({
        id: 'slow-compact',
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: 'fixture',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Compacted summary' }, finish_reason: 'stop' }]
      })}\n\n`
    );
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((r) => slowServer.listen(0, '127.0.0.1', () => r()));
  const slowPort = (slowServer.address() as any).port;
  const slowConn = s.put('connections', {
    name: 'Slow Compact Fixture',
    provider: 'slow-fixture',
    ownerId: adminUser.id,
    shared: true,
    projects: [projectA.id],
    status: 'connected',
    secret: s.encrypt({ type: 'api_key', key: 'slow-key' }),
    config: {
      name: 'Slow Compact Fixture',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${slowPort}/v1`,
      models: [
        {
          id: 'fixture',
          name: 'Fixture',
          reasoning: false,
          input: ['text'],
          contextWindow: 32000,
          maxTokens: 2048,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
        }
      ]
    }
  });

  let compacting: Promise<any> | undefined;
  try {
    const sessRes = await api('POST', `/api/workspace/projects/${projectA.id}/sessions`, adminToken, {
      title: 'Concurrency and Atomicity',
      connectionId: connection.id,
      model: 'fixture'
    });
    assert.equal(sessRes.statusCode, 200);
    const sess = sessRes.json();

    const filler = Array.from({ length: 320 }, (_, i) => `seg${i}-alpha-beta-gamma-delta`).join(' ');
    for (let i = 1; i <= 2; i++) {
      const msgRes = await api('POST', `/api/workspace/sessions/${sess.id}/messages`, adminToken, {
        message: `Turn ${i} ${filler}`,
        connectionId: connection.id,
        model: 'fixture'
      });
      assert.equal(msgRes.statusCode, 200);
      const done = await waitTurn(msgRes.json().id);
      assert.equal(done.status, 'completed', done.error);
    }

    const turnsBefore = s.all('workspaceTurns').filter((t) => t.sessionId === sess.id).sort((a, b) => String(a.created || '').localeCompare(String(b.created || '')) || a.id.localeCompare(b.id));
    assert.equal(turnsBefore.length, 2);

    // 1. Concurrent compactSession locks out startTurn, editTurn, deleteTurn, forkSession, deleteSession, and a 2nd compactSession
    compacting = w.compactSession(adminUser.id, adminDevice.id, sess.id, {
      connectionId: slowConn.id,
      model: 'fixture',
      instructions: 'Slow compaction'
    });

    await assert.rejects(
      () => w.compactSession(adminUser.id, adminDevice.id, sess.id, { connectionId: slowConn.id, model: 'fixture' }),
      (e: any) => e?.statusCode === 409
    );
    assert.throws(
      () =>
        w.startTurn(adminUser.id, adminDevice.id, sess.id, {
          message: 'Blocked during compaction',
          connectionId: connection.id,
          model: 'fixture',
          allowEdits: false,
          allowCommands: false
        }),
      (e: any) => e?.statusCode === 409
    );
    assert.throws(
      () => w.editTurn(adminUser.id, adminDevice.id, sess.id, turnsBefore[0].id, 'Edited during compact'),
      (e: any) => e?.statusCode === 409
    );
    assert.throws(
      () => w.deleteTurn(adminUser.id, adminDevice.id, sess.id, turnsBefore[0].id),
      (e: any) => e?.statusCode === 409
    );
    await assert.rejects(
      () => w.forkSession(adminUser.id, adminDevice.id, sess.id, { title: 'Fork during compact' }),
      (e: any) => e?.statusCode === 409
    );
    await assert.rejects(
      () => w.deleteSession(adminUser.id, adminDevice.id, sess.id),
      (e: any) => e?.statusCode === 409
    );

    const compactResult = await compacting;
    assert.equal(compactResult.ok, true);

    // 2. Indexed compaction query merges compaction events without reading non-compaction events
    s.event(sess.id, 'compaction', {
      manual: true,
      summary: 'Synthetic indexed compaction',
      tokensBefore: 12345,
      estimatedTokensAfter: 1200
    });
    const indexedCompactions = s.eventsByType(sess.id, 'compaction');
    assert.ok(indexedCompactions.some((e: any) => e.data?.summary === 'Synthetic indexed compaction'));
    const stats = w.getSessionTokensAndCompactions(s.get('workspaceSessions', sess.id)!);
    assert.ok(stats.compactions.some((c: any) => c.summary === 'Synthetic indexed compaction'));

    // 3. Corrupt JSONL causes editTurn, deleteTurn, and forkSession to propagate errors without partial SQLite writes or leftover .tmp/dirs
    const sf = w.resolveWorkspaceSessionFile(s.get('workspaceSessions', sess.id)!)!;
    assert.ok(sf && existsSync(sf));
    const originalJsonl = await readFile(sf, 'utf8');
    await writeFile(sf, originalJsonl + '{bad json line\n', 'utf8');

    const sessionCountBefore = s.all('workspaceSessions').length;
    const eventCountBefore = s.allEvents(sess.id).length;

    assert.throws(() => w.editTurn(adminUser.id, adminDevice.id, sess.id, turnsBefore[0].id, 'Should fail cleanly'));
    assert.equal(s.get('workspaceTurns', turnsBefore[0].id)?.message.startsWith('Turn 1'), true);

    assert.throws(() => w.deleteTurn(adminUser.id, adminDevice.id, sess.id, turnsBefore[1].id));
    assert.ok(s.get('workspaceTurns', turnsBefore[1].id));
    assert.equal(s.allEvents(sess.id).length, eventCountBefore);

    const dirsBefore = await readdir(join(s.dataDir, 'workspace-sessions'));
    await assert.rejects(() => w.forkSession(adminUser.id, adminDevice.id, sess.id, { upToTurnId: turnsBefore[0].id }));
    assert.equal(s.all('workspaceSessions').length, sessionCountBefore);
    const dirsAfter = await readdir(join(s.dataDir, 'workspace-sessions'));
    assert.deepEqual(dirsAfter, dirsBefore, 'Failed forkSession must clean up target session directory');

    const filesInSessDir = await readdir(join(s.dataDir, 'workspace-sessions', sess.id));
    assert.equal(filesInSessDir.some((f) => f.endsWith('.tmp')), false, 'No leftover .tmp files');

    // Restore valid JSONL and confirm normal edit works after error
    await writeFile(sf, originalJsonl, 'utf8');
    const edited = w.editTurn(adminUser.id, adminDevice.id, sess.id, turnsBefore[0].id, 'Cleanly edited after recovery');
    assert.equal(edited.message, 'Cleanly edited after recovery');
  } finally {
    await compacting?.catch(() => {});
    s.del('connections', slowConn.id);
    await new Promise<void>((r) => slowServer.close(() => r()));
  }
});
