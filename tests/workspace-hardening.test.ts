import { test, beforeAll, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';
import { createGitRepoFixture } from './helpers/git-fixture.js';
import { startOpenAISseMock } from './helpers/openai-sse-mock.js';

const { root } = await createTempRoot('orchestra-ws-hardening-');

const s = await import('../src/server/store.js');
const d = await import('../src/server/workspace-data.js');
const w = await import('../src/server/workspace-runtime.js');
const g = await import('../src/server/git.js');
const { createApp } = await import('../src/server/app.js');

const originalPath = process.env.PATH || '';
let app: any;
let owner: any, ownerDevice: any, ownerToken: string;
let project: any, scope: any, connection: any;

const mockAi = await startOpenAISseMock(({ sendText }) => {
  sendText('Turn completed cleanly.');
}, { id: 'ws-harden' });

async function waitTurn(id: string) {
  for (let n = 0; n < 250; n++) {
    const t = s.get('workspaceTurns', id);
    if (t && !['queued', 'running'].includes(t.status)) return t;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error(`Turn timed out: ${id}`);
}

beforeAll(async () => {
  app = await createApp();
  owner = s.put('users', { name: 'Owner', role: 'owner', projects: [] });
  ownerToken = s.token();
  ownerDevice = s.put('devices', { userId: owner.id, name: 'Test Browser', hash: s.hash(ownerToken) });
  project = s.put('projects', { name: 'Hardening Project', description: 'Tests' });

  await createGitRepoFixture({ dir: join(root, 'repo-src'), projectId: project.id, name: 'Hardening Repo', userEmail: 'test@local', files: { 'README.md': '# Hardening\n' }, commitMessage: 'init', gitModule: g });
  scope = d.mapRepositories(project.id)[0];

  connection = s.put('connections', {
    name: 'Fixture',
    provider: 'harden-fixture',
    ownerId: owner.id,
    shared: true,
    projects: [project.id],
    status: 'connected',
    secret: s.encrypt({ type: 'api_key', key: 'harden-key' }),
    config: {
      name: 'Fixture',
      api: 'openai-completions',
      baseUrl: mockAi.baseUrl,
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
  await app.ready();
});

afterAll(async () => {
  process.env.PATH = originalPath;
  w.resetSandboxAvailabilityCacheForTest();
  await w.shutdownWorkspace().catch(() => {});
  if (app?.close) await app.close().catch(() => {});
  await mockAi.close();
  await cleanupTempRoot(root, s.db);
});

test('Ephemeral kinds do not increment storeRevision while still emitting eventBus change', () => {
  const revBefore = s.storeRevision();
  const seen: any[] = [];
  const onChange = (ev: any) => seen.push(ev);
  s.eventBus.on('change', onChange);
  try {
    for (const [kind, entry] of [
      ['locks', { id: 'lock-1', owner: 'o', expires: Date.now() + 10000 }],
      ['triggers', { id: 'trig-1', active: true }],
      ['workspaceLeases', { id: 'lease-1', root: '/tmp/x', turnId: 't-1' }],
      ['workspaceProcesses', { id: 'proc-1', turnId: 't-1', pid: 12345 }],
      ['workspaceMigrations', { id: 'mig-1', version: 1 }]
    ] as const) {
      s.put(kind, entry as any);
      assert.equal(s.storeRevision(), revBefore, `${kind} put must not increment storeRevision`);
      s.del(kind, entry.id);
      assert.equal(s.storeRevision(), revBefore, `${kind} del must not increment storeRevision`);
    }
    assert.equal(seen.length, 10, 'All ephemeral puts/dels must still emit eventBus change');
  } finally {
    s.eventBus.off('change', onChange);
  }
});

test('sandboxAvailability caches within 30s TTL for same PATH, refreshes on option or PATH change, and reduces GET docker spawns', async () => {
  const binA = join(root, 'docker-bin-a');
  const binB = join(root, 'docker-bin-b');
  await mkdir(binA, { recursive: true });
  await mkdir(binB, { recursive: true });
  const logA = join(root, 'docker-calls-a.log');
  const logB = join(root, 'docker-calls-b.log');

  const writeMockDocker = async (dir: string, logPath: string, ok: boolean) => {
    const script = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(logPath)}
if [ "$1" = "info" ]; then
  ${ok ? 'echo "27.0.0"; exit 0' : 'echo "Cannot connect to the Docker daemon" >&2; exit 1'}
fi
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  ${ok ? 'exit 0' : 'exit 1'}
fi
exit 0
`;
    const file = join(dir, 'docker');
    await writeFile(file, script, 'utf8');
    await chmod(file, 0o755);
  };

  await writeMockDocker(binA, logA, true);
  await writeMockDocker(binB, logB, false);

  try {
    w.resetSandboxAvailabilityCacheForTest();
    process.env.PATH = `${binA}:${originalPath}`;

    const [r1, r2, r3] = await Promise.all([w.sandboxAvailability(), w.sandboxAvailability(), w.sandboxAvailability()]);
    assert.equal(r1.available, true);
    assert.equal(r2.available, true);
    assert.equal(r3.available, true);

    // Also hit GET /api/workspace/projects/:id twice
    const p1 = await app.inject({ method: 'GET', url: `/api/workspace/projects/${project.id}`, headers: { authorization: `Bearer ${ownerToken}` } });
    const p2 = await app.inject({ method: 'GET', url: `/api/workspace/projects/${project.id}`, headers: { authorization: `Bearer ${ownerToken}` } });
    assert.equal(p1.statusCode, 200);
    assert.equal(p2.statusCode, 200);
    assert.equal(p1.json().sandbox.available, true);

    const callsA = (await readFile(logA, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(callsA.length, 2, `Expected single probe (info + image inspect), got: ${callsA.join('; ')}`);

    // Explicit refresh probes again
    await w.sandboxAvailability({ refresh: true });
    const callsAAfterRefresh = (await readFile(logA, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(callsAAfterRefresh.length, 4);

    // Changing PATH invalidates cache key immediately
    process.env.PATH = `${binB}:${originalPath}`;
    const rB = await w.sandboxAvailability();
    assert.equal(rB.available, false);
    const callsB = (await readFile(logB, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(callsB.length, 1);
  } finally {
    process.env.PATH = originalPath;
    w.resetSandboxAvailabilityCacheForTest();
  }
});

test('Sandbox bash preserves container on normal non-zero exit codes and kills container only on timeout/abort/transport errors', async () => {
  const mockBin = join(root, 'mock-docker-bash');
  await mkdir(mockBin, { recursive: true });
  const dockerLog = join(root, 'mock-docker-bash.log');
  await writeFile(
    join(mockBin, 'docker'),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(dockerLog)}
if [ "$1" = "kill" ]; then
  exit 0
fi
if [ "$1" = "exec" ]; then
  # args: exec --workdir /workspace <container> bash --noprofile --norc -c <cmd>
  cmd="\${@: -1}"
  case "$cmd" in
    *"EXIT_127"*)
      echo "cmd-missing" >&2
      exit 127
      ;;
    *"EXIT_125"*)
      echo "docker exec daemon error" >&2
      exit 125
      ;;
    *"EXIT_1"*)
      echo "out-one"
      echo "err-one" >&2
      exit 1
      ;;
    *"EXIT_OK"*)
      echo "still-alive"
      exit 0
      ;;
    *"DAEMON_ERR"*)
      echo "Error response from daemon: Container xyz is not running" >&2
      exit 1
      ;;
    *"SLEEP_LONG"*)
      sleep 10
      exit 0
      ;;
  esac
fi
exit 0
`,
    'utf8'
  );
  await chmod(join(mockBin, 'docker'), 0o755);

  const prevPath = process.env.PATH;
  process.env.PATH = `${mockBin}:${originalPath}`;
  try {
    const mapping = await d.resolveScope(project.id, scope.id);
    const sbSess = w.createSession(owner.id, ownerDevice.id, project.id, { scopeId: scope.id, mode: 'sandbox' });
    const sbTurn = s.put('workspaceTurns', {
      sessionId: sbSess.id,
      projectId: project.id,
      authorId: owner.id,
      deviceId: ownerDevice.id,
      scopeRevision: scope.revision,
      connectionId: connection.id,
      model: 'fixture',
      allowEdits: true,
      allowCommands: true,
      status: 'running'
    });
    const tools = w.workspaceTools(sbTurn, mapping, new AbortController().signal, 'mock-container-1');
    const bash = tools.find((t: any) => t.name === 'bash')!;

    // 1. Exit 1 returns { exitCode: 1, stdout, stderr } without killing container
    const res1 = await bash.execute('c1', { command: 'EXIT_1' });
    const parsed1 = JSON.parse(res1.content[0].text);
    assert.equal(parsed1.exitCode, 1);
    assert.match(parsed1.stdout, /out-one/);
    assert.match(parsed1.stderr, /err-one/);

    // 2. Exit 127 returns { exitCode: 127, ... } without killing container
    const res127 = await bash.execute('c2', { command: 'EXIT_127' });
    const parsed127 = JSON.parse(res127.content[0].text);
    assert.equal(parsed127.exitCode, 127);
    assert.match(parsed127.stderr, /cmd-missing/);

    // 3. Subsequent command succeeds in the same container, and zero `docker kill` calls occurred
    const resOk = await bash.execute('c3', { command: 'EXIT_OK' });
    const parsedOk = JSON.parse(resOk.content[0].text);
    assert.equal(parsedOk.exitCode, 0);
    assert.match(parsedOk.stdout, /still-alive/);
    let logLines = (await readFile(dockerLog, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(logLines.some((l) => l.startsWith('kill ')), false, 'Non-zero container exit must NOT invoke docker kill');

    // 4. Exit 125 (docker transport error) kills container and rejects
    await assert.rejects(() => bash.execute('c4', { command: 'EXIT_125' }), /docker exec daemon error/);
    logLines = (await readFile(dockerLog, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(logLines.filter((l) => l.startsWith('kill ')).length, 1);

    // 5. Daemon stderr error kills container and rejects
    await assert.rejects(() => bash.execute('c5', { command: 'DAEMON_ERR' }), /Error response from daemon/);
    logLines = (await readFile(dockerLog, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(logLines.filter((l) => l.startsWith('kill ')).length, 2);

    // 6. Timeout kills container and rejects
    await assert.rejects(() => bash.execute('c6', { command: 'SLEEP_LONG', timeoutSeconds: 0.1 }), /timed out/i);
    logLines = (await readFile(dockerLog, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(logLines.filter((l) => l.startsWith('kill ')).length, 3);

    // 7. AbortSignal kills container and rejects
    const ctl = new AbortController();
    const pending = bash.execute('c7', { command: 'SLEEP_LONG', timeoutSeconds: 10 }, ctl.signal);
    setTimeout(() => ctl.abort(), 50);
    await assert.rejects(() => pending, /cancelled/i);
    logLines = (await readFile(dockerLog, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(logLines.filter((l) => l.startsWith('kill ')).length, 4);

    s.put('workspaceTurns', { id: sbTurn.id, status: 'completed' });
  } finally {
    process.env.PATH = prevPath;
  }
});

test('Lease contention waits via eventBus without spin-polling and wakes immediately on releaseLease', async () => {
  const mapping = (await d.resolveScope(project.id, scope.id))!;
  const holderTurnId = 'external-lease-holder';
  assert.equal(d.acquireLease(mapping.root, holderTurnId), true);

  let leaseEvents = 0;
  const onChange = (ev: any) => {
    if (ev?.kind === 'workspaceLeases') leaseEvents++;
  };
  s.eventBus.on('change', onChange);

  try {
    const sess = w.createSession(owner.id, ownerDevice.id, project.id, { scopeId: scope.id, mode: 'host' });
    const queued = w.startTurn(owner.id, ownerDevice.id, sess.id, {
      message: 'Wait cleanly for lease',
      connectionId: connection.id,
      model: 'fixture',
      allowEdits: false,
      allowCommands: false
    });

    // Wait 300ms while lease is held — turn stays queued and no spin-polling happens
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(s.get('workspaceTurns', queued.id)?.status, 'queued');
    assert.equal(leaseEvents, 0, 'Waiting turn must not spin-write workspaceLeases');

    // Release lease -> turn wakes immediately via eventBus and completes
    const releasedAt = Date.now();
    d.releaseLease(holderTurnId);
    const done = await waitTurn(queued.id);
    assert.equal(done.status, 'completed', done.error);
    assert.ok(Date.now() - releasedAt < 2000, 'Turn should wake promptly on releaseLease without waiting for 3s fallback');
  } finally {
    s.eventBus.off('change', onChange);
    d.releaseLease(holderTurnId);
  }
});

test('providers.ts does not run spawnSync at import time and deduplicates lazy async agy models discovery', async () => {
  const agyBin = join(root, 'fake-agy-bin');
  await mkdir(agyBin, { recursive: true });
  const agyCalls = join(root, 'agy-calls.log');
  await writeFile(
    join(agyBin, 'agy'),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(agyCalls)}
sleep 0.05
echo "gemini-4-argon	Gemini 4 Argon"
echo "gemini-4-hydrogen	Gemini 4 Hydrogen"
`,
    'utf8'
  );
  await chmod(join(agyBin, 'agy'), 0o755);

  const script = `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
delete process.env.AGY_PI_MODELS;
process.env.PATH = ${JSON.stringify(agyBin)} + ':' + process.env.PATH;
const providers = await import('./src/server/providers.ts');
let callsAfterImport = '';
try { callsAfterImport = readFileSync(${JSON.stringify(agyCalls)}, 'utf8'); } catch {}
assert.equal(callsAfterImport, '', 'Importing providers.ts must NOT spawn agy synchronously');
await Promise.all([
  providers.ensureAgyModelsDiscovered(),
  providers.ensureAgyModelsDiscovered(),
  providers.ensureAgyModelsDiscovered()
]);
assert.equal(process.env.AGY_PI_MODELS, 'gemini-4-argon,gemini-4-hydrogen');
await providers.ensureAgyModelsDiscovered();
const calls = readFileSync(${JSON.stringify(agyCalls)}, 'utf8').trim().split('\\n').filter(Boolean);
assert.equal(calls.length, 1, 'Concurrent and cached calls must only spawn agy models once');
`;

  const res = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, ['-e', script], {
      cwd: process.cwd(),
      env: { ...process.env, ORCHESTRA_DATA_DIR: join(root, 'child-data'), RELAY_DATA_DIR: join(root, 'child-data') },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', (b) => { stderr += b.toString(); });
    child.on('close', (code) => resolve({ code, stderr }));
  });
  assert.equal(res.code, 0, res.stderr);
});

test('sandboxAvailability stale-while-revalidate returns cached result immediately on expiry and refreshes in background', async () => {
  const oldPath = process.env.PATH;
  const binDir = join(root, 'fake-docker-swr');
  await mkdir(binDir, { recursive: true });
  const callLog = join(root, 'docker-swr-calls.log');
  const modeFile = join(root, 'docker-swr-mode.txt');
  await writeFile(modeFile, 'fail', 'utf8');
  await writeFile(
    join(binDir, 'docker'),
    `#!/usr/bin/env bash
printf '%s\n' "$*" >> ${JSON.stringify(callLog)}
sleep 0.08
mode=$(cat ${JSON.stringify(modeFile)})
if [ "$mode" = "ok" ]; then
  echo "27.0.0"
  exit 0
fi
exit 1
`,
    'utf8'
  );
  await chmod(join(binDir, 'docker'), 0o755);

  try {
    process.env.PATH = `${binDir}:${oldPath}`;
    w.resetSandboxAvailabilityCacheForTest();

    // Cold miss awaits probe (returns unavailable)
    const cold = await w.sandboxAvailability();
    assert.equal(cold.available, false);

    // Flip fake docker to succeed and expire cache TTL
    await writeFile(modeFile, 'ok', 'utf8');
    w.expireSandboxAvailabilityCacheForTest();

    // Stale hit returns immediately without waiting for 80ms probe, triggering single-flight background refresh
    const t0 = Date.now();
    const [stale1, stale2] = await Promise.all([w.sandboxAvailability(), w.sandboxAvailability()]);
    const elapsed = Date.now() - t0;
    assert.equal(stale1.available, false);
    assert.equal(stale2.available, false);
    assert.ok(elapsed < 60, `Expected immediate stale return, took ${elapsed}ms`);

    // Wait for background refresh to complete and verify cache now reflects updated availability
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 25));
      const cur = await w.sandboxAvailability();
      if (cur.available) break;
    }
    const refreshed = await w.sandboxAvailability();
    assert.equal(refreshed.available, true);

    // Verify single-flight behavior: cold miss (1) + concurrent stale calls (1) = exactly 2 "docker info" probes
    const { readFileSync } = await import('node:fs');
    const infoCalls = readFileSync(callLog, 'utf8')
      .trim()
      .split('\n')
      .filter((line) => line.startsWith('info '));
    assert.equal(infoCalls.length, 2, `Expected 2 single-flight docker info calls, got ${infoCalls.length}: ${JSON.stringify(infoCalls)}`);

    // Verify superseded probe cannot overwrite newer cache state:
    // Start a slow failing background refresh, immediately supersede with { refresh: true } after flipping back to ok.
    await writeFile(modeFile, 'fail', 'utf8');
    w.expireSandboxAvailabilityCacheForTest();
    const staleBeforeSupersede = await w.sandboxAvailability();
    assert.equal(staleBeforeSupersede.available, true);
    // Flip to ok and force a newer probe before the slow failing probe finishes
    await writeFile(modeFile, 'ok', 'utf8');
    const forced = await w.sandboxAvailability({ refresh: true });
    assert.equal(forced.available, true);
    await new Promise((r) => setTimeout(r, 140));
    const afterSlowSettled = await w.sandboxAvailability();
    assert.equal(afterSlowSettled.available, true);
  } finally {
    process.env.PATH = oldPath;
    w.resetSandboxAvailabilityCacheForTest();
  }
});

test('coalescedEvent batches consecutive text/thinking deltas, flushes before non-delta events, and stays compatible with historical rows', async () => {
  const jobId = 'ws-coalesce-test-' + Date.now();
  const liveEvents: any[] = [];
  const onEv = (ev: any) => liveEvents.push(ev);
  s.eventBus.on(`event:${jobId}`, onEv);
  try {
    // Historical single-delta row
    s.event(jobId, 'text', { turnId: 't1', agentName: 'Ada', text: 'Hist ' });

    // Consecutive coalesced text deltas should merge into one durable row
    s.coalescedEvent(jobId, 'text', { turnId: 't1', agentName: 'Ada', text: 'Hello ' }, 200);
    s.coalescedEvent(jobId, 'text', { turnId: 't1', agentName: 'Ada', text: 'world' }, 200);

    // Switching to thinking flushes text immediately before buffering thinking
    s.coalescedEvent(jobId, 'thinking', { turnId: 't1', agentName: 'Ada', text: 'Plan ' }, 200);
    s.coalescedEvent(jobId, 'thinking', { turnId: 't1', agentName: 'Ada', text: 'step 1' }, 200);

    // Emitting a non-delta event flushes thinking immediately in exact order
    s.event(jobId, 'tool', { turnId: 't1', name: 'read_file' });

    // Periodic timer flush test
    s.coalescedEvent(jobId, 'text', { turnId: 't1', agentName: 'Ada', text: 'Timed ' }, 25);
    s.coalescedEvent(jobId, 'text', { turnId: 't1', agentName: 'Ada', text: 'flush' }, 25);
    await new Promise((r) => setTimeout(r, 60));

    const rows = s.allEvents(jobId);
    assert.deepEqual(
      rows.map((r) => ({ type: r.type, text: r.data.text, name: r.data.name })),
      [
        { type: 'text', text: 'Hist ', name: undefined },
        { type: 'text', text: 'Hello world', name: undefined },
        { type: 'thinking', text: 'Plan step 1', name: undefined },
        { type: 'tool', text: undefined, name: 'read_file' },
        { type: 'text', text: 'Timed flush', name: undefined }
      ]
    );
    assert.equal(liveEvents.length, 5);
    assert.deepEqual(
      liveEvents.map((e) => e.seq),
      rows.map((r) => r.seq)
    );

    // turnId / agentName boundary switches flush immediately into separate rows
    s.coalescedEvent(jobId, 'text', { turnId: 't2', agentName: 'Ada', text: 'Turn 2 ' }, 200);
    s.coalescedEvent(jobId, 'text', { turnId: 't3', agentName: 'Ada', text: 'Turn 3 ' }, 200);
    s.coalescedEvent(jobId, 'text', { turnId: 't3', agentName: 'Bob', text: 'Agent Bob' }, 200);
    s.flushEvents(jobId);
    const boundaryRows = s.allEvents(jobId).slice(-3);
    assert.deepEqual(
      boundaryRows.map((r) => ({ turnId: r.data.turnId, agentName: r.data.agentName, text: r.data.text })),
      [
        { turnId: 't2', agentName: 'Ada', text: 'Turn 2 ' },
        { turnId: 't3', agentName: 'Ada', text: 'Turn 3 ' },
        { turnId: 't3', agentName: 'Bob', text: 'Agent Bob' }
      ]
    );

    // MAX_COALESCE_CHARS (16 KiB) auto-flushes immediately without waiting for timer
    const bigChunk = 'x'.repeat(16384);
    const countBeforeBig = s.allEvents(jobId).length;
    s.coalescedEvent(jobId, 'text', { turnId: 't4', agentName: 'Ada', text: bigChunk }, 5000);
    const afterBig = s.allEvents(jobId);
    assert.equal(afterBig.length, countBeforeBig + 1);
    assert.equal(afterBig.at(-1)?.data.text.length, 16384);

    // copyEvents flushes pending coalesced deltas before copying
    const copyTarget = jobId + '-copy';
    try {
      s.coalescedEvent(jobId, 'text', { turnId: 't5', agentName: 'Ada', text: 'Before copy' }, 5000);
      s.copyEvents(jobId, copyTarget);
      const copied = s.allEvents(copyTarget);
      assert.equal(copied.at(-1)?.data.text, 'Before copy');
    } finally {
      s.deleteEventsForJob(copyTarget);
    }

    // shutdownWorkspace flushes pending coalesced deltas
    s.coalescedEvent(jobId, 'text', { turnId: 't6', agentName: 'Ada', text: 'Before shutdown' }, 5000);
    await w.shutdownWorkspace();
    assert.equal(s.allEvents(jobId).at(-1)?.data.text, 'Before shutdown');

    // deleteEventsForJob discards pending buffered delta without resurrecting after timer
    s.coalescedEvent(jobId, 'text', { turnId: 't1', agentName: 'Ada', text: 'ghost' }, 20);
    s.deleteEventsForJob(jobId);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(s.allEvents(jobId).length, 0);
  } finally {
    s.eventBus.off(`event:${jobId}`, onEv);
    s.deleteEventsForJob(jobId);
  }
});

test('getSessionTokensAndCompactions incrementally parses appended JSONL bytes and falls back on truncate or replacement', async () => {
  const { appendFileSync, renameSync } = await import('node:fs');
  const { getSessionTokensAndCompactions, invalidateSessionTokenCache } = await import('../src/server/workspace-transcripts.js');
  const sessionId = 'ws-jsonl-inc-' + Date.now();
  const dir = join(root, 'jsonl-inc-' + Date.now());
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'transcript.jsonl');
  const fakeSession: any = { id: sessionId, sessionFile: file };

  try {
    // Initial write with 1 usage entry
    await writeFile(
      file,
      JSON.stringify({ type: 'message', usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 5 } }) + '\n',
      'utf8'
    );
    const s1 = getSessionTokensAndCompactions(fakeSession);
    assert.equal(s1.tokens.input, 100);
    assert.equal(s1.tokens.output, 20);
    assert.equal(s1.tokens.lastInputTokens, 115);
    assert.equal(s1.tokens.total, 135);

    // Append a second entry + compaction (same inode, file grew -> incremental path)
    appendFileSync(
      file,
      JSON.stringify({ type: 'compaction', id: 'c1', summary: 'Trimmed', tokensBefore: 500, timestamp: '2027-01-01T00:00:00.000Z' }) +
        '\n' +
        JSON.stringify({ type: 'message', message: { usage: { input: 50, output: 15, cacheRead: 0, cacheWrite: 0 } } }),
      'utf8'
    );
    // Note: no trailing newline on the second message; must still be counted and not double-counted when newline + third entry arrives
    const s2 = getSessionTokensAndCompactions(fakeSession);
    assert.equal(s2.tokens.input, 150);
    assert.equal(s2.tokens.output, 35);
    assert.equal(s2.tokens.lastInputTokens, 50);
    assert.equal(s2.compactions.length, 1);

    // Complete trailing line with newline and append third entry
    appendFileSync(
      file,
      '\n' + JSON.stringify({ type: 'message', usage: { input: 30, output: 10, cacheRead: 0, cacheWrite: 0 } }) + '\n',
      'utf8'
    );
    const s3 = getSessionTokensAndCompactions(fakeSession);
    assert.equal(s3.tokens.input, 180);
    assert.equal(s3.tokens.output, 45);
    assert.equal(s3.tokens.lastInputTokens, 30);
    assert.equal(s3.compactions.length, 1);

    // Truncate file -> must fall back to full parse
    await writeFile(
      file,
      JSON.stringify({ type: 'message', usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0 } }) + '\n',
      'utf8'
    );
    const s4 = getSessionTokensAndCompactions(fakeSession);
    assert.equal(s4.tokens.input, 7);
    assert.equal(s4.tokens.output, 3);
    assert.equal(s4.compactions.length, 0);

    // Atomic replacement (new inode, larger file) -> must fall back to full parse
    const tmp = file + '.new';
    await writeFile(
      tmp,
      JSON.stringify({ type: 'message', usage: { input: 200, output: 40, cacheRead: 0, cacheWrite: 0 } }) + '\n' +
      JSON.stringify({ type: 'message', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } }) + '\n',
      'utf8'
    );
    renameSync(tmp, file);
    const s5 = getSessionTokensAndCompactions(fakeSession);
    assert.equal(s5.tokens.input, 210);
    assert.equal(s5.tokens.output, 45);

    // Truly incomplete JSON line split across two appends must not corrupt prior stats and must parse once completed
    appendFileSync(file, '{"type":"message","usage":{"input":40', 'utf8');
    const s6 = getSessionTokensAndCompactions(fakeSession);
    assert.equal(s6.tokens.input, 210);
    assert.equal(s6.tokens.output, 45);
    appendFileSync(file, ',"output":12}}\n', 'utf8');
    const s7 = getSessionTokensAndCompactions(fakeSession);
    assert.equal(s7.tokens.input, 250);
    assert.equal(s7.tokens.output, 57);
    assert.equal(s7.tokens.lastInputTokens, 40);

    // Same-size rewrite with bumped mtimeMs must trigger full re-parse
    const { utimesSync, statSync } = await import('node:fs');
    const sameSizeA = JSON.stringify({ type: 'message', usage: { input: 111, output: 22, cacheRead: 0, cacheWrite: 0 } }) + '\n';
    const sameSizeB = JSON.stringify({ type: 'message', usage: { input: 333, output: 44, cacheRead: 0, cacheWrite: 0 } }) + '\n';
    assert.equal(Buffer.byteLength(sameSizeA), Buffer.byteLength(sameSizeB));
    await writeFile(file, sameSizeA, 'utf8');
    const s8 = getSessionTokensAndCompactions(fakeSession);
    assert.equal(s8.tokens.input, 111);
    assert.equal(s8.tokens.output, 22);
    const prevMtime = statSync(file).mtimeMs;
    await writeFile(file, sameSizeB, 'utf8');
    utimesSync(file, (prevMtime + 2000) / 1000, (prevMtime + 2000) / 1000);
    const s9 = getSessionTokensAndCompactions(fakeSession);
    assert.equal(s9.tokens.input, 333);
    assert.equal(s9.tokens.output, 44);
  } finally {
    invalidateSessionTokenCache(sessionId, file);
  }
});
