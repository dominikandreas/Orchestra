import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';

// Approved decision 1: the owner lock (not the socket file) is the authority.
// With a live lock holder and no usable owner IPC, every CLI mutation/read
// must fail closed and write nothing. With the lock free, direct mode works
// even when a stale socket file is left behind.

const { root, dataDir } = await createTempRoot('relay-cli-lock-');
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const cliPath = join(repoRoot, 'src/server/cli.ts');

const store = await import('../src/server/store.js');
const lockMod = await import('../src/server/owner-lock.js');
const clientMod = await import('../src/server/owner-client.js');

const env = () => ({ ...process.env, RELAY_DATA_DIR: dataDir, ORCHESTRA_DATA_DIR: dataDir });

function runCli(...args: string[]): { ok: boolean; output: string } {
  try {
    const out = execFileSync(process.execPath, ['--import', 'tsx', cliPath, ...args], {
      encoding: 'utf8',
      env: env(),
      cwd: repoRoot,
    });
    return { ok: true, output: String(out) };
  } catch (err: any) {
    const stdout = String(err.stdout ?? '');
    const stderr = String(err.stderr ?? '');
    return { ok: false, output: stdout + stderr };
  }
}

let holder: { release(): void } | null = null;

before(async () => {
  // Baseline records the CLI must not touch while locked.
  const owner = store.put('users', { name: 'CLI Owner', role: 'owner' });
  store.put('devices', { id: 'cli-victim-device', userId: owner.id, name: 'victim' });
});

after(async () => {
  try { holder?.release(); } catch {}
  try { store.db.close(); } catch {}
  await cleanupTempRoot(root, null);
});

test('CLI fails closed for invite/recover/users/revoke while the owner lock is held', () => {
  holder = lockMod.tryAcquireOwnerLock(dataDir, 'test-holder');
  assert.ok(holder, 'test holds the owner lock');
  // No usable IPC in this directory: no socket, no token.
  try { unlinkSync(clientMod.ownerSocketPath(dataDir)); } catch {}
  assert.ok(!existsSync(clientMod.ownerSocketPath(dataDir)), 'no owner socket in this directory');

  const invitesBefore = store.all('invites').length;
  const usersBefore = store.all('users').length;
  const victimBefore = store.get('devices', 'cli-victim-device');
  assert.ok(victimBefore, 'victim device exists before the attempt');

  for (const args of [['invite'], ['recover'], ['users'], ['revoke', 'cli-victim-device']]) {
    const res = runCli(...args);
    assert.equal(res.ok, false, `cli ${args.join(' ')} must exit non-zero while locked`);
    assert.match(res.output, /running|refusing direct|unreachable/i, `cli ${args.join(' ')} must explain the refusal`);
  }

  assert.equal(store.all('invites').length, invitesBefore, 'no invite may be issued while locked');
  assert.equal(store.all('users').length, usersBefore, 'no user may be created while locked');
  assert.ok(store.get('devices', 'cli-victim-device'), 'locked CLI revoke must not delete the device');

  holder!.release();
  holder = null;
});

test('CLI direct mode works once the lock is free, even with a stale socket file', () => {
  // Simulate a crashed owner that left its socket file behind: the lock is
  // free, so direct mode is allowed (the lock, not the socket, decides).
  writeFileSync(clientMod.ownerSocketPath(dataDir), 'stale-socket', { mode: 0o600 });
  const users = runCli('users');
  assert.equal(users.ok, true, `cli users must succeed with a stale socket when the lock is free: ${users.output}`);
  try { unlinkSync(clientMod.ownerSocketPath(dataDir)); } catch {}

  const revoke = runCli('revoke', 'cli-victim-device');
  assert.equal(revoke.ok, true, `cli revoke must succeed when the lock is free: ${revoke.output}`);
  assert.equal(store.get('devices', 'cli-victim-device'), undefined, 'free CLI revoke deletes the device');
});
