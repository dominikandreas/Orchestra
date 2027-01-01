import { all, eventsByType, get, put } from './store.js';
import type { ProviderUsageActivity } from '../shared/provider-usage.js';

function tokens(usage: any) {
  const count = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
  return count(usage?.totalTokens) || count(usage?.input) + count(usage?.output) + count(usage?.cacheRead) + count(usage?.cacheWrite);
}

// Keep totals across event compaction. A fallback job can use several connections.
export function recordActivity(kind: 'jobs' | 'workspaceTurns', id: string, connectionId: string, usage: unknown) {
  const row = get(kind, id);
  if (!row || !connectionId || !usage) return;
  const totals = row.tokensByConnection ?? {};
  put(kind, { id, tokensByConnection: { ...totals, [connectionId]: (totals[connectionId] ?? 0) + tokens(usage) } });
}

// Attribute the whole turn/job to its start, not the last metadata edit.
export function activity(connectionId: string, now: number): ProviderUsageActivity {
  const result = { window5hTokens: 0, window5hTurns: 0, window7dTokens: 0, window7dTurns: 0 };
  for (const kind of ['jobs', 'workspaceTurns']) {
    for (const row of all(kind)) {
      const age = now - Date.parse(row.started || row.created);
      if (!(age >= 0 && age <= 168 * 3600000) || row.status === 'queued' || (row.forkedFrom && !row.started)) continue;
      if (row.tokensByConnection ? !Object.hasOwn(row.tokensByConnection, connectionId) : row.connectionId !== connectionId) continue;
      const total = row.tokensByConnection?.[connectionId] ?? (kind === 'jobs'
        ? eventsByType(row.id, 'usage').reduce((n, e) => n + tokens(e.data?.usage), 0) : 0);
      result.window7dTurns++;
      result.window7dTokens += total;
      if (age <= 5 * 3600000) {
        result.window5hTurns++;
        result.window5hTokens += total;
      }
    }
  }
  return result;
}
