import { db } from './runtime.js';

export const selectAllStmt = db.prepare('SELECT data FROM records WHERE kind=?');
export const selectOneStmt = db.prepare('SELECT data FROM records WHERE kind=? AND id=?');
export const upsertRecordStmt = db.prepare('INSERT OR REPLACE INTO records(kind,id,data) VALUES(?,?,?)');
export const deleteRecordStmt = db.prepare('DELETE FROM records WHERE kind=? AND id=?');
export const insertEventStmt = db.prepare('INSERT INTO events(job,type,data,created) VALUES(?,?,?,?)');
export const selectEventsStmt = db.prepare('SELECT * FROM events WHERE job=? AND seq>? ORDER BY seq LIMIT 500');
export const selectEventsPageStmt = db.prepare('SELECT * FROM events WHERE job=? AND seq>? ORDER BY seq LIMIT ?');
export const selectTailEventsPageStmt = db.prepare('SELECT * FROM events WHERE job=? ORDER BY seq DESC LIMIT ?');
export const selectBeforeEventsPageStmt = db.prepare('SELECT * FROM events WHERE job=? AND seq<? ORDER BY seq DESC LIMIT ?');
export const selectLatestEventCreatedStmt = db.prepare('SELECT MAX(created) AS lastCreated FROM events WHERE job=?');
export const selectAllEventsStmt = db.prepare('SELECT * FROM events WHERE job=? AND seq>? ORDER BY seq');
export const selectEventsByTypeStmt = db.prepare('SELECT * FROM events WHERE job=? AND type=? AND seq>? ORDER BY seq');
export const maxEventSeqStmt = db.prepare('SELECT COALESCE(MAX(seq),0) AS maxSeq FROM events WHERE job=?');
export const copyEventsStmt = db.prepare('INSERT INTO events(job,type,data,created) SELECT ?,type,data,created FROM events WHERE job=? ORDER BY seq');
export const deleteEventsForJobStmt = db.prepare('DELETE FROM events WHERE job=?');
export const countEventsStmt = db.prepare('SELECT COUNT(*) AS cnt FROM events');
export const searchStmtCache = new Map<string, ReturnType<typeof db.prepare>>();

export function cachedSearchStmt(sql: string) {
 let s = searchStmtCache.get(sql);
 if (!s) {
  if (searchStmtCache.size >= 128) searchStmtCache.clear();
  s = db.prepare(sql);
  searchStmtCache.set(sql, s);
 }
 return s;
}
