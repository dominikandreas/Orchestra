import { postWithWorkerDefault } from './workspace/worker-defaults';
import { activeStatuses, GLOBAL_WORKSPACE_PROJECT_ID, type Item } from './lib';
import { isValidThinkingLevel, readStoredModelPref } from './workspace/utils';

const pendingQuickPrompts = new Map<string, string>();

export function writePendingQuickPrompt(sessionId: string, text: string): void {
  if (!sessionId || !text) return;
  pendingQuickPrompts.set(sessionId, text);
}

export function consumePendingQuickPrompt(sessionId: string | null | undefined): string {
  if (!sessionId) return '';
  const text = pendingQuickPrompts.get(sessionId) || '';
  if (text) pendingQuickPrompts.delete(sessionId);
  return text;
}

function maxTs(...values: Array<string | undefined | null>): string {
  let latest = '';
  for (const v of values) {
    if (typeof v === 'string' && v > latest) latest = v;
  }
  return latest;
}

export function itemBelongsToProject(item: Item, projectId: string, repos: Item[]): boolean {
  if (item.projectId === projectId) return true;
  if (!item.projectId && item.repoId) {
    return repos.some((r) => r.id === item.repoId && r.projectId === projectId);
  }
  return false;
}

/**
 * Compute a project's most recent real activity timestamp across its workspace sessions,
 * task runs (jobs), and change requests, falling back to project updated/created.
 */
export function getProjectLastActivity(project: Item, state: Partial<Item>): string {
  const pid = project?.id;
  if (!pid) return '';
  const repos: Item[] = Array.isArray(state.repos) ? state.repos : [];
  let latest = '';

  const wsSessions: Item[] = Array.isArray(state.workspaceSessions) ? state.workspaceSessions : [];
  for (const s of wsSessions) {
    if (s.projectId === pid) {
      latest = maxTs(latest, s.lastActivity, s.updated, s.created);
    }
  }

  const jobs: Item[] = Array.isArray(state.jobs) ? state.jobs : [];
  for (const j of jobs) {
    if (itemBelongsToProject(j, pid, repos)) {
      latest = maxTs(latest, j.updated, j.created);
    }
  }

  const changes: Item[] = Array.isArray(state.changes) ? state.changes : [];
  for (const c of changes) {
    if (itemBelongsToProject(c, pid, repos)) {
      latest = maxTs(latest, c.updated, c.created);
    }
  }

  return latest || maxTs(project.updated, project.created);
}

/** Sort projects descending by real activity (sessions, jobs, changes, then updated/created). */
export function sortProjectsByActivity(projects: Item[], state: Partial<Item>): Item[] {
  if (!Array.isArray(projects) || projects.length <= 1) return [...(projects || [])];
  const decorated = projects.map((p, idx) => ({
    project: p,
    idx,
    ts: getProjectLastActivity(p, state)
  }));
  decorated.sort((a, b) => {
    if (a.ts !== b.ts) return b.ts.localeCompare(a.ts);
    return a.idx - b.idx;
  });
  return decorated.map((d) => d.project);
}

/** Pick the most recently active project ID, falling back to Global Admin if admin has no projects. */
export function pickMostActiveProject(projects: Item[], state: Partial<Item>, isAdmin: boolean): string {
  const sorted = sortProjectsByActivity(projects, state);
  if (sorted.length > 0 && sorted[0]?.id) return String(sorted[0].id);
  return isAdmin ? GLOBAL_WORKSPACE_PROJECT_ID : '';
}

export function isChangeNeedingAttention(change: Item): boolean {
  if (!change || change.status !== 'open') return false;
  return Boolean(
    change.conflict ||
      change.conflicts ||
      change.reviewStatus === 'changes_requested' ||
      change.checksStatus === 'failed' ||
      change.ciStatus === 'failed' ||
      change.pipelineStatus === 'failed' ||
      change.pipelineStatus === 'awaiting_approval' ||
      Boolean(changePipelineAttention(change)) ||
      change.needsAttention
  );
}

