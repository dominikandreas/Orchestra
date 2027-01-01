import type { Row } from './store.js';

// Derive lifecycle fields on status writes, including cancellation, blocked
// dispatch and restart recovery outside the normal executor completion paths.
export function lifecycleTelemetry(row: Row, old?: Row) {
 const elapsed = (end: string, start: string) => Math.max(0, Date.parse(end) - Date.parse(start) || 0);
 const t = row.telemetry;
 const running = row.status === 'running';
 const ended = !running && row.status !== 'queued';
 return {
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0,
  turnCount: 0, toolCallCount: 0, ...t,
  queueWaitMs: row.started ? elapsed(row.started, row.created) : t?.queueWaitMs ?? 0,
  durationMs: ended && row.started
   ? (old && old.status === row.status && t ? t.durationMs : elapsed(row.finished || row.updated, row.started)) : ended ? t?.durationMs ?? 0 : 0,
  fallbackHops: Math.max(t?.fallbackHops ?? 0, row.fallbackAttempts?.length ?? 0),
  provider: row.provider ?? t?.provider ?? null, model: row.model ?? t?.model ?? null
 };
}
