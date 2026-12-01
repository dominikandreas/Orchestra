import { z } from 'zod';
import { all, get, put, eventBus, redact, admin, transaction, GLOBAL_WORKSPACE_PROJECT_ID, type Row } from './store.js';
import { usable } from './providers.js';
import { projectAccess } from './project-access.js';
import { access as workspaceAccess } from './workspace-data.js';
import {
  canUseAdminTargets,
  scopedProjectIdOf,
  truncateText,
  type AgentScope,
  type WatchHandler
} from './agent-job-lineage.js';
import {
  checkAgentJobs,
  computeBaselineWorkflowJobs,
  evaluateTargets,
  resolveWatchTargets,
  type EvaluationResult
} from './agent-job-targets.js';

const MAX_WATCHES_PER_THREAD = 20;
const MAX_WATCH_DEPTH = 20;

const watchJobsSchema = z.object({
  action: z.enum(['watch', 'list', 'cancel']).default('watch'),
  watchId: z.string().min(1).optional(),
  jobIds: z.array(z.string().min(1)).max(100).optional(),
  pipelineIds: z.array(z.string().min(1)).max(50).optional(),
  workflowIds: z.array(z.string().min(1)).max(50).optional(),
  subagentSessionIds: z.array(z.string().min(1)).max(50).optional(),
  actionIds: z.array(z.string().min(1)).max(50).optional(),
  releaseIds: z.array(z.string().min(1)).max(50).optional(),
  includeChildren: z.boolean().default(true),
  mode: z.enum(['all', 'any']).default('all'),
  resumeMessage: z.string().trim().min(1).max(10000).optional()
});

// Watch monitor state
type WatchKind = 'project' | 'workspace';
const handlers = new Map<WatchKind, WatchHandler>();
const activeKinds = new Set<WatchKind>();
let watchListenerAttached = false;
let watchTimer: ReturnType<typeof setTimeout> | undefined;
let processingWatches = false;

export function registerWatchHandler(kind: WatchKind, handler: WatchHandler) {
  handlers.set(kind, handler);
  activeKinds.add(kind);
  ensureWatchListener();
}

export function setWatchKindActive(kind: WatchKind, isActive: boolean) {
  if (isActive) {
    activeKinds.add(kind);
    ensureWatchListener();
  } else {
    activeKinds.delete(kind);
    if (activeKinds.size === 0 && watchTimer) {
      clearTimeout(watchTimer);
      watchTimer = undefined;
    }
  }
}

function hasWatchingRows(): boolean {
  try {
    return all('agentWatches').some(w => w.status === 'watching');
  } catch {
    return false;
  }
}

const WATCH_EVENT_KINDS = new Set([
  'jobs',
  'changePipelines',
  'workspaceSessions',
  'workspaceTurns',
  'adminActions',
  'projectRuns',
  'agentWatches',
  'releases'
]);

function ensureWatchListener() {
  if (watchListenerAttached) return;
  watchListenerAttached = true;
  eventBus.on('change', (ev: any) => {
    if (!ev || !WATCH_EVENT_KINDS.has(ev.kind)) return;
    if (activeKinds.size === 0) return;
    if (!hasWatchingRows()) return;
    notifyWatchMonitor();
  });
}

export function notifyWatchMonitor() {
  if (activeKinds.size === 0) return;
  if (watchTimer) return;
  watchTimer = setTimeout(() => {
    watchTimer = undefined;
    void processWatches().catch(() => {});
  }, 15);
  watchTimer.unref?.();
}

function formatWatchContinuationPrompt(watch: Row, evalResult: EvaluationResult): string {
  const lines = evalResult.items.map(item => {
    const parts = [`- ${item.targetType} "${item.title}" (${item.id}): status=${item.status}`];
    if (item.error) parts.push(`error=${item.error}`);
    else if (item.summary) parts.push(`output=${item.summary}`);
    return parts.join(', ');
  });
  const header = `[Scheduled continuation — watched work finished (${evalResult.settledCount}/${evalResult.totalTargets} settled)]`;
  const hint = 'Use check_jobs, inspect_job, or inspect_change if you need full outputs, logs, or diffs before proceeding.';
  const rawPrompt = `${header}\n${lines.join('\n')}\n\n${hint}\n\nContinuation goal:\n${watch.resumeMessage}`;
  return String(redact(rawPrompt));
}

