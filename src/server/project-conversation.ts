import type { WorkerSettings } from '../shared/worker-models.js';
import { settingsCatalog, validateWorkerDefault, validateWorkerSettings, workerSettings } from './worker-routing.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  all,
  allEvents,
  eventBus,
  get,
  maxEventSeq,
  put,
  redact,
  type Row
} from './store.js';
import {
  coalesceEvents,
  compactImages,
  makeEtag,
  openSseStream,
  sendNotModifiedIfMatch,
  summarizeAttachments,
  summarizeMessage,
  summarizeTurn
} from './protocol.js';
import {
  access,
  canonicalConversationId,
  canonicalConversationTitle,
  ensureCanonicalConversationSession,
  scoped
} from './workspace-data.js';

export { canonicalConversationId, canonicalConversationTitle, ensureCanonicalConversationSession };
import {
  cancelSession,
  sessionPublic,
  startTurn,
  THINKING_LEVELS
} from './workspace-runtime.js';

export const projectMessageSchema = z.object({
  message: z.string().trim().min(1).max(20000),
  connectionId: z.string().uuid(),
  model: z.string().trim().min(1),
  thinkingLevel: z.enum(THINKING_LEVELS).default('off')
});

const IGNORED_STREAM_EVENTS = new Set(['usage', 'status', 'session', 'user', 'context']);

/**
 * A canonical conversation belongs to a project or change, shared across operators and backed by workspaceSessions.
 * Reads (write=false) never create the backing row: they return the persisted session when one exists and a
 * transient, non-persisted stub otherwise, so merely viewing a change/project conversation (or its ETag) does not
 * add a row to CHATS. Writes (write=true, first user message) lazily create the canonical session.
 */
export function projectConversationSession(
  userId: string,
  deviceId: string,
  projectId: string,
  changeId?: string,
  write = false,
  workerModels?: WorkerSettings
): Row {
  access(userId, deviceId, projectId, write);
  if (changeId) scoped('changes', changeId, projectId);
  if (write) return ensureCanonicalConversationSession(projectId, changeId, userId, workerModels);
  return peekProjectConversationSession(projectId, changeId);
}

/** Sentinel timestamps for the transient peek stub: fixed so repeated reads of a
 * virgin conversation return a stable body under the stable missing-row ETag. */
export const PEEK_STUB_TIMESTAMP = '1970-01-01T00:00:00.000Z';

/** Read-only lookup of the canonical session: returns the persisted row, or a transient stub when none exists. */
export function peekProjectConversationSession(projectId: string, changeId?: string): Row {
  const id = canonicalConversationId(projectId, changeId);
  const existing = get('workspaceSessions', id);
  if (existing) return existing;
  const conversationScope = changeId ? 'change' : 'project';
  return {
    created: PEEK_STUB_TIMESTAMP,
    updated: PEEK_STUB_TIMESTAMP,
    id,
    projectId,
    ...(changeId ? { changeId } : {}),
    conversationScope,
    agentId: 'orchestra',
    agentName: 'Orchestra',
    identity: 'You are Orchestra, the Project Assistant orchestrating subagents, reviews, merges, and deployments.',
    title: canonicalConversationTitle(projectId, changeId),
    mode: 'host',
    permissionMode: 'manual',
    status: 'idle',
    thinkingLevel: 'off'
  } as Row;
}

export function projectConversationTag(
  userId: string,
  deviceId: string,
  projectId: string,
  changeId?: string,
  view?: string
): string {
  access(userId, deviceId, projectId, false);
  if (changeId) scoped('changes', changeId, projectId);
  const session = peekProjectConversationSession(projectId, changeId);
  const persisted = get('workspaceSessions', session.id);
  // A missing row means a virgin conversation: synthesize a stable ETag without creating the row.
  if (!persisted) return makeEtag('proj-conv', view || 'full', session.id, 'empty');
  const turns = all('workspaceTurns').filter((t) => t.sessionId === session.id);
  const latestSeq = maxEventSeq(session.id);
  return makeEtag(
    'proj-conv',
    view || 'full',
    session.updated,
    turns.map((t) => `${t.id}:${t.status}:${t.updated}`),
    latestSeq
  );
}

