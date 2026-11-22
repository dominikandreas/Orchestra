import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUpLeft,
  BookOpen,
  Check,
  FileDiff,
  GitFork,
  Menu,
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
import { cx, onInvalidate, subscribeSse, type Item } from './lib';
import type {
  InspectorTab,
  ThinkingLevel,
  WorkspaceConnectionChoice,
  WorkspaceEvent,
  WorkspaceMemoryFile,
  WorkspaceModelChoice,
  WorkspaceProjectPayload,
  WorkspaceSession,
  WorkspaceSessionSnapshot
} from './workspace/types';
import {
  agentTone,
  groupTranscriptEvents,
  isValidThinkingLevel,
  readDismissedHostNotice,
  readDismissedTurnErrors,
  readStoredModelPref,
  readStoredPermissions,
  scheduleFrame,
  writeDismissedHostNotice,
  writeDismissedTurnErrors,
  writeStoredModelPref,
  writeStoredPermissions
} from './workspace/utils';
import { SessionSidebar } from './workspace/SessionSidebar';
import { TranscriptTimeline } from './workspace/TranscriptTimeline';
import { ApprovalGate } from './workspace/ApprovalGate';
import { WorkspaceComposer } from './workspace/WorkspaceComposer';
import { ContextInspector } from './workspace/ContextInspector';
import { WorkspaceLaunchpad } from './workspace/WorkspaceLaunchpad';
import type { ModelSelectionProps } from './workspace/ModelThinkingPickers';

type Props = {
  api: (path: string, method?: string, data?: any) => Promise<any>;
  projects: Item[];
  repos: Item[];
  connections: Item[];
  projectId: string;
  sessionId: string | null;
  initialAgentId?: string;
  initialScopeId?: string;
  canEdit: boolean;
  isAdmin: boolean;
  onProject: (id: string) => void;
  onSession: (id: string) => void;
  onOpenProject?: () => void;
  liveStream?: boolean;
};