export async function processWatches() {
  if (processingWatches || activeKinds.size === 0) return;
  processingWatches = true;
  try {
    let watches: Row[];
    try {
      watches = all('agentWatches').filter(w => w.status === 'watching');
    } catch {
      return;
    }
    for (const w of watches) {
      const handler = handlers.get(w.kind);
      if (!handler || !activeKinds.has(w.kind)) continue;

      if (w.kind === 'workspace') {
        const session = get('workspaceSessions', w.threadId);
        if (!session || session.projectId !== w.projectId || session.status === 'cancelled') {
          put('agentWatches', { id: w.id, status: 'cancelled', error: 'Workspace conversation no longer exists' });
          continue;
        }
      } else {
        const thread = get('projectThreads', w.threadId);
        if (!thread || thread.projectId !== w.projectId) {
          put('agentWatches', { id: w.id, status: 'cancelled', error: 'Project conversation no longer exists' });
          continue;
        }
      }

      if (handler.isThreadBusy(w.threadId)) continue;

      const watchUser = get('users', w.authorId);
      const allowAdminTargets = w.kind === 'workspace' && Boolean(watchUser && !watchUser.disabled && admin(watchUser));
      const evalResult = evaluateTargets(
        {
          jobIds: w.jobIds || [],
          pipelineIds: w.pipelineIds || [],
          workflowIds: w.workflowIds || [],
          subagentSessionIds: w.subagentSessionIds || [],
          actionIds: w.actionIds || [],
          releaseIds: w.releaseIds || []
        },
        {
          scopeProjectId: w.projectId && w.projectId !== GLOBAL_WORKSPACE_PROJECT_ID ? w.projectId : undefined,
          scopeKind: w.kind,
          allowAdminTargets,
          baselineJobIds: w.baselineJobIds || [],
          includeChildren: w.includeChildren !== false,
          waitMode: w.mode || 'all',
          waitOnApproval: true
        }
      );

      if (!evalResult.satisfied) continue;

      const claimed = transaction(() => {
        const current = get('agentWatches', w.id);
        if (!current || current.status !== 'watching') return { ok: false as const, reason: 'already_handled' };

        const user = get('users', current.authorId);
        if (!user || user.disabled) {
          put('agentWatches', { id: current.id, status: 'failed', error: 'User access revoked or disabled' });
          return { ok: false as const, reason: 'revoked' };
        }
        if (current.kind === 'workspace') {
          try {
            workspaceAccess(current.authorId, current.deviceId, current.projectId, true);
          } catch (e: any) {
            put('agentWatches', { id: current.id, status: 'failed', error: e?.message || 'Workspace access revoked' });
            return { ok: false as const, reason: 'revoked' };
          }
          if (!usable(current.connectionId, current.authorId, current.projectId)) {
            put('agentWatches', { id: current.id, status: 'failed', error: 'Project model provider access revoked' });
            return { ok: false as const, reason: 'revoked' };
          }
        } else {
          try {
            projectAccess(current.authorId, current.projectId, true);
          } catch (e: any) {
            put('agentWatches', { id: current.id, status: 'failed', error: e?.message || 'Project access revoked' });
            return { ok: false as const, reason: 'revoked' };
          }
          if (!usable(current.connectionId, current.authorId, current.projectId)) {
            put('agentWatches', { id: current.id, status: 'failed', error: 'Project model provider access revoked' });
            return { ok: false as const, reason: 'revoked' };
          }
        }
        if (handler.isThreadBusy(current.threadId)) {
          return { ok: false as const, reason: 'busy' };
        }
        return { ok: true as const, watch: current };
      });

      if (!claimed.ok) continue;

      try {
        const promptText = formatWatchContinuationPrompt(claimed.watch, evalResult);
        await handler.startResumedTurn(claimed.watch, promptText);
        put('agentWatches', {
          id: claimed.watch.id,
          status: 'triggered',
          triggeredAt: new Date().toISOString(),
          summary: { total: evalResult.totalTargets, settled: evalResult.settledCount }
        });
      } catch (err: any) {
        const msg = err?.message || String(err);
        if (
          msg.includes('Wait for this turn to finish') ||
          msg.includes('already has an active turn') ||
          msg.includes('executing or stopping') ||
          msg.includes('Service is restarting') ||
          msg.includes('currently being modified')
        ) {
          // Leave watch in watching so transient restart/busy conditions retry cleanly.
        } else {
          put('agentWatches', { id: claimed.watch.id, status: 'failed', error: redact(msg) });
        }
      }
    }
  } finally {
    processingWatches = false;
  }
}

