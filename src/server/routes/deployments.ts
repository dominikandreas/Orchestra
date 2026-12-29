import {externalHead} from '../external-context.js';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  cleanupStoppedDeployments,
  configureDeployment,
  deploymentLink,
  launchDeploymentContainer,
  prepareDeploymentRestart,
  prepareDeploymentStart,
  removeDeployment,
  stopDeployment
} from '../deployments.js';
import {
  discardConnectionDraft, revokeConnectionApproval, externalConnectionDiff, refreshExternalOperation,
  cancelExternalOperation, rejectExternalOperation, retryExternalOperation,
  requestRollback, deleteExternalDeployment, updateExternalSettings,
  approveConnection,
  approveExternalOperation,
  externalAccess,
  externalDetail,
  listExternalOperations,
  externalOperationLog,
  externalVersionDetail,
  requestExternalOperation,
  saveConnectionDraft,
  setExternalPolicy
} from '../external.js';
import { connectionContract } from '../external-contract.js';
import { createExternalDeployment, reviseExternalDeployment } from '../external-onboarding.js';
import { command } from '../git.js';
import { openSseStream, makeEtag, sendNotModifiedIfMatch } from '../protocol.js';
import { eventBus, audit, canOperate, canProject, get, redact, storeRevision } from '../store.js';
import { httpError } from '../http-error.js';
import { issueTerminalTicket } from '../terminal.js';
import { id, str, type AppContext } from './context.js';

