import { ContextUsageSheet } from './usage/ContextUsageSheet';
import { useExternalApprovalControls } from './workspace/useExternalApprovalControls';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowDown, CheckCircle2, Loader2, Menu, RotateCw, X } from 'lucide-react';
import { cx, GLOBAL_WORKSPACE_PROJECT_ID, onInvalidate } from './lib';
import { consumePendingQuickPrompt, pickMostActiveProject } from './activity';
import { useAttachmentState } from './attachments';
import type {
  ChatWorkspaceProps,
  InspectorTab,
  WorkspaceProjectPayload,
  WorkspaceSession,
  WorkspaceSkill
} from './workspace/types';
import {
  groupTranscriptEvents,
  readDismissedHostNotice,
  readDismissedTurnErrors,
  readStoredPermissions,
  scheduleFrame,
  writeDismissedHostNotice
} from './workspace/utils';
import { SessionSidebar } from './workspace/SessionSidebar';
import { TranscriptTimeline } from './workspace/TranscriptTimeline';
import { ApprovalGate } from './workspace/ApprovalGate';
import { PendingApprovalsDock } from './workspace/PendingApprovalsDock';
import { WorkspaceComposer } from './workspace/WorkspaceComposer';
import { ContextInspector } from './workspace/ContextInspector';
import { LinkedWorkBar } from './workspace/LinkedWorkBar';
import { WorkspaceLaunchpad } from './workspace/WorkspaceLaunchpad';
import { useWorkspaceStream } from './workspace/useWorkspaceStream';
import { CompactSessionModal, DeleteSessionModal } from './workspace/WorkspaceModals';
import { useModelSelection } from './workspace/useModelSelection';
import { useTranscriptScroll } from './workspace/useTranscriptScroll';
import { useWorkspaceMemory } from './workspace/useWorkspaceMemory';
import { useAdminActionControls } from './workspace/useAdminActionControls';
import { useWorkspaceSessionActions } from './workspace/useWorkspaceSessionActions';
import { WorkspaceSessionHeader } from './workspace/WorkspaceSessionHeader';


