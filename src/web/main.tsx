import React, { Suspense, lazy, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Search,
  Plus,
  GitBranch,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  X,
  PanelLeftOpen
} from 'lucide-react';
import '@fontsource-variable/inter';
import '@fontsource-variable/manrope';
import '@fontsource-variable/jetbrains-mono';
import 'katex/dist/katex.min.css';
import '@xterm/xterm/css/xterm.css';
import './style.css';
import './workspace/workspace.css';
import './self-workflow.css';
import { parseRoute, buildUrl } from './routes';
import {
  api,
  token,
  label,
  cx,
  subscribeSse,
  emitInvalidate,
  realProjectId,
  clearStoredTokenIfUnauthorized,
  GLOBAL_WORKSPACE_PROJECT_ID,
  type Item
} from './lib';
import { pickMostActiveProject } from './activity';
import { ErrorBoundary } from './error-boundary';
import { UpdateBanner } from './self/update-banner';
import { WorkspaceContext, Spinner } from './ui';
import type { InspectorTab } from './workspace/types';
import { ChatWorkspace } from './chat-workspace';
import { JobCountTags } from './job-counts';
import { UnifiedSidebar, buildPrimaryNav, buildSystemNav, type PrimaryNavItem } from './sidebar';
import { registerServiceWorker, syncThemeColor, usePwaInstall } from './pwa';
import { HomePage } from './pages/home-page';

export { buildPrimaryNav, buildSystemNav, type PrimaryNavItem };

const SessionView = lazy(() => import('./session-view').then((x) => ({ default: x.SessionView })));
const ChangeView = lazy(() => import('./change-view').then((x) => ({ default: x.ChangeView })));
const ProjectWorkspace = lazy(() => import('./project-workspace').then((x) => ({ default: x.ProjectWorkspace })));
const SessionsPage = lazy(() => import('./pages/sessions-page').then((x) => ({ default: x.SessionsPage })));
const ChangesPage = lazy(() => import('./pages/changes-page').then((x) => ({ default: x.ChangesPage })));
const AgentsPage = lazy(() => import('./pages/agents-page').then((x) => ({ default: x.AgentsPage })));
const AutomationsPage = lazy(() => import('./pages/automations-page').then((x) => ({ default: x.AutomationsPage })));
const DeploymentsPage = lazy(() => import('./pages/deployments-page').then((x) => ({ default: x.DeploymentsPage })));
const ConsolesPage = lazy(() => import('./pages/consoles-page').then((x) => ({ default: x.ConsolesPage })));
const RepositoriesPage = lazy(() => import('./pages/repositories-page').then((x) => ({ default: x.RepositoriesPage })));
const SettingsPage = lazy(() => import('./pages/settings-page').then((x) => ({ default: x.SettingsPage })));
const WelcomeScreen = lazy(() => import('./pages/welcome').then((x) => ({ default: x.WelcomeScreen })));

const NewSessionModal = lazy(() => import('./pages/modals').then((x) => ({ default: x.NewSessionModal })));
const AgentModal = lazy(() => import('./pages/modals').then((x) => ({ default: x.AgentModal })));
const WorkflowModal = lazy(() => import('./pages/modals').then((x) => ({ default: x.WorkflowModal })));
const NewDeploymentModal = lazy(() => import('./pages/modals').then((x) => ({ default: x.NewDeploymentModal })));
const NewConsoleModal = lazy(() => import('./pages/modals').then((x) => ({ default: x.NewConsoleModal })));
const NewRepoModal = lazy(() => import('./pages/modals').then((x) => ({ default: x.NewRepoModal })));
const ConfigureRepoModal = lazy(() => import('./pages/modals').then((x) => ({ default: x.ConfigureRepoModal })));
const ProjectModal = lazy(() => import('./pages/modals').then((x) => ({ default: x.ProjectModal })));
const SearchCommandModal = lazy(() => import('./pages/modals').then((x) => ({ default: x.SearchCommandModal })));