function eventTurnId(ev: any): string | undefined {
  return typeof ev?.data?.turnId === 'string' && ev.data.turnId ? ev.data.turnId : undefined;
}

function extractResultText(ev: any): string | undefined {
  if (!ev) return undefined;
  if (typeof ev.data === 'string') return ev.data;
  if (typeof ev.data?.text === 'string') return ev.data.text;
  return undefined;
}

export function projectConversation(
  userId: string,
  deviceId: string,
  projectId: string,
  changeId?: string,
  options: { summary?: boolean } = {}
) {
  access(userId, deviceId, projectId, false);
  if (changeId) scoped('changes', changeId, projectId);
  const stored = peekProjectConversationSession(projectId, changeId);
  const pub = sessionPublic(stored);
  const turns = all('workspaceTurns')
    .filter((t) => t.sessionId === stored.id)
    .sort((a, b) => String(a.created || '').localeCompare(String(b.created || '')) || a.id.localeCompare(b.id));

  const sessionEvents = allEvents(stored.id);
  const eventsByTurn = new Map<string, any[]>();
  const fallbackTurnId = turns.at(-1)?.id;
  for (const ev of sessionEvents) {
    if (ev.type === 'user' || ev.type === 'context') continue;
    const tid = eventTurnId(ev) || fallbackTurnId;
    if (!tid) continue;
    const list = eventsByTurn.get(tid) || [];
    list.push(ev);
    eventsByTurn.set(tid, list);
  }

  const messages: Record<string, any>[] = [];
  const runs: Record<string, any>[] = [];

  for (const turn of turns) {
    if (!turn.isRestartContinuation && !turn.resumedFromTurnId) {
      messages.push({
        id: `user-${turn.id}`,
        threadId: stored.id,
        sessionId: stored.id,
        projectId: stored.projectId,
        ...(stored.changeId ? { changeId: stored.changeId } : {}),
        authorId: turn.authorId,
        role: 'user',
        text: String(turn.message || ''),
        ...(turn.watchId ? { watchId: turn.watchId } : {}),
        ...(turn.images !== undefined ? { images: compactImages(turn.images) } : {}),
        ...(turn.attachments !== undefined ? { attachments: summarizeAttachments(turn.attachments) } : {}),
        created: turn.created,
        updated: turn.updated
      });
    }

    const rawTurnEvents = eventsByTurn.get(turn.id) || [];
    const resultEv = rawTurnEvents.findLast((e) => e.type === 'result');
    const finalized = turn.status === 'completed' || Boolean(resultEv);
    if (finalized) {
      const assistantText = extractResultText(resultEv) || 'Tools completed.';
      const ts = resultEv?.created || turn.updated || turn.created;
      messages.push({
        id: `assistant-${turn.id}`,
        threadId: stored.id,
        sessionId: stored.id,
        projectId: stored.projectId,
        ...(stored.changeId ? { changeId: stored.changeId } : {}),
        role: 'assistant',
        text: assistantText,
        runId: turn.id,
        turnId: turn.id,
        created: ts,
        updated: ts
      });
    }

    let runEvents = rawTurnEvents;
    let maxSeq: number | undefined;
    if (options.summary) {
      const coalesced = coalesceEvents(rawTurnEvents, {
        stripNoise: true,
        dropFinalDuplicates: true,
        allowDeltaObjects: true
      });
      maxSeq = coalesced.maxSeq;
      runEvents = finalized
        ? coalesced.events.filter((e) => e.type !== 'text' && e.type !== 'result')
        : coalesced.events;
    }

    runs.push({
      id: turn.id,
      threadId: stored.id,
      sessionId: stored.id,
      projectId: stored.projectId,
      ...(stored.changeId ? { changeId: stored.changeId } : {}),
      authorId: turn.authorId,
      status: turn.status,
      title: String(turn.message || '').slice(0, 90),
      connectionId: turn.connectionId,
      model: turn.model,
      thinkingLevel: turn.thinkingLevel,
      ...(turn.watchId ? { watchId: turn.watchId } : {}),
      ...(turn.watchDepth !== undefined ? { watchDepth: turn.watchDepth } : {}),
      ...(turn.resumedFromTurnId
        ? { resumedFromTurnId: turn.resumedFromTurnId, resumedFromRunId: turn.resumedFromTurnId }
        : {}),
      ...(turn.continuedByTurnId
        ? { continuedByTurnId: turn.continuedByTurnId, continuedByRunId: turn.continuedByTurnId }
        : {}),
      ...(turn.isRestartContinuation ? { isRestartContinuation: true } : {}),
      ...(turn.error !== undefined ? { error: turn.error } : {}),
      created: turn.created,
      updated: turn.updated,
      events: runEvents,
      ...(options.summary ? { maxSeq } : {})
    });
  }

  return redact({
    newConversation: !get('workspaceSessions', stored.id),
    thread: pub,
    session: pub,
    turns: options.summary ? turns.map(summarizeTurn) : turns,
    messages: options.summary ? messages.map((m) => summarizeMessage(m as Row)) : messages,
    runs
  });
}

