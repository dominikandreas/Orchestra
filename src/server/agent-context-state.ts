import { existsSync } from 'node:fs';
import { all, get, put, transaction, type Row } from './store.js';
import {
 summarizeAction,
 summarizeJob,
 summarizePlugin,
 summarizeResource,
 summarizeRelease
} from './protocol.js';
import {
 DEFAULT_RECORD_SLICE_LIMIT,
 previewText,
 sortActiveFirstNewest
} from './agent-context-formatting.js';


export function summarizeRecordForAgent(
 kind: 'action' | 'release' | 'plugin' | 'check',
 id: string,
 options: { offset?: number; limit?: number } = {}
) {
 const limit = Math.min(Math.max(200, Number(options.limit) || DEFAULT_RECORD_SLICE_LIMIT), 50_000);
 const sliceField = (raw: unknown, defaultTail = true) => {
  const text = typeof raw === 'string' ? raw : raw !== undefined ? JSON.stringify(raw) : '';
  const totalLength = text.length;
  const offset = options.offset !== undefined
   ? Math.max(0, options.offset)
   : (defaultTail && totalLength > limit ? totalLength - limit : 0);
  const textSlice = text.slice(offset, offset + limit);
  return {
   text: textSlice,
   offset,
   limit,
   totalLength,
   hasMoreBefore: offset > 0,
   hasMoreAfter: offset + textSlice.length < totalLength
  };
 };

 if (kind === 'action') {
  const a = get('adminActions', id);
  if (!a) throw Error('Action not found');
  const { log, result, ...rest } = a;
  const rawOutput = typeof result === 'string' && result ? result : (result !== undefined ? JSON.stringify(result) : log || '');
  return { ...rest, output: sliceField(rawOutput, true) };
 }
 if (kind === 'release') {
  const r = get('releases', id);
  if (!r) throw Error('Release not found');
  const { log, ...rest } = r;
  return { ...rest, log: sliceField(log || '', true) };
 }
 if (kind === 'plugin') {
  const p = get('adminPlugins', id);
  if (!p) throw Error('Plugin not found');
  const { content, ...rest } = p;
  return { ...rest, content: sliceField(content || '', false) };
 }
 const ck = get('checks', id);
 if (!ck) throw Error('Check not found');
 const { log, ...rest } = ck;
 return { ...rest, log: sliceField(log || '', true) };
}

function compactProjectRow(p: Row) {
 return {
  id: p.id,
  name: p.name,
  ...(p.description ? { description: previewText(p.description, 300) } : {}),
  created: p.created,
  updated: p.updated
 };
}

function compactRepoRow(r: Row) {
 return {
  id: r.id,
  projectId: r.projectId,
  name: r.name,
  base: r.base,
  status: r.status,
  autonomy: r.autonomy,
  requireReview: r.requireReview,
  ...(r.self ? { self: true } : {}),
  ...(r.diverged?.length ? { diverged: r.diverged } : {}),
  ...(r.error ? { error: r.error } : {}),
  ...(r.testCommand ? { testCommand: r.testCommand } : {}),
  ...(r.previewCommand ? { previewCommand: r.previewCommand } : {}),
  ...(r.connectionId ? { connectionId: r.connectionId } : {}),
  ...(r.model ? { model: r.model } : {}),
  ...(r.thinkingLevel ? { thinkingLevel: r.thinkingLevel } : {})
 };
}

function compactJobRow(j: Row) {
 const s = summarizeJob(j);
 return {
  ...s,
  ...(typeof j.result === 'string' && j.result ? { hasResult: true, resultLength: j.result.length } : {})
 };
}

function compactChangeRow(c: Row) {
 const desc = previewText(c.description, 300);
 return {
  id: c.id,
  repoId: c.repoId,
  projectId: c.projectId,
  title: c.title,
  ...(desc ? { description: desc, ...(c.description.length > 300 ? { descriptionTruncated: true } : {}) } : {}),
  source: c.source,
  target: c.target,
  sourceSha: c.sourceSha,
  targetSha: c.targetSha,
  status: c.status,
  ...(c.conflict !== undefined ? { conflict: c.conflict } : {}),
  authorId: c.authorId,
  created: c.created,
  updated: c.updated
 };
}

