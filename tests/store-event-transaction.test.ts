import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = await mkdtemp(join(tmpdir(), 'orchestra-event-tx-'));
process.env.RELAY_DATA_DIR = root;
const store = await import('../src/server/store.js');
after(async () => { store.db.close(); await rm(root, { recursive: true, force: true }); });

test('job event notifications only follow commit and nested rollbacks discard notifications', () => {
 const seen: string[] = [];
 const onEvent = (e: { type: string }) => seen.push(e.type);
 store.eventBus.on('event:job', onEvent);
 try {
  assert.throws(() => store.transaction(() => {
   store.event('job', 'rolled-back', {});
   assert.deepEqual(seen, []);
   throw Error('rollback');
  }), /rollback/);
  assert.deepEqual(seen, []);
  assert.deepEqual(store.allEvents('job'), []);
  store.transaction(() => {
   store.event('job', 'first', {});
   assert.throws(() => store.transaction(() => {
    store.event('job', 'nested-rollback', {});
    throw Error('savepoint');
   }), /savepoint/);
   store.transaction(() => store.event('job', 'second', {}));
   assert.deepEqual(seen, []);
  });
  assert.deepEqual(seen, ['first', 'second']);
  assert.deepEqual(store.allEvents('job').map(e => e.type), seen);
 } finally { store.eventBus.off('event:job', onEvent); }
});

test('committed revocation notifications precede job events from the same transaction', () => {
 const seen: string[] = [];
 const change = (e: { kind: string }) => { if (e.kind === 'devices') seen.push('device'); };
 const event = () => seen.push('event');
 store.eventBus.on('change', change);
 store.eventBus.on('event:other-job', event);
 try {
  store.transaction(() => {
   store.event('other-job', 'message', {});
   store.put('devices', { id: 'device' });
  });
  assert.deepEqual(seen, ['device', 'event']);
 } finally {
  store.eventBus.off('change', change);
  store.eventBus.off('event:other-job', event);
 }
});
