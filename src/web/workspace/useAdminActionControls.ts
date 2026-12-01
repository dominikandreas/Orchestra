import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { onInvalidate, type Item } from '../lib';
import { startRestartWatch } from './restart-watch';
import type { WorkspaceSessionSnapshot } from './types';

type Params = {
  api: (path: string, method?: string, data?: any) => Promise<any>;
  isAdmin: boolean;
  liveStream: boolean;
  sessionId: string | null;
  workspaceActions?: Record<string, any>[];
  snapshotActions?: Record<string, any>[];
  setSnapshot: Dispatch<SetStateAction<WorkspaceSessionSnapshot | null>>;
  setBusy: (busy: boolean) => void;
  setError: (error: string) => void;
  reloadFullSnapshot: () => Promise<void>;
  runAction: (fn: () => Promise<void>) => Promise<void>;
};

/** Manage admin pending approvals polling/deduplication, action decisions, logs, and restart watch. */
export function useAdminActionControls({
  api,
  isAdmin,
  liveStream,
  sessionId,
  workspaceActions,
  snapshotActions,
  setSnapshot,
  setBusy,
  setError,
  reloadFullSnapshot,
  runAction
}: Params) {
  const [globalPendingActions, setGlobalPendingActions] = useState<Item[]>([]);
  const [decidingActionId, setDecidingActionId] = useState<string | null>(null);
  const [actionLogs, setActionLogs] = useState<Record<string, { loading?: boolean; log?: string; error?: string }>>({});
  const [restartNotice, setRestartNotice] = useState<string | null>(null);
  const stopRestartWatchRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      stopRestartWatchRef.current?.();
      stopRestartWatchRef.current = null;
    };
  }, []);

  const refreshGlobalPending = useCallback(async () => {
    if (!isAdmin) {
      setGlobalPendingActions([]);
      return;
    }
    try {
      const res = await api('/workspace/actions?status=awaiting_approval&limit=50');
      if (Array.isArray(res?.actions)) {
        setGlobalPendingActions(res.actions);
      }
    } catch {}
  }, [api, isAdmin]);

  useEffect(() => {
    if (!isAdmin) {
      setGlobalPendingActions([]);
      return;
    }
    void refreshGlobalPending();
    if (!liveStream) return;
    return onInvalidate(['adminActions', 'releases'], () => {
      void refreshGlobalPending();
    });
  }, [isAdmin, liveStream, refreshGlobalPending]);

  const pendingAdminApprovals = useMemo(() => {
    if (!isAdmin) return [];
    const byId = new Map<string, Item>();
    for (const a of globalPendingActions) {
      if (a.status === 'awaiting_approval') byId.set(a.id, a);
    }
    for (const a of workspaceActions || []) {
      if (a.status === 'awaiting_approval') byId.set(a.id, a);
      else byId.delete(a.id);
    }
    for (const a of snapshotActions || []) {
      if (a.status === 'awaiting_approval') byId.set(a.id, a);
      else byId.delete(a.id);
    }
    return [...byId.values()].sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')));
  }, [isAdmin, globalPendingActions, workspaceActions, snapshotActions]);

  const handleDecideAdminAction = async (actionId: string, decision: 'approve' | 'reject') => {
    const target =
      snapshotActions?.find((a) => a.id === actionId) ||
      globalPendingActions.find((a) => a.id === actionId) ||
      workspaceActions?.find((a) => a.id === actionId);
    const kind = target?.action?.kind || target?.kind;
    const isRestartKind = decision === 'approve' && (kind === 'deploy' || kind === 'rollback');

    setDecidingActionId(actionId);
    setBusy(true);
    setError('');
    try {
      const result = await api(`/workspace/actions/${encodeURIComponent(actionId)}/decision`, 'POST', { decision });
      if (result?.id) {
        setSnapshot((prev) =>
          prev
            ? {
                ...prev,
                actions: (prev.actions || []).map((a) => (a.id === result.id ? { ...a, ...result } : a))
              }
            : prev
        );
        setGlobalPendingActions((prev) =>
          prev
            .map((a) => (a.id === result.id ? { ...a, ...result } : a))
            .filter((a) => a.status === 'awaiting_approval')
        );
      }
      if (isRestartKind && result?.status !== 'failed' && result?.status !== 'rejected') {
        setRestartNotice(
          kind === 'deploy'
            ? 'Deployment approved — activating the tested release and restarting Orchestra. This view will reload once the new build responds.'
            : 'Rollback approved — reverting active release and restarting Orchestra. This view will reload once the service responds.'
        );
        stopRestartWatchRef.current?.();
        stopRestartWatchRef.current = startRestartWatch(() => setRestartNotice(null));
      }
      void refreshGlobalPending();
      if (sessionId) void reloadFullSnapshot().catch(() => {});
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setDecidingActionId(null);
      setBusy(false);
    }
  };

  const handleDeleteAdminAction = async (actionId: string) => {
    await runAction(async () => {
      await api(`/workspace/actions/${encodeURIComponent(actionId)}`, 'DELETE');
      setSnapshot((prev) =>
        prev ? { ...prev, actions: (prev.actions || []).filter((a) => a.id !== actionId) } : prev
      );
      setGlobalPendingActions((prev) => prev.filter((a) => a.id !== actionId));
    });
  };

  const handleLoadActionLog = async (actionId: string) => {
    setActionLogs((prev) => ({ ...prev, [actionId]: { ...prev[actionId], loading: true, error: '' } }));
    try {
      const res = await api(`/workspace/actions/${encodeURIComponent(actionId)}/log`);
      setActionLogs((prev) => ({
        ...prev,
        [actionId]: { loading: false, log: res?.log || '', error: res?.error || '' }
      }));
    } catch (e) {
      setActionLogs((prev) => ({
        ...prev,
        [actionId]: { loading: false, error: (e as Error).message || 'Could not load log' }
      }));
    }
  };

  const dismissRestartNotice = useCallback(() => {
    stopRestartWatchRef.current?.();
    stopRestartWatchRef.current = null;
    setRestartNotice(null);
  }, []);

  return {
    decidingActionId,
    actionLogs,
    restartNotice,
    dismissRestartNotice,
    pendingAdminApprovals,
    handleDecideAdminAction,
    handleDeleteAdminAction,
    handleLoadActionLog
  };
}