export function compactActionRow(a: Row) {
 const s = summarizeAction(a);
 const rawResult = typeof s.result === 'string' ? s.result : s.result !== undefined ? JSON.stringify(s.result) : '';
 if (rawResult.length > 300) {
  s.result = `${rawResult.slice(0, 300)}…`;
  s.resultTruncated = true;
  s.resultLength = rawResult.length;
 }
 return s;
}

const PIPELINE_ACTIONABLE_STATUSES = ['running', 'paused', 'blocked', 'ready'];
const PIPELINE_STATE_REASON_LIMIT = 300;

function compactPipelineRow(p: Row, includeProjectId: boolean) {
 const reason = typeof p.reason === 'string' && p.reason ? previewText(p.reason, PIPELINE_STATE_REASON_LIMIT) : '';
 return {
  id: p.id,
  changeId: p.changeId,
  ...(includeProjectId ? { projectId: p.projectId } : {}),
  status: p.status,
  stage: p.stage,
  mode: p.mode,
  stageCount: p.stageCount,
  repairCycles: p.repairCycles,
  currentJobId: p.currentJobId,
  ...(reason ? { reason, ...(p.reason.length > PIPELINE_STATE_REASON_LIMIT ? { reasonTruncated: true } : {}) } : {}),
  reviewPassed: p.reviewPassed,
  evidenceCount: Array.isArray(p.evidence) ? p.evidence.length : 0,
  updated: p.updated
 };
}

/**
 * Pipelines for compact state: by default only current work (running, or still attached to an
 * open change); includeClosed opts into history. Actionable statuses sort first, newest first.
 */
function selectStatePipelines(rows: Row[], options: { includeClosed?: boolean; limit: number }, includeProjectId: boolean) {
 const openChangeIds = new Set(all('changes').filter((c) => c.status === 'open').map((c) => c.id));
 const current = options.includeClosed ? rows : rows.filter((p) => p.status === 'running' || openChangeIds.has(p.changeId));
 const sorted = sortActiveFirstNewest(current, PIPELINE_ACTIONABLE_STATUSES);
 const shown = sorted.slice(0, options.limit);
 return {
  rows: shown.map((p) => compactPipelineRow(p, includeProjectId)),
  matching: sorted.length,
  total: rows.length,
  truncated: shown.length < sorted.length
 };
}

export function compactWorkspaceState(options: { projectId?: string; includeClosed?: boolean; limit?: number } = {}) {
 const limit = Math.min(Math.max(1, Number(options.limit) || 40), 200);
 const byProject = (r: Row) => !options.projectId || r.projectId === options.projectId;

 const projects = all('projects')
  .filter((p) => !options.projectId || p.id === options.projectId)
  .map(compactProjectRow);
 const repos = all('repos').filter(byProject).map(compactRepoRow);

 const allJobs = sortActiveFirstNewest(all('jobs').filter(byProject), ['queued', 'running', 'awaiting_approval', 'blocked']);
 const jobs = allJobs.slice(0, limit).map(compactJobRow);

 const rawChanges = all('changes')
  .filter(byProject)
  .filter((c) => options.includeClosed || c.status === 'open');
 const sortedChanges = sortActiveFirstNewest(rawChanges, ['open']);
 const changes = sortedChanges.slice(0, limit).map(compactChangeRow);

 const plugins = all('adminPlugins').map(summarizePlugin);
 const skills = all('resources')
  .filter((r) => r.kind === 'skill' && (!options.projectId || !r.projectId || r.projectId === options.projectId))
  .map(summarizeResource);

 const allActions = sortActiveFirstNewest(all('adminActions'), ['awaiting_approval', 'running']);
 const actions = allActions.slice(0, limit).map(compactActionRow);

 const allReleases = [...all('releases')].sort((a, b) => String(b.created).localeCompare(String(a.created)));
 const deployments = allReleases.slice(0, Math.min(limit, 20)).map(summarizeRelease);

 const pipelineState = selectStatePipelines(all('changePipelines').filter(byProject), { includeClosed: options.includeClosed, limit }, true);
 const pipelines = pipelineState.rows;

 const workflows = all('workflows').filter(byProject).map((w) => ({
  id: w.id,
  projectId: w.projectId,
  repoId: w.repoId,
  name: w.name,
  kind: w.kind,
  trigger: w.trigger,
  enabled: w.enabled,
  intervalMinutes: w.intervalMinutes,
  nextRun: w.nextRun,
  ...(w.error ? { error: w.error } : {})
 }));

 return {
  projects,
  repos,
  jobs,
  pipelines,
  workflows,
  changes,
  plugins,
  skills,
  actions,
  deployments,
  counts: {
   jobs: allJobs.length,
   pipelines: pipelineState.matching,
   totalPipelinesInScope: pipelineState.total,
   pipelinesTruncated: pipelineState.truncated,
   workflows: workflows.length,
   changes: sortedChanges.length,
   totalChangesInScope: all('changes').filter(byProject).length,
   actions: allActions.length,
   deployments: allReleases.length
  }
 };
}

