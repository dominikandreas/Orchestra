import React, { useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Copy,
  FolderOpen,
  GitPullRequest,
  Loader2,
  MessageSquare,
  Package,
  Rocket,
  RotateCw,
  Shield,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { ago, cx, label, short, type Item } from './lib.js';

export function actionKindTitle(a: Item): string {
  const kind = a.action?.kind || a.kind || 'action';
  switch (kind) {
    case 'deploy':
      return 'Deployment activation';
    case 'rollback':
      return 'Deployment rollback';
    case 'host':
      return 'Host shell command';
    case 'docker_test':
      return 'Docker test verification';
    case 'merge':
      return 'Force merge change';
    case 'plugin_install':
      return 'Install Pi package';
    case 'plugin_update':
      return 'Update Pi package';
    case 'plugin_remove':
      return 'Remove Pi package';
    case 'extension_enable':
      return 'Enable Pi extension';
    case 'extension_disable':
      return 'Disable Pi extension';
    case 'repo_policy':
      return 'Repository autonomy policy';
    default:
      return label(kind);
  }
}

export function actionApproveLabel(a: Item): string {
  const kind = a.action?.kind || a.kind;
  if (kind === 'deploy') return 'Approve & Deploy';
  if (kind === 'rollback') return 'Approve & Rollback';
  if (kind === 'host') return 'Approve & Run';
  if (kind === 'docker_test') return 'Approve & Test';
  return 'Approve';
}

export function actionShortTarget(a: Item): string {
  const act = a.action;
  if (!act) return '';
  if (act.kind === 'deploy') return act.sha ? `SHA ${short(act.sha)}` : short(act.deploymentId);
  if (act.kind === 'rollback') return act.selection ? `Release ${short(act.selection)}` : 'Previous release';
  if (act.kind === 'host') return act.command ? String(act.command).split('\n')[0].slice(0, 72) : '';
  if (act.kind === 'docker_test') return `${act.suite || 'docker'} · ${short(act.sha)}`;
  if (act.kind === 'merge') return `Change ${short(act.changeId)}`;
  if (act.kind === 'plugin_install' || act.kind === 'plugin_update' || act.kind === 'plugin_remove') return act.source || '';
  if (act.kind === 'extension_enable' || act.kind === 'extension_disable') return short(act.pluginId);
  if (act.kind === 'repo_policy') return `${short(act.repoId)} → ${act.autonomy}`;
  return '';
}

function ActionIcon({ kind }: { kind?: string }) {
  switch (kind) {
    case 'deploy':
      return <Rocket size={14} aria-hidden="true" />;
    case 'rollback':
      return <RotateCw size={14} aria-hidden="true" />;
    case 'host':
      return <Terminal size={14} aria-hidden="true" />;
    case 'docker_test':
      return <CheckCircle2 size={14} aria-hidden="true" />;
    case 'merge':
      return <GitPullRequest size={14} aria-hidden="true" />;
    case 'plugin_install':
    case 'plugin_update':
    case 'plugin_remove':
      return <Package size={14} aria-hidden="true" />;
    case 'extension_enable':
    case 'extension_disable':
      return <Sparkles size={14} aria-hidden="true" />;
    case 'repo_policy':
      return <SlidersHorizontal size={14} aria-hidden="true" />;
    default:
      return <Shield size={14} aria-hidden="true" />;
  }
}

function statusMeta(status?: string): { text: string; toneClass: string } {
  switch (status) {
    case 'awaiting_approval':
      return { text: 'Needs approval', toneClass: 'tone-warn' };
    case 'running':
      return { text: 'Executing…', toneClass: 'tone-live' };
    case 'completed':
      return { text: 'Approved & completed', toneClass: 'tone-ok' };
    case 'rejected':
      return { text: 'Rejected', toneClass: 'tone-bad' };
    case 'failed':
      return { text: 'Failed', toneClass: 'tone-bad' };
    case 'interrupted':
      return { text: 'Interrupted', toneClass: 'tone-warn' };
    default:
      return { text: label(status || 'unknown'), toneClass: 'tone-neutral' };
  }
}

function formatResultText(result: unknown): string {
  if (result === undefined || result === null || result === '') return '';
  if (typeof result === 'string') return result;
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
}

export function AdminActionCard({
  action: a,
  variant = 'inline',
  busy = false,
  deciding = false,
  actionLog,
  onDecide,
  onDelete,
  onOpenThread,
  onLoadLog,
}: {
  action: Item;
  variant?: 'inline' | 'list';
  busy?: boolean;
  deciding?: boolean;
  actionLog?: { loading?: boolean; log?: string; error?: string };
  onDecide?: (actionId: string, decision: 'approve' | 'reject') => void;
  onDelete?: (actionId: string) => void;
  onOpenThread?: (threadId: string) => void;
  onLoadLog?: (actionId: string) => void;
}) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const kind = a.action?.kind || a.kind;
  const isPending = a.status === 'awaiting_approval';
  const isRunning = a.status === 'running';
  const isRestartKind = kind === 'deploy' || kind === 'rollback';
  const st = statusMeta(a.status);
  const releaseSummary = a.releaseSummary;
  const resultText = formatResultText(a.result);

  const copyValue = async (key: string, value: string) => {
    try {
      await navigator.clipboard?.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1500);
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <article
      className={cx(
        'assistant-action-card',
        `status-${a.status || 'unknown'}`,
        isRestartKind && 'kind-restart',
        variant === 'list' && 'variant-list'
      )}
      data-action-id={a.id}
      data-action-kind={kind}
      data-action-status={a.status}
    >
      <div className="assistant-action-head">
        <div className="assistant-action-title-group">
          <span className={cx('assistant-action-icon', isPending && 'pending', isRestartKind && 'restart')}>
            <ActionIcon kind={kind} />
          </span>
          <strong className="assistant-action-title">{actionKindTitle(a)}</strong>
          <span className={cx('tag', st.toneClass)}>
            {isRunning && <Loader2 size={10} className="spin" />}
            <span>{st.text}</span>
          </span>
          {isRestartKind && isPending && (
            <span className="assistant-action-authority-pill">
              <ShieldAlert size={11} aria-hidden="true" />
              <span>Restarts Orchestra</span>
            </span>
          )}
          {a.approvalMode === 'yolo' && <span className="tag">YOLO</span>}
        </div>

        <div className="assistant-action-head-right">
          {a.created && <span className="muted-meta">{ago(a.created)}</span>}
          {variant === 'list' && a.threadId && onOpenThread && (
            <button
              type="button"
              className="btn btn-xs"
              title="Open originating chat"
              onClick={() => onOpenThread(a.threadId)}
            >
              <MessageSquare size={11} />
              <span>Chat</span>
            </button>
          )}
          {onDelete && (
            <button
              type="button"
              className="icon-btn"
              title="Dismiss / delete action"
              aria-label="Dismiss / delete action"
              onClick={() => onDelete(a.id)}
            >
              <Trash2 size={13} />
            </button>
          )}
        </div>
      </div>

      {a.reason && <p className="assistant-action-reason">{a.reason}</p>}

      {kind === 'deploy' && a.action && (
        <div className="assistant-action-detail-grid">
          <div className="assistant-action-kv">
            <span className="assistant-action-kv-label">Target SHA</span>
            <span className="assistant-action-kv-value">
              <code title={a.action.sha}>{short(a.action.sha)}</code>
              {a.action.sha && (
                <button
                  type="button"
                  className="assistant-action-mini-copy"
                  title="Copy full SHA"
                  onClick={() => void copyValue('sha', a.action.sha)}
                >
                  {copiedKey === 'sha' ? <Check size={11} /> : <Copy size={11} />}
                </button>
              )}
            </span>
          </div>
          <div className="assistant-action-kv">
            <span className="assistant-action-kv-label">Release</span>
            <span className="assistant-action-kv-value">
              <code title={a.action.deploymentId}>{short(a.action.deploymentId)}</code>
              {releaseSummary?.status && <span className="tag">{label(releaseSummary.status)}</span>}
              {releaseSummary?.health && (
                <span className={cx('tag', releaseSummary.health === 'passed' ? 'tone-ok' : 'tone-warn')}>
                  Health: {releaseSummary.health}
                </span>
              )}
              {releaseSummary?.verifiedAt && (
                <span className="muted-meta">verified {ago(releaseSummary.verifiedAt)}</span>
              )}
            </span>
          </div>
        </div>
      )}

      {kind === 'rollback' && a.action && (
        <div className="assistant-action-detail-grid">
          <div className="assistant-action-kv">
            <span className="assistant-action-kv-label">Active selection hash</span>
            <span className="assistant-action-kv-value">
              <code title={a.action.selection}>{short(a.action.selection)}</code>
            </span>
          </div>
        </div>
      )}

      {kind === 'host' && a.action && (
        <div className="assistant-action-host-box">
          <div className="assistant-action-cmd-row">
            <pre className="assistant-action-cmd">{a.action.command}</pre>
            {a.action.command && (
              <button
                type="button"
                className="assistant-action-copy-btn"
                onClick={() => void copyValue('cmd', a.action.command)}
                title="Copy command"
              >
                {copiedKey === 'cmd' ? <Check size={11} /> : <Copy size={11} />}
                <span>{copiedKey === 'cmd' ? 'Copied' : 'Copy'}</span>
              </button>
            )}
          </div>
          <div className="assistant-action-host-meta muted-meta">
            {a.action.cwd && (
              <span title={a.action.cwd}>
                <FolderOpen size={11} aria-hidden="true" />
                <code>{a.action.cwd}</code>
              </span>
            )}
            {a.action.timeout && (
              <span>
                <Clock size={11} aria-hidden="true" />
                {a.action.timeout}s timeout
              </span>
            )}
          </div>
        </div>
      )}

      {kind === 'docker_test' && a.action && (
        <div className="assistant-action-detail-grid">
          <div className="assistant-action-kv">
            <span className="assistant-action-kv-label">Suite</span>
            <span className="assistant-action-kv-value">
              <span className="tag">{a.action.suite || 'docker'}</span>
              <code title={a.action.sha}>{short(a.action.sha)}</code>
              {a.action.timeout && <span className="muted-meta">{a.action.timeout}s timeout</span>}
            </span>
          </div>
          {Array.isArray(a.action.testFiles) && a.action.testFiles.length > 0 && (
            <div className="assistant-action-kv">
              <span className="assistant-action-kv-label">Files</span>
              <span className="assistant-action-kv-value">
                {a.action.testFiles.map((f: string) => <code key={f}>{f}</code>)}
              </span>
            </div>
          )}
        </div>
      )}

      {kind === 'merge' && a.action && (
        <div className="assistant-action-detail-grid">
          <div className="assistant-action-kv">
            <span className="assistant-action-kv-label">Change</span>
            <span className="assistant-action-kv-value">
              <code title={a.action.changeId}>{short(a.action.changeId)}</code>
              <span className="muted-meta">{short(a.action.sourceSha)} → {short(a.action.targetSha)}</span>
              {a.action.force && <span className="tag tone-warn">Force merge</span>}
            </span>
          </div>
        </div>
      )}

      {(kind === 'plugin_install' || kind === 'plugin_update' || kind === 'plugin_remove') && a.action && (
        <div className="assistant-action-detail-grid">
          <div className="assistant-action-kv">
            <span className="assistant-action-kv-label">Package</span>
            <span className="assistant-action-kv-value"><code>{a.action.source}</code></span>
          </div>
        </div>
      )}

      {(kind === 'extension_enable' || kind === 'extension_disable') && a.action && (
        <div className="assistant-action-detail-grid">
          <div className="assistant-action-kv">
            <span className="assistant-action-kv-label">Extension</span>
            <span className="assistant-action-kv-value">
              <code title={a.action.pluginId}>{short(a.action.pluginId)}</code>
              <span className="muted-meta">digest {short(a.action.digest)}</span>
            </span>
          </div>
        </div>
      )}

      {kind === 'repo_policy' && a.action && (
        <div className="assistant-action-detail-grid">
          <div className="assistant-action-kv">
            <span className="assistant-action-kv-label">Policy</span>
            <span className="assistant-action-kv-value">
              <code title={a.action.repoId}>{short(a.action.repoId)}</code>
              <span className="tag">{a.action.autonomy}</span>
            </span>
          </div>
        </div>
      )}

      {isPending && isRestartKind && (
        <p className="assistant-action-warning">
          {kind === 'deploy'
            ? 'Approving activates this tested release and restarts orchestra-workspace.service. Deployment activation always requires explicit approval, even in YOLO mode.'
            : 'Approving rolls back active-release.json to the previous release and restarts orchestra-workspace.service.'}
        </p>
      )}

      {isPending && onDecide && (
        <div className="assistant-action-buttons">
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={busy || deciding}
            onClick={() => onDecide(a.id, 'approve')}
          >
            {deciding ? <Loader2 size={13} className="spin" /> : kind === 'deploy' ? <Rocket size={13} /> : <Check size={13} />}
            <span>{actionApproveLabel(a)}</span>
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy || deciding}
            onClick={() => onDecide(a.id, 'reject')}
          >
            <X size={13} />
            <span>Reject</span>
          </button>
        </div>
      )}

      {a.action && (
        <details className="assistant-action-raw">
          <summary className="muted-meta">Payload details</summary>
          <pre className="code-snippet" style={{ maxHeight: '180px', overflowY: 'auto', marginTop: 4 }}>
            {JSON.stringify(a.action, null, 2)}
          </pre>
        </details>
      )}

      {resultText && a.status === 'completed' && kind !== 'deploy' && kind !== 'rollback' && (
        <details className="assistant-action-raw" open={resultText.length <= 500 ? true : undefined}>
          <summary className="muted-meta">Result</summary>
          <pre className="code-snippet" style={{ maxHeight: '180px', overflowY: 'auto', marginTop: 4 }}>
            {resultText}
          </pre>
        </details>
      )}

      {(a.log || a.hasLog) && (
        <details
          className="assistant-action-raw"
          onToggle={(e) => {
            if ((e.currentTarget as HTMLDetailsElement).open && a.hasLog && a.log === undefined) {
              onLoadLog?.(a.id);
            }
          }}
        >
          <summary className="muted-meta">Show execution output</summary>
          <pre className="terminal" style={{ maxHeight: '200px', marginTop: '4px' }}>
            {actionLog?.loading ? 'Loading output…' : actionLog?.error || a.log || actionLog?.log || ''}
          </pre>
        </details>
      )}

      {a.error && (
        <div className="note note-bad" style={{ fontSize: '12px' }}>
          <AlertCircle size={13} />
          <span>{a.error}</span>
        </div>
      )}
    </article>
  );
}

