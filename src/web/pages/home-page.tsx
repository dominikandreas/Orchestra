import { FindingsInbox } from '../workspace/FindingsInbox';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CornerDownLeft,
  FolderGit2,
  GitFork,
  GitPullRequest,
  Globe,
  Layers,
  Loader2,
  MessageSquare,
  Pin,
  Plus,
  Rocket,
  ShieldAlert,
  Sparkles
} from 'lucide-react';
import {
  activeStatuses,
  ago,
  api,
  attentionStatuses,
  cx,
  emitInvalidate,
  GLOBAL_WORKSPACE_PROJECT_ID,
  statusText,
  type Item
} from '../lib';
import {
  getProjectLastActivity,
  describeExternalAttention,
  describeChangeAttention,
  isEmptyCanonicalChangeConversation,
  itemBelongsToProject,
  pickMostActiveProject,
  quickStartConversation,
  sortProjectsByActivity,
  sortWorkspaceSessions
} from '../activity';
import { agentTone } from '../workspace/utils';
import { Dot, Status, useWorkspace } from '../ui';
import './home-page.css';

function greetingForHour(hour: number): string {
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

export function HomePage({
  onOpenChat,
  onNewChat,
  onOpenProject,
  onNewProject
}: {
  onOpenChat: (sessionId: string, projectId: string, query?: Record<string,string>) => void;
  onNewChat: (projectId: string) => void;
  onOpenProject: (projectId: string) => void;
  onNewProject: () => void;
}) {
  const { me, state, go, isAdmin, canEdit, notify, refresh } = useWorkspace();
  const projects: Item[] = useMemo(() => state.projects || [], [state.projects]);
  const repos: Item[] = useMemo(() => state.repos || [], [state.repos]);
  const changes: Item[] = useMemo(() => state.changes || [], [state.changes]);
  const jobs: Item[] = useMemo(() => state.jobs || [], [state.jobs]);
  const deployments: Item[] = useMemo(
    () => state.deployments || state.previews || [],
    [state.deployments, state.previews]
  );
  const workspaceSessions: Item[] = useMemo(
    () => state.workspaceSessions || [],
    [state.workspaceSessions]
  );
  const adminPendingCount = Number(state.adminPendingCount || 0);

  const sortedProjects = useMemo(() => sortProjectsByActivity(projects, state), [projects, state]);
  const defaultProject = useMemo(
    () => pickMostActiveProject(projects, state, isAdmin),
    [projects, state, isAdmin]
  );

  const [selectedProject, setSelectedProject] = useState<string>(defaultProject);
  const userPickedProjectRef = useRef(false);
  const [prompt, setPrompt] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const validIds = new Set(sortedProjects.map((p) => p.id));
    if (isAdmin) validIds.add(GLOBAL_WORKSPACE_PROJECT_ID);
    if (!userPickedProjectRef.current || !selectedProject || !validIds.has(selectedProject)) {
      setSelectedProject(defaultProject);
    }
  }, [defaultProject, sortedProjects, isAdmin, selectedProject]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 56), 220)}px`;
  }, [prompt]);

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    map.set(GLOBAL_WORKSPACE_PROJECT_ID, 'Global Admin');
    for (const p of projects) map.set(p.id, p.name);
    return map;
  }, [projects]);

  const repoNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of repos) map.set(r.id, r.name);
    return map;
  }, [repos]);

  const activeWorkspaceSessions = useMemo(
    () => workspaceSessions.filter((s) => !s.archived && activeStatuses.includes(s.status)),
    [workspaceSessions]
  );
  const openChanges = useMemo(
    () =>
      changes
        .filter((c) => c.status === 'open')
        .sort((a, b) => String(b.updated || b.created || '').localeCompare(String(a.updated || a.created || ''))),
    [changes]
  );
  const recentJobs = useMemo(
    () =>
      jobs
        .filter((j) => !j.archived)
        .sort((a, b) => String(b.updated || b.created || '').localeCompare(String(a.updated || a.created || ''))),
    [jobs]
  );
  const runningJobsCount = useMemo(
    () => recentJobs.filter((j) => activeStatuses.includes(j.status)).length,
    [recentJobs]
  );

  // Attention items (only shown when non-empty)
  const attentionItems = useMemo(() => {
    const items: Array<{
      key: string;
      kind: 'approval' | 'admin' | 'change' | 'job';
      tone: 'warn' | 'bad';
      title: string;
      meta: string;
      badge: string;
      onClick: () => void;
    }> = [];

    for (const s of workspaceSessions) {
      if (!s.archived && (s.pendingApprovalCount || 0) > 0) {
        items.push({
          key: `ws-app-${s.id}`,
          kind: 'approval',
          tone: 'warn',
          title: s.title || 'Workspace conversation',
          meta: `${projectNameById.get(s.projectId) || 'Workspace'} · ${s.agentName || 'Orchestra'}`,
          badge: `${s.pendingApprovalCount} approval${s.pendingApprovalCount === 1 ? '' : 's'}`,
          onClick: () => onOpenChat(s.id, s.projectId)
        });
      }
    }

    if (isAdmin && adminPendingCount > 0) {
      items.push({
        key: 'admin-approvals',
        kind: 'admin',
        tone: 'warn',
        title: `${adminPendingCount} pending admin approval${adminPendingCount === 1 ? '' : 's'}`,
        meta: 'Host operations, plugin changes, or release approvals',
        badge: 'Review',
        onClick: () => go('settings', null, { tab: 'approvals' })
      });
    }

    for (const d of state.externalDeployments || []) {
      const attention = describeExternalAttention(d);
      if (!attention) continue;
      items.push({
        key: 'external-' + d.id,
        kind: 'approval',
        tone: attention.tone,
        title: d.name || 'External deployment',
        meta: 'External deployment · ' + attention.detail,
        badge: attention.badge,
        onClick: () => go('deployments', null, { category: 'external', deployment: d.id })
      });
    }
    for (const c of openChanges) {
      const attn = describeChangeAttention(c);
      if (attn) {
        items.push({
          key: 'chg-' + c.id,
          kind: 'change',
          tone: attn.tone,
          title: c.title || 'Change request',
          meta: [(repoNameById.get(c.repoId) || projectNameById.get(c.projectId) || 'Repository') + (c.source ? ' \u00b7 ' + c.source : ''), attn.detail].filter(Boolean).join(' \u00b7 '),
          badge: attn.badge,
          onClick: () => go('changes', c.id)
        });
      }
    }

    for (const j of recentJobs) {
      if (attentionStatuses.includes(j.status)) {
        items.push({
          key: `job-${j.id}`,
          kind: 'job',
          tone: j.status === 'failed' || j.status === 'blocked' ? 'bad' : 'warn',
          title: j.title || 'Task run',
          meta: `${repoNameById.get(j.repoId) || projectNameById.get(j.projectId) || 'Task'} · ${ago(j.updated || j.created)}`,
          badge: statusText(j.status),
          onClick: () => go('sessions', j.id)
        });
      }
    }

    return items.slice(0, 8);
  }, [
    workspaceSessions,
    isAdmin,
    adminPendingCount,
    state.externalDeployments,
    openChanges,
    recentJobs,
    projectNameById,
    repoNameById,
    onOpenChat,
    go
  ]);

  // Continue Working: up to 6 recent/pinned non-archived conversations across all projects
  const continueSessions = useMemo(
    () => sortWorkspaceSessions(workspaceSessions.filter((s) => !s.archived && !isEmptyCanonicalChangeConversation(s))).slice(0, 6),
    [workspaceSessions]
  );

  const globalChatCount = useMemo(
    () =>
      workspaceSessions.filter(
        (s) => s.projectId === GLOBAL_WORKSPACE_PROJECT_ID && !s.archived
      ).length,
    [workspaceSessions]
  );

  const firstName = String(me?.name || '').trim().split(/\s+/)[0] || '';
  const greeting = `${greetingForHour(new Date().getHours())}${firstName ? `, ${firstName}` : ''}`;

  const handleQuickSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!canEdit || submitting) return;
    const targetProject = selectedProject || defaultProject;
    if (!targetProject) {
      if (isAdmin) onNewProject();
      return;
    }
    const trimmed = prompt.trim();
    if (!trimmed) {
      onNewChat(targetProject);
      return;
    }
    setSubmitting(true);
    try {
      const { session } = await quickStartConversation({
        userId: me?.id,
        api,
        projectId: targetProject,
        prompt: trimmed
      });
      setPrompt('');
      emitInvalidate({ kinds: ['workspaceSessions'], ids: [session.id] });
      void refresh();
      onOpenChat(session.id, targetProject);
    } catch (err) {
      notify((err as Error).message || 'Could not start conversation', 'bad');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="page-body home-page">
      <div className="home-inner">
        {/* 1. Hero Greeting + Quick-Prompt Composer */}
        <section className="home-hero" aria-label="Command center">
          <div className="home-greeting-row">
            <h1>{greeting}</h1>
            <div className="home-pulse-row" aria-label="Live activity summary">
              {activeWorkspaceSessions.length > 0 && (
                <span className="home-pulse-pill live">
                  <Dot status="running" />
                  {activeWorkspaceSessions.length} active chat
                  {activeWorkspaceSessions.length === 1 ? '' : 's'}
                </span>
              )}
              {openChanges.length > 0 && (
                <button
                  type="button"
                  className="home-pulse-pill"
                  onClick={() => go('changes')}
                >
                  <GitPullRequest size={12} aria-hidden="true" />
                  {openChanges.length} open change{openChanges.length === 1 ? '' : 's'}
                </button>
              )}
              {runningJobsCount > 0 && (
                <button
                  type="button"
                  className="home-pulse-pill live"
                  onClick={() => go('sessions', null, { filter: 'ongoing' })}
                >
                  <Activity size={12} aria-hidden="true" />
                  {runningJobsCount} running task{runningJobsCount === 1 ? '' : 's'}
                </button>
              )}
              {activeWorkspaceSessions.length === 0 &&
                openChanges.length === 0 &&
                runningJobsCount === 0 && (
                  <span className="home-pulse-pill quiet">
                    <Sparkles size={12} aria-hidden="true" />
                    All quiet · Ready to work
                  </span>
                )}
            </div>
          </div>

          {canEdit && (
            <form className="home-composer" onSubmit={handleQuickSubmit}>
              <textarea
                ref={textareaRef}
                rows={2}
                className="home-composer-input"
                aria-label="What would you like to work on?"
                placeholder="What would you like to work on?"
                value={prompt}
                disabled={submitting}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void handleQuickSubmit();
                  }
                }}
              />
              <div className="home-composer-bar">
                <div className="home-composer-left">
                  <label className="home-project-pill">
                    {selectedProject === GLOBAL_WORKSPACE_PROJECT_ID ? (
                      <Globe size={13} aria-hidden="true" />
                    ) : (
                      <Layers size={13} aria-hidden="true" />
                    )}
                    <select
                      aria-label="Target project"
                      value={selectedProject}
                      disabled={submitting || (!sortedProjects.length && !isAdmin)}
                      onChange={(e) => {
                        userPickedProjectRef.current = true;
                        setSelectedProject(e.target.value);
                      }}
                    >
                      {sortedProjects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                      {isAdmin && (
                        <option value={GLOBAL_WORKSPACE_PROJECT_ID}>Global Admin</option>
                      )}
                      {!sortedProjects.length && !isAdmin && (
                        <option value="">No project available</option>
                      )}
                    </select>
                  </label>
                  <span className="home-composer-hint">
                    <CornerDownLeft size={11} aria-hidden="true" /> Enter to start
                  </span>
                </div>

                <button
                  type="submit"
                  className="btn btn-primary btn-sm home-composer-submit"
                  disabled={submitting || (!selectedProject && !defaultProject)}
                >
                  {submitting ? (
                    <Loader2 size={13} className="spin" aria-hidden="true" />
                  ) : (
                    <MessageSquare size={13} aria-hidden="true" />
                  )}
                  <span>{prompt.trim() ? 'Start & send' : 'Start chat'}</span>
                </button>
              </div>
            </form>
          )}
        </section>

        <FindingsInbox onOpenChat={onOpenChat} />
        {/* 2. Needs Your Attention (only rendered when non-empty) */}
        {attentionItems.length > 0 && (
          <section className="home-section home-attention" aria-label="Needs your attention">
            <header className="home-section-head">
              <div className="home-section-title">
                <ShieldAlert size={15} className="home-attention-icon" aria-hidden="true" />
                <h2>Needs your attention</h2>
                <span className="home-count-badge warn">{attentionItems.length}</span>
              </div>
            </header>
            <div className="home-attention-list">
              {attentionItems.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className={cx('home-attention-row', `tone-${item.tone}`)}
                  onClick={item.onClick}
                >
                  <span className={cx('home-attention-marker', `tone-${item.tone}`)} aria-hidden="true">
                    {item.kind === 'approval' || item.kind === 'admin' ? (
                      <ShieldAlert size={14} />
                    ) : item.kind === 'change' ? (
                      <GitPullRequest size={14} />
                    ) : (
                      <AlertTriangle size={14} />
                    )}
                  </span>
                  <div className="home-attention-body">
                    <strong>{item.title}</strong>
                    <small>{item.meta}</small>
                  </div>
                  <span className={cx('status', `tone-${item.tone}`)}>{item.badge}</span>
                  <ArrowRight size={14} className="home-row-arrow" aria-hidden="true" />
                </button>
              ))}
            </div>
          </section>
        )}

        {/* 3. Continue Working */}
        {continueSessions.length > 0 && (
          <section className="home-section" aria-label="Continue working">
            <header className="home-section-head">
              <div className="home-section-title">
                <MessageSquare size={15} aria-hidden="true" />
                <h2>Continue working</h2>
                <span className="home-count-badge">{continueSessions.length}</span>
              </div>
              {canEdit && defaultProject && (
                <button
                  type="button"
                  className="home-link-btn"
                  onClick={() => onNewChat(selectedProject || defaultProject)}
                >
                  <Plus size={13} aria-hidden="true" />
                  <span>New chat</span>
                </button>
              )}
            </header>
            <div className="home-continue-grid">
              {continueSessions.map((s) => {
                const { tone, initials } = agentTone(s.agentName || 'Orchestra');
                const isLive = activeStatuses.includes(s.status);
                const hasApproval = (s.pendingApprovalCount || 0) > 0;
                const projLabel = projectNameById.get(s.projectId) || 'Workspace';
                const rel = ago(s.lastActivity || s.updated || s.created);
                return (
                  <button
                    key={s.id}
                    type="button"
                    className="home-session-card"
                    onClick={() => onOpenChat(s.id, s.projectId)}
                  >
                    <div className="home-session-top">
                      <span className={cx('ws-mini-avatar', `ws-tone-${tone}`, isLive && 'live')}>
                        {initials}
                      </span>
                      <div className="home-session-titles">
                        <strong>{s.title || 'Untitled'}</strong>
                        <small>{s.agentName || 'Orchestra'}</small>
                      </div>
                      {s.forkedFromSessionId && (
                        <GitFork size={12} className="home-session-mark" aria-hidden="true" />
                      )}
                      {s.pinned && (
                        <Pin size={12} className="home-session-mark" aria-hidden="true" />
                      )}
                    </div>
                    <div className="home-session-meta">
                      <span className="home-project-tag">
                        {s.projectId === GLOBAL_WORKSPACE_PROJECT_ID && (
                          <Globe size={10} aria-hidden="true" />
                        )}
                        {projLabel}
                      </span>
                      {hasApproval ? (
                        <span className="ws-meta-chip warn">
                          <ShieldAlert size={10} aria-hidden="true" />
                          Approval
                        </span>
                      ) : isLive ? (
                        <span className="ws-status-chip live">{statusText(s.status)}</span>
                      ) : null}
                      {rel && <span className="home-rel-time">{rel}</span>}
                    </div>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* 4. Active Projects */}
        <section className="home-section" aria-label="Active projects">
          <header className="home-section-head">
            <div className="home-section-title">
              <Layers size={15} aria-hidden="true" />
              <h2>Active projects</h2>
              <span className="home-count-badge">{sortedProjects.length}</span>
            </div>
            <div className="home-section-actions">
              {sortedProjects.length > 0 && (
                <button
                  type="button"
                  className="home-link-btn"
                  onClick={() => go('project', null)}
                >
                  <span>All projects</span>
                  <ArrowRight size={12} aria-hidden="true" />
                </button>
              )}
              {isAdmin && (
                <button type="button" className="btn btn-sm" onClick={onNewProject}>
                  <Plus size={13} aria-hidden="true" />
                  <span>New project</span>
                </button>
              )}
            </div>
          </header>

          {sortedProjects.length > 0 || isAdmin ? (
            <div className="home-projects-grid">
              {sortedProjects.map((p) => {
                const pChats = workspaceSessions.filter(
                  (s) => s.projectId === p.id && !s.archived
                );
                const pActiveChats = pChats.filter((s) => activeStatuses.includes(s.status)).length;
                const pOpenChanges = openChanges.filter((c) =>
                  itemBelongsToProject(c, p.id, repos)
                ).length;
                const pLiveDeploys = deployments.filter(
                  (d) => itemBelongsToProject(d, p.id, repos) && d.status === 'running'
                ).length;
                const pRepos = repos.filter((r) => r.projectId === p.id).length;
                const lastAct = getProjectLastActivity(p, state);
                return (
                  <article key={p.id} className="home-project-card">
                    <div className="home-project-card-head">
                      <div className="home-project-title-row">
                        {pActiveChats > 0 && <Dot status="running" title="Active chat" />}
                        <h3>{p.name}</h3>
                      </div>
                      {lastAct && <span className="home-rel-time">{ago(lastAct)}</span>}
                    </div>
                    <p className="home-project-desc">
                      {p.description || 'Project workspace, code repositories, and shared memory.'}
                    </p>
                    <div className="home-project-stats">
                      <span>
                        <MessageSquare size={11} aria-hidden="true" />
                        {pChats.length} chat{pChats.length === 1 ? '' : 's'}
                      </span>
                      <span>
                        <GitPullRequest size={11} aria-hidden="true" />
                        {pOpenChanges} open
                      </span>
                      {pLiveDeploys > 0 && (
                        <span className="tone-ok-text">
                          <Rocket size={11} aria-hidden="true" />
                          {pLiveDeploys} live
                        </span>
                      )}
                      <span>
                        <FolderGit2 size={11} aria-hidden="true" />
                        {pRepos} repo{pRepos === 1 ? '' : 's'}
                      </span>
                    </div>
                    <div className="home-project-actions">
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => onOpenProject(p.id)}
                      >
                        <span>Open Hub</span>
                        <ArrowRight size={12} aria-hidden="true" />
                      </button>
                      {canEdit && (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => onNewChat(p.id)}
                        >
                          <Plus size={12} aria-hidden="true" />
                          <span>New chat</span>
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}

              {isAdmin && (
                <article className="home-project-card home-global-card">
                  <div className="home-project-card-head">
                    <div className="home-project-title-row">
                      <Globe size={14} className="home-global-icon" aria-hidden="true" />
                      <h3>Global Admin</h3>
                    </div>
                    <span className="home-scope-pill">System</span>
                  </div>
                  <p className="home-project-desc">
                    Cross-project administrator console for host operations, Pi plugins, and self-releases.
                  </p>
                  <div className="home-project-stats">
                    <span>
                      <MessageSquare size={11} aria-hidden="true" />
                      {globalChatCount} chat{globalChatCount === 1 ? '' : 's'}
                    </span>
                    {adminPendingCount > 0 && (
                      <span className="tone-warn-text">
                        <ShieldAlert size={11} aria-hidden="true" />
                        {adminPendingCount} pending
                      </span>
                    )}
                  </div>
                  <div className="home-project-actions">
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() =>
                        go('settings', null, adminPendingCount > 0 ? { tab: 'approvals' } : {})
                      }
                    >
                      <span>Admin Settings</span>
                      <ArrowRight size={12} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => onNewChat(GLOBAL_WORKSPACE_PROJECT_ID)}
                    >
                      <Plus size={12} aria-hidden="true" />
                      <span>New chat</span>
                    </button>
                  </div>
                </article>
              )}
            </div>
          ) : (
            <div className="home-empty-card">
              <Layers size={20} aria-hidden="true" />
              <strong>No projects yet</strong>
              <p>Projects organize repositories, persistent memory, and assistant conversations.</p>
            </div>
          )}
        </section>

        {/* 5. Open Changes & Recent Task Runs */}
        <section className="home-feed-grid" aria-label="Cross-project work feed">
          <div className="home-feed-card">
            <header className="home-section-head">
              <div className="home-section-title">
                <GitPullRequest size={15} aria-hidden="true" />
                <h2>Open Changes</h2>
                {openChanges.length > 0 && (
                  <span className="home-count-badge">{openChanges.length}</span>
                )}
              </div>
              <button
                type="button"
                className="home-link-btn"
                onClick={() => go('changes')}
              >
                <span>View all</span>
                <ArrowRight size={12} aria-hidden="true" />
              </button>
            </header>
            {openChanges.length > 0 ? (
              <div className="home-feed-list">
                {openChanges.slice(0, 5).map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className="home-feed-row"
                    onClick={() => go('changes', c.id)}
                  >
                    <GitPullRequest size={14} className="tone-open-text" aria-hidden="true" />
                    <div className="home-feed-main">
                      <strong>{c.title || 'Untitled change'}</strong>
                      <small>
                        {repoNameById.get(c.repoId) || projectNameById.get(c.projectId) || 'Repository'}
                        {c.updated || c.created ? ` · ${ago(c.updated || c.created)}` : ''}
                      </small>
                    </div>
                    {c.conflict && <span className="status tone-bad">Conflict</span>}
                    <Status value={c.status} />
                  </button>
                ))}
              </div>
            ) : (
              <p className="home-feed-empty">No open change requests right now.</p>
            )}
          </div>

          <div className="home-feed-card">
            <header className="home-section-head">
              <div className="home-section-title">
                <Activity size={15} aria-hidden="true" />
                <h2>Recent Task Runs</h2>
                {recentJobs.length > 0 && (
                  <span className="home-count-badge">{recentJobs.length}</span>
                )}
              </div>
              <button
                type="button"
                className="home-link-btn"
                onClick={() => go('sessions')}
              >
                <span>View all</span>
                <ArrowRight size={12} aria-hidden="true" />
              </button>
            </header>
            {recentJobs.length > 0 ? (
              <div className="home-feed-list">
                {recentJobs.slice(0, 5).map((j) => (
                  <button
                    key={j.id}
                    type="button"
                    className="home-feed-row"
                    onClick={() => go('sessions', j.id)}
                  >
                    <Dot status={j.status} />
                    <div className="home-feed-main">
                      <strong>{j.title || 'Task run'}</strong>
                      <small>
                        {repoNameById.get(j.repoId) || projectNameById.get(j.projectId) || 'Task'}
                        {j.updated || j.created ? ` · ${ago(j.updated || j.created)}` : ''}
                      </small>
                    </div>
                    <Status value={j.status} />
                  </button>
                ))}
              </div>
            ) : (
              <p className="home-feed-empty">No recent task runs yet.</p>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