export function ChatWorkspace({
  userId,
  api,
  projects,
  repos,
  connections,
  resources = [],
  workspaceSessions = [],
  projectId,
  sessionId,
  hideSidebar = false,
  initialInspectorTab,
  initialAgentId,
  initialScopeId,
  canEdit,
  isAdmin,
  onProject,
  onSession,
  onOpenProject,
  onOpenJob,
  onOpenChange,
  onOpenExternalDeployment,
  onOpenApprovals,
  onOpenSystemSettings,
  liveStream = false
}: ChatWorkspaceProps) {
  const effectiveProjectId = projectId === GLOBAL_WORKSPACE_PROJECT_ID && !isAdmin ? 'all' : projectId;
  const project =
    effectiveProjectId === 'all'
      ? pickMostActiveProject(projects, { workspaceSessions, repos }, isAdmin)
      : effectiveProjectId;
  const isGlobalProject = project === GLOBAL_WORKSPACE_PROJECT_ID;
  const projectRecord = isGlobalProject
    ? { id: GLOBAL_WORKSPACE_PROJECT_ID, name: 'Global Admin Workspace' }
    : projects.find((p) => p.id === project);

  const [workspace, setWorkspace] = useState<WorkspaceProjectPayload>({
    sessions: [],
    scopes: [],
    agents: []
  });

  const [scope, setScope] = useState(initialScopeId || '');
  const [agent, setAgent] = useState(initialAgentId || 'orchestra');
  const [mode, setMode] = useState('host');
  const [newTitle, setNewTitle] = useState('');
  const [message, setMessage] = useState('');
  const attachmentState = useAttachmentState();
  const [edits, setEdits] = useState(() => readStoredPermissions(project).allowEdits);
  const [commands, setCommands] = useState(() => readStoredPermissions(project).allowCommands);
  const [hostNoticeDismissed, setHostNoticeDismissed] = useState(() => readDismissedHostNotice());
  const [dismissedErrorIds, setDismissedErrorIds] = useState<Set<string>>(() =>
    new Set(sessionId ? readDismissedTurnErrors(sessionId) : [])
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [successNotice, setSuccessNotice] = useState('');

  const [usageOpen, setUsageOpen] = useState(false);
  const [compactModalOpen, setCompactModalOpen] = useState(false);
  const [compactInstructions, setCompactInstructions] = useState('');
  const [compacting, setCompacting] = useState(false);
  const [deleteConfirmSession, setDeleteConfirmSession] = useState<WorkspaceSession | null>(null);

  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('memory');

  const [headerRenaming, setHeaderRenaming] = useState(false);
  const [headerRenameDraft, setHeaderRenameDraft] = useState('');

  const [navOpen, setNavOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(() => (typeof window !== 'undefined' ? window.innerWidth <= 820 : false));
  const [projectState, setProjectState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [projectError, setProjectError] = useState('');

  const conversationRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const navButtonRef = useRef<HTMLButtonElement>(null);
  const headerEditBtnRef = useRef<HTMLButtonElement>(null);
  const inspectorOpenerRef = useRef<HTMLElement | null>(null);
  const pendingFocus = useRef<string | null>(null);
  const pendingOpeningDraft = useRef<{ sessionId: string; text: string } | null>(null);
  const pendingSessionError = useRef<{ sessionId: string; message: string } | null>(null);
  const projectGeneration = useRef(0);

  const [target, setTarget] = useState('');
  const [communication, setCommunication] = useState('');
  const [scopeRepo, setScopeRepo] = useState('');
  const [scopeName, setScopeName] = useState('');
  const [directory, setDirectory] = useState('');

  useEffect(() => {
    if (initialAgentId) setAgent(initialAgentId);
  }, [initialAgentId]);

  useEffect(() => {
    if (initialScopeId) setScope(initialScopeId);
  }, [initialScopeId]);

  useEffect(() => {
    if (projectState === 'ready' && scope && !workspace.scopes.some((s) => s.id === scope)) {
      setScope('');
    }
  }, [projectState, scope, workspace.scopes]);

  useEffect(() => {
    if (isGlobalProject && mode === 'sandbox') {
      setMode('host');
    }
  }, [isGlobalProject, mode]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => setIsMobile(window.innerWidth <= 820);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const {
    snapshot,
    setSnapshot,
    stream,
    activity,
    generation,
    hasOlder,
    loadingOlder,
    loadOlder,
    reloadFullSnapshot
  } = useWorkspaceStream({
    api,
    project,
    sessionId,
    liveStream,
    onError: setError
  });

  const session = snapshot?.session;

  const { connection, model, thinkingLevel, validModel, modelSelection, resetSessionPrefSync } = useModelSelection({
    api,
    project,
    sessionId,
    session,
    connections
  });

  const {
    following,
    transcriptRef,
    transcriptEndRef,
    onTranscriptScroll,
    jumpToLatest,
    resetScroll,
    prepareForSend,
    pauseResumeAfterSend,
    preserveScrollBeforePrepend,
    restoreScrollAfterPrepend
  } = useTranscriptScroll({
    stream,
    sessionId,
    activeSessionId: session?.id,
    approvalsCount: snapshot?.approvals?.length,
    actionsCount: (snapshot?.actions?.length || 0) + (snapshot?.externalOperations?.length || 0),
    inspectorOpen,
    conversationRef
  });

  const {
    memory,
    memoryPath,
    setMemoryPath,
    memoryDraft,
    setMemoryDraft,
    memoryLoading,
    memoryError,
    loadMemory,
    resetMemory
  } = useWorkspaceMemory({
    api,
    sessionId,
    activeSessionId: session?.id,
    inspectorOpen,
    inspectorTab,
    generation
  });

  // Load & refresh project workspace payload
  useEffect(() => {
    const epoch = ++projectGeneration.current;
    setProjectState('loading');
    setProjectError('');
    setBusy(false);
    setWorkspace({ sessions: [], scopes: [], agents: [] });
    setScope(initialScopeId || '');
    setAgent(initialAgentId || 'orchestra');
    setNewTitle('');
    setScopeRepo('');
    setDirectory('');
    setScopeName('');
    setError('');
    setSuccessNotice('');
    const storedPerms = readStoredPermissions(project);
    setEdits(storedPerms.allowEdits);
    setCommands(storedPerms.allowCommands);

    if (!project) {
      setProjectState('ready');
      return;
    }

    let stopped = false;
    let loading = false;
    let pendingReload = false;
    const load = async () => {
      if (loading) {
        pendingReload = true;
        return;
      }
      loading = true;
      try {
        const next = (await api(`/workspace/projects/${encodeURIComponent(project)}`)) as WorkspaceProjectPayload;
        if (!stopped && epoch === projectGeneration.current) {
          setWorkspace(next);
          setProjectState('ready');
          setProjectError('');
        }
      } catch (e) {
        if (!stopped && epoch === projectGeneration.current) {
          setProjectState('error');
          setProjectError(String(e));
        }
      } finally {
        loading = false;
        if (pendingReload && !stopped && epoch === projectGeneration.current) {
          pendingReload = false;
          void load();
        }
      }
    };

    void load();

    if (liveStream) {
      const off = onInvalidate(
        ['workspaceSessions', 'workspaceScopes', 'workspaceApprovals', 'agents', 'adminActions', 'resources'],
        () => {
          void load();
        }
      );
      const timer = setInterval(() => {
        if (typeof document === 'undefined' || document.visibilityState === 'visible') {
          void load();
        }
      }, 15000);
      return () => {
        stopped = true;
        off();
        clearInterval(timer);
      };
    }

    const timer = setInterval(load, 1800);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [project, liveStream]);

  // Reset composer and transient UI state when switching sessions or projects
  useEffect(() => {
    resetMemory();
    resetSessionPrefSync();
    resetScroll();
    setBusy(false);
    setUsageOpen(false);
    setHeaderRenaming(false);
    setCompactModalOpen(false);
    setCompactInstructions('');
    setTarget('');
    setSuccessNotice('');
    attachmentState.clear();
    setDismissedErrorIds(new Set(sessionId ? readDismissedTurnErrors(sessionId) : []));

    if (pendingSessionError.current && pendingSessionError.current.sessionId === sessionId) {
      setError(pendingSessionError.current.message);
      pendingSessionError.current = null;
    } else {
      setError('');
    }

    const quickDraft = consumePendingQuickPrompt(sessionId);
    if (pendingOpeningDraft.current && pendingOpeningDraft.current.sessionId === sessionId) {
      setMessage(pendingOpeningDraft.current.text);
      pendingOpeningDraft.current = null;
    } else if (quickDraft) {
      setMessage(quickDraft);
    } else {
      setMessage('');
    }

    if (!sessionId || !project) {
      setInspectorOpen(false);
    }
  }, [sessionId, project, resetMemory, resetSessionPrefSync, resetScroll]);

  useEffect(() => {
    if ((session && !session.scopeId && inspectorTab === 'files') || (isGlobalProject && inspectorTab === 'setup')) {
      setInspectorTab('memory');
    }
  }, [session, inspectorTab, isGlobalProject]);

  const openedInspectors = useRef(new Set<string>());
  useEffect(() => {
    if (!session || session.id !== sessionId) return;
    const setupAllowed = !isGlobalProject && session.projectId && session.projectId !== GLOBAL_WORKSPACE_PROJECT_ID;
    const requested = initialInspectorTab && (initialInspectorTab !== 'files' || session.scopeId) &&
      (initialInspectorTab !== 'setup' || setupAllowed);
    const autoSetup = setupAllowed && session.conversationScope === 'setup' && !isMobile;
    const next = requested ? initialInspectorTab : autoSetup ? 'setup' : undefined;
    if (!next) return;
    const key = session.id + ':' + next;
    if (openedInspectors.current.has(key)) return;
    openedInspectors.current.add(key);
    setInspectorTab(next);
    setInspectorOpen(true);
  }, [session, sessionId, initialInspectorTab, isGlobalProject, isMobile]);

  useEffect(() => {
    if (session && pendingFocus.current === session.id) {
      headingRef.current?.focus({ preventScroll: true });
      pendingFocus.current = null;
    }
  }, [session]);

  const navigateSession = (id: string, targetProjectId?: string) => {
    setNavOpen(false);
    pendingFocus.current = id;
    if (session?.id === id && (!targetProjectId || targetProjectId === project)) {
      headingRef.current?.focus({ preventScroll: true });
      pendingFocus.current = null;
    }
    onSession(id, targetProjectId);
  };

  const {
    action,
    create,
    handleQuickStart,
    handleEditsChange,
    handleCommandsChange,
    send,
    patchSessionMeta,
    handlePermissionModeChange,
    handleDeleteSessionConfirmed,
    handleForkSession,
    handleEditTurn,
    handleDeleteTurn,
    handleCompactSession,
    handleDismissTurnError
  } = useWorkspaceSessionActions({
    userId,
    api,
    project,
    sessionId,
    session,
    isGlobalProject,
    isAdmin,
    canEdit,
    scope,
    agent,
    mode,
    newTitle,
    setNewTitle,
    connection,
    model,
    thinkingLevel,
    validModel,
    message,
    setMessage,
    attachmentState,
    edits,
    setEdits,
    commands,
    setCommands,
    compactInstructions,
    setCompactInstructions,
    setCompactModalOpen,
    setCompacting,
    setDeleteConfirmSession,
    setWorkspace,
    setSnapshot,
    setBusy,
    setError,
    setSuccessNotice,
    setDismissedErrorIds,
    generation,
    projectGeneration,
    pendingOpeningDraft,
    pendingSessionError,
    navigateSession,
    onSession,
    reloadFullSnapshot,
    prepareForSend
  });

  const {
    decidingActionId,
    actionLogs,
    restartNotice,
    dismissRestartNotice,
    pendingAdminApprovals,
    handleDecideAdminAction,
    handleDeleteAdminAction,
    handleLoadActionLog
  } = useAdminActionControls({
    api,
    isAdmin,
    liveStream,
    sessionId,
    workspaceActions: workspace.actions,
    snapshotActions: snapshot?.actions,
    setSnapshot,
    setBusy,
    setError,
    reloadFullSnapshot,
    runAction: action
  });

  const { pendingExternalApprovals, decidingExternalId, handleApproveExternal, handleRejectExternal, handleRefreshExternal } =
    useExternalApprovalControls({ api, isAdmin, liveStream, sessionId, snapshot, setSnapshot, setBusy, setError });
  const externalControls = {
    decidingExternalId, onOpenExternalDeployment,
    onApproveExternal: handleApproveExternal,
    onRejectExternal: handleRejectExternal,
    onRefreshExternal: handleRefreshExternal
  };

  const closeInspector = useCallback(() => {
    setInspectorOpen(false);
    const opener = inspectorOpenerRef.current;
    inspectorOpenerRef.current = null;
    if (opener && opener.isConnected) {
      scheduleFrame(() => opener.focus());
    }
  }, []);

  const openInspectorTab = (nextTab: InspectorTab, toggleIfActive = false) => {
    if (toggleIfActive && inspectorOpen && inspectorTab === nextTab) {
      closeInspector();
      return;
    }
    if (!inspectorOpen && typeof document !== 'undefined') {
      inspectorOpenerRef.current = document.activeElement as HTMLElement | null;
    }
    setInspectorTab(nextTab);
    setInspectorOpen(true);
    if (nextTab === 'memory' && memory === null && !memoryLoading) {
      void loadMemory();
    }
  };

  const active = Boolean(snapshot?.turns?.some((t) => ['running', 'queued'].includes(t.status)));
  const related = useMemo(
    () => workspace.sessions.filter((s) => s.id === session?.parentSessionId || s.parentSessionId === session?.id),
    [workspace.sessions, session?.id, session?.parentSessionId]
  );

  const currentScope = useMemo(
    () => workspace.scopes.find((sc) => sc.id === session?.scopeId),
    [workspace.scopes, session?.scopeId]
  );

  const activeSkills = useMemo<WorkspaceSkill[]>(() => {
    const merged = new Map<string, WorkspaceSkill>();
    for (const r of resources || []) {
      if (r.kind !== 'skill' || !r.active) continue;
      if (!isGlobalProject && r.projectId && r.projectId !== project) continue;
      merged.set(r.id, {
        id: r.id,
        name: r.name,
        description: r.description,
        projectId: r.projectId,
        active: r.active,
        version: r.version,
        content: r.content
      });
    }
    for (const sk of workspace.skills || []) {
      if (sk.active === false) continue;
      if (!isGlobalProject && sk.projectId && sk.projectId !== project) continue;
      merged.set(sk.id, sk);
    }
    return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [resources, workspace.skills, project, isGlobalProject]);

  const { items: transcriptItems, contextSnapshots } = useMemo(
    () =>
      groupTranscriptEvents(
        stream,
        workspace.sessions,
        session?.agentName || 'Agent',
        snapshot?.turns || [],
        active
      ),
    [stream, workspace.sessions, session?.agentName, snapshot?.turns, active]
  );

  const tokens = snapshot?.tokens;
  const ctxPct =
    tokens?.contextWindow && tokens.contextWindow > 0 && tokens.lastInputTokens > 0
      ? Math.min(100, Math.round((tokens.lastInputTokens / tokens.contextWindow) * 100))
      : null;
  const linkedJobs = snapshot?.linkedJobs;

  const handleWorkspaceKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape' && navOpen) {
      setNavOpen(false);
      navButtonRef.current?.focus();
    } else if (
      e.key === 'Escape' &&
      inspectorOpen &&
      session &&
      typeof window !== 'undefined' &&
      window.innerWidth <= 1180
    ) {
      e.stopPropagation();
      closeInspector();
    } else if ((e.metaKey || e.ctrlKey) && e.key === '.' && session) {
      e.preventDefault();
      if (inspectorOpen) closeInspector();
      else openInspectorTab(inspectorTab);
    }
  };

  const mobileStageObscured = isMobile && ((!hideSidebar && navOpen) || (inspectorOpen && Boolean(session)));
  const mobileSidebarObscured = isMobile && inspectorOpen && Boolean(session);

  return (
    <section
      className={cx(
        'chat-workspace ws-workbench',
        hideSidebar && 'ws-no-sidebar',
        inspectorOpen && session && 'ws-has-inspector',
        inspectorOpen && session && inspectorTab === 'setup' && 'ws-inspector-setup'
      )}
      aria-label="Persistent agent workspace"
      onKeyDown={handleWorkspaceKeyDown}
    >
{!hideSidebar && (
        <>
      <button
        ref={navButtonRef}
        type="button"
        className="chat-mobile-nav btn"
        aria-expanded={navOpen}
        aria-controls="chat-session-navigation"
        inert={(mobileSidebarObscured || undefined) as any}
        onClick={() => setNavOpen(!navOpen)}
      >
        <Menu size={14} aria-hidden="true" />
        {navOpen ? 'Close conversations' : 'Conversations & project'}
      </button>

      {navOpen && (
        <div
          className="ws-mobile-backdrop"
          aria-hidden="true"
          onClick={() => {
            setNavOpen(false);
            navButtonRef.current?.focus();
          }}
        />
      )}

      <SessionSidebar
        projects={projects}
        repos={repos}
        projectId={projectId}
        project={project}
        sessionId={sessionId}
        workspace={workspace}
        projectState={projectState}
        projectError={projectError}
        canEdit={canEdit}
        isAdmin={isAdmin}
        busy={busy}
        navOpen={navOpen}
        inertHidden={mobileSidebarObscured}
        scope={scope}
        onScopeChange={setScope}
        agent={agent}
        onAgentChange={setAgent}
        mode={mode}
        onModeChange={setMode}
        newTitle={newTitle}
        onNewTitleChange={setNewTitle}
        modelSelection={modelSelection}
        onProjectChange={onProject}
        onSelectSession={navigateSession}
        onCreateSession={() => void action(async () => { await create(undefined, newTitle.trim() || undefined); })}
        onRenameSession={(id, title) => action(() => patchSessionMeta(id, { title }))}
        onTogglePin={(id, pinned) => action(() => patchSessionMeta(id, { pinned }))}
        onToggleArchive={(id, archived) => action(() => patchSessionMeta(id, { archived }))}
        onRequestDeleteSession={(s) => setDeleteConfirmSession(s)}
        scopeRepo={scopeRepo}
        onScopeRepoChange={setScopeRepo}
        scopeName={scopeName}
        onScopeNameChange={setScopeName}
        directory={directory}
        onDirectoryChange={setDirectory}
        onAddScope={() =>
          void action(async () => {
            const epoch = projectGeneration.current;
            await api(`/workspace/projects/${encodeURIComponent(project)}/scopes`, 'POST', {
              repoId: scopeRepo,
              name: scopeName,
              directory
            });
            const next = (await api(`/workspace/projects/${encodeURIComponent(project)}`)) as WorkspaceProjectPayload;
            if (epoch === projectGeneration.current) {
              setWorkspace(next);
              setScopeName('');
              setDirectory('');
            }
          })
        }
        onExportLegacy={() =>
          void action(async () => {
            const data = await api(`/workspace/projects/${encodeURIComponent(project)}/legacy-export`);
            const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
            const a = document.createElement('a');
            a.href = url;
            a.download = `orchestra-legacy-${project}.json`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          })
        }
        onOpenProject={!isGlobalProject ? onOpenProject : undefined}
      />
        </>
      )}

      <div
        ref={conversationRef}
        className="chat-conversation ws-stage"
        aria-hidden={mobileStageObscured || undefined}
        inert={(mobileStageObscured || undefined) as any}
      >
        <div className="chat-live-status" role="status" aria-live="polite" aria-atomic="true">
          {activity}
        </div>

        {restartNotice && (
          <div className="note note-warn ws-restart-banner" role="status">
            <span className="ws-restart-banner-text">
              <Loader2 size={14} className="spin" aria-hidden="true" />
              <span>{restartNotice}</span>
            </span>
            <span className="ws-restart-banner-actions">
              <button type="button" className="btn btn-xs" onClick={() => window.location.reload()}>
                <RotateCw size={12} aria-hidden="true" />
                <span>Reload now</span>
              </button>
              <button
                type="button"
                className="ws-dismiss-btn"
                aria-label="Dismiss restart notice"
                onClick={dismissRestartNotice}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </span>
          </div>
        )}

        {successNotice && (
          <div className="note note-ok ws-success-banner" role="status">
            <span className="ws-banner-text">
              <CheckCircle2 size={14} aria-hidden="true" /> {successNotice}
            </span>
            <button type="button" className="ws-dismiss-btn" aria-label="Dismiss notice" onClick={() => setSuccessNotice('')}>
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        )}

        {error && (
          <div role="alert" className="chat-warning ws-error-banner">
            <AlertTriangle size={15} aria-hidden="true" />
            <span className="ws-banner-text">{error}</span>
            <button
              type="button"
              className="ws-dismiss-btn"
              aria-label="Dismiss error"
              title="Dismiss"
              onClick={() => setError('')}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        )}

        {!session ? (
          <>
            <WorkspaceLaunchpad
              project={project}
              projectName={projectRecord?.name}
              sessionId={sessionId}
              error={error}
              projectState={projectState}
              workspace={workspace}
              canEdit={canEdit}
              isAdmin={isAdmin}
              busy={busy}
              scope={scope}
              onScopeChange={setScope}
              agent={agent}
              onAgentChange={setAgent}
              mode={mode}
              onModeChange={setMode}
              modelSelection={modelSelection}
              onProjectChange={onProject}
              onSelectSession={navigateSession}
              onQuickStart={handleQuickStart}
              onOpenProject={!isGlobalProject ? onOpenProject : undefined}
            />
            {isAdmin && (pendingAdminApprovals.length > 0 || pendingExternalApprovals.length > 0) && (
              <div className="ws-composer-dock">
                <PendingApprovalsDock
                  {...externalControls}
                  externalPending={pendingExternalApprovals}
                  pending={pendingAdminApprovals}
                  currentSessionId=""
                  decidingActionId={decidingActionId}
                  busy={busy}
                  onDecide={(id, dec) => void handleDecideAdminAction(id, dec)}
                  onOpenApprovalsTab={onOpenApprovals}
                  onOpenSession={(sid, pid) => navigateSession(sid, pid)}
                />
              </div>
            )}
          </>
        ) : (
          <>
            <WorkspaceSessionHeader
              session={session}
              isGlobalProject={isGlobalProject}
              currentScope={currentScope}
              active={active}
              canEdit={canEdit}
              busy={busy}
              compacting={compacting}
              key={session.id}
              userId={userId}
              isAdmin={isAdmin}
              onUsage={() => setUsageOpen(true)}
              edits={edits}
              onEditsChange={handleEditsChange}
              commands={commands}
              onCommandsChange={handleCommandsChange}
              onPermissionModeChange={handlePermissionModeChange}
              linkedWork={
                <LinkedWorkBar
                  sessionId={session.id}
                  linkedJobs={linkedJobs}
                  onOpenJob={onOpenJob}
                  onOpenChange={onOpenChange}
                  onOpenSystemSettings={onOpenSystemSettings}
                  onOpenActivity={() => openInspectorTab('activity')}
                />
              }
              turnsCount={snapshot?.turns?.length || 0}
              relatedCount={related.length}
              inspectorOpen={inspectorOpen}
              headingRef={headingRef}
              headerRenaming={headerRenaming}
              headerRenameDraft={headerRenameDraft}
              setHeaderRenaming={setHeaderRenaming}
              setHeaderRenameDraft={setHeaderRenameDraft}
              headerEditBtnRef={headerEditBtnRef}
              hostNoticeDismissed={hostNoticeDismissed}
              onDismissHostNotice={() => {
                setHostNoticeDismissed(true);
                writeDismissedHostNotice(true);
              }}
              onRenameSession={(next) =>
                void action(async () => {
                  await patchSessionMeta(session.id, { title: next });
                  setHeaderRenaming(false);
                })
              }
              onOpenCompactModal={() => setCompactModalOpen(true)}
              onNavigateSession={(id) => navigateSession(id)}
              onForkSession={() => void handleForkSession()}
              onCreateChild={() => void action(async () => { await create(session.id); })}
              onToggleInspectorTab={(tab) => openInspectorTab(tab, true)}
              onToggleInspector={() => {
                if (inspectorOpen) closeInspector();
                else openInspectorTab(inspectorTab);
              }}
              onCancelSession={(subtree) =>
                void action(async () => {
                  await api(
                    `/workspace/sessions/${encodeURIComponent(session.id)}/cancel`,
                    'POST',
                    subtree ? { subtree: true } : {}
                  );
                })
              }
            />

            <div className="ws-transcript-shell">
              <TranscriptTimeline
                session={session}
                scope={currentScope}
                sessions={workspace.sessions}
                items={transcriptItems}
                turns={snapshot?.turns || []}
                compactions={snapshot?.compactions || []}
                {...externalControls}
                externalOperations={snapshot?.externalOperations}
                actions={snapshot?.actions || []}
                actionLogs={actionLogs}
                decidingActionId={decidingActionId}
                active={active}
                canEdit={canEdit}
                isAdmin={isAdmin}
                busy={busy}
                dismissedErrorIds={dismissedErrorIds}
                onDismissTurnError={handleDismissTurnError}
                onEditTurn={handleEditTurn}
                onDeleteTurn={handleDeleteTurn}
                onForkFromTurn={handleForkSession}
                onDecideAction={(id, dec) => void handleDecideAdminAction(id, dec)}
                onDeleteAction={(id) => void handleDeleteAdminAction(id)}
                onLoadActionLog={(id) => void handleLoadActionLog(id)}
                transcriptRef={transcriptRef}
                transcriptEndRef={transcriptEndRef}
                onTranscriptScroll={onTranscriptScroll}
                hasOlder={hasOlder}
                loadingOlder={loadingOlder}
                onLoadOlder={loadOlder}
                onBeforePrepend={preserveScrollBeforePrepend}
                onRestorePrependScroll={restoreScrollAfterPrepend}
                onSelectSession={navigateSession}
                onUseStarterPrompt={(prompt) => {
                  setMessage(prompt);
                  scheduleFrame(() => {
                    conversationRef.current?.querySelector<HTMLTextAreaElement>('.ws-composer-input')?.focus();
                  });
                }}
              />

              {!following && (
                <button type="button" className="btn chat-jump-latest ws-jump-latest" aria-label="Jump to latest" onClick={jumpToLatest}>
                  <ArrowDown size={17} aria-hidden="true" /><span className="sr-only">Jump to latest</span>
                </button>
              )}
            </div>

            <ApprovalGate
              approvals={snapshot?.approvals || []}
              isAdmin={isAdmin}
              canEdit={canEdit}
              busy={busy}
              onDecide={(approvalId, approve) =>
                void action(async () => {
                  await api(`/workspace/approvals/${encodeURIComponent(approvalId)}`, 'POST', { approve });
                })
              }
            />

            {isAdmin && (pendingAdminApprovals.length > 0 || pendingExternalApprovals.length > 0) && (
              <PendingApprovalsDock
                {...externalControls}
                externalPending={pendingExternalApprovals}
                pending={pendingAdminApprovals}
                currentSessionId={session.id}
                decidingActionId={decidingActionId}
                busy={busy}
                onDecide={(id, dec) => void handleDecideAdminAction(id, dec)}
                onOpenApprovalsTab={onOpenApprovals}
                onOpenSession={(sid, pid) => navigateSession(sid, pid)}
              />
            )}

            {canEdit && (
              <div className="ws-composer-dock">
                <WorkspaceComposer
                  session={session}
                  ctxPct={ctxPct}
                  compacting={compacting}
                  onUsage={() => setUsageOpen(true)}
                  busy={busy}
                  active={active}
                  {...modelSelection}
                  message={message}
                  onMessageChange={(next) => {
                    if (next.trim().length > 0) pauseResumeAfterSend();
                    setMessage(next);
                  }}
                  images={attachmentState.images}
                  attachments={attachmentState.attachments}
                  onAddFiles={attachmentState.addFiles}
                  onRemoveImage={attachmentState.removeImage}
                  onRemoveAttachment={attachmentState.removeAttachment}
                  onPasteFiles={attachmentState.handlePaste}
                  onDropFiles={attachmentState.handleDrop}
                  skills={activeSkills}
                  onSend={() => void action(send)}
                  onCancel={() =>
                    void action(async () => {
                      await api(`/workspace/sessions/${encodeURIComponent(session.id)}/cancel`, 'POST', {});
                    })
                  }
                />
              </div>
            )}
          </>
        )}
      </div>

      {inspectorOpen && session && (
        <div className="ws-inspector-backdrop" aria-hidden="true" onClick={closeInspector} />
      )}

      {session && (
        <ContextInspector
          isAdmin={isAdmin}
          isGlobalProject={isGlobalProject}
          onOpenProject={!isGlobalProject ? onOpenProject : undefined}
          onOpenExternalDeployment={onOpenExternalDeployment}
          onUsePrompt={text => {
            setMessage(text);
            if (isMobile) setInspectorOpen(false);
            scheduleFrame(() => document.querySelector<HTMLElement>('.ws-composer-input')?.focus());
          }}
          api={api}
          session={session}
          sessions={workspace.sessions}
          scopes={workspace.scopes}
          agents={workspace.agents}
          turns={snapshot?.turns || []}
          linkedJobs={linkedJobs}
          contextSnapshots={contextSnapshots}
          onOpenJob={onOpenJob}
          onOpenChange={onOpenChange}
          onOpenSystemSettings={onOpenSystemSettings}
          open={inspectorOpen}
          tab={inspectorTab}
          onTabChange={setInspectorTab}
          onClose={closeInspector}
          canEdit={canEdit}
          busy={busy}
          memory={memory}
          memoryPath={memoryPath}
          memoryDraft={memoryDraft}
          memoryLoading={memoryLoading}
          memoryError={memoryError}
          onSelectMemoryPath={(nextPath) => {
            setMemoryPath(nextPath);
          }}
          onMemoryDraftChange={setMemoryDraft}
          onReloadMemory={() => void loadMemory({ resetDrafts: true })}
          onSaveMemory={() =>
            void action(async () => {
              const savingPath = memoryPath;
              await api(`/workspace/sessions/${encodeURIComponent(session.id)}/memory`, 'PUT', {
                path: savingPath,
                content: memoryDraft,
                revision: memory?.find((f) => f.path === savingPath)?.revision
              });
              await loadMemory({ clearPath: savingPath });
            })
          }
          onSelectSession={navigateSession}
          onCreateChild={() => void action(async () => { await create(session.id); })}
          target={target}
          onTargetChange={setTarget}
          communication={communication}
          onCommunicationChange={setCommunication}
          onCommunicate={() =>
            void action(async () => {
              await api(`/workspace/sessions/${encodeURIComponent(session.id)}/communicate`, 'POST', {
                toSessionId: target,
                text: communication
              });
              setCommunication('');
            })
          }
        />
      )}

      {usageOpen && session && <ContextUsageSheet
        projectId={project} connectionId={connection}
        used={tokens?.lastInputTokens || 0} capacity={tokens?.contextWindow || 0}
        input={tokens?.input || 0} output={tokens?.output || 0}
        cacheRead={tokens?.cacheRead || 0} cacheWrite={tokens?.cacheWrite || 0}
        compacting={compacting}
        canCompact={canEdit && !busy && !active && Boolean(snapshot?.turns?.length)}
        onClose={() => setUsageOpen(false)}
        onCompact={() => { setUsageOpen(false); setCompactModalOpen(true); }}
      />}
      <CompactSessionModal
        open={Boolean(compactModalOpen && session)}
        compacting={compacting}
        instructions={compactInstructions}
        onInstructionsChange={setCompactInstructions}
        tokens={tokens}
        ctxPct={ctxPct}
        onCompact={() => void handleCompactSession()}
        onClose={() => setCompactModalOpen(false)}
      />

      <DeleteSessionModal
        session={deleteConfirmSession}
        busy={busy}
        onConfirm={() => {
          if (deleteConfirmSession) void handleDeleteSessionConfirmed(deleteConfirmSession);
        }}
        onClose={() => setDeleteConfirmSession(null)}
      />
    </section>
  );
}