export function registerDeploymentRoutes(app: FastifyInstance, ctx: AppContext): void {
  const getDeploymentEntity = (req: any, deployId: string, write = false) => {
    const p = get('deployments', deployId);
    if (!p) throw httpError(404, 'Deployment not found');
    const projectId = p.projectId;
    if (!(write ? canOperate(ctx.user(req), projectId) : canProject(ctx.user(req), projectId))) {
      throw httpError(403, 'Project access denied');
    }
    return p;
  };

  const handleStartDeployment = async (req: any) => {
    const b = ctx.body(
      req,
      z.object({
        repoId: id,
        jobId: id.optional(),
        branch: str.optional(),
        publicAccess: z.boolean().optional(),
        lifetimeMinutes: z.number().int().min(0).max(525600).optional(),
        customName: str.optional(),
        previewSubdomain: z.string().max(200).nullable().optional()
      })
    );
    const r = ctx.entity(req, 'repos', b.repoId, true);
    const j = b.jobId ? ctx.entity(req, 'jobs', b.jobId, true) : undefined;
    if (j && j.repoId !== r.id) throw Error('Job belongs to another repository');
    const prepared = await prepareDeploymentStart(r, j, ctx.user(req).id, {
      branch: b.branch,
      publicAccess: b.publicAccess,
      lifetimeMinutes: b.lifetimeMinutes,
      customName: b.customName,
      previewSubdomain: b.previewSubdomain,
      dashboardHost: req.headers.host
    });
    audit(ctx.user(req).id, 'deployment.start', prepared.deployment.id);
    void launchDeploymentContainer(prepared.deployment, r, j, prepared.image, prepared.containerPort).catch(() => {});
    return { ok: true, deployment: prepared.deployment };
  };
  app.post('/api/deployments', handleStartDeployment);
  app.post('/api/previews', handleStartDeployment);

  const handleDeploymentLink = (req: any, reply: FastifyReply) => {
    const p = getDeploymentEntity(req, req.params.id);
    if (p.status !== 'running') throw Error('Deployment is not running');
    reply.header('Cache-Control', 'no-store');
    return { url: deploymentLink(p, ctx.user(req).id, req.headers.host) };
  };
  app.post('/api/deployments/:id/link', handleDeploymentLink);
  app.post('/api/previews/:id/link', (req: any, reply) => {
    const p = getDeploymentEntity(req, req.params.id);
    if (p.status !== 'running') throw Error('Preview is not running');
    reply.header('Cache-Control', 'no-store');
    return { url: deploymentLink(p, ctx.user(req).id, req.headers.host) };
  });

  const handleDeploymentLogs = async (req: any) => {
    const p = getDeploymentEntity(req, req.params.id);
    if (!p.name) return { log: redact(p.error || 'Container has not started yet.') };
    return { log: redact(await command('docker', ['logs', '--tail', '100', p.name]).catch(String)) };
  };
  app.get('/api/deployments/:id/logs', handleDeploymentLogs);
  app.get('/api/previews/:id/logs', handleDeploymentLogs);

  const handleDeploymentStop = (req: any) => {
    getDeploymentEntity(req, req.params.id, true);
    return stopDeployment(req.params.id);
  };
  app.post('/api/deployments/:id/stop', handleDeploymentStop);
  app.post('/api/previews/:id/stop', handleDeploymentStop);

  const handleDeploymentRestart = async (req: any) => {
    getDeploymentEntity(req, req.params.id, true);
    const body = ctx.body(req, z.object({ publicAccess: z.boolean().optional() }).optional());
    const prepared = await prepareDeploymentRestart(req.params.id, {
      publicAccess: body?.publicAccess,
      actorId: ctx.user(req).id
    });
    void launchDeploymentContainer(prepared.deployment, prepared.repo, prepared.job, prepared.image, prepared.containerPort).catch(() => {});
    return { ok: true, deployment: prepared.deployment };
  };
  app.post('/api/deployments/:id/restart', handleDeploymentRestart);
  app.post('/api/previews/:id/restart', handleDeploymentRestart);

  const handleDeploymentConfigure = async (req: any) => {
    getDeploymentEntity(req, req.params.id, true);
    const b = ctx.body(
      req,
      z.object({
        branch: str.optional(),
        publicAccess: z.boolean().optional(),
        lifetimeMinutes: z.number().int().min(0).max(525600).optional(),
        customName: z.string().max(200).nullable().optional(),
        previewSubdomain: z.string().max(200).nullable().optional()
      })
    );
    return configureDeployment(req.params.id, b, { dashboardHost: req.headers.host, actorId: ctx.user(req).id });
  };
  app.patch('/api/deployments/:id', handleDeploymentConfigure);
  app.patch('/api/previews/:id', handleDeploymentConfigure);

  const handleDeploymentRemove = async (req: any) => {
    getDeploymentEntity(req, req.params.id, true);
    return removeDeployment(req.params.id);
  };
  app.delete('/api/deployments/:id', handleDeploymentRemove);
  app.delete('/api/previews/:id', handleDeploymentRemove);

  const handleDeploymentCleanup = async (req: any) => {
    const b = ctx.body(req, z.object({ projectId: id.or(z.literal('all')).optional() }).default({}));
    if (b.projectId && b.projectId !== 'all') {
      ctx.entity(req, 'projects', b.projectId, true);
    } else {
      ctx.needAdmin(req);
    }
    const result = await cleanupStoppedDeployments(b.projectId === 'all' ? undefined : b.projectId);
    audit(ctx.user(req).id, 'deployment.cleanup', b.projectId || 'all');
    return result;
  };
  app.post('/api/deployments/cleanup', handleDeploymentCleanup);
  app.post('/api/previews/cleanup', handleDeploymentCleanup);

  const handleDeploymentTerminalTicket = (req: any) => {
    const p = getDeploymentEntity(req, req.params.id, true);
    if (p.status !== 'running' || !p.name) {
      throw httpError(400, 'Deployment is not running');
    }
    const issued = issueTerminalTicket({
      targetKind: 'deployment',
      targetId: p.id,
      userId: ctx.user(req).id,
      deviceId: req.device.id
    });
    const prefix = req.url?.startsWith('/api/previews/') ? 'previews' : 'deployments';
    return {
      ticket: issued.ticket,
      expiresAt: issued.expiresAt,
      wsPath: `/api/${prefix}/${p.id}/terminal`
    };
  };
  app.post('/api/deployments/:id/terminal-ticket', handleDeploymentTerminalTicket);
  app.post('/api/previews/:id/terminal-ticket', handleDeploymentTerminalTicket);

  // External host integrations are deliberately separate from app releases and previews.
  app.post('/api/external-deployments', (req) => {
    ctx.needAdmin(req);
    const b = ctx.body(req, z.object({ repoId: id, name: str, prompt: str }));
    const r = ctx.entity(req, 'repos', b.repoId, true);
    return createExternalDeployment(r.id, b.name, b.prompt, ctx.user(req));
  });

  app.get('/api/external-deployments/contract', () => ({ contract: connectionContract }));

  app.get('/api/external-deployments/:id', async (req: any, reply) => {
    const summary = req.query?.view !== 'full';
    const operationId = typeof req.query?.operationId === 'string' ? req.query.operationId : undefined;
    const d = externalAccess(ctx.user(req), req.params.id);
    const headSha = await externalHead(get('repos', d.repoId));
    externalAccess(ctx.user(req), req.params.id);
    const etag = makeEtag(
      'external',
      req.params.id,
      operationId || '',
      summary ? 'summary' : 'full',
      storeRevision(),
      d.updated,
      headSha,
      d.pendingConnectionId,
      d.revisionStatus
    );
    if (sendNotModifiedIfMatch(req, reply, etag)) return;
    return externalDetail(ctx.user(req), req.params.id, { summary, operationId });
  });

  app.get('/api/external-deployments/:id/versions/:versionId', (req: any, reply) => {
    const v = externalVersionDetail(ctx.user(req), req.params.id, req.params.versionId);
    if (sendNotModifiedIfMatch(req, reply, makeEtag('ext-ver', v.id, v.updated))) return;
    return v;
  });

  app.get('/api/external-operations', async (req, reply) => {
    const query = z.object({
      status: z.string().min(1).optional(),
      workspaceSessionId: z.string().min(1).optional(),
      limit: z.coerce.number().int().min(1).max(200).optional()
    }).parse(req.query);
    reply.header('Cache-Control', 'private, no-cache');
    return { operations: await listExternalOperations(ctx.user(req), query) };
  });

  app.get('/api/external-operations/:id/log', (req: any, reply) => {
    const op = externalOperationLog(ctx.user(req), req.params.id);
    const safeOp = redact(op);
    reply.header('Cache-Control', 'private, no-cache');
    if (sendNotModifiedIfMatch(req, reply, makeEtag('ext-op-log', safeOp))) return;
    return safeOp;
  });

  app.post('/api/external-deployments/:id/revise', (req: any) => {
    const b = ctx.body(req, z.object({ prompt: str }));
    return reviseExternalDeployment(req.params.id, b.prompt, ctx.user(req));
  });

  app.get('/api/external-deployments/:id/diff', (req: any) =>
    externalConnectionDiff(ctx.user(req), req.params.id, req.query)
  );
  app.post('/api/external-deployments/:id/draft/discard', (req: any) =>
    discardConnectionDraft(req.params.id, ctx.user(req))
  );
  app.post('/api/external-deployments/:id/revoke', (req: any) => revokeConnectionApproval(req.params.id, ctx.user(req)));
  app.post('/api/external-operations/:id/refresh', (req: any) =>
    refreshExternalOperation(req.params.id, ctx.user(req), req.body)
  );
  app.post('/api/external-deployments/:id/draft', (req: any) => saveConnectionDraft(req.params.id, req.body, ctx.user(req)));

  app.post('/api/external-deployments/:id/approve', (req: any) => {
    const b = ctx.body(req, z.object({ digest: z.string().regex(/^[0-9a-f]{64}$/) }));
    return approveConnection(req.params.id, b.digest, ctx.user(req));
  });

  app.patch('/api/external-deployments/:id/policy', (req: any) => {
    const b = ctx.body(req, z.object({ policy: z.enum(['manual', 'yolo']) }));
    return setExternalPolicy(req.params.id, b.policy, ctx.user(req));
  });

  app.post('/api/external-deployments/:id/operations', (req: any) => {
    const b = ctx.body(
      req,
      z.object({
        operation: z.enum(['status', 'logs', 'inspect', 'deploy']),
        revision: z.string().regex(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/).optional(),
        timeoutSeconds: z.number().int().min(30).max(7200).optional(),
        lines: z.number().int().min(1).max(500).default(100)
      })
    );
    return requestExternalOperation(req.params.id, b, ctx.user(req));
  });

  app.post('/api/external-operations/:id/approve', (req: any) => {
    const b = ctx.body(req, z.object({ digest: z.string().regex(/^[0-9a-f]{64}$/), revision: z.string().regex(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/) }));
    return approveExternalOperation(req.params.id, b.digest, b.revision, ctx.user(req));
  });
  app.patch('/api/external-deployments/:id/settings', (req: any) => updateExternalSettings(req.params.id, req.body, ctx.user(req)));
  app.delete('/api/external-deployments/:id', (req: any) => deleteExternalDeployment(req.params.id, ctx.user(req)));
  app.post('/api/external-deployments/:id/rollback', (req: any) => requestRollback(req.params.id, ctx.user(req), req.body));
  app.post('/api/external-operations/:id/retry', (req: any) => retryExternalOperation(req.params.id, ctx.user(req), req.body));
  app.post('/api/external-operations/:id/cancel', (req: any) => cancelExternalOperation(req.params.id, ctx.user(req)));
  app.post('/api/external-operations/:id/reject', (req: any) => rejectExternalOperation(req.params.id, ctx.user(req), req.body?.reason));
  app.get('/api/external-operations/:id/stream', (req: any, reply) => {
    const user = ctx.user(req);
    const snapshot = externalOperationLog(user, req.params.id);
    const channel = `external-op:${snapshot.id}`;
    const authorized = () => {
      const device = get('devices', req.device.id);
      if (device?.userId !== user.id || !get('externalOperations', snapshot.id)) return false;
      try { externalAccess(user, snapshot.deploymentId); return true; } catch { return false; }
    };
    const onEvent = (event: {type: string}) => {
      if (!authorized()) return sse.close();
      sse.send(event, event.type);
    };
    const sse = openSseStream(reply, 15000, () => { eventBus.off(channel, onEvent); }, authorized, 1000);
    eventBus.on(channel, onEvent);
    if (!authorized()) return sse.close();
    sse.send(redact(snapshot), 'snapshot');
  });
}