export function startProjectConversationTurn(
  userId: string,
  deviceId: string,
  projectId: string,
  changeId: string | undefined,
  input: unknown,
  workerModels?: WorkerSettings
) {
  access(userId, deviceId, projectId, true);
  if (changeId) scoped('changes', changeId, projectId);
  const b = projectMessageSchema.parse(input);
  const session = projectConversationSession(userId, deviceId, projectId, changeId, true, workerModels);
  const turn = startTurn(userId, deviceId, session.id, {
    message: b.message,
    connectionId: b.connectionId,
    model: b.model,
    thinkingLevel: b.thinkingLevel,
    allowEdits: false,
    allowCommands: false
  });
  return redact({
    ...summarizeTurn(turn),
    threadId: session.id
  });
}

export async function stopProjectConversationTurn(
  userId: string,
  deviceId: string,
  projectId: string,
  changeId?: string
) {
  // Stop requires write access even when the canonical row was never created: a
  // read-only operator stopping a virgin conversation must still get a 403, not a
  // silent {ok:true}. The row itself is never created here (get-only lookup below).
  access(userId, deviceId, projectId, true);
  if (changeId) scoped('changes', changeId, projectId);
  const session = get('workspaceSessions', canonicalConversationId(projectId, changeId));
  // Stopping a conversation that was never started is a no-op: never create a row on the way out.
  if (!session) return { ok: true };
  await cancelSession(userId, deviceId, session.id, false);
  return { ok: true };
}

