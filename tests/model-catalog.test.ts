import { test, beforeAll, afterAll, afterEach } from 'bun:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
// Save sibling-suite env first: bun may run test files in one process, so every
// variable this file touches is restored in afterAll (see below).
const ORIG_ENV: Record<string, string | undefined> = {};
for (const k of ['RELAY_DATA_DIR', 'ORCHESTRA_DATA_DIR', 'ORCHESTRA_MODEL_CATALOG_BASE_URL', 'RELAY_MODEL_CATALOG_BASE_URL', 'PI_OFFLINE']) ORIG_ENV[k] = process.env[k];
const rootDir = await mkdtemp(join(tmpdir(), 'orchestra-catalog-test-'));
process.env.RELAY_DATA_DIR = join(rootDir, 'data');
process.env.ORCHESTRA_DATA_DIR = process.env.RELAY_DATA_DIR;
delete process.env.PI_OFFLINE;

const store = await import('../src/server/store.js');
const catalog = await import('../src/server/model-catalog.js');
const providersMod = await import('../src/server/providers.js');
const { createApp } = await import('../src/server/app.js');
const { modelsFor } = await import('../src/web/lib.js');

const FIXTURE_MODEL = { id: 'chat:gpt-fixture-99', name: 'GPT Fixture 99', description: 'catalog freshness fixture' };
const FUTURE = new Date(Date.now() + 3600_000).toUTCString();

let fixtureMode: 'ok' | 'hostile' = 'ok';
const hits: Record<string, number> = {};
const fixture = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://x');
  const m = url.pathname.match(/^\/api\/models\/providers\/([^/]+)$/);
  if (!m) { res.statusCode = 404; res.end('nope'); return; }
  const id = decodeURIComponent(m[1]);
  hits[id] = (hits[id] || 0) + 1;
  if (id === 'openai') {
    if (fixtureMode === 'hostile') {
      res.setHeader('last-modified', new Date(Date.now() + 7200_000).toUTCString());
      res.setHeader('content-type', 'application/json');
      res.end('[]');
      return;
    }
    res.setHeader('last-modified', FUTURE);
    res.setHeader('etag', '"fixture-v1"');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify([FIXTURE_MODEL]));
    return;
  }
  if (id === 'meta' && fixtureMode === 'hostile') { res.statusCode = 500; res.end('boom'); return; }
  res.statusCode = 404; res.end('none');
});
await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', resolve));
const fixturePort = (fixture.address() as any).port;
process.env.ORCHESTRA_MODEL_CATALOG_BASE_URL = 'http://127.0.0.1:' + fixturePort;
process.env.RELAY_MODEL_CATALOG_BASE_URL = 'http://127.0.0.1:' + fixturePort;

let app: any;
let ownerToken = '';
let viewerToken = '';
const req = (method: string, url: string, token?: string, payload?: any) =>
  app.inject({ method, url, headers: token ? { authorization: 'Bearer ' + token } : {}, payload });

const savedEnv: Record<string, string | undefined> = {};
function saveEnv(keys: string[]) { for (const k of keys) savedEnv[k] = process.env[k]; }
function restoreEnv(keys: string[]) {
  for (const k of keys) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
}
const storePath = () => catalog.catalogStorePath();
const readOverlay = (): Record<string, any> => {
  try { return JSON.parse(readFileSync(storePath(), 'utf8')); } catch { return {}; }
};

