import { ExternalDeployApprovalCard, type ExternalApprovalProps } from './ExternalDeployApprovalCard';
import React from 'react';
import { useState } from 'react';
import { Check, ChevronRight, Loader2, ShieldAlert, X } from 'lucide-react';
import { cx, type Item } from '../lib';
import {
  ActionKindIcon,
  actionApproveLabel,
  actionKindTitle,
  actionShortTarget
} from './AdminActionCard';

export function PendingApprovalsDock({
  pending,
  externalPending = [],
  decidingExternalId,
  onApproveExternal,
  onRejectExternal,
  onRefreshExternal,
  onOpenExternalDeployment,
  currentSessionId,
  decidingActionId,
  busy,
  onDecide,
  onOpenApprovalsTab,
  onOpenSession
}: ExternalApprovalProps & {
  externalPending?: Item[];
  pending: Item[];
  currentSessionId: string;
  decidingActionId: string | null;
  busy: boolean;
  onDecide: (actionId: string, decision: 'approve' | 'reject') => void;
  onOpenApprovalsTab?: () => void;
  onOpenSession?: (sessionId: string, projectId?: string) => void;
}) {
  const [showOther, setShowOther] = useState(false);

  if (!pending.length && !externalPending.length) return null;

  const inSession = currentSessionId
    ? pending.filter((a) => a.workspaceSessionId === currentSessionId)
    : [];
  const other = currentSessionId
    ? pending.filter((a) => a.workspaceSessionId !== currentSessionId)
    : pending;
  const visibleDirect = inSession.length > 0 ? inSession : other.slice(0, 2);
  const hiddenOther = inSession.length > 0 ? other : other.slice(2);

  const renderRow = (a: Item) => {
    const kind = a.action?.kind || a.kind;
    const target = actionShortTarget(a);
    const deciding = decidingActionId === a.id;
    return (
      <div
        key={a.id}
        className={cx(
          'ws-approval-dock-row',
          (kind === 'deploy' || kind === 'rollback') && 'restart'
        )}
      >
        <div className="ws-approval-dock-info">
          <span className="ws-approval-dock-badge">
            <ActionKindIcon kind={kind} />
            <span>{actionKindTitle(a)}</span>
          </span>
          {target && (
            <code className="ws-approval-dock-target" title={target}>
              {target}
            </code>
          )}
          {a.reason && (
            <span className="ws-approval-dock-reason" title={a.reason}>
              {a.reason}
            </span>
          )}
          {a.workspaceSessionId &&
            a.workspaceSessionId !== currentSessionId &&
            onOpenSession && (
              <button
                type="button"
                className="ws-approval-dock-link"
                onClick={() => onOpenSession(a.workspaceSessionId, a.projectId)}
              >
                Open chat
              </button>
            )}
        </div>
        <div className="ws-approval-dock-actions">
          <button
            type="button"
            className="btn btn-xs btn-primary"
            disabled={busy || deciding}
            onClick={() => onDecide(a.id, 'approve')}
          >
            {deciding ? <Loader2 size={11} className="spin" /> : <Check size={11} />}
            <span>{actionApproveLabel(a)}</span>
          </button>
          <button
            type="button"
            className="btn btn-xs"
            disabled={busy || deciding}
            onClick={() => onDecide(a.id, 'reject')}
          >
            <X size={11} />
            <span>Reject</span>
          </button>
        </div>
      </div>
    );
  };

  return (
    <section className="ws-approval-dock" role="region" aria-label="Pending admin approvals">
      {visibleDirect.map(renderRow)}
      {externalPending.map(op => (
        <ExternalDeployApprovalCard compact key={op.id} operation={op} isAdmin busy={busy}
          deciding={decidingExternalId === op.id} onApprove={onApproveExternal} onReject={onRejectExternal}
          onRefresh={onRefreshExternal} onOpenExternalDeployment={onOpenExternalDeployment}>
          {op.workspaceSessionId && op.workspaceSessionId !== currentSessionId && onOpenSession && (
            <button type="button" className="ws-approval-dock-link"
              onClick={() => onOpenSession(op.workspaceSessionId, op.projectId)}>Open chat</button>
          )}
        </ExternalDeployApprovalCard>
      ))}

      {hiddenOther.length > 0 && (
        <div className="ws-approval-dock-other">
          <button
            type="button"
            className="ws-approval-dock-toggle"
            onClick={() => setShowOther((v) => !v)}
            aria-expanded={showOther}
          >
            <ChevronRight size={12} className={cx(showOther && 'rotated')} />
            <ShieldAlert size={12} />
            <span>
              {hiddenOther.length} more pending approval{hiddenOther.length === 1 ? '' : 's'}
            </span>
          </button>
          {onOpenApprovalsTab && (
            <button type="button" className="btn btn-xs" onClick={onOpenApprovalsTab}>
              <span>Open Approvals</span>
            </button>
          )}
        </div>
      )}

      {showOther && hiddenOther.length > 0 && (
        <div className="ws-approval-dock-extra">{hiddenOther.map(renderRow)}</div>
      )}
    </section>
  );
}
