import { test, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = await mkdtemp(join(tmpdir(), 'orchestra-import-pi-'));
const dataDir = join(root, 'data');
process.env.RELAY_DATA_DIR = dataDir;
process.env.ORCHESTRA_DATA_DIR = dataDir;

const store = await import('../src/server/store.js');
const { importPiSession } = (await import('../scripts/import-pi-session.mjs' as string)) as any;

afterAll(async () => {
  store.db.close();
  await rm(root, { recursive: true, force: true });
});

test('importPiSession imports Pi JSONL into workspaceSessions, workspaceTurns, and events in __global__ and explicit projects', async () => {
  const owner = store.put('users', { name: 'Import Owner', role: 'owner' });
  const proj = store.put('projects', { name: 'Target Project' });

  const srcFile1 = join(root, '2026-11-22_11111111-1111-7111-8111-111111111111.jsonl');
  const jsonl1 = [
    JSON.stringify({ type: 'session', version: 3, id: '11111111-1111-7111-8111-111111111111', timestamp: '2026-11-22T10:00:00.000Z', cwd: '/tmp' }),
    JSON.stringify({ type: 'model_change', id: 'mc1', provider: 'anthropic', modelId: 'claude-sonnet-4' }),
    JSON.stringify({ type: 'thinking_level_change', id: 'tc1', thinkingLevel: 'high' }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-11-22T10:00:01.000Z', message: { role: 'user', content: 'Inspect system status' } }),
    JSON.stringify({
      type: 'message',
      id: 'a1',
      parentId: 'u1',
      timestamp: '2026-11-22T10:00:05.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Checking services...' },
          { type: 'toolCall', id: 'tool1', name: 'bash', arguments: { command: 'uptime' } },
          { type: 'toolCall', id: 'tool2', name: 'read', arguments: { path: '/etc/hosts' } },
          { type: 'text', text: 'System looks healthy.' }
        ]
      }
    }),
    JSON.stringify({ type: 'message', id: 'tr1', parentId: 'a1', timestamp: '2026-11-22T10:00:06.000Z', message: { role: 'toolResult', toolCallId: 'tool1', toolName: 'bash', content: [{ type: 'text', text: 'up 5 days' }], isError: false, timestamp: 1795341606000, durationMs: 42 } }),
    JSON.stringify({ type: 'message', id: 'tr2', parentId: 'a1', timestamp: '2026-11-22T10:00:07.000Z', message: { role: 'toolResult', toolCallId: 'tool2', toolName: 'read', content: [{ type: 'text', text: 'permission denied' }], isError: true, timestamp: 1795341607000 } }),
    JSON.stringify({ type: 'compaction', id: 'c1', timestamp: '2026-11-22T10:01:00.000Z', summary: 'Compacted earlier history', tokensBefore: 4200, firstKeptEntryId: 'u1' })
  ].join('\n') + '\n';
  await writeFile(srcFile1, jsonl1);

  const resGlobal = await importPiSession(srcFile1, {
    mode: 'copy',
    dataDir,
    userId: owner.id,
    verbose: false
  });

  assert.equal(resGlobal.sessionId, '11111111-1111-7111-8111-111111111111');
  assert.equal(resGlobal.projectId, '__global__');
  assert.equal(resGlobal.turnsImported, 1);
  assert.ok(existsSync(resGlobal.destFile));
  assert.ok(existsSync(srcFile1));

  const wsSess = store.get('workspaceSessions', resGlobal.sessionId);
  assert.ok(wsSess);
  assert.equal(wsSess.projectId, '__global__');
  assert.equal(wsSess.thinkingLevel, 'high');
  assert.equal(wsSess.model, 'claude-sonnet-4');
  assert.equal(wsSess.sessionFile, resGlobal.destFile);

  const turns = store.all('workspaceTurns').filter((t) => t.sessionId === wsSess.id);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].message, 'Inspect system status');
  assert.equal(turns[0].promptPersisted, true);

  const evs = store.allEvents(wsSess.id);
  assert.ok(evs.some((e) => e.type === 'user' && e.data?.text === 'Inspect system status'));
  assert.ok(evs.some((e) => e.type === 'thinking' && e.data?.text === 'Checking services...'));
  const toolEv = evs.find((e) => e.type === 'tool');
  assert.ok(toolEv);
  assert.equal(toolEv.data?.name, 'bash');
  assert.equal(toolEv.data?.toolCallId, 'tool1', 'tool events must carry toolCallId (the live event shape), not id');
  assert.equal(toolEv.data?.id, undefined);
  const trEv = evs.find((e) => e.type === 'tool_result');
  assert.ok(trEv, 'toolResult messages must be imported as tool_result events');
  assert.equal(trEv.data?.toolCallId, 'tool1');
  assert.equal(trEv.data?.name, 'bash');
  assert.equal(trEv.data?.result, 'up 5 days');
  assert.equal(trEv.data?.isError, false);
  assert.equal(trEv.data?.durationMs, 42);
  assert.equal(trEv.data?.turnId, turns[0].id);
  assert.ok(evs.some((e) => e.type === 'result' && e.data?.text === 'System looks healthy.'));
  assert.ok(evs.findIndex((e) => e.type === 'tool') < evs.findIndex((e) => e.type === 'tool_result'), 'tool_result must follow its tool call');
  const trErr = evs.find((e) => e.type === 'tool_result' && e.data?.toolCallId === 'tool2');
  assert.ok(trErr, 'failed tool results must be imported too');
  assert.equal(trErr.data?.isError, true);
  assert.equal(trErr.data?.result, 'permission denied');
  assert.equal(trErr.data?.durationMs, 0, 'legacy results without durationMs default to 0');
  assert.ok(evs.some((e) => e.type === 'compaction' && e.data?.summary === 'Compacted earlier history'));

  // Also test explicit --project target with move mode
  const srcFile2 = join(root, '2026-11-22_22222222-2222-7222-8222-222222222222.jsonl');
  await writeFile(
    srcFile2,
    [
      JSON.stringify({ type: 'session', version: 3, id: '22222222-2222-7222-8222-222222222222', timestamp: '2026-11-22T11:00:00.000Z' }),
      JSON.stringify({ type: 'message', id: 'u2', timestamp: '2026-11-22T11:00:01.000Z', message: { role: 'user', content: 'Project task' } }),
      JSON.stringify({ type: 'message', id: 'a2', timestamp: '2026-11-22T11:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } })
    ].join('\n') + '\n'
  );

  const resProj = await importPiSession(srcFile2, {
    mode: 'move',
    dataDir,
    projectId: proj.id,
    userId: owner.id,
    title: 'Moved Project Session',
    verbose: false
  });
  assert.equal(resProj.projectId, proj.id);
  assert.equal(store.get('workspaceSessions', resProj.sessionId)?.projectId, proj.id);
  assert.equal(store.get('workspaceSessions', resProj.sessionId)?.title, 'Moved Project Session');
  assert.ok(!existsSync(srcFile2), 'Move mode must remove source file');
  assert.match(await readFile(resProj.destFile, 'utf8'), /Project task/);
});

