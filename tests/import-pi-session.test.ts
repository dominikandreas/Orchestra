import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('importPiSession imports Pi JSONL into workspaceSessions, workspaceTurns, and events in __global__ and explicit projects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orchestra-import-pi-'));
  const dataDir = join(root, 'data');
  process.env.RELAY_DATA_DIR = dataDir;
  process.env.ORCHESTRA_DATA_DIR = dataDir;

  const store = await import('../src/server/store.js');
  const { importPiSession } = (await import('../scripts/import-pi-session.mjs' as string)) as any;

  try {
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
            { type: 'text', text: 'System looks healthy.' }
          ]
        }
      }),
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
    assert.ok(evs.some((e) => e.type === 'tool' && e.data?.name === 'bash'));
    assert.ok(evs.some((e) => e.type === 'result' && e.data?.text === 'System looks healthy.'));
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
  } finally {
    store.db.close();
    await rm(root, { recursive: true, force: true });
  }
});
