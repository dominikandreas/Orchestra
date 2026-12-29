import React, { useState } from 'react';
import { elapsedTime, localTimestamp, shortHash, type Item } from '../lib';
import { Status } from '../ui';
import { Changes, Hash } from '../external/shared';

export interface ExternalApprovalProps {
  decidingExternalId?: string | null;
  onApproveExternal?: (op: Item) => void;
  onRejectExternal?: (op: Item, reason?: string) => void;
  onRefreshExternal?: (op: Item) => void;
  onOpenExternalDeployment?: (deployment: string, operation?: string) => void;
}

export function ExternalDeployApprovalCard({
  operation: op, isAdmin, busy, deciding, onApprove, onReject, onRefresh, onOpenExternalDeployment,
  compact, children
}: {
  operation: Item;
  isAdmin?: boolean;
  busy?: boolean;
  deciding?: boolean;
  onApprove?: ExternalApprovalProps['onApproveExternal'];
  onReject?: ExternalApprovalProps['onRejectExternal'];
  onRefresh?: ExternalApprovalProps['onRefreshExternal'];
  onOpenExternalDeployment?: ExternalApprovalProps['onOpenExternalDeployment'];
  compact?: boolean;
  children?: React.ReactNode;
}) {
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const pending = op.status === 'awaiting_approval';
  const rollback = op.operation === 'rollback';
  const changed = op.connectionDigestChanged || !op.approved;
  const locked = busy || deciding;
  const blocked = locked || changed || !op.revision || !op.digest ||
    op.staleReason === 'connection_changed' || op.staleReason === 'superseded';
  const delta = op.commitsSinceLastDeployed;
  const stale = op.staleReason || op.errorCode;
  return (
    <section className={`ws-action-card ws-external-approval status-${op.status}`}>
      <div className="ext-row">
        <span className="status">External {op.operation}</span>
        <strong>{op.deploymentName || op.deploymentId}</strong>
        <Status value={op.status} />
        {!compact && <small>{localTimestamp(op.created)}{op.durationMs != null && ` · ${elapsedTime(op.durationMs)}`}</small>}
      </div>
      <div className="ext-row">
        <Hash value={op.revision} /> {op.commit?.title} {op.branch && <code>{op.branch}</code>}
        <span className={changed ? 'status tone-warn' : 'muted'}>
          {changed ? 'Connection digest changed' : `Connection unchanged · ${shortHash(op.digest || '')}`}
        </span>
      </div>
      {!compact && delta?.count > 0 && (
        <details>
          <summary>{delta.count} commit{delta.count === 1 ? '' : 's'} since last deployed {shortHash(op.lastDeployedRevision || '')}</summary>
          <Changes commits={delta.commits || []} stats={delta.diffStats} />
        </details>
      )}
      {stale === 'branch_advanced' && <p className="ws-action-warning">Branch advanced by {op.commitsSinceRequest} commit{op.commitsSinceRequest === 1 ? '' : 's'} since request. Approval pins the displayed revision.</p>}
      {stale === 'superseded' && <p className="ws-action-warning">Superseded by {op.supersededByOperationId}</p>}
      {stale === 'connection_changed' && <p className="ws-action-warning">Connection changed. Request a new operation.</p>}
      {pending && !isAdmin && <span>Awaiting administrator approval</span>}
      <div className="ws-action-buttons">
        {pending && isAdmin && (rejecting ? <>
          <input maxLength={2000} aria-label="Rejection reason" placeholder="Reason (optional)" value={reason}
            onChange={(e) => setReason(e.target.value)} />
          <button type="button" className="btn btn-xs" disabled={locked} onClick={() => onReject?.(op, reason.trim() || undefined)}>Confirm</button>
          <button type="button" className="btn btn-xs" onClick={() => setRejecting(false)}>Cancel</button>
        </> : <>
          <button type="button" className="btn btn-xs btn-primary" disabled={blocked} onClick={() => onApprove?.(op)}>
            Approve {rollback ? 'rollback' : 'deployment'} of {shortHash(op.revision || '')}
          </button>
          <button type="button" className="btn btn-xs" disabled={locked} onClick={() => setRejecting(true)}>Reject</button>
          {stale === 'branch_advanced' && !op.connectionDigestChanged && (
            <button type="button" className="btn btn-xs" disabled={locked} onClick={() => onRefresh?.(op)}>Update to latest</button>
          )}
        </>)}
        <button type="button" className="btn btn-xs" onClick={() => onOpenExternalDeployment?.(op.deploymentId, op.id)}>
          {compact ? 'Open in Deployments' : 'Open in External Deployments'}
        </button>
        {children}
      </div>
    </section>
  );
}
