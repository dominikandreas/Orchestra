import { FindingsInbox } from './workspace/FindingsInbox';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity as ActivityIcon,
  AlertTriangle,
  ArrowRight,
  BookOpen,
  FolderGit2,
  GitFork,
  GitPullRequest,
  Layers,
  Loader2,
  MessageSquare,
  Pin,
  Plus,
  Rocket,
  Search,
  Settings2,
  ShieldAlert,
  Sparkles,
  Terminal,
  Zap
} from 'lucide-react';
import {
  activeStatuses,
  ago,
  api,
  attentionStatuses,
  cx,
  emitInvalidate,
  onInvalidate,
  statusText,
  triggerLabel,
  type Item
} from './lib';
import {
  getProjectLastActivity,
  describeExternalAttention,
  describeChangeAttention,
  isEmptyCanonicalChangeConversation,
  itemBelongsToProject,
  quickStartConversation,
  sortProjectsByActivity,
  sortWorkspaceSessions
} from './activity';
import type { ProjectSetupResponse } from '../shared/project-setup';
import { launchProjectSetup } from './project-setup-client';
import { agentTone } from './workspace/utils';
import { Dot, Status, useWorkspace } from './ui';
import { ProjectConversation } from './project-conversation';
import { PlannedChangeButton } from './planned-change';
import { NewConsoleModal, ProjectModal } from './pages';
import { RepositoriesSection, SubprojectsSection } from './project-scopes';
import { UnifiedKnowledgePanel, restoreKnowledgeDrafts, type Drafts } from './project-knowledge';
import { WorkspaceProjectPayload } from './workspace/types';
import './project-workspace.css';
import { RepositoryExplorer } from './project-workspace-code';

type ProjectTab = 'overview' | 'code' | 'knowledge' | 'activity';
const recent = (items: Item[]) =>
  [...items].sort((a, b) =>
    String(b.updated || b.created || '').localeCompare(String(a.updated || a.created || ''))
  );