/**
 * Belt-and-braces filter for sidebar CHATS: hide canonical change conversations that have no
 * turns/messages yet (eager legacy rows, races). Pinned sessions, live sessions, and any session
 * with turns (or with unknown turn state, e.g. older cached payloads) stay visible. Rows without a
 * backing workspaceSessions record never exist client-side thanks to lazy creation, so this only
 * covers rows that already exist server-side.
 */
export function isEmptyCanonicalChangeConversation(s: Item): boolean {
  if (!s || s.conversationScope !== 'change') return false;
  if (s.pinned) return false;
  if ((s.pendingApprovalCount || 0) > 0) return false;
  if (typeof s.status === 'string' && activeStatuses.includes(s.status)) return false;
  if (typeof s.turnCount === 'number') return s.turnCount === 0;
  if (typeof s.hasTurns === 'boolean') return !s.hasTurns;
  return false;
}

export function sortWorkspaceSessions(list: Item[]): Item[] {
  return [...(list || [])].sort((a, b) => {
    const appDiff = (b.pendingApprovalCount || 0) - (a.pendingApprovalCount || 0);
    if (appDiff !== 0) return appDiff;
    const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
    if (pinDiff !== 0) return pinDiff;
    const aTime = String(a.lastActivity || a.updated || a.created || '');
    const bTime = String(b.lastActivity || b.updated || b.created || '');
    if (aTime !== bTime) return bTime.localeCompare(aTime);
    return String(a.id || '').localeCompare(String(b.id || ''));
  });
}

/**
 * Create a new workspace conversation and immediately dispatch an opening prompt when
 * a valid provider connection and model can be resolved for the target project.
 */
export async function quickStartConversation(opts: {
  userId?: string;
  api: (path: string, method?: string, data?: any) => Promise<any>;
  projectId: string;
  prompt?: string;
  scopeId?: string;
  agentId?: string;
  mode?: string;
}): Promise<{ session: Item; dispatched: boolean }> {
  const { api, projectId, prompt, scopeId, agentId, mode = 'host' } = opts;
  const trimmed = (prompt || '').trim();
  const stored = readStoredModelPref(projectId);
  let connectionId = stored?.connectionId || '';
  let model = stored?.model || '';
  const thinkingLevel = isValidThinkingLevel(stored?.thinkingLevel) ? stored.thinkingLevel : undefined;

  try {
    const conns = (await api(`/workspace/projects/${encodeURIComponent(projectId)}/connections`)) as Item[];
    if (Array.isArray(conns) && conns.length > 0) {
      if (!connectionId || !conns.some((c) => c.id === connectionId)) {
        connectionId = String(conns[0].id || '');
      }
      if (connectionId) {
        const res = await api(
          `/workspace/projects/${encodeURIComponent(projectId)}/connections/${encodeURIComponent(connectionId)}/models`
        );
        const models: Item[] = Array.isArray(res?.models) ? res.models : [];
        if (models.length > 0 && (!model || !models.some((m) => m.id === model))) {
          model = String(models[0].id || '');
        } else if (models.length === 0) {
          model = '';
        }
      }
    } else {
      connectionId = '';
      model = '';
    }
  } catch {
    // Fall back to creating session without pre-resolved model; draft will be preserved if prompt cannot dispatch.
    connectionId = '';
    model = '';
  }

  const created = await postWithWorkerDefault(opts.userId, projectId, defaults => api(`/workspace/projects/${encodeURIComponent(projectId)}/sessions`, 'POST', {
    ...defaults,
    title: 'New conversation',
    mode: projectId === GLOBAL_WORKSPACE_PROJECT_ID ? 'host' : mode,
    ...(scopeId && projectId !== GLOBAL_WORKSPACE_PROJECT_ID ? { scopeId } : {}),
    ...(agentId ? { agentId } : {}),
    ...(connectionId ? { connectionId } : {}),
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {})
  }));

  if (!trimmed) {
    return { session: created, dispatched: false };
  }

  if (connectionId && model) {
    try {
      await api(`/workspace/sessions/${encodeURIComponent(created.id)}/messages`, 'POST', {
        message: trimmed,
        connectionId,
        model,
        ...(thinkingLevel && thinkingLevel !== 'off' ? { thinkingLevel } : {}),
        allowEdits: false,
        allowCommands: false
      });
      return { session: created, dispatched: true };
    } catch {
      writePendingQuickPrompt(created.id, trimmed);
      return { session: created, dispatched: false };
    }
  }

  writePendingQuickPrompt(created.id, trimmed);
  return { session: created, dispatched: false };
}