export function compactProjectState(
 project: Row,
 options: { includeClosed?: boolean; limit?: number } = {}
) {
 const limit = Math.min(Math.max(1, Number(options.limit) || 30), 200);
 const rows = (kind: string) => all(kind).filter((r) => r.projectId === project.id);

 const repos = rows('repos').map(compactRepoRow);
 const allJobs = sortActiveFirstNewest(rows('jobs'), ['queued', 'running', 'awaiting_approval', 'blocked']);
 const jobs = allJobs.slice(0, limit).map(compactJobRow);

 const worktrees = allJobs
  .filter((j) => j.path && (['queued', 'running', 'awaiting_approval', 'blocked', 'idle'].includes(j.status) || existsSync(j.path)))
  .slice(0, 20)
  .map((j) => ({ jobId: j.id, repoId: j.repoId, path: j.path, branch: j.sourceBranch, status: j.status }));

 const rawChanges = rows('changes').filter((c) => options.includeClosed || c.status === 'open');
 const sortedChanges = sortActiveFirstNewest(rawChanges, ['open']);
 const changes = sortedChanges.slice(0, limit).map(compactChangeRow);

 const pipelineState = selectStatePipelines(rows('changePipelines'), { includeClosed: options.includeClosed, limit }, false);
 const pipelines = pipelineState.rows;

 const automations = rows('workflows').map((w) => ({
  id: w.id,
  repoId: w.repoId,
  agentId: w.agentId,
  name: w.name,
  kind: w.kind,
  trigger: w.trigger,
  enabled: w.enabled,
  autonomy: w.autonomy,
  intervalMinutes: w.intervalMinutes,
  ...(w.prompt ? { prompt: previewText(w.prompt, 200) } : {})
 }));

 return {
  project: compactProjectRow(project),
  repos,
  jobs,
  worktrees,
  changes,
  pipelines,
  automations,
  counts: {
   jobs: allJobs.length,
   changes: sortedChanges.length,
   totalProjectChanges: rows('changes').length,
   pipelines: pipelineState.matching,
   totalProjectPipelines: pipelineState.total,
   pipelinesTruncated: pipelineState.truncated
  }
 };
}

export const MAX_RESTART_CONTINUATIONS = 5;

/**
 * Atomically claim the latest restart-interrupted record per groupKey (e.g. threadId,
 * sessionId, or id), clearing stale pending flags and bounding consecutive restart chains.
 */
