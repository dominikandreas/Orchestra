import { test, beforeAll, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';

// Expired change-feed cursor => full resync (approved decision 2). The ring is
// made tiny so a burst of changes hidden from the stream's user overflows it.
process.env.RELAY_CHANGE_LOG_LIMIT = '5';
const { root } = await createTempRoot('relay-change-resync-');

const store = await import('../src/server/store.js');
const { createApp } = await import('../src/server/app.js');

const projectA = store.put('projects', { name: 'Resync A' });
const projectB = store.put('projects', { name: 'Resync B' });
const operatorA = store.redeemInvite(store.issueInvite(undefined, 'operator', [projectA.id]).token, 'Op A');

let app: Awaited<ReturnType<typeof createApp>>;
let baseUrl = '';

beforeAll(async () => {
  app = await createApp();
  await app.listen({ host: '127.0.0.1', port: 0 });
  baseUrl = `http://127.0.0.1:${(app.server.address() as any).port}`;
});

afterAll(async () => {
  await app?.close();
  try { store.db.close(); } catch {}
  await cleanupTempRoot(root, store.db);
});

async function collectStream(token: string, until: (events: { event: string; data: any }[]) => boolean, onReady: () => void, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const events: { event: string; data: any }[] = [];
  try {
    const res = await fetch(baseUrl + '/api/stream', { headers: { authorization: `Bearer ${token}` }, signal: controller.signal });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let readied = false;
    while (!until(events)) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let m: RegExpExecArray | null;
      while ((m = /\r?\n\r?\n/.exec(buf)) !== null) {
        const block = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        let event = 'message';
        const data: string[] = [];
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        }
        if (data.length) events.push({ event, data: JSON.parse(data.join('\n')) });
        if (event === 'ready' && !readied) { readied = true; onReady(); }
      }
    }
    return events;
  } catch (err) {
    if (until(events)) return events;
    throw err;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

test('an expired change cursor triggers a full-state resync invalidate', async () => {
  const events = await collectStream(
    operatorA.token,
    (evs) => evs.some((e) => e.event === 'invalidate' && e.data.resync === true),
    () => {
      // Far more than RELAY_CHANGE_LOG_LIMIT changes the operator may not see, in a
      // single synchronous burst: the stream's cursor falls out of the window.
      for (let i = 0; i < 25; i++) store.put('jobs', { projectId: projectB.id, status: 'queued', kind: 'review', prompt: `hidden-${i}` });
    }
  );
  const resync = events.find((e) => e.event === 'invalidate' && e.data.resync === true)!;
  assert.deepEqual(resync.data.kinds, [], 'empty kinds means refetch everything');
  assert.equal(typeof resync.data.revision, 'number');
  // The hidden burst itself must not have been announced to the operator.
  for (const e of events) assert.ok(!(e.data.ids || []).length, 'no hidden entity ids leak');
});

test('a cursor inside the retained window does not resync', async () => {
  const events = await collectStream(
    operatorA.token,
    (evs) => evs.some((e) => e.event === 'invalidate'),
    () => { store.put('jobs', { projectId: projectA.id, status: 'queued', kind: 'review', prompt: 'visible' }); }
  );
  const inv = events.find((e) => e.event === 'invalidate')!;
  assert.notEqual(inv.data.resync, true);
  assert.ok(inv.data.kinds.includes('jobs'));
});