const STATE_KINDS = new Set([
  'projects',
  'repos',
  'changes',
  'changePipelines',
  'jobs',
  'workflows',
  'agents',
  'workspaceSessions',
  'workspaceTurns',
  'workspaceApprovals',
  'adminActions',
  'adminPlugins',
  'deployments',
  'previews',
  'consoles',
  'externalDeployments',
  'externalOperations',
  'externalConnections',
  'resources',
  'mcpServers',
  'connections',
  'users'
]);

export function App() {
  const initialRoute = useRef(parseRoute(window.location.pathname, window.location.search)).current;
  const [me, setMe] = useState<Item | null>(null);
  const [loading, setLoading] = useState(true);
  const [state, setState] = useState<Item>({
    projects: [],
    repos: [],
    changes: [],
    jobs: [],
    workflows: [],
    workspaceSessions: [],
    connections: [],
    deployments: [],
    previews: [],
    consoles: [],
    resources: [],
    agents: [],
    mcpServers: [],
    admin: { actions: [], plugins: [] }
  });
  const [catalog, setCatalog] = useState<Item[]>([]);
  const [page, setPageState] = useState(initialRoute.page);
  const [entityId, setEntityIdState] = useState<string | null>(initialRoute.id);
  const [project, setProjectState] = useState(initialRoute.project);
  const [routeQuery, setRouteQueryState] = useState<Record<string, string>>(initialRoute.query);
  const [modalNode, setModalNode] = useState<React.ReactNode>(null);
  const [toast, setToast] = useState<{ text: string; tone: 'ok' | 'bad' } | null>(null);
  const [theme, setTheme] = useState(() => {
    try {
      return localStorage.getItem('relay.theme') || 'dark';
    } catch {
      return 'dark';
    }
  });
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth > 820 : true
  );
  const [sidebarOpen, setSidebarOpen] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth > 820 : true
  );
  const [adminPending, setAdminPending] = useState(0);
  const [reloading, setReloading] = useState(false);
  const [pwaUpdateReady, setPwaUpdateReady] = useState<(() => void) | null>(null);
  const { canInstall: canInstallPwa, promptInstall: promptPwaInstall } = usePwaInstall();
  const wasDesktopRef = useRef(isDesktop);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => {
      const nextDesktop = window.innerWidth > 820;
      if (wasDesktopRef.current && !nextDesktop) {
        setSidebarOpen(false);
      }
      wasDesktopRef.current = nextDesktop;
      setIsDesktop(nextDesktop);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const historyIdx = useRef(0);
  const pageRef = useRef(initialRoute.page);
  pageRef.current = page;
  const idRef = useRef(initialRoute.id);
  idRef.current = entityId;
  const projectRef = useRef(initialRoute.project);
  projectRef.current = project;

  const notify = useCallback((text: string, tone: 'ok' | 'bad' = 'ok') => {
    setToast({ text, tone });
    setTimeout(() => setToast((prev) => (prev?.text === text ? null : prev)), 4500);
  }, []);

  const stateRevisionRef = useRef<number>(0);

  const refresh = useCallback(async () => {
    try {
      const st = await api('/state?view=summary');
      if (typeof st?.revision === 'number') stateRevisionRef.current = st.revision;
      setState((prev) => (prev === st ? prev : st));
      if (typeof st?.adminPendingCount === 'number') setAdminPending(st.adminPendingCount);
      else setAdminPending(0);
      if (Array.isArray(st.providers) && st.providers.length > 0) setCatalog(st.providers);
    } catch {}
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    syncThemeColor(theme);
    try {
      localStorage.setItem('relay.theme', theme);
    } catch {}
  }, [theme]);

  useEffect(() => {
    return registerServiceWorker((applyUpdate) => {
      setPwaUpdateReady(() => applyUpdate);
    });
  }, []);

  useEffect(() => {
    if (token()) {
      api('/me')
        .then((x) => {
          setMe(x.user);
          void refresh();
        })
        .catch((err) => {
          clearStoredTokenIfUnauthorized(err);
        })
        .finally(() => setLoading(false));
    } else {
      setLoading(false);
    }
  }, [refresh]);

  useEffect(() => {
    if (!me) return;
    void api('/providers').then(setCatalog).catch(() => {});
    let streamConnected = false;
    const unsubscribe = subscribeSse('/api/stream', {
      onStatusChange: (connected) => {
        streamConnected = connected;
      },
      onEvent: (eventName, detail) => {
        if (eventName === 'ready') {
          if (
            typeof detail?.revision === 'number' &&
            stateRevisionRef.current !== 0 &&
            detail.revision !== stateRevisionRef.current
          ) {
            void refresh();
          }
          return;
        }
        if (eventName === 'invalidate') {
          emitInvalidate(detail || {});
          const kinds: string[] = Array.isArray(detail?.kinds) ? detail.kinds : [];
          if (!kinds.length || kinds.some((k) => STATE_KINDS.has(k))) {
            void refresh();
          }
        }
      }
    });
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    const fallbackTimer = setInterval(() => {
      if (!streamConnected && document.visibilityState === 'visible') void refresh();
    }, 30000);
    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(fallbackTimer);
    };
  }, [me, refresh]);

  const navigate = useCallback(
    (
      nextPage: string,
      nextId: string | null = null,
      nextProject: string = projectRef.current,
      nextQuery: Record<string, string> = {},
      replace = false
    ) => {
      setPageState(nextPage);
      setEntityIdState(nextId);
      setProjectState(nextProject);
      setRouteQueryState(nextQuery);
      if (typeof window !== 'undefined' && window.innerWidth <= 820) setSidebarOpen(false);
      pageRef.current = nextPage;
      idRef.current = nextId;
      projectRef.current = nextProject;
      const targetUrl = buildUrl(nextPage, nextId, nextProject, nextQuery);
      const currentUrl = window.location.pathname + window.location.search;
      if (targetUrl !== currentUrl) {
        if (replace) {
          window.history.replaceState({ orchestra: true, idx: historyIdx.current }, '', targetUrl);
        } else {
          historyIdx.current++;
          window.history.pushState({ orchestra: true, idx: historyIdx.current }, '', targetUrl);
        }
      }
    },
    []
  );

  const go = useCallback(
    (nextPage: string, nextId: string | null = null, nextQuery: Record<string, string> = {}) => {
      const { project: explicitProject, ...restQuery } = nextQuery;
      if (explicitProject) {
        navigate(nextPage, nextId, explicitProject, restQuery);
        return;
      }
      if ((nextPage === 'sessions' || nextPage === 'changes' || nextPage === 'consoles') && nextId) {
        const list =
          nextPage === 'sessions'
            ? state.jobs
            : nextPage === 'changes'
              ? state.changes
              : state.consoles;
        const target = list?.find((j: Item) => j.id === nextId);
        if (
          target &&
          target.projectId &&
          projectRef.current !== 'all' &&
          target.projectId !== projectRef.current
        ) {
          navigate(nextPage, nextId, target.projectId, restQuery);
          return;
        }
      }
      navigate(nextPage, nextId, projectRef.current, restQuery);
    },
    [navigate, state.jobs, state.changes, state.consoles]
  );

  const setProject = useCallback(
    (nextProject: string) => {
      if (pageRef.current === 'project') {
        if (nextProject === 'all' || nextProject === GLOBAL_WORKSPACE_PROJECT_ID) {
          navigate('project', null, 'all');
        } else {
          navigate('project', nextProject, nextProject);
        }
        return;
      }
      navigate(
        pageRef.current,
        ['home', 'chat'].includes(pageRef.current) ? null : idRef.current,
        nextProject
      );
    },
    [navigate]
  );

  useEffect(() => {
    if (!window.history.state?.orchestra) {
      window.history.replaceState({ orchestra: true, idx: 0 }, '', window.location.href);
    } else if (typeof window.history.state?.idx === 'number') {
      historyIdx.current = window.history.state.idx;
    }
  }, []);

  useEffect(() => {
    const onPopState = () => {
      const r = parseRoute(window.location.pathname, window.location.search);
      setPageState(r.page);
      setEntityIdState(r.id);
      setProjectState(r.project);
      setRouteQueryState(r.query);
      pageRef.current = r.page;
      idRef.current = r.id;
      projectRef.current = r.project;
      if (typeof window.history.state?.idx === 'number') {
        historyIdx.current = window.history.state.idx;
      }
      setModalNode(null);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    const title = entityId
      ? page === 'sessions'
        ? 'Task Run'
        : page === 'changes'
          ? 'Change Request'
          : page === 'consoles'
            ? 'Console'
            : label(page)
      : page === 'home'
        ? 'Orchestra'
        : `${label(page)} · Orchestra`;
    document.title = title;
  }, [page, entityId]);

  const close = useCallback(() => setModalNode(null), []);
  const isAdmin = Boolean(me && ['owner', 'admin'].includes(me.role));
  const canEdit = Boolean(me && me.role !== 'viewer');

  const defaultActiveProject = useMemo(
    () => pickMostActiveProject(state.projects || [], state, isAdmin),
    [state, isAdmin]
  );

  const run = useCallback(
    async (fn: () => Promise<any>, okMsg?: string) => {
      try {
        await fn();
        await refresh();
        if (okMsg) notify(okMsg, 'ok');
        return true;
      } catch (e) {
        notify((e as Error).message, 'bad');
        return false;
      }
    },
    [refresh, notify]
  );

  const openNewProject = useCallback(() => {
    setModalNode(<ProjectModal onClose={close} />);
  }, [close]);

  const openConfigureRepo = useCallback(
    (r: Item, onboarding = false) => {
      setModalNode(<ConfigureRepoModal repo={r} onboarding={onboarding} onClose={close} />);
    },
    [close]
  );

  const openNewRepo = useCallback(
    (defaultProjectId?: string) => {
      if (!state.projects.length && !defaultProjectId) {
        openNewProject();
        return;
      }
      setModalNode(
        <NewRepoModal
          defaultProjectId={realProjectId(defaultProjectId) || realProjectId(project) || undefined}
          onNewProject={openNewProject}
          onClose={close}
          onDone={async (r: Item) => {
            await refresh();
            openConfigureRepo(r, true);
          }}
        />
      );
    },
    [state.projects.length, project, openNewProject, close, refresh, openConfigureRepo]
  );

  const openNewSession = useCallback(
    (repoId?: string, changeId?: string, kind = 'implement', agentId = '') => {
      if (!state.repos.some((r: Item) => r.status === 'ready')) {
        openNewRepo();
        return;
      }
      setModalNode(
        <NewSessionModal
          defaultRepoId={repoId}
          defaultChangeId={changeId}
          defaultKind={kind}
          defaultAgentId={agentId}
          onClose={close}
        />
      );
    },
    [state.repos, openNewRepo, close]
  );

  const startNewChat = useCallback(
    (targetProjectId?: string, query: Record<string, string> = {}) => {
      const resolved =
        targetProjectId && targetProjectId !== 'all'
          ? targetProjectId
          : projectRef.current !== 'all'
            ? projectRef.current
            : defaultActiveProject || 'all';
      navigate('chat', null, resolved, query);
    },
    [navigate, defaultActiveProject]
  );

  const openSearchPalette = useCallback(() => {
    setModalNode(
      <SearchCommandModal
        onNewProject={openNewProject}
        onClose={close}
        onNewConversation={() => startNewChat()}
        onOpenWorkspaceSession={(sessionId, sessionProjectId) =>
          navigate('chat', sessionId, sessionProjectId || defaultActiveProject || 'all')
        }
        onNewSession={() => openNewSession()}
        onNewAgent={() => setModalNode(<AgentModal onClose={close} />)}
        onNewWorkflow={() => setModalNode(<WorkflowModal onClose={close} />)}
        onNewDeployment={() => setModalNode(<NewDeploymentModal onClose={close} />)}
        onNewConsole={() => setModalNode(<NewConsoleModal onClose={close} />)}
        onNewRepo={() => openNewRepo()}
      />
    );
  }, [close, startNewChat, navigate, defaultActiveProject, openNewSession, openNewRepo, openNewProject]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        openSearchPalette();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        setSidebarOpen((o) => !o);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [openSearchPalette]);

  const handleInstallPwa = useCallback(() => {
    void promptPwaInstall().then((outcome) => {
      if (outcome === 'accepted') {
        notify('Orchestra installed', 'ok');
      }
    });
  }, [promptPwaInstall, notify]);

  const handleApplyPwaUpdate = useCallback(() => {
    const apply = pwaUpdateReady;
    setPwaUpdateReady(null);
    apply?.();
  }, [pwaUpdateReady]);

  const triggerReload = useCallback(async () => {
    if (reloading) return;
    setReloading(true);
    notify('Restarting service…');
    try {
      if (isAdmin) await api('/self/restart', 'POST', {}).catch(() => {});
    } catch {}
    let attempts = 0;
    const poll = setInterval(async () => {
      attempts++;
      try {
        const res = await fetch('/api/health');
        if (res.ok && attempts > 1) {
          clearInterval(poll);
          window.location.reload();
        }
      } catch {}
      if (attempts > 30) {
        clearInterval(poll);
        window.location.reload();
      }
    }, 800);
  }, [reloading, isAdmin, notify]);

  const handleOpenJob = useCallback(
    (jobId: string) => {
      const target = state.jobs.find((j: Item) => j.id === jobId);
      const nextQuery: Record<string, string> =
        target?.projectId && project !== 'all' && target.projectId !== project
          ? { project: String(target.projectId) }
          : {};
      go('sessions', jobId, nextQuery);
    },
    [state.jobs, project, go]
  );

  const workspaceValue = useMemo(
    () => ({
      me: me as Item,
      state,
      catalog,
      refresh,
      project,
      setProject,
      go,
      notify,
      modal: setModalNode,
      close,
      run,
      isAdmin,
      canEdit,
      theme,
      setTheme
    }),
    [me, state, catalog, refresh, project, setProject, go, notify, close, run, isAdmin, canEdit, theme]
  );

  if (loading) {
    return (
      <div className="auth-screen">
        <Spinner size={20} />
        <span>Loading Orchestra…</span>
      </div>
    );
  }
  if (!me) {
    return (
      <Suspense
        fallback={
          <div className="auth-screen">
            <Spinner size={20} />
            <span>Loading…</span>
          </div>
        }
      >
        <WelcomeScreen
          onLogin={async (u) => {
            setMe(u);
            await refresh();
            navigate(pageRef.current, idRef.current, projectRef.current, {}, true);
          }}
        />
      </Suspense>
    );
  }

  const resolvedChatProject =
    project === 'all'
      ? defaultActiveProject || 'all'
      : project === GLOBAL_WORKSPACE_PROJECT_ID && !isAdmin
        ? defaultActiveProject || 'all'
        : project;

  return (
    <WorkspaceContext.Provider value={workspaceValue}>
      <div className={cx('shell', !sidebarOpen && 'sidebar-collapsed')}>
        {sidebarOpen && (
          <div
            className="sidebar-backdrop"
            aria-hidden="true"
            onClick={() => setSidebarOpen(false)}
          />
        )}

        <UnifiedSidebar
          me={me}
          state={state}
          page={page}
          entityId={entityId}
          project={project}
          isAdmin={isAdmin}
          canEdit={canEdit}
          adminPending={adminPending}
          sidebarOpen={sidebarOpen}
          theme={theme}
          reloading={reloading}
          canInstallPwa={canInstallPwa}
          onInstallPwa={handleInstallPwa}
          onToggleTheme={() => setTheme(theme === 'light' ? 'dark' : 'light')}
          onTriggerReload={triggerReload}
          onCollapse={() => setSidebarOpen(false)}
          onOpenSearch={openSearchPalette}
          onNavigate={(nextPage, nextId = null, nextProj = 'all', nextQuery = {}) =>
            navigate(nextPage, nextId, nextProj, nextQuery)
          }
          onNewChat={(targetProj) => startNewChat(targetProj)}
          onNewProject={openNewProject}
          onRefresh={refresh}
          onNotify={notify}
          onModal={setModalNode}
          onCloseModal={close}
        />

        <main
          className={cx(
            'workspace-main',
            (page === 'chat' || (page === 'sessions' && entityId) || (page === 'consoles' && entityId)) && 'workspace-main-fill'
          )}
        >
          <header className="topbar-compact">
            <div className="topbar-compact-left">
              <button
                type="button"
                className="icon-btn"
                aria-label="Toggle sidebar"
                title="Toggle sidebar (⌘B)"
                onClick={() => setSidebarOpen((o) => !o)}
              >
                <PanelLeftOpen size={16} />
              </button>
              <button
                type="button"
                className="topbar-brand"
                onClick={() => navigate('home', null, 'all')}
              >
                <span className="brand-mark" style={{ width: 20, height: 20 }}>
                  <GitBranch size={13} />
                </span>
                <strong>Orchestra</strong>
              </button>
              <span className="crumb-sep">/</span>
              <span className="topbar-section">{page === 'home' ? 'Home' : label(page)}</span>
              <JobCountTags
                jobs={state.jobs}
                project={project}
                onNavigate={(filter) => navigate('sessions', null, project, { filter })}
              />
            </div>
            <div className="toolbar-actions">
              <button
                type="button"
                className="icon-btn"
                aria-label="Search and commands"
                title="Search & commands (⌘K)"
                onClick={openSearchPalette}
              >
                <Search size={15} />
              </button>
              {canEdit && (
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="New chat"
                  title="New chat"
                  onClick={() => startNewChat()}
                >
                  <Plus size={15} />
                </button>
              )}
            </div>
          </header>

          <UpdateBanner
            isAdmin={isAdmin}
            onOpenSystemSettings={() => navigate('settings', null, 'all', { tab: 'system' })}
          />

          {page === 'home' ? (
            <HomePage
              onOpenChat={(sid, pid, query) => navigate('chat', sid, pid, query)}
              onNewChat={(pid) => navigate('chat', null, pid)}
              onOpenProject={(pid) => navigate('project', pid, pid)}
              onNewProject={openNewProject}
            />
          ) : page === 'chat' ? (
            <ChatWorkspace
              userId={me?.id}
              api={api}
              projects={state.projects}
              repos={state.repos}
              connections={state.connections}
              resources={state.resources}
              workspaceSessions={state.workspaceSessions}
              projectId={resolvedChatProject}
              sessionId={entityId}
              initialInspectorTab={(['proposals', 'setup', 'memory', 'files', 'agents', 'activity'] as InspectorTab[]).find(tab => tab === routeQuery.inspector)}
              initialAgentId={routeQuery.agentId}
              initialScopeId={routeQuery.scopeId}
              canEdit={canEdit}
              isAdmin={isAdmin}
              hideSidebar
              onProject={(p) => navigate('chat', null, p)}
              onSession={(id, targetProjectId) =>
                navigate(
                  'chat',
                  id || null,
                  targetProjectId ||
                    (projectRef.current === 'all'
                      ? defaultActiveProject || 'all'
                      : projectRef.current)
                )
              }
              onOpenProject={() => {
                const pid = realProjectId(resolvedChatProject);
                if (pid) navigate('project', pid, pid);
                else navigate('project', null, 'all');
              }}
              onOpenJob={handleOpenJob}
              onOpenChange={(id) => go('changes', id)}
              onOpenExternalDeployment={(deployment, operation) =>
                navigate('deployments', null, resolvedChatProject === GLOBAL_WORKSPACE_PROJECT_ID ? 'all' : resolvedChatProject,
                  { category: 'external', deployment, operation: operation || '' })}
              onOpenApprovals={() => navigate('settings', null, 'all', { tab: 'approvals' })}
              onOpenSystemSettings={() => navigate('settings', null, 'all', { tab: 'system' })}
              liveStream
            />
          ) : (
            <Suspense
              fallback={
                <div className="auth-screen">
                  <Spinner size={20} />
                  <span>Loading…</span>
                </div>
              }
            >
              {page === 'sessions' && entityId ? (
                <SessionView id={entityId} />
              ) : page === 'changes' && entityId ? (
                <ChangeView
                  id={entityId}
                  onStartJob={(repoId, changeId, kind) => openNewSession(repoId, changeId, kind)}
                  onTriggerReload={triggerReload}
                  reloading={reloading}
                />
              ) : page === 'sessions' ? (
                <SessionsPage
                  initialFilter={routeQuery.filter}
                  navKey={routeQuery}
                  onNewSession={() => openNewSession()}
                />
              ) : page === 'changes' ? (
                <ChangesPage onNewSession={() => openNewSession()} />
              ) : page === 'agents' ? (
                <AgentsPage
                  initialTab={routeQuery.tab ?? 'identities'}
                  navKey={routeQuery}
                  onStartWithAgent={(agentId) => startNewChat(undefined, { agentId })}
                />
              ) : page === 'automations' ? (
                <AutomationsPage />
              ) : page === 'consoles' ? (
                <ConsolesPage consoleId={entityId} />
              ) : page === 'deployments' ? (
                <DeploymentsPage
                  initialDeploymentId={routeQuery.deployment}
                  initialOperationId={routeQuery.operation}
                  initialCategory={
                    routeQuery.category === 'external' || routeQuery.tab === 'external' || routeQuery.deployment
                      ? 'external'
                      : undefined
                  }
                />
              ) : page === 'repositories' ? (
                <RepositoriesPage
                  onNewRepo={() => openNewRepo()}
                  onConfigureRepo={(r) => openConfigureRepo(r, false)}
                  onStartJob={(rId) => openNewSession(rId)}
                />
              ) : page === 'settings' ? (
                <SettingsPage
                  initialTab={routeQuery.tab}
                  onTriggerReload={triggerReload}
                  reloading={reloading}
                />
              ) : (
                <ProjectWorkspace
                  projectIdOverride={page === 'project' ? entityId || undefined : undefined}
                  onNewRepo={() =>
                    openNewRepo(
                      (page === 'project' && realProjectId(entityId)) ||
                        realProjectId(project) ||
                        undefined
                    )
                  }
                  onNewProject={openNewProject}
                  onConfigureRepo={(r) => openConfigureRepo(r, false)}
                  onOpenWorkspace={(targetProjectId, scopeId) =>
                    navigate('chat', null, targetProjectId, scopeId ? { scopeId } : {})
                  }
                  onOpenChat={(sessionId, targetProjectId, query) =>
                    navigate('chat', sessionId, targetProjectId, query || {})
                  }
                />
              )}
            </Suspense>
          )}
        </main>

        <Suspense fallback={null}>{modalNode}</Suspense>

        {toast && (
          <div className={cx('toast', toast.tone === 'bad' && 'toast-bad')} role="status">
            {toast.tone === 'bad' ? <AlertCircle size={15} /> : <CheckCircle2 size={15} />}
            <span>{toast.text}</span>
            <button
              type="button"
              className="icon-btn"
              aria-label="Dismiss notification"
              onClick={() => setToast(null)}
            >
              <X size={13} />
            </button>
          </div>
        )}

        {pwaUpdateReady && (
          <div
            className={cx('toast pwa-update-toast', toast && 'pwa-update-toast-stacked')}
            role="status"
            aria-live="polite"
          >
            <RefreshCw size={15} aria-hidden="true" />
            <span>A new version of Orchestra is ready.</span>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={handleApplyPwaUpdate}
            >
              Update now
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label="Dismiss update notification"
              onClick={() => setPwaUpdateReady(null)}
            >
              <X size={13} />
            </button>
          </div>
        )}
      </div>
    </WorkspaceContext.Provider>
  );
}

const rootEl = typeof document !== 'undefined' ? document.getElementById('root') : null;
if (rootEl) createRoot(rootEl).render(<ErrorBoundary><App /></ErrorBoundary>);
