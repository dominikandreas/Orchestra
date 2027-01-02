import { listExternalOperations } from './external.js';
import { settingsCatalog, validateWorkerDefault, validateWorkerSettings, workerSettings } from './worker-routing.js';
import { attachmentSchema, IMAGE_BODY_LIMIT, imageSchema } from './routes/context.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  all,
  get,
  put,
  del,
  events,
  eventsPage,
  latestEventTimestamp,
  allEvents,
  maxEventSeq,
  eventBus,
  storeEpoch,
  storeRevision,
  eventsRevision,
  redact,
  admin,
  audit,
  GLOBAL_WORKSPACE_PROJECT_ID,
  type Row
} from './store.js';
import {
  makeEtag,
  openSseStream,
  sendNotModifiedIfMatch,
  summarizeAdminAction,
  summarizeJob,
  summarizePlugin,
  summarizeRelease,
  summarizeResource,
  summarizeTurn
} from './protocol.js';
import {
  isAllowedWorkspaceModel,
  recordModelContextWindow,
  usable,
  workspaceModelRuntime
} from './providers.js';
import {
  access,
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
  inspectWorkspaceDiff,
  virtualGlobalProject
} from './workspace-data.js';
import {
  createSession,
  sessionPublic,
  startTurn,
  cancelSession,
  deleteSession,
  editTurn,
  deleteTurn,
  forkSession,
  compactSession,
  getSessionTokensAndCompactions,
  communicate,
  recoverWorkspace,
  shutdownWorkspace,
  sandboxAvailability,
  decideWorkspaceApproval,
  THINKING_LEVELS
} from './workspace-runtime.js';
import { actionSchema, decideAction, draftPlugin, proposeAction } from './admin-control.js';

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

const boolFlagSchema = z.preprocess(
  (v) => (v === undefined || v === '' ? undefined : v),
  z
    .union([z.boolean(), z.enum(['1', '0', 'true', 'false'])])
    .optional()
    .transform((v) => v === true || v === '1' || v === 'true')
);

const optionalNonNegInt = z.preprocess(
  (v) => (v === undefined || v === '' ? undefined : v),
  z.coerce.number().int().min(0).optional()
);

const optionalPosInt = z.preprocess(
  (v) => (v === undefined || v === '' ? undefined : v),
  z.coerce.number().int().min(1).optional()
);

const sessionQuerySchema = z
  .object({
    after: optionalNonNegInt,
    before: optionalPosInt,
    tail: boolFlagSchema,
    eventsOnly: boolFlagSchema,
    includeSnapshot: boolFlagSchema
  })
  .superRefine((q, ctx) => {
    if (q.eventsOnly && q.includeSnapshot) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'eventsOnly and includeSnapshot cannot both be enabled'
      });
    }
    if (q.tail && (q.after !== undefined || q.before !== undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'tail cannot be combined with after or before'
      });
    }
    if (q.tail && q.eventsOnly) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'tail cannot be combined with eventsOnly'
      });
    }
    if (q.after !== undefined && q.before !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'after and before cannot both be specified'
      });
    }
    if (q.before !== undefined && q.includeSnapshot) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'before cannot be combined with includeSnapshot'
      });
    }
  });

const streamQuerySchema = z.object({
  after: z.preprocess((v) => (v === undefined || v === '' ? 0 : v), z.coerce.number().int().min(0)),
  snapshotVersion: z.preprocess(
    (v) => (v === undefined || v === '' ? undefined : v),
    z.string().min(1).max(128).optional()
  )
});

function sessionSnapshotVersion(sessionId: string, isAdminActor: boolean): string {
  return makeEtag(
    'ws-snap',
    storeEpoch,
    sessionId,
    isAdminActor ? 'a1' : 'a0',
    storeRevision(),
    eventsRevision()
  ).slice(1, -1);
}

function latestEventTimestamps(sessionIds: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const sessionId of sessionIds) {
    const lastCreated = latestEventTimestamp(sessionId);
    if (lastCreated) out.set(sessionId, lastCreated);
  }
  return out;
}