export function PendingApprovalsDock({
  pending,
  currentThreadId,
  decidingActionId,
  busy,
  onDecide,
  onOpenApprovalsTab,
  onOpenThread,
}: {
  pending: Item[];
  currentThreadId: string;
  decidingActionId: string | null;
  busy: boolean;
  onDecide: (actionId: string, decision: 'approve' | 'reject') => void;
  onOpenApprovalsTab: () => void;
  onOpenThread?: (threadId: string) => void;
}) {
  const [showOther, setShowOther] = useState(false);

  if (!pending.length) return null;

  const inThread = currentThreadId ? pending.filter((a) => a.threadId === currentThreadId) : [];
  const other = currentThreadId ? pending.filter((a) => a.threadId !== currentThreadId) : pending;
  const visibleDirect = inThread.length > 0 ? inThread : other.slice(0, 2);
  const hiddenOther = inThread.length > 0 ? other : other.slice(2);

  return (
    <section className="assistant-approval-dock" role="region" aria-label="Pending approvals">
      {visibleDirect.map((a) => {
        const kind = a.action?.kind || a.kind;
        const target = actionShortTarget(a);
        const deciding = decidingActionId === a.id;
        return (
          <div key={a.id} className={cx('assistant-approval-dock-row', (kind === 'deploy' || kind === 'rollback') && 'restart')}>
            <div className="assistant-approval-dock-info">
              <span className="assistant-approval-dock-badge">
                <ActionIcon kind={kind} />
                <span>{actionKindTitle(a)}</span>
              </span>
              {target && <code className="assistant-approval-dock-target" title={target}>{target}</code>}
              {a.reason && <span className="assistant-approval-dock-reason" title={a.reason}>{a.reason}</span>}
              {a.threadId && a.threadId !== currentThreadId && onOpenThread && (
                <button
                  type="button"
                  className="assistant-approval-dock-link"
                  onClick={() => onOpenThread(a.threadId)}
                >
                  Open chat
                </button>
              )}
            </div>
            <div className="assistant-approval-dock-actions">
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
      })}

      {hiddenOther.length > 0 && (
        <div className="assistant-approval-dock-other">
          <button
            type="button"
            className="assistant-approval-dock-toggle"
            onClick={() => setShowOther((v) => !v)}
            aria-expanded={showOther}
          >
            <ChevronRight size={12} className={cx(showOther && 'rotated')} />
            <ShieldAlert size={12} />
            <span>{hiddenOther.length} more pending approval{hiddenOther.length === 1 ? '' : 's'}</span>
          </button>
          <button
            type="button"
            className="btn btn-xs"
            onClick={onOpenApprovalsTab}
          >
            <span>Open Approvals tab</span>
          </button>
        </div>
      )}

      {showOther && hiddenOther.length > 0 && (
        <div className="assistant-approval-dock-extra">
          {hiddenOther.map((a) => {
            const kind = a.action?.kind || a.kind;
            const target = actionShortTarget(a);
            const deciding = decidingActionId === a.id;
            return (
              <div key={a.id} className="assistant-approval-dock-row">
                <div className="assistant-approval-dock-info">
                  <span className="assistant-approval-dock-badge">
                    <ActionIcon kind={kind} />
                    <span>{actionKindTitle(a)}</span>
                  </span>
                  {target && <code className="assistant-approval-dock-target" title={target}>{target}</code>}
                  {a.reason && <span className="assistant-approval-dock-reason" title={a.reason}>{a.reason}</span>}
                  {a.threadId && onOpenThread && (
                    <button
                      type="button"
                      className="assistant-approval-dock-link"
                      onClick={() => onOpenThread(a.threadId)}
                    >
                      Open chat
                    </button>
                  )}
                </div>
                <div className="assistant-approval-dock-actions">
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
          })}
        </div>
      )}
    </section>
  );
}
