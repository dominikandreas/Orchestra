import { all, db, redact, type Row } from './store.js';

export type MetricsQuery = { since?: string; until?: string; projectId?: string; repoId?: string; limit?: number };
function stats(values: number[]) {
 const sorted = values.filter(Number.isFinite).sort((a,b) => a-b);
 const total = sorted.reduce((sum,n) => sum+n, 0);
 return { count: sorted.length, total, average: total / (sorted.length || 1), max: sorted.at(-1) ?? 0,
  p95: sorted[Math.ceil(sorted.length * .95)-1] ?? 0 };
}
function counts(values: string[]) {
 const frequencies = new Map<string, number>();
 for (const value of values) {
  const key = String(value || 'unknown').slice(0,300);
  frequencies.set(key, (frequencies.get(key) ?? 0) + 1);
 }
 return [...frequencies].sort((a,b) => b[1]-a[1]);
}
function workload(rows: Row[]) {
 const metric = (key: string) => stats(rows.map(r => r.telemetry?.[key] ?? r[key]));
 return { count: rows.length, byStatus: Object.fromEntries(counts(rows.map(r => r.status))),
  byProvider: Object.fromEntries(counts(rows.map(r => r.telemetry?.provider ?? r.provider)).slice(0,50)),
  byModel: Object.fromEntries(counts(rows.map(r => r.telemetry?.model ?? r.model)).slice(0,50)),
  durationMs: metric('durationMs'), queueWaitMs: metric('queueWaitMs'), totalTokens: metric('totalTokens'),
  inputTokens: metric('inputTokens'), outputTokens: metric('outputTokens'), cacheReadTokens: metric('cacheReadTokens'),
  cacheWriteTokens: metric('cacheWriteTokens'), fallbackHops: metric('fallbackHops'),
  turnCount: metric('turnCount'), toolCallCount: metric('toolCallCount') };
}

// Caller supplies the authorized project (or no project for global admins).
export function observerMetrics(query: MetricsQuery = {}) {
 const until = query.until === undefined ? Date.now() : Date.parse(query.until);
 const since = query.since === undefined ? until - 7 * 86400000 : Date.parse(query.since);
 if (!(since <= until)) throw Error('Invalid metrics window');
 const limit = Math.max(1, Math.min(50, Math.trunc(Number(query.limit) || 10)));
 const inWindow = (timestamp: string) => {
  const time = Date.parse(timestamp);
  return since <= time && time <= until;
 };
 const repos = new Map(all('repos').map(r => [r.id, r.projectId]));
 const allChanges = new Map(all('changes').map(c => [c.id, c]));
 const scoped = (r: Row) => {
  const repoId = r.repoId ?? allChanges.get(r.changeId)?.repoId;
  return (!query.repoId || query.repoId === repoId) && (!query.projectId ||
   ((r.projectId ?? repos.get(repoId)) === query.projectId && (!repos.has(repoId) || repos.get(repoId) === query.projectId)));
 };
 const rows = (kind: string) => all(kind).filter(r => scoped(r) && inWindow(r.startedAt ?? r.started ?? r.created));
 const jobs = rows('jobs'), checks = rows('checks'), pipelines = rows('changePipelines'), conflicts = rows('changeConflicts');
 const changes = [...allChanges.values()].filter(c => scoped(c) && inWindow(c.created));
 const iterations = new Map(counts(jobs.filter(j => j.changeId).map(j => j.changeId)));
 const activity = pipelines.map(p => ({ changeId:p.changeId, pipelineId:p.id, iterations:p.stageCount ?? p.evidence?.length ?? 0, repairCycles:p.repairCycles ?? 0 }));
 const trend = new Map<string, Row[]>();
 for (const check of checks) {
  const day = new Date(check.startedAt ?? check.created).toISOString().slice(0,10);
  if (!trend.has(day)) trend.set(day, []);
  trend.get(day)!.push(check);
 }
 const checkStats = (list: Row[]) => ({ count: list.length, byStatus: Object.fromEntries(counts(list.map(c => c.status))),
  durationMs: stats(list.map(c => c.durationMs)) });
 const slow = (key: string) => checks.flatMap(c => (c.testSummary?.[key] ?? []).map((item: any) => ({...item,checkId:c.id})))
  .sort((a,b) => b.durationMs-a.durationMs).slice(0, limit);
 const frequent = (names: string[]) => counts(names).slice(0,limit).map(([name,count]) => ({name,count}));
 const scopes = new Map(all('workspaceScopes').map(s => [s.id,s.repoId]));
 const sessions = all('workspaceSessions').filter(s => scoped({...s, repoId:s.repoId ?? scopes.get(s.scopeId)}));
 const ids = new Set(sessions.map(s => s.id));
 const turns = all('workspaceTurns').filter(t => ids.has(t.sessionId) && inWindow(t.started ?? t.created));
 const start = new Date(since).toISOString(), end = new Date(until).toISOString();
 const compactions = db.query(`SELECT count(*) AS n FROM events WHERE job=? AND type='compaction' AND created BETWEEN ? AND ?`);
 const compactionCount = sessions.reduce((n,s) => n + (compactions.get(s.id,start,end) as {n:number}).n,0);
 return redact({ since:start, until:end, limit,
  changes: { count:changes.length, byStatus:Object.fromEntries(counts(changes.map(c => c.status))),
   iterationOutliers: [...iterations].slice(0,limit).map(([changeId,iterations]) => ({changeId,iterations})),
   filesChanged:stats(changes.map(c => c.diffStats?.filesChanged)), insertions:stats(changes.map(c => c.diffStats?.insertions)),
   deletions:stats(changes.map(c => c.diffStats?.deletions)), hotFiles:frequent(changes.flatMap(c => c.diffStats?.touchedFiles ?? [])) },
  pipelines: { count:activity.length, iterationOutliers:[...activity].sort((a,b) => b.iterations-a.iterations).slice(0,limit),
   repairCycleOutliers:activity.sort((a,b) => b.repairCycles-a.repairCycles).slice(0,limit) },
  jobs: { ...workload(jobs), byBlockReason:Object.fromEntries(counts(jobs.filter(j => j.status === 'blocked')
   .map(j => j.workerRoute?.reason ?? j.blockReason ?? j.error)).slice(0,limit)) },
  checks: { ...checkStats(checks), trend:[...trend].sort(([a],[b]) => a.localeCompare(b)).slice(-90).map(([day,list]) => ({day,...checkStats(list)})),
   slowestTests:slow('slowestTests'), slowestFiles:slow('slowestFiles'),
   frequentFailures:frequent(checks.flatMap(c => (c.testSummary?.failedTests ?? []).map((t:any) => [t.file,t.name].filter(Boolean).join(': ')))) },
  conflicts: { count:conflicts.length, hotFiles:frequent(conflicts.flatMap(c => c.files ?? [])) },
  sessions: { count:sessions.filter(s => inWindow(s.created)).length, turnCount:turns.length, compactionCount },
  workspaceTurns:workload(turns)
 });
}
