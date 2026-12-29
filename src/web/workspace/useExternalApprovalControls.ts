import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { onInvalidate, type Item } from '../lib';
import type { WorkspaceSessionSnapshot } from './types';

export function useExternalApprovalControls({
  api, isAdmin, liveStream, sessionId, snapshot, setSnapshot, setBusy, setError
}: {
  api: (path: string, method?: string, data?: any) => Promise<any>;
  isAdmin: boolean;
  liveStream: boolean;
  sessionId: string | null;
  snapshot: WorkspaceSessionSnapshot | null;
  setSnapshot: Dispatch<SetStateAction<WorkspaceSessionSnapshot | null>>;
  setBusy: (busy: boolean) => void;
  setError: (message: string) => void;
}) {
  const [globalPending, setGlobalPending] = useState<Item[]>([]);
  const [decidingExternalId, setDecidingExternalId] = useState<string | null>(null);
  const generation = useRef<symbol | null>(null);
  const refresh = useCallback((includeSession: boolean) => {
    const epoch = Symbol();
    generation.current = epoch;
    const load = async (query: string, apply: (rows: Item[]) => void) => {
      try {
        const result = await api(`/external-operations?${query}&limit=50`);
        if (epoch === generation.current && Array.isArray(result?.operations)) apply(result.operations);
      } catch { /* Optional background refresh; keep the last snapshot. */ }
    };
    if (isAdmin) void load('status=awaiting_approval', setGlobalPending);
    // Session SSE updates are synchronous and don't carry git enrichment.
    if (includeSession && sessionId) {
      void load(`workspaceSessionId=${encodeURIComponent(sessionId)}`, (externalOperations) => {
        setSnapshot(prev => prev?.session.id === sessionId ? { ...prev, externalOperations } : prev);
      });
    }
  }, [api, isAdmin, sessionId, setSnapshot]);

  useEffect(() => {
    if (!isAdmin) setGlobalPending([]);
    refresh(false);
    const unsubscribe = liveStream && onInvalidate(
      ['externalOperations', 'externalDeployments', 'externalConnections'], () => refresh(true)
    );
    return () => {
      generation.current = null;
      if (unsubscribe) unsubscribe();
    };
  }, [isAdmin, liveStream, refresh]);

  const pendingExternalApprovals = useMemo(() => {
    if (!isAdmin) return [];
    const byId = new Map<string, Item>();
    for (const op of [...globalPending, ...(snapshot?.externalOperations || [])]) byId.set(op.id, op);
    return [...byId.values()].filter(op => op.status === 'awaiting_approval')
      .sort((a, b) => String(b.created).localeCompare(String(a.created)));
  }, [globalPending, snapshot?.externalOperations, isAdmin]);

  const decide = async (op: Item, action: 'approve' | 'reject' | 'refresh', body: Item) => {
    if (!isAdmin || decidingExternalId) return;
    setDecidingExternalId(op.id);
    setBusy(true);
    setError('');
    try {
      const result = await api(`/external-operations/${encodeURIComponent(op.id)}/${action}`, 'POST', body);
      const update = (rows: Item[]) => rows.map(row => {
        if (row.id !== op.id) return row;
        return action === 'refresh'
          ? { ...row, status: 'rejected', staleReason: 'superseded', supersededByOperationId: result.id }
          : { ...row, status: result.status, staleReason: null, stale: false };
      });
      setSnapshot(prev => prev ? { ...prev, externalOperations: update(prev.externalOperations || []) } : prev);
      setGlobalPending(prev => prev.filter(row => row.id !== op.id));
      refresh(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setDecidingExternalId(null);
      setBusy(false);
    }
  };
  return {
    pendingExternalApprovals, decidingExternalId,
    handleApproveExternal: (op: Item) => decide(op, 'approve', { digest: op.digest, revision: op.revision }),
    handleRejectExternal: (op: Item, reason?: string) => decide(op, 'reject', { reason }),
    handleRefreshExternal: (op: Item) => decide(op, 'refresh', {})
  };
}
