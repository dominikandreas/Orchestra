import { assertWritable, eventBus } from './runtime.js';
import { insertEventStmt, selectEventsStmt, selectEventsPageStmt, selectTailEventsPageStmt, selectBeforeEventsPageStmt,
  selectLatestEventCreatedStmt, selectAllEventsStmt, selectEventsByTypeStmt,
  maxEventSeqStmt, copyEventsStmt, deleteEventsForJobStmt, countEventsStmt, cachedSearchStmt } from './statements.js';
import { txDepth, pendingEvents } from './commit.js';
import { redact } from './redact.js';

// Watermark for events-table writes. Event inserts do not advance the record
// revision, so consumers that memoize on storeRevision() must also key on this
// (e.g. evaluateTargets, whose subagent summaries read allEvents). Only the
// owner process writes events (workers fail closed via assertWritable), and
// commits by other connections bump data_version, which storeRevision() picks
// up; a local counter is therefore exact.
let eventsWatermark = 0;
export function eventsRevision(): number { return eventsWatermark; }
/** Bump the events watermark after a write that bypasses event()/copyEvents()/deleteEventsForJob()
 *  (raw SQL in maintenance compaction / transcript trimming / fork copy), so revision-keyed
 *  memo caches see the change. */
export function noteEventsChange(): void { eventsWatermark++; }

interface CoalescedDeltaBuffer {
 job: string;
 type: 'text' | 'thinking';
 turnId?: string;
 agentName?: string;
 text: string;
 timer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_COALESCE_FLUSH_MS = 40;
const MAX_COALESCE_CHARS = 16384;
const coalescedBuffers = new Map<string, CoalescedDeltaBuffer>();

function writeDurableEvent(job: string, type: string, data: any) {
 assertWritable('event');
 const now = new Date().toISOString();
 const redacted = redact(data);
 const info = insertEventStmt.run(job, type, JSON.stringify(redacted), now);
 const seq = Number(info.lastInsertRowid);
 eventsWatermark = Math.max(eventsWatermark, seq);
 const notification = { channel: `event:${job}`, value: { seq, job, type, data: redacted, created: now } };
 if (txDepth > 0) pendingEvents.push(notification);
 else eventBus.emit(notification.channel, notification.value);
}

export function flushEvents(job?: string): void {
 if (job !== undefined) {
  const buf = coalescedBuffers.get(job);
  if (!buf) return;
  if (buf.timer) clearTimeout(buf.timer);
  coalescedBuffers.delete(job);
  if (buf.text.length > 0) {
   writeDurableEvent(buf.job, buf.type, {
    ...(buf.turnId !== undefined ? { turnId: buf.turnId } : {}),
    ...(buf.agentName !== undefined ? { agentName: buf.agentName } : {}),
    text: buf.text
   });
  }
  return;
 }
 for (const key of [...coalescedBuffers.keys()]) {
  flushEvents(key);
 }
}

function discardCoalescedEvents(job: string): void {
 const buf = coalescedBuffers.get(job);
 if (!buf) return;
 if (buf.timer) clearTimeout(buf.timer);
 coalescedBuffers.delete(job);
}

export function coalescedEvent(
 job: string,
 type: 'text' | 'thinking',
 data: { turnId?: string; agentName?: string; text?: string },
 flushMs = DEFAULT_COALESCE_FLUSH_MS
): void {
 assertWritable('event');
 const chunk = String(data.text || '');
 if (!chunk) return;
 const existing = coalescedBuffers.get(job);
 if (
  existing &&
  existing.type === type &&
  existing.turnId === data.turnId &&
  existing.agentName === data.agentName
 ) {
  existing.text += chunk;
  if (existing.text.length >= MAX_COALESCE_CHARS) {
   flushEvents(job);
  }
  return;
 }
 if (existing) flushEvents(job);
 const buf: CoalescedDeltaBuffer = {
  job,
  type,
  turnId: data.turnId,
  agentName: data.agentName,
  text: chunk
 };
 coalescedBuffers.set(job, buf);
 if (buf.text.length >= MAX_COALESCE_CHARS || flushMs <= 0) {
  flushEvents(job);
  return;
 }
 buf.timer = setTimeout(() => {
  try {
   flushEvents(job);
  } catch (err) {
   discardCoalescedEvents(job);
   console.error(`[store/events] Failed to flush coalesced ${type} events for job ${job}:`, err);
  }
 }, flushMs);
 buf.timer.unref?.();
}

export function event(job: string, type: string, data: any) {
 assertWritable('event');
 if (coalescedBuffers.has(job)) flushEvents(job);
 writeDurableEvent(job, type, data);
}

export function events(job: string, after = 0) {
 return (selectEventsStmt.all(job, after) as any[]).map((r) => ({ ...r, data: JSON.parse(r.data) }));
}

export interface EventsPageResult {
 events: any[];
 next: number;
 hasMore: boolean;
 before: number;
 hasOlder: boolean;
}

export function eventsPage(
 job: string,
 options: { after?: number; before?: number; tail?: boolean; limit?: number } = {}
): EventsPageResult {
 const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 500)));
 if (options.tail) {
  const rows = selectTailEventsPageStmt.all(job, limit + 1) as any[];
  const hasOlder = rows.length > limit;
  const sliced = (hasOlder ? rows.slice(0, limit) : rows).reverse();
  const parsed = sliced.map((r) => ({ ...r, data: JSON.parse(r.data) }));
  return {
   events: parsed,
   next: parsed.at(-1)?.seq || 0,
   hasMore: false,
   before: parsed[0]?.seq || 0,
   hasOlder
  };
 }
 if (options.before !== undefined) {
  const rows = selectBeforeEventsPageStmt.all(job, options.before, limit + 1) as any[];
  const hasOlder = rows.length > limit;
  const sliced = (hasOlder ? rows.slice(0, limit) : rows).reverse();
  const parsed = sliced.map((r) => ({ ...r, data: JSON.parse(r.data) }));
  return {
   events: parsed,
   next: parsed.at(-1)?.seq || 0,
   hasMore: false,
   before: parsed[0]?.seq || 0,
   hasOlder
  };
 }
 const after = options.after ?? 0;
 const rows = selectEventsPageStmt.all(job, after, limit + 1) as any[];
 const hasMore = rows.length > limit;
 const sliced = hasMore ? rows.slice(0, limit) : rows;
 const parsed = sliced.map((r) => ({ ...r, data: JSON.parse(r.data) }));
 return {
  events: parsed,
  next: parsed.at(-1)?.seq || after,
  hasMore,
  before: parsed[0]?.seq || 0,
  hasOlder: false
 };
}

