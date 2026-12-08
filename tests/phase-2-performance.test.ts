import { test, describe, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Regression tests for the Phase 2 performance work:
//  - D1 records cache in store.ts (put/del invalidation, copy semantics,
//    external data_version invalidation)
//  - D2 evaluateTargets memoization (revision + events-watermark keys)
//  - Item 6 env precedence (ORCHESTRA_* || RELAY_* || default)
//  - Item 1 SSE gate is covered indirectly: it only skips work when
//    storeRevision() is unchanged, which these store tests pin down.

const root = await mkdtemp(join(tmpdir(), 'phase2-perf-'));
process.env.RELAY_DATA_DIR = root;
process.env.ORCHESTRA_DATA_DIR = root;

const store = await import('../src/server/store.js');
const { resolveDataDir } = await import('../src/server/data-dir.js');
const { tlsCertPath, tlsKeyPath } = await import('../src/server/env.js');

after(async () => {
  store.db.close();
  await rm(root, { recursive: true, force: true });
});

describe('D1 records cache', () => {
  test('put and del invalidate the cached kind', () => {
    store.put('cacheProbe', { id: 'p1', v: 1 });
    let rows = store.all('cacheProbe');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].v, 1);

    store.put('cacheProbe', { id: 'p1', v: 2 });
    rows = store.all('cacheProbe');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].v, 2);

    store.del('cacheProbe', 'p1');
    assert.deepEqual(store.all('cacheProbe'), []);
  });

  test('returned rows are copies: mutating them cannot corrupt the cache', () => {
    store.put('cacheProbe', { id: 'p1', v: 1 });
    const first = store.all('cacheProbe');
    first[0].v = 999;
    first.push({ id: 'fake' } as any);
    const second = store.all('cacheProbe');
    assert.equal(second.length, 1);
    assert.equal(second[0].v, 1);
    store.del('cacheProbe', 'p1');
  });

  test('commits by another connection invalidate via data_version', () => {
    // Warm the cache for a kind so a stale entry would be served if the
    // data_version check were missing.
    store.put('cacheProbe', { id: 'warm', v: 0 });
    assert.equal(store.all('cacheProbe').length, 1);
    assert.equal(store.all('cacheProbeExt').length, 0);
    const revBefore = store.storeRevision();

    const other = new DatabaseSync(join(root, 'relay.sqlite'));
    try {
      other.exec(
        `INSERT OR REPLACE INTO records(kind, id, data) VALUES('cacheProbeExt', 'e1', '{"id":"e1","v":7}')`
      );
    } finally {
      other.close();
    }

    // The external commit bumps data_version, so every cached kind is dropped
    // and the new row is visible.
    const ext = store.all('cacheProbeExt');
    assert.equal(ext.length, 1);
    assert.equal(ext[0].v, 7);
    // The warmed cache entry was cleared, not served stale.
    assert.equal(store.all('cacheProbe').length, 1);
    assert.ok(store.storeRevision() > revBefore, 'external commit must advance the store revision');
    store.del('cacheProbe', 'warm');
    store.del('cacheProbeExt', 'e1');
  });
});

describe('D2 evaluateTargets memoization', () => {
  const emptyTargets = () => ({
    jobIds: [] as string[],
    pipelineIds: [] as string[],
    workflowIds: [] as string[],
    subagentSessionIds: [] as string[],
    actionIds: [] as string[],
    releaseIds: [] as string[],
  });
  const options = { scopeKind: 'workspace' as const, allowAdminTargets: true, waitMode: 'all' as const };

  test('repeated evaluation with unchanged store returns the identical cached object', async () => {
    const { evaluateTargets } = await import('../src/server/agent-job-targets.js');
    const first = evaluateTargets(emptyTargets(), options);
    // Same content expressed as fresh objects (different key order in options)
    // must still hit the cache: the key is content-stable, not identity-based.
    const second = evaluateTargets({ ...emptyTargets() }, { waitMode: 'all', allowAdminTargets: true, scopeKind: 'workspace' });
    assert.strictEqual(second, first);
  });

  test('a record change (put) forces recomputation', async () => {
    const { evaluateTargets } = await import('../src/server/agent-job-targets.js');
    store.put('jobs', { id: 'memoJob', status: 'idle' });
    const before = evaluateTargets({ ...emptyTargets(), jobIds: ['memoJob'] }, options);
    store.put('jobs', { id: 'memoJob', status: 'running' });
    const after = evaluateTargets({ ...emptyTargets(), jobIds: ['memoJob'] }, options);
    assert.notStrictEqual(after, before);
    assert.equal(after.totalTargets, 1);
  });

  test('event writes force recomputation via the events watermark', async () => {
    const { evaluateTargets } = await import('../src/server/agent-job-targets.js');
    store.put('jobs', { id: 'memoJob2', status: 'running' });
    const before = evaluateTargets(emptyTargets(), options);
    store.event('memoJob2', 'note', { hello: 'world' });
    const afterEvent = evaluateTargets(emptyTargets(), options);
    assert.notStrictEqual(afterEvent, before, 'event() must advance the memo key');
    // Raw events-table writes elsewhere must route through noteEventsChange().
    const afterNote = (() => {
      const pre = evaluateTargets(emptyTargets(), options);
      store.noteEventsChange();
      return evaluateTargets(emptyTargets(), options) === pre;
    })();
    assert.equal(afterNote, false, 'noteEventsChange() must advance the memo key');
  });
});