export function watchAgentJobs(
  scope: AgentScope,
  rawArgs: unknown,
  selection: { connectionId: string; model: string; thinkingLevel?: string },
  guardFn: () => Row
) {
  const actor = guardFn();
  const args = watchJobsSchema.parse(rawArgs || {});

  if (args.action === 'list') {
    const watches = all('agentWatches').filter(w => w.kind === scope.kind && w.threadId === scope.threadId);
    return { ok: true, watches };
  }

  if (args.action === 'cancel') {
    if (!args.watchId) throw Error('watchId is required to cancel a watch');
    const w = get('agentWatches', args.watchId);
    if (!w || w.kind !== scope.kind || w.threadId !== scope.threadId) {
      throw Error('Watch not found for this conversation');
    }
    if (w.status !== 'watching') return { ok: true, watch: w };
    const updated = put('agentWatches', { id: w.id, status: 'cancelled', cancelledAt: new Date().toISOString() });
    return { ok: true, watch: updated };
  }

  if (!args.resumeMessage?.trim()) {
    throw Error('resumeMessage is required when creating a watch');
  }

  const runKind = scope.kind === 'workspace' ? 'workspaceTurns' : 'projectRuns';
  const currentRun = get(runKind, scope.runId);
  const watchDepth = Number(currentRun?.watchDepth || 0);
  if (watchDepth >= MAX_WATCH_DEPTH) {
    throw Error('Maximum automatic watch resumption depth reached for this conversation; send a user message to continue.');
  }

  const activeWatches = all('agentWatches').filter(w => w.kind === scope.kind && w.threadId === scope.threadId && w.status === 'watching');
  if (activeWatches.length >= MAX_WATCHES_PER_THREAD) {
    throw Error(`Too many active watches (${MAX_WATCHES_PER_THREAD}) on this conversation; cancel unused watches first.`);
  }

  if (!usable(selection.connectionId, actor.id, scope.projectId)) {
    throw Error('Model provider connection is unavailable for watch resumption');
  }

  const { targets, hasExplicit } = resolveWatchTargets(scope, args);
  const totalTargets = targets.jobIds.length + targets.pipelineIds.length + targets.workflowIds.length + targets.subagentSessionIds.length + targets.actionIds.length + targets.releaseIds.length;
  const scopeProjectId = scopedProjectIdOf(scope);
  const allowAdminTargets = canUseAdminTargets(scope);

  if (totalTargets === 0) {
    const current = checkAgentJobs(scope, { scope: 'thread' });
    if (current.summary.allDone) {
      return { ok: true, alreadyDone: true, ...current };
    }
    throw Error('No active or specified jobs, pipelines, workflows, or subagents found to watch.');
  }

  const baselineJobIds = computeBaselineWorkflowJobs(targets.workflowIds, scopeProjectId);
  const immediate = evaluateTargets(targets, {
    scopeProjectId,
    scopeKind: scope.kind,
    allowAdminTargets,
    baselineJobIds,
    includeChildren: args.includeChildren,
    waitMode: args.mode,
    waitOnApproval: true
  });

  if (immediate.satisfied) {
    return { ok: true, alreadyDone: true, ...immediate };
  }

  const warnings: string[] = [];
  for (const wfId of targets.workflowIds) {
    const wf = get('workflows', wfId);
    if (wf && !wf.enabled) {
      warnings.push(`Workflow "${wf.name}" (${wf.id}) is currently disabled; watch will remain active until enabled and a run finishes.`);
    }
  }

  guardFn();
  activeKinds.add(scope.kind);
  ensureWatchListener();

  const watch = put('agentWatches', {
    kind: scope.kind,
    threadId: scope.threadId,
    runId: scope.runId,
    authorId: actor.id,
    ...(scope.kind === 'project' ? { projectId: scope.projectId, changeId: scope.changeId } : {}),
    ...(scope.kind === 'workspace' ? {
      projectId: scope.projectId,
      deviceId: scope.deviceId,
      allowEdits: currentRun?.allowEdits === true,
      allowCommands: currentRun?.allowCommands === true
    } : {}),
    connectionId: selection.connectionId,
    model: selection.model,
    thinkingLevel: selection.thinkingLevel || 'off',
    jobIds: targets.jobIds,
    pipelineIds: targets.pipelineIds,
    workflowIds: targets.workflowIds,
    subagentSessionIds: targets.subagentSessionIds,
    actionIds: targets.actionIds,
    releaseIds: targets.releaseIds,
    baselineJobIds,
    includeChildren: args.includeChildren,
    mode: args.mode,
    resumeMessage: args.resumeMessage,
    watchDepth,
    status: 'watching',
    hasExplicitTargets: hasExplicit
  });

  return {
    ok: true,
    watchId: watch.id,
    status: 'watching',
    mode: args.mode,
    includeChildren: args.includeChildren,
    watching: targets,
    awaitingApprovalJobIds: immediate.awaitingApprovalJobIds,
    ...(warnings.length ? { warnings } : {})
  };
}