/** Work-First Project Hub: conversations, changes, task runs, code explorer, knowledge & memory, and activity. */
export function ProjectWorkspace({
  projectIdOverride,
  onNewRepo,
  onNewProject,
  onConfigureRepo,
  onOpenWorkspace,
  onOpenChat
}: {
  projectIdOverride?: string;
  onNewRepo?: () => void;
  onNewProject?: () => void;
  onConfigureRepo?: (repo: Item) => void;
  onOpenWorkspace?: (projectId: string, scopeId?: string) => void;
  onOpenChat?: (sessionId: string, projectId: string, query?: Record<string, string>) => void;
}) {
  const { state, project, setProject, go, isAdmin, canEdit, modal, close } = useWorkspace();
  const [drafts] = useState<Drafts>(restoreKnowledgeDrafts);
  const projects: Item[] = useMemo(() => state.projects || [], [state.projects]);
  const repos: Item[] = useMemo(() => state.repos || [], [state.repos]);
  const activeProjectId = projectIdOverride || project;
  const selected = projects.find((p) => p.id === activeProjectId);
  const [query, setQuery] = useState('');
  const jobs: Item[] = useMemo(() => state.jobs || [], [state.jobs]);
  const changes: Item[] = useMemo(() => state.changes || [], [state.changes]);
  const workflows: Item[] = useMemo(() => state.workflows || [], [state.workflows]);
  const deployments: Item[] = useMemo(
    () => state.deployments || state.previews || [],
    [state.deployments, state.previews]
  );
  const workspaceSessions: Item[] = useMemo(
    () => state.workspaceSessions || [],
    [state.workspaceSessions]
  );
  const handleNewProject = onNewProject || (() => modal(<ProjectModal onClose={close} />));

  const sortedProjects = useMemo(() => sortProjectsByActivity(projects, state), [projects, state]);

  if (activeProjectId === 'all' || activeProjectId === '__global__') {
    const filtered = sortedProjects.filter((p) =>
      `${p.name} ${p.description || ''}`.toLowerCase().includes(query.toLowerCase())
    );
    return (
      <section className="page-body pw-workspace" aria-label="Projects directory">
        <header className="pw-heading">
          <div className="pw-heading-main">
            <span className="pw-eyebrow">Project directory</span>
            <h1>Your projects</h1>
            <p>Jump into active conversations, open changes, repositories, and project knowledge.</p>
          </div>
          {isAdmin ? (
            <button type="button" className="btn btn-primary" onClick={handleNewProject}>
              <Plus size={14} />
              New project
            </button>
          ) : (
            <Layers size={24} aria-hidden="true" />
          )}
        </header>

        <div className="pw-overview-bar">
          <span>
            {projects.length} project{projects.length === 1 ? '' : 's'}
          </span>
          <label className="pw-search">
            <Search size={14} />
            <input
              aria-label="Find a project"
              placeholder="Find a project…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
        </div>

        <div className="pw-project-grid">
          {filtered.map((p) => {
            const pRepos = repos.filter((r) => r.projectId === p.id).length;
            const pOpenChanges = changes.filter(
              (c) => itemBelongsToProject(c, p.id, repos) && c.status === 'open'
            ).length;
            const pChats = workspaceSessions.filter(
              (s) => s.projectId === p.id && !s.archived
            ).length;
            const pActive = workspaceSessions.some(
              (s) => s.projectId === p.id && !s.archived && activeStatuses.includes(s.status)
            );
            const lastAct = getProjectLastActivity(p, state);
            return (
              <article
                className="pw-project-card"
                key={p.id}
                onClick={() => setProject(p.id)}
              >
                <div className="pw-project-card-head">
                  <h2>
                    {pActive && <Dot status="running" />}
                    <span>{p.name}</span>
                  </h2>
                  {lastAct && <span className="pw-rel-time">{ago(lastAct)}</span>}
                </div>
                <p>
                  {p.description ||
                    'Capture goals, decisions, code repositories, and assistant conversations.'}
                </p>
                <div className="pw-project-counts">
                  <span>{pChats} chats</span>
                  <span>{pOpenChanges} open changes</span>
                  <span>{pRepos} repositories</span>
                </div>
                <div className="pw-project-card-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={(e) => {
                      e.stopPropagation();
                      setProject(p.id);
                    }}
                  >
                    <span>Open</span>
                    <ArrowRight size={12} />
                  </button>
                  {canEdit && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (onOpenWorkspace) onOpenWorkspace(p.id);
                        else go('chat', null, { project: p.id });
                      }}
                    >
                      <Plus size={12} />
                      <span>Chat</span>
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>

        {!projects.length && (
          <div className="pw-empty">
            <BookOpen size={24} />
            <h2>A home for your project knowledge</h2>
            <p>Collect goals, decisions and documentation. A repository is not required to begin.</p>
            {isAdmin ? (
              <button type="button" className="btn btn-primary" onClick={handleNewProject}>
                <Plus size={14} />
                Create project
              </button>
            ) : (
              <button type="button" className="btn" onClick={() => go('settings')}>
                Open settings
              </button>
            )}
          </div>
        )}
        {projects.length > 0 && !filtered.length && (
          <p className="pw-empty">No projects match “{query}”.</p>
        )}
      </section>
    );
  }

  if (!selected) {
    return (
      <section className="page-body pw-workspace" aria-label="Project unavailable">
        <div className="pw-empty">
          <h1>Project unavailable</h1>
          <p>This project may have been removed or you may not have access.</p>
          <button type="button" className="btn" onClick={() => setProject('all')}>
            All projects
          </button>
        </div>
      </section>
    );
  }

  return (
    <SingleProjectWorkspace
      key={activeProjectId}
      projectId={activeProjectId}
      selected={selected}
      projectRepos={repos.filter((r) => r.projectId === activeProjectId)}
      projectJobs={recent(jobs.filter((j) => itemBelongsToProject(j, activeProjectId, repos) && !j.archived))}
      projectChanges={recent(changes.filter((c) => itemBelongsToProject(c, activeProjectId, repos)))}
      projectWorkflows={workflows.filter((w) => itemBelongsToProject(w, activeProjectId, repos))}
      projectDeployments={deployments.filter((d) => itemBelongsToProject(d, activeProjectId, repos))}
      allRepos={repos}
      drafts={drafts}
      onNewRepo={onNewRepo}
      onConfigureRepo={onConfigureRepo}
      onOpenWorkspace={onOpenWorkspace}
      onOpenChat={onOpenChat}
    />
  );
}

function SingleProjectWorkspace({
  projectId,
  selected,
  projectRepos,
  projectJobs,
  projectChanges,
  projectWorkflows,
  projectDeployments,
  allRepos,
  drafts,
  onNewRepo,
  onConfigureRepo,
  onOpenWorkspace,
  onOpenChat
}: {
  projectId: string;
  selected: Item;
  projectRepos: Item[];
  projectJobs: Item[];
  projectChanges: Item[];
  projectWorkflows: Item[];
  projectDeployments: Item[];
  allRepos: Item[];
  drafts: Drafts;
  onNewRepo?: () => void;
  onConfigureRepo?: (repo: Item) => void;
  onOpenWorkspace?: (projectId: string, scopeId?: string) => void;
  onOpenChat?: (sessionId: string, projectId: string, query?: Record<string, string>) => void;
}) {
  const { me, state, setProject, go, canEdit, isAdmin, modal, close, notify, refresh } = useWorkspace();
  const [activeTab, setActiveTab] = useState<ProjectTab>('overview');
  const [explorerRepoId, setExplorerRepoId] = useState('');
  const [workspaceData, setWorkspaceData] = useState<WorkspaceProjectPayload>({
    sessions: [],
    scopes: [],
    agents: []
  });
  const [workspaceLoading, setWorkspaceLoading] = useState(true);
  const [workspaceError, setWorkspaceError] = useState('');
  const [knowledgeDocCount, setKnowledgeDocCount] = useState<number | null>(null);
  const [memoryReloadTick, setMemoryReloadTick] = useState(0);
  const [quickPrompt, setQuickPrompt] = useState('');
  const [quickScopeId, setQuickScopeId] = useState('');
  const [quickBusy, setQuickBusy] = useState(false);
  const [setupState, setSetupState] = useState<ProjectSetupResponse>();
  const [setupBusy, setSetupBusy] = useState(false);
  const dismissalKey = 'orchestra.setupBannerDismissed.' + projectId;
  const [dismissed, setDismissed] = useState(() => {
    try { return !!sessionStorage.getItem(dismissalKey); } catch { return false; }
  });
  const readiness = setupState?.readiness;
  const pending = readiness?.pendingProposalsCount || 0;
  useEffect(() => {
    let ticket = 0;
    function load() {
      const current = ++ticket;
      api('/projects/' + encodeURIComponent(projectId) + '/setup')
        .then(data => { if (current === ticket) setSetupState(data); })
        .catch(() => {});
    }
    load();
    const unsubscribe = onInvalidate(['projectSetups', 'repos', 'deployments', 'externalDeployments', 'workspaceSessions'], load);
    return () => { ticket++; unsubscribe(); };
  }, [projectId]);

  const loadTicket = useRef(0);

  const loadWorkspace = useCallback(async () => {
    const ticket = ++loadTicket.current;
    setWorkspaceLoading(true);
    setWorkspaceError('');
    try {
      const payload = (await api(
        `/workspace/projects/${encodeURIComponent(projectId)}`
      )) as WorkspaceProjectPayload;
      if (ticket !== loadTicket.current) return;
      setWorkspaceData({
        sessions: Array.isArray(payload?.sessions) ? payload.sessions : [],
        scopes: Array.isArray(payload?.scopes) ? payload.scopes : [],
        agents: Array.isArray(payload?.agents) ? payload.agents : [],
        project: payload?.project,
        sandbox: payload?.sandbox
      });
    } catch (e) {
      if (ticket === loadTicket.current) {
        setWorkspaceError((e as Error).message || 'Could not load project workspace data');
      }
    } finally {
      if (ticket === loadTicket.current) setWorkspaceLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void loadWorkspace();
    return onInvalidate(
      ['workspaceScopes', 'workspaceSessions', 'workspaceApprovals', 'repos', 'agents'],
      () => {
        void loadWorkspace();
      }
    );
  }, [loadWorkspace]);

  // Lightweight knowledge doc count check for Overview summary card
  useEffect(() => {
    let cancelled = false;
    void api(`/projects/${encodeURIComponent(projectId)}/knowledge?includeContent=false`)
      .then((res) => {
        if (!cancelled && Array.isArray(res?.files)) {
          setKnowledgeDocCount(res.files.length);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const reloadScopesAndMemory = useCallback(async () => {
    await loadWorkspace();
    setMemoryReloadTick((n) => n + 1);
  }, [loadWorkspace]);

  const openNewChat = (scopeId?: string) => {
    if (onOpenWorkspace) {
      onOpenWorkspace(projectId, scopeId);
      return;
    }
    go('chat', null, { project: projectId, ...(scopeId ? { scopeId } : {}) });
  };

  async function openSetup() {
    setSetupBusy(true);
    try {
      await launchProjectSetup({ api, projectId, stateConnections: state.connections, refresh,
        onOpenSession: (id, _, query) => openSession(id, query) });
    } catch (e) {
      notify((e as Error).message, 'bad');
    } finally {
      setSetupBusy(false);
    }
  }

  const openSession = useCallback(
    (sessionId: string, query?: Record<string, string>) => {
      if (onOpenChat) {
        onOpenChat(sessionId, projectId, query);
        return;
      }
      go('chat', sessionId, { project: projectId, ...query });
    },
    [onOpenChat, projectId, go]
  );

  const viewCoordinatorConversation = useCallback(() => {
    setActiveTab('activity');
    setTimeout(() => {
      document.getElementById('pw-coordinator-section')?.scrollIntoView?.({
        behavior: 'smooth',
        block: 'start'
      });
    }, 0);
  }, []);

  const handleQuickChatSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit || quickBusy) return;
    const trimmed = quickPrompt.trim();
    if (!trimmed) {
      openNewChat(quickScopeId || undefined);
      return;
    }
    setQuickBusy(true);
    try {
      const { session } = await quickStartConversation({
        userId: me?.id,
        api,
        projectId,
        prompt: trimmed,
        scopeId: quickScopeId || undefined
      });
      setQuickPrompt('');
      emitInvalidate({ kinds: ['workspaceSessions'], ids: [session.id] });
      void refresh();
      openSession(session.id);
    } catch (err) {
      notify((err as Error).message || 'Could not start chat', 'bad');
    } finally {
      setQuickBusy(false);
    }
  };

  const scopeMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const sc of workspaceData.scopes) m.set(sc.id, sc.name);
    return m;
  }, [workspaceData.scopes]);

  const nonArchivedSessions = useMemo(
    () => sortWorkspaceSessions((workspaceData.sessions || []).filter((s) => !s.archived && !isEmptyCanonicalChangeConversation(s))),
    [workspaceData.sessions]
  );
  const activeChatsCount = useMemo(
    () => nonArchivedSessions.filter((s) => activeStatuses.includes(s.status)).length,
    [nonArchivedSessions]
  );
  const openChanges = useMemo(
    () => projectChanges.filter((c) => c.status === 'open'),
    [projectChanges]
  );
  const liveDeployments = useMemo(
    () => projectDeployments.filter((d) => d.status === 'running'),
    [projectDeployments]
  );
  const readyProjectRepos = useMemo(
    () => projectRepos.filter((r) => r.status === 'ready'),
    [projectRepos]
  );
  const projectConsoles = useMemo(
    () => recent((state.consoles || []).filter((c: Item) => itemBelongsToProject(c, projectId, allRepos))),
    [state.consoles, projectId, allRepos]
  );

  // Conditional Needs Attention items scoped to this project
  const attentionItems = useMemo(() => {
    const list: Array<{
      key: string;
      tone: 'warn' | 'bad';
      title: string;
      meta: string;
      badge: string;
      onClick: () => void;
    }> = [];
    for (const s of nonArchivedSessions) {
      if ((s.pendingApprovalCount || 0) > 0) {
        list.push({
          key: `app-${s.id}`,
          tone: 'warn',
          title: s.title || 'Workspace conversation',
          meta: `${s.agentName || 'Orchestra'} · Pending command approval`,
          badge: `${s.pendingApprovalCount} approval${s.pendingApprovalCount === 1 ? '' : 's'}`,
          onClick: () => openSession(s.id)
        });
      }
    }
    for (const d of state.externalDeployments || []) {
      if (d.projectId !== projectId) continue;
      const attention = describeExternalAttention(d);
      if (!attention) continue;
      list.push({
        key: 'external-' + d.id,
        tone: attention.tone,
        title: d.name || 'External deployment',
        meta: 'External deployment · ' + attention.detail,
        badge: attention.badge,
        onClick: () => go('deployments', null, { project: projectId, category: 'external', deployment: d.id })
      });
    }
    for (const c of openChanges) {
      const attn = describeChangeAttention(c);
      if (attn) {
        list.push({
          key: 'chg-' + c.id,
          tone: attn.tone,
          title: c.title || 'Change request',
          meta: [(allRepos.find((r) => r.id === c.repoId)?.name || 'Repository') + (c.source ? ' \u00b7 ' + c.source : ''), attn.detail].filter(Boolean).join(' \u00b7 '),
          badge: attn.badge === 'Needs attention' ? 'Attention' : attn.badge,
          onClick: () => go('changes', c.id)
        });
      }
    }
    for (const j of projectJobs) {
      if (attentionStatuses.includes(j.status)) {
        list.push({
          key: `job-${j.id}`,
          tone: j.status === 'failed' || j.status === 'blocked' ? 'bad' : 'warn',
          title: j.title || 'Task run',
          meta: `${allRepos.find((r) => r.id === j.repoId)?.name || 'Task'} · ${ago(j.updated || j.created)}`,
          badge: statusText(j.status),
          onClick: () => go('sessions', j.id)
        });
      }
    }
    return list.slice(0, 6);
  }, [state.externalDeployments, projectId, nonArchivedSessions, openChanges, projectJobs, allRepos, go, openSession]);

  return (
    <section className="page-body pw-workspace" aria-label={selected.name}>
      {/* Clean Project Header */}
      <header className="pw-heading">
        <div className="pw-heading-main">
          <div className="pw-title-line">
            <h1>{selected.name}</h1>
            <div className="pw-status-pills" aria-label="Project live status">
              {activeChatsCount > 0 && (
                <span className="pw-pill live">
                  <Dot status="running" />
                  {activeChatsCount} active chat{activeChatsCount === 1 ? '' : 's'}
                </span>
              )}
              <span className="pw-pill">
                <GitPullRequest size={11} aria-hidden="true" />
                {openChanges.length} open
              </span>
              {liveDeployments.length > 0 && (
                <span className="pw-pill ok">
                  <Rocket size={11} aria-hidden="true" />
                  {liveDeployments.length} live
                </span>
              )}
              <span className="pw-pill">
                <FolderGit2 size={11} aria-hidden="true" />
                {projectRepos.length} repo{projectRepos.length === 1 ? '' : 's'}
              </span>
            </div>
          </div>
          <p>
            {selected.description ||
              'Work-first hub for conversations, code changes, task runs, and shared memory.'}
          </p>
        </div>

        <div className="pw-editor-actions">
          {canEdit && (
            <button type="button" className="btn btn-primary btn-sm" onClick={() => openNewChat()}>
              <Plus size={13} />
              <span>New chat</span>
            </button>
          )}
          {canEdit && readyProjectRepos.length > 0 && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() =>
                modal(<NewConsoleModal defaultRepoId={readyProjectRepos[0]?.id} onClose={close} />)
              }
            >
              <Terminal size={13} />
              <span>Open console</span>
            </button>
          )}
          <PlannedChangeButton projectId={projectId} repos={projectRepos} />
          {isAdmin && <button type="button" className="btn btn-sm" disabled={setupBusy} onClick={openSetup}>
            <Sparkles size={13} /><span>Setup assistant</span>
            {pending > 0 && <span className="setup-chip" title="Pending proposals">{pending}</span>}
          </button>}
          {isAdmin && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => modal(<ProjectModal project={selected} onClose={close} />)}
            >
              <Settings2 size={13} />
              <span>Project settings</span>
            </button>
          )}
          <button type="button" className="btn btn-sm" onClick={() => setProject('all')}>
            All projects <ArrowRight size={13} />
          </button>
        </div>
      </header>

      {/* Compact Inline Quick-Chat Bar */}
      {canEdit && (
        <form className="pw-quickchat" onSubmit={handleQuickChatSubmit}>
          <MessageSquare size={15} className="pw-quickchat-icon" aria-hidden="true" />
          <input
            type="text"
            className="pw-quickchat-input"
            aria-label={`Start a chat in ${selected.name}`}
            placeholder={`Start a chat in ${selected.name}…`}
            value={quickPrompt}
            disabled={quickBusy}
            onChange={(e) => setQuickPrompt(e.target.value)}
          />
          {workspaceData.scopes.length > 0 && (
            <select
              aria-label="Quick chat scope"
              className="pw-quickchat-scope"
              value={quickScopeId}
              disabled={quickBusy}
              onChange={(e) => setQuickScopeId(e.target.value)}
            >
              <option value="">Project scope</option>
              {workspaceData.scopes.map((sc) => (
                <option key={sc.id} value={sc.id}>
                  {sc.name}
                </option>
              ))}
            </select>
          )}
          <button type="submit" className="btn btn-primary btn-sm" disabled={quickBusy}>
            {quickBusy ? <Loader2 size={13} className="spin" /> : <ArrowRight size={13} />}
            <span>{quickPrompt.trim() ? 'Start & send' : 'Start chat'}</span>
          </button>
        </form>
      )}

      {/* 4 Reorganized Tabs */}
      <div className="pw-tabs" role="tablist" aria-label="Project sections">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'overview'}
          className={cx('pw-tab', activeTab === 'overview' && 'on')}
          onClick={() => setActiveTab('overview')}
        >
          Overview
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'code'}
          className={cx('pw-tab', activeTab === 'code' && 'on')}
          onClick={() => setActiveTab('code')}
        >
          Code
          {projectRepos.length > 0 && <span className="count">{projectRepos.length}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'knowledge'}
          className={cx('pw-tab', activeTab === 'knowledge' && 'on')}
          onClick={() => setActiveTab('knowledge')}
        >
          Knowledge &amp; Memory
          {knowledgeDocCount !== null && knowledgeDocCount > 0 && (
            <span className="count">{knowledgeDocCount}</span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'activity'}
          className={cx('pw-tab', activeTab === 'activity' && 'on')}
          onClick={() => setActiveTab('activity')}
        >
          Activity
          {projectChanges.length + projectJobs.length > 0 && (
            <span className="count">{projectChanges.length + projectJobs.length}</span>
          )}
        </button>
      </div>

      {/* Tab 1: Overview (Work-First) */}
      {activeTab === 'overview' && (
        <div className="pw-overview-stack">
          {isAdmin && readiness?.needsSetup && !dismissed && (
            <aside className="pw-setup-banner" aria-label="Setup readiness">
              <strong>Setup readiness</strong>
              <span className="setup-chip">{readiness.configuredRepos}/{readiness.totalRepos} repos configured</span>
              <span className="setup-chip">Knowledge: {readiness.hasKnowledge ? 'ready' : 'missing'}</span>
              <span className="setup-chip">{pending} pending proposals</span>
              <button className="btn btn-primary btn-sm" disabled={setupBusy} onClick={openSetup}>
                {setupState?.setup?.activeSessionId ? 'Resume setup' : 'Open setup assistant'}
              </button>
              {readiness.totalRepos === 0 && onNewRepo && <button className="btn btn-sm" onClick={onNewRepo}>Connect repo</button>}
              <button className="icon-btn" aria-label="Dismiss setup banner" onClick={() => {
                setDismissed(true);
                try { sessionStorage.setItem(dismissalKey, '1'); } catch { /* Storage unavailable */ }
              }}>×</button>
            </aside>
          )}
          <FindingsInbox projectId={projectId} onOpenChat={(id,_,query)=>openSession(id,query)} />
          {/* Conditional Needs Attention */}
          {attentionItems.length > 0 && (
            <section className="pw-panel pw-attention-panel" aria-label="Needs attention">
              <header className="pw-panel-heading">
                <h2>
                  <ShieldAlert size={15} className="pw-warn-icon" aria-hidden="true" />
                  Needs attention
                  <span>{attentionItems.length}</span>
                </h2>
              </header>
              <div className="pw-attention-list">
                {attentionItems.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    className={cx('pw-attention-row', `tone-${item.tone}`)}
                    onClick={item.onClick}
                  >
                    <AlertTriangle size={14} aria-hidden="true" />
                    <div className="pw-attention-body">
                      <strong>{item.title}</strong>
                      <small>{item.meta}</small>
                    </div>
                    <span className={cx('status', `tone-${item.tone}`)}>{item.badge}</span>
                  </button>
                ))}
              </div>
            </section>
          )}

          {/* Recent Conversations */}
          <section className="pw-panel" aria-label="Recent conversations">
            <header className="pw-panel-heading">
              <h2>
                <MessageSquare size={15} aria-hidden="true" />
                Recent conversations
                <span>{nonArchivedSessions.length}</span>
              </h2>
              {canEdit && (
                <button type="button" className="pw-text-button" onClick={() => openNewChat()}>
                  <Plus size={12} aria-hidden="true" />
                  New chat
                </button>
              )}
            </header>
            {workspaceLoading && nonArchivedSessions.length === 0 ? (
              <p className="pw-empty-inline">Loading conversations…</p>
            ) : workspaceError && nonArchivedSessions.length === 0 ? (
              <p className="pw-empty-inline">{workspaceError}</p>
            ) : nonArchivedSessions.length > 0 ? (
              <div className="pw-sessions-grid">
                {nonArchivedSessions.slice(0, 6).map((s) => {
                  const { tone, initials } = agentTone(s.agentName || 'Orchestra');
                  const isLive = activeStatuses.includes(s.status);
                  const hasApproval = (s.pendingApprovalCount || 0) > 0;
                  const scopeLabel = s.scopeId ? scopeMap.get(s.scopeId) : undefined;
                  const rel = ago(s.lastActivity || s.updated || s.created);
                  return (
                    <button
                      key={s.id}
                      type="button"
                      className="pw-session-card"
                      onClick={() => openSession(s.id)}
                    >
                      <div className="pw-session-top">
                        <span className={cx('ws-mini-avatar', `ws-tone-${tone}`, isLive && 'live')}>
                          {initials}
                        </span>
                        <div className="pw-session-titles">
                          <strong>{s.title || 'Untitled'}</strong>
                          <small>{s.agentName || 'Orchestra'}</small>
                        </div>
                        {s.forkedFromSessionId && <GitFork size={12} className="muted-meta" />}
                        {s.pinned && <Pin size={12} className="muted-meta" />}
                      </div>
                      <div className="pw-session-meta">
                        {hasApproval ? (
                          <span className="ws-meta-chip warn">
                            <ShieldAlert size={10} />
                            Approval
                          </span>
                        ) : isLive ? (
                          <span className="ws-status-chip live">{statusText(s.status)}</span>
                        ) : (
                          <span className="ws-meta-chip">{s.mode || 'host'}</span>
                        )}
                        {scopeLabel && <span className="ws-meta-chip">{scopeLabel}</span>}
                        {rel && <span className="pw-rel-time">{rel}</span>}
                      </div>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="pw-empty-inline-cta">
                <span>No conversations in this project yet.</span>
                {canEdit && (
                  <button type="button" className="btn btn-sm" onClick={() => openNewChat()}>
                    <Plus size={12} /> Start first chat
                  </button>
                )}
              </div>
            )}
          </section>

          {/* 2-Column Open Change Requests & Recent Task Runs */}
          <div className="pw-work-grid">
            <Activity
              title="Open Change Requests"
              icon={<GitPullRequest size={15} />}
              count={openChanges.length}
              onAll={() => go('changes', null, { project: projectId })}
            >
              {openChanges.slice(0, 5).map((c) => (
                <ActivityRow
                  key={c.id}
                  item={c}
                  subtitle={allRepos.find((r) => r.id === c.repoId)?.name || 'Project change'}
                  onClick={() => go('changes', c.id)}
                />
              ))}
              {!openChanges.length && (
                <p className="pw-empty-inline">No open change requests right now.</p>
              )}
            </Activity>

            <Activity
              title="Recent Task Runs"
              icon={<ActivityIcon size={15} />}
              count={projectJobs.length}
              onAll={() => go('sessions', null, { project: projectId })}
            >
              {projectJobs.slice(0, 5).map((j) => (
                <ActivityRow
                  key={j.id}
                  item={j}
                  subtitle={allRepos.find((r) => r.id === j.repoId)?.name || 'Task run'}
                  onClick={() => go('sessions', j.id)}
                />
              ))}
              {!projectJobs.length && (
                <p className="pw-empty-inline">No task runs recorded yet.</p>
              )}
            </Activity>
          </div>

          {/* Compact Bottom Context Strip */}
          <div className="pw-context-strip" aria-label="Project context summary">
            {/* Repositories summary */}
            <section className="pw-context-card">
              <header className="pw-context-head">
                <h3>
                  <FolderGit2 size={14} aria-hidden="true" />
                  Repositories
                  <span>{projectRepos.length}</span>
                </h3>
                <button
                  type="button"
                  className="pw-text-button"
                  onClick={() => setActiveTab('code')}
                >
                  Browse code <ArrowRight size={12} />
                </button>
              </header>
              {projectRepos.length > 0 ? (
                <div className="pw-context-list">
                  {projectRepos.slice(0, 3).map((r) => (
                    <button
                      key={r.id}
                      type="button"
                      className="pw-context-row"
                      onClick={() => {
                        setExplorerRepoId(r.id);
                        setActiveTab('code');
                      }}
                    >
                      <Dot status={r.status} />
                      <span className="pw-context-name">{r.name}</span>
                      <span className="pw-context-sub">{r.base || 'main'}</span>
                    </button>
                  ))}
                  {projectRepos.length > 3 && (
                    <small className="pw-context-more">
                      +{projectRepos.length - 3} more in Code tab
                    </small>
                  )}
                </div>
              ) : (
                <div className="pw-context-empty">
                  <span>No repositories linked.</span>
                  {isAdmin && onNewRepo && (
                    <button type="button" className="pw-text-button" onClick={onNewRepo}>
                      <Plus size={11} /> Connect repo
                    </button>
                  )}
                </div>
              )}
            </section>

            {/* Live Deployments summary */}
            <section className="pw-context-card">
              <header className="pw-context-head">
                <h3>
                  <Rocket size={14} aria-hidden="true" />
                  Live Deployments
                  <span>{liveDeployments.length}</span>
                </h3>
                <button
                  type="button"
                  className="pw-text-button"
                  onClick={() => go('deployments', null, { project: projectId })}
                >
                  All <ArrowRight size={12} />
                </button>
              </header>
              {liveDeployments.length > 0 ? (
                <div className="pw-context-list">
                  {liveDeployments.slice(0, 3).map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      className="pw-context-row"
                      onClick={() => go('deployments', null, { project: projectId })}
                    >
                      <Dot status={d.status} />
                      <span className="pw-context-name">
                        {d.customName || d.previewSubdomain || d.branch || allRepos.find((r) => r.id === d.repoId)?.name || 'Deployment'}
                      </span>
                      <Status value={d.status} />
                    </button>
                  ))}
                </div>
              ) : (
                <p className="pw-context-empty">No live deployments running.</p>
              )}
            </section>

            {/* Consoles summary */}
            {canEdit && (
              <section className="pw-context-card">
                <header className="pw-context-head">
                  <h3>
                    <Terminal size={14} aria-hidden="true" />
                    Consoles
                    <span>{projectConsoles.length}</span>
                  </h3>
                  <button
                    type="button"
                    className="pw-text-button"
                    onClick={() => go('consoles', null, { project: projectId })}
                  >
                    All <ArrowRight size={12} />
                  </button>
                </header>
                {projectConsoles.length > 0 ? (
                  <div className="pw-context-list">
                    {projectConsoles.slice(0, 3).map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        className="pw-context-row"
                        onClick={() => go('consoles', c.id)}
                      >
                        <Dot status={c.status} />
                        <span className="pw-context-name">
                          {c.customName || c.previewSubdomain || allRepos.find((r) => r.id === c.repoId)?.name || 'Console'}
                        </span>
                        <Status value={c.status} />
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="pw-context-empty">No consoles running.</p>
                )}
              </section>
            )}

            {/* Knowledge & Memory summary */}
            <section className="pw-context-card">
              <header className="pw-context-head">
                <h3>
                  <BookOpen size={14} aria-hidden="true" />
                  Knowledge &amp; Memory
                </h3>
              </header>
              <p className="pw-context-desc">
                {knowledgeDocCount !== null
                  ? `${knowledgeDocCount} canonical doc${knowledgeDocCount === 1 ? '' : 's'} · ${workspaceData.scopes.length} subproject scope${workspaceData.scopes.length === 1 ? '' : 's'}.`
                  : `${workspaceData.scopes.length} subproject scope${workspaceData.scopes.length === 1 ? '' : 's'} & persistent workspace memory.`}
              </p>
              <button
                type="button"
                className="btn btn-sm pw-context-cta"
                onClick={() => setActiveTab('knowledge')}
              >
                <span>Open Knowledge &amp; Memory →</span>
              </button>
            </section>
          </div>
        </div>
      )}

      {/* Tab 2: Code */}
      {activeTab === 'code' && (
        <RepositoryExplorer
          key={projectId}
          repos={projectRepos}
          selectedRepoId={explorerRepoId}
          onSelectRepoId={setExplorerRepoId}
          onNewRepo={isAdmin ? onNewRepo : undefined}
          onViewConversation={viewCoordinatorConversation}
        />
      )}

      {/* Tab 3: Knowledge & Memory */}
      {activeTab === 'knowledge' && (
        <div className="pw-overview-stack">
          <UnifiedKnowledgePanel
            projectId={projectId}
            drafts={drafts}
            scopes={workspaceData.scopes}
            agents={workspaceData.agents}
            memoryReloadTick={memoryReloadTick}
            onCountChange={setKnowledgeDocCount}
          />
          <SubprojectsSection
            projectId={projectId}
            repos={projectRepos}
            scopes={workspaceData.scopes}
            sessions={workspaceData.sessions}
            loading={workspaceLoading}
            error={workspaceError}
            canEdit={canEdit}
            onReload={reloadScopesAndMemory}
            onOpenChat={(scopeId) => openNewChat(scopeId)}
          />
          <RepositoriesSection
            repos={projectRepos}
            changes={projectChanges}
            onNewRepo={isAdmin ? onNewRepo : undefined}
            onConfigureRepo={onConfigureRepo}
            onBrowseRepo={(repoId) => {
              setExplorerRepoId(repoId);
              setActiveTab('code');
            }}
          />
        </div>
      )}

      {/* Tab 4: Activity */}
      {activeTab === 'activity' && (
        <div className="pw-overview-stack">
          <section id="pw-coordinator-section" className="pw-panel pw-coordinator">
            <header className="pw-panel-heading">
              <div>
                <h2>
                  <Sparkles size={16} />
                  Project coordinator
                </h2>
                <p>
                  Shared planning and delegation chat — follow delegated work in Task runs below.
                </p>
              </div>
              <span className="pw-scope-tag">Project scope</span>
            </header>
            <ProjectConversation projectId={projectId} />
          </section>
          <div className="pw-activity-grid">
            <Activity
              title="Changes"
              icon={<GitPullRequest size={16} />}
              count={projectChanges.length}
              onAll={() => go('changes', null, { project: projectId })}
            >
              {projectChanges.slice(0, 6).map((c) => (
                <ActivityRow
                  key={c.id}
                  item={c}
                  subtitle={allRepos.find((r) => r.id === c.repoId)?.name || 'Project change'}
                  onClick={() => go('changes', c.id)}
                />
              ))}
              {!projectChanges.length && (
                <p className="pw-empty-inline">
                  No changes yet. Reviewable code changes will be linked here.
                </p>
              )}
            </Activity>
            <Activity
              title="Task runs"
              icon={<Sparkles size={16} />}
              count={projectJobs.length}
              onAll={() => go('sessions', null, { project: projectId })}
            >
              {projectJobs.slice(0, 6).map((j) => (
                <ActivityRow
                  key={j.id}
                  item={j}
                  subtitle={`Task scope · ${allRepos.find((r) => r.id === j.repoId)?.name || 'Session'}`}
                  onClick={() => go('sessions', j.id)}
                />
              ))}
              {!projectJobs.length && (
                <p className="pw-empty-inline">
                  No task sessions yet. Sessions track individual agent tasks and their results.
                </p>
              )}
            </Activity>
            <Activity
              title="Automations"
              icon={<Zap size={16} />}
              count={projectWorkflows.length}
              onAll={() => go('automations', null, { project: projectId })}
            >
              {projectWorkflows.slice(0, 6).map((w) => (
                <ActivityRow
                  key={w.id}
                  item={{ ...w, title: w.name, status: w.enabled ? 'enabled' : 'paused' }}
                  subtitle={`${triggerLabel(w.trigger)} · ${allRepos.find((r) => r.id === w.repoId)?.name || 'Project'}`}
                  onClick={() => go('automations')}
                />
              ))}
              {!projectWorkflows.length && (
                <p className="pw-empty-inline">
                  No automations configured. Configured workflows can run tasks on events or schedules.
                </p>
              )}
            </Activity>
          </div>
        </div>
      )}
    </section>
  );
}

function Activity({
  title,
  icon,
  count,
  onAll,
  children
}: {
  title: string;
  icon: React.ReactNode;
  count: number;
  onAll: () => void;
  children: React.ReactNode;
}) {
  return (
    <section className="pw-panel">
      <header className="pw-panel-heading">
        <h2>
          {icon}
          {title}
          <span>{count}</span>
        </h2>
        <button type="button" className="pw-text-button" onClick={onAll}>
          View all <ArrowRight size={12} />
        </button>
      </header>
      {children}
    </section>
  );
}

function ActivityRow({
  item,
  subtitle,
  onClick
}: {
  item: Item;
  subtitle: string;
  onClick: () => void;
}) {
  return (
    <button type="button" className="pw-activity-row" onClick={onClick}>
      <div>
        <strong>{item.title || 'Untitled'}</strong>
        <small>
          {subtitle}
          {(item.updated || item.created) && ` · ${ago(item.updated || item.created)}`}
        </small>
      </div>
      <Status value={item.status} />
    </button>
  );
}
