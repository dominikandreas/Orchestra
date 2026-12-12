import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getDeploymentPreviewSettings, saveDeploymentPreviewSettings } from '../deployment-preview-settings.js';
import { MAX_PREVIEW_BASE_ORIGIN_LENGTH } from '../../shared/deployment-preview-settings.js';
import type { AppContext } from './context.js';

const deploymentPreviewSettingsSchema = z.strictObject({
  mode: z.enum(['origin', 'fixed']).optional(),
  baseOrigin: z.string().max(MAX_PREVIEW_BASE_ORIGIN_LENGTH).nullable()
});

export function registerSettingsRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/settings/deployment-previews', (req, reply) => {
    ctx.needAdmin(req);
    reply.header('Cache-Control', 'no-store');
    return getDeploymentPreviewSettings(req.headers.host);
  });
  app.put('/api/settings/deployment-previews', (req, reply) => {
    ctx.needAdmin(req);
    const { baseOrigin, mode } = ctx.body(req, deploymentPreviewSettingsSchema);
    reply.header('Cache-Control', 'no-store');
    return saveDeploymentPreviewSettings(baseOrigin, ctx.user(req).id, req.headers.host, mode);
  });
}
