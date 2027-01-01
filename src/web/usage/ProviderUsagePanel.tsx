import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { ConnectionUsageSnapshot } from '../../shared/provider-usage';
import { api } from '../lib';
import { ProviderUsageCard } from './ProviderUsageCard';

interface Scope { connectionId?: string; projectId?: string }

export function ProviderUsagePanel(scope: Scope) {
  return <UsageList key={JSON.stringify([scope.projectId, scope.connectionId])} {...scope} />;
}

function UsageList({ connectionId, projectId }: Scope) {
  const [items, setItems] = useState<ConnectionUsageSnapshot[]>([]);
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const sequence = useRef(0);
  const load = useCallback(async (refresh = false, single?: string) => {
    const request = ++sequence.current;
    setBusy(true);
    setFailed(false);
    const query = new URLSearchParams();
    if (projectId) query.set('projectId', projectId);
    const selected = single ?? connectionId;
    if (selected) query.set('connectionId', selected);
    if (refresh) query.set('refresh', '1');
    try {
      const result: ConnectionUsageSnapshot[] = await api('/connections/usage' + (query.size ? `?${query}` : ''));
      if (sequence.current === request) setItems(prev => single ? prev.flatMap(s => s.connectionId === single ? result : [s]) : result);
    } catch {
      if (sequence.current === request) setFailed(true);
    } finally {
      if (sequence.current === request) setBusy(false);
    }
  }, [connectionId, projectId]);
  useEffect(() => {
    void load();
  }, [load]);
  return <section className="usage-panel">
    {!connectionId && <div className="usage-row"><h2>Plan usage</h2>
      <a className="usage-end" href="/settings?tab=connections">Connections</a>
      <button type="button" className="btn" disabled={busy} onClick={() => void load(true)}>↻ Refresh all</button>
    </div>}
    {failed && <div role="alert">Unable to load usage. <button type="button" onClick={() => void load(true)}>Retry</button></div>}
    {!failed && !items.length && <small>{busy ? 'Loading usage…' : connectionId ? 'Connection unavailable.' : 'Connect Agy CLI, OpenAI or OpenAI Codex to see usage.'}</small>}
    {items.map(snapshot => <ProviderUsageCard key={snapshot.connectionId} snapshot={snapshot} compact={!!connectionId}
      busy={busy} onRefresh={() => void load(true, snapshot.connectionId)} />)}
  </section>;
}