beforeAll(async () => {
  app = await createApp();
  ownerToken = store.redeemInvite(store.issueInvite(undefined, 'owner').token, 'CatOwner').token;
  viewerToken = store.redeemInvite(store.issueInvite(undefined, 'viewer').token, 'CatViewer').token;
});
afterAll(async () => {
  catalog.__resetModelCatalogSchedulerForTests();
  await new Promise((r) => fixture.close(r));
  await rm(rootDir, { recursive: true, force: true });
  for (const [k, v] of Object.entries(ORIG_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
afterEach(() => {
  catalog.__resetModelCatalogSchedulerForTests();
  restoreEnv(['PI_OFFLINE', 'ORCHESTRA_MODEL_CATALOG_INTERVAL_MS']);
  delete process.env.PI_OFFLINE;
});

test('backoff, staleness, interval and schedule-delay math', () => {
  assert.equal(catalog.nextRetryDelayMs(0), 60_000);
  assert.equal(catalog.nextRetryDelayMs(1), 60_000);
  assert.equal(catalog.nextRetryDelayMs(2), 120_000);
  assert.equal(catalog.nextRetryDelayMs(3), 240_000);
  assert.equal(catalog.nextRetryDelayMs(99), 3_600_000);
  const now = Date.now();
  assert.equal(catalog.isCatalogStale(undefined, now, 1000), true);
  assert.equal(catalog.isCatalogStale({ lastSuccessAt: null }, now, 1000), true);
  assert.equal(catalog.isCatalogStale({ lastSuccessAt: 'not-a-date' }, now, 1000), true);
  assert.equal(catalog.isCatalogStale({ lastSuccessAt: new Date(now - 500).toISOString() }, now, 1000), false);
  assert.equal(catalog.isCatalogStale({ lastSuccessAt: new Date(now - 1500).toISOString() }, now, 1000), true);
  saveEnv(['ORCHESTRA_MODEL_CATALOG_INTERVAL_MS']);
  delete process.env.ORCHESTRA_MODEL_CATALOG_INTERVAL_MS;
  assert.equal(catalog.modelCatalogRefreshIntervalMs(), 24 * 60 * 60 * 1000);
  process.env.ORCHESTRA_MODEL_CATALOG_INTERVAL_MS = '3600000';
  assert.equal(catalog.modelCatalogRefreshIntervalMs(), 3600000);
  process.env.ORCHESTRA_MODEL_CATALOG_INTERVAL_MS = '5';
  assert.equal(catalog.modelCatalogRefreshIntervalMs(), 10_000);
  process.env.ORCHESTRA_MODEL_CATALOG_INTERVAL_MS = '0';
  assert.equal(catalog.modelCatalogRefreshIntervalMs(), 24 * 60 * 60 * 1000);
  assert.equal(catalog.nextScheduleDelayMs({ consecutiveFailures: 0 }, 5000), 5000);
  assert.equal(catalog.nextScheduleDelayMs({ consecutiveFailures: 3 }, 5_000_000), 240_000);
  assert.equal(catalog.nextScheduleDelayMs({ consecutiveFailures: 9 }, 5000), 5000);
});

test('fresh status reports stale with zero counts and pi.dev source', () => {
  const s = catalog.getModelCatalogStatus();
  assert.equal(s.source, 'pi.dev');
  assert.equal(s.stale, true);
  assert.equal(s.refreshing, false);
  assert.equal(s.providerCount, 0);
  assert.equal(s.modelCount, 0);
  assert.equal(s.lastSuccessAt, null);
  assert.equal(s.offline, false);
});

test('fixture refresh reaches listing AND execution without wiping builtins', async () => {
  const s = await catalog.refreshModelCatalog({ reason: 'test' });
  assert.ok(s.lastSuccessAt, 'expected lastSuccessAt');
  assert.deepEqual(s.errors, {});
  assert.ok(s.providerCount > 0 && s.modelCount > 0);
  const r = await providersMod.runtime();
  try { await (r as any).refresh({ allowNetwork: false }); } catch {}
  const ids = ((r as any).getModels('openai') || []).map((m: any) => m.id);
  assert.ok(ids.includes('chat:gpt-fixture-99'), 'fixture model missing from listing: ' + ids.slice(0, 5).join(','));
  assert.ok(ids.includes('gpt-4o'), 'static builtin wiped by overlay');
  const one = (r as any).getModel('openai', 'chat:gpt-fixture-99');
  assert.equal(one?.id, 'chat:gpt-fixture-99');
  const exec = (r as any).getModel('openai', 'gpt-4o');
  assert.equal(exec?.id, 'gpt-4o');
  const stage = (catalog as any).RECOMMENDED_PIPELINE_MODEL;
  assert.deepEqual(stage, { provider: 'meta', model: 'muse-spark-1.3-contributor' });
  const metaIds = ((r as any).getModels('meta') || []).map((m: any) => m.id);
  assert.ok(metaIds.includes('muse-spark-1.3-contributor'), 'mandated stage model missing');
});
test('overlay persists across restarts via stored-only restore (no network)', async () => {
  assert.ok(existsSync(storePath()), 'expected persisted overlay file');
  saveEnv(['PI_OFFLINE']);
  process.env.PI_OFFLINE = '1';
  try {
    const r = await providersMod.runtime();
    try { await (r as any).refresh({ allowNetwork: false }); } catch {}
    const ids = ((r as any).getModels('openai') || []).map((m: any) => m.id);
    assert.ok(ids.includes('chat:gpt-fixture-99'), 'fixture lost after restart-like restore');
    assert.ok(ids.includes('gpt-4o'), 'builtin lost after restart-like restore');
    assert.equal(catalog.getModelCatalogStatus().offline, true);
  } finally { restoreEnv(['PI_OFFLINE']); delete process.env.PI_OFFLINE; }
});

test('concurrent refreshes are deduplicated to one network pass', async () => {
  const before = hits.openai || 0;
  const a = catalog.refreshModelCatalog({ force: true, reason: 'test-dedup' });
  const b = catalog.refreshModelCatalog({ reason: 'test-dedup' });
  assert.equal(a, b, 'concurrent callers must share the in-flight promise');
  assert.equal(catalog.isCatalogRefreshing(), true);
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra.lastAttemptAt, rb.lastAttemptAt);
  assert.equal((hits.openai || 0) - before, 1, 'expected exactly one openai fetch, got ' + ((hits.openai || 0) - before));
  assert.equal(catalog.isCatalogRefreshing(), false);
});

test('TTL throttle skips network until force bypasses it', async () => {
  const before = hits.openai || 0;
  await catalog.refreshModelCatalog({ reason: 'test-ttl' });
  assert.equal((hits.openai || 0) - before, 0, 'fresh overlay should skip network without force');
  await catalog.refreshModelCatalog({ reason: 'test-ttl-force', force: true });
  assert.equal((hits.openai || 0) - before, 1, 'force should bypass the throttle');
});
test('empty/invalid results preserve last-known-good and record errors', async () => {
  const prev = catalog.getModelCatalogStatus();
  assert.ok(prev.lastSuccessAt, 'precondition: prior success recorded');
  fixtureMode = 'hostile';
  try {
    const s2 = await catalog.refreshModelCatalog({ reason: 'test-hostile', force: true });
    assert.ok(s2.errors.openai, 'expected openai empty-guard error, got ' + JSON.stringify(s2.errors));
    assert.ok(s2.errors.meta, 'expected meta failure recorded, got ' + JSON.stringify(s2.errors));
    assert.equal(s2.lastSuccessAt, prev.lastSuccessAt, 'last success must be preserved');
    assert.equal(s2.consecutiveFailures, (prev.consecutiveFailures || 0) + 1);
    const overlay = readOverlay();
    const kept = Array.isArray((overlay as any).openai?.models) ? (overlay as any).openai.models : [];
    assert.ok(kept.some((m: any) => m.id === 'chat:gpt-fixture-99'), 'last-known-good openai entry was wiped');
    const r = await providersMod.runtime();
    try { await (r as any).refresh({ allowNetwork: false }); } catch {}
    const ids = ((r as any).getModels('openai') || []).map((m: any) => m.id);
    assert.ok(ids.includes('chat:gpt-fixture-99'), 'fixture not served after hostile refresh');
  } finally { fixtureMode = 'ok'; }
});

test('timeout path preserves last success and records retry state', async () => {
  const prev = catalog.getModelCatalogStatus();
  let threw = false;
  try {
    await catalog.refreshModelCatalog({ reason: 'test-timeout', force: true, timeoutMs: 1 });
  } catch { threw = true; }
  const s2 = catalog.getModelCatalogStatus();
  assert.ok(s2.lastAttemptAt, 'attempt must be recorded either way');
  if (threw) {
    assert.ok(s2.lastError, 'throw path must record lastError');
    assert.equal(s2.consecutiveFailures, (prev.consecutiveFailures || 0) + 1);
  }
  assert.equal(s2.lastSuccessAt, prev.lastSuccessAt, 'timeout must never move lastSuccessAt');
  const overlay = readOverlay();
  const kept = Array.isArray((overlay as any).openai?.models) ? (overlay as any).openai.models : [];
  assert.ok(kept.some((m: any) => m.id === 'chat:gpt-fixture-99'), 'timeout must not wipe last-known-good');
});

test('corrupt overlay file records failure without losing last success', async () => {
  const prev = catalog.getModelCatalogStatus();
  writeFileSync(storePath(), '{not json');
  let threw = false;
  try { await catalog.refreshModelCatalog({ reason: 'test-corrupt', force: true }); } catch { threw = true; }
  const s2 = catalog.getModelCatalogStatus();
  assert.ok(s2.lastError || Object.keys(s2.errors).length > 0 || threw, 'corrupt file must surface somehow');
  assert.equal(s2.lastSuccessAt, prev.lastSuccessAt, 'corrupt file must not move lastSuccessAt');
  await rm(storePath(), { force: true });
  const repaired = await catalog.refreshModelCatalog({ reason: 'test-repair', force: true });
  assert.deepEqual(repaired.errors, {});
  assert.ok((repaired.lastSuccessAt || '') > (prev.lastSuccessAt || ''), 'repair refresh should succeed');
});

test('startup scheduler refreshes when stale, stays quiet when fresh or offline', async () => {
  store.put('system', { id: 'modelCatalogStatus', ...(store.get('system', 'modelCatalogStatus') as any), lastSuccessAt: new Date(Date.now() - 48 * 3600_000).toISOString() });
  const beforeAttempt = catalog.getModelCatalogStatus().lastAttemptAt;
  const stop = catalog.startModelCatalogScheduler({ intervalMs: 60_000 });
  try {
    const deadline = Date.now() + 20_000;
    let cur = catalog.getModelCatalogStatus();
    while (cur.lastAttemptAt === beforeAttempt) {
      if (Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 200));
      cur = catalog.getModelCatalogStatus();
    }
    assert.notEqual(cur.lastAttemptAt, beforeAttempt, 'stale startup should trigger a background refresh');
  } finally { stop(); }
  catalog.__resetModelCatalogSchedulerForTests();
  await catalog.refreshModelCatalog({ reason: 'test-fresh', force: true });
  const hitsBefore = hits.openai || 0;
  const stop2 = catalog.startModelCatalogScheduler({ intervalMs: 60_000 });
  try {
    assert.equal(catalog.isCatalogRefreshing(), false, 'fresh catalog must not refresh at startup');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(hits.openai || 0, hitsBefore, 'fresh catalog must stay quiet');
  } finally { stop2(); }
  catalog.__resetModelCatalogSchedulerForTests();
  saveEnv(['PI_OFFLINE']);
  process.env.PI_OFFLINE = '1';
  try {
    store.put('system', { id: 'modelCatalogStatus', ...(store.get('system', 'modelCatalogStatus') as any), lastSuccessAt: new Date(Date.now() - 48 * 3600_000).toISOString() });
    const stop3 = catalog.startModelCatalogScheduler({ intervalMs: 60_000 });
    try {
      assert.equal(catalog.isCatalogRefreshing(), false, 'offline startup must not hit network');
    } finally { stop3(); }
  } finally { restoreEnv(['PI_OFFLINE']); delete process.env.PI_OFFLINE; }
});

test('admin-only refresh: viewer blocked, owner served, status visible', async () => {
  saveEnv(['PI_OFFLINE']);
  process.env.PI_OFFLINE = '1';
  try {
    assert.equal((await req('POST', '/api/model-catalog/refresh', viewerToken, {})).statusCode, 403);
    const okRes = await req('POST', '/api/model-catalog/refresh', ownerToken, {});
    assert.equal(okRes.statusCode, 200);
    assert.ok(JSON.parse(okRes.body).lastAttemptAt, 'owner refresh should return status');
    const st = await req('GET', '/api/model-catalog/status', viewerToken);
    assert.equal(st.statusCode, 200);
    assert.equal(JSON.parse(st.body).source, 'pi.dev');
  } finally { restoreEnv(['PI_OFFLINE']); delete process.env.PI_OFFLINE; }
});

test('workspace seed store is isolated memory, never throws, never writes back', async () => {
  const seeded = await catalog.createSeededWorkspaceModelsStore();
  assert.equal(seeded.constructor.name, 'MemoryModelsStore');
  const entry = await (seeded as any).read('openai');
  const models = Array.isArray(entry?.models) ? entry.models : [];
  assert.ok(models.some((m: any) => m.id === 'chat:gpt-fixture-99'), 'seed must carry last-known-good overlay');
  await (seeded as any).write('zzz-local-only', { models: [], checkedAt: Date.now(), lastModified: 0 });
  assert.ok(!readOverlay().hasOwnProperty('zzz-local-only'), 'seed writes must not touch the persisted file');
  writeFileSync(storePath(), '{broken');
  try {
    const empty = await catalog.createSeededWorkspaceModelsStore();
    assert.equal(await (empty as any).read('openai'), undefined);
  } finally {
    await rm(storePath(), { force: true });
    await catalog.refreshModelCatalog({ reason: 'test-reseed', force: true });
  }
});

test('override precedence: connection models beat catalog, catalog beats config fallback', () => {
  const conn: any = { id: 'c1', provider: 'openai', models: [{ id: 'custom' }], config: { models: [{ id: 'cfg' }] } };
  assert.deepEqual(modelsFor(conn, [{ id: 'openai', models: [{ id: 'cat' }] }]).map((m: any) => m.id), ['custom']);
  const conn2: any = { id: 'c2', provider: 'openai', config: { models: [{ id: 'cfg' }] } };
  assert.deepEqual(modelsFor(conn2, [{ id: 'openai', models: [{ id: 'cat' }] }]).map((m: any) => m.id), ['cat']);
  const conn3: any = { id: 'c3', provider: 'openai', config: { models: [{ id: 'cfg' }] } };
  assert.deepEqual(modelsFor(conn3, []).map((m: any) => m.id), ['cfg']);
});
