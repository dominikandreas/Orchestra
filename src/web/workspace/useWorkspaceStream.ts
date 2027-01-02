import { useCallback, useEffect, useRef, useState } from 'react';
import { subscribeSse } from '../lib';
import type { WorkspaceEvent, WorkspaceSessionEventsPage, WorkspaceSessionSnapshot } from './types';

interface UseWorkspaceStreamOptions {
  api: (path: string, method?: string, data?: any) => Promise<any>;
  project: string;
  sessionId: string | null;
  liveStream: boolean;
  onError: (msg: string) => void;
}

function isFullSnapshot(
  res: WorkspaceSessionSnapshot | WorkspaceSessionEventsPage | null | undefined
): res is WorkspaceSessionSnapshot {
  return Boolean(res && typeof res === 'object' && 'session' in res && res.session);
}

export function useWorkspaceStream({
  api,
  project,
  sessionId,
  liveStream,
  onError
}: UseWorkspaceStreamOptions) {
  const [snapshot, setSnapshot] = useState<WorkspaceSessionSnapshot | null>(null);
  const [stream, setStream] = useState<WorkspaceEvent[]>([]);
  const [activity, setActivity] = useState('');
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);

  const generation = useRef(0);
  const snapshotReloadTokenRef = useRef(0);
  const activeReloadLiveBufferRef = useRef<{ token: number; events: WorkspaceEvent[] } | null>(null);
  const streamCursorRef = useRef<number>(0);
  const oldestSeqRef = useRef<number>(0);
  const hasOlderRef = useRef<boolean>(false);
  const loadingOlderRef = useRef<boolean>(false);
  const snapshotVersionRef = useRef<string>('');
  const seenSeqsRef = useRef<Set<number>>(new Set());
  const activityCount = useRef(0);
  const apiRef = useRef(api);
  apiRef.current = api;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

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

  const appendEvents = useCallback((incoming: WorkspaceEvent[]) => {
    if (!incoming.length) return;
    const seen = seenSeqsRef.current;
    const added: WorkspaceEvent[] = [];
    for (const ev of incoming) {
      if (seen.has(ev.seq)) continue;
      seen.add(ev.seq);
      added.push(ev);
    }
    if (!added.length) return;
    setStream((old) => {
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
  }, []);

  const prependEvents = useCallback((incoming: WorkspaceEvent[]) => {
    if (!incoming.length) return;
    const seen = seenSeqsRef.current;
    const added: WorkspaceEvent[] = [];
    for (const ev of incoming) {
      if (seen.has(ev.seq)) continue;
      seen.add(ev.seq);
      added.push(ev);
    }
    if (!added.length) return;
    added.sort((a, b) => a.seq - b.seq);
    setStream((old) => {
      if (!old.length) return added;
      if (added[added.length - 1].seq < old[0].seq) {
        return [...added, ...old];
      }
      return [...added, ...old].sort((a, b) => a.seq - b.seq);
    });
  }, []);

  // Full tail snapshot reload (crucial after turn edit, delete, or manual compaction)
  const reloadFullSnapshot = useCallback(async () => {
    if (!sessionId || !project) return;
    const epoch = generation.current;
    const reloadToken = ++snapshotReloadTokenRef.current;
    if (loadingOlderRef.current) {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
    const liveBuffer: WorkspaceEvent[] = [];
    activeReloadLiveBufferRef.current = { token: reloadToken, events: liveBuffer };
    try {
      const res = (await apiRef.current(
        `/workspace/sessions/${encodeURIComponent(sessionId)}?tail=1`
      )) as WorkspaceSessionSnapshot | WorkspaceSessionEventsPage;
      if (epoch !== generation.current || reloadToken !== snapshotReloadTokenRef.current) return;
      if (!isFullSnapshot(res)) return;
      if (res.session.projectId !== project) return;

      const collected: WorkspaceEvent[] = [...(res.events || [])];
      let cursor = typeof res.next === 'number' ? res.next : (collected.at(-1)?.seq || 0);
      let more = Boolean(res.hasMore);
      while (more) {
        const page = (await apiRef.current(
          `/workspace/sessions/${encodeURIComponent(sessionId)}?after=${cursor}`
        )) as WorkspaceSessionEventsPage;
        if (epoch !== generation.current || reloadToken !== snapshotReloadTokenRef.current) return;
        const batch = page.events || [];
        if (!batch.length) break;
        collected.push(...batch);
        if (typeof page.next === 'number' && page.next > cursor) {
          cursor = page.next;
        } else {
          break;
        }
        more = Boolean(page.hasMore);
      }
      if (epoch !== generation.current || reloadToken !== snapshotReloadTokenRef.current) return;

      const deduped: WorkspaceEvent[] = [];
      const nextSeen = new Set<number>();
      let maxCollectedSeq = cursor;
      for (const ev of collected) {
        if (nextSeen.has(ev.seq)) continue;
        nextSeen.add(ev.seq);
        deduped.push(ev);
        if (ev.seq > maxCollectedSeq) maxCollectedSeq = ev.seq;
      }
      for (const ev of liveBuffer) {
        if (ev.seq <= maxCollectedSeq || nextSeen.has(ev.seq)) continue;
        nextSeen.add(ev.seq);
        deduped.push(ev);
      }
      deduped.sort((a, b) => a.seq - b.seq);

      seenSeqsRef.current = nextSeen;
      streamCursorRef.current = Math.max(cursor, deduped.at(-1)?.seq || 0);
      oldestSeqRef.current = typeof res.before === 'number' && res.before > 0 ? res.before : (deduped[0]?.seq || 0);
      hasOlderRef.current = Boolean(res.hasOlder);
      if (typeof res.snapshotVersion === 'string') {
        snapshotVersionRef.current = res.snapshotVersion;
      }
      setHasOlder(hasOlderRef.current);
      setSnapshot(res);
      setStream(deduped);
    } finally {
      if (activeReloadLiveBufferRef.current?.token === reloadToken) {
        activeReloadLiveBufferRef.current = null;
      }
    }
  }, [sessionId, project]);

  const loadOlder = useCallback(async (onBeforeApply?: () => void): Promise<boolean> => {
    if (!sessionId || !project || loadingOlderRef.current || !hasOlderRef.current || oldestSeqRef.current <= 1) {
      return false;
    }
    const epoch = generation.current;
    const reloadToken = snapshotReloadTokenRef.current;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const page = (await apiRef.current(
        `/workspace/sessions/${encodeURIComponent(sessionId)}?before=${oldestSeqRef.current}&eventsOnly=1`
      )) as WorkspaceSessionEventsPage;
      if (epoch !== generation.current || reloadToken !== snapshotReloadTokenRef.current) return false;
      const batch = page.events || [];
      let prepended = false;
      if (batch.length > 0) {
        const seen = seenSeqsRef.current;
        const hasNewEvents = batch.some((ev) => !seen.has(ev.seq));
        if (hasNewEvents) {
          onBeforeApply?.();
          prependEvents(batch);
          prepended = true;
        }
        const nextOldest =
          typeof page.before === 'number' && page.before > 0 ? page.before : batch[0].seq;
        if (nextOldest > 0 && (oldestSeqRef.current === 0 || nextOldest < oldestSeqRef.current)) {
          oldestSeqRef.current = nextOldest;
        }
      }
      hasOlderRef.current = Boolean(page.hasOlder && batch.length > 0);
      setHasOlder(hasOlderRef.current);
      return prepended;
    } catch (e) {
      if (epoch === generation.current && reloadToken === snapshotReloadTokenRef.current) {
        onErrorRef.current(String(e));
      }
      return false;
    } finally {
      if (epoch === generation.current && reloadToken === snapshotReloadTokenRef.current) {
        loadingOlderRef.current = false;
        setLoadingOlder(false);
      }
    }
  }, [sessionId, project, prependEvents]);

  useEffect(() => {
    const epoch = ++generation.current;
    snapshotReloadTokenRef.current = 0;
    activeReloadLiveBufferRef.current = null;
    streamCursorRef.current = 0;
    oldestSeqRef.current = 0;
    hasOlderRef.current = false;
    loadingOlderRef.current = false;
    snapshotVersionRef.current = '';
    seenSeqsRef.current = new Set();
    activityCount.current = 0;
    setActivity('');
    setHasOlder(false);
    setLoadingOlder(false);
    setSnapshot(null);
    setStream([]);

    if (!sessionId || !project) {
      return;
    }

    let stopped = false;
    let maxNoticedSeq = 0;
    let initialized = false;
    let hasLoadedOnce = false;
    let hadLoadError = false;
    let sseConnected = false;
    let latestAgentName = 'Agent';
    const announcedTurns = new Set<string>();

    const load = async () => {
      try {
        const notices: WorkspaceEvent[] = [];
        const collectedEvents: WorkspaceEvent[] = [];
        let latestFullSnap: WorkspaceSessionSnapshot | null = null;
        let isInitialLoad = !hasLoadedOnce;
        let firstRequestInCycle = true;
        let more = true;

        while (more && !stopped) {
          const url = isInitialLoad
            ? `/workspace/sessions/${encodeURIComponent(sessionId)}?tail=1`
            : firstRequestInCycle
              ? `/workspace/sessions/${encodeURIComponent(sessionId)}?after=${streamCursorRef.current}&includeSnapshot=1`
              : `/workspace/sessions/${encodeURIComponent(sessionId)}?after=${streamCursorRef.current}`;
          const next = (await apiRef.current(url)) as WorkspaceSessionSnapshot | WorkspaceSessionEventsPage;
          if (stopped || epoch !== generation.current) return;

          if (isFullSnapshot(next)) {
            if (next.session.projectId !== project) {
              stopped = true;
              onErrorRef.current(
                'This session belongs to another project. Select a conversation in this project.'
              );
              return;
            }
            latestFullSnap = next;
            latestAgentName = next.session.agentName || latestAgentName;
            if (typeof next.snapshotVersion === 'string') {
              snapshotVersionRef.current = next.snapshotVersion;
            }
          }

          const batch = next.events || [];
          for (const ev of batch) {
            if (typeof ev.seq === 'number' && ev.seq > maxNoticedSeq) {
              if (initialized) notices.push(ev);
              maxNoticedSeq = ev.seq;
            }
            if (!initialized && ev.type === 'text') {
              announcedTurns.add(ev.data?.turnId);
            }
            collectedEvents.push(ev);
          }

          if (isInitialLoad) {
            const firstOldest =
              typeof next.before === 'number' && next.before > 0 ? next.before : (batch[0]?.seq || 0);
            oldestSeqRef.current = firstOldest;
            hasOlderRef.current = Boolean(next.hasOlder);
            setHasOlder(hasOlderRef.current);
          }

          if (typeof next.next === 'number' && next.next > streamCursorRef.current) {
            streamCursorRef.current = next.next;
          } else if (batch.length > 0) {
            const tailSeq = batch[batch.length - 1].seq;
            if (typeof tailSeq === 'number' && tailSeq > streamCursorRef.current) {
              streamCursorRef.current = tailSeq;
            }
          }

          isInitialLoad = false;
          firstRequestInCycle = false;
          more = Boolean(next.hasMore && batch.length > 0);
        }

        if (stopped || epoch !== generation.current) return;

        if (latestFullSnap) {
          setSnapshot(latestFullSnap);
        }
        if (collectedEvents.length) {
          appendEvents(collectedEvents);
        }
        hasLoadedOnce = true;
        if (hadLoadError) {
          hadLoadError = false;
          onErrorRef.current('');
        }
        if (notices.length) {
          emitActivityNotices(notices, latestAgentName, announcedTurns);
        }
        initialized = true;
      } catch (e) {
        if (!stopped && epoch === generation.current) {
          hadLoadError = true;
          onErrorRef.current(String(e));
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
          () => {
            const qs = new URLSearchParams({ after: String(streamCursorRef.current) });
            if (snapshotVersionRef.current) {
              qs.set('snapshotVersion', snapshotVersionRef.current);
            }
            return `/api/workspace/sessions/${encodeURIComponent(sessionId)}/stream?${qs.toString()}`;
          },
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
                if (activeReloadLiveBufferRef.current) {
                  activeReloadLiveBufferRef.current.events.push(detail as WorkspaceEvent);
                }
                if (detail.seq > streamCursorRef.current) streamCursorRef.current = detail.seq;
                if (oldestSeqRef.current === 0) oldestSeqRef.current = detail.seq;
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
                if (typeof detail.snapshotVersion === 'string') {
                  snapshotVersionRef.current = detail.snapshotVersion;
                }
                hasLoadedOnce = true;
                if (hadLoadError) {
                  hadLoadError = false;
                  onErrorRef.current('');
                }
                setSnapshot((prev) => ({
                  ...(prev || {}),
                  session: detail.session,
                  turns: Array.isArray(detail.turns) ? detail.turns : prev?.turns || [],
                  approvals: Array.isArray(detail.approvals)
                    ? detail.approvals
                    : prev?.approvals || [],
                  linkedJobs: detail.linkedJobs ?? prev?.linkedJobs,
                  tokens: detail.tokens ?? prev?.tokens,
                  compactions: Array.isArray(detail.compactions)
                    ? detail.compactions
                    : prev?.compactions,
                  actions: Array.isArray(detail.actions) ? detail.actions : prev?.actions,
                  ...(typeof detail.snapshotVersion === 'string'
                    ? { snapshotVersion: detail.snapshotVersion }
                    : {})
                }));
              }
            }
          }
        );
      });

      const fallbackTimer = setInterval(() => {
        if (
          (typeof document === 'undefined' || document.visibilityState === 'visible') &&
          (!sseConnected || !hasLoadedOnce) &&
          !stopped
        ) {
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
  }, [sessionId, project, liveStream, emitActivityNotices, appendEvents]);

  return {
    snapshot,
    setSnapshot,
    stream,
    activity,
    generation,
    hasOlder,
    loadingOlder,
    loadOlder,
    reloadFullSnapshot
  };
}
