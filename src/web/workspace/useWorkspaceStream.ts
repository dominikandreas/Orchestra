import { useCallback, useEffect, useRef, useState } from 'react';
import { subscribeSse } from '../lib';
import type { WorkspaceEvent, WorkspaceSessionSnapshot } from './types';

interface UseWorkspaceStreamOptions {
  api: (path: string, method?: string, data?: any) => Promise<any>;
  project: string;
  sessionId: string | null;
  liveStream: boolean;
  onError: (msg: string) => void;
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

  const generation = useRef(0);
  const streamCursorRef = useRef<number>(0);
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

  // Full after=0 snapshot reload (crucial after turn edit, delete, or manual compaction)
  const reloadFullSnapshot = useCallback(async () => {
    if (!sessionId || !project) return;
    const epoch = generation.current;
    let cursor = 0;
    let more = true;
    const allEvents: WorkspaceEvent[] = [];
    let latestSnap: WorkspaceSessionSnapshot | null = null;
    while (more) {
      const next = (await apiRef.current(
        `/workspace/sessions/${encodeURIComponent(sessionId)}?after=${cursor}`
      )) as WorkspaceSessionSnapshot;
      if (epoch !== generation.current) return;
      latestSnap = next;
      const batch = next.events || [];
      allEvents.push(...batch);
      if (typeof next.next === 'number' && next.next > cursor) {
        cursor = next.next;
      }
      more = Boolean(next.hasMore);
      if (!batch.length) break;
    }
    if (latestSnap && epoch === generation.current) {
      streamCursorRef.current = cursor;
      setSnapshot(latestSnap);
      setStream(allEvents);
    }
  }, [sessionId, project]);

  useEffect(() => {
    const epoch = ++generation.current;
    streamCursorRef.current = 0;
    activityCount.current = 0;
    setActivity('');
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
          const next = (await apiRef.current(
            `/workspace/sessions/${encodeURIComponent(sessionId)}?after=${streamCursorRef.current}`
          )) as WorkspaceSessionSnapshot;
          if (stopped || epoch !== generation.current) return;
          if (next.session.projectId !== project) {
            stopped = true;
            onErrorRef.current(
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
          if (typeof next.next === 'number' && next.next > streamCursorRef.current) {
            streamCursorRef.current = next.next;
          }
          more = Boolean(next.hasMore);
          hasLoadedOnce = true;
          if (hadLoadError) {
            hadLoadError = false;
            onErrorRef.current('');
          }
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
          () => `/api/workspace/sessions/${encodeURIComponent(sessionId)}/stream?after=${streamCursorRef.current}`,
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
                if (detail.seq > streamCursorRef.current) streamCursorRef.current = detail.seq;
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
                  actions: Array.isArray(detail.actions) ? detail.actions : prev?.actions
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
  }, [sessionId, project, liveStream, emitActivityNotices]);

  return {
    snapshot,
    setSnapshot,
    stream,
    activity,
    generation,
    reloadFullSnapshot
  };
}