export type ChangeAttention = {
  /** Short badge text. */
  badge: string;
  tone: 'warn' | 'bad';
  /** Extra detail (paused/blocked pipeline status, stage and sanitized reason), when available. */
  detail?: string;
};

/** Pipeline summary projected by /api/state onto open changes (paused/blocked only). */
export function changePipelineAttention(change: Item): { status: string; stage?: string; reason?: string } | null {
  if (!change || change.status !== 'open') return null;
  const p = change.pipeline;
  if (!p || (p.status !== 'paused' && p.status !== 'blocked')) return null;
  return { status: p.status, stage: typeof p.stage === 'string' ? p.stage : undefined, reason: typeof p.reason === 'string' ? p.reason : undefined };
}

export function pipelineDetail(change: Item): string {
  const p = changePipelineAttention(change);
  if (!p) return '';
  return ['Pipeline ' + p.status, p.stage ? 'stage ' + p.stage : '', p.reason || ''].filter(Boolean).join(' \u00b7 ');
}

/**
 * Single source of truth for why an open change appears under Needs attention. Returns one entry
 * per change (never duplicates); conflicts and other alerts take the badge, pipeline detail is appended.
 */
export function describeChangeAttention(change: Item): ChangeAttention | null {
  if (!isChangeNeedingAttention(change)) return null;
  const pipeline = changePipelineAttention(change);
  const badge =
    change.conflict || change.conflicts
      ? 'Conflict'
      : change.reviewStatus === 'changes_requested'
        ? 'Changes requested'
        : change.checksStatus === 'failed' || change.ciStatus === 'failed'
          ? 'Checks failed'
          : change.pipelineStatus === 'awaiting_approval'
            ? 'Awaiting approval'
            : change.pipelineStatus === 'failed'
              ? 'Pipeline failed'
              : pipeline
                ? (pipeline.status === 'blocked' ? 'Pipeline blocked' : 'Pipeline paused')
                : 'Needs attention';
  const detail = pipelineDetail(change);
  return {
    badge,
    tone: change.conflict || change.conflicts || change.checksStatus === 'failed' || pipeline?.status === 'blocked' ? 'bad' : 'warn',
    ...(detail ? { detail } : {})
  };
}

export function describeExternalAttention(d: Item) {
  const connection = Boolean(d.connectionNeedsApproval || d.status === 'needs_approval' || d.revisionStatus === 'needs_approval');
  const deploys = d.pendingDeployCount ?? Math.max(0, (d.pendingApprovalCount || 0) - Number(connection));
  const count = deploys + Number(connection);
  if (!count) return null;
  return {
    badge: `${count} approval${count === 1 ? '' : 's'}`,
    tone: 'warn' as const,
    detail: connection ? (deploys ? 'Connection and deployment approvals' : 'Connection approval') : 'Deployment approval',
    count
  };
}

export function countExternalPending(state: Item): number {
  return (state.externalDeployments || []).reduce(
    (total: number, d: Item) => total + (describeExternalAttention(d)?.count || 0), 0
  );
}
