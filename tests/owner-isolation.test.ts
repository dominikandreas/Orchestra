import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';

// Owner isolation, capability IPC, per-job signal lock, and commit-path
// revocation (approved decisions 1-3). Fast unit/process tests; the real
// browser and real Docker proofs live in tests/browser and tests/docker.

const { root: dir } = await createTempRoot('relay-owner-isolation-test-');
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');

const lockMod = await import('../src/server/owner-lock.js');
const capsMod = await import('../src/server/owner-caps.js');
const clientMod = await import('../src/server/owner-client.js');
const ipcMod = await import('../src/server/owner-ipc.js');
const store = await import('../src/server/store.js');

let socketPath: string;
let stopIpc: (() => Promise<void>) | undefined;
const cliToken = `test-cli-token-${Date.now()}`;

before(async () => {
  socketPath = clientMod.ownerSocketPath(store.dataDir);
  stopIpc = (await ipcMod.startOwnerIpc(socketPath, cliToken)).stop;
});

after(async () => {
  await stopIpc?.().catch(() => {});
  capsMod.revokeAllJobCapabilities();
  try { store.db.close(); } catch {}
  await cleanupTempRoot(dir, store.db);
});

test('a second owner for the same data directory fails closed', () => {
  const first = lockMod.tryAcquireOwnerLock(store.dataDir, 'test-first');
  assert.ok(first, 'first owner acquires the directory lock');
  try {
    const second = lockMod.tryAcquireOwnerLock(store.dataDir, 'test-second');
    assert.equal(second, null, 'second owner lock must fail closed while the first is held');
  } finally {
    first!.release();
  }
  const afterRelease = lockMod.tryAcquireOwnerLock(store.dataDir, 'test-reacquire');
  assert.ok(afterRelease, 'lock is usable again after release (clean crash/restart semantics)');
  afterRelease!.release();
});

test('worker processes with RELAY_STORE_ROLE=readonly cannot write SQLite directly', () => {
  const probeDir = mkdtempSync(join(tmpdir(), 'relay-readonly-probe-'));
  const script = `
    const store = await import(${JSON.stringify(join(repoRoot, 'src/server/store.js'))});
    try {
      store.put('devices', { id: 'direct-write-attempt' });
      console.log('NO-THROW');
    } catch (e) {
      console.log('THREW:' + e.name);
    }
    try { store.db.close(); } catch {}
  `;
  try {
    // Initialize the database read-write first; the read-only probe then opens it.
    execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', 'await import(' + JSON.stringify(join(repoRoot, 'src/server/store.js')) + ').then((m) => { try { m.db.close(); } catch {} });'], {
      encoding: 'utf8',
      env: { ...process.env, ORCHESTRA_DATA_DIR: probeDir, RELAY_DATA_DIR: probeDir }
    });
    const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], {
      encoding: 'utf8',
      env: { ...process.env, ORCHESTRA_DATA_DIR: probeDir, RELAY_DATA_DIR: probeDir, RELAY_STORE_ROLE: 'readonly' }
    });
    assert.match(out, /THREW:StoreReadOnlyError/);
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
});

test('owner IPC round-trips job-scoped writes and rejects stale and cross-job requests', async () => {
  const owner = store.put('users', { name: 'IPC Owner', role: 'owner' });
  const project = store.put('projects', { name: 'IPC Project' });
  const repo = store.put('repos', { name: 'ipc-repo', projectId: project.id, base: 'main' });
  const job = store.put('jobs', { repoId: repo.id, projectId: project.id, agentId: 'a', authorId: owner.id, title: 'ipc job', prompt: 'p', status: 'running' });
  const other = store.put('jobs', { repoId: repo.id, projectId: project.id, agentId: 'a', authorId: owner.id, title: 'other job', prompt: 'p', status: 'running' });
  const token = capsMod.grantJobCapability({ jobId: job.id, authorId: owner.id, projectId: project.id, repoId: repo.id, kind: 'implement', tools: [], hostTerminal: false });
  const auth = { kind: 'job' as const, jobId: job.id, token };
  const ping = await clientMod.ownerCall(socketPath, auth, 'ping', {});
  assert.equal((ping as any).jobId, job.id);

  const res = await clientMod.ownerCall<{ id: string }>(socketPath, auth, 'putResource', { name: 'ipc-note', kind: 'prompt', content: 'hello' });
  assert.ok(res.id);
  assert.equal(store.get('resources', res.id)?.jobId, job.id);

  await assert.rejects(clientMod.ownerCall(socketPath, auth, 'jobEvent', { type: 'result', data: {} }), /not allowed/);
  await clientMod.ownerCall(socketPath, auth, 'jobEvent', { type: 'notice', data: { hello: 1 } });

  // Cross-job: a capability minted for another job is rejected here.
  const otherToken = capsMod.grantJobCapability({ jobId: other.id, authorId: owner.id, projectId: project.id, repoId: repo.id, kind: 'implement', tools: [], hostTerminal: false });
  await assert.rejects(
    clientMod.ownerCall(socketPath, { kind: 'job', jobId: job.id, token: otherToken }, 'ping', {}),
    /Stale or cross-job/
  );
  // Stale: revoked capabilities stop working.
  capsMod.revokeJobCapability(job.id);
  await assert.rejects(clientMod.ownerCall(socketPath, auth, 'ping', {}), /Stale or cross-job/);
});

