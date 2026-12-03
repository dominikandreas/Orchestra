/**
 * Orchestra CLI. When an owner server is running for the data directory,
 * mutations go through the authenticated local owner IPC (approved decision 1)
 * and fail closed if the owner cannot be reached. Only when no owner holds the
 * directory lock may the CLI open SQLite directly. Reads prefer IPC too.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveDataDir } from './data-dir.js';
import { ownerSocketPath } from './owner-client.js';
import { CLI_TOKEN_FILE } from './owner-ipc.js';

const [action, arg] = process.argv.slice(2);
const base = process.env.RELAY_BASE_URL || 'http://localhost:4310';

async function viaOwner<T>(op: string, args: unknown): Promise<T | undefined> {
  try {
    const dir = resolveDataDir();
    const socket = ownerSocketPath(dir);
    const tokenPath = join(dir, CLI_TOKEN_FILE);
    if (!existsSync(socket) || !existsSync(tokenPath)) return undefined;
    const token = readFileSync(tokenPath, 'utf8').trim();
    if (!token) return undefined;
    const { ownerCall } = await import('./owner-client.js');
    return await ownerCall<T>(socket, { kind: 'cli', token }, op, args, 8000);
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  if (action === 'invite' || action === 'recover' || action === 'revoke') {
    // Prefer the owner path so revocation/invites commit in the same process
    // that closes SSE streams and publishes change notifications.
    if (action === 'invite') {
      const users = await viaOwner<Array<{ id: string; name: string }>>('listUsers', {});
      if (users) {
        const u = arg ? users.find((u) => u.id === arg || u.name === arg) : undefined;
        if (arg && !u) throw Error('User not found');
        const inv = await viaOwner<{ id: string; token: string }>('invite', { userId: u?.id });
        if (!inv) throw Error('Owner unavailable');
        console.log(`${base}/onboarding#${inv.token}`);
        return;
      }
    } else if (action === 'recover') {
      const inv = await viaOwner<{ id: string; token: string }>('recover', {});
      if (inv) {
        console.log(`${base}/onboarding#${inv.token}`);
        return;
      }
      // Fall through to direct mode only when no owner socket/token exists.
      if (existsSync(ownerSocketPath(resolveDataDir()))) throw Error('Owner is running but unreachable; refusing direct database write.');
    } else if (action === 'revoke' && arg) {
      const res = await viaOwner<{ ok: boolean }>('revokeDevice', { deviceId: arg });
      if (res) {
        console.log('Device revoked');
        return;
      }
      if (existsSync(ownerSocketPath(resolveDataDir()))) throw Error('Owner is running but unreachable; refusing direct database write.');
    }
  }
  if (action === 'users') {
    const users = await viaOwner<Array<{ id: string; name: string; role: string }>>('listUsers', {});
    if (users) {
      console.table(users);
      return;
    }
    if (existsSync(ownerSocketPath(resolveDataDir()))) throw Error('Owner is running but unreachable; refusing direct database read.');
  }
  // Direct mode: only valid when no owner holds the directory.
  const { all, issueInvite, del } = await import('./store.js');
  if (action === 'invite') { const u = arg ? all('users').find(u => u.id === arg || u.name === arg) : undefined; if (arg && !u) throw Error('User not found'); const inv = issueInvite(u?.id, 'viewer', []); console.log(`${base}/onboarding#${inv.token}`); }
  else if (action === 'recover') { const u = all('users').find(u => u.role === 'owner' && !u.disabled); const inv = issueInvite(u?.id, 'owner', []); console.log(`${base}/onboarding#${inv.token}`); }
  else if (action === 'users') console.table(all('users').map(({ id, name, role }) => ({ id, name, role })));
  else if (action === 'revoke' && arg) { del('devices', arg); console.log('Device revoked'); }
  else console.log('orchestra cli: invite [user ID/name] | recover | users | revoke <device ID>');
}

await main();
