import React from 'react';
import { useEffect, useState } from 'react';
import { Check, Clock, Copy, FolderOpen, ShieldAlert, XCircle } from 'lucide-react';
import type { WorkspaceApproval } from './types';
import { formatCountdown } from './utils';

interface ApprovalGateProps {
  approvals: WorkspaceApproval[];
  isAdmin: boolean;
  canEdit: boolean;
  busy: boolean;
  onDecide: (approvalId: string, approve: boolean) => void;
}

export function ApprovalGate({ approvals, isAdmin, canEdit, busy, onDecide }: ApprovalGateProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    if (!approvals.length) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [approvals.length]);

  if (!approvals.length) return null;

  const copyCommand = async (id: string, cmd: string) => {
    try {
      await navigator.clipboard?.writeText(cmd);
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1500);
    } catch {
      // Ignore clipboard unavailability
    }
  };

  return (
    <div className="ws-approval-dock" role="region" aria-label="Pending host command approvals">
      {approvals.map((a) => {
        const countdown = typeof a.expires === 'number' ? formatCountdown(a.expires, nowMs) : null;
        return (
          <div key={a.id} className="ws-approval-card chat-warning">
            <div className="ws-approval-top">
              <div className="ws-approval-title-row">
                <span className="ws-approval-badge">
                  <ShieldAlert size={13} aria-hidden="true" />
                  HOST AUTHORITY · NOT SANDBOXED
                </span>
                <strong className="ws-approval-heading">Exact host command approval</strong>
              </div>
              {countdown && (
                <span className={`ws-approval-timer ${countdown.urgent ? 'urgent' : ''}`}>
                  <Clock size={12} aria-hidden="true" />
                  {countdown.label}
                </span>
              )}
            </div>

            <p className="ws-approval-copy">
              Not confined to the project. Approve only if you understand service-account authority.
              Never approve secrets exposure, unrelated host changes or deployment activation.
            </p>

            <div className="ws-approval-cmd-box">
              <pre className="ws-approval-cmd">{a.command}</pre>
              <button
                type="button"
                className="ws-approval-copy-btn"
                onClick={() => void copyCommand(a.id, a.command)}
                title="Copy command"
              >
                {copiedId === a.id ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedId === a.id ? 'Copied' : 'Copy'}</span>
              </button>
            </div>

            <div className="ws-approval-footer">
              <div className="ws-approval-meta">
                <span className="ws-approval-cwd" title={a.cwd}>
                  <FolderOpen size={12} aria-hidden="true" />
                  <code>{a.cwd}</code>
                </span>
                <span>·</span>
                <span className="ws-approval-timeout">{a.timeout / 1000}s timeout</span>
              </div>

              {isAdmin && canEdit ? (
                <div className="ws-approval-actions">
                  <button
                    type="button"
                    className="btn ws-btn-deny"
                    disabled={busy}
                    onClick={() => onDecide(a.id, false)}
                  >
                    <XCircle size={14} aria-hidden="true" />
                    Deny
                  </button>
                  <button
                    type="button"
                    className="btn ws-btn-approve"
                    disabled={busy || Boolean(countdown?.expired)}
                    onClick={() => onDecide(a.id, true)}
                  >
                    Approve exact host command
                  </button>
                </div>
              ) : (
                <span className="ws-approval-admin-note">
                  Administrator approval required to execute this host command.
                </span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