export function enrichWorkspaceSessions(
  rawSessions: Row[],
  now = Date.now()
): { sessions: Array<Record<string, any>>; latestEventTs: string } {
  if (rawSessions.length === 0) {
    return { sessions: [], latestEventTs: "" };
  }
  const sessionIds = new Set(rawSessions.map((s) => s.id));

  const pendingBySession = new Map<string, number>();
  for (const approval of all("workspaceApprovals")) {
    if (
      sessionIds.has(approval.sessionId) &&
      approval.status === "pending" &&
      (!approval.expires || approval.expires > now)
    ) {
      pendingBySession.set(approval.sessionId, (pendingBySession.get(approval.sessionId) || 0) + 1);
    }
  }

  const latestTurnBySession = new Map<string, string>();
  const turnCountBySession = new Map<string, number>();
  for (const turn of all("workspaceTurns")) {
    if (!sessionIds.has(turn.sessionId)) continue;
    turnCountBySession.set(turn.sessionId, (turnCountBySession.get(turn.sessionId) || 0) + 1);
    const ts = maxTimestamp(turn.updated, turn.created);
    const prev = latestTurnBySession.get(turn.sessionId);
    if (ts && (!prev || ts > prev)) {
      latestTurnBySession.set(turn.sessionId, ts);
    }
  }

  const latestEventBySession = latestEventTimestamps(rawSessions.map((s) => s.id));
  const sessions = rawSessions.map((s) => ({
    ...sessionPublic(s),
    ...(s.conversationScope ? { conversationScope: s.conversationScope } : {}),
    ...(s.changeId ? { changeId: s.changeId } : {}),
    turnCount: turnCountBySession.get(s.id) || 0,
    hasTurns: (turnCountBySession.get(s.id) || 0) > 0,
    pendingApprovalCount: pendingBySession.get(s.id) || 0,
    lastActivity: maxTimestamp(
      s.updated,
      s.created,
      latestTurnBySession.get(s.id),
      latestEventBySession.get(s.id)
    )
  }));
  const latestEventTs = maxTimestamp(...latestEventBySession.values());
  return { sessions, latestEventTs };
}

export function summarizeWorkspaceSession(s: Record<string, any>) {
  return {
    id: s.id,
    projectId: s.projectId,
    ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}),
    ...(s.forkedFromSessionId ? { forkedFromSessionId: s.forkedFromSessionId } : {}),
    title: s.title,
    ...(s.agentId ? { agentId: s.agentId } : {}),
    agentName: s.agentName,
    ...(s.scopeId ? { scopeId: s.scopeId } : {}),
    mode: s.mode,
    ...(s.permissionMode ? { permissionMode: s.permissionMode } : {}),
    status: s.status,
    pinned: Boolean(s.pinned),
    archived: Boolean(s.archived),
    ...(s.conversationScope ? { conversationScope: s.conversationScope } : {}),
    ...(s.changeId ? { changeId: s.changeId } : {}),
    ...(typeof s.turnCount === 'number' ? { turnCount: s.turnCount } : {}),
    ...(typeof s.hasTurns === 'boolean' ? { hasTurns: s.hasTurns } : {}),
    pendingApprovalCount: s.pendingApprovalCount || 0,
    lastActivity: s.lastActivity || s.updated || s.created || "",
    created: s.created,
    updated: s.updated
  };
}

function pendingApprovalsForSession(sessionId: string, now = Date.now()): Row[] {
  return all('workspaceApprovals').filter(
    (a) => a.sessionId === sessionId && a.status === 'pending' && (!a.expires || a.expires > now)
  );
}

function byNewestDate(a: Row, b: Row) {
  return String(b.updated || b.created || '').localeCompare(String(a.updated || a.created || ''));
}

function projectAdminActions(projectId: string, projectSessionIds: Set<string>): any[] {
  const actions = all('adminActions');
  if (projectId === GLOBAL_WORKSPACE_PROJECT_ID) {
    return actions.sort(byNewestDate).slice(0, 200).map(summarizeAdminAction);
  }
  return actions
    .filter(
      (a) =>
        a.projectId === projectId ||
        (a.workspaceSessionId && projectSessionIds.has(a.workspaceSessionId)) ||
        (a.action?.changeId && get('changes', a.action.changeId)?.projectId === projectId) ||
        (a.action?.repoId && get('repos', a.action.repoId)?.projectId === projectId)
    )
    .sort(byNewestDate)
    .slice(0, 200)
    .map(summarizeAdminAction);
}

