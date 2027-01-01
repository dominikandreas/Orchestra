import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getChangePipeline } from '../change-pipeline.js';
import { deleteChangeCascade } from '../cleanup.js';
import { createChange, diffChange, mergeChange, refreshChange, revision } from '../git.js';
import { emitAutomation, maybeAutoMerge } from '../jobs.js';
import { makeEtag, sendNotModifiedIfMatch, summarizeCheck, summarizeComment, summarizePipeline } from '../protocol.js';
import { admin, all, audit, canProject, get, put, redact } from '../store.js';
import { structuredChangeDiff, structuredChangeFileDiff } from '../structured-diff.js';
import { httpError } from '../http-error.js';
import { assertNoActiveExecution, attachmentSchema, id, IMAGE_BODY_LIMIT, imageSchema, str, type AppContext } from './context.js';

export function registerChangeRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.post('/api/changes', async (req) => {
    const b = ctx.body(req, z.object({ repoId: id, source: str, target: str, title: str }));
    const r = ctx.entity(req, 'repos', b.repoId, true);
    const c = await createChange(r, b.source, b.target, b.title, ctx.user(req).id);
    emitAutomation('change_created', c);
    return c;
  });

  app.get('/api/changes/:id', async (req: any, reply) => {
    let c = ctx.entity(req, 'changes', req.params.id);
    const summary = req.query?.view === 'summary';
    const includeDiff = req.query.includeDiff !== 'false';
    const includeGenerated = req.query.includeGenerated === 'true';
    let mergeCheckError: string | undefined;
    const now = Date.now();
    const shouldRefresh = c.status === 'open' && (!summary || req.query?.refresh === 'true' || now - (ctx.changeRefreshAt.get(c.id) || 0) > 10000);
    if (shouldRefresh) {
      ctx.changeRefreshAt.set(c.id, now);
      try {
        c = await refreshChange(c);
      } catch (e) {
        mergeCheckError = redact(e instanceof Error ? e.message : String(e));
      }
    }
    const pipeline = getChangePipeline(c.id) || null;
    const comments = all('comments').filter((x) => x.changeId === c.id);
    const reviews = all('reviews').filter((x) => x.changeId === c.id);
    const checks = all('checks').filter((x) => x.changeId === c.id);
    const etag = makeEtag(
      'change',
      c.id,
      summary ? 'summary' : 'full',
      includeDiff,
      includeGenerated,
      mergeCheckError || '',
      c.updated,
      c.sourceSha,
      c.targetSha,
      c.conflict,
      pipeline?.updated,
      comments.map((x) => `${x.id}:${x.updated}`),
      reviews.map((x) => `${x.id}:${x.updated}`),
      checks.map((x) => `${x.id}:${x.updated}`)
    );
    if (sendNotModifiedIfMatch(req, reply, etag)) return;
    return {
      ...c,
      ...(mergeCheckError ? { conflict: null, mergeCheckError } : {}),
      ...(includeDiff ? { diff: await diffChange(c, { includeGenerated }) } : {}),
      pipeline: summary ? summarizePipeline(pipeline) : pipeline,
      comments: summary ? comments.map(summarizeComment) : comments,
      reviews,
      checks: redact(summary ? checks.map(summarizeCheck) : checks)
    };
  });

  app.get('/api/changes/:id/pipeline/evidence/:jobId', (req: any, reply) => {
    const c = ctx.entity(req, 'changes', req.params.id);
    const pipeline = getChangePipeline(c.id);
    const ev = (pipeline?.evidence || []).find((e: any) => e.jobId === req.params.jobId);
    if (!ev) throw httpError(404, 'Evidence not found');
    if (sendNotModifiedIfMatch(req, reply, makeEtag('evidence', c.id, ev.jobId, pipeline?.updated))) return;
    return ev;
  });

  app.get('/api/checks/:id/log', (req: any, reply) => {
    const ck = get('checks', req.params.id);
    if (!ck) throw httpError(404, 'Check not found');
    const projectId = get('jobs', ck.jobId)?.projectId || get('changes', ck.changeId)?.projectId;
    if (!projectId || !canProject(ctx.user(req), projectId)) throw httpError(403, 'Project access denied');
    const log = redact(ck.log || '');
    reply.header('Cache-Control', 'private, no-cache');
    if (sendNotModifiedIfMatch(req, reply, makeEtag('check-log', ck.id, ck.updated, ck.status, log))) return;
    return { id: ck.id, status: ck.status, exitCode: ck.exitCode, log };
  });

  app.get('/api/changes/:id/files', async (req: any) => {
    const c = ctx.entity(req, 'changes', req.params.id);
    const q = z.object({ includeHidden: z.enum(['true', 'false']).optional(), offset: z.coerce.number().int().nonnegative().optional(), limit: z.coerce.number().int().min(1).max(500).optional() }).parse(req.query);
    return structuredChangeDiff(c, { includeHidden: q.includeHidden === 'true', offset: q.offset, limit: q.limit });
  });

  app.get('/api/changes/:id/file', async (req: any) => {
    const c = ctx.entity(req, 'changes', req.params.id);
    const q = z.object({ path: z.string().min(1), includeHidden: z.enum(['true', 'false']).optional() }).parse(req.query);
    return structuredChangeFileDiff(c, q.path, { includeHidden: q.includeHidden === 'true' });
  });

  app.post('/api/changes/:id/refresh', async (req: any) => {
    const existing = ctx.entity(req, 'changes', req.params.id, true);
    ctx.changeRefreshAt.set(existing.id, Date.now());
    const c = await refreshChange(existing);
    emitAutomation('change_updated', c);
    return c;
  });

  app.post('/api/changes/:id/force-merge', async (req: any) => {
    ctx.needAdmin(req);
    ctx.entity(req, 'changes', req.params.id, true);
    const b = z.object({ sourceSha: z.string().min(1), targetSha: z.string().min(1), reason: z.string().trim().min(1).max(2000) }).parse(req.body);
    return mergeChange(req.params.id, { ...b, force: { actorId: ctx.user(req).id, reason: b.reason } });
  });

  app.post('/api/changes/:id/merge', async (req: any) => {
    ctx.entity(req, 'changes', req.params.id, true);
    const r = await mergeChange(req.params.id);
    audit(ctx.user(req).id, 'change.merge', r.id);
    return r;
  });

  app.post('/api/changes/:id/close', async (req: any) => {
    const c = ctx.entity(req, 'changes', req.params.id, true);
    if (c.status !== 'open') throw Object.assign(Error('Only open change requests can be closed'), { statusCode: 400 });
    const updated = put('changes', { id: c.id, status: 'closed', closedBy: ctx.user(req).id, closedAt: new Date().toISOString() });
    audit(ctx.user(req).id, 'change.close', c.id);
    return updated;
  });

  app.post('/api/changes/:id/reopen', async (req: any) => {
    const c = ctx.entity(req, 'changes', req.params.id, true);
    if (c.status !== 'closed') throw Object.assign(Error('Only closed change requests can be reopened'), { statusCode: 400 });
    const updated = put('changes', { id: c.id, status: 'open', reopenedBy: ctx.user(req).id, reopenedAt: new Date().toISOString() });
    audit(ctx.user(req).id, 'change.reopen', c.id);
    return updated;
  });

  app.delete('/api/changes/:id', async (req: any) => {
    const c = ctx.entity(req, 'changes', req.params.id, true);
    const u = ctx.user(req);
    if (!admin(u) && c.authorId !== u.id) throw httpError(403, 'Only administrators or the author can delete a change request');
    assertNoActiveExecution({ changeId: c.id });
    await deleteChangeCascade(c);
    ctx.changeRefreshAt.delete(c.id);
    audit(u.id, 'change.delete', c.id);
    return { ok: true, id: c.id };
  });

  app.post('/api/changes/:id/comment', { bodyLimit: IMAGE_BODY_LIMIT }, async (req: any) => {
    const c = ctx.entity(req, 'changes', req.params.id, true);
    const b = ctx.body(
      req,
      z.object({
        text: str,
        file: z.string().min(1).max(4096).optional(),
        path: z.string().min(1).max(4096).optional(),
        line: z.number().int().positive().optional(),
        side: z.enum(['old', 'new']).optional(),
        sourceSha: z.string().optional(),
        targetSha: z.string().optional(),
        images: z.array(imageSchema).max(10).optional(),
        attachments: z.array(attachmentSchema).max(10).optional()
      })
    );
    if (b.path && b.file && b.path !== b.file) throw Object.assign(Error('Comment paths do not match'), { statusCode: 400 });
    const file = b.path || b.file;
    if (Boolean(file) !== Boolean(b.line)) throw Object.assign(Error('Inline comments require both a file and line'), { statusCode: 400 });
    if ((b.side || b.sourceSha || b.targetSha) && !file) throw Object.assign(Error('Revision anchors require an inline comment'), { statusCode: 400 });
    if (file) {
      const repo = get('repos', c.repoId);
      if (!repo) throw httpError(404, 'Repository not found');
      const sourceSha = await revision(repo, c.source);
      const targetSha = await revision(repo, c.target);
      if (sourceSha !== c.sourceSha || targetSha !== c.targetSha || (b.sourceSha && b.sourceSha !== sourceSha) || (b.targetSha && b.targetSha !== targetSha)) {
        throw Object.assign(Error('Change revisions changed. Refresh before commenting.'), { statusCode: 400 });
      }
      const diff = await structuredChangeFileDiff(c, file, { includeHidden: true });
      const side = b.side || 'new';
      if (!diff.hunks.some((h) => h.lines.some((l) => (side === 'old' ? l.oldLine : l.newLine) === b.line))) {
        throw Object.assign(Error('Comment line is not present on this side of the diff'), { statusCode: 400 });
      }
    }
    const comment = put('comments', {
      ...b,
      ...(file ? { file, path: file, side: b.side || 'new', targetSha: c.targetSha } : {}),
      changeId: c.id,
      projectId: c.projectId,
      authorId: ctx.user(req).id,
      author: ctx.user(req).name,
      sourceSha: c.sourceSha
    });
    emitAutomation('comment', c, comment.id);
    return comment;
  });

  app.post('/api/changes/:id/review', async (req: any) => {
    const c = ctx.entity(req, 'changes', req.params.id, true);
    if (c.status !== 'open') throw Object.assign(Error('Only open change requests can be reviewed'), { statusCode: 400 });
    const b = ctx.body(req, z.object({ body: str, verdict: z.enum(['approved', 'changes_requested', 'commented']) }));
    const review = put('reviews', { ...b, changeId: c.id, authorId: ctx.user(req).id, sourceSha: c.sourceSha, targetSha: c.targetSha, ai: false });
    await maybeAutoMerge(c.id);
    return review;
  });
}
