import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  cleanupStoppedConsoles,
  configureConsole,
  consoleDiff,
  createChangeFromConsole,
  removeConsole,
  restartConsole,
  startConsole,
  stopConsole,
  structuredConsoleDiff,
  structuredConsoleFileDiff
} from '../consoles.js';
import { consolePreviewLink } from '../deployments.js';
import { httpError } from '../http-error.js';
import { audit, all, canOperate, get } from '../store.js';
import { issueTerminalTicket } from '../terminal.js';
import { id, optId, str, type AppContext } from './context.js';

export function registerConsoleRoutes(app: FastifyInstance, ctx: AppContext): void {
  const getConsoleEntity = (req: any, consoleId: string) => {
    const c = get('consoles', consoleId);
    if (!c) throw httpError(404, 'Console not found');
    const projectId = c.projectId;
    if (!projectId || !get('projects', projectId) || !canOperate(ctx.user(req), projectId)) {
      throw httpError(403, 'Project access denied');
    }
    return c;
  };

  app.get('/api/consoles', (req: any) => {
    const u = ctx.user(req);
    if (u.role === 'viewer') {
      throw httpError(403, 'Project access denied');
    }
    const q = z
      .object({
        projectId: str.optional(),
        repoId: str.optional(),
        changeId: str.optional()
      })
      .parse(req.query || {});
    if (q.projectId) ctx.entity(req, 'projects', q.projectId, true);
    if (q.repoId) ctx.entity(req, 'repos', q.repoId, true);
    if (q.changeId) ctx.entity(req, 'changes', q.changeId, true);

    const consoles = all('consoles')
      .filter((c) => {
        if (!c.projectId || !get('projects', c.projectId) || !canOperate(u, c.projectId)) return false;
        if (q.projectId && c.projectId !== q.projectId) return false;
        if (q.repoId && c.repoId !== q.repoId) return false;
        if (q.changeId && c.changeId !== q.changeId) return false;
        return true;
      })
      .sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')) || a.id.localeCompare(b.id));
    return { consoles };
  });

  app.get('/api/consoles/:id', (req: any) => {
    return getConsoleEntity(req, req.params.id);
  });

  app.post('/api/consoles', async (req: any) => {
    const b = ctx.body(
      req,
      z.object({
        repoId: id,
        changeId: optId,
        jobId: optId,
        branch: str.optional(),
        sha: z.string().trim().regex(/^[0-9a-f]{40,64}$/i).optional(),
        customName: z.string().trim().max(200).nullable().optional(),
        previewSubdomain: z.string().max(200).nullable().optional(),
        publishPort: z.number().int().min(1).max(65535).nullable().optional(),
        networkMode: z.enum(['bridge', 'none']).default('bridge'),
        lifetimeMinutes: z.number().int().min(0).max(525600).default(60)
      })
    );
    const repo = ctx.entity(req, 'repos', b.repoId, true);
    const change = b.changeId ? ctx.entity(req, 'changes', b.changeId, true) : undefined;
    if (change && change.repoId !== repo.id) {
      throw httpError(400, 'Change belongs to another repository');
    }
    const job = b.jobId ? ctx.entity(req, 'jobs', b.jobId, true) : undefined;
    if (job && job.repoId !== repo.id) {
      throw httpError(400, 'Job belongs to another repository');
    }
    const consoleRow = await startConsole({
      repo,
      user: ctx.user(req),
      change,
      job,
      branch: b.branch,
      sha: b.sha,
      customName: b.customName,
      previewSubdomain: b.previewSubdomain,
      dashboardHost: req.headers.host,
      publishPort: b.publishPort,
      networkMode: b.networkMode,
      lifetimeMinutes: b.lifetimeMinutes
    });
    audit(ctx.user(req).id, 'console.create', consoleRow.id);
    return { ok: true, console: consoleRow };
  });

  app.patch('/api/consoles/:id', (req: any) => {
    getConsoleEntity(req, req.params.id);
    const b = ctx.body(
      req,
      z.object({
        customName: z.string().max(200).nullable().optional(),
        previewSubdomain: z.string().max(200).nullable().optional(),
        lifetimeMinutes: z.number().int().min(0).max(525600).optional()
      })
    );
    return configureConsole(req.params.id, b, { dashboardHost: req.headers.host });
  });

  app.post('/api/consoles/:id/stop', async (req: any) => {
    getConsoleEntity(req, req.params.id);
    return stopConsole(req.params.id);
  });

  app.post('/api/consoles/:id/restart', async (req: any) => {
    getConsoleEntity(req, req.params.id);
    const consoleRow = await restartConsole(req.params.id);
    return { ok: true, console: consoleRow };
  });

  app.delete('/api/consoles/:id', async (req: any) => {
    getConsoleEntity(req, req.params.id);
    return removeConsole(req.params.id);
  });

  app.post('/api/consoles/cleanup', async (req: any) => {
    const b = req.body
      ? ctx.body(req, z.object({ projectId: id.or(z.literal('all')).optional() }))
      : {};
    if (b.projectId && b.projectId !== 'all') {
      ctx.entity(req, 'projects', b.projectId, true);
    } else {
      ctx.needAdmin(req);
    }
    const result = await cleanupStoppedConsoles(b.projectId === 'all' ? undefined : b.projectId);
    audit(ctx.user(req).id, 'console.cleanup', b.projectId || 'all');
    return result;
  });

  app.post('/api/consoles/:id/terminal-ticket', (req: any) => {
    const c = getConsoleEntity(req, req.params.id);
    if (c.status !== 'running' || !c.name) {
      throw httpError(400, 'Console is not running');
    }
    const issued = issueTerminalTicket({
      targetKind: 'console',
      targetId: c.id,
      userId: ctx.user(req).id,
      deviceId: req.device.id
    });
    return {
      ticket: issued.ticket,
      expiresAt: issued.expiresAt,
      wsPath: `/api/consoles/${c.id}/terminal`
    };
  });

  app.post('/api/consoles/:id/preview-link', (req: any) => {
    const c = getConsoleEntity(req, req.params.id);
    if (c.status !== 'running') {
      throw httpError(400, 'Console is not running');
    }
    if (typeof c.port !== 'number' || c.port <= 0) {
      throw httpError(400, 'Console does not have an exposed preview port');
    }
    return { url: consolePreviewLink(c, ctx.user(req).id, req.headers.host) };
  });

  app.get('/api/consoles/:id/diff', async (req: any) => {
    const c = getConsoleEntity(req, req.params.id);
    return consoleDiff(c);
  });

  app.get('/api/consoles/:id/files', async (req: any) => {
    const c = getConsoleEntity(req, req.params.id);
    const q = z
      .object({
        includeHidden: z.enum(['true', 'false']).optional(),
        offset: z.coerce.number().int().nonnegative().optional(),
        limit: z.coerce.number().int().min(1).max(500).optional()
      })
      .parse(req.query || {});
    return structuredConsoleDiff(c, {
      includeHidden: q.includeHidden === 'true',
      offset: q.offset,
      limit: q.limit
    });
  });

  app.get('/api/consoles/:id/file', async (req: any) => {
    const c = getConsoleEntity(req, req.params.id);
    const q = z
      .object({
        path: z.string().min(1),
        includeHidden: z.enum(['true', 'false']).optional()
      })
      .parse(req.query || {});
    return structuredConsoleFileDiff(c, q.path, {
      includeHidden: q.includeHidden === 'true'
    });
  });

  app.post('/api/consoles/:id/create-change', async (req: any) => {
    const c = getConsoleEntity(req, req.params.id);
    const b = req.body
      ? ctx.body(
          req,
          z.object({
            title: z.string().trim().min(1).max(200).optional(),
            target: str.optional()
          })
        )
      : {};
    return createChangeFromConsole(c.id, ctx.user(req), b);
  });
}
