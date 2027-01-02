import type { FastifyInstance } from 'fastify';
import { admin, audit, redact } from '../store.js';
import {
  checkForUpdates,
  dismissUpdateSchema,
  dismissUpdateTag,
  getUpdateStatus,
  prepareUpdate,
  prepareUpdateSchema,
  saveUpdateSettings,
  updateSettingsInputSchema
} from '../updates.js';
import type { AppContext } from './context.js';

export function registerUpdateRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/updates/status', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const status = await getUpdateStatus();
    if (!admin(ctx.user(req))) {
      return {
        available: status.updateAvailable,
        tag: status.updateAvailable ? (status.latest?.tag ?? null) : null
      };
    }
    return redact(status);
  });

  app.post('/api/updates/check', async (req, reply) => {
    ctx.needAdmin(req);
    reply.header('Cache-Control', 'no-store');
    const status = await checkForUpdates({ force: true });
    audit(ctx.user(req).id, 'updates.check', status.settings.repo);
    return redact(status);
  });

  app.post('/api/updates/prepare', async (req, reply) => {
    ctx.needAdmin(req);
    reply.header('Cache-Control', 'no-store');
    const body = req.body ? ctx.body(req, prepareUpdateSchema) : {};
    const release = await prepareUpdate(ctx.user(req).id, body);
    return redact({ release });
  });

  app.put('/api/updates/settings', async (req, reply) => {
    ctx.needAdmin(req);
    reply.header('Cache-Control', 'no-store');
    const body = ctx.body(req, updateSettingsInputSchema);
    saveUpdateSettings(body, ctx.user(req).id);
    const status = await getUpdateStatus();
    return redact(status);
  });

  app.post('/api/updates/dismiss', async (req, reply) => {
    ctx.needAdmin(req);
    reply.header('Cache-Control', 'no-store');
    const body = ctx.body(req, dismissUpdateSchema);
    const dismissedTags = dismissUpdateTag(body.tag, ctx.user(req).id);
    return { ok: true, dismissedTags };
  });
}
