import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { admin, all, audit, del, get, GLOBAL_WORKSPACE_PROJECT_ID, issueInvite, put, transaction } from '../store.js';
import { httpError } from '../http-error.js';
import { id, type AppContext } from './context.js';

export function registerAccessRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/access', (req) => {
    const u = ctx.user(req);
    return {
      users: admin(u) ? all('users') : [u],
      devices: all('devices').filter((d) => admin(u) || d.userId === u.id).map(({ hash, ...d }) => d),
      invites: admin(u) ? all('invites').map(({ hash, ...i }) => i) : []
    };
  });

  app.post('/api/invites', (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const b = ctx.body(req, z.object({ userId: id.optional(), role: z.enum(['admin', 'operator', 'viewer']).default('viewer'), projects: z.array(id).default([]) }));
    const base = ctx.base(req);
    // The actor, device and target role must be checked under the same write
    // lock as issuance, so another process cannot promote the target between
    // the owner check and creation of the credential.
    return transaction(() => {
      const actor = get('users', ctx.user(req).id);
      const device = get('devices', (req as any).device.id);
      if (!actor || actor.disabled || !device || device.userId !== actor.id) throw httpError(403, 'Account unavailable');
      if ((!b.userId || b.userId !== actor.id) && !admin(actor)) throw httpError(403, 'Administrator access required');
      let inv;
      if (b.userId) {
        const target = get('users', b.userId);
        if (!target) throw httpError(404, 'User not found');
        if (target.role === 'owner' && actor.role !== 'owner') throw httpError(403, 'Only an owner can manage owners');
        if (target.disabled) throw Object.assign(Error('Cannot issue an invite for a disabled user'), { statusCode: 400 });
        inv = issueInvite(b.userId, target.role, target.projects || []);
      } else {
        for (const p of b.projects) {
          if (p === GLOBAL_WORKSPACE_PROJECT_ID) throw httpError(400, 'Project not found');
          if (!get('projects', p)) throw httpError(404, 'Project not found');
        }
        inv = issueInvite(undefined, b.role, b.projects);
      }
      audit(actor.id, 'invite.create', inv.id);
      return { url: `${base}/onboarding#${inv.token}`, id: inv.id };
    });
  });

  app.delete('/api/invites/:id', (req: any) => {
    ctx.needAdmin(req);
    const inv = get('invites', req.params.id);
    if (!inv) throw httpError(404, 'Invite not found');
    del('invites', inv.id);
    audit(ctx.user(req).id, 'invite.delete', inv.id);
    return { ok: true };
  });

  app.delete('/api/devices/:id', (req: any) => {
    const d = get('devices', req.params.id);
    if (!d) throw httpError(404, 'Device not found');
    if (d.userId !== ctx.user(req).id) ctx.needAdmin(req);
    if (get('users', d.userId)?.role === 'owner' && ctx.user(req).role !== 'owner') throw httpError(403, 'Only an owner can manage owners');
    del('devices', d.id);
    audit(ctx.user(req).id, 'device.delete', d.id);
    return { ok: true };
  });

  app.patch('/api/users/:id', (req: any) => {
    ctx.needAdmin(req);
    const b = ctx.body(req, z.object({ role: z.enum(['owner', 'admin', 'operator', 'viewer']).optional(), projects: z.array(id).optional(), disabled: z.boolean().optional() }));
    const target = get('users', req.params.id);
    if (!target) throw httpError(404, 'User not found');
    if ((target.role === 'owner' || b.role === 'owner') && ctx.user(req).role !== 'owner') {
      throw httpError(403, 'Only an owner can manage owners');
    }
    if (
      target.role === 'owner' &&
      (b.disabled || (b.role && b.role !== 'owner')) &&
      all('users').filter((u) => u.role === 'owner' && !u.disabled).length === 1
    ) {
      throw Object.assign(Error('Keep at least one active owner'), { statusCode: 400 });
    }
    if (b.projects !== undefined) {
      for (const p of b.projects) {
        if (p === GLOBAL_WORKSPACE_PROJECT_ID) throw httpError(400, 'Project not found'); if (!get('projects', p)) throw httpError(404, 'Project not found');
      }
    }
    const updated = put('users', { id: target.id, ...b });
    audit(ctx.user(req).id, 'user.update', target.id);
    return updated;
  });
}
