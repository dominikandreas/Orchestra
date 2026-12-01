import React, { useEffect, useMemo, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  FolderGit2,
  FolderTree,
  GitFork,
  Globe,
  History,
  Layers,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
  X
} from 'lucide-react';
import { cx, GLOBAL_WORKSPACE_PROJECT_ID, type Item } from '../lib';
import type {
  WorkspaceProjectPayload,
  WorkspaceScope,
  WorkspaceSession
} from './types';
import {
  agentTone,
  formatRelativeTime,
  scheduleFrame,
  sessionGroupKey,
  type SessionDateGroup
} from './utils';
import { ModelThinkingPickers, type ModelSelectionProps } from './ModelThinkingPickers';

type SessionFilter = 'all' | 'active' | 'pinned';
const GROUP_ORDER: SessionDateGroup[] = ['Pinned', 'Today', 'Yesterday', 'Previous 7 days', 'Older'];

interface SessionSidebarProps {
  projects: Item[];
  repos: Item[];
  projectId: string;
  project: string;
  sessionId: string | null;
  workspace: WorkspaceProjectPayload;
  projectState: 'loading' | 'ready' | 'error';
  projectError: string;
  canEdit: boolean;
  isAdmin: boolean;
  busy: boolean;
  navOpen: boolean;
  inertHidden?: boolean;
  scope: string;
  onScopeChange: (v: string) => void;
  agent: string;
  onAgentChange: (v: string) => void;
  mode: string;
  onModeChange: (v: string) => void;
  newTitle: string;
  onNewTitleChange: (v: string) => void;
  modelSelection: ModelSelectionProps;
  onProjectChange: (id: string) => void;
  onSelectSession: (id: string) => void;
  onCreateSession: () => void;
  onRenameSession: (id: string, title: string) => Promise<void>;
  onTogglePin: (id: string, pinned: boolean) => Promise<void>;
  onToggleArchive: (id: string, archived: boolean) => Promise<void>;
  onRequestDeleteSession?: (session: WorkspaceSession) => void;
  scopeRepo: string;
  onScopeRepoChange: (v: string) => void;
  scopeName: string;
  onScopeNameChange: (v: string) => void;
  directory: string;
  onDirectoryChange: (v: string) => void;
  onAddScope: () => void;
  onExportLegacy: () => void;
  onOpenProject?: () => void;
}

function sortSessions(list: WorkspaceSession[]): WorkspaceSession[] {
  return [...list].sort((a, b) => {
    const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
    if (pinDiff !== 0) return pinDiff;
    const aTime = a.lastActivity || a.updated || a.created || '';
    const bTime = b.lastActivity || b.updated || b.created || '';
    return bTime.localeCompare(aTime);
  });
}

