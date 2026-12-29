import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Archive,
  ArchiveRestore,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  FolderGit2,
  GitBranch,
  GitFork,
  GitPullRequest,
  Globe,
  Home,
  Moon,
  PanelLeftClose,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Rocket,
  RotateCw,
  Search,
  Settings2,
  Sun,
  Terminal,
  Trash2,
  X,
  Zap
} from 'lucide-react';
import {
  activeStatuses,
  ago,
  api,
  cx,
  emitInvalidate,
  GLOBAL_WORKSPACE_PROJECT_ID,
  label,
  realProjectId,
  type Item
} from './lib';
import {
  countExternalPending,
  isChangeNeedingAttention,
  isEmptyCanonicalChangeConversation,
  itemBelongsToProject,
  pickMostActiveProject,
  sortProjectsByActivity,
  sortWorkspaceSessions
} from './activity';
import { DeleteSessionModal } from './workspace/WorkspaceModals';
import type { WorkspaceSession } from './workspace/types';
import { Dot } from './ui';

export type PrimaryNavItem = {
  id: string;
  name: string;
  icon: typeof Home;
  active: boolean;
};

export function buildPrimaryNav(opts: {
  page: string;
  entityId: string | null;
  project: string;
  isStudioView?: boolean;
  canEdit?: boolean;
}): PrimaryNavItem[] {
  const { page, canEdit } = opts;
  return [
    { id: 'home', name: 'Home', icon: Home, active: page === 'home' },
    { id: 'changes', name: 'Changes', icon: GitPullRequest, active: page === 'changes' },
    { id: 'sessions', name: 'Task Runs', icon: Activity, active: page === 'sessions' },
    { id: 'deployments', name: 'Deployments', icon: Rocket, active: page === 'deployments' },
    ...(canEdit !== false
      ? [{ id: 'consoles', name: 'Consoles', icon: Terminal, active: page === 'consoles' }]
      : []),
    { id: 'automations', name: 'Automations', icon: Zap, active: page === 'automations' }
  ];
}

export function buildSystemNav(opts: { page: string; entityId: string | null }): PrimaryNavItem[] {
  const { page, entityId } = opts;
  return [
    { id: 'repositories', name: 'Repositories', icon: FolderGit2, active: page === 'repositories' && !entityId },
    { id: 'agents', name: 'Identities', icon: Bot, active: page === 'agents' && !entityId },
    { id: 'settings', name: 'Settings', icon: Settings2, active: page === 'settings' && !entityId }
  ];
}

type TreeFilter = 'all' | 'active' | 'pinned';

interface UnifiedSidebarProps {
  me: Item;
  state: Item;
  page: string;
  entityId: string | null;
  project: string;
  isAdmin: boolean;
  canEdit: boolean;
  adminPending: number;
  sidebarOpen: boolean;
  theme: string;
  reloading: boolean;
  canInstallPwa?: boolean;
  onInstallPwa?: () => void;
  onToggleTheme: () => void;
  onTriggerReload: () => void;
  onCollapse: () => void;
  onOpenSearch: () => void;
  onNavigate: (page: string, id?: string | null, project?: string, query?: Record<string, string>) => void;
  onNewChat: (targetProjectId?: string) => void;
  onNewProject: () => void;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, tone?: 'ok' | 'bad') => void;
  onModal: (node: React.ReactNode) => void;
  onCloseModal: () => void;
}

