import type { WorkerSettings } from '../shared/worker-models.js';
import { all, get, put, event, redact, admin, GLOBAL_WORKSPACE_PROJECT_ID, type Row } from './store.js';
import { summarizeAttachments } from './protocol.js';
import { summarizeImagesForAgent } from './agent-context.js';
import { registerWatchHandler, setWatchKindActive } from './agent-jobs.js';
import { usable } from './providers.js';
import { access, scoped } from './workspace-data.js';

export type WorkspaceImageInput = {
  type: 'image';
  data: string;
  mimeType: string;
  name?: string;
  url?: string;
};

export type WorkspaceAttachmentInput = {
  name: string;
  size?: number;
  type?: string;
  data: string;
};

export type ActiveTurnState = {
  abort: AbortController;
  session?: any;
  promise?: Promise<void>;
};

export const active = new Map<string, ActiveTurnState>();
export const mutatingSessions = new Set<string>();
let closing = false;
let pumpTrigger: (() => void) | undefined;

export function isClosing() {
  return closing;
}

export function setClosing(value: boolean) {
  closing = value;
}

export function registerPumpTrigger(fn: () => void) {
  pumpTrigger = fn;
}

export function triggerPump() {
  pumpTrigger?.();
}

export async function waitForActiveDrain(timeoutMs = 3000) {
  const promises = [...active.values()].map((a) => a.promise).filter((p): p is Promise<void> => Boolean(p));
  if (!promises.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(promises),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

import { THINKING_LEVELS, type ThinkingLevel } from '../shared/constants.js';
export { THINKING_LEVELS, type ThinkingLevel };

export function validateThinkingLevel(value?: string): ThinkingLevel | undefined {
  if (value === undefined) return undefined;
  if (!(THINKING_LEVELS as readonly string[]).includes(value)) throw Error('Invalid thinking effort');
  return value as ThinkingLevel;
}

export const sessionPublic = (s: Row) => {
  const { sessionFile, ...rest } = s;
  return rest;
};

function deriveSessionTitle(message: string): string | undefined {
  const firstLine = message
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*#+\s*/, '').replace(/\s+/g, ' ').trim())
    .find((line) => line.length > 0);
  if (!firstLine) return undefined;
  const safe = String(redact(firstLine));
  if (safe.length <= 72) return safe;
  return `${safe.slice(0, 71).trimEnd()}…`;
}

export function createSession(
  userId: string,
  deviceId: string,
  projectId: string,
  input: {
    title?: string;
    conversationScope?: 'project' | 'change' | 'setup' | 'observer';
    scopeId?: string;
    agentId?: string;
    mode?: string;
    permissionMode?: string;
    parentSessionId?: string;
    workerModels?: WorkerSettings;
    connectionId?: string;
    model?: string;
    thinkingLevel?: string;
  }
) {
  const user = access(userId, deviceId, projectId, true);
  const isGlobal = projectId === GLOBAL_WORKSPACE_PROJECT_ID;
  if (isGlobal && input.scopeId) {
    throw Object.assign(Error('Global workspace does not support subproject scopes'), { statusCode: 400 });
  }
  if (input.scopeId) scoped('workspaceScopes', input.scopeId, projectId);
  let parent: Row | undefined;
  if (input.parentSessionId) {
    parent = scoped('workspaceSessions', input.parentSessionId, projectId);
    let depth = 0,
      c: Row | undefined = parent;
    while (c) {
      if (++depth > 6) throw Error('Session nesting limit reached');
      c = c.parentSessionId ? get('workspaceSessions', c.parentSessionId) : undefined;
    }
    if (all('workspaceSessions').filter((s) => s.parentSessionId === parent!.id).length >= 20) {
      throw Error('Child session limit reached');
    }
  }
  const agentId = input.agentId || parent?.agentId || 'orchestra';
  const agent = agentId === 'orchestra' ? undefined : get('agents', agentId);
  if (
    agentId !== 'orchestra' &&
    (!agent || (isGlobal ? Boolean(agent.projectId) : agent.projectId && agent.projectId !== projectId))
  ) {
    throw Object.assign(Error(isGlobal ? 'Global workspace only supports workspace-wide agents' : 'Identity outside project'), { statusCode: 400 });
  }
  const mode = input.mode || parent?.mode || 'host';
  if (!['host', 'sandbox'].includes(mode)) throw Error('Invalid execution mode');
  if (isGlobal && mode === 'sandbox') {
    throw Object.assign(Error('Sandbox mode is not available in __global__ (use a scoped project session)'), {
      statusCode: 400
    });
  }
  if (input.connectionId && !usable(input.connectionId, userId, projectId)) {
    throw Error('Choose a connected provider available to this project');
  }
  const connectionId = input.connectionId || (input.model === undefined ? parent?.connectionId : undefined);
  const isAgyConnection = Boolean(connectionId && get('connections', connectionId)?.provider === 'agy');
  // An explicit Agy selection overrides a parent's default; an inherited selection does not.
  const defaultToYolo = isAgyConnection && mode === 'host' && admin(user) && (Boolean(input.connectionId) || !parent?.permissionMode);
  const inheritedPermission = mode === 'sandbox' ? undefined : parent?.permissionMode;
  const permissionMode = input.permissionMode ?? (defaultToYolo ? 'yolo' : inheritedPermission || 'manual');
  if (!['manual', 'yolo'].includes(permissionMode)) throw Error('Invalid permission mode');
  if (permissionMode === 'yolo' && !admin(user)) throw Object.assign(Error('Only administrators can enable YOLO mode'), { statusCode: 403 });
  const model = input.model?.trim() || (input.connectionId === undefined ? parent?.model : undefined);
  const thinkingLevel = validateThinkingLevel(input.thinkingLevel) ?? validateThinkingLevel(parent?.thinkingLevel) ?? 'off';
  const defaultIdentity = parent
    ? 'You are a focused coding subagent completing an assigned sub-task.'
    : isGlobal
      ? 'You are Orchestra, the Global Assistant coordinating projects, hosts, plugins, releases, and subagents.'
      : 'You are Orchestra, the Project Assistant orchestrating subagents, reviews, merges, and deployments.';
  return put('workspaceSessions', {
    projectId,
    scopeId: input.scopeId || parent?.scopeId,
    scopeRevision: input.scopeId ? get('workspaceScopes', input.scopeId)?.revision : parent?.scopeRevision,
    agentId,
    agentName: agent?.name || (agentId === parent?.agentId ? parent?.agentName : undefined) || 'Orchestra',
    identity: agent?.instructions || (agentId === parent?.agentId ? parent?.identity : undefined) || defaultIdentity,
    title: input.title || 'New conversation',
    conversationScope: input.conversationScope,
    mode,
    permissionMode,
    parentSessionId: parent?.id,
    ...(!parent && input.workerModels ? { workerModels: input.workerModels } : {}),
    authorId: userId,
    status: 'idle',
    ...(connectionId ? { connectionId } : {}),
    ...(model ? { model } : {}),
    thinkingLevel
  });
}

export function guardTurnAccess(turn: Row, allowedStatuses: readonly string[] = ['running']) {
  const s = scoped('workspaceSessions', turn.sessionId, turn.projectId);
  const user = access(turn.authorId, turn.deviceId, turn.projectId, true);
  const current = get('workspaceTurns', turn.id);
  if (!current || !allowedStatuses.includes(current.status)) {
    throw Error(allowedStatuses.length === 1 && allowedStatuses[0] === 'running' ? 'Turn no longer running' : 'Turn is no longer active');
  }
  if (current.hostAuthority && !admin(user)) throw Error('Host shell administrator authority revoked');
  if (s.scopeId) {
    const scope = get('workspaceScopes', s.scopeId);
    if (!scope || scope.projectId !== s.projectId) throw Error('Subproject mapping was deleted; permission expired');
    if (scope.revision !== turn.scopeRevision) throw Error('Subproject mapping changed; permission expired');
  }
  const connection = usable(turn.connectionId, turn.authorId, turn.projectId);
  if (!connection) throw Error('Provider access revoked');
  if (connection.provider === 'agy' && (!admin(user) || s.mode !== 'host' || s.permissionMode !== 'yolo')) throw Error('Agy requires an administrator in host YOLO mode');
  return { session: s, user };
}

export function guard(turn: Row) {
  return guardTurnAccess(turn, ['running']);
}

export function isSessionBusy(sessionId: string) {
  return (
    mutatingSessions.has(sessionId) ||
    [...active.keys()].some((id) => get('workspaceTurns', id)?.sessionId === sessionId) ||
    all('workspaceTurns').some((t) => t.sessionId === sessionId && ['queued', 'running'].includes(t.status))
  );
}

export function startTurn(
  userId: string,
  deviceId: string,
  sessionId: string,
  input: {
    message?: string;
    connectionId: string;
    model: string;
    thinkingLevel?: string;
    allowEdits: boolean;
    allowCommands: boolean;
    images?: WorkspaceImageInput[];
    attachments?: WorkspaceAttachmentInput[];
    watchId?: string;
    watchDepth?: number;
  }
) {
  if (closing) throw Error('Service is restarting; retry in a moment');
  const s = get('workspaceSessions', sessionId);
  if (!s) throw Error('Session not found');
  const user = access(userId, deviceId, s.projectId, true);
  const rawMessage = typeof input.message === 'string' ? input.message : '';
  const images = Array.isArray(input.images) && input.images.length ? input.images : undefined;
  const attachments = Array.isArray(input.attachments) && input.attachments.length ? input.attachments : undefined;
  if (!rawMessage.trim() && !images && !attachments) {
    throw Error('Message must be 1–20000 characters or include images/attachments');
  }
  if (rawMessage.length > 20000) throw Error('Message must be 1–20000 characters');
  if (!usable(input.connectionId, userId, s.projectId)) {
    throw Error('Choose a connected provider available to this project');
  }
  if (get('connections', input.connectionId)?.provider === 'agy' && (!admin(user) || s.mode !== 'host' || s.permissionMode !== 'yolo')) throw Object.assign(Error('Agy requires an administrator in host YOLO mode'), { statusCode: 403 });
  if (mutatingSessions.has(s.id)) {
    throw Object.assign(Error('Session transcript is currently being modified; retry shortly'), { statusCode: 409 });
  }
  if ([...active.keys()].some((id) => get('workspaceTurns', id)?.sessionId === s.id)) {
    throw Error('Session is executing or stopping; wait for execution cleanup before sending another message');
  }
  if (all('workspaceTurns').some((t) => t.sessionId === s.id && ['queued', 'running'].includes(t.status))) {
    throw Error('Session already has an active turn');
  }
  if (s.scopeId) {
    const scope = get('workspaceScopes', s.scopeId);
    if (!scope || scope.projectId !== s.projectId) throw Object.assign(Error('Subproject mapping was deleted; create a new session'), { statusCode: 400 });
    if (scope.revision !== s.scopeRevision) throw Error('Subproject mapping changed; create a new session');
  }
  setWatchKindActive('workspace', true);
  const thinkingLevel = validateThinkingLevel(input.thinkingLevel) ?? validateThinkingLevel(s.thinkingLevel) ?? 'off';
  const turn = put('workspaceTurns', {
    sessionId: s.id,
    projectId: s.projectId,
    authorId: userId,
    deviceId,
    scopeRevision: s.scopeRevision,
    message: rawMessage,
    ...(images ? { images } : {}),
    ...(attachments ? { attachments } : {}),
    connectionId: input.connectionId,
    model: input.model,
    thinkingLevel,
    allowEdits: input.allowEdits === true,
    allowCommands: input.allowCommands === true,
    status: 'queued',
    ...(input.watchId ? { watchId: input.watchId } : {}),
    ...(input.watchDepth !== undefined ? { watchDepth: input.watchDepth } : {})
  });
  const eventImages = summarizeImagesForAgent(images);
  const eventAttachments = summarizeAttachments(attachments);
  event(s.id, 'user', {
    turnId: turn.id,
    authorId: userId,
    text: rawMessage,
    ...(eventImages ? { images: eventImages } : {}),
    ...(eventAttachments ? { attachments: eventAttachments } : {})
  });
  const autoTitle =
    s.title === 'New conversation' && !s.titleLocked
      ? deriveSessionTitle(rawMessage) ||
        (attachments?.length ? deriveSessionTitle(attachments[0].name) : images?.length ? 'Image attachment' : undefined)
      : undefined;
  put('workspaceSessions', {
    id: s.id,
    status: 'queued',
    connectionId: input.connectionId,
    model: input.model,
    thinkingLevel,
    ...(autoTitle ? { title: autoTitle } : {})
  });
  triggerPump();
  return turn;
}

function resumeWorkspaceTurnFromWatch(watch: Row, promptText: string) {
  if (closing) throw Error('Service is restarting; retry in a moment');
  const s = get('workspaceSessions', watch.threadId);
  if (!s || s.projectId !== watch.projectId || s.status === 'cancelled') throw Error('Session access denied');
  access(watch.authorId, watch.deviceId, watch.projectId, true);
  if (!usable(watch.connectionId, watch.authorId, watch.projectId)) throw Error('Model provider connection unavailable');
  return startTurn(watch.authorId, watch.deviceId, watch.threadId, {
    message: promptText,
    connectionId: watch.connectionId,
    model: watch.model,
    thinkingLevel: watch.thinkingLevel || s.thinkingLevel || 'off',
    allowEdits: watch.allowEdits === true,
    allowCommands: watch.allowCommands === true,
    watchId: watch.id,
    watchDepth: (watch.watchDepth || 0) + 1
  });
}

registerWatchHandler('workspace', {
  isThreadBusy: isSessionBusy,
  startResumedTurn: resumeWorkspaceTurnFromWatch
});

export function communicate(userId: string, deviceId: string, fromId: string, toId: string, text: string) {
  const from = get('workspaceSessions', fromId);
  if (!from) throw Error('Session not found');
  access(userId, deviceId, from.projectId, true);
  const to = scoped('workspaceSessions', toId, from.projectId);
  if (from.parentSessionId !== to.id && to.parentSessionId !== from.id) {
    throw Error('Communication requires a direct parent/child relationship');
  }
  if (!text?.trim() || text.length > 20000) throw Error('Invalid session message');
  const row = put('workspaceDeliveries', {
    projectId: from.projectId,
    fromSessionId: from.id,
    toSessionId: to.id,
    agentId: from.agentId,
    agentName: from.agentName,
    text,
    status: 'pending'
  });
  event(to.id, 'communication', row);
  event(from.id, 'sent', row);
  return row;
}

export async function cancelSession(userId: string, deviceId: string, id: string, subtree = false) {
  const s = get('workspaceSessions', id);
  if (!s) throw Error('Session not found');
  access(userId, deviceId, s.projectId, true);
  const ids = [id];
  if (subtree) {
    for (let i = 0; i < ids.length; i++) {
      for (const child of all('workspaceSessions').filter((c) => c.parentSessionId === ids[i])) {
        ids.push(child.id);
      }
    }
  }
  for (const sessionId of ids) {
    for (const t of all('workspaceTurns').filter(
      (t) => t.sessionId === sessionId && ['queued', 'running'].includes(t.status)
    )) {
      put('workspaceTurns', { id: t.id, status: 'cancelled' });
      active.get(t.id)?.abort.abort();
      void active.get(t.id)?.session?.abort();
    }
    if (get('workspaceSessions', sessionId)) {
      put('workspaceSessions', { id: sessionId, status: 'cancelled' });
      event(sessionId, 'status', { status: 'cancelled' });
    }
  }
}