test('importPiSession rejects path-traversal and non-UUID session IDs without touching filesystem or DB', async () => {
  const owner = store.put('users', { name: 'Validation Owner', role: 'owner' });
  const beforeSessionsCount = store.all('workspaceSessions').length;

  const traversalFile = join(root, '2026-11-22_33333333-3333-7333-8333-333333333333.jsonl');
  await writeFile(
    traversalFile,
    [
      JSON.stringify({ type: 'session', version: 3, id: '../../escaped-dir', timestamp: '2026-11-22T10:00:00.000Z' }),
      JSON.stringify({ type: 'message', id: 'u1', timestamp: '2026-11-22T10:00:01.000Z', message: { role: 'user', content: 'hi' } })
    ].join('\n') + '\n'
  );

  await assert.rejects(
    () => importPiSession(traversalFile, { mode: 'move', dataDir, userId: owner.id, verbose: false }),
    /Invalid session ID/
  );
  assert.ok(existsSync(traversalFile), 'Source file must remain intact on rejected session ID');
  assert.ok(!existsSync(join(dataDir, 'escaped-dir')));
  assert.equal(store.all('workspaceSessions').length, beforeSessionsCount);

  const nonUuidMetaFile = join(root, '2026-11-22_44444444-4444-7444-8444-444444444444.jsonl');
  await writeFile(
    nonUuidMetaFile,
    JSON.stringify({ type: 'session', version: 3, id: 'not_a_uuid', timestamp: '2026-11-22T10:00:00.000Z' }) + '\n'
  );
  await assert.rejects(
    () => importPiSession(nonUuidMetaFile, { mode: 'copy', dataDir, userId: owner.id, verbose: false }),
    /Invalid session ID/
  );

  const noMetaBadNameFile = join(root, 'arbitrary-filename.jsonl');
  await writeFile(
    noMetaBadNameFile,
    JSON.stringify({ type: 'message', id: 'u1', timestamp: '2026-11-22T10:00:01.000Z', message: { role: 'user', content: 'hi' } }) + '\n'
  );
  await assert.rejects(
    () => importPiSession(noMetaBadNameFile, { mode: 'copy', dataDir, userId: owner.id, verbose: false }),
    /Could not determine valid UUID session ID/
  );
});

test('importPiSession --move preserves source file, rolls back DB, and cleans up destination file on DB failure', async () => {
  const owner = store.put('users', { name: 'Atomic Owner', role: 'owner' });
  const sessionId = '55555555-5555-7555-8555-555555555555';
  const srcName = `2026-11-22_${sessionId}.jsonl`;
  const srcFile = join(root, srcName);
  await writeFile(
    srcFile,
    [
      JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: '2026-11-22T12:00:00.000Z' }),
      JSON.stringify({ type: 'message', id: 'u1', timestamp: '2026-11-22T12:00:01.000Z', message: { role: 'user', content: 'Important work' } }),
      JSON.stringify({ type: 'message', id: 'a1', timestamp: '2026-11-22T12:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Answer' }] } })
    ].join('\n') + '\n'
  );

  // Trigger a mid-transaction SQLite failure after workspaceSessions/workspaceTurns inserts.
  store.db.exec(
    "CREATE TRIGGER fail_event_insert BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'simulated db failure'); END;"
  );

  try {
    await assert.rejects(
      () => importPiSession(srcFile, { mode: 'move', dataDir, userId: owner.id, verbose: false }),
      /simulated db failure/
    );

    assert.ok(existsSync(srcFile), 'Source file must NOT be unlinked when DB transaction fails');
    const destDir = join(dataDir, 'workspace-sessions', sessionId);
    assert.ok(!existsSync(join(destDir, srcName)), 'Copied destination file must be cleaned up on DB failure');
    assert.ok(!existsSync(destDir), 'Newly created empty session directory must be cleaned up on DB failure');
    assert.equal(store.get('workspaceSessions', sessionId), undefined);
    assert.equal(store.all('workspaceTurns').filter((t) => t.sessionId === sessionId).length, 0);
    assert.equal(store.allEvents(sessionId).length, 0);
  } finally {
    store.db.exec('DROP TRIGGER IF EXISTS fail_event_insert;');
  }
});