function sessionAdminActions(s: Row): any[] {
  return all('adminActions')
    .filter(
      (a) =>
        a.workspaceSessionId === s.id ||
        (!a.workspaceSessionId && a.projectId === s.projectId)
    )
    .sort((a, b) => String(a.created || '').localeCompare(String(b.created || '')))
    .map(summarizeAdminAction);
}

function buildSessionSnapshotParts(s: Row, userId: string) {
  const actorUser = get('users', userId);
  const isAdminActor = Boolean(actorUser && admin(actorUser));
  const turns = all('workspaceTurns')
    .filter((t) => t.sessionId === s.id)
    .sort((a, b) => String(a.created || '').localeCompare(String(b.created || '')) || a.id.localeCompare(b.id))
    .map(summarizeTurn);
  const approvals = pendingApprovalsForSession(s.id);
  const { tokens, compactions } = getSessionTokensAndCompactions(s);
  const linkedJobs = {
    jobs: all('jobs')
      .filter((j) => j.workspaceSessionId === s.id)
      .sort(byNewestDate)
      .map(summarizeJob),
    pipelines: all('changePipelines')
      .filter((p) => p.workspaceSessionId === s.id)
      .sort(byNewestDate)
      .map((p) => ({
        id: p.id,
        changeId: p.changeId,
        repoId: p.repoId,
        status: p.status,
        stage: p.stage,
        mode: p.mode,
        currentJobId: p.currentJobId,
        error: p.error,
        updated: p.updated
      })),
    releases: isAdminActor
      ? all('releases')
          .filter((r) => r.workspaceSessionId === s.id)
          .sort(byNewestDate)
          .map(summarizeRelease)
      : []
  };

  return {
    session: sessionPublic(s),
    turns,
    approvals,
    linkedJobs,
    tokens,
    compactions,
    ...(isAdminActor ? { actions: sessionAdminActions(s) } : {})
  };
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

  const requireAdminActor = (req: any, write = false) => {
    return actor(req, GLOBAL_WORKSPACE_PROJECT_ID, write);
  };

  const session = (req: any, write = false) => {
    const s = get('workspaceSessions', req.params.id);
    if (!s) throw Object.assign(Error('Session not found'), { statusCode: 404 });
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

  app.get('/api/workspace/projects/:projectId', async (req: any, reply) => {
    const { userId } = actor(req, req.params.projectId);
    const isGlobal = req.params.projectId === GLOBAL_WORKSPACE_PROJECT_ID;
    const project = isGlobal ? virtualGlobalProject() : get('projects', req.params.projectId)!;
    const scopes = isGlobal
      ? []
      : mapRepositories(project.id).map((scope) => ({
          ...scope,
          auto: isAutoScope(scope)
        }));
    const projectSessions = all('workspaceSessions').filter((s) => s.projectId === project.id);
    const projectSessionIds = new Set(projectSessions.map((s) => s.id));

    const { sessions, latestEventTs } = enrichWorkspaceSessions(projectSessions);

    const agents = all('agents')
      .filter((a) => (isGlobal ? !a.projectId : !a.projectId || a.projectId === project.id))
      .map((a) => ({ id: a.id, name: a.name, description: a.description || '' }));

    const sandbox = isGlobal
      ? { available: false, reason: 'Sandbox mode is unavailable in global scope (use a scoped project session)' }
      : await sandboxAvailability();
    actor(req, req.params.projectId);

    const reqUser = get('users', userId);
    const isAdminActor = Boolean(reqUser && admin(reqUser));
    const etag = makeEtag(
      'ws-project',
      project.id,
      storeRevision(),
      latestEventTs,
      sandbox.available ? 's1' : 's0',
      isAdminActor ? 'a1' : 'a0'
    );
    if (sendNotModifiedIfMatch(req, reply, etag)) return;

    const skills = all('resources')
      .filter((r) => r.kind === 'skill' && r.active && (!r.projectId || r.projectId === project.id || isGlobal))
      .map(summarizeResource);
    const actions = isAdminActor ? projectAdminActions(project.id, projectSessionIds) : undefined;
    return redact({
      project,
      scopes,
      sessions,
      agents,
      skills,
      sandbox,
      ...(isAdminActor ? { actions } : {})
    });
  });

  app.get('/api/workspace/projects/:projectId/connections', async (req: any) => {
    const { userId } = actor(req, req.params.projectId);
    return all('connections')
      .filter((c) => usable(c.id, userId, req.params.projectId))
      .map((c) => ({ id: c.id, name: c.name, provider: c.provider }));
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
        .map((m) => {
          recordModelContextWindow(c.provider, m);
          return { id: m.id, name: m.name, reasoning: Boolean(m.reasoning) };
        });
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
    const project =
      req.params.projectId === GLOBAL_WORKSPACE_PROJECT_ID
        ? virtualGlobalProject()
        : get('projects', req.params.projectId)!;
    await initializeMemory(project);
    actor(req, req.params.projectId, false);
    return redact(readProjectMemory(project.id));
  });

  app.put('/api/workspace/projects/:projectId/memory', async (req: any) => {
    const { userId } = actor(req, req.params.projectId, true);
    const project =
      req.params.projectId === GLOBAL_WORKSPACE_PROJECT_ID
        ? virtualGlobalProject()
        : get('projects', req.params.projectId)!;
    await initializeMemory(project);
    actor(req, req.params.projectId, true);
    const b = z.object({ path: text, content: z.string().max(65536), revision: text }).parse(req.body || {});
    return redact(writeProjectMemory(project.id, b.path, b.content, b.revision, userId));
  });

  app.post('/api/workspace/projects/:projectId/sessions', async (req: any) => {
    const a = actor(req, req.params.projectId, true);
    const b = z
      .object({
        title: text.optional(),
        conversationScope: z.enum(['project', 'setup', 'observer']).optional(),
        scopeId: id.optional(),
        agentId: id.optional(),
        mode: z.enum(['host', 'sandbox']).default('host'),
        permissionMode: z.enum(['manual', 'yolo']).optional(),
        parentSessionId: id.optional(),
        workerModels: z.unknown().optional(),
        connectionId: id.optional(),
        model: text.optional(),
        thinkingLevel: thinkingLevelSchema.optional()
      })
      .parse(req.body);
    const workerModels = !b.parentSessionId && b.workerModels !== undefined
      ? await validateWorkerDefault(b.workerModels, a.userId, req.params.projectId)
      : undefined;
    return redact(sessionPublic(createSession(a.userId, a.deviceId, req.params.projectId, { ...b, workerModels })));
  });

  app.get('/api/workspace/sessions/:id', async (req: any, reply) => {
    const { s, userId } = session(req);
    const q = sessionQuerySchema.parse(req.query || {});
    const actorUser = get('users', userId)!;
    const isAdminActor = admin(actorUser);
    const currentMaxSeq = maxEventSeq(s.id);
    const evRev = eventsRevision();

    const mode = q.tail ? 'tail' : q.before !== undefined ? 'before' : 'after';
    const cursor = q.tail ? 'tail' : q.before !== undefined ? q.before : (q.after ?? 0);
    const isEventsOnly = q.tail
      ? false
      : q.eventsOnly
        ? true
        : q.includeSnapshot
          ? false
          : q.before !== undefined || (q.after !== undefined && q.after > 0);

    const rev = storeRevision();
    if (isEventsOnly) {
      const etag = makeEtag('ws-session-events', s.id, mode, cursor, rev, currentMaxSeq, evRev);
      if (sendNotModifiedIfMatch(req, reply, etag)) return;
      const page =
        mode === 'before'
          ? eventsPage(s.id, { before: q.before })
          : eventsPage(s.id, { after: q.after ?? 0 });
      return redact({
        events: page.events,
        next: page.next,
        hasMore: page.hasMore,
        ...(mode === 'before' ? { before: page.before, hasOlder: page.hasOlder } : {})
      });
    }
    const etag = makeEtag(
      'ws-session',
      s.id,
      mode,
      cursor,
      rev,
      currentMaxSeq,
      evRev,
      isAdminActor ? 'a1' : 'a0'
    );
    if (sendNotModifiedIfMatch(req, reply, etag)) return;
    const page = q.tail
      ? eventsPage(s.id, { tail: true })
      : eventsPage(s.id, { after: q.after ?? 0 });
    const snapshotVersion = sessionSnapshotVersion(s.id, isAdminActor);
    return redact({
      ...buildSessionSnapshotParts(s, userId),
      snapshotVersion,
      externalOperations: await listExternalOperations(actorUser, { workspaceSessionId: s.id, limit: 50 }),
      events: page.events,
      next: page.next,
      hasMore: page.hasMore,
      ...(q.tail ? { before: page.before, hasOlder: page.hasOlder } : {})
    });
  });

  app.get('/api/workspace/sessions/:id/worker-models', async (req: any) => {
    const { s, userId } = session(req, true);
    const connections = await settingsCatalog(userId, s.projectId);
    session(req, true);
    return { settings: workerSettings(s.id), connections };
  });

  app.put('/api/workspace/sessions/:id/worker-models', async (req: any) => {
    const { s, userId } = session(req, true);
    const settings = await validateWorkerSettings(req.body, userId, s.projectId);
    const fresh = session(req, true).s;
    if (fresh.projectId !== s.projectId) throw Object.assign(Error('Chat scope changed'), {statusCode:409});
    put('workspaceSessions', { id: s.id, workerModels: settings });
    return { settings };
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
      const connection = usable(b.connectionId, userId, s.projectId);
      if (!connection) {
        throw Error('Choose a connected provider available to this project');
      }
      patch.connectionId = b.connectionId;
      if (b.permissionMode === undefined && connection.provider === 'agy' && s.mode === 'host' && s.permissionMode !== 'yolo') {
        const u = get('users', userId);
        if (u && admin(u)) {
          patch.permissionMode = 'yolo';
          audit(userId, 'workspace.mode.yolo', s.id);
        }
      }
    }
    if (b.model !== undefined) patch.model = b.model;
    if (b.thinkingLevel !== undefined) patch.thinkingLevel = b.thinkingLevel;
    const updated = Object.keys(patch).length > 0 ? put('workspaceSessions', { id: s.id, ...patch }) : s;
    return redact(sessionPublic(updated));
  });

  app.delete('/api/workspace/sessions/:id', async (req: any) => {
    const { s, userId, deviceId } = session(req, true);
    return await deleteSession(userId, deviceId, s.id);
  });

  app.post('/api/workspace/sessions/:id/fork', async (req: any) => {
    const { s, userId, deviceId } = session(req, true);
    const b = z
      .object({
        title: z.string().trim().min(1).max(200).optional(),
        upToTurnId: id.optional()
      })
      .default({})
      .parse(req.body || {});
    return redact(await forkSession(userId, deviceId, s.id, b));
  });

  app.post('/api/workspace/sessions/:id/compact', async (req: any) => {
    const { s, userId, deviceId } = session(req, true);
    const b = z
      .object({
        instructions: z.string().max(4000).optional(),
        connectionId: id.optional(),
        model: text.optional()
      })
      .default({})
      .parse(req.body || {});
    return redact(await compactSession(userId, deviceId, s.id, b));
  });

  app.get('/api/workspace/sessions/:id/stream', (req: any, reply) => {
    const { s, userId, deviceId } = session(req);
    const { after, snapshotVersion: clientSnapshotVersion } = streamQuerySchema.parse(req.query || {});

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
      const actorUser = get('users', userId);
      const isAdminActor = Boolean(actorUser && admin(actorUser));
      sse.send(
        redact({
          ...buildSessionSnapshotParts(fresh, userId),
          snapshotVersion: sessionSnapshotVersion(fresh.id, isAdminActor)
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
      if (ev.type === 'compaction') {
        if (!updateTimer) {
          updateTimer = setTimeout(emitSessionUpdate, 50);
          updateTimer.unref?.();
        }
      }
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

      const actorUser = get('users', userId);
      const isAdminActor = Boolean(actorUser && admin(actorUser));
      let relevant = false;
      if (ev.kind === 'workspaceSessions' && ev.id === s.id) {
        relevant = true;
      } else if (ev.kind === 'workspaceTurns') {
        const turnSessionId = ev.sessionId || get('workspaceTurns', ev.id)?.sessionId;
        if (turnSessionId === s.id) relevant = true;
      } else if (ev.kind === 'workspaceApprovals') {
        const approvalSessionId = ev.sessionId || get('workspaceApprovals', ev.id)?.sessionId;
        if (approvalSessionId === s.id) relevant = true;
      } else if (ev.kind === 'jobs' || ev.kind === 'changePipelines') {
        const wsId = ev.workspaceSessionId || get(ev.kind, ev.id)?.workspaceSessionId;
        if (wsId === s.id) relevant = true;
      } else if (ev.kind === 'adminActions' && isAdminActor) {
        const act = get('adminActions', ev.id);
        const wsId = ev.workspaceSessionId || act?.workspaceSessionId;
        const projId = ev.projectId || act?.projectId;
        if (wsId === s.id || (!wsId && projId === s.projectId)) {
          relevant = true;
        }
      } else if (ev.kind === 'releases' && isAdminActor) {
        const wsId = ev.workspaceSessionId || get('releases', ev.id)?.workspaceSessionId;
        if (
          wsId === s.id ||
          all('adminActions').some(
            (a) =>
              (a.workspaceSessionId === s.id || (!a.workspaceSessionId && a.projectId === s.projectId)) &&
              a.action?.deploymentId === ev.id
          )
        ) {
          relevant = true;
        }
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
    let replayedAny = false;
    for (;;) {
      if (sse.isClosed() || !isAuthorized()) {
        sse.close();
        return;
      }
      const page = events(s.id, cursor);
      for (const ev of page) {
        if (ev.seq <= lastSeq) continue;
        lastSeq = ev.seq;
        replayedAny = true;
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
    const actorUser = get('users', userId);
    const isAdminActor = Boolean(actorUser && admin(actorUser));
    const currentSnapshotVersion = sessionSnapshotVersion(s.id, isAdminActor);
    const currentMax = maxEventSeq(s.id);
    const clientCurrent = Boolean(
      clientSnapshotVersion &&
        clientSnapshotVersion === currentSnapshotVersion &&
        !replayedAny &&
        lastSeq >= currentMax
    );
    if (!clientCurrent) {
      emitSessionUpdate();
    }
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

  app.post('/api/workspace/sessions/:id/messages', { bodyLimit: IMAGE_BODY_LIMIT }, (req: any) => {
    const { s, userId, deviceId } = session(req, true);
    const b = z
      .object({
        message: z.string().max(20000).optional().default(''),
        connectionId: id,
        model: text,
        thinkingLevel: thinkingLevelSchema.optional(),
        allowEdits: z.boolean().default(false),
        allowCommands: z.boolean().default(false),
        images: z.array(imageSchema).max(10).optional(),
        attachments: z.array(attachmentSchema).max(10).optional()
      })
      .refine((v) => Boolean(v.message.trim() || v.images?.length || v.attachments?.length), {
        message: 'Provide a message, image, or attachment'
      })
      .parse(req.body);
    return redact(summarizeTurn(startTurn(userId, deviceId, s.id, b)));
  });

  app.patch('/api/workspace/sessions/:id/turns/:turnId', (req: any) => {
    const { s, userId, deviceId } = session(req, true);
    const b = z
      .object({
        message: text.optional(),
        text: text.optional()
      })
      .refine((v) => v.message !== undefined || v.text !== undefined, {
        message: 'Provide updated message text'
      })
      .parse(req.body || {});
    return redact(editTurn(userId, deviceId, s.id, req.params.turnId, (b.message ?? b.text)!));
  });

  app.delete('/api/workspace/sessions/:id/turns/:turnId', (req: any) => {
    const { s, userId, deviceId } = session(req, true);
    return deleteTurn(userId, deviceId, s.id, req.params.turnId);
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

  // Unified administrator action routes
  app.get('/api/workspace/actions', (req: any, reply) => {
    requireAdminActor(req, false);
    const q = z
      .object({
        projectId: id.optional(),
        workspaceSessionId: id.optional(),
        status: z.string().max(40).optional(),
        limit: z.coerce.number().int().min(1).max(500).default(200)
      })
      .parse(req.query || {});
    const etag = makeEtag(
      'ws-actions',
      storeRevision(),
      q.projectId || '',
      q.workspaceSessionId || '',
      q.status || '',
      q.limit
    );
    if (sendNotModifiedIfMatch(req, reply, etag)) return;
    let rows = all('adminActions');
    if (q.projectId) rows = rows.filter((a) => a.projectId === q.projectId);
    if (q.workspaceSessionId) rows = rows.filter((a) => a.workspaceSessionId === q.workspaceSessionId);
    if (q.status) rows = rows.filter((a) => a.status === q.status);
    rows = rows.sort(byNewestDate).slice(0, q.limit);
    return redact({ actions: rows.map(summarizeAdminAction) });
  });

  app.post('/api/workspace/actions', (req: any) => {
    const { userId } = requireAdminActor(req, true);
    const b = z
      .object({
        reason: text,
        action: z.unknown(),
        workspaceSessionId: id.optional(),
        workspaceTurnId: id.optional(),
        projectId: id.optional()
      })
      .parse(req.body || {});
    const parsedAction = actionSchema.parse(b.action);
    if (parsedAction.kind === 'extension_enable' || parsedAction.kind === 'extension_disable') {
      const p = get('adminPlugins', parsedAction.pluginId);
      if (!p || p.digest !== parsedAction.digest) throw Object.assign(Error('Extension not found or digest mismatch'), { statusCode: 400 });
    }
    const act = proposeAction(userId, b.reason, parsedAction, {
      workspaceSessionId: b.workspaceSessionId,
      workspaceTurnId: b.workspaceTurnId,
      projectId: b.projectId
    });
    return redact(summarizeAdminAction(act));
  });

  app.get('/api/workspace/actions/:id/log', (req: any, reply) => {
    requireAdminActor(req, false);
    const a = get('adminActions', req.params.id);
    if (!a) throw Object.assign(Error('Action not found'), { statusCode: 404 });
    if (sendNotModifiedIfMatch(req, reply, makeEtag('ws-action-log', a.id, a.updated, a.status))) return;
    return redact({ id: a.id, log: a.log || '', error: a.error || '' });
  });

  app.post('/api/workspace/actions/:id/decision', async (req: any) => {
    const { userId } = requireAdminActor(req, true);
    const b = z.object({ decision: z.enum(['approve', 'reject']) }).parse(req.body || {});
    const updated = await decideAction(req.params.id, b.decision, userId);
    return redact(summarizeAdminAction(updated));
  });

  app.delete('/api/workspace/actions/:id', (req: any) => {
    const { userId } = requireAdminActor(req, true);
    const a = get('adminActions', req.params.id);
    if (!a) throw Object.assign(Error('Action not found'), { statusCode: 404 });
    if (a.status === 'running') throw Object.assign(Error('Cannot delete a running admin action'), { statusCode: 409 });
    del('adminActions', req.params.id);
    audit(userId, 'admin_action.delete', req.params.id);
    return { ok: true, id: req.params.id };
  });

  app.get('/api/workspace/plugins', (req: any, reply) => {
    requireAdminActor(req, false);
    const etag = makeEtag('ws-plugins', storeRevision());
    if (sendNotModifiedIfMatch(req, reply, etag)) return;
    return redact({ plugins: all('adminPlugins').map(summarizePlugin) });
  });

  app.post('/api/workspace/plugins', (req: any) => {
    const { userId } = requireAdminActor(req, true);
    const b = z.object({ name: z.string().trim().min(1).max(160), content: z.string().min(1).max(200000) }).parse(req.body || {});
    return redact(summarizePlugin(draftPlugin(userId, b)));
  });

  app.put('/api/workspace/sessions/:id/memory', (req: any) => {
    const { s, userId } = session(req, true);
    const b = z.object({ path: text, content: z.string().max(65536), revision: text }).parse(req.body);
    return redact(writeMemory(s, b.path, b.content, b.revision, userId, true));
  });

  app.get('/api/workspace/sessions/:id/memory', async (req: any) => {
    const { s } = session(req);
    const projectOrVirtual =
      s.projectId === GLOBAL_WORKSPACE_PROJECT_ID ? virtualGlobalProject() : get('projects', s.projectId)!;
    await initializeMemory(projectOrVirtual);
    actor(req, s.projectId);
    return redact(readMemory(s));
  });

  app.get('/api/workspace/projects/:projectId/legacy-export', (req: any, reply) => {
    actor(req, req.params.projectId);
    if (req.params.projectId === GLOBAL_WORKSPACE_PROJECT_ID) {
      return reply.code(400).send({ error: 'Legacy export is only available for concrete projects' });
    }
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
        histories[r.id] = allEvents(r.id);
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
