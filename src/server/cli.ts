/**
 * Orchestra CLI (approved decision 1).
 *
 * The owner lock is the authority, not the presence of a socket file:
 *   1. Try the authenticated owner IPC first. A real error answer from a live
 *      owner (4xx, user not found, ...) is final and is never retried directly.
 *   2. If the owner is unreachable (no socket/token, connection error, timeout),
 *      take the exclusive owner lock BEFORE importing the store. If a live owner
 *      still holds the lock the CLI fails closed and touches nothing; if the
 *      lock is free (no owner, stale socket after a crash) it may write directly.
 *
 * This module must stay free of static store imports: importing the store opens
 * and migrates SQLite, which must never happen while an owner holds the data
 * directory.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveDataDir } from './data-dir.js';
import { CLI_TOKEN_FILE, OwnerRequestError, ownerCall, ownerSocketPath } from './owner-client.js';
import { describeOwner, tryAcquireOwnerLock } from './owner-lock.js';

const [action, arg] = process.argv.slice(2);
const base = process.env.ORCHESTRA_BASE_URL || process.env.RELAY_BASE_URL || 'http://localhost:4310';

type OwnerResult<T> = { reachable: true; value: T } | { reachable: false };

async function viaOwner<T>(op: string, args: unknown): Promise<OwnerResult<T>> {
  const dir = resolveDataDir();
  const socket = ownerSocketPath(dir);
  const tokenPath = join(dir, CLI_TOKEN_FILE);
  let token = '';
  try {
    if (!existsSync(socket) || !existsSync(tokenPath)) return { reachable: false };
    token = readFileSync(tokenPath, 'utf8').trim();
  } catch { return { reachable: false }; }
  if (!token) return { reachable: false };
  try {
    return { reachable: true, value: await ownerCall<T>(socket, { kind: 'cli', token }, op, args, 8000) };
  } catch (err) {
    // The owner answered: that is an authoritative refusal, not a reason to
    // fall back to a direct write.
    if (err instanceof OwnerRequestError) throw err;
    return { reachable: false };
  }
}

/** Exclusive owner lock held for the rest of the process; fails closed otherwise. */
function acquireDirectAccess(): void {
  const dir = resolveDataDir();
  const lock = tryAcquireOwnerLock(dir, 'cli');
  if (!lock) {
    throw Error(`Orchestra is running (${describeOwner(dir)}) but its owner IPC is unreachable; refusing direct database access. Fix the owner IPC or stop the server.`);
  }
  process.on('exit', () => lock.release());
}

async function main(): Promise<void> {
  if (action === 'invite') {
    const users = await viaOwner<Array<{ id: string; name: string }>>('listUsers', {});
    if (users.reachable) {
      const u = arg ? users.value.find((u) => u.id === arg || u.name === arg) : undefined;
      if (arg && !u) throw Error('User not found');
      const inv = await viaOwner<{ id: string; token: string }>('invite', { userId: u?.id });
      if (!inv.reachable) throw Error('Owner became unreachable during the request; refusing direct database write.');
      console.log(`${base}/onboarding#${inv.value.token}`);
      return;
    }
  } else if (action === 'recover') {
    const inv = await viaOwner<{ id: string; token: string }>('recover', {});
    if (inv.reachable) {
      console.log(`${base}/onboarding#${inv.value.token}`);
      return;
    }
  } else if (action === 'revoke' && arg) {
    const res = await viaOwner<{ ok: boolean }>('revokeDevice', { deviceId: arg });
    if (res.reachable) {
      console.log('Device revoked');
      return;
    }
  } else if (action === 'users') {
    const users = await viaOwner<Array<{ id: string; name: string; role: string }>>('listUsers', {});
    if (users.reachable) {
      console.table(users.value.map(({ id, name, role }) => ({ id, name, role })));
      return;
    }
  } else {
    console.log('orchestra cli: invite [user ID/name] | recover | users | revoke <device ID>');
    return;
  }
  // Direct mode: only valid when no live owner holds the directory lock. The
  // lock is taken before the store module is evaluated.
  acquireDirectAccess();
  const { all, issueInvite, del } = await import('./store.js');
  if (action === 'invite') { const u = arg ? all('users').find(u => u.id === arg || u.name === arg) : undefined; if (arg && !u) throw Error('User not found'); const inv = issueInvite(u?.id, 'viewer', []); console.log(`${base}/onboarding#${inv.token}`); }
  else if (action === 'recover') { const u = all('users').find(u => u.role === 'owner' && !u.disabled); const inv = issueInvite(u?.id, 'owner', []); console.log(`${base}/onboarding#${inv.token}`); }
  else if (action === 'users') console.table(all('users').map(({ id, name, role }) => ({ id, name, role })));
  else if (action === 'revoke' && arg) { del('devices', arg); console.log('Device revoked'); }
}

try {
  await main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