export function latestEventTimestamp(job: string): string | null {
 const row = selectLatestEventCreatedStmt.get(job) as { lastCreated?: string | null } | undefined;
 return row?.lastCreated || null;
}

export function allEvents(job: string, after = 0) {
 return (selectAllEventsStmt.all(job, after) as any[]).map((r) => ({ ...r, data: JSON.parse(r.data) }));
}

export function eventsByType(job: string, type: string, after = 0) {
 return (selectEventsByTypeStmt.all(job, type, after) as any[]).map((r) => ({ ...r, data: JSON.parse(r.data) }));
}

export async function waitForStoreCondition<T>(options: {
 kinds: readonly string[];
 check: () => T | false | null | undefined;
 timeoutMs?: number;
 fallbackIntervalMs?: number;
 signal?: AbortSignal;
}): Promise<T | undefined> {
 const initial = options.check();
 if (initial) return initial;
 if (options.signal?.aborted) return undefined;
 if (options.timeoutMs !== undefined && options.timeoutMs <= 0) return undefined;
 const kindsSet = new Set(options.kinds);
 return new Promise<T | undefined>((resolve, reject) => {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  const cleanup = () => {
   eventBus.off('change', onChange);
   options.signal?.removeEventListener('abort', onAbort);
   if (timer) clearTimeout(timer);
   if (interval) clearInterval(interval);
  };
  const finish = (val: T | undefined) => {
   if (settled) return;
   settled = true;
   cleanup();
   resolve(val);
  };
  const fail = (err: unknown) => {
   if (settled) return;
   settled = true;
   cleanup();
   reject(err);
  };
  const evaluate = () => {
   if (settled) return;
   try {
    if (options.signal?.aborted) {
     finish(undefined);
     return;
    }
    const result = options.check();
    if (result) finish(result);
   } catch (err) {
    fail(err);
   }
  };
  const onChange = (ev: any) => {
   if (ev && kindsSet.has(ev.kind)) evaluate();
  };
  const onAbort = () => finish(undefined);
  eventBus.on('change', onChange);
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.timeoutMs !== undefined) {
   timer = setTimeout(() => finish(undefined), options.timeoutMs);
   timer.unref?.();
  }
  const fb = options.fallbackIntervalMs ?? 2000;
  if (fb > 0) {
   interval = setInterval(evaluate, fb);
   interval.unref?.();
  }
 });
}

export function maxEventSeq(job: string): number {
 const row = maxEventSeqStmt.get(job) as any;
 return Number(row?.maxSeq || 0);
}

export function copyEvents(fromJob: string, toJob: string) {
 assertWritable('copyEvents');
 flushEvents(fromJob);
 copyEventsStmt.run(toJob, fromJob);
 eventsWatermark++;
}

export function deleteEventsForJob(jobId: string): number {
 assertWritable('deleteEventsForJob');
 if (!jobId) return 0;
 discardCoalescedEvents(jobId);
 const info = deleteEventsForJobStmt.run(jobId);
 eventsWatermark++;
 return Number(info.changes || 0);
}

export function countEvents(): number {
 const row = countEventsStmt.get() as any;
 return Number(row?.cnt || 0);
}

// Match against the JSON-encoded form so quotes and newlines in the query line up with stored text.
export function searchEvents(q: string, types: string[], limit = 2000, jobs?: string[]) {
 if (jobs && jobs.length === 0) return [];
 const pattern = '%' + JSON.stringify(q).slice(1, -1).replace(/[\\%_]/g, (m) => '\\' + m) + '%';
 const typeSql = types.map(() => '?').join(',');
 if (jobs && jobs.length > 0) {
  // Batch large IN lists safely under SQLite's bind parameter limit without starving later chunks.
  const out: any[] = [];
  const chunkSize = 400;
  for (let i = 0; i < jobs.length; i += chunkSize) {
   const slice = jobs.slice(i, i + chunkSize);
   const sql = `SELECT seq,job,type,data FROM events WHERE job IN (${slice.map(() => '?').join(',')}) AND type IN (${typeSql}) AND data LIKE ? ESCAPE '\\' ORDER BY seq DESC LIMIT ?`;
   const rows = cachedSearchStmt(sql).all(...slice, ...types, pattern, limit) as any[];
   for (const r of rows) out.push({ ...r, data: JSON.parse(r.data) });
  }
  out.sort((a, b) => b.seq - a.seq);
  return out.slice(0, limit);
 }
 const sql = `SELECT seq,job,type,data FROM events WHERE type IN (${typeSql}) AND data LIKE ? ESCAPE '\\' ORDER BY seq DESC LIMIT ?`;
 return (cachedSearchStmt(sql).all(...types, pattern, limit) as any[]).map((r) => ({ ...r, data: JSON.parse(r.data) }));
}
