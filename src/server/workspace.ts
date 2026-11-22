import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { all, get, put, db, events, eventBus, redact, admin, audit, type Row } from './store.js';
import { openSseStream } from './protocol.js';
import { isAllowedWorkspaceModel, usable, workspaceModelRuntime } from './providers.js';
import {
 access,
 scoped,
 isAutoScope,
 mapRepositories,
 createScope,
 updateScope,
 deleteScope,
 initializeMemory,
 readMemory,
 writeMemory,
 readProjectMemory,
 writeProjectMemory,
 inspectWorkspaceFiles,
 readWorkspaceScopedFile,
 inspectWorkspaceDiff
} from './workspace-data.js';
import {
 createSession,
 sessionPublic,
 startTurn,
 cancelSession,
 communicate,
 recoverWorkspace,
 shutdownWorkspace,
 sandboxAvailability,
 decideWorkspaceApproval,
 THINKING_LEVELS
} from './workspace-runtime.js';

const id = z.string().min(1).max(160);
const text = z.string().trim().min(1).max(20000);
const thinkingLevelSchema = z.enum(THINKING_LEVELS);

function maxTimestamp(...values: Array<string | undefined | null>): string {
 let latest = '';
 for (const value of values) {
  if (typeof value === 'string' && value > latest) {
   latest = value;
  }
 }
 return latest;
}

function latestEventTimestamps(sessionIds: string[]): Map<string, string> {
 const out = new Map<string, string>();
 const chunkSize = 400;
 for (let i = 0; i < sessionIds.length; i += chunkSize) {
  const chunk = sessionIds.slice(i, i + chunkSize);
  const placeholders = chunk.map(() => '?').join(',');
  const rows = db
   .prepare(`SELECT job, MAX(created) AS lastCreated FROM events WHERE job IN (${placeholders}) GROUP BY job`)
   .all(...chunk) as Array<{ job: string; lastCreated: string | null }>;
  for (const row of rows) {
   if (row.lastCreated) out.set(row.job, row.lastCreated);
  }
 }
 return out;
}

function pendingApprovalsForSession(sessionId: string, now = Date.now()): Row[] {
 return all('workspaceApprovals').filter(
  (a) => a.sessionId === sessionId && a.status === 'pending' && (!a.expires || a.expires > now)
 );
}