test('owner IPC CLI surface requires the file token', async () => {
  const users = await clientMod.ownerCall<Array<{ id: string }>>(socketPath, { kind: 'cli', token: cliToken }, 'listUsers', {});
  assert.ok(Array.isArray(users));
  await assert.rejects(clientMod.ownerCall(socketPath, { kind: 'cli', token: 'wrong' }, 'listUsers', {}), /Unauthorized/);
});

test('per-job signals serialize and re-validate identity at delivery time', async () => {
  const jobs = await import('../src/server/jobs.js');
  const owner = store.put('users', { name: 'Signal Owner', role: 'owner' });
  const member = store.put('users', { name: 'Signal Member', role: 'operator', projects: [] });
  const project = store.put('projects', { name: 'Signal Project' });
  member.projects = [project.id];
  store.put('users', { id: member.id, projects: [project.id] });
  const repo = store.put('repos', { name: 'signal-repo', projectId: project.id, base: 'main' });
  const device = store.put('devices', { userId: member.id, name: 'signal-device' });
  const job = store.put('jobs', { repoId: repo.id, projectId: project.id, agentId: 'a', authorId: owner.id, title: 'signal job', prompt: 'p', status: 'running' });

  // Ordering: two lock holders run one after another, never interleaved.
  const order: string[] = [];
  await Promise.all([
    jobs.withJobSignalLock(job.id, async () => { order.push('first-start'); await new Promise((r) => setTimeout(r, 20)); order.push('first-end'); }),
    jobs.withJobSignalLock(job.id, async () => { order.push('second-start'); await new Promise((r) => setTimeout(r, 5)); order.push('second-end'); })
  ]);
  assert.deepEqual(order, ['first-start', 'first-end', 'second-start', 'second-end']);

  // The lock is released after failures too.
  await assert.rejects(jobs.withJobSignalLock(job.id, async () => { throw Error('boom'); }), /boom/);
  const afterFailure = await jobs.withJobSignalLock(job.id, async () => 'recovered');
  assert.equal(afterFailure, 'recovered');

  // Stale signal: nothing is running in this test process, so delivery is refused.
  await assert.rejects(
    jobs.signalJobAuthorized(job.id, member.id, device.id, 'steer', 'hello'),
    /not running|access denied|Administrator/i
  );
  // Revoked device sessions are rejected even before the running check.
  store.del('devices', device.id);
  await assert.rejects(jobs.signalJobAuthorized(job.id, member.id, device.id, 'cancel'), /revoked|access denied/i);
});

test('revocation commits synchronously close dependents and the change feed replays in order', async () => {
  const seen: Array<{ revision: number; kind: string }> = [];
  const off = store.onCommittedChange((entry) => { seen.push({ revision: entry.revision, kind: entry.kind }); });
  const before = store.storeRevision();
  const u = store.put('users', { name: 'Feed User', role: 'viewer' });
  const d = store.put('devices', { userId: u.id, name: 'feed-device' });
  const countBefore = seen.length;
  store.del('devices', d.id);
  off();
  assert.ok(seen.length > countBefore, 'commit-path listeners fire synchronously on commit');
  assert.ok(seen.some((e) => e.kind === 'devices'), 'device revocation is visible on the commit path');

  const entries = store.changesSince(store.storeEpoch, before);
  assert.ok(entries && entries.length > 0, 'ordered replay returns entries after the cursor');
  for (let i = 1; i < entries!.length; i++) assert.ok(entries![i].revision >= entries![i - 1].revision, 'replay is ordered');
  assert.equal(store.changesSince(store.storeEpoch, store.storeRevision() + 1000), null, 'expired/future cursor forces a full snapshot');
});

test('sandbox runtime never bind-mounts host .git metadata', () => {
  const source = readFileSync(join(repoRoot, 'src/server/workspace-runtime.ts'), 'utf8');
  assert.ok(!source.includes('target=/workspace/.git'), 'host .git must not be mounted into sandboxes');
});
