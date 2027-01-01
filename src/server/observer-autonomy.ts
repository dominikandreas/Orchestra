import type { Finding } from '../shared/api-types.js';
import { all, get, GLOBAL_WORKSPACE_PROJECT_ID as GLOBAL, type Row } from './store.js';

// Never accept a workflow id supplied by a tool call. Both ends of the binding
// must still agree, including after a workflow is removed or a chat is forked.
export function observerPolicy(session: Row) {
  const w = get('workflows', session.automationId);
  if (
    w?.targetType !== 'workspace_session' ||
    w.workspaceSessionId !== session.id ||
    w.projectId !== session.projectId ||
    !w.enabled
  )
    return;
  if (w.autonomyTier === 'auto_safe' || w.autonomyTier === 'auto_changes') return w;
}

export function automaticAction(session: Row, f: Finding): Finding['action'] | undefined {
  const w = observerPolicy(session);
  if (
    !w ||
    f.automationId !== w.id ||
    f.sessionId !== session.id ||
    (w.projectId !== GLOBAL && w.projectId !== f.projectId)
  )
    return;
  const a = f.action;
  if (a.type === 'create_skill') return { ...a, activate: false };
  if (a.type === 'update_knowledge' && a.mode === 'append') return a;
  if (
    a.type !== 'plan_change' ||
    w.autonomyTier !== 'auto_changes' ||
    w.projectId === GLOBAL ||
    f.confidence !== 'high' ||
    !['medium', 'high'].includes(f.severity)
  )
    return;
  const evidenced = Object.values(f.evidence).some((v) =>
    Array.isArray(v) ? v.some((ref) => ref.trim()) : v && Object.keys(v).length > 0
  );
  if (evidenced) return a;
}

/** Called inside the planner's repository lock, including just before pipeline launch. */
export function guardAutoChange(w: Row, repoId: string, now = new Date()) {
  if (w.autonomyTier !== 'auto_changes' || w.projectId === GLOBAL || get('repos', repoId)?.projectId !== w.projectId)
    throw Error('Observer automation is not authorized for this repository');
  if (w.quietHours) {
    const [start, end] = w.quietHours.split('-');
    const time = now.toISOString().slice(11, 16);
    if (start < end ? time >= start && time < end : time >= start || time < end) throw Error('Observer quiet hours');
  }
  const open = all('changes').filter((c) => c.repoId === repoId && c.status === 'open' && c.observerAutomationId);
  if (open.length >= (w.maxOpenAutoChanges ?? 1)) throw Error('Observer open change limit reached');
  if (
    w.requireIdleRepo !== false &&
    ['jobs', 'changePipelines'].some((kind) =>
      all(kind).some(
        (r) =>
          (r.repoId || get('changes', r.changeId)?.repoId) === repoId &&
          ['running', 'queued', 'awaiting_approval', 'cancelling'].includes(r.status)
      )
    )
  )
    throw Error('Repository is busy');
}
