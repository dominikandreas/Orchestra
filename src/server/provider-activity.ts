import { all, eventsByType, get, put } from './store.js';
import type { ProviderUsageActivity } from '../shared/provider-usage.js';

const count = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
function tokens(usage: any) {
  return count(usage?.totalTokens) || count(usage?.input) + count(usage?.output) + count(usage?.cacheRead) + count(usage?.cacheWrite);
}

// Keep totals across event compaction. A fallback job can use several connections.
export function recordActivity(kind: 'jobs' | 'workspaceTurns', id: string, connectionId: string, usage: any) {
  const row = get(kind, id);
  if (!row || !connectionId) return;
  const totals = row.tokensByConnection ?? {};
  const t = row.telemetry ?? {};
  const telemetry = {
    ...t, turnCount: (t.turnCount ?? 0) + 1,
    inputTokens: (t.inputTokens ?? 0) + count(usage?.input),
    outputTokens: (t.outputTokens ?? 0) + count(usage?.output),
    cacheReadTokens: (t.cacheReadTokens ?? 0) + count(usage?.cacheRead),
    cacheWriteTokens: (t.cacheWriteTokens ?? 0) + count(usage?.cacheWrite),
    totalTokens: (t.totalTokens ?? 0) + tokens(usage)
  };
  if (!usage) return void put(kind, { id, telemetry });
  put(kind, { id, telemetry, tokensByConnection: { ...totals, [connectionId]: (totals[connectionId] ?? 0) + tokens(usage) } });
}

export function recordToolCall(kind: 'jobs' | 'workspaceTurns', id: string) {
  const row = get(kind, id);
  if (row) put(kind, { id, telemetry: { ...row.telemetry, toolCallCount: (row.telemetry?.toolCallCount ?? 0) + 1 } });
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
