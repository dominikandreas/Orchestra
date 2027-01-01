import React from 'react';
import { type RefObject } from 'react';
import { ArrowUpLeft, Check, FileEdit, GitFork, PanelRightClose, PanelRightOpen, Settings2, Terminal, X, Zap } from 'lucide-react';
import { WorkerModelsButton } from './WorkerModelsButton';
import { usePopover } from './usePopover';
import { cx } from '../lib';
import type { InspectorTab, WorkspaceScope, WorkspaceSession } from './types';
import { scheduleFrame } from './utils';

type Props = {
  session: WorkspaceSession;
  isGlobalProject: boolean;
  currentScope?: WorkspaceScope;
  active: boolean;
  canEdit: boolean;
  busy: boolean;
  compacting: boolean;
  edits: boolean;
  onEditsChange: (checked: boolean) => void;
  commands: boolean;
  onCommandsChange: (checked: boolean) => void;
  onPermissionModeChange?: (nextMode: 'manual' | 'yolo') => void;
  userId?: string;
  linkedWork: React.ReactNode;
  isAdmin: boolean;
  onUsage: () => void;
  turnsCount: number;
  relatedCount: number;
  inspectorOpen: boolean;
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

export function WorkspaceSessionHeader({
  session,
  isGlobalProject,
  currentScope,
  active,
  canEdit,
  busy,
  compacting,
  edits,
  onEditsChange,
  commands,
  onCommandsChange,
  onPermissionModeChange,
  userId,
  linkedWork,
  isAdmin,
  onUsage,
  turnsCount,
  relatedCount,
  inspectorOpen,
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
  // Unscoped host commands are valid for admins in host mode, while !edits still gates commands.
  const allowUnscopedHostCommands = isAdmin && session.mode === 'host';
  const commandsDisabled =
    !edits || (!session.scopeId && !allowUnscopedHostCommands) || (session.mode === 'host' && !isAdmin);

  const commandsDisabledReason = !edits
    ? 'Enable file edits first to allow commands.'
    : session.mode === 'host' && !isAdmin
      ? 'Host mode commands require administrator authority.'
      : !session.scopeId && !allowUnscopedHostCommands
        ? 'Commands require a conversation scoped to a subproject.'
        : allowUnscopedHostCommands && !session.scopeId
          ? 'Allow unscoped host command execution (administrator host mode; requires approval unless YOLO).'
          : 'Allow command execution (persists across turns).';

  const effectiveCommands = commands && !commandsDisabled;
  const isYolo = session.permissionMode === 'yolo';
  const {root, open, setOpen} = usePopover();
  const close = () => setOpen(false);
  const rename = () => {
    if (!canEdit) return;
    setHeaderRenameDraft(session.title);
    setHeaderRenaming(true);
  };
  return (
      <header className="chat-session-header ws-session-header">
        <div className="ws-session-identity">
          {session.parentSessionId && (
            <button type="button" className="ws-parent-link" onClick={() => onNavigateSession(session.parentSessionId!)}>
              <ArrowUpLeft size={13} aria-hidden="true" />Return to parent
            </button>
          )}

          {session.forkedFromSessionId && (
            <button
              type="button"
              className="ws-parent-link"
              title="Open source conversation this fork branched from"
              onClick={() => onNavigateSession(session.forkedFromSessionId!)}
            >
              <GitFork size={13} aria-hidden="true" />Parent fork
            </button>
          )}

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
                <h2 ref={headingRef} tabIndex={-1} onDoubleClick={rename}>
                  {session.title}<span> · {session.agentName}</span>
                </h2>
              )}
            </div>
            <small className="ws-session-meta">
              <span>{isGlobalProject ? 'Global Admin' : currentScope?.name || 'Project chat'}</span>
              {active && <><span className="ws-live-dot" />{session.status}</>}
              {isYolo && <span className="ws-meta-chip yolo">YOLO</span>}
            </small>
          </div>
        </div>
        <div className="ws-session-actions">
          {linkedWork}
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
          <div ref={root}>
            <button type="button" ref={headerEditBtnRef} className="ws-row-icon-btn ws-settings-trigger"
              aria-label="Chat settings" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
              <Settings2 size={17} />{isYolo && <span className="ws-live-dot attention" />}
            </button>
            <div className="ws-floating ws-settings" role="menu" aria-label="Chat settings menu" hidden={!open}>
              {open && canEdit && <>
                <strong>Permissions</strong>
                <div className="chat-permissions ws-perm-group">
                  <label
                    className={cx('ws-perm-pill', edits && 'active')}
                    title="Allow file & memory edits (persists across turns)."
                  >
                    <input
                      type="checkbox"
                      checked={edits}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        onEditsChange(checked);
                        if (!checked) onCommandsChange(false);
                      }}
                    />
                    <FileEdit size={12} aria-hidden="true" />
                    <span>File edits</span>
                  </label>

                  <label
                    className={cx(
                      'ws-perm-pill',
                      effectiveCommands && 'active',
                      commandsDisabled && 'disabled'
                    )}
                    title={commandsDisabledReason}
                  >
                    <input
                      type="checkbox"
                      checked={effectiveCommands}
                      onChange={(e) => onCommandsChange(e.target.checked)}
                      disabled={commandsDisabled}
                    />
                    <Terminal size={12} aria-hidden="true" />
                    <span>Commands</span>
                  </label>

                  {isAdmin && session.mode === 'host' && onPermissionModeChange && (
                    <button
                      type="button"
                      className={cx('ws-yolo-pill', isYolo && 'active')}
                      aria-pressed={isYolo}
                      disabled={busy}
                      title={
                        isYolo
                          ? 'YOLO mode active: host commands run immediately without approval prompts. Click to switch to Manual.'
                          : 'Manual mode: host commands pause for approval. Click to enable YOLO auto-execution.'
                      }
                      onClick={() => onPermissionModeChange(isYolo ? 'manual' : 'yolo')}
                    >
                      <Zap size={12} aria-hidden="true" />
                      <span>{isYolo ? 'YOLO' : 'Manual'}</span>
                    </button>
                  )}

                </div>
              </>}
              {open && session.mode === 'host' && !hostNoticeDismissed && <>
                <strong>Execution environment</strong>
                <small className="ws-host-info">Host mode is not an OS sandbox. {isYolo ? 'Allowed host commands run automatically.' : 'Scoped file tools check paths; host commands need approval.'}
                  <button type="button" aria-label="Dismiss host mode notice" onClick={onDismissHostNotice}><X size={13} /></button>
                </small>
              </>}
              {open && <strong>Delegation &amp; Usage</strong>}
              {canEdit && <WorkerModelsButton hidden={!open} onOpen={close} userId={userId} projectId={session.projectId} endpoint={`/workspace/sessions/${session.id}/worker-models`} />}
              {open && <div className="ws-menu-actions" onClick={e => {
                if ((e.target as Element).closest('button,a')) close();
              }}>
                <button type="button" onClick={onUsage}>Context &amp; usage</button>
                <a href="/settings?tab=usage">Plan usage</a>
                <strong>Panels</strong>
                <button type="button" onClick={() => onToggleInspectorTab('memory')}>File memory</button>
                {session.scopeId && <button type="button" onClick={() => onToggleInspectorTab('files')}>Files</button>}
                <button type="button" onClick={() => onToggleInspectorTab('agents')}>Agents ({relatedCount})</button>
                <button type="button" onClick={() => onToggleInspectorTab('activity')}>Activity</button>
                {canEdit && <>
                  <strong>Conversation</strong>
                  <button type="button" onClick={rename}>Rename</button>
                  <button type="button" disabled={busy || active} onClick={onForkSession}>Fork</button>
                  <button type="button" disabled={busy} onClick={onCreateChild}>New child</button>
                  <button type="button" disabled={busy || compacting || active || !turnsCount} onClick={onOpenCompactModal}>Compact conversation</button>
                  {active && <>
                    <button type="button" disabled={busy} onClick={() => onCancelSession(false)}>Stop session</button>
                    <button type="button" disabled={busy} onClick={() => onCancelSession(true)}>Stop subtree</button>
                  </>}
                </>}
              </div>}
            </div>
          </div>
        </div>
      </header>
  );
}