export function claimRestartCandidates(options: {
 kind: string;
 groupKey: string;
 sortOrder?: 'asc' | 'desc';
 depthExceededError?: string;
 shouldSkip?: (groupId: string, claimed: Row) => boolean;
}): Row[] {
 const dir = options.sortOrder === 'asc' ? 1 : -1;
 const pending = all(options.kind)
  .filter((r) => r.status === 'interrupted' && r.restartPending === true)
  .sort((a, b) => dir * String(a.created || '').localeCompare(String(b.created || '')));
 const seen = new Set<string>();
 const claimedRows: Row[] = [];
 for (const candidate of pending) {
  const groupId = candidate[options.groupKey];
  if (typeof groupId === 'string' && groupId) {
   if (seen.has(groupId)) {
    put(options.kind, { id: candidate.id, restartPending: false });
    continue;
   }
   seen.add(groupId);
  }
  const claimed = transaction(() => {
   const fresh = get(options.kind, candidate.id);
   if (!fresh || fresh.status !== 'interrupted' || !fresh.restartPending) return undefined;
   return put(options.kind, { id: fresh.id, restartPending: false });
  });
  if (!claimed) continue;
  if (options.shouldSkip?.(typeof groupId === 'string' ? groupId : '', claimed)) continue;
  if ((claimed.restartDepth || 0) >= MAX_RESTART_CONTINUATIONS) {
   put(options.kind, {
    id: claimed.id,
    error: options.depthExceededError || 'Service restarted repeatedly; send a new message to continue.'
   });
   continue;
  }
  claimedRows.push(claimed);
 }
 return claimedRows;
}

export function buildRestartContinuationPrompt(options: {
 kind: 'project' | 'job' | 'workspace';
 pendingApprovalIds?: string[];
 interruptedActionIds?: string[];
}): string {
 const base: Record<typeof options.kind, string> = {
  project:
   '[Automatic continuation after service restart]\nThe Orchestra service restarted while your previous turn was in progress. Inspect current project state (project_state, check_jobs, inspect_change, or project_knowledge) before repeating side-effecting tool calls (such as start_job, plan_change, or save_project_knowledge), then continue and finish the request.',
  job:
   '[Automatic continuation after service restart]\nThe Orchestra service restarted while this task was in progress. Inspect the current workspace files and state before repeating actions, then continue and finish the task.',
  workspace:
   '[Automatic continuation after service restart]\nThe Orchestra service restarted while the previous turn was in progress. Tools and pending host command approvals were not replayed. Inspect current files and state before repeating actions, then continue completing the previous request.'
 };
 const extras: string[] = [];
 if (options.kind === 'workspace' && options.pendingApprovalIds?.length) {
  extras.push(`Pending approval action(s) still awaiting human decision: ${options.pendingApprovalIds.join(', ')}. Do not re-propose duplicates.`);
 }
 if (options.kind === 'workspace' && options.interruptedActionIds?.length) {
  extras.push(`Interrupted action(s) from the previous turn: ${options.interruptedActionIds.join(', ')}. Inspect with inspect_record before retrying.`);
 }
 return extras.length ? `${base[options.kind]}\n${extras.join('\n')}` : base[options.kind];
}

export function compactSessionTree(
 sessions: Row[],
 getEvents: (sessionId: string) => any[],
 options: { sessionId?: string; includeRecent?: boolean } = {}
) {
 const filtered = options.sessionId ? sessions.filter((s) => s.id === options.sessionId) : sessions;
 const previewLimit = options.sessionId ? 4_000 : 300;
 return filtered.map((s) => {
  const summary: Record<string, any> = {
   id: s.id,
   title: s.title,
   agentId: s.agentId,
   agentName: s.agentName,
   status: s.status,
   mode: s.mode,
   ...(s.scopeId ? { scopeId: s.scopeId } : {}),
   ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}),
   updated: s.updated
  };
  if (options.includeRecent !== false) {
   summary.recent = getEvents(s.id)
    .filter((e) => ['result', 'status'].includes(e.type))
    .slice(-3)
    .map((e) => {
     if (e.type !== 'result' || typeof e.data?.text !== 'string') {
      return { seq: e.seq, type: e.type, data: e.data, created: e.created };
     }
     const raw = e.data.text;
     return {
      seq: e.seq,
      type: e.type,
      created: e.created,
      data: {
       turnId: e.data.turnId,
       agentName: e.data.agentName,
       text: raw.length > previewLimit ? `${raw.slice(0, previewLimit)}…` : raw,
       ...(raw.length > previewLimit ? { textTruncated: true, textLength: raw.length } : {})
      }
     };
    });
  }
  return summary;
 });
}

export { observerMetrics } from './observer-metrics.js';
export { inspectSession, listSessions } from './observer-sessions.js';