export function UnifiedSidebar({
  me,
  state,
  page,
  entityId,
  project,
  isAdmin,
  canEdit,
  adminPending,
  sidebarOpen,
  theme,
  reloading,
  canInstallPwa,
  onInstallPwa,
  onToggleTheme,
  onTriggerReload,
  onCollapse,
  onOpenSearch,
  onNavigate,
  onNewChat,
  onNewProject,
  onRefresh,
  onNotify,
  onModal,
  onCloseModal
}: UnifiedSidebarProps) {
  const isChatPage = page === 'chat';
  const projects: Item[] = useMemo(() => state.projects || [], [state.projects]);
  const repos: Item[] = useMemo(() => state.repos || [], [state.repos]);
  const jobs: Item[] = useMemo(() => state.jobs || [], [state.jobs]);
  const changes: Item[] = useMemo(() => state.changes || [], [state.changes]);
  const deployments: Item[] = useMemo(() => state.deployments || state.previews || [], [state.deployments, state.previews]);
  const consoles: Item[] = useMemo(() => state.consoles || [], [state.consoles]);
  const workspaceSessions: Item[] = useMemo(() => state.workspaceSessions || [], [state.workspaceSessions]);

  const sortedProjects = useMemo(() => sortProjectsByActivity(projects, state), [projects, state]);
  const defaultChatProject = useMemo(
    () => pickMostActiveProject(projects, state, isAdmin),
    [projects, state, isAdmin]
  );

  const activeChatProjectId = useMemo(() => {
    if (project === GLOBAL_WORKSPACE_PROJECT_ID) return isAdmin ? GLOBAL_WORKSPACE_PROJECT_ID : defaultChatProject;
    if (realProjectId(project)) return project;
    if (page === 'project' && realProjectId(entityId)) return entityId!;
    return defaultChatProject;
  }, [project, isAdmin, defaultChatProject, page, entityId]);

  const activeChatProjectName = useMemo(() => {
    if (activeChatProjectId === GLOBAL_WORKSPACE_PROJECT_ID) return 'Global Admin';
    return projects.find((p) => p.id === activeChatProjectId)?.name || 'Project';
  }, [activeChatProjectId, projects]);

  const [convScope, setConvScope] = useState<'all' | 'project'>('all');
  const [showAllConvs, setShowAllConvs] = useState(false);
  const [treeSearch, setTreeSearch] = useState('');
  const [treeFilter, setTreeFilter] = useState<TreeFilter>('all');
  const [showArchived, setShowArchived] = useState(false);
  const [collapsedNodes, setCollapsedNodes] = useState<Set<string>>(() => new Set());
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [mutatingId, setMutatingId] = useState<string | null>(null);

  useEffect(() => {
    if (!isChatPage) {
      setConvScope('all');
      setRenamingId(null);
    }
  }, [isChatPage]);

  useEffect(() => {
    setRenamingId(null);
    setRenameDraft('');
  }, [activeChatProjectId]);

  const effectiveConvScope: 'all' | 'project' =
    isChatPage && activeChatProjectId && convScope === 'project' ? 'project' : 'all';

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    map.set(GLOBAL_WORKSPACE_PROJECT_ID, 'Global Admin');
    for (const p of projects) map.set(p.id, p.name);
    return map;
  }, [projects]);

  const openChanges = useMemo(() => changes.filter((c) => c.status === 'open'), [changes]);
  const openChangesAttention = useMemo(() => openChanges.some(isChangeNeedingAttention), [openChanges]);
  const activeTaskRunsCount = useMemo(
    () => jobs.filter((j) => !j.archived && activeStatuses.includes(j.status)).length,
    [jobs]
  );
  const externalPending = countExternalPending(state);
  const runningDeploymentsCount = useMemo(
    () => deployments.filter((d) => d.status === 'running').length,
    [deployments]
  );
  const activeConsolesCount = useMemo(
    () => consoles.filter((c) => ['running', 'starting'].includes(c.status)).length,
    [consoles]
  );

  const primaryNav = useMemo(
    () => buildPrimaryNav({ page, entityId, project, canEdit }),
    [page, entityId, project, canEdit]
  );
  const systemNav = useMemo(() => buildSystemNav({ page, entityId }), [page, entityId]);

  // All-projects recent & pinned non-archived conversations (empty canonical change
  // conversations are hidden: the change view owns that thread until the first message)
  const allRecentConversations = useMemo(() => {
    return sortWorkspaceSessions(workspaceSessions.filter((s) => !s.archived && !isEmptyCanonicalChangeConversation(s)));
  }, [workspaceSessions]);

  const visibleAllConversations = showAllConvs
    ? allRecentConversations
    : allRecentConversations.slice(0, 7);

  // Project-scoped conversation tree (when on /chat in Project pill mode)
  const projectSessions = useMemo(
    () => workspaceSessions.filter((s) => s.projectId === activeChatProjectId),
    [workspaceSessions, activeChatProjectId]
  );

  const projectArchivedCount = useMemo(
    () => projectSessions.filter((s) => s.archived).length,
    [projectSessions]
  );

  const filteredProjectSessions = useMemo(() => {
    const q = treeSearch.trim().toLowerCase();
    return projectSessions.filter((s) => {
      if (!showArchived && s.archived) return false;
      if (!showArchived && isEmptyCanonicalChangeConversation(s)) return false;
      if (treeFilter === 'active' && !activeStatuses.includes(s.status) && !(s.pendingApprovalCount > 0)) {
        return false;
      }
      if (treeFilter === 'pinned' && !s.pinned) return false;
      if (q) {
        const hay = `${s.title || ''} ${s.agentName || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [projectSessions, showArchived, treeFilter, treeSearch]);

  const projectTree = useMemo(() => {
    const visibleIds = new Set(filteredProjectSessions.map((s) => s.id));
    const childrenByParent = new Map<string, Item[]>();
    const roots: Item[] = [];
    for (const s of filteredProjectSessions) {
      const parentKey =
        s.parentSessionId && visibleIds.has(s.parentSessionId)
          ? s.parentSessionId
          : s.forkedFromSessionId && visibleIds.has(s.forkedFromSessionId)
            ? s.forkedFromSessionId
            : null;
      if (parentKey) {
        const arr = childrenByParent.get(parentKey) || [];
        arr.push(s);
        childrenByParent.set(parentKey, arr);
      } else {
        roots.push(s);
      }
    }
    const sortedRoots = sortWorkspaceSessions(roots);
    for (const [k, arr] of childrenByParent) {
      childrenByParent.set(k, sortWorkspaceSessions(arr));
    }
    return { roots: sortedRoots, childrenByParent };
  }, [filteredProjectSessions]);

  const patchSession = async (id: string, patch: Record<string, any>) => {
    setMutatingId(id);
    try {
      await api(`/workspace/sessions/${encodeURIComponent(id)}`, 'PATCH', patch);
      emitInvalidate({ kinds: ['workspaceSessions'], ids: [id] });
      await onRefresh();
    } catch (e) {
      onNotify((e as Error).message || 'Could not update conversation', 'bad');
    } finally {
      setMutatingId(null);
    }
  };

  const requestDeleteSession = (s: Item) => {
    onModal(
      <DeleteSessionModal
        session={s as WorkspaceSession}
        busy={false}
        onClose={onCloseModal}
        onConfirm={() => {
          void (async () => {
            try {
              await api(`/workspace/sessions/${encodeURIComponent(s.id)}`, 'DELETE');
              emitInvalidate({ kinds: ['workspaceSessions'], ids: [s.id] });
              await onRefresh();
              if (page === 'chat' && entityId === s.id) {
                onNavigate('chat', null, s.projectId || activeChatProjectId || 'all');
              }
              onNotify('Conversation deleted', 'ok');
            } catch (e) {
              onNotify((e as Error).message || 'Could not delete conversation', 'bad');
            } finally {
              onCloseModal();
            }
          })();
        }}
      />
    );
  };

  const toggleNode = (id: string) => {
    setCollapsedNodes((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const renderTreeItem = (s: Item, depth: number): React.ReactNode => {
    const kids = projectTree.childrenByParent.get(s.id) || [];
    const isCollapsed = collapsedNodes.has(s.id);
    const isCurrent = page === 'chat' && entityId === s.id;
    const isLive = activeStatuses.includes(s.status);
    const hasApproval = (s.pendingApprovalCount || 0) > 0;
    const isRenaming = renamingId === s.id;
    const rel = ago(s.lastActivity || s.updated || s.created);

    return (
      <div key={s.id} className="sb-tree-branch">
        <div
          className={cx(
            'sb-conv-row',
            isCurrent && 'active',
            s.archived && 'archived',
            depth > 0 && 'nested'
          )}
          style={depth > 0 ? { paddingLeft: Math.min(depth, 4) * 14 + 8 } : undefined}
        >
          {kids.length > 0 ? (
            <button
              type="button"
              className="sb-tree-chevron"
              aria-label={isCollapsed ? 'Expand sub-conversations' : 'Collapse sub-conversations'}
              onClick={() => toggleNode(s.id)}
            >
              {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
            </button>
          ) : (
            <span className="sb-tree-spacer" aria-hidden="true" />
          )}

          {isRenaming ? (
            <form
              className="sb-rename-form"
              onSubmit={(e) => {
                e.preventDefault();
                const next = renameDraft.trim();
                if (next && next !== s.title) {
                  void patchSession(s.id, { title: next });
                }
                setRenamingId(null);
              }}
            >
              <input
                aria-label="Rename conversation"
                autoFocus
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.stopPropagation();
                    setRenamingId(null);
                  }
                }}
              />
              <button type="submit" className="sb-micro-btn" aria-label="Save title">
                <Check size={12} />
              </button>
              <button
                type="button"
                className="sb-micro-btn"
                aria-label="Cancel rename"
                onClick={() => setRenamingId(null)}
              >
                <X size={12} />
              </button>
            </form>
          ) : (
            <>
              <button
                type="button"
                className="sb-conv-main"
                onClick={() => onNavigate('chat', s.id, s.projectId)}
                title={`${s.title || 'Untitled'}${s.agentName ? ` · ${s.agentName}` : ''}`}
              >
                <span
                  className={cx(
                    'sb-conv-dot',
                    hasApproval ? 'warn' : isLive ? 'live' : s.status === 'failed' ? 'bad' : 'idle'
                  )}
                  aria-hidden="true"
                />
                {s.forkedFromSessionId && (
                  <GitFork size={11} className="sb-conv-icon" aria-hidden="true" />
                )}
                {s.pinned && <Pin size={10} className="sb-conv-icon" aria-hidden="true" />}
                <span className="sb-conv-title">{s.title || 'Untitled'}</span>
                {rel && <span className="sb-conv-time">{rel}</span>}
              </button>

              {canEdit && (
                <div className="sb-conv-actions">
                  <button
                    type="button"
                    className="sb-micro-btn"
                    disabled={mutatingId === s.id}
                    aria-label={s.pinned ? 'Unpin conversation' : 'Pin conversation'}
                    title={s.pinned ? 'Unpin' : 'Pin'}
                    onClick={() => void patchSession(s.id, { pinned: !s.pinned })}
                  >
                    {s.pinned ? <PinOff size={11} /> : <Pin size={11} />}
                  </button>
                  <button
                    type="button"
                    className="sb-micro-btn"
                    disabled={mutatingId === s.id}
                    aria-label="Rename conversation"
                    title="Rename"
                    onClick={() => {
                      setRenameDraft(s.title || '');
                      setRenamingId(s.id);
                    }}
                  >
                    <Pencil size={11} />
                  </button>
                  <button
                    type="button"
                    className="sb-micro-btn"
                    disabled={mutatingId === s.id}
                    aria-label={s.archived ? 'Restore conversation' : 'Archive conversation'}
                    title={s.archived ? 'Restore' : 'Archive'}
                    onClick={() => void patchSession(s.id, { archived: !s.archived })}
                  >
                    {s.archived ? <ArchiveRestore size={11} /> : <Archive size={11} />}
                  </button>
                  <button
                    type="button"
                    className="sb-micro-btn danger"
                    disabled={mutatingId === s.id}
                    aria-label="Delete conversation"
                    title="Delete"
                    onClick={() => requestDeleteSession(s)}
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              )}
            </>
          )}
        </div>

        {kids.length > 0 && !isCollapsed && (
          <div className="sb-tree-children">{kids.map((k) => renderTreeItem(k, depth + 1))}</div>
        )}
      </div>
    );
  };

  return (
    <aside
      className="sidebar"
      aria-label="Primary navigation"
      aria-hidden={!sidebarOpen}
      inert={(!sidebarOpen || undefined) as any}
    >
      {/* 1. Brand Header */}
      <div className="sidebar-top">
        <button
          type="button"
          className="brand-btn"
          onClick={() => onNavigate('home', null, 'all')}
        >
          <span className="brand-mark">
            <GitBranch size={14} />
          </span>
          <span className="brand-name">Orchestra</span>
        </button>
        <div className="toolbar-actions">
          {canEdit && (
            <button
              type="button"
              className="icon-btn sb-new-chat-btn"
              aria-label="New chat"
              title={`New chat${activeChatProjectName ? ` (${activeChatProjectName})` : ''}`}
              onClick={() => onNewChat(activeChatProjectId || defaultChatProject)}
            >
              <Plus size={15} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            aria-label="Hide sidebar"
            title="Hide sidebar (⌘B)"
            onClick={onCollapse}
          >
            <PanelLeftClose size={15} />
          </button>
        </div>
      </div>

      {/* 2. Search Trigger */}
      <button type="button" className="sidebar-search" onClick={onOpenSearch}>
        <Search size={13} aria-hidden="true" />
        <span>Search &amp; commands</span>
        <kbd>⌘K</kbd>
      </button>

      {/* Scrollable Body */}
      <div className="sidebar-scroll">
        {/* 3. Primary Nav */}
        <nav className="sidebar-nav" aria-label="Workspace navigation">
          {primaryNav.map((n) => {
            const badge =
              n.id === 'changes' && openChanges.length > 0
                ? openChanges.length
                : n.id === 'sessions' && activeTaskRunsCount > 0
                  ? activeTaskRunsCount
                  : n.id === 'deployments'
                    ? runningDeploymentsCount || externalPending || null
                    : n.id === 'consoles' && activeConsolesCount > 0
                      ? activeConsolesCount
                      : null;
            const deployAttention = n.id === 'deployments' && externalPending > 0;
            const dotTitle = deployAttention ? `${externalPending} external deployment approval(s) pending` : 'Changes need attention';
            const showWarnDot = deployAttention || (n.id === 'changes' && openChangesAttention);
            return (
              <button
                key={n.id}
                type="button"
                className={cx('nav-item', n.active && 'active')}
                aria-current={n.active ? 'page' : undefined}
                onClick={() => onNavigate(n.id, null, 'all')}
              >
                <n.icon size={15} aria-hidden="true" />
                <span>{n.name}</span>
                {showWarnDot && (
                  <span
                    className="sb-attention-dot"
                    title={dotTitle}
                    aria-label={dotTitle}
                  />
                )}
                {badge !== null && (
                  <span className={cx('nav-badge', deployAttention && !runningDeploymentsCount && 'tone-warn', (n.id === 'sessions' || n.id === 'consoles') && 'tone-live')}>
                    {badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* 4. Continue Working / Chats */}
        <div className="sidebar-section">
          <div className="sidebar-section-header">
            <span>{isChatPage && activeChatProjectId ? 'Chats' : 'Continue Working'}</span>
            {isChatPage && activeChatProjectId ? (
              <div className="sb-scope-toggle" role="tablist" aria-label="Conversation scope">
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveConvScope === 'all'}
                  className={cx('sb-scope-pill', effectiveConvScope === 'all' && 'on')}
                  onClick={() => setConvScope('all')}
                >
                  All
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveConvScope === 'project'}
                  className={cx('sb-scope-pill', effectiveConvScope === 'project' && 'on')}
                  title={activeChatProjectName}
                  onClick={() => setConvScope('project')}
                >
                  {activeChatProjectName}
                </button>
              </div>
            ) : (
              canEdit &&
              defaultChatProject && (
                <button
                  type="button"
                  className="sb-micro-btn"
                  aria-label="Start new conversation"
                  title="New chat"
                  onClick={() => onNewChat(activeChatProjectId || defaultChatProject)}
                >
                  <Plus size={12} />
                </button>
              )
            )}
          </div>

          {effectiveConvScope === 'project' ? (
            <div className="sb-project-tree">
              <div className="sb-tree-search">
                <Search size={11} aria-hidden="true" />
                <input
                  aria-label="Filter project conversations"
                  placeholder="Filter conversations…"
                  value={treeSearch}
                  onChange={(e) => setTreeSearch(e.target.value)}
                />
                {treeSearch && (
                  <button
                    type="button"
                    className="sb-micro-btn"
                    aria-label="Clear filter"
                    onClick={() => setTreeSearch('')}
                  >
                    <X size={11} />
                  </button>
                )}
              </div>

              <div className="sb-tree-filters">
                {(['all', 'active', 'pinned'] as TreeFilter[]).map((f) => (
                  <button
                    key={f}
                    type="button"
                    className={cx('sb-filter-chip', treeFilter === f && 'on')}
                    onClick={() => setTreeFilter(f)}
                  >
                    {f === 'all' ? 'All' : f === 'active' ? 'Active' : 'Pinned'}
                  </button>
                ))}
                {projectArchivedCount > 0 && (
                  <button
                    type="button"
                    className={cx('sb-filter-chip', showArchived && 'on')}
                    onClick={() => setShowArchived((v) => !v)}
                  >
                    Archived ({projectArchivedCount})
                  </button>
                )}
              </div>

              <div className="sb-conv-list">
                {projectTree.roots.map((s) => renderTreeItem(s, 0))}
                {!projectTree.roots.length && (
                  <div className="sidebar-empty">No matching conversations</div>
                )}
              </div>
            </div>
          ) : (
            <div className="sb-conv-list">
              {visibleAllConversations.map((s) => {
                const isCurrent = page === 'chat' && entityId === s.id;
                const isLive = activeStatuses.includes(s.status);
                const hasApproval = (s.pendingApprovalCount || 0) > 0;
                const projLabel = projectNameById.get(s.projectId) || '';
                const rel = ago(s.lastActivity || s.updated || s.created);
                return (
                  <button
                    key={s.id}
                    type="button"
                    className={cx('sb-conv-card', isCurrent && 'active')}
                    onClick={() => onNavigate('chat', s.id, s.projectId)}
                    title={`${s.title || 'Untitled'}${projLabel ? ` · ${projLabel}` : ''}`}
                  >
                    <span
                      className={cx(
                        'sb-conv-dot',
                        hasApproval ? 'warn' : isLive ? 'live' : s.status === 'failed' ? 'bad' : 'idle'
                      )}
                      aria-hidden="true"
                    />
                    <span className="sb-conv-body">
                      <span className="sb-conv-line">
                        {s.pinned && <Pin size={10} className="sb-conv-icon" aria-hidden="true" />}
                        <span className="sb-conv-title">{s.title || 'Untitled'}</span>
                      </span>
                      <span className="sb-conv-sub">
                        {projLabel && <span className="sb-conv-project">{projLabel}</span>}
                        {hasApproval && <span className="sb-conv-approval">Approval</span>}
                      </span>
                    </span>
                    {rel && <span className="sb-conv-time">{rel}</span>}
                  </button>
                );
              })}
              {!visibleAllConversations.length && (
                <div className="sidebar-empty">No recent conversations</div>
              )}
              {allRecentConversations.length > 7 && (
                <button
                  type="button"
                  className="sb-show-more"
                  onClick={() => setShowAllConvs((v) => !v)}
                >
                  {showAllConvs
                    ? 'Show fewer'
                    : `Show ${allRecentConversations.length - 7} more`}
                </button>
              )}
            </div>
          )}
        </div>

        {/* 5. Projects List */}
        <div className="sidebar-section">
          <div className="sidebar-section-header">
            <button
              type="button"
              className="sb-section-link"
              onClick={() => onNavigate('project', null, 'all')}
            >
              Projects ({projects.length})
            </button>
            {isAdmin && (
              <button
                type="button"
                className="sb-micro-btn"
                aria-label="New project"
                title="New project"
                onClick={onNewProject}
              >
                <Plus size={12} />
              </button>
            )}
          </div>

          <div className="sb-project-list">
            {sortedProjects.map((p) => {
              const isSelected =
                (page === 'project' && (entityId === p.id || (!entityId && project === p.id))) ||
                (page === 'chat' && activeChatProjectId === p.id);
              const projectOpenChanges = openChanges.filter((c) =>
                itemBelongsToProject(c, p.id, repos)
              ).length;
              const isLive =
                workspaceSessions.some(
                  (s) => s.projectId === p.id && !s.archived && activeStatuses.includes(s.status)
                ) ||
                jobs.some(
                  (j) =>
                    !j.archived &&
                    itemBelongsToProject(j, p.id, repos) &&
                    activeStatuses.includes(j.status)
                );

              return (
                <div key={p.id} className={cx('sb-project-row', isSelected && 'active')}>
                  <button
                    type="button"
                    className="sb-project-btn"
                    aria-current={page === 'project' && entityId === p.id ? 'page' : undefined}
                    onClick={() => onNavigate('project', p.id, p.id)}
                    title={p.description ? `${p.name} — ${p.description}` : p.name}
                  >
                    {isLive ? (
                      <Dot status="running" title="Active work" />
                    ) : (
                      <span className="sb-project-bullet" aria-hidden="true" />
                    )}
                    <span className="sb-project-name">{p.name}</span>
                    {projectOpenChanges > 0 && (
                      <span
                        className="sb-project-badge"
                        title={`${projectOpenChanges} open change${projectOpenChanges === 1 ? '' : 's'}`}
                      >
                        {projectOpenChanges}
                      </span>
                    )}
                  </button>
                  {canEdit && (
                    <button
                      type="button"
                      className="sb-project-plus"
                      aria-label={`New chat in ${p.name}`}
                      title={`New chat in ${p.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onNewChat(p.id);
                      }}
                    >
                      <Plus size={12} />
                    </button>
                  )}
                </div>
              );
            })}

            {isAdmin && (
              <div
                className={cx(
                  'sb-project-row sb-global-row',
                  page === 'chat' && activeChatProjectId === GLOBAL_WORKSPACE_PROJECT_ID && 'active'
                )}
              >
                <button
                  type="button"
                  className="sb-project-btn"
                  onClick={() => onNavigate('chat', null, GLOBAL_WORKSPACE_PROJECT_ID)}
                  title="Cross-project administrator workspace"
                >
                  <Globe size={13} className="sb-global-icon" aria-hidden="true" />
                  <span className="sb-project-name">Global Admin</span>
                </button>
                <button
                  type="button"
                  className="sb-project-plus"
                  aria-label="New chat in Global Admin"
                  title="New chat in Global Admin"
                  onClick={(e) => {
                    e.stopPropagation();
                    onNewChat(GLOBAL_WORKSPACE_PROJECT_ID);
                  }}
                >
                  <Plus size={12} />
                </button>
              </div>
            )}

            {!sortedProjects.length && !isAdmin && (
              <div className="sidebar-empty">No projects yet</div>
            )}
          </div>
        </div>

        {/* 6. System Links */}
        <div className="sidebar-section sb-system-section">
          <div className="sidebar-section-header">
            <span>System</span>
          </div>
          <nav className="sidebar-nav" aria-label="System navigation">
            {systemNav.map((n) => {
              const hasPending = isAdmin && adminPending > 0 && n.id === 'settings';
              return (
                <button
                  key={n.id}
                  type="button"
                  className={cx('nav-item', n.active && 'active')}
                  aria-current={n.active ? 'page' : undefined}
                  title={
                    hasPending
                      ? `Settings (${adminPending} pending approval${adminPending === 1 ? '' : 's'})`
                      : n.name
                  }
                  onClick={() =>
                    onNavigate(n.id, null, 'all', hasPending ? { tab: 'approvals' } : {})
                  }
                >
                  <n.icon size={15} aria-hidden="true" />
                  <span>{n.name}</span>
                  {hasPending && (
                    <span
                      className="nav-badge tone-warn"
                      title={`${adminPending} pending approval${adminPending === 1 ? '' : 's'}`}
                    >
                      {adminPending}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>
      </div>

      {/* 7. Footer */}
      <footer className="sidebar-footer">
        <div className="user-pill">
          <span className="user-avatar">{me.name?.[0]?.toUpperCase() || 'U'}</span>
          <div className="user-meta">
            <strong>{me.name}</strong>
            <small>{label(me.role)}</small>
          </div>
        </div>
        <div className="toolbar-actions">
          {canInstallPwa && onInstallPwa && (
            <button
              type="button"
              className="icon-btn"
              aria-label="Install Orchestra app"
              title="Install Orchestra app"
              onClick={onInstallPwa}
            >
              <Download size={14} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            aria-label={isAdmin ? 'Restart service and reload' : 'Reload'}
            title={isAdmin ? 'Restart service & reload' : 'Reload'}
            onClick={onTriggerReload}
            disabled={reloading}
          >
            <RotateCw size={14} className={reloading ? 'spin' : ''} />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="Toggle theme"
            title={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`}
            onClick={onToggleTheme}
          >
            {theme === 'light' ? <Moon size={14} /> : <Sun size={14} />}
          </button>
        </div>
      </footer>
    </aside>
  );
}
