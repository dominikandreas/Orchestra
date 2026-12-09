import { test, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = await mkdtemp(join(tmpdir(), 'orchestra-release-settled-'));
process.env.RELAY_DATA_DIR = root;
process.env.ORCHESTRA_DATA_DIR = root;

const store = await import('../src/server/store.js');
const lineage = await import('../src/server/agent-job-lineage.js');
const { resolveWatchTargets, evaluateTargets } = await import('../src/server/agent-job-targets.js');

afterAll(async () => {
  store.db.close();
  await rm(root, { recursive: true, force: true });
});

const scope = {
  kind: 'workspace',
  projectId: store.GLOBAL_WORKSPACE_PROJECT_ID,
  threadId: 'thread-1',
  runId: 'run-1',
  userId: 'user-1',
  deviceId: 'device-1',
  isAdmin: true
} as any;

test('RELEASE_SETTLED_STATUSES treats superseded as settled while building stays unsettled', () => {
  for (const status of ['ready', 'failed', 'active', 'superseded']) {
    assert.ok(lineage.RELEASE_SETTLED_STATUSES.has(status), `${status} must be settled`);
  }
  assert.ok(!lineage.RELEASE_SETTLED_STATUSES.has('building'), 'building must remain unsettled so watchers keep polling');
});

test('resolveWatchTargets polls only unsettled releases owned by the thread', () => {
  const ids: Record<string, string> = {};
  for (const status of ['ready', 'failed', 'active', 'superseded', 'building']) {
    const r = store.put('releases', {
      repoId: 'repo-1',
      sha: `sha-${status}-0123456789abcdef`,
      status,
      workspaceSessionId: 'thread-1'
    });
    ids[status] = r.id;
  }
  const foreign = store.put('releases', {
    repoId: 'repo-1',
    sha: 'sha-foreign-0000000000000000',
    status: 'building',
    workspaceSessionId: 'thread-2'
  });

  const { targets, hasExplicit } = resolveWatchTargets(scope, {});
  assert.equal(hasExplicit, false);
  assert.deepEqual(targets.releaseIds, [ids.building]);
  assert.ok(!targets.releaseIds.includes(ids.superseded), 'superseded releases are settled and must not be polled');
  assert.ok(!targets.releaseIds.includes(foreign.id), 'releases from other threads are not owned by this scope');
});

test('evaluateTargets reports superseded releases as settled and building as pending', () => {
  const sup = store.put('releases', {
    repoId: 'repo-1',
    sha: 'aaaa1111bbbb2222cccc3333dddd4444',
    status: 'superseded',
    workspaceSessionId: 'thread-1'
  });
  const building = store.put('releases', {
    repoId: 'repo-1',
    sha: 'eeee5555ffff6666aaaa7777bbbb8888',
    status: 'building',
    workspaceSessionId: 'thread-1'
  });

  const res = evaluateTargets(
    { jobIds: [], pipelineIds: [], workflowIds: [], subagentSessionIds: [], actionIds: [], releaseIds: [sup.id, building.id] },
    { scopeKind: 'workspace', allowAdminTargets: true, waitMode: 'all' }
  );
  const supItem = res.items.find((i) => i.targetType === 'release' && i.id === sup.id)!;
  const buildingItem = res.items.find((i) => i.targetType === 'release' && i.id === building.id)!;
  assert.ok(supItem, 'superseded release item must be reported');
  assert.equal(supItem.settled, true);
  assert.equal(buildingItem.settled, false);
  assert.equal(res.allDone, false);
  assert.equal(res.satisfied, false);
  assert.equal(res.settledCount, 1);
  assert.equal(res.pendingCount, 1);
});
