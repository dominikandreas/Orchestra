import { GLOBAL_WORKSPACE_PROJECT_ID } from '../../shared/constants.js';
import type { Row } from './runtime.js';
import { get, put, del, all } from './records.js';
import { transaction } from './commit.js';
import { hash, token } from './key.js';

export const admin = (u: Row) => ['owner', 'admin'].includes(u.role);
// A stale membership (or an administrator role) does not make a deleted scope
// accessible. The global workspace is a deliberate virtual exception.
export const canProject = (u: Row, id: string) => id === GLOBAL_WORKSPACE_PROJECT_ID
 ? admin(u)
 : typeof id === 'string' && !!get('projects', id) && (admin(u) || (u.projects || []).includes(id));
export const canOperate = (u: Row, id: string) => canProject(u, id) && u.role !== 'viewer';
export function audit(actor: string, action: string, target: string) { put('audit', { actor, action, target }); }

export function issueInvite(userId?: string, role = 'viewer', projects: string[] = [], hours = 24) {
 return transaction(() => {
  const target = userId ? get('users', userId) : undefined;
  if (userId && (!target || target.disabled)) throw Object.assign(Error('Account unavailable'), { statusCode: 400 });
  const secret = token();
  const row = put('invites', { hash: hash(secret), userId, role: target ? target.role : role, projects, expires: Date.now() + hours * 3600000 });
  return { id: row.id, token: secret };
 });
}

export function redeemInvite(secret: string, name: string) {
 return transaction(() => {
  const invite = all('invites').find((i) => i.hash === hash(secret) && i.expires > Date.now());
  if (!invite) throw Object.assign(Error('This invite has expired or was already used.'), { statusCode: 400 });
  const user = invite.userId ? get('users', invite.userId) : put('users', { name, role: invite.role, projects: invite.projects });
  if (!user || user.disabled) throw Object.assign(Error('Account unavailable'), { statusCode: 400 });
  // An invite for an existing account must not acquire privileges granted after
  // issuance. In particular, an admin-issued invite must never become an
  // owner credential when its target is subsequently promoted. The enclosing
  // write transaction serializes this check with account changes.
  if (invite.userId && invite.role !== user.role) {
   throw Object.assign(Error('Account role changed; request a new invite'), { statusCode: 400 });
  }
  const raw = token();
  put('devices', { userId: user.id, name: 'Browser', hash: hash(raw) });
  del('invites', invite.id);
  return { token: raw, user };
 });
}
