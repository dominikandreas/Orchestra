import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getMaintenanceState, maintenancePolicySchema, runMaintenance, saveMaintenancePolicy } from '../maintenance.js';
import { makeEtag, sendNotModifiedIfMatch } from '../protocol.js';
import { activateDeployment, prepareDeployment, prepareMainRelease, registerSelf, restartApp, rollbackDeployment, selfReleaseLog, selfStatus } from '../self.js';
import { configureSelfAutomation, retrySelfAutomation, selfAutomationState } from '../self-automation.js';
import { audit, redact } from '../store.js';
import { id, type AppContext } from './context.js';

export function registerSelfRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/self/automation', (req) => {
    ctx.needAdmin(req);
    return selfAutomationState();
  });

  app.put('/api/self/automation', (req) => {
    ctx.needAdmin(req);
    const b = ctx.body(req, z.object({ enabled: z.boolean() }));
    return configureSelfAutomation(b.enabled, ctx.user(req).id);
  });

  app.post('/api/self/automation/:id/retry', (req: any) => {
    ctx.needAdmin(req);
    return retrySelfAutomation(req.params.id, ctx.user(req).id);
  });

  app.get('/api/self', async (req: any, reply) => {
    ctx.needAdmin(req);
    const summary = req.query?.view === 'summary';
    const result = await selfStatus({ summary });
    if (sendNotModifiedIfMatch(req, reply, makeEtag('self', summary ? 'summary' : 'full', result))) return;
    return redact(result);
  });

  app.get('/api/self/releases/:id/log', (req: any, reply) => {
    ctx.needAdmin(req);
    const result = selfReleaseLog(req.params.id);
    const safeResult = redact(result);
    reply.header('Cache-Control', 'private, no-cache');
    if (sendNotModifiedIfMatch(req, reply, makeEtag('self-log', safeResult))) return;
    return safeResult;
  });

  app.post('/api/self/register', async (req) => {
    ctx.needAdmin(req);
    return registerSelf();
  });

  app.post('/api/self/build-revision', async (req) => {
    ctx.needAdmin(req);
    const b = ctx.body(req, z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/) }));
    return prepareMainRelease(b.sha, ctx.user(req).id);
  });

  app.post('/api/self/build', async (req) => {
    ctx.needAdmin(req);
    const b = ctx.body(req, z.object({ changeId: id }));
    return prepareDeployment(b.changeId, ctx.user(req).id);
  });

  app.post('/api/self/activate', async (req) => {
    ctx.needAdmin(req);
    const b = ctx.body(req, z.object({ id }));
    return activateDeployment(b.id, ctx.user(req).id);
  });

  app.post('/api/self/rollback', async (req) => {
    ctx.needAdmin(req);
    return rollbackDeployment(ctx.user(req).id);
  });

  app.post('/api/self/restart', async (req) => {
    ctx.needAdmin(req);
    return restartApp(ctx.user(req).id);
  });

  app.get('/api/self/maintenance', async (req) => {
    ctx.needAdmin(req);
    return getMaintenanceState();
  });

  app.put('/api/self/maintenance', async (req) => {
    ctx.needAdmin(req);
    const b = ctx.body(req, maintenancePolicySchema);
    saveMaintenancePolicy(b, ctx.user(req).id);
    return getMaintenanceState();
  });

  app.post('/api/self/maintenance/run', async (req) => {
    ctx.needAdmin(req);
    const b = req.body ? ctx.body(req, z.object({ dryRun: z.boolean().optional(), forceVacuum: z.boolean().optional() })) : {};
    const lastRun = await runMaintenance({ reason: 'manual', dryRun: b.dryRun, forceVacuum: b.forceVacuum });
    const state = await getMaintenanceState();
    audit(ctx.user(req).id, 'maintenance.run', b.dryRun ? 'dry-run' : 'manual');
    return { ...state, lastRun };
  });
}