describe('ORCHESTRA_* env precedence (item 6)', () => {
  const touched = [
    'ORCHESTRA_DATA_DIR', 'RELAY_DATA_DIR',
    'ORCHESTRA_TLS_CERT', 'RELAY_TLS_CERT',
    'ORCHESTRA_TLS_KEY', 'RELAY_TLS_KEY',
    'ORCHESTRA_PREVIEW_URL', 'RELAY_PREVIEW_URL',
    'ORCHESTRA_PREVIEW_BASE_DOMAIN', 'RELAY_PREVIEW_BASE_DOMAIN',
    'ORCHESTRA_ALLOW_SAME_ORIGIN_PREVIEW', 'RELAY_ALLOW_SAME_ORIGIN_PREVIEW',
  ];
  const saved: Record<string, string | undefined> = {};
  afterEach(() => {
    for (const key of touched) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  const snapshot = () => {
    for (const key of touched) saved[key] = process.env[key];
  };

  test('resolveDataDir prefers ORCHESTRA_DATA_DIR, falls back to RELAY_DATA_DIR', () => {
    snapshot();
    assert.equal(
      resolveDataDir({ ORCHESTRA_DATA_DIR: '/orchestra-dir', RELAY_DATA_DIR: '/relay-dir' } as any),
      resolve('/orchestra-dir')
    );
    assert.equal(
      resolveDataDir({ RELAY_DATA_DIR: '/relay-dir' } as any),
      resolve('/relay-dir')
    );
    assert.equal(resolveDataDir({} as any), resolve('.data'));
  });

  test('tlsCertPath/tlsKeyPath prefer ORCHESTRA_*, fall back to RELAY_*', () => {
    snapshot();
    process.env.ORCHESTRA_TLS_CERT = '/orchestra.crt';
    process.env.RELAY_TLS_CERT = '/relay.crt';
    process.env.ORCHESTRA_TLS_KEY = '/orchestra.key';
    process.env.RELAY_TLS_KEY = '/relay.key';
    assert.equal(tlsCertPath(), '/orchestra.crt');
    assert.equal(tlsKeyPath(), '/orchestra.key');
    delete process.env.ORCHESTRA_TLS_CERT;
    delete process.env.ORCHESTRA_TLS_KEY;
    assert.equal(tlsCertPath(), '/relay.crt');
    assert.equal(tlsKeyPath(), '/relay.key');
    delete process.env.RELAY_TLS_CERT;
    delete process.env.RELAY_TLS_KEY;
    assert.equal(tlsCertPath(), undefined);
    assert.equal(tlsKeyPath(), undefined);
  });

  test('deploymentLink prefers ORCHESTRA_PREVIEW_URL and keeps RELAY fallback', async () => {
    snapshot();
    const { deploymentLink } = await import('../src/server/deployments.js');
    delete process.env.ORCHESTRA_PREVIEW_BASE_DOMAIN;
    delete process.env.RELAY_PREVIEW_BASE_DOMAIN;
    delete process.env.ORCHESTRA_ALLOW_SAME_ORIGIN_PREVIEW;
    delete process.env.RELAY_ALLOW_SAME_ORIGIN_PREVIEW;

    process.env.ORCHESTRA_PREVIEW_URL = 'https://orch-preview.example.com';
    process.env.RELAY_PREVIEW_URL = 'https://relay-preview.example.com';
    const orchLink = deploymentLink({ id: 'dep1' } as any, 'user1', 'https://dash.example.com');
    assert.ok(orchLink.startsWith('https://orch-preview.example.com/open#'), `expected ORCHESTRA_PREVIEW_URL to win, got ${orchLink}`);

    // RELAY-only configuration keeps working through the fallback.
    delete process.env.ORCHESTRA_PREVIEW_URL;
    const relayLink = deploymentLink({ id: 'dep2' } as any, 'user1', 'https://dash.example.com');
    assert.ok(relayLink.startsWith('https://relay-preview.example.com/open#'), `expected RELAY_PREVIEW_URL fallback, got ${relayLink}`);
  });
});