/** Register canonical project and change conversation routes backed by Workspace sessions. */
export function registerProjectConversationRoutes(app: FastifyInstance) {
  for (const kind of ['projects', 'changes'] as const) {
    const scope = (req: any) => {
      if (!req.user?.id || !req.device?.id) {
        throw Object.assign(Error('Authentication required'), { statusCode: 401 });
      }
      const row = get(kind, req.params.id);
      if (!row) throw Object.assign(Error('Not found'), { statusCode: 404 });
      return {
        userId: req.user.id as string,
        deviceId: req.device.id as string,
        projectId: (kind === 'projects' ? row.id : row.projectId) as string,
        changeId: kind === 'changes' ? (row.id as string) : undefined
      };
    };

    const path = `/api/${kind}/:id/conversation`;

    app.get(path, (req: any, reply) => {
      const s = scope(req);
      const summary = req.query?.view === 'summary';
      const etag = projectConversationTag(s.userId, s.deviceId, s.projectId, s.changeId, summary ? 'summary' : 'full');
      if (sendNotModifiedIfMatch(req, reply, etag)) return;
      return projectConversation(s.userId, s.deviceId, s.projectId, s.changeId, { summary });
    });

    app.get(path + '/worker-models', async (req: any) => {
      const s = scope(req);
      access(s.userId, s.deviceId, s.projectId, true);
      const connections = await settingsCatalog(s.userId, s.projectId);
      access(s.userId, s.deviceId, s.projectId, true);
      const fresh = projectConversationSession(s.userId, s.deviceId, s.projectId, s.changeId);
      return { settings: workerSettings(fresh.id), connections, newConversation: !get('workspaceSessions', fresh.id) };
    });

    app.put(path + '/worker-models', async (req: any) => {
      const s = scope(req);
      access(s.userId, s.deviceId, s.projectId, true);
      const settings = await validateWorkerSettings(req.body, s.userId, s.projectId);
      const currentScope = scope(req);
      if (currentScope.projectId !== s.projectId) throw Object.assign(Error('Chat scope changed'), {statusCode:409});
      const fresh = projectConversationSession(s.userId, s.deviceId, s.projectId, s.changeId, true);
      put('workspaceSessions', { id: fresh.id, workerModels: settings });
      return { settings };
    });

    app.get(path + '/events', (req: any, reply) => {
      const s = scope(req);
      // Resolve the deterministic canonical id without creating the row: merely
      // subscribing to a change conversation must not add a row to CHATS.
      const sessionId = canonicalConversationId(s.projectId, s.changeId);

      const isAuthorized = () => {
        try {
          access(s.userId, s.deviceId, s.projectId, false);
          if (s.changeId) scoped('changes', s.changeId, s.projectId);
          return true;
        } catch {
          return false;
        }
      };

      const onSessionEvent = (ev: any) => {
        if (sse.isClosed()) return;
        if (!isAuthorized()) {
          sse.close();
          return;
        }
        if (!ev || IGNORED_STREAM_EVENTS.has(ev.type)) return;
        const activeTurn = all('workspaceTurns')
          .filter((t) => t.sessionId === sessionId)
          .sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')))[0];
        const runId = eventTurnId(ev) || activeTurn?.id;
        sse.send(
          {
            runId,
            sessionId: sessionId,
            seq: ev.seq,
            job: ev.job,
            type: ev.type,
            data: redact(ev.data),
            created: ev.created
          },
          'run_event',
          ev.seq
        );
      };

      const onChange = (ev: any) => {
        if (sse.isClosed() || !ev) return;
        if (
          (ev.kind === 'users' && ev.id === s.userId) ||
          (ev.kind === 'devices' && ev.id === s.deviceId) ||
          (ev.kind === 'projects' && ev.id === s.projectId) ||
          (s.changeId && ev.kind === 'changes' && ev.id === s.changeId)
        ) {
          if (!isAuthorized()) {
            sse.close();
            return;
          }
        }
        if (ev.kind === 'workspaceSessions' && ev.id === sessionId) {
          sse.send({ revision: ev.revision, kind: ev.kind, id: ev.id, sessionId: sessionId }, 'conversation_update', ev.revision);
        } else if (ev.kind === 'workspaceTurns') {
          const turnSessionId = ev.sessionId || get('workspaceTurns', ev.id)?.sessionId;
          if (turnSessionId === sessionId) {
            sse.send({ revision: ev.revision, kind: ev.kind, id: ev.id, sessionId: sessionId }, 'conversation_update', ev.revision);
          }
        }
      };

      const sse = openSseStream(
        reply,
        20000,
        () => {
          eventBus.off(`event:${sessionId}`, onSessionEvent);
          eventBus.off('change', onChange);
        },
        isAuthorized
      );

      eventBus.on(`event:${sessionId}`, onSessionEvent);
      eventBus.on('change', onChange);
      sse.send({ threadId: sessionId, sessionId: sessionId }, 'ready');
    });

    app.post(path, async (req: any) => {
      const s = scope(req);
      access(s.userId, s.deviceId, s.projectId, true);
      if (s.changeId) scoped('changes', s.changeId, s.projectId);
      projectMessageSchema.parse(req.body);
      let workerModels: WorkerSettings | undefined;
      if (req.body?.workerModels !== undefined && !get('workspaceSessions', canonicalConversationId(s.projectId, s.changeId))) {
        workerModels = await validateWorkerDefault(req.body.workerModels, s.userId, s.projectId);
      }
      // Creation checks existence again after async validation; never patch an existing chat.
      return startProjectConversationTurn(s.userId, s.deviceId, s.projectId, s.changeId, req.body, workerModels);
    });

    app.post(path + '/stop', (req: any) => {
      const s = scope(req);
      return stopProjectConversationTurn(s.userId, s.deviceId, s.projectId, s.changeId);
    });
  }
}
