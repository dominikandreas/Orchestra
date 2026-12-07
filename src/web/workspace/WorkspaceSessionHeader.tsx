import React from 'react';
import { type RefObject } from 'react';
import {
  AlertTriangle,
  ArrowUpLeft,
  BookOpen,
  Check,
  FileDiff,
  GitFork,
  Globe,
  Hash,
  Loader2,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Plus,
  ShieldCheck,
  Square,
  Terminal,
  X,
  Zap
} from 'lucide-react';
import { cx } from '../lib';
import type { InspectorTab, WorkspaceScope, WorkspaceSession, WorkspaceTokens } from './types';
import { agentTone, formatTokenCount, scheduleFrame } from './utils';

type Props = {
  session: WorkspaceSession;
  isGlobalProject: boolean;
  currentScope?: WorkspaceScope;
  active: boolean;
  canEdit: boolean;
  busy: boolean;
  compacting: boolean;
  tokens?: WorkspaceTokens;
  ctxPct: number | null;
  turnsCount: number;
  relatedCount: number;
  inspectorOpen: boolean;
  inspectorTab: InspectorTab;
  headingRef: RefObject<HTMLHeadingElement | null>;
  headerRenaming: boolean;
  headerRenameDraft: string;
  setHeaderRenaming: (v: boolean) => void;
  setHeaderRenameDraft: (v: string) => void;
  headerEditBtnRef: RefObject<HTMLButtonElement | null>;
  hostNoticeDismissed: boolean;
  onDismissHostNotice: () => void;
  onRenameSession: (title: string) => void;
  onOpenCompactModal: () => void;
  onNavigateSession: (id: string) => void;
  onForkSession: () => void;
  onCreateChild: () => void;
  onToggleInspectorTab: (tab: InspectorTab) => void;
  onToggleInspector: () => void;
  onCancelSession: (subtree: boolean) => void;
};