export function SessionSidebar({
  projects,
  repos,
  projectId,
  project,
  sessionId,
  workspace,
  projectState,
  projectError,
  canEdit,
  isAdmin,
  busy,
  navOpen,
  inertHidden = false,
  scope,
  onScopeChange,
  agent,
  onAgentChange,
  mode,
  onModeChange,
  newTitle,
  onNewTitleChange,
  modelSelection,
  onProjectChange,
  onSelectSession,
  onCreateSession,
  onRenameSession,
  onTogglePin,
  onToggleArchive,
  onRequestDeleteSession,
  scopeRepo,
  onScopeRepoChange,
  scopeName,
  onScopeNameChange,
  directory,
  onDirectoryChange,
  onAddScope,
  onExportLegacy,
  onOpenProject
}: SessionSidebarProps) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<SessionFilter>('all');
  const [showArchived, setShowArchived] = useState(false);
  const [builderOpen, setBuilderOpen] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [collapsedNodes, setCollapsedNodes] = useState<Set<string>>(() => new Set());
  const [collapsedGroups, setCollapsedGroups] = useState<Set<SessionDateGroup>>(() => new Set());

  const isGlobalProject = project === GLOBAL_WORKSPACE_PROJECT_ID;

  useEffect(() => {
    setRenamingId(null);
    setRenameDraft('');
  }, [project]);

  const scopeMap = useMemo(() => {
    const m = new Map<string, WorkspaceScope>();
    for (const sc of workspace.scopes || []) {
      m.set(sc.id, sc);
    }
    return m;
  }, [workspace.scopes]);

  const stats = useMemo(() => {
    const sessions = workspace.sessions || [];
    let activeCount = 0;
    let pendingApprovals = 0;
    let firstApprovalSession: string | null = null;
    let archivedCount = 0;
    for (const s of sessions) {
      if (['running', 'queued'].includes(s.status)) activeCount++;
      if (s.archived) archivedCount++;
      const count = s.pendingApprovalCount || 0;
      if (count > 0) {
        pendingApprovals += count;
        if (!firstApprovalSession) firstApprovalSession = s.id;
      }
    }
    return {
      total: sessions.length,
      activeCount,
      pendingApprovals,
      firstApprovalSession,
      archivedCount
    };
  }, [workspace.sessions]);

  const trimmedQuery = search.trim().toLowerCase();
  const hasFilter = Boolean(trimmedQuery) || filter !== 'all';

  const visibleSessions = useMemo(() => {
    const allSessions = workspace.sessions || [];
    return allSessions.filter((s) => {
      if (s.archived && !showArchived && s.id !== sessionId) return false;
      if (filter === 'active' && !['running', 'queued'].includes(s.status)) return false;
      if (filter === 'pinned' && !s.pinned) return false;
      if (trimmedQuery) {
        const scName = s.scopeId ? scopeMap.get(s.scopeId)?.name || '' : '';
        const haystack = `${s.title} ${s.agentName} ${scName} ${s.mode} ${s.status}`.toLowerCase();
        if (!haystack.includes(trimmedQuery)) return false;
      }
      return true;
    });
  }, [workspace.sessions, showArchived, sessionId, filter, trimmedQuery, scopeMap]);

  const visibleIds = useMemo(() => new Set(visibleSessions.map((s) => s.id)), [visibleSessions]);

  const treeParentOf = (s: WorkspaceSession): string | null => {
    if (s.parentSessionId && visibleIds.has(s.parentSessionId)) return s.parentSessionId;
    if (s.forkedFromSessionId && visibleIds.has(s.forkedFromSessionId)) return s.forkedFromSessionId;
    return null;
  };

  const childrenByParent = useMemo(() => {
    const map = new Map<string, WorkspaceSession[]>();
    for (const s of visibleSessions) {
      const parentId = treeParentOf(s);
      if (!parentId) continue;
      const list = map.get(parentId) || [];
      list.push(s);
      map.set(parentId, list);
    }
    for (const [k, list] of map.entries()) {
      map.set(k, sortSessions(list));
    }
    return map;
  }, [visibleSessions, visibleIds]);

  const groupedRoots = useMemo(() => {
    const roots = sortSessions(visibleSessions.filter((s) => treeParentOf(s) === null));
    const buckets = new Map<SessionDateGroup, WorkspaceSession[]>();
    for (const key of GROUP_ORDER) buckets.set(key, []);
    for (const r of roots) {
      const key = sessionGroupKey(r.lastActivity || r.updated || r.created, Boolean(r.pinned));
      buckets.get(key)!.push(r);
    }
    return GROUP_ORDER.map((key) => ({ key, items: buckets.get(key)! })).filter((g) => g.items.length > 0);
  }, [visibleSessions, visibleIds]);

  const toggleNodeCollapsed = (id: string) => {
    setCollapsedNodes((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleGroupCollapsed = (key: SessionDateGroup) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const startRename = (s: WorkspaceSession) => {
    setRenamingId(s.id);
    setRenameDraft(s.title);
  };

  const commitRename = async (id: string) => {
    const next = renameDraft.trim();
    if (!next) {
      setRenamingId(null);
      return;
    }
    await onRenameSession(id, next);
    setRenamingId(null);
  };

  const renderNode = (s: WorkspaceSession, depth: number): React.ReactNode => {
    const isSelected = sessionId === s.id;
    const isLive = ['running', 'queued'].includes(s.status);
    const hasPending = (s.pendingApprovalCount || 0) > 0;
    const isFork = Boolean(s.forkedFromSessionId);
    const { tone, initials } = agentTone(s.agentName);
    const scopeNameLabel = s.scopeId ? scopeMap.get(s.scopeId)?.name : undefined;
    const relTime = formatRelativeTime(s.lastActivity || s.updated || s.created);

    const children = depth < 8 ? childrenByParent.get(s.id) || [] : [];
    const hasChildren = children.length > 0;
    const isNodeCollapsed = collapsedNodes.has(s.id);

    const roleHint = depth
      ? isFork && !s.parentSessionId
        ? `, forked conversation, level ${depth + 1}`
        : `, child conversation, level ${depth + 1}`
      : '';

    return (
      <React.Fragment key={s.id}>
        <div
          className={cx(
            'ws-tree-row',
            isSelected && 'selected',
            s.archived && 'archived',
            depth > 0 && 'is-child'
          )}
          style={{ paddingLeft: depth * 14 }}
        >
          {depth > 0 && <span className="ws-tree-guide" aria-hidden="true" />}

          {hasChildren && (
            <button
              type="button"
              className="ws-tree-chevron"
              aria-expanded={!isNodeCollapsed}
              aria-label={isNodeCollapsed ? `Expand branches of ${s.title}` : `Collapse branches of ${s.title}`}
              onClick={(e) => {
                e.stopPropagation();
                toggleNodeCollapsed(s.id);
              }}
            >
              {isNodeCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
            </button>
          )}

          {renamingId === s.id ? (
            <form
              className="ws-inline-rename"
              onSubmit={(e) => {
                e.preventDefault();
                void commitRename(s.id);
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
                    const sid = s.id;
                    setRenamingId(null);
                    scheduleFrame(() => {
                      const btn = Array.from(
                        document.querySelectorAll<HTMLButtonElement>('[data-rename-session]')
                      ).find((el) => el.dataset.renameSession === sid);
                      btn?.focus();
                    });
                  }
                }}
              />
              <button type="submit" className="ws-row-icon-btn" aria-label="Save title" disabled={busy}>
                <Check size={13} />
              </button>
              <button
                type="button"
                className="ws-row-icon-btn"
                aria-label="Cancel rename"
                onClick={() => {
                  const sid = s.id;
                  setRenamingId(null);
                  scheduleFrame(() => {
                    const btn = Array.from(
                      document.querySelectorAll<HTMLButtonElement>('[data-rename-session]')
                    ).find((el) => el.dataset.renameSession === sid);
                    btn?.focus();
                  });
                }}
              >
                <X size={13} />
              </button>
            </form>
          ) : (
            <>
              <button
                type="button"
                className={cx('chat-tree-item ws-tree-btn', isSelected && 'selected')}
                aria-current={isSelected ? 'page' : undefined}
                aria-label={`${s.agentName}, ${s.title}${roleHint}, ${s.status}, ${s.mode}`}
                onClick={() => onSelectSession(s.id)}
              >
                <span className={cx('ws-mini-avatar', `ws-tone-${tone}`, isLive && 'live')}>
                  {initials}
                  {hasPending && <span className="ws-avatar-alert-dot" aria-hidden="true" />}
                </span>

                <span className="ws-tree-body">
                  <span className="ws-tree-title-line">
                    <strong className="ws-tree-title">{s.title}</strong>
                    {s.pinned && <Pin size={10} className="ws-pin-mark" aria-hidden="true" />}
                    {isFork && (
                      <span className="ws-fork-badge" title="Forked branch">
                        <GitFork size={10} aria-hidden="true" />
                      </span>
                    )}
                    {s.archived && <span className="ws-archived-pill">Archived</span>}
                    {relTime && <span className="ws-tree-time">{relTime}</span>}
                  </span>
                  <small className="ws-tree-meta">
                    <span>{s.agentName}</span>
                    {scopeNameLabel && <span className="ws-tree-scope">{scopeNameLabel}</span>}
                    <span className={cx('ws-mode-dot', s.mode === 'sandbox' ? 'sandbox' : 'host')}>
                      {s.mode}
                    </span>
                    {isLive && <span className="ws-status-live-text">{s.status}</span>}
                  </small>
                </span>
              </button>

              {canEdit && (
                <div className="ws-tree-actions">
                  <button
                    type="button"
                    className="ws-row-icon-btn"
                    title={s.pinned ? 'Unpin conversation' : 'Pin conversation'}
                    aria-label={s.pinned ? `Unpin ${s.title}` : `Pin ${s.title}`}
                    disabled={busy}
                    onClick={() => void onTogglePin(s.id, !s.pinned)}
                  >
                    {s.pinned ? <PinOff size={12} /> : <Pin size={12} />}
                  </button>
                  <button
                    type="button"
                    className="ws-row-icon-btn"
                    data-rename-session={s.id}
                    title="Rename conversation"
                    aria-label={`Rename ${s.title}`}
                    disabled={busy}
                    onClick={() => startRename(s)}
                  >
                    <Pencil size={12} />
                  </button>
                  <button
                    type="button"
                    className="ws-row-icon-btn"
                    title={s.archived ? 'Unarchive conversation' : 'Archive conversation'}
                    aria-label={s.archived ? `Unarchive ${s.title}` : `Archive ${s.title}`}
                    disabled={busy}
                    onClick={() => void onToggleArchive(s.id, !s.archived)}
                  >
                    {s.archived ? <ArchiveRestore size={12} /> : <Archive size={12} />}
                  </button>
                  {onRequestDeleteSession && (
                    <button
                      type="button"
                      className="ws-row-icon-btn ws-row-icon-danger"
                      title="Delete conversation"
                      aria-label={`Delete ${s.title}`}
                      disabled={busy}
                      onClick={() => onRequestDeleteSession(s)}
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {hasChildren && !isNodeCollapsed && children.map((child) => renderNode(child, depth + 1))}
      </React.Fragment>
    );
  };

  const projectRepos = useMemo(
    () => repos.filter((r) => r.projectId === project),
    [repos, project]
  );

  return (
    <aside
      id="chat-session-navigation"
      className={cx('chat-sessions ws-sidebar', navOpen && 'chat-sessions-open')}
      aria-hidden={inertHidden || undefined}
      inert={(inertHidden || undefined) as any}
    >
      <div className="ws-sidebar-header">
        <div className="ws-sidebar-brand-row">
          <div className="chat-brand">
            <span className="chat-eyebrow">ORCHESTRA STUDIO</span>
            <h1>Conversations</h1>
          </div>
          {canEdit && (
            <button
              type="button"
              className={cx('ws-sidebar-new-toggle', builderOpen && 'active')}
              title={builderOpen ? 'Collapse new conversation form' : 'Start new conversation'}
              aria-label="Toggle new conversation form"
              aria-expanded={builderOpen}
              onClick={() => setBuilderOpen((open) => !open)}
            >
              <Plus size={15} />
            </button>
          )}
        </div>

        <label className="ws-project-picker">
          <span className="ws-field-label">Project</span>
          <select
            aria-label="Chat project"
            value={project}
            onChange={(e) => onProjectChange(e.target.value)}
          >
            {!projects.length && !isAdmin && <option value="">No projects</option>}
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
            {isAdmin && <option value={GLOBAL_WORKSPACE_PROJECT_ID}>Global Admin Workspace</option>}
          </select>
        </label>

        <div className="ws-sidebar-stats">
          {isGlobalProject ? (
            <>
              <span className="ws-global-badge">
                <Globe size={11} aria-hidden="true" />
                Global Admin
              </span>
              <span>·</span>
              <span className={stats.activeCount > 0 ? 'ws-stat-live' : ''}>
                {stats.activeCount} active
              </span>
            </>
          ) : (
            <>
              <span>{workspace.scopes.length} {workspace.scopes.length === 1 ? 'scope' : 'scopes'}</span>
              <span>·</span>
              <span className={stats.activeCount > 0 ? 'ws-stat-live' : ''}>
                {stats.activeCount} active
              </span>
              {projectId === 'all' && project && (
                <>
                  <span>·</span>
                  <span title="Showing the first project. Choose a project to switch context.">
                    First project
                  </span>
                </>
              )}
              {onOpenProject && (
                <>
                  <span>·</span>
                  <button
                    type="button"
                    className="ws-inline-project-link"
                    onClick={onOpenProject}
                    title="Open Project page for knowledge, repositories, and subprojects"
                  >
                    <Layers size={11} aria-hidden="true" />
                    <span>Project page</span>
                  </button>
                </>
              )}
            </>
          )}
        </div>
      </div>

      {stats.pendingApprovals > 0 && stats.firstApprovalSession && (
        <button
          type="button"
          className="ws-approval-banner-pill"
          onClick={() => onSelectSession(stats.firstApprovalSession!)}
        >
          <ShieldAlert size={14} aria-hidden="true" />
          <span>
            {stats.pendingApprovals === 1
              ? '1 host approval pending'
              : `${stats.pendingApprovals} host approvals pending`}
          </span>
        </button>
      )}

      {canEdit && (
        <details
          className="ws-builder"
          open={builderOpen}
          onToggle={(e) => setBuilderOpen((e.currentTarget as HTMLDetailsElement).open)}
        >
          <summary className="ws-builder-summary">
            <Plus size={13} aria-hidden="true" />
            <span>New conversation</span>
          </summary>

          <div className="ws-builder-body">
            {!isGlobalProject && (
              <label>
                Subproject
                <select
                  aria-label="Subproject"
                  value={scope}
                  onChange={(e) => onScopeChange(e.target.value)}
                >
                  <option value="">Project conversation (no code tools)</option>
                  {workspace.scopes.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} / {s.directory}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <label>
              Identity
              <select
                aria-label="Agent identity"
                value={agent}
                onChange={(e) => onAgentChange(e.target.value)}
              >
                <option value="orchestra">Orchestra</option>
                {workspace.agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>

            <label>
              Execution mode
              <select
                aria-label="Execution mode"
                value={mode}
                onChange={(e) => onModeChange(e.target.value)}
              >
                <option value="host">Host (not OS-isolated)</option>
                <option value="sandbox" disabled={!workspace.sandbox?.available}>
                  Sandbox {workspace.sandbox?.available ? '' : '(unavailable)'}
                </option>
              </select>
            </label>

            <label>
              Title <span className="ws-optional-tag">(optional)</span>
              <input
                aria-label="Conversation title"
                placeholder="Auto-titled from first message"
                value={newTitle}
                onChange={(e) => onNewTitleChange(e.target.value)}
              />
            </label>

            <ModelThinkingPickers variant="sidebar" disabled={busy} {...modelSelection} />

            <small className="ws-builder-note">
              {workspace.sandbox?.available ? (
                <ShieldCheck size={12} aria-hidden="true" />
              ) : (
                <Terminal size={12} aria-hidden="true" />
              )}
              <span>
                Identity, scope and mode stay fixed for this conversation. Host mode is not
                OS-isolated. {workspace.sandbox?.reason}
              </span>
            </small>

            <button
              type="button"
              className="btn btn-primary ws-btn-full"
              disabled={busy || !project || projectState !== 'ready'}
              onClick={onCreateSession}
            >
              <Plus size={14} aria-hidden="true" />New conversation
            </button>
          </div>
        </details>
      )}

      {workspace.sessions.length > 0 && (
        <div className="ws-filter-strip">
          <div className="ws-search-field">
            <Search size={13} aria-hidden="true" />
            <input
              type="text"
              aria-label="Filter conversations"
              placeholder="Filter conversations…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {search && (
              <button
                type="button"
                className="ws-search-clear"
                aria-label="Clear filter"
                onClick={() => setSearch('')}
              >
                <X size={12} />
              </button>
            )}
          </div>

          <div className="ws-filter-pills" role="group" aria-label="Conversation filters">
            {(
              [
                ['all', 'All'],
                ['active', 'Active'],
                ['pinned', 'Pinned']
              ] as Array<[SessionFilter, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={filter === key}
                className={cx('ws-filter-pill', filter === key && 'on')}
                onClick={() => setFilter(key)}
              >
                {label}
              </button>
            ))}

            {stats.archivedCount > 0 && (
              <button
                type="button"
                aria-pressed={showArchived}
                className={cx('ws-filter-pill', showArchived && 'on')}
                onClick={() => setShowArchived((v) => !v)}
                title="Show archived conversations"
              >
                Archived ({stats.archivedCount})
              </button>
            )}
          </div>
        </div>
      )}

      <nav className="ws-session-tree" aria-label="Session tree">
        <div className="chat-section-label">Your conversations</div>
        {!project ? (
          <p className="chat-nav-empty">Choose a project to see conversations.</p>
        ) : projectState === 'loading' ? (
          <p className="chat-nav-empty" role="status">
            Loading conversations…
          </p>
        ) : projectState === 'error' ? (
          <p className="chat-nav-empty" role="alert">
            Could not load conversations. Retrying automatically. {projectError}
          </p>
        ) : !workspace.sessions.length ? (
          <p className="chat-nav-empty">
            {canEdit ? 'No conversations yet. Start one above to begin.' : 'No conversations yet.'}
          </p>
        ) : !groupedRoots.length ? (
          <div className="ws-nav-filter-empty">
            <p className="chat-nav-empty">No matching conversations.</p>
            {hasFilter && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setSearch('');
                  setFilter('all');
                }}
              >
                Clear filters
              </button>
            )}
          </div>
        ) : (
          <div className="ws-tree-groups">
            {groupedRoots.map((group) => {
              const collapsed = collapsedGroups.has(group.key);
              return (
                <div key={group.key} className="ws-tree-group">
                  <button
                    type="button"
                    className="ws-tree-group-toggle"
                    aria-expanded={!collapsed}
                    onClick={() => toggleGroupCollapsed(group.key)}
                  >
                    {collapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
                    <span>{group.key}</span>
                    <span className="ws-tree-group-count">{group.items.length}</span>
                  </button>
                  {!collapsed && (
                    <div className="ws-tree-list">
                      {group.items.map((s) => renderNode(s, 0))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </nav>

      {!isGlobalProject && (
        <div className="ws-sidebar-footer">
          {canEdit && (
            <details className="ws-utility-disclosure">
              <summary>
                <FolderTree size={13} aria-hidden="true" />
                <span>Map a subproject directory</span>
              </summary>
              <p className="ws-utility-desc">
                Directories inside a managed repository checkout. Separate repositories are mapped
                automatically.
              </p>
              <form
                className="ws-utility-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  onAddScope();
                }}
              >
                <select
                  aria-label="Mapping repository"
                  value={scopeRepo}
                  onChange={(e) => onScopeRepoChange(e.target.value)}
                >
                  <option value="">Choose repository</option>
                  {projectRepos.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </select>
                <input
                  aria-label="Subproject name"
                  placeholder="Subproject name"
                  value={scopeName}
                  onChange={(e) => onScopeNameChange(e.target.value)}
                />
                <input
                  aria-label="Relative directory"
                  placeholder="packages/app"
                  value={directory}
                  onChange={(e) => onDirectoryChange(e.target.value)}
                />
                <button
                  type="submit"
                  className="btn btn-sm ws-btn-full"
                  disabled={busy || !scopeRepo || !scopeName || !directory}
                >
                  <FolderGit2 size={13} aria-hidden="true" />
                  Add mapping
                </button>
              </form>
              {onOpenProject && (
                <button
                  type="button"
                  className="btn btn-sm ws-btn-full"
                  style={{ marginTop: 6 }}
                  onClick={onOpenProject}
                >
                  <Layers size={12} aria-hidden="true" />
                  Manage subprojects &amp; knowledge
                </button>
              )}
            </details>
          )}

          <details className="ws-utility-disclosure">
            <summary>
              <History size={13} aria-hidden="true" />
              <span>Legacy history</span>
            </summary>
            <p className="ws-utility-desc">
              Existing work, sessions and records are preserved separately.
            </p>
            <div className="ws-legacy-links">
              <a className="ws-legacy-link" href={`/sessions?project=${encodeURIComponent(project)}`}>
                <ExternalLink size={12} aria-hidden="true" />
                Inspect / continue existing work
              </a>
              <button
                type="button"
                className="btn btn-sm ws-btn-full"
                onClick={onExportLegacy}
                disabled={busy}
              >
                <Download size={13} aria-hidden="true" />
                Export legacy snapshot
              </button>
            </div>
          </details>
        </div>
      )}
    </aside>
  );
}
