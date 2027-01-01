import { admin, all, canOperate, db, get, redact, type Row } from './store.js';

export type SessionQuery = { projectId?: string; offset?: number; limit?: number };
function page(query: SessionQuery) {
 const offset = Number.isSafeInteger(query.offset) ? Math.max(0, query.offset!) : 0;
 const limit = Math.max(1, Math.min(50, Math.trunc(Number(query.limit) || 20)));
 return { offset, limit };
}

function visible(user: Row, s: Row) {
 if (user.disabled) return false;
 if (admin(user)) return true;
 return canOperate(user, s.projectId) && (s.authorId === user.id ||
  (!s.parentSessionId && ['observer', 'setup'].includes(s.conversationScope)));
}

// Count only durable messages, never partial deltas, thinking, or raw tool output.
function summary(s: Row, turns: Row[]) {
 const counts = db.query(`SELECT count(*) FILTER (WHERE type IN ('user','result')) AS messageCount,
  count(*) FILTER (WHERE type='compaction') AS compactionCount,
  count(*) FILTER (WHERE type='tool') AS toolCallCount FROM events WHERE job=?`).get(s.id) as any;
 return {
  id: s.id, projectId: s.projectId, scope: s.conversationScope ?? 'project', scopeId: s.scopeId,
  authorId: s.authorId, title: redact(s.title || '').slice(0, 200), status: s.status,
  created: s.created, updated: s.updated, turnCount: turns.filter(t => t.sessionId === s.id).length, ...counts
 };
}

export function listSessions(user: Row, query: SessionQuery = {}) {
 const { offset, limit } = page(query);
 const sessions = all('workspaceSessions').filter(s => (!query.projectId || s.projectId === query.projectId) && visible(user, s))
  .sort((a,b) => b.updated.localeCompare(a.updated) || a.id.localeCompare(b.id));
 const turns = all('workspaceTurns');
 return redact({ offset, limit, total: sessions.length, hasMore: offset + limit < sessions.length,
  sessions: sessions.slice(offset, offset + limit).map(s => summary(s, turns)) });
}

export function inspectSession(user: Row, query: SessionQuery & { sessionId: string }) {
 const s = get('workspaceSessions', query.sessionId);
 if (!s || !visible(user, s) || (query.projectId && query.projectId !== s.projectId)) throw Error('Session not found');
 const { offset, limit } = page(query);
 // Paginate the combined timeline in SQLite; don't load full tool arguments,
 // results, attachment payloads or the provider's private session file.
 const rows = db.query(`SELECT seq, created, type, json_extract(data,'$.turnId') AS turnId,
  CASE WHEN type IN ('user','result') THEN json_extract(data,'$.text') ELSE json_extract(data,'$.name') END AS value,
  json_extract(data,'$.toolCallId') AS toolCallId, json_extract(data,'$.durationMs') AS durationMs,
  json_extract(data,'$.isError') AS isError FROM events
  WHERE job=? AND type IN ('user','result','tool','tool_result') ORDER BY seq LIMIT ? OFFSET ?`)
  .all(s.id, limit + 1, offset) as any[];
 const messages = rows.slice(0, limit).map(({seq, created, type, turnId, value, toolCallId, durationMs, isError}) => {
  const text = redact(String(value ?? ''));
  const base = { seq, created, type, turnId: redact(turnId)?.slice(0,128) };
  return type === 'user' || type === 'result'
   ? { ...base, role: type === 'user' ? 'user' : 'assistant', text: text.slice(0, 2000), truncated: text.length > 2000 }
   : { ...base, name: text.slice(0, 128), toolCallId: redact(toolCallId)?.slice(0,128), durationMs, isError: Boolean(isError) };
 });
 return redact({ session: summary(s, all('workspaceTurns')), offset, limit, hasMore: rows.length > limit, messages });
}