/** Render the active workspace session header bar and dismissible host-mode warning banner. */
export function WorkspaceSessionHeader({
  session,
  isGlobalProject,
  currentScope,
  active,
  canEdit,
  busy,
  compacting,
  tokens,
  ctxPct,
  turnsCount,
  relatedCount,
  inspectorOpen,
  inspectorTab,
  headingRef,
  headerRenaming,
  headerRenameDraft,
  setHeaderRenaming,
  setHeaderRenameDraft,
  headerEditBtnRef,
  hostNoticeDismissed,
  onDismissHostNotice,
  onRenameSession,
  onOpenCompactModal,
  onNavigateSession,
  onForkSession,
  onCreateChild,
  onToggleInspectorTab,
  onToggleInspector,
  onCancelSession
}: Props) {
  const sessionTone = agentTone(session.agentName || 'Orchestra');

  return (
    <>
      <header className="chat-session-header ws-session-header">
        <div className="ws-session-identity">
          <span className={cx('ws-header-avatar', `ws-tone-${sessionTone.tone}`, active && 'live')}>
            {sessionTone.initials}
          </span>
          <div className="ws-session-title-block">
            <div className="ws-session-title-row">
              {headerRenaming ? (
                <form
                  className="ws-header-rename-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const next = headerRenameDraft.trim();
                    if (next) {
                      onRenameSession(next);
                    } else {
                      setHeaderRenaming(false);
                    }
                  }}
                >
                  <input
                    aria-label="Edit conversation title"
                    autoFocus
                    value={headerRenameDraft}
                    onChange={(e) => setHeaderRenameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.stopPropagation();
                        setHeaderRenaming(false);
                        scheduleFrame(() => headerEditBtnRef.current?.focus());
                      }
                    }}
                  />
                  <button type="submit" className="ws-row-icon-btn" aria-label="Save title">
                    <Check size={14} />
                  </button>
                  <button
                    type="button"
                    className="ws-row-icon-btn"
                    aria-label="Cancel edit"
                    onClick={() => {
                      setHeaderRenaming(false);
                      scheduleFrame(() => headerEditBtnRef.current?.focus());
                    }}
                  >
                    <X size={14} />
                  </button>
                </form>
              ) : (
                <>
                  <h2 ref={headingRef} tabIndex={-1}>
                    {session.agentName} · {session.title}
                  </h2>
                  {canEdit && (
                    <button
                      ref={headerEditBtnRef}
                      type="button"
                      className="ws-row-icon-btn ws-header-edit-btn"
                      title="Rename conversation"
                      aria-label="Rename current conversation"
                      onClick={() => {
                        setHeaderRenameDraft(session.title);
                        setHeaderRenaming(true);
                      }}
                    >
                      <Pencil size={13} />
                    </button>
                  )}
                </>
              )}
            </div>

            <small className="ws-session-meta">
              {active && <span className="ws-status-chip live">{session.status}</span>}
              {isGlobalProject && (
                <span className="ws-meta-chip ok">
                  <Globe size={11} aria-hidden="true" />
                  Global Admin
                </span>
              )}
              {session.mode === 'sandbox' ? (
                <span className="ws-meta-chip ok">
                  <ShieldCheck size={11} aria-hidden="true" />
                  sandbox
                </span>
              ) : (
                <span className={cx('ws-meta-chip', session.permissionMode === 'yolo' ? 'yolo' : 'muted')}>
                  {session.permissionMode === 'yolo' ? (
                    <Zap size={11} aria-hidden="true" />
                  ) : (
                    <Terminal size={11} aria-hidden="true" />
                  )}
                  {session.permissionMode === 'yolo' ? 'host · YOLO' : 'host'}
                </span>
              )}
              <span className="ws-meta-chip">
                {isGlobalProject ? 'Cross-project' : currentScope ? currentScope.name : 'Project chat'}
              </span>
            </small>
          </div>
        </div>

        <div className="ws-session-actions">
          {tokens && (
            <button
              type="button"
              className={cx('ws-tokens-pill', ctxPct !== null && ctxPct >= 75 && 'warn')}
              disabled={!canEdit || busy || compacting || active || turnsCount === 0}
              title={`Tokens: ${(tokens.total || 0).toLocaleString()} (In: ${(tokens.input || 0).toLocaleString()}, Out: ${(tokens.output || 0).toLocaleString()})${ctxPct !== null ? ` · Context ${ctxPct}%` : ''}. Click to compact.`}
              onClick={onOpenCompactModal}
            >
              {compacting ? (
                <Loader2 size={11} className="spin" aria-hidden="true" />
              ) : (
                <Hash size={11} aria-hidden="true" />
              )}
              <span>{formatTokenCount(tokens.total)} tok</span>
              {ctxPct !== null && <span className="ws-ctx-pct">{ctxPct}% ctx</span>}
              {canEdit && <span className="ws-tokens-compact-hint">Compact</span>}
            </button>
          )}

          {session.parentSessionId && (
            <button type="button" className="btn btn-sm" onClick={() => onNavigateSession(session.parentSessionId!)}>
              <ArrowUpLeft size={13} aria-hidden="true" />Return to parent
            </button>
          )}

          {session.forkedFromSessionId && (
            <button
              type="button"
              className="btn btn-sm"
              title="Open source conversation this fork branched from"
              onClick={() => onNavigateSession(session.forkedFromSessionId!)}
            >
              <GitFork size={13} aria-hidden="true" />Parent fork
            </button>
          )}

          {canEdit && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy || active}
              title="Fork conversation into a new branch"
              onClick={onForkSession}
            >
              <GitFork size={13} aria-hidden="true" />Fork
            </button>
          )}

          {canEdit && (
            <button type="button" className="btn btn-sm" disabled={busy} onClick={onCreateChild}>
              <Plus size={13} aria-hidden="true" />New child
            </button>
          )}

          <button
            type="button"
            aria-pressed={inspectorOpen && inspectorTab === 'memory'}
            className={cx('btn btn-sm', inspectorOpen && inspectorTab === 'memory' && 'ws-btn-active')}
            onClick={() => onToggleInspectorTab('memory')}
          >
            <BookOpen size={13} aria-hidden="true" />File memory
          </button>

          {session.scopeId && (
            <button
              type="button"
              aria-pressed={inspectorOpen && inspectorTab === 'files'}
              className={cx('btn btn-sm', inspectorOpen && inspectorTab === 'files' && 'ws-btn-active')}
              onClick={() => onToggleInspectorTab('files')}
            >
              <FileDiff size={13} aria-hidden="true" />Files
            </button>
          )}

          <button
            type="button"
            aria-pressed={inspectorOpen && inspectorTab === 'agents'}
            className={cx('btn btn-sm', inspectorOpen && inspectorTab === 'agents' && 'ws-btn-active')}
            onClick={() => onToggleInspectorTab('agents')}
          >
            <GitFork size={13} aria-hidden="true" />Agents
            {relatedCount > 0 && <span className="ws-btn-count">{relatedCount}</span>}
          </button>

          {canEdit && active && (
            <>
              <button
                type="button"
                className="btn btn-sm ws-btn-danger-ghost"
                disabled={busy}
                onClick={() => onCancelSession(false)}
              >
                <Square size={12} aria-hidden="true" />Stop session
              </button>
              <button
                type="button"
                className="btn btn-sm ws-btn-danger-ghost"
                disabled={busy}
                onClick={() => onCancelSession(true)}
              >
                Stop subtree
              </button>
            </>
          )}

          <button
            type="button"
            className="ws-row-icon-btn ws-inspector-toggle"
            title={inspectorOpen ? 'Hide inspector (⌘.)' : 'Show inspector (⌘.)'}
            aria-label={inspectorOpen ? 'Hide inspector' : 'Show inspector'}
            aria-expanded={inspectorOpen}
            onClick={onToggleInspector}
          >
            {inspectorOpen ? <PanelRightClose size={15} /> : <PanelRightOpen size={15} />}
          </button>
        </div>
      </header>

      {session.mode === 'host' && !hostNoticeDismissed && (
        <div className="chat-warning ws-host-notice">
          <AlertTriangle size={13} aria-hidden="true" />
          <span className="ws-banner-text">
            Host mode is not an OS sandbox.{' '}
            {session.permissionMode === 'yolo'
              ? 'YOLO mode is active: host commands run automatically.'
              : 'Scoped file tools check paths; host commands need approval (or enable YOLO).'}
          </span>
          <button
            type="button"
            className="ws-dismiss-btn"
            aria-label="Dismiss host mode notice"
            title="Dismiss"
            onClick={onDismissHostNotice}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}
    </>
  );
}