export function ChatWorkspace({
  api,
  projects,
  repos,
  connections,
  projectId,
  sessionId,
  initialAgentId,
  initialScopeId,
  canEdit,
  isAdmin,
  onProject,
  onSession,
  onOpenProject,
  liveStream = false
}: Props) {
  const project = projectId === 'all' ? projects[0]?.id || '' : projectId;
  const projectRecord = projects.find((p) => p.id === project);

  const [workspace, setWorkspace] = useState<WorkspaceProjectPayload>({
    sessions: [],
    scopes: [],
    agents: []
  });
  const [snapshot, setSnapshot] = useState<WorkspaceSessionSnapshot | null>(null);
  const [stream, setStream] = useState<WorkspaceEvent[]>([]);

  const [scope, setScope] = useState(initialScopeId || '');
  const [agent, setAgent] = useState(initialAgentId || 'orchestra');
  const [mode, setMode] = useState('host');
  const [newTitle, setNewTitle] = useState('');

  const [connection, setConnection] = useState('');
  const [model, setModel] = useState('');
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel>(() => {
    const stored = readStoredModelPref(project);
    return isValidThinkingLevel(stored?.thinkingLevel) ? stored.thinkingLevel : 'off';
  });
  const [message, setMessage] = useState('');
  const [edits, setEdits] = useState(() => readStoredPermissions(project).allowEdits);
  const [commands, setCommands] = useState(() => readStoredPermissions(project).allowCommands);
  const [hostNoticeDismissed, setHostNoticeDismissed] = useState(() => readDismissedHostNotice());
  const [dismissedErrorIds, setDismissedErrorIds] = useState<Set<string>>(() =>
    new Set(sessionId ? readDismissedTurnErrors(sessionId) : [])
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [memory, setMemory] = useState<WorkspaceMemoryFile[] | null>(null);
  const [memoryPath, setMemoryPath] = useState('MEMORY.md');
  const [memoryDrafts, setMemoryDrafts] = useState<Record<string, string>>({});
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryError, setMemoryError] = useState('');

  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('memory');

  const [headerRenaming, setHeaderRenaming] = useState(false);
  const [headerRenameDraft, setHeaderRenameDraft] = useState('');

  const [navOpen, setNavOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 820 : false
  );
  const [projectState, setProjectState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [projectError, setProjectError] = useState('');
  const [activity, setActivity] = useState('');
  const [following, setFollowing] = useState(true);

  const transcriptRef = useRef<HTMLDivElement>(null);
  const transcriptEndRef = useRef<HTMLDivElement>(null);
  const conversationRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const resumeAfterSendRef = useRef(false);
  const activityCount = useRef(0);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const navButtonRef = useRef<HTMLButtonElement>(null);
  const headerEditBtnRef = useRef<HTMLButtonElement>(null);
  const inspectorOpenerRef = useRef<HTMLElement | null>(null);
  const pendingFocus = useRef<string | null>(null);
  const pendingOpeningDraft = useRef<{ sessionId: string; text: string } | null>(null);
  const pendingSessionError = useRef<{ sessionId: string; message: string } | null>(null);
  const lastConnProjectRef = useRef(project);
  const syncedSessionPrefRef = useRef<string | null>(null);
  const sessionPrefRef = useRef<{
    sessionId: string;
    connectionId?: string;
    model?: string;
    thinkingLevel?: ThinkingLevel;
  } | null>(null);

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
    if (typeof window === 'undefined') return;
    const onResize = () => setIsMobile(window.innerWidth <= 820);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const generation = useRef(0);
  const projectGeneration = useRef(0);
  const memoryGeneration = useRef(0);
  const memoryPathRef = useRef(memoryPath);
  memoryPathRef.current = memoryPath;

  const session = snapshot?.session;

  const [providerChoices, setProviderChoices] = useState<WorkspaceConnectionChoice[]>([]);
  const [connectionState, setConnectionState] = useState('loading');
  const [modelState, setModelState] = useState('idle');
  const [modelError, setModelError] = useState('');
  const [catalog, setCatalog] = useState<{
    project: string;
    connection: string;
    models: WorkspaceModelChoice[];
  } | null>(null);
  const [retry, setRetry] = useState(0);

  const connectionRevision = JSON.stringify(
    connections.map((c) => [c.id, c.name, c.status, c.ownerId, c.shared, c.projects, c.config])
  );

  // Discover usable connections for the active project
  useEffect(() => {
    let stopped = false;
    const projectSwitched = lastConnProjectRef.current !== project;
    lastConnProjectRef.current = project;
    setProviderChoices([]);
    setConnectionState('loading');
    const stored = readStoredModelPref(project);
    if (projectSwitched) {
      const sessPref = sessionPrefRef.current?.sessionId === sessionId ? sessionPrefRef.current : null;
      if (!sessPref?.thinkingLevel) {
        setThinkingLevel(isValidThinkingLevel(stored?.thinkingLevel) ? stored.thinkingLevel : 'off');
      }
    }
    if (!project) {
      setConnectionState('empty');
      return;
    }
    api(`/workspace/projects/${encodeURIComponent(project)}/connections`)
      .then((list: WorkspaceConnectionChoice[]) => {
        if (stopped) return;
        setProviderChoices(list);
        setConnectionState(list.length ? 'ready' : 'empty');
        const currentStored = readStoredModelPref(project);
        const sessPref = sessionPrefRef.current?.sessionId === sessionId ? sessionPrefRef.current : null;
        setConnection((old) => {
          if (sessPref?.connectionId && list.some((c) => c.id === sessPref.connectionId)) {
            return sessPref.connectionId;
          }
          if (projectSwitched && currentStored?.connectionId && list.some((c) => c.id === currentStored.connectionId)) {
            return currentStored.connectionId;
          }
          if (list.some((c) => c.id === old)) return old;
          if (currentStored?.connectionId && list.some((c) => c.id === currentStored.connectionId)) {
            return currentStored.connectionId;
          }
          return list[0]?.id || '';
        });
      })
      .catch(() => {
        if (!stopped) setConnectionState('error');
      });
    return () => {
      stopped = true;
    };
  }, [project, connectionRevision, retry]);

  // Discover network models for the active (project, connection)
  useEffect(() => {
    let stopped = false;
    setCatalog(null);
    setModelError('');
    if (!project || !connection) {
      setModelState('idle');
      return;
    }
    setModelState('loading');
    api(
      `/workspace/projects/${encodeURIComponent(project)}/connections/${encodeURIComponent(connection)}/models`
    )
      .then((result) => {
        if (stopped) return;
        const models = (result?.models || []) as WorkspaceModelChoice[];
        setCatalog({ project, connection, models });
        const stored = readStoredModelPref(project);
        const sessPref = sessionPrefRef.current?.sessionId === sessionId ? sessionPrefRef.current : null;
        setModel((old) => {
          if (
            sessPref &&
            (!sessPref.connectionId || sessPref.connectionId === connection) &&
            sessPref.model &&
            models.some((m) => m.id === sessPref.model)
          ) {
            return sessPref.model;
          }
          if (models.some((m) => m.id === old)) return old;
          if (
            stored?.connectionId === connection &&
            stored?.model &&
            models.some((m) => m.id === stored.model)
          ) {
            return stored.model;
          }
          return models[0]?.id || '';
        });
        setModelState(models.length ? 'ready' : 'empty');
      })
      .catch((e) => {
        if (!stopped) {
          setModelState('error');
          setModelError(
            (e as Error).message || 'Model discovery failed. Check the connection and retry.'
          );
        }
      });
    return () => {
      stopped = true;
    };
  }, [project, connection, connectionRevision, retry]);

  const validModels =
    catalog && catalog.project === project && catalog.connection === connection
      ? catalog.models
      : [];
  const validModel =
    connectionState === 'ready' &&
    providerChoices.some((c) => c.id === connection) &&
    validModels.some((m) => m.id === model);

  // Sync persisted connection, model, and thinking effort once when switching to a saved session
  useEffect(() => {
    if (!session?.id || syncedSessionPrefRef.current === session.id) return;
    syncedSessionPrefRef.current = session.id;
    const nextThinking = isValidThinkingLevel(session.thinkingLevel)
      ? session.thinkingLevel
      : undefined;
    const nextConn =
      typeof session.connectionId === 'string' && session.connectionId
        ? session.connectionId
        : undefined;
    const nextModel =
      typeof session.model === 'string' && session.model ? session.model : undefined;
    if (!nextConn && !nextModel && !nextThinking) {
      sessionPrefRef.current = null;
      return;
    }
    sessionPrefRef.current = {
      sessionId: session.id,
      connectionId: nextConn,
      model: nextModel,
      thinkingLevel: nextThinking
    };
    if (nextThinking) {
      setThinkingLevel(nextThinking);
    }
    if (nextConn && providerChoices.some((c) => c.id === nextConn)) {
      setConnection(nextConn);
      if (
        nextModel &&
        catalog?.project === project &&
        catalog?.connection === nextConn &&
        catalog.models.some((m) => m.id === nextModel)
      ) {
        setModel(nextModel);
      }
    } else if (
      !nextConn &&
      nextModel &&
      catalog?.project === project &&
      catalog?.connection === connection &&
      catalog.models.some((m) => m.id === nextModel)
    ) {
      setModel(nextModel);
    }
  }, [
    session?.id,
    session?.connectionId,
    session?.model,
    session?.thinkingLevel,
    providerChoices,
    catalog,
    project,
    connection
  ]);

  const handleConnectionChange = (nextConn: string) => {
    sessionPrefRef.current = null;
    if (sessionId) syncedSessionPrefRef.current = sessionId;
    setConnection(nextConn);
    writeStoredModelPref(project, nextConn, '', thinkingLevel);
  };

  const handleModelChange = (nextModel: string) => {
    sessionPrefRef.current = null;
    if (sessionId) syncedSessionPrefRef.current = sessionId;
    setModel(nextModel);
    writeStoredModelPref(project, connection, nextModel, thinkingLevel);
  };

  const handleThinkingLevelChange = (nextThinking: ThinkingLevel) => {
    sessionPrefRef.current = null;
    if (sessionId) syncedSessionPrefRef.current = sessionId;
    setThinkingLevel(nextThinking);
    writeStoredModelPref(project, connection, model, nextThinking);
  };

  const modelSelection: ModelSelectionProps = {
    project,
    providerChoices,
    connectionState,
    connection,
    onConnectionChange: handleConnectionChange,
    validModels,
    modelState,
    modelError,
    model,
    onModelChange: handleModelChange,
    validModel,
    thinkingLevel,
    onThinkingLevelChange: handleThinkingLevelChange,
    onRetryDiscovery: () => setRetry((n) => n + 1)
  };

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
        const next = (await api(
          `/workspace/projects/${encodeURIComponent(project)}`
        )) as WorkspaceProjectPayload;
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
        ['workspaceSessions', 'workspaceScopes', 'workspaceApprovals', 'agents'],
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

  // Announce polite live-region updates cleanly across polls and SSE
  const emitActivityNotices = useCallback(
    (events: WorkspaceEvent[], agentName: string, announcedTurns: Set<string>) => {
      const notices: string[] = [];
      for (const event of events) {
        if (event.type === 'text' && !announcedTurns.has(event.data?.turnId)) {
          announcedTurns.add(event.data?.turnId);
          notices.push(`${agentName} is responding.`);
        } else if (event.type === 'tool') {
          notices.push(`Tool activity: ${event.data?.name || 'tool'} started.`);
        } else if (event.type === 'result') {
          notices.push(`${agentName} completed a response.`);
        } else if (['communication', 'child_result', 'user'].includes(event.type)) {
          notices.push('New conversation activity.');
        } else if (
          event.type === 'status' &&
          ['failed', 'cancelled', 'interrupted'].includes(event.data?.status)
        ) {
          notices.push(`Turn ${event.data.status}.`);
        }
      }
      if (notices.length) {
        const counts = new Map<string, number>();
        for (const notice of notices) {
          counts.set(notice, (counts.get(notice) || 0) + 1);
        }
        setActivity(
          `Update ${++activityCount.current}. ${[...counts]
            .map(([notice, count]) => (count > 1 ? `${notice} (${count} events)` : notice))
            .join(' ')}`
        );
      }
    },
    []
  );

  // Load & stream active session snapshot + events
  useEffect(() => {
    const epoch = ++generation.current;
    memoryGeneration.current++;
    syncedSessionPrefRef.current = null;
    sessionPrefRef.current = null;
    followRef.current = true;
    resumeAfterSendRef.current = false;
    setFollowing(true);
    activityCount.current = 0;
    setActivity('');
    setBusy(false);
    setSnapshot(null);
    setStream([]);
    setMemory(null);
    setMemoryPath('MEMORY.md');
    setMemoryDrafts({});
    setMemoryLoading(false);
    setMemoryError('');
    setHeaderRenaming(false);
    setTarget('');
    setDismissedErrorIds(new Set(sessionId ? readDismissedTurnErrors(sessionId) : []));

    if (pendingSessionError.current && pendingSessionError.current.sessionId === sessionId) {
      setError(pendingSessionError.current.message);
      pendingSessionError.current = null;
    } else {
      setError('');
    }

    if (pendingOpeningDraft.current && pendingOpeningDraft.current.sessionId === sessionId) {
      setMessage(pendingOpeningDraft.current.text);
      pendingOpeningDraft.current = null;
    } else {
      setMessage('');
    }

    if (!sessionId || !project) {
      setInspectorOpen(false);
      return;
    }

    let stopped = false;
    let cursor = 0;
    let maxNoticedSeq = 0;
    let initialized = false;
    let hasLoadedOnce = false;
    let hadLoadError = false;
    let sseConnected = false;
    let latestAgentName = 'Agent';
    const announcedTurns = new Set<string>();

    const appendEvents = (incoming: WorkspaceEvent[]) => {
      if (!incoming.length) return;
      setStream((old) => {
        const seen = new Set(old.map((e) => e.seq));
        const added = incoming.filter((e) => {
          if (seen.has(e.seq)) return false;
          seen.add(e.seq);
          return true;
        });
        if (!added.length) return old;
        const combined = [...old, ...added];
        let prevSeq = old.length ? old[old.length - 1].seq : -Infinity;
        let outOfOrder = false;
        for (const item of added) {
          if (item.seq < prevSeq) {
            outOfOrder = true;
            break;
          }
          prevSeq = item.seq;
        }
        return outOfOrder ? combined.sort((a, b) => a.seq - b.seq) : combined;
      });
    };

    const load = async () => {
      try {
        const notices: WorkspaceEvent[] = [];
        let more = true;
        while (more && !stopped) {
          const next = (await api(
            `/workspace/sessions/${encodeURIComponent(sessionId)}?after=${cursor}`
          )) as WorkspaceSessionSnapshot;
          if (stopped || epoch !== generation.current) return;
          if (next.session.projectId !== project) {
            stopped = true;
            setError(
              'This session belongs to another project. Select a conversation in this project.'
            );
            return;
          }
          latestAgentName = next.session.agentName || latestAgentName;
          const batch = next.events || [];
          for (const ev of batch) {
            if (typeof ev.seq === 'number' && ev.seq > maxNoticedSeq) {
              if (initialized) notices.push(ev);
              maxNoticedSeq = ev.seq;
            }
            if (!initialized && ev.type === 'text') {
              announcedTurns.add(ev.data?.turnId);
            }
          }
          setSnapshot(next);
          appendEvents(batch);
          if (typeof next.next === 'number' && next.next > cursor) {
            cursor = next.next;
          }
          more = Boolean(next.hasMore);
          hasLoadedOnce = true;
          if (hadLoadError) {
            hadLoadError = false;
            setError('');
          }
        }
        if (notices.length) {
          emitActivityNotices(notices, latestAgentName, announcedTurns);
        }
        initialized = true;
      } catch (e) {
        if (!stopped && epoch === generation.current) {
          hadLoadError = true;
          setError(String(e));
        }
      }
    };

    let loading = false;
    const poll = async () => {
      if (loading) return;
      loading = true;
      try {
        await load();
      } finally {
        loading = false;
      }
    };

    if (liveStream) {
      let unsubscribeSse: (() => void) | null = null;
      void poll().then(() => {
        if (stopped || epoch !== generation.current) return;
        unsubscribeSse = subscribeSse(
          () => `/api/workspace/sessions/${encodeURIComponent(sessionId)}/stream?after=${cursor}`,
          {
            onStatusChange: (connected) => {
              sseConnected = connected;
            },
            onEvent: (eventName, detail) => {
              if (stopped || epoch !== generation.current) return;
              if (eventName === 'ready') {
                if (!hasLoadedOnce || hadLoadError) {
                  void poll();
                }
                return;
              }
              if (eventName === 'event' && detail && typeof detail.seq === 'number') {
                if (detail.seq > cursor) cursor = detail.seq;
                appendEvents([detail as WorkspaceEvent]);
                if (initialized && detail.seq > maxNoticedSeq) {
                  maxNoticedSeq = detail.seq;
                  emitActivityNotices([detail as WorkspaceEvent], latestAgentName, announcedTurns);
                } else if (detail.seq > maxNoticedSeq) {
                  maxNoticedSeq = detail.seq;
                }
              } else if (eventName === 'session_update' && detail?.session) {
                if (detail.session.projectId !== project) {
                  stopped = true;
                  unsubscribeSse?.();
                  return;
                }
                latestAgentName = detail.session.agentName || latestAgentName;
                hasLoadedOnce = true;
                if (hadLoadError) {
                  hadLoadError = false;
                  setError('');
                }
                setSnapshot((prev) => ({
                  ...(prev || {}),
                  session: detail.session,
                  turns: Array.isArray(detail.turns) ? detail.turns : prev?.turns || [],
                  approvals: Array.isArray(detail.approvals)
                    ? detail.approvals
                    : prev?.approvals || []
                }));
              }
            }
          }
        );
      });

      const fallbackTimer = setInterval(() => {
        if ((!sseConnected || !hasLoadedOnce) && !stopped) {
          void poll();
        }
      }, 2500);

      return () => {
        stopped = true;
        unsubscribeSse?.();
        clearInterval(fallbackTimer);
      };
    }

    void poll();
    const timer = setInterval(poll, 700);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [sessionId, project, liveStream, emitActivityNotices]);

  // If current session has no scope, keep inspector off the Files tab
  useEffect(() => {
    if (session && !session.scopeId && inspectorTab === 'files') {
      setInspectorTab('memory');
    }
  }, [session?.id, session?.scopeId, inspectorTab]);

  // Dedicated transcript scrollport tracking
  const scrollToLatest = () => {
    const el = transcriptRef.current;
    const end = transcriptEndRef.current;
    if (!el || !end) return;
    const viewport = el.getBoundingClientRect();
    const marker = end.getBoundingClientRect();
    el.scrollTop += marker.bottom - (viewport.top + el.clientTop + el.clientHeight) + 12;
  };

  const composerEngaged = () =>
    Boolean(conversationRef.current?.querySelector('.chat-composer')?.contains(document.activeElement));

  useLayoutEffect(() => {
    if (followRef.current) {
      if (composerEngaged() && !resumeAfterSendRef.current) {
        followRef.current = false;
        setFollowing(false);
      } else {
        scrollToLatest();
      }
    }
  }, [stream, sessionId, session?.id, snapshot?.approvals?.length, inspectorOpen]);

  useEffect(() => {
    const el = transcriptRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (followRef.current && (!composerEngaged() || resumeAfterSendRef.current)) {
        scrollToLatest();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [session?.id]);

  const onTranscriptScroll = () => {
    const el = transcriptRef.current;
    const end = transcriptEndRef.current;
    if (!el || !end) return;
    const viewport = el.getBoundingClientRect();
    const marker = end.getBoundingClientRect();
    const top = viewport.top + el.clientTop;
    const bottom = top + el.clientHeight;
    const visible = marker.bottom >= top && marker.bottom <= bottom + 48;
    if (!visible) resumeAfterSendRef.current = false;
    followRef.current = visible;
    setFollowing(visible);
  };

  const jumpToLatest = () => {
    followRef.current = true;
    resumeAfterSendRef.current = false;
    setFollowing(true);
    scrollToLatest();
    transcriptRef.current?.focus({ preventScroll: true });
  };

  useEffect(() => {
    if (session && pendingFocus.current === session.id) {
      headingRef.current?.focus({ preventScroll: true });
      pendingFocus.current = null;
    }
  }, [session]);

  const navigateSession = (id: string) => {
    setNavOpen(false);
    pendingFocus.current = id;
    if (session?.id === id) {
      headingRef.current?.focus({ preventScroll: true });
      pendingFocus.current = null;
    }
    onSession(id);
  };

  const action = async (fn: () => Promise<void>) => {
    const epoch = generation.current;
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      if (epoch === generation.current) setError((e as Error).message);
    } finally {
      if (epoch === generation.current) setBusy(false);
    }
  };

  const create = async (
    parent?: string,
    customTitle?: string,
    opts?: { navigate?: boolean }
  ): Promise<WorkspaceSession | null> => {
    const epoch = projectGeneration.current;
    const sessionEpoch = generation.current;
    const title = parent ? 'Child conversation' : customTitle?.trim() || 'New conversation';
    const created = (await api(
      `/workspace/projects/${encodeURIComponent(project)}/sessions`,
      'POST',
      {
        title,
        scopeId: parent ? session?.scopeId : scope || undefined,
        agentId: parent ? session?.agentId : agent,
        mode: parent ? session?.mode : mode,
        parentSessionId: parent,
        ...(!parent && connection ? { connectionId: connection } : {}),
        ...(!parent && model ? { model } : {}),
        ...(!parent && thinkingLevel !== 'off' ? { thinkingLevel } : {})
      }
    )) as WorkspaceSession;
    if (epoch !== projectGeneration.current || sessionEpoch !== generation.current) return null;
    setWorkspace((w) => ({
      ...w,
      sessions: w.sessions.some((x) => x.id === created.id) ? w.sessions : [...w.sessions, created]
    }));
    if (!parent) setNewTitle('');
    if (opts?.navigate !== false) {
      navigateSession(created.id);
    }
    return created;
  };

  const handleQuickStart = async (openingPrompt?: string): Promise<boolean> => {
    const epoch = generation.current;
    setBusy(true);
    setError('');
    try {
      const created = await create(undefined, newTitle.trim() || undefined, { navigate: false });
      if (!created) return false;
      if (!openingPrompt) {
        navigateSession(created.id);
        return true;
      }
      if (validModel && connection) {
        try {
          await api(`/workspace/sessions/${encodeURIComponent(created.id)}/messages`, 'POST', {
            message: openingPrompt,
            connectionId: connection,
            model,
            thinkingLevel,
            allowEdits: edits,
            allowCommands: commands && Boolean(scope) && (mode !== 'host' || isAdmin)
          });
        } catch (e) {
          if (epoch !== generation.current) return false;
          // Preserve the user's opening prompt in the new conversation's composer and surface the error.
          pendingOpeningDraft.current = { sessionId: created.id, text: openingPrompt };
          pendingSessionError.current = {
            sessionId: created.id,
            message: (e as Error).message || 'Could not send opening message'
          };
          navigateSession(created.id);
          return false;
        }
        if (epoch !== generation.current) return false;
        navigateSession(created.id);
        return true;
      }
      pendingOpeningDraft.current = { sessionId: created.id, text: openingPrompt };
      navigateSession(created.id);
      return true;
    } catch (e) {
      if (epoch === generation.current) setError((e as Error).message);
      return false;
    } finally {
      if (epoch === generation.current) setBusy(false);
    }
  };

  const handleEditsChange = useCallback(
    (checked: boolean) => {
      setEdits(checked);
      setCommands((prev) => {
        const nextCommands = checked ? prev : false;
        writeStoredPermissions(project, { allowEdits: checked, allowCommands: nextCommands });
        return nextCommands;
      });
    },
    [project]
  );

  const handleCommandsChange = useCallback(
    (checked: boolean) => {
      setCommands(checked);
      writeStoredPermissions(project, { allowEdits: edits, allowCommands: checked });
    },
    [project, edits]
  );

  const send = async () => {
    if (!session || !validModel) return;
    const epoch = generation.current;
    followRef.current = true;
    resumeAfterSendRef.current = true;
    setFollowing(true);
    scrollToLatest();
    const effectiveCommands =
      commands && Boolean(session.scopeId) && (session.mode !== 'host' || isAdmin);
    await api(`/workspace/sessions/${encodeURIComponent(session.id)}/messages`, 'POST', {
      message,
      connectionId: connection,
      model,
      thinkingLevel,
      allowEdits: edits,
      allowCommands: effectiveCommands
    });
    if (epoch === generation.current) {
      setMessage('');
    }
  };

  const loadMemory = useCallback(
    async (opts?: { resetDrafts?: boolean; clearPath?: string }) => {
      if (!sessionId) return;
      const epoch = generation.current;
      const memEpoch = ++memoryGeneration.current;
      setMemoryLoading(true);
      setMemoryError('');
      try {
        const result = (await api(
          `/workspace/sessions/${encodeURIComponent(sessionId)}/memory`
        )) as WorkspaceMemoryFile[];
        if (epoch !== generation.current || memEpoch !== memoryGeneration.current) return;
        setMemory(result);
        const preferred = result.some((f) => f.path === memoryPathRef.current)
          ? memoryPathRef.current
          : result.find((f) => f.path === 'MEMORY.md')?.path || result[0]?.path || 'MEMORY.md';
        setMemoryPath(preferred);
        if (opts?.resetDrafts) {
          setMemoryDrafts({});
        } else if (opts?.clearPath) {
          const cleared = opts.clearPath;
          setMemoryDrafts((prev) => {
            if (!Object.prototype.hasOwnProperty.call(prev, cleared)) return prev;
            const next = { ...prev };
            delete next[cleared];
            return next;
          });
        }
      } catch (e) {
        if (epoch === generation.current && memEpoch === memoryGeneration.current) {
          setMemoryError((e as Error).message || 'Could not load curated memory');
        }
      } finally {
        if (memEpoch === memoryGeneration.current) setMemoryLoading(false);
      }
    },
    [api, sessionId]
  );

  // Auto-load memory whenever the inspector is open on the Memory tab (including after session switch)
  useEffect(() => {
    if (session?.id && inspectorOpen && inspectorTab === 'memory' && memory === null && !memoryLoading && !memoryError) {
      void loadMemory();
    }
  }, [session?.id, inspectorOpen, inspectorTab, memory, memoryLoading, memoryError, loadMemory]);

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

  const memoryDraft = Object.prototype.hasOwnProperty.call(memoryDrafts, memoryPath)
    ? memoryDrafts[memoryPath]
    : memory?.find((f) => f.path === memoryPath)?.content || '';

  const patchSessionMeta = async (
    targetId: string,
    patch: { title?: string; pinned?: boolean; archived?: boolean; permissionMode?: 'manual' | 'yolo' }
  ) => {
    const updated = (await api(
      `/workspace/sessions/${encodeURIComponent(targetId)}`,
      'PATCH',
      patch
    )) as WorkspaceSession;
    setWorkspace((w) => ({
      ...w,
      sessions: w.sessions.map((s) => (s.id === targetId ? { ...s, ...updated } : s))
    }));
    setSnapshot((prev) =>
      prev && prev.session.id === targetId
        ? { ...prev, session: { ...prev.session, ...updated } }
        : prev
    );
  };

  const handlePermissionModeChange = (nextMode: 'manual' | 'yolo') => {
    if (!session) return;
    void action(async () => {
      await patchSessionMeta(session.id, { permissionMode: nextMode });
      if (nextMode === 'yolo') {
        const nextCommands = Boolean(session.scopeId);
        setEdits(true);
        setCommands(nextCommands);
        writeStoredPermissions(project, { allowEdits: true, allowCommands: nextCommands });
      }
    });
  };

  const handleDismissTurnError = (turnId: string, itemId?: string) => {
    if (!session) return;
    const idsToAdd = itemId && itemId !== turnId ? [turnId, itemId] : [turnId];
    setDismissedErrorIds((prev) => {
      const next = new Set(prev);
      for (const id of idsToAdd) next.add(id);
      writeDismissedTurnErrors(session.id, [...next]);
      return next;
    });
    setSnapshot((prev) =>
      prev
        ? {
            ...prev,
            turns: prev.turns.map((t) => (t.id === turnId ? { ...t, errorDismissed: true } : t))
          }
        : prev
    );
    if (canEdit && !itemId) {
      void api(`/workspace/turns/${encodeURIComponent(turnId)}`, 'PATCH', {
        errorDismissed: true
      }).catch(() => {});
    }
  };

  const active = Boolean(snapshot?.turns?.some((t) => ['running', 'queued'].includes(t.status)));
  const related = useMemo(
    () =>
      workspace.sessions.filter(
        (s) => s.id === session?.parentSessionId || s.parentSessionId === session?.id
      ),
    [workspace.sessions, session?.id, session?.parentSessionId]
  );

  const currentScope = useMemo(
    () => workspace.scopes.find((sc) => sc.id === session?.scopeId),
    [workspace.scopes, session?.scopeId]
  );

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

  const sessionTone = agentTone(session?.agentName || 'Orchestra');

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
      if (inspectorOpen) {
        closeInspector();
      } else {
        openInspectorTab(inspectorTab);
      }
    }
  };

  const mobileStageObscured = isMobile && (navOpen || (inspectorOpen && Boolean(session)));
  const mobileSidebarObscured = isMobile && inspectorOpen && Boolean(session);

  return (
    <section
      className={cx('chat-workspace ws-workbench', inspectorOpen && session && 'ws-has-inspector')}
      aria-label="Persistent agent workspace"
      onKeyDown={handleWorkspaceKeyDown}
    >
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
            const next = (await api(
              `/workspace/projects/${encodeURIComponent(project)}`
            )) as WorkspaceProjectPayload;
            if (epoch === projectGeneration.current) {
              setWorkspace(next);
              setScopeName('');
              setDirectory('');
            }
          })
        }
        onExportLegacy={() =>
          void action(async () => {
            const data = await api(
              `/workspace/projects/${encodeURIComponent(project)}/legacy-export`
            );
            const url = URL.createObjectURL(
              new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
            );
            const a = document.createElement('a');
            a.href = url;
            a.download = `orchestra-legacy-${project}.json`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          })
        }
        onOpenProject={onOpenProject}
      />

      <div
        ref={conversationRef}
        className="chat-conversation ws-stage"
        aria-hidden={mobileStageObscured || undefined}
        inert={(mobileStageObscured || undefined) as any}
      >
        <div className="chat-live-status" role="status" aria-live="polite" aria-atomic="true">
          {activity}
        </div>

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
          <WorkspaceLaunchpad
            project={project}
            projectName={projectRecord?.name}
            sessionId={sessionId}
            error={error}
            projectState={projectState}
            workspace={workspace}
            canEdit={canEdit}
            busy={busy}
            scope={scope}
            onScopeChange={setScope}
            agent={agent}
            onAgentChange={setAgent}
            mode={mode}
            onModeChange={setMode}
            modelSelection={modelSelection}
            onSelectSession={navigateSession}
            onQuickStart={handleQuickStart}
            onOpenProject={onOpenProject}
          />
        ) : (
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
                            void action(async () => {
                              await patchSessionMeta(session.id, { title: next });
                              setHeaderRenaming(false);
                            });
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
                      {currentScope ? currentScope.name : 'Project chat'}
                    </span>
                  </small>
                </div>
              </div>

              <div className="ws-session-actions">
                {session.parentSessionId && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => navigateSession(session.parentSessionId!)}
                  >
                    <ArrowUpLeft size={13} aria-hidden="true" />Return to parent
                  </button>
                )}

                {canEdit && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy}
                    onClick={() => void action(async () => { await create(session.id); })}
                  >
                    <Plus size={13} aria-hidden="true" />New child
                  </button>
                )}

                <button
                  type="button"
                  aria-pressed={inspectorOpen && inspectorTab === 'memory'}
                  className={cx(
                    'btn btn-sm',
                    inspectorOpen && inspectorTab === 'memory' && 'ws-btn-active'
                  )}
                  onClick={() => openInspectorTab('memory', true)}
                >
                  <BookOpen size={13} aria-hidden="true" />File memory
                </button>

                {session.scopeId && (
                  <button
                    type="button"
                    aria-pressed={inspectorOpen && inspectorTab === 'files'}
                    className={cx(
                      'btn btn-sm',
                      inspectorOpen && inspectorTab === 'files' && 'ws-btn-active'
                    )}
                    onClick={() => openInspectorTab('files', true)}
                  >
                    <FileDiff size={13} aria-hidden="true" />Files
                  </button>
                )}

                <button
                  type="button"
                  aria-pressed={inspectorOpen && inspectorTab === 'agents'}
                  className={cx(
                    'btn btn-sm',
                    inspectorOpen && inspectorTab === 'agents' && 'ws-btn-active'
                  )}
                  onClick={() => openInspectorTab('agents', true)}
                >
                  <GitFork size={13} aria-hidden="true" />Agents
                  {related.length > 0 && <span className="ws-btn-count">{related.length}</span>}
                </button>

                {canEdit && active && (
                  <>
                    <button
                      type="button"
                      className="btn btn-sm ws-btn-danger-ghost"
                      disabled={busy}
                      onClick={() =>
                        void action(async () => {
                          await api(
                            `/workspace/sessions/${encodeURIComponent(session.id)}/cancel`,
                            'POST',
                            {}
                          );
                        })
                      }
                    >
                      <Square size={12} aria-hidden="true" />Stop session
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm ws-btn-danger-ghost"
                      disabled={busy}
                      onClick={() =>
                        void action(async () => {
                          await api(
                            `/workspace/sessions/${encodeURIComponent(session.id)}/cancel`,
                            'POST',
                            {
                              subtree: true
                            }
                          );
                        })
                      }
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
                  onClick={() => {
                    if (inspectorOpen) closeInspector();
                    else openInspectorTab(inspectorTab);
                  }}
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
                  onClick={() => {
                    setHostNoticeDismissed(true);
                    writeDismissedHostNotice(true);
                  }}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>
            )}

            <div className="ws-transcript-shell">
              <TranscriptTimeline
                session={session}
                scope={currentScope}
                sessions={workspace.sessions}
                items={transcriptItems}
                turns={snapshot?.turns || []}
                active={active}
                canEdit={canEdit}
                dismissedErrorIds={dismissedErrorIds}
                onDismissTurnError={handleDismissTurnError}
                transcriptRef={transcriptRef}
                transcriptEndRef={transcriptEndRef}
                onTranscriptScroll={onTranscriptScroll}
                onSelectSession={navigateSession}
                onUseStarterPrompt={(prompt) => {
                  setMessage(prompt);
                  scheduleFrame(() => {
                    conversationRef.current
                      ?.querySelector<HTMLTextAreaElement>('.ws-composer-input')
                      ?.focus();
                  });
                }}
              />

              {!following && (
                <button
                  type="button"
                  className="btn chat-jump-latest ws-jump-latest"
                  onClick={jumpToLatest}
                >
                  <ArrowDown size={13} aria-hidden="true" />Jump to latest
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
                  await api(
                    `/workspace/approvals/${encodeURIComponent(approvalId)}`,
                    'POST',
                    { approve }
                  );
                })
              }
            />

            {canEdit && (
              <div className="ws-composer-dock">
                <WorkspaceComposer
                  session={session}
                  isAdmin={isAdmin}
                  busy={busy}
                  active={active}
                  {...modelSelection}
                  message={message}
                  onMessageChange={(next) => {
                    if (next.trim().length > 0) resumeAfterSendRef.current = false;
                    setMessage(next);
                  }}
                  edits={edits}
                  onEditsChange={handleEditsChange}
                  commands={commands}
                  onCommandsChange={handleCommandsChange}
                  onPermissionModeChange={handlePermissionModeChange}
                  onSend={() => void action(send)}
                  onCancel={() =>
                    void action(async () => {
                      await api(
                        `/workspace/sessions/${encodeURIComponent(session.id)}/cancel`,
                        'POST',
                        {}
                      );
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
          api={api}
          session={session}
          sessions={workspace.sessions}
          scopes={workspace.scopes}
          agents={workspace.agents}
          turns={snapshot?.turns || []}
          contextSnapshots={contextSnapshots}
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
          onMemoryDraftChange={(nextDraft) => {
            setMemoryDrafts((prev) => ({ ...prev, [memoryPath]: nextDraft }));
          }}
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
              await api(
                `/workspace/sessions/${encodeURIComponent(session.id)}/communicate`,
                'POST',
                {
                  toSessionId: target,
                  text: communication
                }
              );
              setCommunication('');
            })
          }
        />
      )}
    </section>
  );
}
