import React from 'react';
import { useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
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
  X
} from 'lucide-react';
import { ago, cx, label, short, type Item } from '../lib';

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

export function ActionKindIcon({ kind }: { kind?: string }) {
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
  isAdmin = true,
  busy = false,
  deciding = false,
  actionLog,
  onDecide,
  onDelete,
  onOpenSession,
  onLoadLog
}: {
  action: Item;
  variant?: 'inline' | 'list';
  isAdmin?: boolean;
  busy?: boolean;
  deciding?: boolean;
  actionLog?: { loading?: boolean; log?: string; error?: string };
  onDecide?: (actionId: string, decision: 'approve' | 'reject') => void;
  onDelete?: (actionId: string) => void;
  onOpenSession?: (sessionId: string, projectId?: string) => void;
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
    } catch {}
  };

  return (
    <article
      className={cx(
        'ws-action-card',
        `status-${a.status || 'unknown'}`,
        isRestartKind && 'kind-restart',
        variant === 'list' && 'variant-list'
      )}
      data-action-id={a.id}
      data-action-kind={kind}
      data-action-status={a.status}
    >
      <div className="ws-action-head">
        <div className="ws-action-title-group">
          <span className={cx('ws-action-icon', isPending && 'pending', isRestartKind && 'restart')}>
            <ActionKindIcon kind={kind} />
          </span>
          <strong className="ws-action-title">{actionKindTitle(a)}</strong>
          <span className={cx('tag', st.toneClass)}>
            {isRunning && <Loader2 size={10} className="spin" aria-hidden="true" />}
            <span>{st.text}</span>
          </span>
          {isRestartKind && isPending && (
            <span className="ws-action-authority-pill">
              <ShieldAlert size={11} aria-hidden="true" />
              <span>Restarts Orchestra</span>
            </span>
          )}
          {a.approvalMode === 'yolo' && <span className="tag">YOLO</span>}
        </div>

        <div className="ws-action-head-right">
          {a.created && <span className="muted-meta">{ago(a.created)}</span>}
          {variant === 'list' && a.workspaceSessionId && onOpenSession && (
            <button
              type="button"
              className="btn btn-xs"
              title="Open originating workspace conversation"
              onClick={() => onOpenSession(a.workspaceSessionId, a.projectId)}
            >
              <MessageSquare size={11} aria-hidden="true" />
              <span>Open session</span>
            </button>
          )}
          {onDelete && (
            <button
              type="button"
              className="icon-btn"
              title="Dismiss / delete action"
              aria-label="Dismiss action"
              disabled={busy || deciding}
              onClick={() => onDelete(a.id)}
            >
              <Trash2 size={13} />
            </button>
          )}
        </div>
      </div>

      {a.reason && <p className="ws-action-reason">{a.reason}</p>}

      {kind === 'deploy' && a.action && (
        <div className="ws-action-detail-grid">
          <div className="ws-action-kv">
            <span className="ws-action-kv-label">Target SHA</span>
            <span className="ws-action-kv-value">
              <code title={a.action.sha}>{short(a.action.sha)}</code>
              {a.action.sha && (
                <button
                  type="button"
                  className="ws-action-mini-copy"
                  title="Copy full SHA"
                  onClick={() => void copyValue('sha', a.action.sha)}
                >
                  {copiedKey === 'sha' ? <Check size={11} /> : <Copy size={11} />}
                </button>
              )}
            </span>
          </div>
          <div className="ws-action-kv">
            <span className="ws-action-kv-label">Release</span>
            <span className="ws-action-kv-value">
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
        <div className="ws-action-detail-grid">
          <div className="ws-action-kv">
            <span className="ws-action-kv-label">Active selection hash</span>
            <span className="ws-action-kv-value">
              <code title={a.action.selection}>{short(a.action.selection)}</code>
            </span>
          </div>
        </div>
      )}

      {kind === 'host' && a.action && (
        <div className="ws-action-host-box">
          <div className="ws-action-cmd-row">
            <pre className="ws-action-cmd">{a.action.command}</pre>
            {a.action.command && (
              <button
                type="button"
                className="ws-action-copy-btn"
                onClick={() => void copyValue('cmd', a.action.command)}
                title="Copy command"
              >
                {copiedKey === 'cmd' ? <Check size={11} /> : <Copy size={11} />}
                <span>{copiedKey === 'cmd' ? 'Copied' : 'Copy'}</span>
              </button>
            )}
          </div>
          <div className="ws-action-host-meta muted-meta">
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
        <div className="ws-action-detail-grid">
          <div className="ws-action-kv">
            <span className="ws-action-kv-label">Suite</span>
            <span className="ws-action-kv-value">
              <span className="tag">{a.action.suite || 'docker'}</span>
              <code title={a.action.sha}>{short(a.action.sha)}</code>
              {a.action.timeout && <span className="muted-meta">{a.action.timeout}s timeout</span>}
            </span>
          </div>
          {Array.isArray(a.action.testFiles) && a.action.testFiles.length > 0 && (
            <div className="ws-action-kv">
              <span className="ws-action-kv-label">Files</span>
              <span className="ws-action-kv-value">
                {a.action.testFiles.map((f: string) => <code key={f}>{f}</code>)}
              </span>
            </div>
          )}
        </div>
      )}

      {kind === 'merge' && a.action && (
        <div className="ws-action-detail-grid">
          <div className="ws-action-kv">
            <span className="ws-action-kv-label">Change</span>
            <span className="ws-action-kv-value">
              <code title={a.action.changeId}>{short(a.action.changeId)}</code>
              {a.action.sourceSha && <span className="muted-meta">src {short(a.action.sourceSha)}</span>}
              {a.action.targetSha && <span className="muted-meta">→ {short(a.action.targetSha)}</span>}
            </span>
          </div>
        </div>
      )}

      {(kind === 'plugin_install' || kind === 'plugin_update' || kind === 'plugin_remove') && a.action && (
        <div className="ws-action-detail-grid">
          <div className="ws-action-kv">
            <span className="ws-action-kv-label">Pi package source</span>
            <span className="ws-action-kv-value">
              <code>{a.action.source}</code>
            </span>
          </div>
        </div>
      )}

      {(kind === 'extension_enable' || kind === 'extension_disable') && a.action && (
        <div className="ws-action-detail-grid">
          <div className="ws-action-kv">
            <span className="ws-action-kv-label">Pi extension</span>
            <span className="ws-action-kv-value">
              <code>{short(a.action.pluginId)}</code>
              {a.action.digest && <span className="muted-meta">digest {short(a.action.digest)}</span>}
            </span>
          </div>
        </div>
      )}

      {kind === 'repo_policy' && a.action && (
        <div className="ws-action-detail-grid">
          <div className="ws-action-kv">
            <span className="ws-action-kv-label">Repository autonomy</span>
            <span className="ws-action-kv-value">
              <code>{short(a.action.repoId)}</code>
              <span>→</span>
              <span className="tag">{a.action.autonomy}</span>
            </span>
          </div>
        </div>
      )}

      {isPending && isRestartKind && (
        <p className="ws-action-warning">
          Approving activates the release and restarts the Orchestra service.
        </p>
      )}

      {isPending && isAdmin && onDecide && (
        <div className="ws-action-buttons">
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={busy || deciding}
            onClick={() => onDecide(a.id, 'approve')}
          >
            {deciding ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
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
        <details className="ws-action-raw">
          <summary className="muted-meta">Payload details</summary>
          <pre className="code-snippet" style={{ maxHeight: '180px', overflowY: 'auto', marginTop: 4 }}>
            {JSON.stringify(a.action, null, 2)}
          </pre>
        </details>
      )}

      {resultText && a.status === 'completed' && kind !== 'deploy' && kind !== 'rollback' && (
        <details className="ws-action-raw" open={resultText.length <= 500 ? true : undefined}>
          <summary className="muted-meta">Result</summary>
          <pre className="code-snippet" style={{ maxHeight: '180px', overflowY: 'auto', marginTop: 4 }}>
            {resultText}
          </pre>
        </details>
      )}

      {(a.log || a.hasLog) && (
        <details
          className="ws-action-raw"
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
