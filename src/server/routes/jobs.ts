import { rejectWorkerOverrides } from '../worker-routing.js';
import type { FastifyInstance } from 'fastify';
import { existsSync } from 'node:fs';
import { z } from 'zod';
import {

  deliverJobSettingsIfRunning,
  enqueue,
  forkJob,
  isReadOnlyJob,
  jobDiff,
  signalJobAuthorized,
  structuredJobDiff,
  structuredJobFileDiff,
  submitChangeForJob,
  visibleAgent
} from '../jobs.js';
import { coalesceEvents, makeEtag, openSseStream, sendNotModifiedIfMatch, summarizeCheck, summarizeJobDetail } from '../protocol.js';
import { usable } from '../providers.js';
import { jobActionRequiresAdmin, reactivateJobPipeline } from '../job-action-policy.js';
import { admin, all, allEvents, audit, canOperate, canProject, del, event, eventBus, events, get, maxEventSeq, onCommittedChange, put, redact, storeRevision, transaction } from '../store.js';
import { attachmentSchema, id, IMAGE_BODY_LIMIT, imageSchema, kind, optId, optMode, optThinking, str, thinking, type AppContext } from './context.js';

export function registerJobRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.post('/api/jobs', { bodyLimit: IMAGE_BODY_LIMIT }, (req) => {
    const b = ctx.body(
      req,
      z.object({
        repoId: id,
        changeId: optId,
        agentId: optId,
        title: str.optional(),
        prompt: z.string().trim().max(20000).optional(),
        kind: kind.optional(),
        autonomy: optMode,
        connectionId: z.string().optional(),
        model: z.string().optional(),
        thinkingLevel: optThinking,
        targetBranch: z.string().optional(),
        sourceBranch: z.string().optional(),
        images: z.array(imageSchema).max(10).optional(),
        attachments: z.array(attachmentSchema).max(10).optional()
      })
    );
    return enqueue(
      {
        ...b,
        changeId: b.changeId || undefined,
        agentId: b.agentId || undefined,
        autonomy: b.autonomy || undefined,
        thinkingLevel: b.thinkingLevel || undefined
      },
      ctx.user(req)
    );
  });

  app.get('/api/jobs/:id', (req: any, reply) => {
    const j = ctx.entity(req, 'jobs', req.params.id);
    const summary = req.query?.view === 'summary';
    const includeEvents = req.query?.includeEvents !== 'false';
    const after = Math.max(0, Math.floor(Number(req.query?.after) || 0));
    const coalesce = req.query?.coalesce === '1' || req.query?.coalesce === 'true';
    const checks = redact(all('checks').filter((x) => x.jobId === j.id));
    const latestSeq = maxEventSeq(j.id);
    const etag = makeEtag(
      'job',
      j.id,
      summary ? 'summary' : 'full',
      includeEvents ? 'e1' : 'e0',
      after,
      coalesce ? 'c1' : 'c0',
      j.updated,
      includeEvents ? latestSeq : 0,
      checks
    );
    if (sendNotModifiedIfMatch(req, reply, etag)) return;
    if (!summary && includeEvents && !coalesce && after === 0) {
      return { ...j, events: events(j.id), checks };
    }
    const projectedJob = summary ? summarizeJobDetail(j) : j;
    const projectedChecks = summary ? checks.map(summarizeCheck) : checks;
    if (!includeEvents) {
      return { ...projectedJob, checks: projectedChecks, maxSeq: latestSeq };
    }
    if (coalesce) {
      const rawEvents = allEvents(j.id, after);
      const { events: coalesced, maxSeq } = coalesceEvents(rawEvents, { stripNoise: summary, dropFinalDuplicates: summary });
      return { ...projectedJob, events: coalesced, maxSeq: Math.max(latestSeq, maxSeq), checks: projectedChecks };
    }
    return { ...projectedJob, events: events(j.id, after), maxSeq: latestSeq, checks: projectedChecks };
  });

  app.get('/api/jobs/:id/diff', async (req: any) => jobDiff(ctx.entity(req, 'jobs', req.params.id)));

  app.get('/api/jobs/:id/files', async (req: any) => {
    const j = ctx.entity(req, 'jobs', req.params.id);
    const q = z.object({ includeHidden: z.enum(['true', 'false']).optional(), offset: z.coerce.number().int().nonnegative().optional(), limit: z.coerce.number().int().min(1).max(500).optional() }).parse(req.query);
    return structuredJobDiff(j, { includeHidden: q.includeHidden === 'true', offset: q.offset, limit: q.limit });
  });

  app.get('/api/jobs/:id/file', async (req: any) => {
    const j = ctx.entity(req, 'jobs', req.params.id);
    const q = z.object({ path: z.string().min(1), includeHidden: z.enum(['true', 'false']).optional() }).parse(req.query);
    return structuredJobFileDiff(j, q.path, { includeHidden: q.includeHidden === 'true' });
  });

  app.get('/api/jobs/:id/events', async (req: any, reply) => {
    const j = ctx.entity(req, 'jobs', req.params.id);
    let after = Math.max(0, Math.floor(Number(req.query.after) || 0));
    const coalesce = req.query?.coalesce === '1' || req.query?.coalesce === 'true';
    const summary = req.query?.view === 'summary';
    const channel = `event:${j.id}`;
    const isAuthorized = () => {
      const currentJob = get('jobs', j.id);
      const current = get('users', ctx.user(req).id);
      const device = get('devices', req.device.id);
      return Boolean(currentJob && current && !current.disabled && device && device.userId === current.id && canProject(current, currentJob.projectId));
    };
    // The local event bus cannot see writes from worker or other server processes.
    // Always drain in database sequence order, including on local notifications:
    // sending the local event directly could skip an earlier external event.
    const drainEvents = () => {
      for (const e of allEvents(j.id, after)) {
        if (!isAuthorized()) { sse.close(); return false; }
        after = e.seq;
        if (!summary || !['usage', 'status', 'session', 'final_text'].includes(e.type)) sse.send(e, undefined, e.seq);
      }
      return true;
    };
    // Compare only records belonging to this authorized job. The process-local
    // event bus does not receive worker writes; a global data_version signal
    // alone would disclose activity in unrelated projects to stream consumers.
    const metadataSnapshot = () => JSON.stringify([
      get('jobs', j.id),
      all('checks').filter(check => check.jobId === j.id).sort((a, b) => String(a.id).localeCompare(String(b.id)))
    ]);
    let lastMetadata = metadataSnapshot();
    const poll = () => {
      if (!isAuthorized() || !drainEvents()) return false;
      const next = metadataSnapshot();
      if (next !== lastMetadata) {
        lastMetadata = next;
        if (!isAuthorized()) return false;
        sse.send({ revision: storeRevision(), kind: 'jobs', id: j.id }, 'job_update');
      }
      return true;
    };
    const onNewEvent = () => { drainEvents(); };
    const onChange = (ev: any) => {
      if (!isAuthorized()) { sse.close(); return; }
      if ((ev.kind === 'jobs' && ev.id === j.id) || (ev.kind === 'checks' && ev.jobId === j.id)) {
        if (!isAuthorized()) {
          sse.close();
          return;
        }
        lastMetadata = metadataSnapshot();
        sse.send({ revision: ev.revision, kind: ev.kind, id: ev.id }, 'job_update', ev.revision);
      }
    };
    // Revocation and job/check updates arrive synchronously on the commit path
    // (owner authority); job events are also emitted in the owner process now that
    // worker writes are routed through the owner IPC.
    const offAuthority = onCommittedChange(onChange);
    const sse = openSseStream(
      reply,
      15000,
      () => {
        eventBus.off(channel, onNewEvent);
        offAuthority();
      },
      poll,
      1000
    );
    const pastRaw = allEvents(j.id, after);
    const pastList = coalesce ? coalesceEvents(pastRaw, { stripNoise: summary, dropFinalDuplicates: summary }).events : pastRaw;
    for (const e of pastList) {
      if (!isAuthorized()) { sse.close(); return; }
      if (e.seq > after) after = e.seq;
      if (!summary || !['usage', 'status', 'session', 'final_text'].includes(e.type)) sse.send(e, undefined, e.seq);
    }
    if (pastRaw.length) after = Math.max(after, pastRaw.at(-1)!.seq);
    if (!isAuthorized()) { sse.close(); return; }
    sse.send({ after }, 'ready');
    eventBus.on(channel, onNewEvent);
  });

  app.patch('/api/jobs/:id', async (req: any) => {
    const j = ctx.entity(req, 'jobs', req.params.id, true);
    if (jobActionRequiresAdmin(j, ctx.user(req))) ctx.needAdmin(req);
    const b = ctx.body(req, z.object({ title: z.string().trim().min(1).max(200).optional(), archived: z.boolean().optional(), connectionId: z.string().optional(), model: z.string().optional(), thinkingLevel: thinking.optional() }));
    const updated = transaction(() => {
      const fresh = get('jobs', j.id);
      const actor = get('users', req.device.userId);
      const device = get('devices', req.device.id);
      if (!fresh || !actor || actor.disabled || !device || device.userId !== actor.id ||
          !fresh.projectId || !canOperate(actor, fresh.projectId)) {
        throw Object.assign(Error('Project access denied'), { statusCode: 403 });
      }
      if (jobActionRequiresAdmin(fresh, actor) && !admin(actor)) {
        throw Object.assign(Error('Administrator access required for this job'), { statusCode: 403 });
      }
      rejectWorkerOverrides(fresh,b);
      const targetConnId = b.connectionId !== undefined ? b.connectionId : fresh.connectionId;
      const conn = targetConnId ? usable(targetConnId, actor.id, fresh.projectId) : undefined;
      if (b.connectionId && (!conn || !usable(b.connectionId, fresh.authorId, fresh.projectId))) {
        throw Object.assign(Error('Selected connection is unavailable'), { statusCode: 400 });
      }
      const result = put('jobs', {
        id: fresh.id,
        ...(b.title !== undefined ? { title: b.title } : {}),
        ...(b.archived !== undefined ? { archived: b.archived } : {}),
        ...(b.connectionId !== undefined ? { connectionId: b.connectionId, provider: conn?.provider } : conn && !fresh.workerRouting ? { provider: conn.provider } : {}),
        ...(b.model !== undefined ? { model: b.model } : {}),
        ...(b.thinkingLevel !== undefined ? { thinkingLevel: b.thinkingLevel } : {}),
        ...(b.connectionId !== undefined || b.model !== undefined ? { resumePhase: null } : {})
      });
      audit(actor.id, 'job.configure', fresh.id);
      return result;
    });
    // Live delivery only when the job is actually running; the persisted value
    // above is honored on resume either way.
    if (b.thinkingLevel) await deliverJobSettingsIfRunning(j.id, req.device.userId, req.device.id, b.thinkingLevel);
    return updated;
  });

  app.post('/api/jobs/:id/fork', async (req: any) => {
    const j = ctx.entity(req, 'jobs', req.params.id, true);
    const b = req.body ? ctx.body(req, z.object({ title: z.string().trim().min(1).max(200).or(z.literal('')).optional() })) : {};
    const forked = await forkJob(j, ctx.user(req), b.title || undefined);
    audit(ctx.user(req).id, 'job.fork', forked.id);
    return forked;
  });

  app.post('/api/jobs/:id/action', { bodyLimit: IMAGE_BODY_LIMIT }, async (req: any) => {
    const j = ctx.entity(req, 'jobs', req.params.id, true);
    const actor = ctx.user(req);
    if (jobActionRequiresAdmin(j, actor)) ctx.needAdmin(req);
    const b = ctx.body(
      req,
      z.object({
        action: z.enum(['cancel', 'steer', 'followup', 'resume', 'approve']),
        text: z.string().max(20000).optional(),
        images: z.array(imageSchema).max(10).optional(),
        attachments: z.array(attachmentSchema).max(10).optional(),
        connectionId: z.string().optional(),
        model: z.string().optional(),
        thinkingLevel: thinking.optional()
      })
    );
    if (['cancel', 'steer', 'followup'].includes(b.action)) {
      // Authorize and deliver under the same per-job lock with a fresh re-read
      // at delivery time; stale signals are rejected (approved decision 3).
      await signalJobAuthorized(j.id, actor.id, req.device.id, b.action, b.text, b.images, b.attachments);
      if (b.action === 'cancel') audit(ctx.user(req).id, 'job.cancel', j.id);
      return { ok: true };
    }
    if (['running', 'queued'].includes(j.status)) throw Object.assign(Error('Job is already active'), { statusCode: 400 });
    if (j.status === 'awaiting_approval' && b.action !== 'approve') throw Object.assign(Error('Approve this job before it can edit files'), { statusCode: 400 });
    if (b.action === 'approve' && j.status !== 'awaiting_approval') throw Object.assign(Error('Job is not waiting for approval'), { statusCode: 400 });
    if (!isReadOnlyJob(j) && (j.worktreePruned || (j.path && !existsSync(j.path)))) {
      throw Object.assign(Error('Task workspace directory is missing or was pruned. Fork this task to recreate it.'), { statusCode: 400 });
    }
    rejectWorkerOverrides(j,b);
    const repo = get('repos', j.repoId)!;
    const targetConnId = j.workerRouting ? undefined : b.connectionId !== undefined ? b.connectionId : j.connectionId || repo.connectionId;
    const targetModel = b.model !== undefined ? b.model : j.model || repo.model;
    const targetThinking = b.thinkingLevel !== undefined ? b.thinkingLevel : j.thinkingLevel || repo.thinkingLevel || 'off';
    const conn = targetConnId ? usable(targetConnId, ctx.user(req).id, j.projectId) : undefined;
    if (!j.workerRouting && (!conn || !usable(targetConnId!, j.authorId, j.projectId))) throw Object.assign(Error('No connected model provider available to resume this job'), { statusCode: 400 });
    return transaction(() => {
    const fresh = get('jobs', j.id);
    if (!fresh || ['running', 'queued'].includes(fresh.status)) throw Object.assign(Error('Job is already active'), { statusCode: 400 });
    const freshActor = get('users', actor.id);
    const freshDevice = get('devices', req.device.id);
    const freshAuthor = get('users', fresh.authorId);
    const freshRepo = get('repos', fresh.repoId);
    if (!freshActor || freshActor.disabled || !freshDevice || freshDevice.userId !== freshActor.id ||
        !fresh.projectId || !get('projects', fresh.projectId) || !canOperate(freshActor, fresh.projectId)) {
      throw Object.assign(Error('Project access denied'), { statusCode: 403 });
    }
    if (jobActionRequiresAdmin(fresh, freshActor) && !admin(freshActor)) throw Object.assign(Error('Administrator access required for this job'), { statusCode: 403 });
    const freshConnection = targetConnId ? usable(targetConnId, freshActor.id, fresh.projectId) : undefined;
    if (!freshAuthor || freshAuthor.disabled || !canProject(freshAuthor, fresh.projectId) ||
        (!fresh.workerRouting && (!freshConnection || !usable(targetConnId!, fresh.authorId, fresh.projectId)))) throw Object.assign(Error('No connected model provider available to resume this job'), { statusCode: 400 });
    // Do not queue using settings or a worktree checked before the write lock.
    if (fresh.repoId !== j.repoId || fresh.projectId !== j.projectId || fresh.authorId !== j.authorId ||
        fresh.connectionId !== j.connectionId || fresh.model !== j.model || fresh.thinkingLevel !== j.thinkingLevel ||
        fresh.path !== j.path || fresh.worktreePruned !== j.worktreePruned || fresh.kind !== j.kind ||
        !freshRepo || freshRepo.projectId !== fresh.projectId || freshRepo.connectionId !== repo.connectionId ||
        freshRepo.model !== repo.model || freshRepo.thinkingLevel !== repo.thinkingLevel) {
      throw Object.assign(Error('Job changed; retry the action'), { statusCode: 409 });
    }
    if (!isReadOnlyJob(fresh) && (fresh.worktreePruned || (fresh.path && !existsSync(fresh.path)))) {
      throw Object.assign(Error('Task workspace directory is missing or was pruned. Fork this task to recreate it.'), { statusCode: 400 });
    }
    if (fresh.status === 'awaiting_approval' && b.action !== 'approve') throw Object.assign(Error('Approve this job before it can edit files'), { statusCode: 400 });
    if (b.action === 'approve' && fresh.status !== 'awaiting_approval') throw Object.assign(Error('Job is not waiting for approval'), { statusCode: 400 });
    rejectWorkerOverrides(fresh,b);
    reactivateJobPipeline(fresh);
    if (b.text?.trim() || b.images?.length || b.attachments?.length) {
      event(j.id, 'user', { text: b.text, images: b.images, attachments: b.attachments, mode: 'resume' });
    }
    let resumeText = b.text?.trim() || '';
    if (b.attachments?.length) {
      for (const att of b.attachments) resumeText += `\n\n--- Attachment: ${att.name} ---\n${att.data}`;
    }
    audit(ctx.user(req).id, `job.${b.action}`, j.id);
    return put('jobs', {
      id: j.id,
      status: 'queued',
      error: null,
      restartPending: false,
      restartDepth: 0,
      resumePhase: null,
      ...(!fresh.workerRouting ? {connectionId: targetConnId, provider: freshConnection?.provider || fresh.provider, model: targetModel, thinkingLevel: targetThinking} : {}),
      resumePrompt: b.action === 'approve' && !resumeText ? null : resumeText || (j.sessionFile ? 'Continue the previous task. Inspect the current state before repeating actions.' : null),
      images: b.images || j.images,
      attachments: b.attachments || j.attachments
    });
    });
  });

  app.post('/api/jobs/:id/submit-change', async (req: any) => {
    const j = ctx.entity(req, 'jobs', req.params.id, true);
    const repo = ctx.entity(req, 'repos', j.repoId, true);
    const result = await submitChangeForJob(j, repo, ctx.user(req));
    audit(ctx.user(req).id, 'job.submit_change', j.id);
    return result;
  });

  // Workflows
  app.post('/api/workflows', (req) => {
    const b = ctx.body(
      req,
      z.object({
        repoId: id,
        agentId: optId,
        name: str,
        prompt: z.string().trim().max(20000).optional().default(''),
        kind: kind.optional(),
        trigger: z.enum(['schedule', 'change_created', 'change_updated', 'comment', 'conflict', 'test_failed']),
        intervalMinutes: z.number().int().min(5).max(525600).default(60),
        thinkingLevel: optThinking,
        autonomy: optMode
      })
    );
    const r = ctx.entity(req, 'repos', b.repoId, true);
    const agent = b.agentId ? visibleAgent(ctx.user(req), b.agentId, r.projectId) : undefined;
    return put('workflows', {
      ...b,
      agentId: agent?.id,
      kind: b.kind || agent?.kind || 'implement',
      autonomy: b.autonomy || agent?.autonomy || 'prepare',
      thinkingLevel: b.thinkingLevel || agent?.thinkingLevel || undefined,
      projectId: r.projectId,
      authorId: ctx.user(req).id,
      enabled: true,
      nextRun: Date.now() + b.intervalMinutes * 60000
    });
  });

  app.patch('/api/workflows/:id', (req: any) => {
    const w = ctx.entity(req, 'workflows', req.params.id, true);
    const b = ctx.body(
      req,
      z.object({
        name: str.optional(),
        prompt: z.string().trim().max(20000).optional(),
        agentId: optId,
        kind: kind.optional(),
        intervalMinutes: z.number().int().min(5).max(525600).optional(),
        thinkingLevel: optThinking,
        autonomy: optMode,
        enabled: z.boolean().optional()
      })
    );
    if (b.agentId) visibleAgent(ctx.user(req), b.agentId, w.projectId);
    const patch: Record<string, any> = { id: w.id };
    for (const [k, v] of Object.entries(b)) {
      if (v !== undefined) patch[k] = v === null || v === '' ? undefined : v;
    }
    audit(ctx.user(req).id, 'workflow.update', w.id);
    return put('workflows', patch);
  });

  app.delete('/api/workflows/:id', (req: any) => {
    const w = ctx.entity(req, 'workflows', req.params.id, true);
    del('workflows', w.id);
    audit(ctx.user(req).id, 'workflow.delete', w.id);
    return { ok: true, id: w.id };
  });
}