export function registerWorkspaceRoutes(
 app: FastifyInstance,
 modelRuntime: typeof workspaceModelRuntime = workspaceModelRuntime
) {
 app.addHook('onReady', async () => {
  await recoverWorkspace();
 });
 app.addHook('onClose', shutdownWorkspace);

 const actor = (req: any, projectId: string, write = false) => {
  if (!req.user?.id || !req.device?.id) {
   throw Object.assign(Error('Authentication required'), { statusCode: 401 });
  }
  access(req.user.id, req.device.id, projectId, write);
  return { userId: req.user.id as string, deviceId: req.device.id as string };
 };

 const session = (req: any, write = false) => {
  const s = get('workspaceSessions', req.params.id);
  if (!s) throw Error('Session not found');
  return { ...actor(req, s.projectId, write), s };
 };

 const requireSessionScope = (s: Row) => {
  if (!s.scopeId) {
   throw Object.assign(Error('Session has no mapped subproject'), { statusCode: 400 });
  }
  const scope = get('workspaceScopes', s.scopeId);
  if (!scope || scope.projectId !== s.projectId) {
   throw Object.assign(Error('Subproject mapping was deleted; create a new session'), { statusCode: 400 });
  }
  if (s.scopeRevision !== scope.revision) {
   throw Object.assign(Error('Subproject mapping changed; create a new session'), { statusCode: 400 });
  }
  return scope;
 };

 app.get('/api/workspace/projects/:projectId', async (req: any) => {
  actor(req, req.params.projectId);
  const project = get('projects', req.params.projectId)!;
  const scopes = mapRepositories(project.id).map((scope) => ({
   ...scope,
   auto: isAutoScope(scope)
  }));
  const projectSessions = all('workspaceSessions').filter((s) => s.projectId === project.id);

  const now = Date.now();
  const pendingBySession = new Map<string, number>();
  for (const approval of all('workspaceApprovals')) {
   if (
    approval.projectId === project.id &&
    approval.status === 'pending' &&
    (!approval.expires || approval.expires > now)
   ) {
    pendingBySession.set(approval.sessionId, (pendingBySession.get(approval.sessionId) || 0) + 1);
   }
  }

  const latestTurnBySession = new Map<string, string>();
  for (const turn of all('workspaceTurns')) {
   if (turn.projectId !== project.id) continue;
   const ts = maxTimestamp(turn.updated, turn.created);
   const prev = latestTurnBySession.get(turn.sessionId);
   if (ts && (!prev || ts > prev)) {
    latestTurnBySession.set(turn.sessionId, ts);
   }
  }

  const latestEventBySession = latestEventTimestamps(projectSessions.map((s) => s.id));
  const sessions = projectSessions.map((s) => ({
   ...sessionPublic(s),
   pendingApprovalCount: pendingBySession.get(s.id) || 0,
   lastActivity: maxTimestamp(
    s.updated,
    s.created,
    latestTurnBySession.get(s.id),
    latestEventBySession.get(s.id)
   )
  }));

  const agents = all('agents')
   .filter((a) => !a.projectId || a.projectId === project.id)
   .map((a) => ({ id: a.id, name: a.name, description: a.description || '' }));

  const sandbox = await sandboxAvailability();
  actor(req, req.params.projectId);
  return redact({ project, scopes, sessions, agents, sandbox });
 });

 app.get('/api/workspace/projects/:projectId/connections', async (req: any) => {
  const { userId } = actor(req, req.params.projectId);
  return all('connections')
   .filter((c) => usable(c.id, userId, req.params.projectId))
   .map((c) => ({ id: c.id, name: c.name }));
 });

 app.get('/api/workspace/projects/:projectId/connections/:connectionId/models', async (req: any, reply) => {
  const { userId } = actor(req, req.params.projectId);
  const c = usable(req.params.connectionId, userId, req.params.projectId);
  if (!c) return reply.code(404).send({ error: 'Connection unavailable for this project.' });
  try {
   let runtime: Awaited<ReturnType<typeof workspaceModelRuntime>>;
   try {
    runtime = await modelRuntime(c.id);
   } finally {
    actor(req, req.params.projectId);
   }
   // Connection access may also have changed while the runtime was being created.
   if (!usable(c.id, userId, req.params.projectId)) {
    return reply.code(404).send({ error: 'Connection unavailable for this project.' });
   }
   const models = runtime
    .getModels(c.provider)
    .filter((m) => isAllowedWorkspaceModel(c, m))
    .map((m) => ({ id: m.id, name: m.name, reasoning: Boolean(m.reasoning) }));
   return { models };
  } catch (e) {
   actor(req, req.params.projectId);
   const message = (e as Error).message;
   const error =
    message === 'Workspace requires explicit stored connection credentials; ambient host credentials are not used'
     ? message
     : message === 'Provider requires an extension; unavailable in the isolated workspace runtime'
      ? message
      : message === 'Workspace requires a network model provider; executable transports are unavailable'
       ? message
       : 'Unable to discover workspace models. Check the connection configuration and stored credentials, then retry.';
   return reply.code(400).send({ error });
  }
 });

 app.post('/api/workspace/projects/:projectId/scopes', (req: any) => {
  actor(req, req.params.projectId, true);
  const b = z.object({ repoId: id, name: text, directory: text }).parse(req.body);
  const created = createScope(req.params.projectId, b.repoId, b.name, b.directory);
  return { ...created, auto: isAutoScope(created) };
 });

 app.patch('/api/workspace/projects/:projectId/scopes/:scopeId', (req: any) => {
  const { userId } = actor(req, req.params.projectId, true);
  const b = z
   .object({
    name: z.string().trim().min(1).max(160).optional(),
    directory: text.optional()
   })
   .refine((v) => v.name !== undefined || v.directory !== undefined, {
    message: 'Provide name or directory to update'
   })
   .parse(req.body || {});
  const updated = updateScope(req.params.projectId, req.params.scopeId, b);
  audit(userId, 'workspace.scope.update', `${req.params.projectId}:${updated.id}`);
  return redact(updated);
 });

 app.delete('/api/workspace/projects/:projectId/scopes/:scopeId', (req: any) => {
  const { userId } = actor(req, req.params.projectId, true);
  const result = deleteScope(req.params.projectId, req.params.scopeId);
  audit(userId, 'workspace.scope.delete', `${req.params.projectId}:${req.params.scopeId}`);
  return result;
 });

 app.get('/api/workspace/projects/:projectId/memory', async (req: any) => {
  actor(req, req.params.projectId, false);
  const project = get('projects', req.params.projectId)!;
  await initializeMemory(project);
  actor(req, req.params.projectId, false);
  return redact(readProjectMemory(project.id));
 });

 app.put('/api/workspace/projects/:projectId/memory', async (req: any) => {
  const { userId } = actor(req, req.params.projectId, true);
  const project = get('projects', req.params.projectId)!;
  await initializeMemory(project);
  actor(req, req.params.projectId, true);
  const b = z.object({ path: text, content: z.string().max(65536), revision: text }).parse(req.body || {});
  return redact(writeProjectMemory(project.id, b.path, b.content, b.revision, userId));
 });

 app.post('/api/workspace/projects/:projectId/sessions', (req: any) => {
  const a = actor(req, req.params.projectId, true);
  const b = z
   .object({
    title: text.optional(),
    scopeId: id.optional(),
    agentId: id.optional(),
    mode: z.enum(['host', 'sandbox']).default('host'),
    permissionMode: z.enum(['manual', 'yolo']).optional(),
    parentSessionId: id.optional(),
    connectionId: id.optional(),
    model: text.optional(),
    thinkingLevel: thinkingLevelSchema.optional()
   })
   .parse(req.body);
  return redact(sessionPublic(createSession(a.userId, a.deviceId, req.params.projectId, b)));
 });

 app.get('/api/workspace/sessions/:id', (req: any) => {
  const { s } = session(req);
  const after = z.coerce.number().int().min(0).default(0).parse(req.query.after);
  const page = events(s.id, after);
  return redact({
   session: sessionPublic(s),
   turns: all('workspaceTurns').filter((t) => t.sessionId === s.id),
   events: page,
   next: page.at(-1)?.seq || after,
   hasMore: page.length === 500,
   approvals: pendingApprovalsForSession(s.id)
  });
 });

 app.patch('/api/workspace/sessions/:id', (req: any) => {
  const { s, userId } = session(req, true);
  const b = z
   .object({
    title: z.string().trim().min(1).max(200).optional(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
    permissionMode: z.enum(['manual', 'yolo']).optional(),
    connectionId: id.optional(),
    model: text.optional(),
    thinkingLevel: thinkingLevelSchema.optional()
   })
   .parse(req.body || {});
  const patch: Record<string, any> = {};
  if (b.title !== undefined) {
   patch.title = String(redact(b.title));
   patch.titleLocked = true;
  }
  if (b.pinned !== undefined) patch.pinned = b.pinned;
  if (b.archived !== undefined) patch.archived = b.archived;
  if (b.permissionMode !== undefined) {
   const u = get('users', userId);
   if (b.permissionMode === 'yolo' && (!u || !admin(u))) {
    throw Object.assign(Error('Only administrators can enable YOLO mode'), { statusCode: 403 });
   }
   patch.permissionMode = b.permissionMode;
   audit(userId, `workspace.mode.${b.permissionMode}`, s.id);
  }
  if (b.connectionId !== undefined) {
   if (!usable(b.connectionId, userId, s.projectId)) {
    throw Error('Choose a connected provider available to this project');
   }
   patch.connectionId = b.connectionId;
  }
  if (b.model !== undefined) patch.model = b.model;
  if (b.thinkingLevel !== undefined) patch.thinkingLevel = b.thinkingLevel;
  const updated = Object.keys(patch).length > 0 ? put('workspaceSessions', { id: s.id, ...patch }) : s;
  return redact(sessionPublic(updated));
 });

 app.get('/api/workspace/sessions/:id/stream', (req: any, reply) => {
  const { s, userId, deviceId } = session(req);
  const after = z.coerce.number().int().min(0).default(0).parse(req.query?.after);

  let lastSeq = after;
  let updateTimer: ReturnType<typeof setTimeout> | undefined;

  const isAuthorized = () => {
   try {
    access(userId, deviceId, s.projectId, false);
    const fresh = get('workspaceSessions', s.id);
    return Boolean(fresh && fresh.projectId === s.projectId);
   } catch {
    return false;
   }
  };

  const emitSessionUpdate = () => {
   updateTimer = undefined;
   if (sse.isClosed()) return;
   if (!isAuthorized()) {
    sse.close();
    return;
   }
   const fresh = get('workspaceSessions', s.id);
   if (!fresh) {
    sse.close();
    return;
   }
   const turns = all('workspaceTurns').filter((t) => t.sessionId === s.id);
   const approvals = pendingApprovalsForSession(s.id);
   sse.send(
    redact({
     session: sessionPublic(fresh),
     turns,
     approvals
    }),
    'session_update'
   );
  };

  const onEvent = (ev: any) => {
   if (sse.isClosed()) return;
   if (!isAuthorized()) {
    sse.close();
    return;
   }
   if (!ev || typeof ev.seq !== 'number' || ev.seq <= lastSeq) return;
   lastSeq = ev.seq;
   sse.send(
    {
     seq: ev.seq,
     job: ev.job,
     type: ev.type,
     data: redact(ev.data),
     created: ev.created
    },
    'event',
    ev.seq
   );
  };

  const onChange = (ev: any) => {
   if (sse.isClosed() || !ev) return;
   if (
    (ev.kind === 'users' && ev.id === userId) ||
    (ev.kind === 'devices' && ev.id === deviceId) ||
    (ev.kind === 'projects' && ev.id === s.projectId)
   ) {
    if (!isAuthorized()) {
     sse.close();
    }
    return;
   }

   let relevant = false;
   if (ev.kind === 'workspaceSessions' && ev.id === s.id) {
    relevant = true;
   } else if (ev.kind === 'workspaceTurns') {
    const turnSessionId = ev.sessionId || get('workspaceTurns', ev.id)?.sessionId;
    if (turnSessionId === s.id) relevant = true;
   } else if (ev.kind === 'workspaceApprovals') {
    const approvalSessionId = ev.sessionId || get('workspaceApprovals', ev.id)?.sessionId;
    if (approvalSessionId === s.id) relevant = true;
   }
   if (!relevant) return;

   if (!isAuthorized()) {
    sse.close();
    return;
   }
   if (!updateTimer) {
    updateTimer = setTimeout(emitSessionUpdate, 50);
    updateTimer.unref?.();
   }
  };

  const sse = openSseStream(
   reply,
   20000,
   () => {
    if (updateTimer) {
     clearTimeout(updateTimer);
     updateTimer = undefined;
    }
    eventBus.off(`event:${s.id}`, onEvent);
    eventBus.off('change', onChange);
   },
   isAuthorized
  );

  sse.send({ sessionId: s.id, after }, 'ready');

  let cursor = after;
  for (;;) {
   if (sse.isClosed() || !isAuthorized()) {
    sse.close();
    return;
   }
   const page = events(s.id, cursor);
   for (const ev of page) {
    if (ev.seq <= lastSeq) continue;
    lastSeq = ev.seq;
    sse.send(
     {
      seq: ev.seq,
      job: ev.job,
      type: ev.type,
      data: redact(ev.data),
      created: ev.created
     },
     'event',
     ev.seq
    );
   }
   if (page.length < 500) break;
   cursor = page[page.length - 1].seq;
  }

  if (sse.isClosed()) return;
  emitSessionUpdate();
  if (sse.isClosed()) return;
  eventBus.on(`event:${s.id}`, onEvent);
  eventBus.on('change', onChange);
 });

 app.get('/api/workspace/sessions/:id/files', async (req: any) => {
  const { s } = session(req);
  const scope = requireSessionScope(s);
  const q = z.object({ path: z.string().max(1024).optional() }).parse(req.query || {});
  const result = await inspectWorkspaceFiles(s.projectId, scope.id, q.path || '.');
  actor(req, s.projectId);
  return result;
 });

 app.get('/api/workspace/sessions/:id/file', async (req: any) => {
  const { s } = session(req);
  const scope = requireSessionScope(s);
  const q = z.object({ path: z.string().min(1).max(1024) }).parse(req.query || {});
  const result = await readWorkspaceScopedFile(s.projectId, scope.id, q.path);
  actor(req, s.projectId);
  return result;
 });

 app.get('/api/workspace/sessions/:id/diff', async (req: any) => {
  const { s } = session(req);
  const scope = requireSessionScope(s);
  const q = z.object({ path: z.string().max(1024).optional() }).parse(req.query || {});
  const result = await inspectWorkspaceDiff(s.projectId, scope.id, q.path);
  actor(req, s.projectId);
  return result;
 });

 app.post('/api/workspace/sessions/:id/messages', (req: any) => {
  const { s, userId, deviceId } = session(req, true);
  const b = z
   .object({
    message: text,
    connectionId: id,
    model: text,
    thinkingLevel: thinkingLevelSchema.optional(),
    allowEdits: z.boolean().default(false),
    allowCommands: z.boolean().default(false)
   })
   .parse(req.body);
  return startTurn(userId, deviceId, s.id, b);
 });

 app.patch('/api/workspace/turns/:turnId', (req: any) => {
  const t = get('workspaceTurns', req.params.turnId);
  if (!t) throw Object.assign(Error('Turn not found'), { statusCode: 404 });
  actor(req, t.projectId, true);
  const b = z.object({ errorDismissed: z.boolean() }).parse(req.body || {});
  return redact(put('workspaceTurns', { id: t.id, errorDismissed: b.errorDismissed }));
 });

 app.post('/api/workspace/sessions/:id/cancel', (req: any) => {
  const { s, userId, deviceId } = session(req, true);
  const b = z.object({ subtree: z.boolean().default(false) }).parse(req.body || {});
  return cancelSession(userId, deviceId, s.id, b.subtree).then(() => ({ ok: true }));
 });

 app.post('/api/workspace/sessions/:id/communicate', (req: any) => {
  const { s, userId, deviceId } = session(req, true);
  const b = z.object({ toSessionId: id, text }).parse(req.body);
  return communicate(userId, deviceId, s.id, b.toSessionId, b.text);
 });

 app.post('/api/workspace/approvals/:id', (req: any) => {
  const b = z.object({ approve: z.boolean() }).parse(req.body);
  return decideWorkspaceApproval(req.user.id, req.device.id, req.params.id, b.approve);
 });

 app.put('/api/workspace/sessions/:id/memory', (req: any) => {
  const { s, userId } = session(req, true);
  const b = z.object({ path: text, content: z.string().max(65536), revision: text }).parse(req.body);
  return redact(writeMemory(s, b.path, b.content, b.revision, userId, true));
 });

 app.get('/api/workspace/sessions/:id/memory', async (req: any) => {
  const { s } = session(req);
  await initializeMemory(get('projects', s.projectId)!);
  actor(req, s.projectId);
  return redact(readMemory(s));
 });

 app.get('/api/workspace/projects/:projectId/legacy-export', (req: any) => {
  actor(req, req.params.projectId);
  const kinds = [
   'projects',
   'repos',
   'agents',
   'projectThreads',
   'projectMessages',
   'projectRuns',
   'changes',
   'jobs',
   'comments',
   'reviews',
   'checks',
   'changePipelines'
  ];
  const result: Record<string, Row[]> = {};
  const belongs = (r: Row, kind: string) =>
   (kind === 'projects' ? r.id : r.projectId) === req.params.projectId ||
   (r.changeId && get('changes', r.changeId)?.projectId === req.params.projectId) ||
   (r.jobId && get('jobs', r.jobId)?.projectId === req.params.projectId);
  for (const kind of kinds) {
   result[kind] = all(kind)
    .filter((r) => belongs(r, kind))
    .map((r) => {
     const { secret, context, sessionFile, ...safe } = r;
     return safe as Row;
    });
  }
  // Export event history completely, not only the first 500 rows. Transcript files stay preserved on disk.
  const histories: Record<string, any[]> = {};
  for (const kind of ['jobs', 'projectRuns']) {
   for (const r of result[kind]) {
    let after = 0;
    histories[r.id] = [];
    for (;;) {
     const page = events(r.id, after);
     histories[r.id].push(...page);
     if (page.length < 500) break;
     after = page.at(-1)!.seq;
    }
   }
  }
  return redact({
   version: 1,
   policy: 'read-only additive legacy export; original Pi JSONL preserved in data directory',
   records: result,
   events: histories
  });
 });
}
